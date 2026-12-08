// Node-only research fixture. Creates its own source and sidecar; no live databases.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const workerPath = fileURLToPath(new URL('./snapshot-isolation-worker.mjs', import.meta.url));

function startWorker(source, target, workspaceId) {
    const process = fork(workerPath, [source, target, workspaceId], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        execArgv: [],
    });
    const exited = once(process, 'exit');
    const failed = exited.then(([code, signal]) => {
        throw new Error(`Worker exited before replying: ${signal ?? code}`);
    });
    const next = (phase) => Promise.race([
        once(process, 'message', { signal: AbortSignal.timeout(5000) }).then(([message]) => {
            assert.equal(message.phase, phase);
            return message;
        }),
        failed,
    ]);
    const pinned = next('pinned');
    return { process, exited, pinned, next };
}

function laboratory(run) {
    return async () => {
        const directory = mkdtempSync(join(tmpdir(), 'or3-sqlite-capture-'));
        const source = join(directory, 'fixture.sqlite');
        const target = join(directory, 'sidecar.sqlite');
        const owner = new DatabaseSync(source);
        const other = new DatabaseSync(source);
        let worker;
        try {
            assert.equal(owner.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal');
            other.exec('PRAGMA busy_timeout=0');
            owner.exec(`
                CREATE TABLE server_version_counter (workspace_id TEXT PRIMARY KEY, value INTEGER NOT NULL);
                CREATE TABLE tombstones (
                    workspace_id TEXT, table_name TEXT, pk TEXT, clock INTEGER, hlc TEXT,
                    op_id TEXT, deleted_at INTEGER, PRIMARY KEY (workspace_id, table_name, pk)
                );
                CREATE TABLE s_posts (
                    workspace_id TEXT, id TEXT, data_json TEXT, clock INTEGER, hlc TEXT, op_id TEXT,
                    deleted INTEGER, PRIMARY KEY (workspace_id, id)
                );
                CREATE TABLE s_threads AS SELECT * FROM s_posts WHERE 0;
                INSERT INTO server_version_counter VALUES ('A', 4), ('B', 1);
                INSERT INTO s_posts VALUES
                    ('A', 'same', '{"title":"before"}', 2, 'p', 'post-v2', 0),
                    ('A', 'remove', '{"title":"old"}', 1, 'p1', 'post-v1', 0),
                    ('B', 'same', '{"title":"other workspace"}', 1, 'b', 'other-v1', 0);
                INSERT INTO s_threads VALUES ('A', 'thread', '{"title":"thread"}', 1, 't', 'thread-v1', 0);
                INSERT INTO tombstones VALUES ('A', 'posts', 'gone', 3, 'g', 'delete-v3', 100);
            `);
            // Control: if capture owns the source's write transaction, an
            // unrelated workspace writer competes for that same SQLite lock.
            owner.exec('BEGIN IMMEDIATE');
            try {
                assert.throws(() => other.exec('BEGIN IMMEDIATE'), /database is locked/i);
            } finally {
                owner.exec('ROLLBACK');
            }
            worker = startWorker(source, target, 'A');
            assert.equal((await worker.pinned).watermark, 4);
            await run({ other, target, worker });
        } finally {
            if (worker && worker.process.exitCode === null && worker.process.signalCode === null) {
                worker.process.kill('SIGKILL');
                await worker.exited;
            }
            other.close();
            owner.close();
            rmSync(directory, { recursive: true, force: true });
        }
    };
}

test('a pinned capture does not block an unrelated save or advance its own watermark', laboratory(async ({ other, target, worker }) => {
    // A competing BEGIN IMMEDIATE would fail instantly with busy_timeout=0.
    other.exec(`
        BEGIN IMMEDIATE;
        UPDATE s_posts SET data_json = '{"title":"committed in B"}' WHERE workspace_id = 'B';
        UPDATE s_posts SET data_json = '{"title":"after"}' WHERE workspace_id = 'A' AND id = 'same';
        UPDATE s_posts SET deleted = 1 WHERE workspace_id = 'A' AND id = 'remove';
        INSERT INTO tombstones VALUES ('A', 'posts', 'remove', 6, 'r', 'delete-v6', 200);
        UPDATE server_version_counter SET value = 6 WHERE workspace_id = 'A';
        COMMIT;
    `);
    assert.equal(other.prepare("SELECT data_json FROM s_posts WHERE workspace_id = 'B'").get().data_json, '{"title":"committed in B"}');
    const complete = worker.next('complete');
    worker.process.send('copy');
    assert.equal((await complete).watermark, 4);
    assert.deepEqual(await worker.exited, [0, null]);
    const snapshot = new DatabaseSync(target, { readOnly: true });
    try {
        const fields = 'table_name, pk, kind, payload_json, clock, hlc, op_id, server_deleted_at';
        assert.deepEqual(snapshot.prepare(`SELECT ${fields} FROM frozen ORDER BY table_name, pk`).all().map(Object.values), [
            ['posts', 'gone', 'tombstone', null, 3, 'g', 'delete-v3', 100],
            ['posts', 'remove', 'row', '{"title":"old"}', 1, 'p1', 'post-v1', null],
            ['posts', 'same', 'row', '{"title":"before"}', 2, 'p', 'post-v2', null],
            ['threads', 'thread', 'row', '{"title":"thread"}', 1, 't', 'thread-v1', null],
        ]);
        assert.equal(snapshot.prepare('SELECT watermark FROM capture').get().watermark, 4);
        assert.equal(other.prepare("SELECT value FROM server_version_counter WHERE workspace_id='A'").get().value, 6);
    } finally {
        snapshot.close();
    }
}));

test('killing the pinned worker publishes no capture and leaves the source writable', laboratory(async ({ other, target, worker }) => {
    worker.process.kill('SIGKILL');
    assert.equal((await worker.exited)[1], 'SIGKILL');
    const incomplete = new DatabaseSync(target, { readOnly: true });
    try {
        assert.equal(incomplete.prepare('SELECT COUNT(*) AS total FROM capture').get().total, 0);
        assert.equal(incomplete.prepare('SELECT COUNT(*) AS total FROM frozen').get().total, 0);
    } finally {
        incomplete.close();
    }
    other.exec("BEGIN IMMEDIATE; UPDATE server_version_counter SET value = 2 WHERE workspace_id = 'B'; COMMIT;");
    assert.equal(other.prepare("SELECT value FROM server_version_counter WHERE workspace_id = 'B'").get().value, 2);
}));
