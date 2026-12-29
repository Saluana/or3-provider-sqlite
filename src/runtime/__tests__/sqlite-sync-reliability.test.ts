import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { H3Event } from 'h3';
import { MAX_SYNC_RESPONSE_BYTES, PushResultSchema, getPullResponseContractError } from '~~/shared/sync/schemas';
import type { PendingOp } from '~~/shared/sync/types';
import { createD1TestDatabase } from '../../../test/support/d1-test-database';
import { validSyncPayload } from '../../../test/support/sync-payload';
import { sqliteSyncAdminAdapter } from '../server/admin/adapters/sync-sqlite';
import { createSqliteWorkspaceAccessStore } from '../server/admin/stores/sqlite-store';
import { SqliteAuthWorkspaceStore } from '../server/auth/sqlite-auth-workspace-store';
import { initializeSqliteDb, destroySqliteDb, getRawDb, getSqliteDb } from '../server/db/kysely';
import { runMigrations } from '../server/db/migrate';
import { seedMembers } from '../../../test/support/membership';
import { readHistoryIncarnation } from '../server/sync/history-incarnation';
import { SqliteSyncGatewayAdapter } from '../server/sync/sqlite-sync-gateway-adapter';

const webhook = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('~~/server/utils/webhooks/runtime', async importOriginal => ({
    ...await importOriginal<Record<string, unknown>>(), emitWebhookSystemHook: webhook,
}));

const scope = { workspaceId: 'audit' };
const event = {
    context: { __or3_session_context_test: { user: { id: 'owner' }, workspace: { id: scope.workspaceId } } },
} as unknown as H3Event;
const op = (pk: string, clock = 1, operation: 'put' | 'delete' = 'put', value = 'original'): PendingOp => {
    const opId = randomUUID();
    const hlc = 'legacy:' + clock;
    return {
        id: randomUUID(), tableName: 'kv', pk, operation,
        payload: operation === 'delete' ? undefined : {
            id: pk, name: pk, value, created_at: 1, updated_at: 1, deleted: false, clock, hlc, op_id: opId,
        },
        stamp: { opId, clock, hlc, deviceId: 'test' }, createdAt: 1, attempts: 0, status: 'pending',
    };
};
let adapter: SqliteSyncGatewayAdapter;
let historyIncarnation: string;
let d1: ReturnType<typeof createD1TestDatabase> | undefined;

async function rows(query: string, ...values: unknown[]) {
    return d1 ? (await d1.database.prepare(query).bind(...values).all()).results : getRawDb().prepare(query).all(...values);
}
async function run(query: string, ...values: unknown[]) {
    return d1 ? d1.database.prepare(query).bind(...values).run() : getRawDb().prepare(query).run(...values);
}
function push(...ops: PendingOp[]) {
    return adapter.push(event, { scope, historyIncarnation, storedRecordCapability: 'stored-record-v1', ops });
}
async function pull(cursor = 0, limit = 300, tables?: string[]) {
    const req = { scope, historyIncarnation, cursor, tables, limit };
    const page = await adapter.pull(event, req);
    expect(getPullResponseContractError(req, page)).toBeNull();
    return page;
}
async function setup(path: string) {
    await runMigrations(await initializeSqliteDb(d1 ? { driver: 'd1', d1Database: d1.database } : { path }));
    adapter = new SqliteSyncGatewayAdapter();
    historyIncarnation = await readHistoryIncarnation();
}
afterEach(async () => {
    webhook.mockReset();
    vi.restoreAllMocks();
    await destroySqliteDb();
    d1?.close();
    d1 = undefined;
});

