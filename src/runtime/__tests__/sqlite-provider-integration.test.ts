import { readHistoryIncarnation } from '../server/sync/history-incarnation';
import { validSyncPayload } from '../../../test/support/sync-payload';
/**
 * Integration tests for SQLite provider wiring across store + sync adapter.
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { H3Event } from 'h3';
import { initializeSqliteDb, destroySqliteDb, _resetForTest } from '../server/db/kysely';
import { runMigrations } from '../server/db/migrate';
import { seedMembers } from '../../../test/support/membership';
import { SqliteAuthWorkspaceStore } from '../server/auth/sqlite-auth-workspace-store';
import { SqliteSyncGatewayAdapter } from '../server/sync/sqlite-sync-gateway-adapter';
import { createD1TestDatabase } from '../../../test/support/d1-test-database';

const stubEvent = {} as H3Event;

function makeAuthenticatedEvent(userId: string, workspaceId: string): H3Event {
    return {
        context: {
            __or3_session_context_test: {
                authenticated: true,
                user: { id: userId },
                workspace: { id: workspaceId },
            },
        },
    } as unknown as H3Event;
}

describe('sqlite provider integration', () => {
    let store: SqliteAuthWorkspaceStore;
    let adapter: SqliteSyncGatewayAdapter;

    beforeEach(async () => {
        _resetForTest();
        const db = await initializeSqliteDb({ path: ':memory:' });
        await runMigrations(db);
        store = new SqliteAuthWorkspaceStore();
        adapter = new SqliteSyncGatewayAdapter();
    });

    afterEach(async () => {
        await destroySqliteDb();
    });

    it('runs push -> pull sync flow for a provisioned workspace', async () => {
        const { userId } = await store.getOrCreateUser({
            provider: 'basic-auth',
            providerUserId: 'integration-user',
        });
        const { workspaceId } = await store.getOrCreateDefaultWorkspace(userId);

        const opId = randomUUID();
        const push = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            ops: [
                {
                    id: randomUUID(),
                    tableName: 'threads',
                    operation: 'put',
                    pk: 'thread-1',
                    payload: validSyncPayload("threads", 'thread-1', { id: 'thread-1', title: 'integration' }),
                    stamp: {
                        deviceId: 'device-1',
                        opId,
                        hlc: '2025-01-01T00:00:00.000Z-0000',
                        clock: 1,
                    },
                    createdAt: Math.floor(Date.now() / 1000),
                    attempts: 0,
                    status: 'pending',
                },
            ],
        });

        expect(push.results[0]?.success).toBe(true);

        const pull = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            cursor: 0,
            limit: 10,
        });

        expect(pull.changes.length).toBe(1);
        expect(pull.changes[0]?.pk).toBe('thread-1');
        expect(pull.changes[0]?.stamp.opId).toBe(opId);
        expect(pull.nextCursor).toBe(push.serverVersion);
    });

    it('persists workspace CRUD state and active workspace switching', async () => {
        const { userId } = await store.getOrCreateUser({
            provider: 'basic-auth',
            providerUserId: 'workspace-flow-user',
        });

        const { workspaceId: ws1 } = await store.createWorkspace({
            userId,
            name: 'Workspace One',
        });
        const { workspaceId: ws2 } = await store.createWorkspace({
            userId,
            name: 'Workspace Two',
        });

        await store.updateWorkspace({
            userId,
            workspaceId: ws1,
            name: 'Workspace One Updated',
        });
        await store.setActiveWorkspace({
            userId,
            workspaceId: ws2,
        });
        await store.removeWorkspace({
            userId,
            workspaceId: ws2,
        });

        const workspaces = await store.listUserWorkspaces(userId);
        expect(workspaces.length).toBe(1);
        expect(workspaces[0]?.id).toBe(ws1);
        expect(workspaces[0]?.name).toBe('Workspace One Updated');
        expect(workspaces[0]?.isActive).toBe(true);
    });

    it('supports cursor update and change-log retention guardrails', async () => {
        const { userId } = await store.getOrCreateUser({
            provider: 'basic-auth',
            providerUserId: 'cursor-user',
        });
        const { workspaceId } = await store.getOrCreateDefaultWorkspace(userId);

        const ops = Array.from({ length: 3 }, (_, index) => ({
            id: randomUUID(),
            tableName: 'threads',
            operation: 'put' as const,
            pk: `thread-${index}`,
            payload: validSyncPayload("threads", `thread-${index}`, { id: `thread-${index}`, title: `Thread ${index}` }),
            stamp: {
                deviceId: 'cursor-device',
                opId: randomUUID(),
                hlc: `2025-01-01T00:00:0${index}.000Z-0000`,
                clock: index + 1,
            },
            createdAt: Math.floor(Date.now() / 1000),
            attempts: 0,
            status: 'pending' as const,
        }));

        await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            ops,
        });

        await adapter.updateCursor(makeAuthenticatedEvent(userId, workspaceId), { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            deviceId: 'cursor-device',
            version: 2,
        });

        await adapter.gcChangeLog(stubEvent, {
            scope: { workspaceId },
            retentionSeconds: 86400,
        });

        const pull = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            cursor: 0,
            limit: 10,
        });
        expect(pull.changes.length).toBe(3);
    });
});

describe('sqlite provider D1 integration', () => {
    let store: SqliteAuthWorkspaceStore;
    let adapter: SqliteSyncGatewayAdapter;
    let d1: ReturnType<typeof createD1TestDatabase>;

    beforeEach(async () => {
        _resetForTest();
        d1 = createD1TestDatabase();
        const db = await initializeSqliteDb({
            driver: 'd1',
            d1Database: d1.database,
        });
        await runMigrations(db);
        store = new SqliteAuthWorkspaceStore();
        adapter = new SqliteSyncGatewayAdapter();
    });

    afterEach(async () => {
        await destroySqliteDb();
        d1.close();
    });

    it('pages retained metadata through D1 after pruning and removes winning restorations', async () => {
        const { userId } = await store.getOrCreateUser({
            provider: 'clerk', providerUserId: 'd1-retained-storage',
        });
        const { workspaceId } = await store.getOrCreateDefaultWorkspace(userId);
        const event = makeAuthenticatedEvent(userId, workspaceId);
        const write = async (hash: string, clock: number, operation: 'put' | 'delete') =>
            adapter.push(event, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId },
                ops: [{
                    id: randomUUID(), tableName: 'file_meta', operation, pk: hash,
                    payload: operation === 'put' ? validSyncPayload('file_meta',hash,{ hash, size_bytes: 17, storage_id: 'd1-object' }) : undefined,
                    stamp: { deviceId: 'd1-storage', opId: randomUUID(), clock, hlc: `${clock}000-storage` },
                    createdAt: Math.floor(Date.now() / 1000), attempts: 0, status: 'pending',
                }],
            });
        const known = '1'.repeat(64);
        const unknown = '2'.repeat(64);
        await write(known, 1, 'put');
        await write(known, 2, 'delete');
        await write(unknown, 1, 'delete');
        await d1.database.prepare('DELETE FROM change_log WHERE workspace_id = ?').bind(workspaceId).run();
        await d1.database.prepare('DELETE FROM tombstones WHERE workspace_id = ?').bind(workspaceId).run();
        expect(adapter.capabilities).toMatchObject({ retainedStorageMetadata: 'v1' });
        const request = { scope: { workspaceId }, kind: 'retained_metadata' as const, limit: 1 };
        const first = await adapter.queryCanonicalStorage(event, request);
        expect(first.items).toEqual([{
            kind: 'retained_metadata', hash: known, sizeBytes: 17,
            storageId: 'd1-object', updatedAt: expect.any(Number),
        }]);
        expect(first.hasMore).toBe(true);
        expect(first.nextCursor).toBeTypeOf('string');
        expect(await adapter.queryCanonicalStorage(event, { ...request, cursor: first.nextCursor })).toEqual({
            items: [{ kind: 'retained_metadata', hash: unknown, updatedAt: expect.any(Number) }],
            hasMore: false,
        });
        await expect(adapter.queryCanonicalStorage(event, {
            ...request, scope: { workspaceId: 'foreign' },
        })).rejects.toMatchObject({ statusCode: 403 });
        await write(known, 3, 'put');
        expect(await adapter.queryCanonicalStorage(event, request)).toEqual({
            items: [{ kind: 'retained_metadata', hash: unknown, updatedAt: expect.any(Number) }],
            hasMore: false,
        });
        expect(await adapter.queryCanonicalStorage(event, {
            scope: { workspaceId }, kind: 'live_metadata', hash: known,
        })).toMatchObject({ items: [{ kind: 'metadata', hash: known, sizeBytes: 17 }], hasMore: false });
    });

    it('returns current live and tombstone winners for a replayed D1 push', async () => {
        const { userId } = await store.getOrCreateUser({
            provider: 'clerk', providerUserId: 'd1-replay-user',
        });
        const { workspaceId } = await store.getOrCreateDefaultWorkspace(userId);
        const makePushOp = (clock: number, operation: 'put' | 'delete', title: string) => ({
            id: randomUUID(),
            tableName: 'threads',
            operation,
            pk: 'd1-replay-thread',
            payload: operation === 'put' ? validSyncPayload('threads','d1-replay-thread',{ id: 'd1-replay-thread', title }) : undefined,
            stamp: {
                deviceId: 'd1-replay-device',
                opId: randomUUID(),
                hlc: `${clock}000-d1`,
                clock,
            },
            createdAt: Math.floor(Date.now() / 1000),
            attempts: 0,
            status: 'pending' as const,
        });
        const first = makePushOp(1, 'put', 'first');
        const second = makePushOp(2, 'put', 'second');
        await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId }, ops: [first] });
        await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId }, ops: [second] });
        const liveReplay = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId }, ops: [first],
        });
        expect(liveReplay.results[0]).toMatchObject({
            success: true, replayed: true, applied: false, serverVersion: 1,
            winner: {
                kind: 'put',
                payload: { id: 'd1-replay-thread', title: 'second' },
                revision: { clock: 2, hlc: '2000-d1', opId: second.stamp.opId },
            },
        });
        const deletion = makePushOp(3, 'delete', '');
        await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId }, ops: [deletion] });
        const tombstoneReplay = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId }, ops: [first],
        });
        expect(tombstoneReplay.results[0]).toMatchObject({
            success: true, replayed: true, applied: false,
            winner: {
                kind: 'delete',
                revision: { clock: 3, hlc: '3000-d1', opId: deletion.stamp.opId },
            },
        });
        const stale = makePushOp(2, 'put', 'stale');
        const staleResult = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId }, ops: [stale],
        });
        expect(staleResult.results[0]).toMatchObject({
            success: true, applied: false,
            winner: {
                kind: 'delete',
                revision: { clock: 3, hlc: '3000-d1', opId: deletion.stamp.opId },
            },
        });

        await d1.database.prepare(
            'DELETE FROM tombstones WHERE workspace_id = ? AND table_name = ? AND pk = ?'
        ).bind(workspaceId, 'threads', 'd1-replay-thread').run();
        const afterGc = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId }, ops: [first],
        });
        expect(afterGc.results[0]).toMatchObject({
            success: true, replayed: true, applied: false,
            winner: {
                kind: 'delete',
                revision: { clock: 3, hlc: '3000-d1', opId: deletion.stamp.opId },
            },
        });
    });

    it('runs auth provisioning and push/pull through native D1 operations', async () => {
        const { userId } = await store.getOrCreateUser({
            provider: 'clerk',
            providerUserId: 'd1-integration-user',
        });
        const { workspaceId } = await store.getOrCreateDefaultWorkspace(userId);
        const { workspaceId: extraWorkspaceId } = await store.createWorkspace({
            userId,
            name: 'D1 extra workspace',
        });
        await store.updateWorkspace({
            userId,
            workspaceId: extraWorkspaceId,
            name: 'D1 workspace updated',
        });
        await store.removeWorkspace({ userId, workspaceId: extraWorkspaceId });
        const opId = randomUUID();

        const push = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            ops: [
                {
                    id: randomUUID(),
                    tableName: 'threads',
                    operation: 'put',
                    pk: 'd1-thread-1',
                    payload: validSyncPayload("threads", 'd1-thread-1', { id: 'd1-thread-1', title: 'D1 integration' }),
                    stamp: {
                        deviceId: 'd1-device',
                        opId,
                        hlc: '2025-01-01T00:00:00.000Z-0000',
                        clock: 1,
                    },
                    createdAt: Math.floor(Date.now() / 1000),
                    attempts: 0,
                    status: 'pending',
                },
            ],
        });
        const pull = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            cursor: 0,
            limit: 10,
        });
        const snapshot = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            pageSize: 10,
        });
        await adapter.updateCursor(
            makeAuthenticatedEvent(userId, workspaceId),
            { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId },
                deviceId: 'd1-device',
                version: 1,
            }
        );

        expect(push.results[0]?.success).toBe(true);
        expect(pull.changes).toHaveLength(1);
        expect(pull.changes[0]?.stamp.opId).toBe(opId);
        expect(snapshot.items).toContainEqual(
            expect.objectContaining({ tableName: 'threads', pk: 'd1-thread-1' })
        );
        await expect(store.listUserWorkspaces(userId)).resolves.toEqual([
            expect.objectContaining({ id: workspaceId }),
        ]);
    });

    // A failed write must roll back identity as well as membership. Deleted
    // workspaces cannot admit users. A retry after a transient failure must work.
    it('rolls back a D1 invite admission and retries without exposing the team as the default', async () => {
        const { userId } = await store.getOrCreateUser({ provider: 'clerk', providerUserId: 'owner' });
        const { workspaceId } = await store.getOrCreateDefaultWorkspace(userId);
        const principal = { provider: 'clerk', providerUserId: 'recipient' };
        const invite = { workspaceId, email: 'recipient@example.test', tokenHash: 'd1-private-invite' };
        await store.createInvite({ ...invite, role: 'editor', invitedByUserId: userId, expiresAt: Math.floor(Date.now() / 1000) + 600 });
        await d1.database.prepare(`CREATE TRIGGER fixture_membership_failure BEFORE INSERT ON workspace_members
            BEGIN SELECT RAISE(ABORT, 'fixture membership failure'); END`).run();
        await expect(store.acceptInviteAndProvisionUser({ ...invite, ...principal })).rejects.toThrow('fixture membership failure');
        await expect(store.getUser(principal)).resolves.toBeNull();
        expect(await store.listInvites({ workspaceId, status: 'pending' })).toHaveLength(1);
        await d1.database.prepare('DROP TRIGGER fixture_membership_failure').run();
        await d1.database.prepare('UPDATE workspaces SET deleted = 1 WHERE id = ?').bind(workspaceId).run();
        await expect(store.validateInvite(invite)).resolves.toEqual({ ok: false, reason: 'not_found' });
        await expect(store.acceptInviteAndProvisionUser({ ...invite, ...principal })).resolves.toMatchObject({ ok: false });
        await expect(store.consumeInvite({ ...invite, acceptedUserId: userId })).resolves.toMatchObject({ ok: false });
        await d1.database.prepare('UPDATE workspaces SET deleted = 0 WHERE id = ?').bind(workspaceId).run();
        const result = await store.acceptInviteWithPersonalWorkspace({ ...invite, ...principal });
        if (!result.ok) throw new Error('Expected team membership on retry');
        expect(await store.listUserWorkspaces(result.userId)).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: workspaceId, role: 'editor', isActive: false }),
            expect.objectContaining({ id: result.personalWorkspace?.workspaceId, role: 'owner', isActive: true }),
        ]));
    });

    it('keeps D1 push versions contiguous and accepts invites atomically', async () => {
        const { userId } = await store.getOrCreateUser({
            provider: 'clerk',
            providerUserId: 'd1-version-owner',
            email: 'owner@example.com',
        });
        const { workspaceId } = await store.getOrCreateDefaultWorkspace(userId);
        const ops = [1, 2].map((clock) => ({
            id: randomUUID(),
            tableName: 'threads',
            operation: 'put' as const,
            pk: `d1-version-${clock}`,
            payload: validSyncPayload("threads", `d1-version-${clock}`, { id: `d1-version-${clock}` }),
            stamp: {
                deviceId: 'd1-version-device',
                opId: randomUUID(),
                hlc: `2025-01-01T00:00:0${clock}.000Z-0000`,
                clock,
            },
            createdAt: Math.floor(Date.now() / 1000),
            attempts: 0,
            status: 'pending' as const,
        }));

        const firstPush = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            ops,
        });
        const replay = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            ops: [ops[0]!],
        });

        expect(firstPush.serverVersion).toBe(2);
        expect(firstPush.results.map((result) => result.serverVersion)).toEqual([1, 2]);
        expect(replay).toMatchObject({
            serverVersion: 2,
            results: [{ serverVersion: 1 }],
        });

        const tokenHash = `invite-${randomUUID()}`;
        await store.createInvite({
            workspaceId,
            email: 'invitee@example.com',
            role: 'editor',
            invitedByUserId: userId,
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
            tokenHash,
        });
        const accepted = await store.acceptInviteAndProvisionUser({
            provider: 'clerk',
            providerUserId: 'd1-invited-user',
            email: 'Invitee@Example.com',
            workspaceId,
            tokenHash,
        });

        expect(accepted).toMatchObject({ ok: true, role: 'editor' });
        if (!accepted.ok) throw new Error('Expected D1 invite acceptance');
        await expect(
            store.getWorkspaceRole({ userId: accepted.userId, workspaceId })
        ).resolves.toBe('editor');
    });

    it('scopes D1 notifications and rejects fingerprint reuse', async () => {
        const { userId: alice } = await store.getOrCreateUser({
            provider: 'clerk',
            providerUserId: 'd1-alice',
        });
        const { userId: bob } = await store.getOrCreateUser({
            provider: 'clerk',
            providerUserId: 'd1-bob',
        });
        const { workspaceId } = await store.getOrCreateDefaultWorkspace(alice);
        const aliceEvent = makeAuthenticatedEvent(alice, workspaceId);
        const bobEvent = makeAuthenticatedEvent(bob, workspaceId);
        await seedMembers(workspaceId, bob);
        const now = Math.floor(Date.now() / 1000);
        const makeNote = (userId: string, pk: string, opId = randomUUID()) => ({
            id: randomUUID(),
            tableName: 'notifications' as const,
            operation: 'put' as const,
            pk,
            payload: validSyncPayload('notifications',pk,{ id: pk, title: pk }),
            stamp: {
                deviceId: `${userId}-device`,
                opId,
                hlc: '2025-01-01T00:00:00.000Z-0000',
                clock: 1,
            },
            createdAt: now,
            attempts: 0,
            status: 'pending' as const,
        });

        expect((await adapter.push(aliceEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            ops: [makeNote(alice, 'd1-note-alice')],
        })).results[0]?.success).toBe(true);
        expect((await adapter.push(bobEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            ops: [makeNote(bob, 'd1-note-bob')],
        })).results[0]?.success).toBe(true);

        const alicePull = await adapter.pull(aliceEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            cursor: 0,
            limit: 20,
        });
        expect(alicePull.changes.filter((c) => c.tableName === 'notifications').map((c) => c.pk))
            .toEqual(['d1-note-alice']);

        const sharedOpId = randomUUID();
        const original = {
            id: randomUUID(),
            tableName: 'threads' as const,
            operation: 'put' as const,
            pk: 'd1-fp',
            payload: validSyncPayload('threads','d1-fp',{ id: 'd1-fp', title: 'original' }),
            stamp: {
                deviceId: 'd1-fp-device',
                opId: sharedOpId,
                hlc: '2025-01-01T00:00:00.000Z-0000',
                clock: 1,
            },
            createdAt: now,
            attempts: 0,
            status: 'pending' as const,
        };
        await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId }, ops: [original] });
        const conflict = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
            scope: { workspaceId },
            ops: [{
                ...original,
                id: randomUUID(),
                pk: 'd1-fp-other',
                payload: { id: 'd1-fp-other', title: 'other' },
            }],
        });
        expect(conflict.results[0]).toMatchObject({
            success: false,
            errorCode: 'CONFLICT',
        });
    });
});
