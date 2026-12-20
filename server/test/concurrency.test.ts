/**
 * Concurrency tests. These matter on Postgres in a way they did not on SQLite: pushes now
 * run on separate pool connections, so two clients can be inside the conflict check at the
 * same time. A lost update here is silent — the losing client believes its write landed.
 */
import { sql } from 'drizzle-orm';
import { setTimeout as delay } from 'node:timers/promises';
import { pushTransaction, writeDoc } from '../src/repositories/documents.ts';
import { cleanup, signIn } from './helpers.ts';
import { createReporter } from '../../test/assertions.ts';

const BASE = process.env.BASE ?? 'http://localhost:5178/sync';

const reporter = createReporter();
const check = reporter.check;

/** Each "user" here is a real account with its own session cookie. */
const cookies = new Map<string, string>();

async function user(label: string): Promise<string> {
	if (!cookies.has(label)) cookies.set(label, (await signIn(label)).cookie);
	return label;
}

function headers(label: string) {
	return { 'content-type': 'application/json', cookie: cookies.get(label)! };
}

function task(id: string, updatedAt: number, over: Record<string, unknown> = {}) {
	return {
		id,
		title: id,
		notes: '',
		done: false,
		completedAt: 0,
		due: '',
		dueTime: '',
		priority: 4,
		projectId: '',
		createdAt: 1,
		updatedAt,
		_deleted: false,
		...over
	};
}

async function push(user: string, rows: unknown[], collection = 'tasks') {
	const res = await fetch(`${BASE}/push`, {
		method: 'POST',
		headers: headers(user),
		body: JSON.stringify({ collection, rows })
	});
	return res.json() as Promise<any[]>;
}

async function pull(user: string, collection = 'tasks', checkpoint = { cursor: 0, id: '' }) {
	const q = new URLSearchParams({ collection, cursor: String(checkpoint.cursor), id: checkpoint.id, limit: '200' });
	const res = await fetch(`${BASE}/pull?${q}`, { headers: headers(user) });
	return res.json() as Promise<{ documents: any[]; checkpoint: { cursor: number; id: string } }>;
}

// --- 1. Two clients race to update the same document from the same base state. ---
// Exactly one may win; the other must be told it conflicted rather than silently losing.
const raceUser = await user('race');
await push(raceUser, [{ newDocumentState: task('doc', 100) }]);

const [aConflicts, bConflicts] = await Promise.all([
	push(raceUser, [
		{ assumedMasterState: task('doc', 100), newDocumentState: task('doc', 200, { title: 'A' }) }
	]),
	push(raceUser, [
		{ assumedMasterState: task('doc', 100), newDocumentState: task('doc', 300, { title: 'B' }) }
	])
]);

const winners = [aConflicts, bConflicts].filter((c) => c.length === 0).length;
const losers = [aConflicts, bConflicts].filter((c) => c.length === 1).length;
check('exactly one concurrent writer wins', winners, 1);
check('the other is told it conflicted', losers, 1);

const stored = (await pull(raceUser)).documents.find((d) => d.id === 'doc');
check('stored title is one of the two writes', ['A', 'B'].includes(stored.title), true);
check(
	'stored updatedAt matches the stored title',
	stored.updatedAt,
	stored.title === 'A' ? 200 : 300
);

// --- 2. Many concurrent writers to one document: exactly one wins per generation. ---
const stormUser = await user('storm');
await push(stormUser, [{ newDocumentState: task('hot', 1000) }]);

const attempts = await Promise.all(
	Array.from({ length: 8 }, (_, i) =>
		push(stormUser, [
			{
				assumedMasterState: task('hot', 1000),
				newDocumentState: task('hot', 2000 + i, { title: `w${i}` })
			}
		])
	)
);
check('only one of eight racers wins', attempts.filter((c) => c.length === 0).length, 1);
check('the other seven all conflict', attempts.filter((c) => c.length === 1).length, 7);

// --- 3. Concurrent writes to *different* documents must all succeed. ---
const fanUser = await user('fan');
const fan = await Promise.all(
	Array.from({ length: 12 }, (_, i) => push(fanUser, [{ newDocumentState: task(`d${i}`, 500 + i) }]))
);
check('independent concurrent writes never conflict', fan.every((c) => c.length === 0), true);
check('all independent writes are stored', (await pull(fanUser)).documents.length, 12);

// Hold a real write open while a second push either finishes or blocks behind it.
// Observe the lock directly so the test never assumes a request arrived after a sleep.
async function overlap(label: string, secondId: string) {
	const session = await signIn(label);
	cookies.set(label, session.cookie);
	let second!: Promise<any[]>;
	const during = await pushTransaction(session.userId, 'tasks', async (tx) => {
		await writeDoc(tx, session.userId, 'tasks', task('first', 100));
		let finished = false;
		second = push(label, [{ newDocumentState: task(secondId, 200) }]).finally(() => {
			finished = true;
		});
		const deadline = Date.now() + 5000;
		while (!finished) {
			const result = await tx.execute(sql`
				select 1 from pg_locks
				where not granted and pg_backend_pid() = any(pg_blocking_pids(pid)) limit 1
			`);
			if (result.rows.length) break;
			if (Date.now() >= deadline) throw new Error('Second push neither completed nor blocked');
			await delay(10);
		}
		return pull(label);
	});
	const conflicts = await second;
	const after = await pull(label, 'tasks', during.checkpoint);
	return { conflicts, documents: [...during.documents, ...after.documents] };
}

const ordered = await overlap('ordered', 'second');
check('independent insert succeeds', ordered.conflicts, []);
check('incremental pulls see both commits in order', ordered.documents.map((d) => d.id), ['first', 'second']);

const duplicate = await overlap('duplicate', 'first');
check('concurrent blind insert returns the winning master', duplicate.conflicts.map((d) => [d.id, d.updatedAt]), [['first', 100]]);
check('original insert survives', duplicate.documents.map((d) => [d.id, d.updatedAt]), [['first', 100]]);

await cleanup();
reporter.finish();