describe.each(['native', 'd1'])('%s sync reliability', driver => {
    beforeEach(async () => {
        if (driver === 'd1') d1 = createD1TestDatabase();
        await setup(':memory:');
        await seedMembers(scope.workspaceId, 'owner');
    });

    it.each([2, 3])('requires a fenced snapshot when physical version %i is missing', async version => {
        await push(op('first'), op('middle'), op('last'));
        await run('DELETE FROM change_log WHERE server_version=?', version);
        expect(await pull(1)).toMatchObject({ requiresSnapshot: true, changes: [], nextCursor: 1, hasMore: false });
        expect(await pull(1, 1, ['threads'])).toMatchObject({ requiresSnapshot: true, nextCursor: 1 });
    });

    it('distinguishes a private notification from missing physical coverage', async () => {
        await push(op('first'), op('private'), op('last'));
        await run("UPDATE change_log SET table_name='notifications', payload_json=json_set(payload_json,'$.user_id','other') WHERE server_version=2");
        const visible = await pull();
        expect(visible).toMatchObject({ requiresSnapshot: false, nextCursor: 3 });
        expect(visible.changes.map(change => change.serverVersion)).toEqual([1, 3]);
        expect(visible.unavailable ?? []).toEqual([]);
        expect(await pull(0, 2, ['threads'])).toMatchObject({ changes: [], nextCursor: 2, hasMore: true });
    });

    it('exports a proven delete-before-put placeholder only when no retained original is owed', async () => {
        const hash = 'sha256:' + 'a'.repeat(64);
        const write = { ...op(hash, 2, 'delete'), tableName: 'file_meta' };
        expect((await push(write)).results[0]).toMatchObject({ applied: true });
        const request = { scope, tables: ['file_meta'], pageSize: 200 };
        const backup = () => adapter.backupSnapshot(event, request);
        const page = await backup();
        expect(page.items).toMatchObject([{ kind: 'tombstone', pk: hash }]);
        expect(page.unavailable ?? []).toEqual([]);
        await run('INSERT INTO retained_storage (workspace_id, hash, size_bytes) VALUES (?, ?, 100)', scope.workspaceId, hash.slice(7));
        expect((await backup()).unavailable).toMatchObject([{ pk: hash }]);
        await run('DELETE FROM retained_storage');
        await run("UPDATE s_file_meta SET data_json='{}'");
        expect((await backup()).unavailable).toMatchObject([{ pk: hash }]);
    });

    it('retains invalid deletion evidence in both snapshot modes without replacing valid neighbors', async () => {
        await push(op('corrupt'), op('healthy'));
        await run("UPDATE s_kv SET deleted=2 WHERE id='corrupt'");
        const input = { scope, historyIncarnation, tables: ['kv'], pageSize: 300 };
        for (const page of [await adapter.snapshot(event, input), await adapter.backupSnapshot(event, input)]) {
            expect(page.items.map(item => item.pk)).toEqual(['healthy']);
            expect(page.unavailable).toMatchObject([{ pk: 'corrupt', originalKind: 'row' }]);
            expect(await rows('SELECT json_extract(payload_json,\'$.value\') AS value FROM sync_unavailable_records WHERE id=?',
                page.unavailable![0]!.evidenceRef)).toEqual([{ value: 'original' }]);
        }
        expect((await push(op('corrupt', 2))).results[0]).toMatchObject({ success: false });
        expect((await pull()).changes.map(change => change.pk)).toEqual(['corrupt', 'healthy']);
    });

    it.each(['missing', 'weaker'])('preserves a stronger tombstone with a %s materialization', async mode => {
        await push(op('x', 10, 'delete'));
        if (mode === 'missing') await run('DELETE FROM s_kv');
        else await run("UPDATE s_kv SET clock=1, deleted=0, data_json=json_object('id','x','name','x','value','old','created_at',1,'updated_at',1)");
        const result = await push(op('x', 2, 'delete'), op('x', 3));
        for (const receipt of result.results) {
            expect(receipt).toMatchObject({ applied: false, winner: { kind: 'delete', revision: { clock: 10 } } });
        }
        const page = await adapter.snapshot(event, { scope, historyIncarnation, tables: ['kv'], pageSize: 3 });
        expect(page.items).toMatchObject([{ kind: 'tombstone', revision: { clock: 10 } }]);
        expect((await push(op('x', 11))).results[0]).toMatchObject({ applied: true });
    });

    it('ages tombstones from the winning delete and ignores replays or losing deliveries', async () => {
        const first = op('x', 1, 'delete');
        await push(first);
        await run('UPDATE tombstones SET created_at=1, deleted_at=1');
        await push(first);
        await push(op('x', 5));
        await push(op('x', 2, 'delete'));
        expect(await rows('SELECT created_at,clock FROM tombstones')).toEqual([{ created_at: 1, clock: 1 }]);
        await push(op('x', 6, 'delete'));
        await adapter.gcTombstones(event, { scope, retentionSeconds: 3600 });
        expect(await rows('SELECT clock FROM tombstones WHERE created_at=deleted_at AND created_at>1')).toEqual([{ clock: 6 }]);
    });

    // Failure: the host authorized the request, then an admin removed the member
    // before the write committed, and the write still landed.
    it.each([
        ['removed', 'DELETE FROM workspace_members'],
        ['demoted', "UPDATE workspace_members SET role = 'viewer'"],
        ['left with a deleted workspace', 'UPDATE workspaces SET deleted = 1'],
    ])('rejects a push from a member %s while it is in flight', async (_label, revoke) => {
        const before = op('before');
        await push(before);
        const pending = push(op('after'), op('before', 2, 'delete'));
        await Promise.all([run(revoke), expect(pending).rejects.toMatchObject({ statusCode: 403 })]);
        // Even an exact retry must not replay stored winners to them.
        await expect(push(before)).rejects.toMatchObject({ statusCode: 403 });
        expect(await rows('SELECT op_id FROM change_log')).toEqual([{ op_id: before.stamp.opId }]);
        expect(await rows('SELECT id, deleted FROM s_kv')).toEqual([{ id: 'before', deleted: 0 }]);
        expect(await rows('SELECT value FROM server_version_counter')).toEqual([{ value: 1 }]);
    });

    it('moves a cursor for a viewer but not for a removed member', async () => {
        await push(op('one'), op('two'));
        const move = (version: number) => adapter.updateCursor(event, { scope, historyIncarnation, version, deviceId: 'phone' });
        await run("UPDATE workspace_members SET role = 'viewer'");
        await move(1);
        const pending = move(2);
        await Promise.all([run('DELETE FROM workspace_members'), expect(pending).rejects.toMatchObject({ statusCode: 403 })]);
        expect(await rows('SELECT last_seen_version FROM device_cursors')).toEqual([{ last_seen_version: 1 }]);
    });

    it('accepts a trusted server push that has no session user', async () => {
        await run('DELETE FROM workspace_members');
        const result = await adapter.push({ context: {} } as unknown as H3Event, { scope, historyIncarnation, ops: [op('server')] });
        expect(result.results[0]).toMatchObject({ success: true, applied: true });
    });

    it('selects one default workspace across simultaneous first tabs and a lost response', async () => {
        const auth = new SqliteAuthWorkspaceStore();
        const { userId } = await auth.getOrCreateUser({ provider: 'fixture', providerUserId: 'audit' });
        const workspaces = await Promise.all(Array.from({ length: 4 }, () => auth.getOrCreateDefaultWorkspace(userId)));
        expect(new Set(workspaces.map(ws => ws.workspaceId)).size).toBe(1);
        expect(workspaces.filter(ws => ws.created)).toHaveLength(1);
        expect(await auth.getOrCreateDefaultWorkspace(userId)).toMatchObject({
            workspaceId: workspaces[0]!.workspaceId, created: false,
        });
        expect(await rows('SELECT id FROM workspaces WHERE owner_user_id = ?', userId)).toHaveLength(1);
        expect(await rows('SELECT id FROM workspace_members WHERE user_id = ?', userId)).toHaveLength(1);
    });

    it('bounds single-copy winners, preserves legacy responses and splits repeated claims without allocating versions', async () => {
        const seed = Array.from({ length: 5 }, (_, i) => op('large' + i, 7, 'put', 'v'.repeat(220000)));
        await push(...seed);
        const losers = seed.map(row => op(row.pk, 1, 'delete'));
        const submit = (ops: PendingOp[]) => adapter.push(event, {
            scope, historyIncarnation, historyIncarnationCapability: 'incarnation-v1', ops,
        });
        await expect(submit(Array.from({ length: 10 }, () => losers[0]!))).rejects.toMatchObject({ statusCode: 413 });
        expect(await rows('SELECT value FROM server_version_counter')).toEqual([{ value: 5 }]);
        const reply = PushResultSchema.parse(await submit(losers));
        expect(reply.results.every(r => r.success && !r.applied && r.winner?.kind === 'put' && !r.payload)).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(MAX_SYNC_RESPONSE_BYTES);
        expect((await submit(losers)).results.every(r => r.replayed && r.winner?.kind === 'put')).toBe(true);
        expect((await push(op('large0', 2, 'delete'))).results[0]?.payload).toMatchObject({ id: 'large0' });
    });

    it('reconciles a split after a same-batch winner grows beyond the preflight estimate', async () => {
        const send = (ops: PendingOp[]) => adapter.push(event, {
            scope, historyIncarnation, historyIncarnationCapability: 'incarnation-v1', ops,
        });
        const thread = { ...op('t'), tableName: 'threads', payload: validSyncPayload('threads', 't', { title: 'test' }) };
        const winner = op('large', 20, 'put', 'v'.repeat(220000));
        const losingDeletes = Array.from({ length: 10 }, (_, i) => op('large', i + 1, 'delete'));
        await expect(send([thread, winner, ...losingDeletes])).rejects.toMatchObject({ statusCode: 413 });
        expect(webhook).toHaveBeenCalledTimes(driver === 'd1' ? 1 : 0);
        await send([thread, winner]);
        for (const write of losingDeletes) {
            expect((await send([write])).results[0]).toMatchObject({ applied: false, winner: { kind: 'put' } });
        }
        expect(await rows('SELECT value FROM server_version_counter')).toEqual([{ value: 12 }]);
        expect(webhook).toHaveBeenCalledTimes(1);
    });

    it('checks the actual uniqueness and ordered columns behind a complete migration ledger', async () => {
        await run('DROP INDEX idx_change_log_op_id');
        const migrate = () => runMigrations(getSqliteDb());
        await expect(migrate()).rejects.toThrow('idx_change_log_op_id');
        for (const ddl of [
            'CREATE INDEX idx_change_log_op_id ON change_log(op_id)',
            'CREATE UNIQUE INDEX idx_change_log_op_id ON change_log(op_id) WHERE server_version > 1',
            'CREATE UNIQUE INDEX idx_change_log_op_id ON change_log(op_id, pk)',
        ]) {
            await run(ddl);
            await expect(migrate()).rejects.toThrow('idx_change_log_op_id');
            await run('DROP INDEX idx_change_log_op_id');
        }
        await run('CREATE UNIQUE INDEX idx_change_log_op_id ON change_log(op_id)');
        await migrate();
        await run('DROP INDEX idx_device_cursors_ws_user_device');
        await run('CREATE UNIQUE INDEX idx_device_cursors_ws_user_device ON device_cursors(workspace_id, device_id, owner_user_id)');
        await expect(migrate()).rejects.toThrow('idx_device_cursors_ws_user_device');
    });

    it('fails readiness before migration, on lost history or connection, and recovers after verified repair', async () => {
        const context = { enabled: true, provider: 'sqlite' };
        const check = () => sqliteSyncAdminAdapter.check!(event);
        const status = () => sqliteSyncAdminAdapter.getStatus(event, context);
        expect(await check()).toMatchObject({ result: 'passed' });
        await run('ALTER TABLE sync_history RENAME TO preserved_history');
        await expect(check()).rejects.toThrow('sync_history');
        expect((await status()).warnings).toContainEqual(expect.objectContaining({ level: 'error' }));
        await run('ALTER TABLE preserved_history RENAME TO sync_history');
        await runMigrations(getSqliteDb());
        expect(await check()).toMatchObject({ result: 'passed' });
        expect((await status()).warnings.some(w => w.level === 'error')).toBe(false);
        await destroySqliteDb();
        const closed = await status();
        expect(closed.warnings).toContainEqual(expect.objectContaining({ level: 'error' }));
        expect(closed.details?.maintenance).toMatchObject({ backlog: undefined });
        await initializeSqliteDb(d1 ? { driver: 'd1', d1Database: d1.database } : { path: ':memory:' });
        await expect(check()).rejects.toThrow('initialization incomplete');
    });
});

describe('file-backed WAL and transaction ownership', () => {
    let directory: string;
    let path: string;
    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'or3-sync-wal-'));
        path = join(directory, 'sync.db');
        await setup(path);
        await seedMembers(scope.workspaceId, 'owner');
    });
    afterEach(async () => {
        await destroySqliteDb();
        await rm(directory, { recursive: true, force: true });
    });

    function thread() {
        const write = op('thread');
        write.tableName = 'threads';
        write.payload = validSyncPayload('threads', write.pk, { title: 'test' });
        return write;
    }

    it.each(['admin-first', 'push-first'])('publishes only durable receipts after a last-owner rollback (%s)', async order => {
        await run("UPDATE workspace_members SET role = 'owner'");
        const admin = createSqliteWorkspaceAccessStore();
        const remove = () => admin.removeMember({ workspaceId: 'audit', userId: 'owner' });
        const write = thread();
        const send = () => push(write);
        // A separate reader in the hook sees only committed rows.
        webhook.mockImplementationOnce(async () => {
            const reader = new Database(path, { readonly: true });
            try {
                expect(reader.prepare('SELECT op_id FROM change_log').all()).toEqual([{ op_id: write.stamp.opId }]);
            } finally { reader.close(); }
        });
        const requests = order === 'admin-first' ? [remove(), send()] : [send(), remove()];
        const settled = await Promise.allSettled(requests);
        expect(settled).toContainEqual(expect.objectContaining({
            status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/last workspace owner/) }),
        }));
        expect(settled).toContainEqual(expect.objectContaining({
            status: 'fulfilled', value: expect.objectContaining({ results: [expect.objectContaining({ success: true, serverVersion: 1 })] }),
        }));
        await destroySqliteDb();
        await setup(path);
        expect(await rows('SELECT op_id FROM s_threads')).toEqual([{ op_id: write.stamp.opId }]);
        expect(await rows('SELECT op_id,server_version FROM change_log')).toEqual([{ op_id: write.stamp.opId, server_version: 1 }]);
        expect(await rows('SELECT value FROM server_version_counter')).toEqual([{ value: 1 }]);
        expect((await pull()).nextCursor).toBe(1);
        expect((await send()).results[0]).toMatchObject({ success: true, replayed: true, serverVersion: 1 });
        expect(webhook).toHaveBeenCalledTimes(1);
    });

    it('times out a nested push without issuing a receipt, hook, or a late write after rollback', async () => {
        const db = getSqliteDb();
        await expect(db.transaction().execute(async () => {
            await expect(push(thread())).rejects.toMatchObject({ statusCode: 503 });
            throw new Error('rollback outer');
        })).rejects.toThrow('rollback outer');
        // Queue a read behind any abandoned borrower before inspecting raw state.
        await db.selectFrom('users').select('id').execute();
        expect(await rows('SELECT id FROM change_log')).toEqual([]);
        expect(await rows('SELECT value FROM server_version_counter')).toEqual([]);
        expect(webhook).not.toHaveBeenCalled();
    });

    async function withPeer(test: (peer: SqliteSyncGatewayAdapter) => Promise<void>) {
        // Keep the static imports above bound to connection A. A fresh module
        // graph opens a second, genuinely independent connection to the file.
        vi.resetModules();
        const peerDb = await import('../server/db/kysely');
        const { SqliteSyncGatewayAdapter: Peer } = await import('../server/sync/sqlite-sync-gateway-adapter');
        await peerDb.initializeSqliteDb({ path });
        try {
            expect(peerDb.getRawDb()).not.toBe(getRawDb());
            await test(new Peer());
        } finally { await peerDb.destroySqliteDb(); }
    }

    it.each(['no-ack', 'stale-ack', 'active-ack', 'fresh-data'])('does not skip versions during retention (%s)', async mode => {
        await push(op('one'), op('two'), op('three'), op('four'));
        if (mode !== 'fresh-data') await run('UPDATE change_log SET created_at=1 WHERE server_version<4');
        if (mode !== 'no-ack') await adapter.updateCursor(event, { scope, historyIncarnation, version: 1, deviceId: 'phone' });
        if (mode === 'stale-ack') await run('UPDATE device_cursors SET updated_at=1');
        await withPeer(async peer => {
            const [page] = await Promise.all([
                pull(1), peer.gcChangeLog(event, { scope, retentionSeconds: 3600 }),
            ]);
            if (page.requiresSnapshot) expect(page.nextCursor).toBe(1);
            else expect(page.changes.map(change => change.serverVersion)).toEqual([2, 3, 4]);
            const after = await pull(1);
            if (mode === 'active-ack' || mode === 'fresh-data') {
                expect(after.changes.map(change => change.serverVersion)).toEqual([2, 3, 4]);
            } else {
                expect(after).toMatchObject({ requiresSnapshot: true, nextCursor: 1, changes: [] });
            }
        });
    });

    it('reads a consistent prefix during overlapping appends and picks up the remainder on the next poll', async () => {
        await push(op('one'));
        await withPeer(async peer => {
            for (let i = 1; i <= 20; i++) {
                const [page] = await Promise.all([
                    pull(i - 1), peer.push(event, { scope, historyIncarnation, ops: [op('next-' + i)] }),
                ]);
                expect([i, i + 1]).toContain(page.nextCursor);
                expect(page.requiresSnapshot).toBe(false);
                expect((await pull(page.nextCursor)).nextCursor).toBe(i + 1);
            }
        });
    });
});
