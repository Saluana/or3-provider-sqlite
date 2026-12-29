import { readHistoryIncarnation } from '../server/sync/history-incarnation';
import { validSyncPayload } from '../../../test/support/sync-payload';
/**
 * Unit tests for SqliteSyncGatewayAdapter.
 *
 * Covers push idempotency, LWW, pull pagination, cursor updates, and GC safety.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql, type Kysely } from 'kysely';
import { initializeSqliteDb, getSqliteDb, getRawDb, destroySqliteDb, _resetForTest } from '#sqlite-runtime/server/db/kysely';
import { createD1TestDatabase } from '../../../test/support/d1-test-database';
import { runMigrations } from '#sqlite-runtime/server/db/migrate';
import { seedMembers } from '../../../test/support/membership';
import { up as reconcileVerifiedStorage } from '#sqlite-runtime/server/db/migrations/027_verified_storage_usage';
import { SqliteSyncGatewayAdapter } from '#sqlite-runtime/server/sync/sqlite-sync-gateway-adapter';
import type {
    PendingOp,
    PullRequest,
    PushBatch,
    SnapshotItem,
    SnapshotResponse,
} from '~~/shared/sync/types';
import type { H3Event } from 'h3';
import { verifySyncContract } from '~~/shared/testing/contracts/sync';
import { incomingRevisionWins } from '~~/shared/sync/revision';
import { SqliteBackgroundJobProvider } from '#sqlite-runtime/server/background-jobs/sqlite-provider';
import { reconcileBackgroundJobHistory, retainBackgroundToolResult } from '~~/server/utils/background-jobs/history';
import { prepareToolResultStorage, readToolResultStorage } from '~~/shared/chat/tool-result-artifact';
import { registerSyncGatewayAdapter } from '~~/server/sync/gateway/registry';
import type { CanonicalGenerationSnapshot, ChatGenerationAdmissionEnvelope } from '~~/shared/chat/background-history';
import type { RequestUsage } from '~~/shared/chat/compaction';
import type { TerminalGenerationSnapshot } from '~~/server/utils/background-jobs/types';

const webhookMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('~~/server/utils/webhooks/runtime', async (importOriginal) => ({
    ...await importOriginal<Record<string, unknown>>(), emitWebhookSystemHook: webhookMock,
}));

const WORKSPACE_ID = 'ws-test-1';
const DEVICE_A = 'device-a';
const DEVICE_B = 'device-b';

// Stub H3Event — adapter doesn't use it for SQLite (no token resolution needed)
const stubEvent = {} as H3Event;
const SESSION_USERS = ['user-a', 'user-b', 'user-alice', 'user-bob', 'user-snapshot', 'writer-a', 'writer-b'];

let adapter: SqliteSyncGatewayAdapter;
let d1TestDatabase: ReturnType<typeof createD1TestDatabase> | undefined;

async function useD1TestDatabase(): Promise<void> {
    await destroySqliteDb();
    d1TestDatabase = createD1TestDatabase();
    const db = await initializeSqliteDb({ driver: 'd1', d1Database: d1TestDatabase.database });
    await runMigrations(db);
    await seedMembers(WORKSPACE_ID, ...SESSION_USERS);
}

function makeOp(overrides: Partial<PendingOp> & { tableName: string; pk: string }): PendingOp {
    return {
        id: randomUUID(),
        tableName: overrides.tableName,
        operation: overrides.operation ?? 'put',
        pk: overrides.pk,
        payload: validSyncPayload(overrides.tableName, overrides.pk, overrides.payload ?? { id: overrides.pk, title: 'test' }),
        stamp: {
            deviceId: overrides.stamp?.deviceId ?? DEVICE_A,
            opId: overrides.stamp?.opId ?? randomUUID(),
            hlc: overrides.stamp?.hlc ?? '2025-01-01T00:00:00.000Z-0000',
            clock: overrides.stamp?.clock ?? 1,
        },
        createdAt: Math.floor(Date.now() / 1000),
        attempts: 0,
        status: 'pending',
    };
}

function makeBatch(ops: PendingOp[]): PushBatch {
    return {
        scope: { workspaceId: WORKSPACE_ID },
        ops,
    };
}

function setWorkspaceVersion(version: number, workspaceId = WORKSPACE_ID): void {
    getRawDb().prepare(
        `INSERT INTO server_version_counter (workspace_id, value) VALUES (?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET value = excluded.value`
    ).run(workspaceId, version);
}

function makeSessionEvent(userId: string, workspaceId = WORKSPACE_ID): H3Event {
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

beforeEach(async () => {
    _resetForTest();
    const db = await initializeSqliteDb({ path: ':memory:' });
    await runMigrations(db);
    await seedMembers(WORKSPACE_ID, ...SESSION_USERS);
    adapter = new SqliteSyncGatewayAdapter();
});

afterEach(async () => {
    vi.unstubAllEnvs();
    await destroySqliteDb();
    d1TestDatabase?.close();
    d1TestDatabase = undefined;
});

describe('SqliteSyncGatewayAdapter', () => {
    // Security failures: normalized legacy membership omitted, extension/invalid
    // entries counted as chats, ambiguous owners guessed, or explicit pointers
    // overridden by stale associations.
    it.each([
        { label: 'plain strings', data: ['legacy'] },
        { label: 'padded strings', data: [' legacy '] },
        { label: 'padded object IDs', data: [{ id: ' legacy ' }] },
        { label: 'normalized kinds', data: [{ id: ' legacy ', kind: ' CHAT ' }] },
        { label: 'encoded normalized memberships', data: JSON.stringify([{ id: ' legacy ', kind: ' CHAT ' }]) },
    ])('resolves canonical project ownership for $label in the authorized storage snapshot', async ({ data }) => {
        const raw = getRawDb();
        raw.prepare('INSERT OR IGNORE INTO workspaces (id, name, owner_user_id) VALUES (?, ?, ?)').run(WORKSPACE_ID, 'Projects', 'owner');
        raw.prepare('INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)').run('owner-member', WORKSPACE_ID, 'owner', 'owner');
        const actor = { userId: 'owner', workspaceId: WORKSPACE_ID };
        await adapter.push(stubEvent, { ...makeBatch([makeOp({tableName:'threads',pk:'legacy',payload:{id:'legacy'}})]), historyIncarnation: await readHistoryIncarnation() });
        const read = () => adapter.readChatHistory(actor, {kind:'thread',thread_id:'legacy'});
        expect(await read()).toMatchObject({project_ownership:'resolved',thread:{project_id:null}});
        await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), ...makeBatch([makeOp({ tableName: 'projects', pk: 'extensions', payload: { id: 'extensions', data: [
            { id: 'legacy', kind: 'plugin-resource' }, { id: 'legacy', kind: 'doc' }, { id: 'legacy', kind: 'file' },
            { id: 'legacy', kind: null }, { id: 123, kind: 'chat' }, [], null,
        ] } })]), workspaceItemCapability: 'v1' });
        expect(await read()).toMatchObject({project_ownership:'resolved',thread:{project_id:null}});
        for (const id of ['one', 'two']) {
            await adapter.push(stubEvent, { ...makeBatch([makeOp({tableName:'projects',pk:id,payload:{id,name:id,data:id === 'one' ? data : JSON.stringify([{id:'legacy'}])}})]), historyIncarnation: await readHistoryIncarnation() });
            expect(await read()).toMatchObject(id === 'one' ? {project_ownership:'resolved',thread:{project_id:'one'}} : {project_ownership:'conflict'});
        }
        await adapter.push(stubEvent, { ...makeBatch([makeOp({tableName:'projects',pk:'chosen',payload:{id:'chosen',name:'Chosen',data:[]}})]), historyIncarnation: await readHistoryIncarnation() });
        await adapter.push(stubEvent, { ...makeBatch([makeOp({tableName:'threads',pk:'legacy',stamp:{deviceId:DEVICE_A,opId:randomUUID(),clock:3,hlc:'2026-10-05T00:00:00.000Z-0000'},payload:{id:'legacy',project_id:'chosen'}})]), historyIncarnation: await readHistoryIncarnation() });
        expect(await read()).toMatchObject({project_ownership:'resolved',thread:{project_id:'chosen'}});
    });
    it.each(['not-json', {}, null, 'oversized', 'wrong-identity'])('reports unresolved legacy ownership for malformed project data %j without failing independent reads', async data => {
        const raw = getRawDb();
        raw.prepare('INSERT OR IGNORE INTO workspaces (id, name, owner_user_id) VALUES (?, ?, ?)').run(WORKSPACE_ID, 'Projects', 'owner');
        raw.prepare('INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)').run('owner-member', WORKSPACE_ID, 'owner', 'owner');
        const actor = { userId: 'owner', workspaceId: WORKSPACE_ID };
        await adapter.push(stubEvent, { ...makeBatch([
            makeOp({ tableName: 'projects', pk: 'broken', payload: { id: 'broken', data: [] } }),
            makeOp({ tableName: 'projects', pk: 'chosen', payload: { id: 'chosen', data: [] } }),
            makeOp({ tableName: 'threads', pk: 'legacy', payload: { id: 'legacy' } }),
            makeOp({ tableName: 'threads', pk: 'explicit', payload: { id: 'explicit', project_id: 'chosen' } }),
        ]), historyIncarnation: await readHistoryIncarnation() });
        raw.prepare("UPDATE s_projects SET data_json = ? WHERE id = 'broken'").run(data === null ? '{broken' : JSON.stringify({ id: data === 'wrong-identity' ? 'other' : 'broken',
            data: data === 'oversized' || data === 'wrong-identity' ? [] : data,
            ...(data === 'oversized' ? { padding: 'x'.repeat(262144) } : {}),
        }));
        await expect(adapter.readChatHistory(actor, { kind: 'thread', thread_id: 'legacy' }))
            .resolves.toMatchObject({ status: 'scope_incomplete' });
        await expect(adapter.readChatHistory(actor, { kind: 'thread', thread_id: 'explicit' }))
            .resolves.toMatchObject({ status: 'ok', project_ownership: 'resolved', thread: { project_id: 'chosen' } });
        await expect(adapter.readChatHistory(actor, { kind: 'thread', thread_id: 'missing' }))
            .resolves.toMatchObject({ status: 'ok', thread: undefined });
        await expect(adapter.readChatHistory(actor, { kind: 'messages', message_ids: ['independent'] }))
            .resolves.toMatchObject({ status: 'ok', messages: [] });
    });

    it('ends an exactly full chat page without encoding a redundant continuation', async () => {
        const raw = getRawDb();
        raw.prepare('INSERT OR IGNORE INTO workspaces (id, name, owner_user_id) VALUES (?, ?, ?)').run(WORKSPACE_ID, 'Messages', 'owner');
        raw.prepare('INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)').run('owner-member', WORKSPACE_ID, 'owner', 'owner');
        const actor = { userId: 'owner', workspaceId: WORKSPACE_ID };
        const query = { kind: 'thread_page' as const, thread_id: 'thread', limit: 1 };
        await adapter.push(stubEvent, { ...makeBatch(['a', 'b'].map(id => makeOp({
            tableName: 'messages', pk: id, payload: { id, thread_id: 'thread', index: 1, order_key: id === 'a' ? 'x'.repeat(2048) : 'y' },
        }))), historyIncarnation: await readHistoryIncarnation() });
        const { encodeCanonicalChatSeek } = await import('~~/shared/chat/history-reader');
        const first = await adapter.readChatHistory(actor, { ...query,
            cursor: encodeCanonicalChatSeek({ thread_id: query.thread_id, backward: true }) });
        expect(first.messages?.map(row => row.id)).toEqual(['b']);
        expect(first.next_cursor).toBeTruthy();
        const last = await adapter.readChatHistory(actor, { ...query, cursor: first.next_cursor });
        expect(last.messages?.map(row => row.id)).toEqual(['a']);
        expect(last.next_cursor).toBeUndefined();
    });

    it('reads a delete-before-put placeholder beside a live canonical sibling', async () => {
        const raw = getRawDb();
        raw.prepare('INSERT OR IGNORE INTO workspaces (id, name, owner_user_id) VALUES (?, ?, ?)').run(WORKSPACE_ID, 'Messages', 'owner');
        raw.prepare('INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)').run('owner-member', WORKSPACE_ID, 'owner', 'owner');
        await adapter.push(stubEvent, { ...makeBatch([
            makeOp({ tableName: 'messages', pk: 'absent', operation: 'delete', payload: undefined }),
            makeOp({ tableName: 'messages', pk: 'live', payload: { id: 'live', thread_id: 'thread', index: 0 } }),
        ]), historyIncarnation: await readHistoryIncarnation() });
        const result = await adapter.readChatHistory({ userId: 'owner', workspaceId: WORKSPACE_ID }, { kind: 'messages', message_ids: ['absent', 'live'] });
        expect(result.status).toBe('ok');
        expect(result.messages).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: 'absent', deleted: true, clock: 1 }),
            expect.objectContaining({ id: 'live', deleted: false }),
        ]));
        raw.prepare("UPDATE s_messages SET data_json = ? WHERE id = 'live'").run('{"id":"contradiction"}');
        await expect(adapter.readChatHistory({ userId: 'owner', workspaceId: WORKSPACE_ID }, { kind: 'messages', message_ids: ['live'] }))
            .rejects.toThrow('Canonical history identity mismatch');
    });

    // A deleted/missing owner releases the chat even if LWW preserved its old
    // pointer. A same-ID project in another workspace cannot retain ownership,
    // and legacy membership must not override an explicit released pointer.
    it.each(['missing', 'deleted', 'foreign'] as const)(
        'releases canonical chats with an explicit %s project owner', async (state) => {
            const raw = getRawDb();
            raw.prepare('INSERT OR IGNORE INTO workspaces (id, name, owner_user_id) VALUES (?, ?, ?)').run(WORKSPACE_ID, 'Projects', 'owner');
            raw.prepare('INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)').run('owner-member', WORKSPACE_ID, 'owner', 'owner');
            await adapter.push(stubEvent, { ...makeBatch([
                makeOp({ tableName: 'threads', pk: 'released-chat', payload: { id: 'released-chat', project_id: 'old-owner' } }),
                makeOp({ tableName: 'projects', pk: 'stale-folder', payload: { id: 'stale-folder', data: ['released-chat'] } }),
            ]), historyIncarnation: await readHistoryIncarnation() });
            if (state !== 'missing') {
                const scope = { workspaceId: state === 'foreign' ? 'another-workspace' : WORKSPACE_ID };
                await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope, ops: [makeOp({ tableName: 'projects', pk: 'old-owner', payload: { id: 'old-owner', data: [] } })] });
                if (state === 'deleted') await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope, ops: [makeOp({ tableName: 'projects', pk: 'old-owner', operation: 'delete',
                    stamp: { deviceId: DEVICE_A, opId: randomUUID(), clock: 2, hlc: '2026-10-05T00:00:00.000Z-0000' } })] });
            }
            expect(await adapter.readChatHistory({ userId: 'owner', workspaceId: WORKSPACE_ID }, { kind: 'thread', thread_id: 'released-chat' }))
                .toMatchObject({ project_ownership: 'resolved', thread: { project_id: null } });
        });
    describe.runIf(process.env.OR3_CANONICAL_ARTIFACTS === 'true')('source-built canonical history reader', () => {
        it('roundtrips a real local compacted fork through built canonical storage, partial second-client delivery and reconnect', async () => {
            const indexedDbFixture = 'fake-indexeddb/auto';
            await import(indexedDbFixture);
            const { getDb, setActiveWorkspaceDb, evictWorkspaceDb, Or3DB } = await import('~~/app/db/client');
            const { createHookEngine } = await import('~~/app/core/hooks/hooks');
            const { createTypedHookEngine } = await import('~~/app/core/hooks/typed-hooks');
            const { setHookEngine } = await import('~~/app/core/hooks/useHooks');
            const { captureCompaction, validateCompactionSummary, createCompactedFork } = await import('~~/app/db/compaction');
            const { resolveThreadProjection } = await import('~~/app/utils/chat/compaction/history');
            const { ConflictResolver } = await import('~~/app/core/sync/conflict-resolver');
            const { applySnapshotChain } = await import('~~/app/core/sync/snapshot-applier');
            const { captureUsagePrefix, attachRequestUsage } = await import('~~/shared/chat/request-usage');
            const { getHookBridge, _resetHookBridge } = await import('~~/app/core/sync/hook-bridge');
            const workspace = `roundtrip-${randomUUID()}`; const local = setActiveWorkspaceDb(workspace);
            let second = new Or3DB(`roundtrip-second-${randomUUID()}`);
            setHookEngine(createTypedHookEngine(createHookEngine()));
            await local.open(); await second.open();
            getRawDb().prepare('INSERT OR IGNORE INTO workspaces (id, name, owner_user_id) VALUES (?, ?, ?)').run(workspace, 'Disposable roundtrip', 'roundtrip-user');
            getRawDb().prepare('INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)').run('roundtrip-member', workspace, 'roundtrip-user', 'owner');
            try {
                getHookBridge(local).start();
                await local.transaction('rw', local.threads, local.messages, local.pending_ops, local.tombstones, local.sync_state, async () => {
                    await local.threads.put({ id: 'roundtrip-root', title: 'Roundtrip', status: 'ready', created_at: 1, updated_at: 1, clock: 1, deleted: false, pinned: false, forked: false });
                    for (let index = 0; index < 4; index++) await local.messages.put({ id: `roundtrip-${index}`, thread_id: 'roundtrip-root', role: index % 2 ? 'assistant' : 'user', index,
                        pending: false, deleted: false, created_at: 1, updated_at: 1, clock: 1, data: { content: `Original ${index} ${'Preserve exact source context '.repeat(100)}` } });
                });
                const capture = await captureCompaction({ sourceThreadId: 'roundtrip-root', anchorMessageId: 'roundtrip-3', model: 'scripted-model', db: getDb() });
                const summary = await validateCompactionSummary(capture, JSON.stringify({ summary_markdown: '## Objective\nRoundtrip.\n## Important Details\nPreserve files.\n## Work State\nPending.\n## Next Move\nContinue.\n## Relevant Files\nNone.',
                    landmarks: [{ message_id: 'roundtrip-0', kind: 'decision', summary: 'Preserve exact source context' }] }), { targetTokens: 4096, countText: async (text) => Math.ceil(text.length / 4) });
                const child = await createCompactedFork({ capture, summary });
                const pushed = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: workspace }, ops: await local.pending_ops.toArray() });
                expect(pushed.results.every((result) => result.success)).toBe(true);
                const actor = { userId: 'roundtrip-user', workspaceId: workspace };
                expect((await adapter.readChatHistory(actor, { kind: 'thread', thread_id: child.thread.id })).thread).toMatchObject({ branch_mode: 'compacted', summary_message_id: child.summary.id, parent_thread_id: 'roundtrip-root' });
                const event = makeSessionEvent(actor.userId, workspace);
                const pulled = await adapter.pull(event, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: workspace }, cursor: 0, limit: 100 });
                const resolver = new ConflictResolver(second);
                const summaryChanges = pulled.changes.filter((change) => change.pk === child.summary.id);
                const partial = await resolver.applyChanges(pulled.changes.filter((change) => change.pk !== child.summary.id));
                expect(partial.skipped).toBe(0);
                await expect(resolveThreadProjection(child.thread.id, second)).rejects.toThrow(/summary/i);
                expect((await resolver.applyChanges(summaryChanges)).skipped).toBe(0);
                expect((await resolveThreadProjection(child.thread.id, second)).messages.map((row) => row.id)).toEqual([child.summary.id]);
                const prefix = await captureUsagePrefix({ model: 'scripted-model', messages: [{ role: 'system', content: summary.content }, { role: 'user', content: 'Continue summary' }], countText: async text => Math.ceil(text.length / 4) });
                const measured = attachRequestUsage(prefix, { prompt_tokens: 300, completion_tokens: 20 }, { requestId: 'roundtrip-request', iteration: 1, measuredAt: 1000 });
                expect(measured).toBeTruthy();
                const admission: ChatGenerationAdmissionEnvelope = { version: 1, kind: 'new-turn', admissionId: 'roundtrip-admission', generationId: 'roundtrip-generation', workspaceId: workspace, threadId: child.thread.id, messageId: 'roundtrip-answer',
                    thread: { ...child.thread, clock: 2 }, userMessage: validSyncPayload("messages", 'roundtrip-user-message', { id: 'roundtrip-user-message', clock: 1, thread_id: child.thread.id, role: 'user', index: 1, created_at: 2, updated_at: 2, pending: false, deleted: false, data: { content: 'Continue summary' } }),
                    assistantMessage: validSyncPayload("messages", 'roundtrip-answer', { id: 'roundtrip-answer', clock: 1, thread_id: child.thread.id, role: 'assistant', index: 2, created_at: 2, updated_at: 2, pending: true, deleted: false, stream_id: 'roundtrip-generation', data: { content: '', generation_id: 'roundtrip-generation', generation_state: 'streaming', custom_metadata: { keep: true } } }) };
                await adapter.admitChatGeneration(actor, admission);
                await adapter.finalizeChatGeneration(actor, { admission, snapshot: { status: 'complete', content: 'Continued from summary', reasoning: '', completedAt: 1001, usage: measured } });
                const completed = await adapter.pull(event, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: workspace }, cursor: pulled.nextCursor, limit: 100 });
                expect((await resolver.applyChanges(completed.changes)).skipped).toBe(0);
                expect((await second.messages.get('roundtrip-answer'))?.data).toMatchObject({ usage: measured, custom_metadata: { keep: true } });
                const secondName = second.name; second.close(); second = new Or3DB(secondName); await second.open();
                const pages: SnapshotResponse[] = []; let pageToken: string | undefined;
                do { const page = await adapter.snapshot(event, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: workspace }, pageSize: 2, pageToken }); pages.push(page); pageToken = page.nextPageToken ?? undefined; } while (pageToken);
                await applySnapshotChain(second, pages, { workspaceId: workspace }, DEVICE_B, () => true, ['threads', 'messages']);
                expect((await resolveThreadProjection(child.thread.id, second)).messages.map((row) => row.id)).toEqual([child.summary.id, 'roundtrip-user-message', 'roundtrip-answer']);
                expect((await second.messages.get('roundtrip-answer'))?.data).toMatchObject({ usage: measured });
                // Disposable canonical purge, followed by the actual authoritative snapshot path.
                getRawDb().prepare("DELETE FROM s_messages WHERE workspace_id = ? AND json_extract(data_json, '$.thread_id') = ?").run(workspace, 'roundtrip-root');
                getRawDb().prepare('DELETE FROM s_threads WHERE workspace_id = ? AND id = ?').run(workspace, 'roundtrip-root');
                expect((await adapter.readChatHistory(actor, { kind: 'messages', message_ids: ['roundtrip-0'] })).messages).toEqual([]);
                const purgedPages: SnapshotResponse[] = []; pageToken = undefined;
                do { const page = await adapter.snapshot(event, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: workspace }, pageSize: 2, pageToken }); purgedPages.push(page); pageToken = page.nextPageToken ?? undefined; } while (pageToken);
                await applySnapshotChain(second, purgedPages, { workspaceId: workspace }, DEVICE_B, () => true, ['threads', 'messages']);
                expect(await second.threads.get('roundtrip-root')).toBeUndefined(); expect(await second.messages.get('roundtrip-0')).toBeUndefined();
                // Display retains the saved summary, but requests must refuse
                // inherited context whose project provenance was purged.
                await expect(resolveThreadProjection(child.thread.id, second)).rejects.toMatchObject({ code: 'scope_incomplete' });
                expect((await resolveThreadProjection(child.thread.id, second, undefined, { projectProvenance: false })).messages.map(row => row.id))
                    .toEqual([child.summary.id, 'roundtrip-user-message', 'roundtrip-answer']);
                expect(await second.pending_ops.count()).toBe(0);
                expect(await local.messages.count()).toBe(5);
            } finally {
                _resetHookBridge(); second.close(); await second.delete(); setActiveWorkspaceDb(null); evictWorkspaceDb(workspace); await local.delete(); setHookEngine(null);
            }
        });
        it('reads materialized workspace rows after log deletion, pages legacy ties both ways, and rechecks revocation', async () => {
            const artifactDb = await import('../../../dist/runtime/server/db/kysely.js');
            const artifactMigrations = await import('../../../dist/runtime/server/db/migrate.js');
            const artifact = await import('../../../dist/runtime/server/sync/sqlite-sync-gateway-adapter.js');
            const reader = new artifact.SqliteSyncGatewayAdapter();
            await artifactMigrations.runMigrations(await artifactDb.initializeSqliteDb({ path: ':memory:' }));
            try {
                const raw = artifactDb.getRawDb();
                raw.prepare('INSERT OR IGNORE INTO workspaces (id, name, owner_user_id) VALUES (?, ?, ?)').run(WORKSPACE_ID, 'Disposable canonical', 'canonical-user');
                raw.prepare('INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)').run('canonical-member', WORKSPACE_ID, 'canonical-user', 'owner');
                const actor = { userId: 'canonical-user', workspaceId: WORKSPACE_ID };
                const metadata = { branch_mode: 'compacted', root_thread_id: 'root', summary_message_id: 'summary',
                    parent_thread_id: 'root', anchor_message_id: 'anchor', anchor_index: 9 };
                const rows = [makeOp({ tableName: 'threads', pk: 'canonical-thread', payload: { id: 'canonical-thread', ...metadata } }),
                    ...Array.from({ length: 140 }, (_, index) => makeOp({ tableName: 'messages', pk: `canonical-${String(index).padStart(3, '0')}`,
                        payload: { id: `canonical-${String(index).padStart(3, '0')}`, thread_id: 'canonical-thread', index: Math.floor(index / 2),
                            ...(index % 2 ? { order_key: 'ordered' } : {}), role: 'assistant', clock: 1, data: { content: `evidence ${index}` } } }))];
                const artifactHistory = await import('../../../dist/runtime/server/sync/history-incarnation.js');
                await reader.push(stubEvent, { ...makeBatch(rows), historyIncarnation: await artifactHistory.readHistoryIncarnation() });
                // Content history is independent from retained replication logs.
                raw.exec('DELETE FROM change_log');
                const before = await reader.readChatHistory(actor, { kind: 'thread', thread_id: 'canonical-thread' });
                expect(before.thread).toMatchObject(metadata);
                const first = await reader.readChatHistory(actor, { kind: 'thread_page', thread_id: 'canonical-thread', limit: 100 });
                const second = await reader.readChatHistory(actor, { kind: 'thread_page', thread_id: 'canonical-thread', limit: 100, cursor: first.next_cursor });
                expect([...first.messages!, ...second.messages!].map((row) => row.id)).toEqual(rows.slice(1).map((row) => row.pk));
                const { encodeCanonicalChatSeek } = await import('~~/shared/chat/history-reader');
                const backward = await reader.readChatHistory(actor, { kind: 'thread_page', thread_id: 'canonical-thread', limit: 2,
                    cursor: encodeCanonicalChatSeek({ thread_id: 'canonical-thread', backward: true, key: [1, '', 'canonical-002'] }) });
                expect(backward.messages!.map((row) => row.id)).toEqual(['canonical-001', 'canonical-000']);
                const byId = await reader.readChatHistory(actor, { kind: 'messages', message_ids: ['canonical-000', 'unknown'] });
                expect(byId.messages).toHaveLength(1);
                const foreign = await reader.readChatHistory({ ...actor, workspaceId: 'foreign' }, { kind: 'messages', message_ids: ['canonical-000'] }).catch((error: Error) => error.message);
                expect(foreign).toContain('Forbidden');
                const canceled = new AbortController(); canceled.abort();
                await expect(reader.readChatHistory(actor, { kind: 'thread', thread_id: 'canonical-thread' }, canceled.signal)).rejects.toThrow();
                raw.prepare("UPDATE s_messages SET clock = clock + 1 WHERE workspace_id = ? AND id = 'canonical-000'").run(WORKSPACE_ID);
                const after = await reader.readChatHistory(actor, { kind: 'thread', thread_id: 'canonical-thread' });
                expect(after.revision).not.toBe(before.revision);
                const plan = raw.prepare(`EXPLAIN QUERY PLAN SELECT id FROM s_messages WHERE workspace_id = ?
                    AND json_extract(data_json, '$.thread_id') = ? ORDER BY json_extract(data_json, '$.index'),
                    COALESCE(json_extract(data_json, '$.order_key'), ''), id LIMIT 100`).all(WORKSPACE_ID, 'canonical-thread');
                expect(JSON.stringify(plan)).toContain('s_messages_history_order');
                expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE');
                raw.prepare("DELETE FROM workspace_members WHERE id = 'canonical-member'").run();
                await expect(reader.readChatHistory(actor, { kind: 'messages', message_ids: ['canonical-000'] })).rejects.toThrow('Forbidden');
            } finally { await artifactDb.destroySqliteDb(); }
        });
    });
    describe('durable background usage finalization', () => {
        let directory: string;
        let databasePath: string;
        const actor = { userId: 'usage-owner', workspaceId: WORKSPACE_ID };
        const usage: RequestUsage = {
            prompt_tokens: 400, completion_tokens: 35, model: 'test-model', request_id: 'request-1',
            iteration: 1, measured_at: 1_800_000_000_000, prefix_message_count: 4,
            prefix_hash: 'prefix-1', configuration_hash: 'config-1', input_estimate_tokens: 390,
        };
        function admission(): ChatGenerationAdmissionEnvelope {
            return {
                version: 1, kind: 'new-turn', admissionId: 'usage-admission', generationId: 'usage-generation',
                workspaceId: WORKSPACE_ID, threadId: 'usage-thread', messageId: 'usage-assistant',
                thread: validSyncPayload("threads", 'usage-thread', { id: 'usage-thread', clock: 1, title: 'Usage conversation' }),
                userMessage: validSyncPayload("messages", 'usage-user', { id: 'usage-user', thread_id: 'usage-thread', role: 'user', clock: 1, data: { content: 'question' } }),
                assistantMessage: validSyncPayload("messages", 'usage-assistant', { id: 'usage-assistant', thread_id: 'usage-thread', role: 'assistant', clock: 1,
                    pending: true, data: { content: '', generation_id: 'usage-generation', compaction: { version: 1, marker: 'retained' }, custom_metadata: { keep: true } } }),
            };
        }
        const snapshot = (status: CanonicalGenerationSnapshot['status'] = 'complete'): CanonicalGenerationSnapshot & TerminalGenerationSnapshot => ({
            status, content: 'canonical answer', reasoning: 'canonical reason', usage, completedAt: 1_800_000_000_000,
            toolCalls: [{ id: 'call-1', name: 'tool', status: 'complete', result: 'result' }],
            error: status === 'error' ? 'upstream interrupted' : undefined,
        });
        async function reopen() {
            await destroySqliteDb();
            await runMigrations(await initializeSqliteDb({ path: databasePath }));
            adapter = new SqliteSyncGatewayAdapter();
            registerSyncGatewayAdapter({ id: 'sqlite', create: () => adapter });
        }
        async function readCanonical() {
            const pulled = await adapter.pull(makeSessionEvent(actor.userId), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID }, cursor: 0, limit: 100,
            });
            const page = await adapter.snapshot(makeSessionEvent(actor.userId), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID }, pageSize: 100,
            });
            const item = page.items.find((entry: SnapshotItem) => entry.kind === 'row' && entry.pk === 'usage-assistant');
            const last = pulled.changes.filter((entry) => entry.pk === 'usage-assistant').at(-1);
            expect(item?.kind).toBe('row');
            if (!item || item.kind !== 'row') throw new Error('Missing canonical assistant');
            expect(last?.payload).toEqual(item.payload);
            if (!item.payload || typeof item.payload !== 'object' || Array.isArray(item.payload)) throw new Error('Invalid canonical payload');
            const payload = item.payload as Record<string, unknown>;
            if (!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) throw new Error('Invalid canonical data');
            return { ...payload, data: payload.data as Record<string, unknown> };
        }
        beforeEach(async () => {
            await destroySqliteDb();
            directory = await mkdtemp(join(tmpdir(), 'or3-sqlite-finalization-'));
            databasePath = join(directory, 'history.sqlite');
            await reopen();
            getRawDb().prepare('INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)')
                .run('usage-membership', WORKSPACE_ID, actor.userId, 'owner');
        });
        afterEach(async () => {
            await destroySqliteDb();
            await rm(directory, { recursive: true, force: true });
        });

        it('rejects a reader-invalid finalized payload before any durable mutation', async () => {
            const history = admission();
            await adapter.admitChatGeneration(actor,history);
            const raw = getRawDb();
            raw.prepare("UPDATE s_messages SET data_json = json_set(data_json, '$.role', 42) WHERE id = ?").run(history.messageId);
            const state = () => ['server_version_counter','change_log','s_messages','background_generation_receipts']
                .map(table => raw.prepare(`SELECT * FROM ${table}`).all());
            const before = state();
            await expect(adapter.finalizeChatGeneration(actor,{admission:history,snapshot:snapshot()})).rejects.toMatchObject({code:'VALIDATION_ERROR'});
            expect(state()).toEqual(before);
        });

        it.each(['clock', 'version'] as const)('rejects terminal %s exhaustion without changing durable state', async exhausted => {
            const history = admission();
            history.assistantMessage.clock = exhausted === 'clock' ? Number.MAX_SAFE_INTEGER - 2 : 1;
            await adapter.admitChatGeneration(actor, history);
            if (exhausted === 'clock') {
                history.assistantMessage.clock = Number.MAX_SAFE_INTEGER;
                getRawDb().prepare("UPDATE s_messages SET clock = ?, data_json = json_set(data_json, '$.clock', ?) WHERE id = ?")
                    .run(Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER,history.messageId);
            }
            if (exhausted === 'version') setWorkspaceVersion(Number.MAX_SAFE_INTEGER);
            const raw = getRawDb();
            const state = () => ['server_version_counter', 'change_log', 's_messages', 'background_generation_receipts']
                .map(table => raw.prepare(`SELECT * FROM ${table}`).all());
            const before = state();
            await expect(adapter.finalizeChatGeneration(actor, { admission: history, snapshot: snapshot() }))
                .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
            expect(state()).toEqual(before);
        });

        it('retains tool output atomically in canonical KV, replays after reopen and refuses deleted rows or revoked access', async () => {
            const history = admission();
            const jobs = new SqliteBackgroundJobProvider();
            const id = await jobs.createJob({ userId: actor.userId, threadId: history.threadId, messageId: history.messageId,
                generationId: history.generationId, model: 'test-model', kind: 'chat', syncProviderId: 'sqlite', historyPhase: 'admission_pending',
                execution: { version: 1, workspaceId: WORKSPACE_ID, history, body: { messages: [] }, referer: 'https://example.test', apiKeyCiphertext: 'test-only' } });
            expect(await reconcileBackgroundJobHistory(jobs, (await jobs.getJob(id, actor.userId))!)).toBe('ready');
            const job = (await jobs.getJob(id, actor.userId))!;
            const content = 'research with escape " and unicode 🌱 '.repeat(4000);
            const prepared = await prepareToolResultStorage(content, { threadId: history.threadId, parentAssistantId: history.messageId, callId: 'call-1' });
            expect(prepared.rows.length).toBeGreaterThan(1);
            const before = (getRawDb().prepare('SELECT value FROM server_version_counter WHERE workspace_id = ?').get(WORKSPACE_ID) as { value: number }).value;
            await expect(adapter.retainChatToolResult(actor, { admission: history, callId: 'different-call', reference: prepared.result, rows: prepared.rows })).rejects.toThrow();
            getRawDb().exec(`CREATE TRIGGER fail_second_artifact BEFORE INSERT ON s_kv
                WHEN (SELECT COUNT(*) FROM s_kv WHERE workspace_id = NEW.workspace_id) = 1
                BEGIN SELECT RAISE(ABORT, 'injected artifact write failure'); END`);
            await expect(retainBackgroundToolResult(job, content, 'call-1')).rejects.toThrow('injected artifact write failure');
            expect((getRawDb().prepare('SELECT COUNT(*) AS count FROM s_kv WHERE workspace_id = ?').get(WORKSPACE_ID) as { count: number }).count).toBe(0);
            expect((getRawDb().prepare('SELECT value FROM server_version_counter WHERE workspace_id = ?').get(WORKSPACE_ID) as { value: number }).value).toBe(before);
            getRawDb().exec('DROP TRIGGER fail_second_artifact');
            const reference = await retainBackgroundToolResult(job, content, 'call-1');
            expect(reference.startsWith('or3-tool-result:v1/')).toBe(true);
            const version = (getRawDb().prepare('SELECT value FROM server_version_counter WHERE workspace_id = ?').get(WORKSPACE_ID) as { value: number }).value;
            await reopen();
            expect(await retainBackgroundToolResult(job, content, 'call-1')).toBe(reference);
            expect(await adapter.readChatToolResult(actor, { admission: history, callId: 'call-1', reference })).toBe(content);
            await expect(adapter.readChatToolResult(actor, { admission: history, callId: 'other-call', reference })).rejects.toThrow();
            expect((getRawDb().prepare('SELECT value FROM server_version_counter WHERE workspace_id = ?').get(WORKSPACE_ID) as { value: number }).value).toBe(version);
            const pulled = await adapter.pull(makeSessionEvent(actor.userId), { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: before, limit: 100 });
            expect(pulled.changes.every(entry => z.uuid().safeParse(entry.stamp.opId).success)).toBe(true);
            const pulledKv = new Map(pulled.changes.filter(entry => entry.tableName === 'kv')
                .map(entry => [entry.pk, entry.payload as { value: string; deleted?: boolean }]));
            expect(await readToolResultStorage(reference, async key => pulledKv.get(key))).toBe(content);
            const page = await adapter.snapshot(makeSessionEvent(actor.userId), { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, pageSize: 100 });
            const kv = new Map(page.items.filter((entry): entry is Extract<SnapshotItem, { kind: 'row' }> => entry.kind === 'row' && entry.tableName === 'kv')
                .map(entry => [entry.pk, entry.payload as { value: string; deleted?: boolean }]));
            expect(await readToolResultStorage(reference, async key => kv.get(key))).toBe(content);
            getRawDb().prepare('UPDATE s_threads SET deleted = 1 WHERE workspace_id = ? AND id = ?').run(WORKSPACE_ID, history.threadId);
            await expect(retainBackgroundToolResult(job, content, 'call-1')).rejects.toThrow();
            getRawDb().prepare('UPDATE s_threads SET deleted = 0 WHERE workspace_id = ? AND id = ?').run(WORKSPACE_ID, history.threadId);
            const firstId = [...kv.keys()][0]!;
            const original = (getRawDb().prepare('SELECT data_json FROM s_kv WHERE workspace_id = ? AND id = ?').get(WORKSPACE_ID, firstId) as { data_json: string }).data_json;
            getRawDb().prepare("UPDATE s_kv SET data_json = json_set(data_json, '$.value', 'corrupted') WHERE workspace_id = ? AND id = ?").run(WORKSPACE_ID, firstId);
            await expect(adapter.readChatToolResult(actor, { admission: history, callId: 'call-1', reference })).rejects.toThrow();
            getRawDb().prepare('UPDATE s_kv SET data_json = ? WHERE workspace_id = ? AND id = ?').run(original, WORKSPACE_ID, firstId);
            getRawDb().prepare('UPDATE s_kv SET deleted = 1 WHERE workspace_id = ? AND id = ?').run(WORKSPACE_ID, firstId);
            await expect(retainBackgroundToolResult(job, content, 'call-1')).rejects.toThrow();
            await expect(adapter.readChatToolResult(actor, { admission: history, callId: 'call-1', reference })).rejects.toThrow();
            getRawDb().prepare('DELETE FROM workspace_members WHERE id = ?').run('usage-membership');
            await expect(retainBackgroundToolResult(job, content, 'call-1')).rejects.toThrow();
            await expect(adapter.readChatToolResult(actor, { admission: history, callId: 'call-1', reference })).rejects.toThrow();
        });

        it('repairs legacy tool operation IDs without changing cursors, content or replay identity', async () => {
            const history = admission();
            await adapter.admitChatGeneration(actor, history);
            const content = 'retained legacy research '.repeat(1500);
            const prepared = await prepareToolResultStorage(content, { threadId: history.threadId, parentAssistantId: history.messageId, callId: 'legacy' });
            await adapter.retainChatToolResult(actor, { admission: history, callId: 'legacy', reference: prepared.result, rows: prepared.rows });
            const raw = getRawDb();
            const oldId = `background-tool:${'a'.repeat(64)}`;
            const key = prepared.rows[0]!.id;
            raw.prepare("UPDATE change_log SET op_id = ?, payload_json = json_set(payload_json, '$.op_id', ?) WHERE pk = ?").run(oldId, oldId, key);
            raw.prepare("UPDATE s_kv SET op_id = ?, data_json = json_set(data_json, '$.op_id', ?) WHERE id = ?").run(oldId, oldId, key);
            const captured = await adapter.snapshot(makeSessionEvent(actor.userId), { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, pageSize: 100 });
            const version = captured.highWatermark;
            raw.prepare("DELETE FROM kysely_migration WHERE name >= '033_tool_result_operation_ids'").run();
            await runMigrations(getSqliteDb());
            await reopen();
            const pull = await adapter.pull(makeSessionEvent(actor.userId), { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 0, limit: 100 });
            expect(pull.changes.every(entry => z.uuid().safeParse(entry.stamp.opId).success)).toBe(true);
            expect(pull.nextCursor).toBe(version);
            const repaired = pull.changes.find(entry => entry.pk === key)!;
            expect(repaired.stamp.opId).toMatch(/^[a-f0-9-]{36}$/);
            expect(repaired.payload).toMatchObject({ op_id: repaired.stamp.opId });
            const snapshots = getRawDb().prepare('SELECT op_id, payload_json FROM sync_snapshot_items WHERE pk = ?').all(key) as { op_id: string; payload_json: string }[];
            expect(snapshots.length).toBeGreaterThan(0);
            for (const row of snapshots) {
                expect(row.op_id).toBe(repaired.stamp.opId);
                expect(JSON.parse(row.payload_json).op_id).toBe(repaired.stamp.opId);
            }
            await adapter.retainChatToolResult(actor, { admission: history, callId: 'legacy', reference: prepared.result, rows: prepared.rows });
            expect(await adapter.readChatToolResult(actor, { admission: history, callId: 'legacy', reference: prepared.result })).toBe(content);
            expect((await adapter.pull(makeSessionEvent(actor.userId), { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: version, limit: 100 })).changes).toEqual([]);
        });

        it('emits created hooks once for admitted rows and does not create an existing thread', async () => {
            webhookMock.mockClear();
            const history = admission();
            await adapter.admitChatGeneration(actor, history);
            expect(webhookMock.mock.calls.map((call) => call[0])).toEqual([
                'db.threads.create:action:after', 'db.messages.create:action:after',
            ]);
            expect(webhookMock).toHaveBeenCalledWith('db.messages.create:action:after',
                expect.objectContaining({ id: 'usage-user', workspace_id: WORKSPACE_ID, user_id: actor.userId }));
            webhookMock.mockClear();
            await adapter.admitChatGeneration(actor, history);
            expect(webhookMock).not.toHaveBeenCalled();
            const next = admission();
            next.admissionId = 'next-admission'; next.generationId = 'next-generation';
            next.messageId = 'next-assistant'; next.assistantMessage.id = 'next-assistant';
            next.assistantMessage.data = { generation_id: 'next-generation' };
            next.thread!.clock = 2; next.userMessage!.id = 'next-user';
            webhookMock.mockClear();
            const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
            webhookMock.mockRejectedValueOnce(new Error('hook failed'));
            try {
                await expect(adapter.admitChatGeneration(actor, next)).resolves.toMatchObject({ status: 'admitted' });
                expect(webhookMock.mock.calls.map((call) => call[0])).not.toContain('db.threads.create:action:after');
            } finally { errorLog.mockRestore(); }
        });

        it.each(['complete', 'error', 'aborted'] as const)('reconciles real persisted %s jobs through host history and canonical pull/snapshot', async (status) => {
            let jobs = new SqliteBackgroundJobProvider();
            const history = admission();
            const id = await jobs.createJob({
                userId: actor.userId, threadId: history.threadId, messageId: history.messageId,
                generationId: history.generationId, model: 'test-model', kind: 'chat',
                syncProviderId: 'sqlite', historyPhase: 'admission_pending', execution: {
                    version: 1, workspaceId: WORKSPACE_ID, history, body: { messages: [] },
                    referer: 'https://example.test', apiKeyCiphertext: 'test-only-not-a-credential',
                },
            });
            expect(await reconcileBackgroundJobHistory(jobs, (await jobs.getJob(id, actor.userId))!)).toBe('ready');
            await jobs.updateJob(id, { usage: { ...usage, prompt_tokens: 150, iteration: 0, request_id: 'request-0' } });
            await jobs.updateJob(id, { usage });
            await jobs.updateJob(id, { usage });
            const terminal = snapshot(status);
            await jobs.saveTerminalSnapshot(id, { ...terminal, usage: undefined });
            await reopen();
            jobs = new SqliteBackgroundJobProvider();
            expect(await reconcileBackgroundJobHistory(jobs, (await jobs.getJob(id, actor.userId))!)).toBe('committed');
            await reopen();
            const canonical = await readCanonical();
            expect(canonical).toMatchObject({ pending: false, data: {
                usage, content: terminal.content, reasoning_text: terminal.reasoning, tool_calls: terminal.toolCalls,
                generation_id: history.generationId, generation_state: status === 'error' ? 'failed' : status,
                compaction: { version: 1, marker: 'retained' }, custom_metadata: { keep: true },
            } });
            expect(await adapter.finalizeChatGeneration(actor, { admission: history, snapshot: terminal }))
                .toMatchObject({ status: 'committed', replayed: true });
        });

        it.each([undefined, { prompt_tokens: 12 }, { ...usage, completion_tokens: -1 }])('ignores missing/malformed terminal usage (%j) and preserves unrelated metadata', async (invalid) => {
            const history = admission();
            await adapter.admitChatGeneration(actor, history);
            await adapter.finalizeChatGeneration(actor, { admission: history, snapshot: { ...snapshot(), usage: invalid } as CanonicalGenerationSnapshot });
            await reopen();
            expect(await readCanonical()).toMatchObject({ data: { content: 'canonical answer', custom_metadata: { keep: true } } });
            expect((await readCanonical()).data).not.toHaveProperty('usage');
        });

        it('persists terminal-only usage through the actual gateway finalizer', async () => {
            const history = admission();
            await adapter.admitChatGeneration(actor, history);
            await adapter.finalizeChatGeneration(actor, { admission: history, snapshot: snapshot() });
            await reopen();
            expect(await readCanonical()).toMatchObject({ data: { usage, custom_metadata: { keep: true } } });
        });

        it('ignores invalid new usage rather than erasing an existing measured request', async () => {
            const history = admission();
            history.assistantMessage.data = { ...(history.assistantMessage.data as object), usage };
            await adapter.admitChatGeneration(actor, history);
            await adapter.finalizeChatGeneration(actor, { admission: history, snapshot: { ...snapshot(), usage: { ...usage, prompt_tokens: -1 } } });
            expect(await readCanonical()).toMatchObject({ data: { usage } });
        });

        it('rejects unauthorized actors and workspace mismatches without committing usage', async () => {
            const history = admission();
            await adapter.admitChatGeneration(actor, history);
            for (const intruder of [{ ...actor, userId: 'intruder' }, { ...actor, workspaceId: 'other-workspace' }]) {
                await expect(adapter.finalizeChatGeneration(intruder, { admission: history, snapshot: snapshot() })).rejects.toThrow();
            }
            getRawDb().prepare("UPDATE workspace_members SET role = 'viewer' WHERE id = 'usage-membership'").run();
            await expect(adapter.finalizeChatGeneration(actor, { admission: history, snapshot: snapshot() })).rejects.toMatchObject({ code: 'FORBIDDEN' });
            expect((await readCanonical()).data).not.toHaveProperty('usage');
        });

        it('lets a current viewer recover only their own settled admission receipt', async () => {
            const history = admission();
            const raw = getRawDb();
            raw.prepare('INSERT OR IGNORE INTO workspaces (id, name, owner_user_id) VALUES (?, ?, ?)')
                .run(WORKSPACE_ID, 'Usage conversation', actor.userId);
            await adapter.admitChatGeneration(actor, history);
            await adapter.finalizeChatGeneration(actor, { admission: history, snapshot: snapshot() });
            raw.prepare("UPDATE workspace_members SET role = 'viewer' WHERE id = 'usage-membership'").run();
            const other = { ...actor, userId: 'other-viewer' };
            raw.prepare('INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)')
                .run('other-membership', WORKSPACE_ID, other.userId, 'viewer');
            await expect(adapter.hasSettledChatGeneration(actor, history)).resolves.toBe(true);
            await expect(adapter.hasSettledChatGeneration(other, history)).resolves.toBe(false);
            raw.prepare("DELETE FROM workspace_members WHERE id = 'usage-membership'").run();
            await expect(adapter.hasSettledChatGeneration(actor, history)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        });

        it.each(['newer_generation', 'edited', 'deleted'] as const)('does not overwrite %s canonical history with late usage', async (reason) => {
            const history = admission();
            await adapter.admitChatGeneration(actor, history);
            const current = await readCanonical();
            await adapter.push(stubEvent, { ...makeBatch([makeOp({
                tableName: 'messages', pk: history.messageId, operation: reason === 'deleted' ? 'delete' : 'put',
                payload: { ...current, clock: 5, data: { ...(current.data as object),
                    content: 'newer answer', generation_id: reason === 'newer_generation' ? 'other-generation' : history.generationId,
                    usage: { ...usage, prompt_tokens: 900, request_id: 'newer-request' },
                } }, stamp: { clock: 5, hlc: 'zzzz-newer', deviceId: DEVICE_B, opId: randomUUID() },
            })]), historyIncarnation: await readHistoryIncarnation() });
            expect(await adapter.finalizeChatGeneration(actor, { admission: history, snapshot: snapshot() }))
                .toMatchObject({ status: 'superseded', reason });
            const row = getRawDb().prepare('SELECT data_json, deleted FROM s_messages WHERE workspace_id = ? AND id = ?')
                .get(WORKSPACE_ID, history.messageId) as { data_json: string; deleted: number };
            if (reason === 'deleted') expect(row.deleted).toBe(1);
            else expect(JSON.parse(row.data_json)).toMatchObject({ data: { content: 'newer answer', usage: { prompt_tokens: 900 } } });
        });
    });

    // The admitted canonical value is authoritative even when an old writer
    // omits every identifying field. Rejection must roll back sibling writes.
    it.each(['sqlite', 'd1'].flatMap(runtime => [
        { tableName: 'posts', payload: { id: 'workspace-item', post_type: 'doc', title: 'Trashed native document', content: '{"type":"doc","content":[]}', file_hashes: JSON.stringify(['shared-hash']), meta: JSON.stringify({ plugin_key: 'preserved', 'or3.workspace-item': { version: 1, trashed_at: 1 } }) }, omitted: { id: 'workspace-item', postType: 'doc', meta: '' } },
        { tableName: 'posts', payload: { id: 'workspace-item', post_type: 'or3:file', title: 'Saved original', content: 'Indexed saffron prefix', file_hashes: JSON.stringify(['shared-hash']), meta: JSON.stringify({ plugin_key: 'preserved', 'or3.workspace-item': { version: 1, trashed_at: null, text: { coverage: 'prefix', indexed_bytes: 21 } } }) }, omitted: { id: 'workspace-item', postType: 'doc' } },
        { tableName: 'projects', payload: { id: 'workspace-item', name: 'Project', data: [{ kind: 'file', id: 'catalog', name: 'Original', extra: 'preserved' }, { kind: 'plugin-resource', id: 'opaque', plugin_field: 'preserved' }] }, omitted: { id: 'workspace-item', name: 'Project', data: [] } },
        ...[
            { 'or3.workspace-item': null },
            { key: 'or3.workspace-item', value: { version: 1 } },
            [{ key: 'or3.workspace-item', value: { version: 1 } }],
            JSON.stringify([{ key: 'or3.workspace-item', value: { version: 1 } }]),
        ].map(meta => ({ tableName: 'posts', payload: { id: 'workspace-item', post_type: 'doc', meta }, omitted: { id: 'workspace-item' } })),
        { tableName: 'posts', payload: { id: 'workspace-item', post_type: 'or3:file' }, omitted: { id: 'workspace-item' } },
        { tableName: 'projects', payload: { id: 'workspace-item', data: JSON.stringify([{ kind: 'file', id: 'saved' }]) }, omitted: { id: 'workspace-item', data: [] } },
    ].map(value => ({ ...value, runtime }))))('rejects old-writer omission transactionally for $tableName on $runtime', async ({ tableName, payload, omitted, runtime }) => {
        if (runtime === 'd1') await useD1TestDatabase();
        const first = makeOp({ tableName, pk: 'workspace-item', payload });
        const admitted = { ...makeBatch([first]), workspaceItemCapability: 'v1' as const };
        const saved = await adapter.push(stubEvent, { ...admitted, historyIncarnation: await readHistoryIncarnation() });
        expect(saved.results[0]?.success).toBe(true);
        const pull = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 0, limit: 10, workspaceItemCapability: 'v1' });
        expect(pull.changes[0]?.payload).toMatchObject(payload);
        const snapshot = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, pageSize: 10, workspaceItemCapability: 'v1' });
        expect(snapshot.items).toContainEqual(expect.objectContaining({ kind: 'row', tableName, pk: 'workspace-item', payload: expect.objectContaining(payload) }));
        const old = makeOp({ tableName, pk: 'workspace-item', payload: omitted,
            stamp: { ...first.stamp, opId: randomUUID(), clock: 2 } });
        await expect(adapter.push(stubEvent, { ...makeBatch([makeOp({ tableName: 'threads', pk: 'sibling' }), old]), historyIncarnation: await readHistoryIncarnation() })).rejects.toMatchObject({ statusCode: 426 });
        const rows = async <T,>(query: string): Promise<T[]> => runtime === 'd1'
            ? (await d1TestDatabase!.database.prepare(query).all<T>()).results!
            : getRawDb().prepare(query).all() as T[];
        const [row] = await rows<{ data_json: string }>('SELECT data_json FROM s_' + tableName + " WHERE id = 'workspace-item'");
        expect(row).toBeDefined();
        expect(JSON.parse(row!.data_json)).toMatchObject(payload);
        expect(await rows('SELECT count(*) AS total FROM change_log')).toEqual([{ total: 1 }]);
        expect(await rows('SELECT value FROM server_version_counter')).toEqual([{ value: 1 }]);
        expect(await rows('SELECT id FROM s_threads')).toEqual([]);
    });

    // A preflight-only guard loses this race: the canonical item acquires
    // Files/Trash semantics after admission reads but before the atomic batch.
    it.each(['posts', 'projects'])('guards canonical %s capability changes inside the D1 batch', async tableName => {
        await useD1TestDatabase();
        const first = makeOp({ tableName, pk: 'capability-race', payload: { id: 'capability-race' } });
        await adapter.push(stubEvent, { ...makeBatch([first]), historyIncarnation: await readHistoryIncarnation() });
        const canonical = tableName === 'posts'
            ? { id: first.pk, post_type: 'or3:file', title: 'Saved file' }
            : { id: first.pk, data: [{ kind: 'file', id: 'saved-file' }] };
        const database = d1TestDatabase!.database;
        const batch = database.batch.bind(database);
        let raced = false;
        database.batch = async statements => {
            if (!raced) {
                raced = true;
                await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), ...makeBatch([makeOp({ tableName, pk: first.pk, payload: canonical,
                    stamp: { ...first.stamp, opId: randomUUID(), clock: 2 } })]), workspaceItemCapability: 'v1' });
            }
            return batch(statements);
        };
        await expect(adapter.push(stubEvent, { ...makeBatch([
            makeOp({ tableName: 'threads', pk: 'must-rollback' }),
            makeOp({ tableName, pk: first.pk, payload: { id: first.pk, title: 'legacy overwrite' },
                stamp: { ...first.stamp, opId: randomUUID(), clock: 3 } }),
        ]), historyIncarnation: await readHistoryIncarnation() })).rejects.toMatchObject({ statusCode: 426 });
        expect(raced).toBe(true);
        expect((await database.prepare('SELECT data_json FROM s_' + tableName + ' WHERE id = ?').bind(first.pk).all<{ data_json: string }>()).results?.map(row => JSON.parse(row.data_json)))
            .toEqual([expect.objectContaining(canonical)]);
        expect((await database.prepare('SELECT value FROM server_version_counter').all()).results).toEqual([{ value: 2 }]);
        expect((await database.prepare('SELECT count(*) AS total FROM change_log').all()).results).toEqual([{ total: 2 }]);
        expect((await database.prepare('SELECT id FROM s_threads').all()).results).toEqual([]);
    });

    it('executes the shared bootstrap and revision contract', async () => {
        await verifySyncContract({
            name: 'sqlite',
            async reset() {},
            async seedMaterialized(items, highWatermark) {
                const ops = items.map((item) => makeOp({
                    tableName: item.tableName,
                    pk: item.pk,
                    operation: item.kind === 'tombstone' ? 'delete' : 'put',
                    payload: item.kind === 'row' ? item.payload : undefined,
                    stamp: {
                        deviceId: DEVICE_A,
                        opId: item.revision.opId,
                        hlc: item.revision.hlc,
                        clock: item.revision.clock,
                    },
                }));
                await adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation: await readHistoryIncarnation() });
                setWorkspaceVersion(highWatermark);
            },
            async bootstrap() {
                const items: SnapshotItem[] = [];
                let pageToken: string | undefined;
                let highWatermark = 0;
                do {
                    const page = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                        scope: { workspaceId: WORKSPACE_ID }, pageSize: 1, pageToken,
                    });
                    items.push(...page.items);
                    highWatermark = page.highWatermark;
                    pageToken = page.nextPageToken ?? undefined;
                } while (pageToken);
                return { items, highWatermark };
            },
            async resolveWinner(left, right) {
                return incomingRevisionWins(left, right) ? left : right;
            },
        });
    });
    it('coalesces committed SQLite push wakeups without waiting for the fallback timer', async () => {
        vi.stubEnv('OR3_SQLITE_WAKE_RESEARCH','1');
        const notices: number[] = [];
        const errors: unknown[] = [];
        const stop = await adapter.watchVersion(stubEvent, {workspaceId:WORKSPACE_ID},
            x=>notices.push(x.version), x=>errors.push(x));
        try {
            await vi.waitFor(()=>expect(notices).toEqual([0]),{timeout:600});
            const start=Date.now();
            const h=await readHistoryIncarnation();
            const first=makeOp({tableName:'posts',pk:'wake-post-a'});
            const second=makeOp({tableName:'posts',pk:'wake-post-b'});
            await adapter.push(stubEvent,{...makeBatch([first]),historyIncarnation:h});
            await adapter.push(stubEvent,{...makeBatch([second]),historyIncarnation:h});
            await vi.waitFor(()=>expect(notices).toEqual([0,2]),{timeout:600,interval:15});
            const elapsed=Date.now()-start;
            expect(elapsed).toBeLessThan(600);
            await adapter.push(stubEvent,{...makeBatch([second]),historyIncarnation:h});
            await new Promise(resolve=>setTimeout(resolve,120));
            expect(notices).toEqual([0,2]);
            expect(errors).toEqual([]);
            // This update bypasses the wrapper; the original safety scan still sees it.
            setWorkspaceVersion(3);
            await vi.waitFor(()=>expect(notices).toEqual([0,2,3]),{timeout:2600,interval:30});
        }finally{stop();}
    },5000);

    it('does not wake other workspaces, failed commits or disposed listeners', async () => {
        vi.stubEnv('OR3_SQLITE_WAKE_RESEARCH','1');
        const a:number[]=[]; const b:number[]=[];
        const stopA=await adapter.watchVersion(stubEvent,{workspaceId:WORKSPACE_ID},x=>a.push(x.version),()=>{});
        const stopB=await adapter.watchVersion(stubEvent,{workspaceId:'other-wake-workspace'},x=>b.push(x.version),()=>{});
        const raw=getRawDb();
        try {
            await vi.waitFor(()=>{expect(a).toEqual([0]);expect(b).toEqual([0]);},{timeout:600});
            const h=await readHistoryIncarnation();
            raw.exec(`CREATE TEMP TRIGGER reject_wake BEFORE INSERT ON change_log
                BEGIN SELECT RAISE(ABORT,'test rejected journal write'); END`);
            await expect(adapter.push(stubEvent,{...makeBatch([makeOp({tableName:'posts',pk:'rejected-wake'})]),historyIncarnation:h})).rejects.toThrow('test rejected journal write');
            raw.exec('DROP TRIGGER reject_wake');
            await adapter.push(stubEvent,{scope:{workspaceId:'other-wake-workspace'},
                ops:[makeOp({tableName:'posts',pk:'other-wake'})],historyIncarnation:h});
            await vi.waitFor(()=>expect(b).toEqual([0,1]),{timeout:600,interval:15});
            expect(a).toEqual([0]);
            await adapter.push(stubEvent,{...makeBatch([makeOp({tableName:'posts',pk:'disposed-wake'})]),historyIncarnation:h});
            stopA();
            const fresh:number[]=[];
            const stopFresh=await adapter.watchVersion(stubEvent,{workspaceId:WORKSPACE_ID},x=>fresh.push(x.version),()=>{});
            try {
                await vi.waitFor(()=>expect(fresh).toEqual([1]),{timeout:600,interval:15});
                await new Promise(resolve=>setTimeout(resolve,120));
                expect(a).toEqual([0]);expect(b).toEqual([0,1]);
            }finally{stopFresh();}
        }finally{raw.exec('DROP TRIGGER IF EXISTS reject_wake');stopA();stopB();}
    },3000);

    // Every delivered change costs each open device one pull and one cursor
    // update, both rate limited per user, so a wake may only arrive earlier
    // than the two-second poll, never more often.
    it('wakes early after a pause but never notifies more often than the poll', async () => {
        vi.stubEnv('OR3_SQLITE_WAKE_RESEARCH','1');
        vi.useFakeTimers();
        const notices:Array<{version:number;at:number}>=[];
        const historyIncarnation=await readHistoryIncarnation();
        let version=0;
        const edit=()=>adapter.push(stubEvent,{...makeBatch([makeOp({tableName:'posts',pk:'paced-wake-'+(++version)})]),historyIncarnation});
        const stop=await adapter.watchVersion(stubEvent,{workspaceId:WORKSPACE_ID},x=>notices.push({version:x.version,at:Date.now()}),()=>{});
        try {
            await vi.advanceTimersByTimeAsync(500);
            expect(notices.map(x=>x.version)).toEqual([0]);
            for (const [count,interval] of [[55,1100],[40,250],[100,40]] as const) {
                notices.length=0;
                const started=Date.now();
                for(let i=0;i<count;i++){ await edit(); await vi.advanceTimersByTimeAsync(interval); }
                // The first change after a pause is prompt even while writes continue.
                expect(notices[0]!.at-started).toBeLessThanOrEqual(100);
                for(let i=1;i<notices.length;i++) expect(notices[i]!.at-notices[i-1]!.at).toBeGreaterThanOrEqual(1999);
                // Sustained writes are still delivered at the poll cadence, not starved.
                expect(notices.length).toBeGreaterThanOrEqual(Math.floor(count*interval/2100));
                await vi.advanceTimersByTimeAsync(2000);
                expect(notices.at(-1)!.version).toBe(version);
                await vi.advanceTimersByTimeAsync(3300);
            }
        } finally { stop(); vi.useRealTimers(); }
    });

    it('keeps delivering on time when the system clock steps back', async () => {
        vi.stubEnv('OR3_SQLITE_WAKE_RESEARCH','1');
        vi.useFakeTimers();
        const notices:number[]=[];
        const historyIncarnation=await readHistoryIncarnation();
        const edit=(pk:string)=>adapter.push(stubEvent,{...makeBatch([makeOp({tableName:'posts',pk})]),historyIncarnation});
        const stop=await adapter.watchVersion(stubEvent,{workspaceId:WORKSPACE_ID},x=>notices.push(x.version),()=>{});
        try {
            await vi.advanceTimersByTimeAsync(0);
            await edit('clock-a');
            await vi.advanceTimersByTimeAsync(100);
            expect(notices).toEqual([0,1]);
            await vi.advanceTimersByTimeAsync(2500);
            vi.setSystemTime(Date.now()-3_600_000);
            await edit('clock-b');
            await vi.advanceTimersByTimeAsync(2000);
            expect(notices).toEqual([0,1,2]);
        } finally { stop(); vi.useRealTimers(); }
    });

    describe('push', () => {
        it.each(['native', 'd1'])('emits one hook per new winning operation on %s', async driver => {
            if (driver === 'd1') await useD1TestDatabase();
            const historyIncarnation = await readHistoryIncarnation();
            const push = (...ops: PendingOp[]) => adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation });
            const change = (clock: number, operation: PendingOp['operation'] = 'put') => makeOp({
                tableName: 'threads', pk: 'thread-hook', operation,
                payload: { id: 'thread-hook', title: 'Title ' + clock },
                stamp: { clock, hlc: clock + '000-a', deviceId: DEVICE_A, opId: randomUUID() },
            });
            webhookMock.mockClear();
            const edit = change(3);
            expect((await push(change(1))).results[0]).toMatchObject({ success: true, applied: true });
            expect((await push(edit, edit)).results).toHaveLength(2);
            // A replay can still be the current winner, without creating another hook.
            expect((await push(edit)).results[0]).toMatchObject({ replayed: true, applied: true });
            expect((await push(change(2))).results[0]).toMatchObject({ success: true, applied: false });
            expect((await push(change(4, 'delete'))).results[0]).toMatchObject({ success: true, applied: true });
            expect(webhookMock.mock.calls.map(call => call[0])).toEqual([
                'db.threads.create:action:after',
                'db.threads.update:action:after',
                'db.threads.delete:action:soft:after',
            ]);
            expect(webhookMock).toHaveBeenLastCalledWith('db.threads.delete:action:soft:after',
                expect.objectContaining({ id: 'thread-hook', workspace_id: WORKSPACE_ID, deleted: true }));
        });

        it('assigns monotonic server versions', async () => {
            const op1 = makeOp({ tableName: 'threads', pk: 't-1' });
            const op2 = makeOp({ tableName: 'threads', pk: 't-2' });

            const result = await adapter.push(stubEvent, { ...makeBatch([op1, op2]), historyIncarnation: await readHistoryIncarnation() });

            expect(result.results.length).toBe(2);
            expect(result.results[0]!.success).toBe(true);
            expect(result.results[0]!.serverVersion).toBe(1);
            expect(result.results[1]!.success).toBe(true);
            expect(result.results[1]!.serverVersion).toBe(2);
            expect(result.serverVersion).toBe(2);
        });

        it('preserves contiguous versioning across batches', async () => {
            const op1 = makeOp({ tableName: 'threads', pk: 't-1' });
            await adapter.push(stubEvent, { ...makeBatch([op1]), historyIncarnation: await readHistoryIncarnation() });

            const op2 = makeOp({ tableName: 'threads', pk: 't-2' });
            const result = await adapter.push(stubEvent, { ...makeBatch([op2]), historyIncarnation: await readHistoryIncarnation() });

            expect(result.results[0]!.serverVersion).toBe(2);
        });

        it('is idempotent on duplicate op_id', async () => {
            const op = makeOp({ tableName: 'threads', pk: 't-1' });

            const first = await adapter.push(stubEvent, { ...makeBatch([op]), historyIncarnation: await readHistoryIncarnation() });
            const second = await adapter.push(stubEvent, { ...makeBatch([op]), historyIncarnation: await readHistoryIncarnation() });

            expect(first.results[0]!.serverVersion).toBe(1);
            expect(second.results[0]!.success).toBe(true);
            expect(second.results[0]!.serverVersion).toBe(1);
            // No new version allocated
            expect(second.serverVersion).toBe(1);
        });

        it('acknowledges a lost response and returns the newer live winner', async () => {
            const original = makeOp({
                tableName: 'threads', pk: 'replay-live',
                payload: { id: 'replay-live', title: 'original' },
                stamp: { clock: 1, hlc: '1000-a', deviceId: DEVICE_A, opId: randomUUID() },
            });
            await adapter.push(stubEvent, { ...makeBatch([original]), historyIncarnation: await readHistoryIncarnation() });
            const newer = makeOp({
                tableName: 'threads', pk: 'replay-live',
                payload: { id: 'replay-live', title: 'newer' },
                stamp: { clock: 2, hlc: '2000-b', deviceId: DEVICE_B, opId: randomUUID() },
            });
            await adapter.push(stubEvent, { ...makeBatch([newer]), historyIncarnation: await readHistoryIncarnation() });

            const replay = await adapter.push(stubEvent, { ...makeBatch([original]), historyIncarnation: await readHistoryIncarnation() });
            expect(replay.results[0]).toMatchObject({
                success: true, replayed: true, applied: false, serverVersion: 1,
                winner: {
                    kind: 'put',
                    payload: { id: 'replay-live', title: 'newer' },
                    revision: { clock: 2, hlc: '2000-b', opId: newer.stamp.opId },
                },
            });
            expect(replay.serverVersion).toBe(2);
        });

        it('returns a tombstone winner for replayed and newly stale puts', async () => {
            const original = makeOp({
                tableName: 'threads', pk: 'replay-deleted',
                stamp: { clock: 1, hlc: '1000-a', deviceId: DEVICE_A, opId: randomUUID() },
            });
            await adapter.push(stubEvent, { ...makeBatch([original]), historyIncarnation: await readHistoryIncarnation() });
            const deletion = makeOp({
                tableName: 'threads', pk: 'replay-deleted', operation: 'delete',
                stamp: { clock: 3, hlc: '3000-b', deviceId: DEVICE_B, opId: randomUUID() },
            });
            await adapter.push(stubEvent, { ...makeBatch([deletion]), historyIncarnation: await readHistoryIncarnation() });

            const replay = await adapter.push(stubEvent, { ...makeBatch([original]), historyIncarnation: await readHistoryIncarnation() });
            expect(replay.results[0]).toMatchObject({
                success: true, replayed: true, applied: false,
                winner: { kind: 'delete', revision: {
                    clock: 3, hlc: '3000-b', opId: deletion.stamp.opId,
                } },
            });
            const stale = makeOp({
                tableName: 'threads', pk: 'replay-deleted',
                stamp: { clock: 2, hlc: '2000-c', deviceId: DEVICE_A, opId: randomUUID() },
            });
            const staleResult = await adapter.push(stubEvent, { ...makeBatch([stale]), historyIncarnation: await readHistoryIncarnation() });
            expect(staleResult.results[0]).toMatchObject({
                success: true, applied: false,
                winner: { kind: 'delete', revision: {
                    clock: 3, hlc: '3000-b', opId: deletion.stamp.opId,
                } },
            });

            // Tombstone GC may remove the side table before the old op_id is
            // replayed. The deleted materialized row still names the winner.
            getRawDb().prepare(
                'DELETE FROM tombstones WHERE workspace_id = ? AND table_name = ? AND pk = ?'
            ).run(WORKSPACE_ID, 'threads', 'replay-deleted');
            const afterGc = await adapter.push(stubEvent, { ...makeBatch([original]), historyIncarnation: await readHistoryIncarnation() });
            expect(afterGc.results[0]).toMatchObject({
                success: true, replayed: true, applied: false,
                winner: { kind: 'delete', revision: {
                    clock: 3, hlc: '3000-b', opId: deletion.stamp.opId,
                } },
            });
        });

        it('rejects invalid table names', async () => {
            const op = makeOp({ tableName: 'evil_table' as string, pk: 'x-1' });

            const result = await adapter.push(stubEvent, { ...makeBatch([op]), historyIncarnation: await readHistoryIncarnation() });

            expect(result.results[0]!.success).toBe(false);
            expect(result.results[0]!.errorCode).toBe('VALIDATION_ERROR');
        });

        it('handles mixed idempotent and new ops', async () => {
            const existingOp = makeOp({ tableName: 'threads', pk: 't-1' });
            await adapter.push(stubEvent, { ...makeBatch([existingOp]), historyIncarnation: await readHistoryIncarnation() });

            const newOp = makeOp({ tableName: 'threads', pk: 't-2' });
            const result = await adapter.push(
                stubEvent,
                { ...makeBatch([existingOp, newOp]), historyIncarnation: await readHistoryIncarnation() }
            );

            expect(result.results[0]!.serverVersion).toBe(1); // idempotent
            expect(result.results[1]!.serverVersion).toBe(2); // new
        });

        it('treats duplicate op_id inside the same batch as idempotent', async () => {
            const sharedOpId = randomUUID();
            const first = makeOp({
                tableName: 'threads',
                pk: 't-dup',
                stamp: {
                    clock: 1,
                    hlc: '2025-01-01T00:00:00.000Z-0000',
                    deviceId: DEVICE_A,
                    opId: sharedOpId,
                },
            });
            const second = makeOp({
                tableName: 'threads',
                pk: 't-dup',
                payload: first.payload,
                stamp: {
                    clock: 1,
                    hlc: '2025-01-01T00:00:00.000Z-0000',
                    deviceId: DEVICE_A,
                    opId: sharedOpId,
                },
            });

            const result = await adapter.push(stubEvent, { ...makeBatch([first, second]), historyIncarnation: await readHistoryIncarnation() });

            expect(result.results.length).toBe(2);
            expect(result.results[0]!.success).toBe(true);
            expect(result.results[1]!.success).toBe(true);
            expect(result.results[0]!.serverVersion).toBe(1);
            expect(result.results[1]!.serverVersion).toBe(1);
            expect(result.serverVersion).toBe(1);
        });

        it('rejects conflicting duplicate op_ids without allocating a version', async () => {
            const sharedOpId = randomUUID();
            const first = makeOp({
                tableName: 'threads',
                pk: 't-conflict',
                payload: { id: 't-conflict', title: 'first' },
                stamp: {
                    clock: 1,
                    hlc: '2025-01-01T00:00:00.000Z-0000',
                    deviceId: DEVICE_A,
                    opId: sharedOpId,
                },
            });
            const second = makeOp({
                tableName: 'threads',
                pk: 't-conflict',
                operation: 'delete',
                stamp: {
                    clock: 2,
                    hlc: '2025-01-01T00:00:01.000Z-0000',
                    deviceId: DEVICE_A,
                    opId: sharedOpId,
                },
            });

            const result = await adapter.push(stubEvent, { ...makeBatch([first, second]), historyIncarnation: await readHistoryIncarnation() });

            expect(result.results).toHaveLength(2);
            expect(result.results.every((entry) =>
                !entry.success && entry.errorCode === 'CONFLICT'
            )).toBe(true);
            expect(result.serverVersion).toBe(0);
            expect(getRawDb().prepare('SELECT COUNT(*) AS count FROM change_log').get())
                .toEqual({ count: 0 });
        });

        it('isolates malformed operations and rejects logical-key mutation', async () => {
            const invalidTable = makeOp({ tableName: 'evil_table', pk: 'bad' });
            const keyMutation = makeOp({
                tableName: 'threads',
                pk: 't-key',
                payload: { id: 'different-key', title: 'bad' },
            });
            const workspaceMutation = makeOp({
                tableName: 'threads',
                pk: 't-workspace',
                payload: {
                    id: 't-workspace',
                    workspace_id: 'ws-other',
                    title: 'bad',
                },
            });
            const valid = makeOp({
                tableName: 'threads',
                pk: 't-valid',
                payload: { id: 't-valid', title: 'valid' },
            });

            const result = await adapter.push(
                stubEvent,
                { ...makeBatch([invalidTable, keyMutation, workspaceMutation, valid]), historyIncarnation: await readHistoryIncarnation() }
            );

            expect(result.results[0]).toMatchObject({
                success: false,
                errorCode: 'VALIDATION_ERROR',
            });
            expect(result.results[1]).toMatchObject({
                success: false,
                errorCode: 'VALIDATION_ERROR',
            });
            expect(result.results[1]!.error).toContain("'id' must match operation pk");
            expect(result.results[2]).toMatchObject({
                success: false,
                errorCode: 'VALIDATION_ERROR',
            });
            expect(result.results[2]!.error).toContain("'workspace_id' is immutable");
            expect(result.results[3]).toMatchObject({ success: true, serverVersion: 1 });
            expect(result.serverVersion).toBe(1);
            const row = getRawDb()
                .prepare('SELECT data_json FROM s_threads WHERE id = ?')
                .get('t-valid') as { data_json: string };
            expect(JSON.parse(row.data_json)).toMatchObject({ id: 't-valid', title: 'valid' });
            expect(getRawDb().prepare('SELECT COUNT(*) AS count FROM change_log').get())
                .toEqual({ count: 1 });
        });

        it('accepts payloads below 256KB and rejects larger operations', async () => {
            const accepted = makeOp({
                tableName: 'threads',
                pk: 't-large-accepted',
                payload: {
                    id: 't-large-accepted',
                    title: 'x'.repeat(120 * 1024),
                },
            });
            const rejected = makeOp({
                tableName: 'threads',
                pk: 't-large-rejected',
                payload: {
                    id: 't-large-rejected',
                    title: 'x'.repeat(257 * 1024),
                },
            });

            const result = await adapter.push(
                stubEvent,
                { ...makeBatch([accepted, rejected]), historyIncarnation: await readHistoryIncarnation() }
            );

            expect(result.results[0]).toMatchObject({ success: true });
            expect(result.results[1]).toMatchObject({
                success: false,
                errorCode: 'VALIDATION_ERROR',
            });
            expect(result.results[1]!.error).toContain(
                'Payload too large for threads'
            );
        });
    });

    describe('LWW', () => {
        it('higher clock wins', async () => {
            const op1 = makeOp({
                tableName: 'threads',
                pk: 't-1',
                payload: { id: 't-1', title: 'first' },
                stamp: { clock: 1, hlc: '2025-01-01T00:00:00.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() },
            });
            const op2 = makeOp({
                tableName: 'threads',
                pk: 't-1',
                payload: { id: 't-1', title: 'second' },
                stamp: { clock: 2, hlc: '2025-01-01T00:00:00.000Z-0000', deviceId: DEVICE_B, opId: randomUUID() },
            });

            await adapter.push(stubEvent, { ...makeBatch([op1]), historyIncarnation: await readHistoryIncarnation() });
            await adapter.push(stubEvent, { ...makeBatch([op2]), historyIncarnation: await readHistoryIncarnation() });

            // Verify materialized table has the second write
            const raw = getRawDb();
            const row = raw
                .prepare('SELECT data_json, clock FROM s_threads WHERE id = ?')
                .get('t-1') as { data_json: string; clock: number };

            expect(row.clock).toBe(2);
            expect(JSON.parse(row.data_json).title).toBe('second');
        });

        it('equal clock → hlc tie-break', async () => {
            const op1 = makeOp({
                tableName: 'threads',
                pk: 't-1',
                payload: { id: 't-1', title: 'first' },
                stamp: { clock: 1, hlc: '2025-01-01T00:00:00.000Z-0001', deviceId: DEVICE_A, opId: randomUUID() },
            });
            const op2 = makeOp({
                tableName: 'threads',
                pk: 't-1',
                payload: { id: 't-1', title: 'second' },
                stamp: { clock: 1, hlc: '2025-01-01T00:00:00.000Z-0002', deviceId: DEVICE_B, opId: randomUUID() },
            });

            await adapter.push(stubEvent, { ...makeBatch([op1]), historyIncarnation: await readHistoryIncarnation() });
            await adapter.push(stubEvent, { ...makeBatch([op2]), historyIncarnation: await readHistoryIncarnation() });

            const raw = getRawDb();
            const row = raw
                .prepare('SELECT data_json FROM s_threads WHERE id = ?')
                .get('t-1') as { data_json: string };

            expect(JSON.parse(row.data_json).title).toBe('second');
        });

        it('lower clock does not overwrite', async () => {
            const op1 = makeOp({
                tableName: 'threads',
                pk: 't-1',
                payload: { id: 't-1', title: 'newer' },
                stamp: { clock: 5, hlc: '2025-01-01T00:00:00.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() },
            });
            const op2 = makeOp({
                tableName: 'threads',
                pk: 't-1',
                payload: { id: 't-1', title: 'older' },
                stamp: { clock: 3, hlc: '2025-01-01T00:00:00.000Z-0000', deviceId: DEVICE_B, opId: randomUUID() },
            });

            await adapter.push(stubEvent, { ...makeBatch([op1]), historyIncarnation: await readHistoryIncarnation() });
            await adapter.push(stubEvent, { ...makeBatch([op2]), historyIncarnation: await readHistoryIncarnation() });

            const raw = getRawDb();
            const row = raw
                .prepare('SELECT data_json, clock FROM s_threads WHERE id = ?')
                .get('t-1') as { data_json: string; clock: number };

            expect(row.clock).toBe(5);
            expect(JSON.parse(row.data_json).title).toBe('newer');
        });
    });

    describe('delete + tombstone', () => {
        it('creates tombstone on delete', async () => {
            const putOp = makeOp({
                tableName: 'threads',
                pk: 't-1',
                payload: { id: 't-1', title: 'test' },
            });
            await adapter.push(stubEvent, { ...makeBatch([putOp]), historyIncarnation: await readHistoryIncarnation() });

            const beforeDelete = Math.floor(Date.now() / 1000);
            const delOp = makeOp({
                tableName: 'threads',
                pk: 't-1',
                operation: 'delete',
                payload: { deleted_at: 1 },
                stamp: { clock: 2, hlc: '2025-01-01T00:00:01.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() },
            });
            await adapter.push(stubEvent, { ...makeBatch([delOp]), historyIncarnation: await readHistoryIncarnation() });

            const authored = getRawDb().prepare(
                'SELECT deleted_at FROM tombstones WHERE workspace_id = ? AND table_name = ? AND pk = ?'
            ).get(WORKSPACE_ID, 'threads', 't-1') as { deleted_at: number };
            expect(authored.deleted_at).toBeGreaterThanOrEqual(beforeDelete);

            const raw = getRawDb();
            const tombstone = raw
                .prepare('SELECT * FROM tombstones WHERE pk = ?')
                .get('t-1') as { table_name: string; pk: string } | undefined;

            expect(tombstone).toBeDefined();
            expect(tombstone!.table_name).toBe('threads');

            // Materialized row should be marked deleted
            const row = raw
                .prepare('SELECT deleted FROM s_threads WHERE id = ?')
                .get('t-1') as { deleted: number };

            expect(row.deleted).toBe(1);
        });

        it('keeps a single tombstone row per (workspace, table, pk)', async () => {
            await adapter.push(
                stubEvent,
                { ...makeBatch([makeOp({ tableName: 'threads', pk: 't-repeat' })]), historyIncarnation: await readHistoryIncarnation() }
            );

            await adapter.push(
                stubEvent,
                { ...makeBatch([
                    makeOp({
                        tableName: 'threads',
                        pk: 't-repeat',
                        operation: 'delete',
                        stamp: {
                            clock: 2,
                            hlc: '2025-01-01T00:00:01.000Z-0000',
                            deviceId: DEVICE_A,
                            opId: randomUUID(),
                        },
                    }),
                ]), historyIncarnation: await readHistoryIncarnation() }
            );

            await adapter.push(
                stubEvent,
                { ...makeBatch([
                    makeOp({
                        tableName: 'threads',
                        pk: 't-repeat',
                        operation: 'delete',
                        stamp: {
                            clock: 3,
                            hlc: '2025-01-01T00:00:02.000Z-0000',
                            deviceId: DEVICE_B,
                            opId: randomUUID(),
                        },
                    }),
                ]), historyIncarnation: await readHistoryIncarnation() }
            );

            const raw = getRawDb();
            const rows = raw
                .prepare(
                    `SELECT COUNT(*) as cnt, MAX(clock) as max_clock
                     FROM tombstones
                     WHERE workspace_id = ? AND table_name = ? AND pk = ?`
                )
                .get(WORKSPACE_ID, 'threads', 't-repeat') as {
                cnt: number;
                max_clock: number;
            };

            expect(rows.cnt).toBe(1);
            expect(rows.max_clock).toBe(3);
        });
    });

    describe('workspace isolation', () => {
        it('allows same record id in different workspaces', async () => {
            const sharedPk = 'shared-id';
            const opA = makeOp({ tableName: 'threads', pk: sharedPk });
            const opB = makeOp({ tableName: 'threads', pk: sharedPk });

            const resultA = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: 'ws-A' },
                ops: [opA],
            });
            const resultB = await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: 'ws-B' },
                ops: [opB],
            });

            expect(resultA.results[0]!.success).toBe(true);
            expect(resultB.results[0]!.success).toBe(true);

            const raw = getRawDb();
            const count = raw
                .prepare(
                    `SELECT COUNT(*) as cnt
                     FROM s_threads
                     WHERE id = ? AND workspace_id IN ('ws-A', 'ws-B')`
                )
                .get(sharedPk) as { cnt: number };

            expect(count.cnt).toBe(2);
        });
    });

    describe('byte-bounded pages', () => {
        it.each(['sqlite', 'd1'] as const)('makes progress past an oversized legacy row on %s', async runtime => {
            if (runtime === 'd1') await useD1TestDatabase();
            const ops = ['large-legacy', 'small-next'].map(pk => makeOp({ tableName: 'threads', pk }));
            await adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation: await readHistoryIncarnation() });
            const payload = { id: 'large-legacy', title: 'x'.repeat(1_100_000) };
            const update = async (query: string) => {
                if (runtime === 'd1') await d1TestDatabase!.database.prepare(query).bind(JSON.stringify(payload), WORKSPACE_ID, 'large-legacy').run();
                else getRawDb().prepare(query).run(JSON.stringify(payload), WORKSPACE_ID, 'large-legacy');
            };
            await update('UPDATE change_log SET payload_json = ? WHERE workspace_id = ? AND pk = ?');
            await update('UPDATE s_threads SET data_json = ? WHERE workspace_id = ? AND id = ?');
            const first = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 0, limit: 100 });
            expect(first.changes.map(item => item.pk)).toEqual(['small-next']);
            expect(first.unavailable).toEqual([expect.objectContaining({pk:'large-legacy',reason:'payload_oversized'})]);
            expect(first.hasMore).toBe(false);
            const snapshot = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, pageSize: 100 });
            expect(snapshot.items.map(item => item.pk)).toEqual(['small-next']);
            expect(snapshot.unavailable).toEqual([expect.objectContaining({pk:'large-legacy',reason:'payload_oversized'})]);
            expect(snapshot.nextPageToken).toBeNull();
        });

        it.each(['pull', 'snapshot'] as const)('bounds D1 response payloads read for a large %s page', async method => {
            await useD1TestDatabase();
            const ops = Array.from({ length: 8 }, (_, i) => makeOp({ tableName: 'threads', pk: `read-${i}`,
                payload: { id: `read-${i}`, title: 'x'.repeat(200_000) } }));
            await adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation: await readHistoryIncarnation() });
            const database = d1TestDatabase!.database;
            const prepare = database.prepare.bind(database);
            let returnedBytes = 0;
            // Preserve statement identity for the D1 emulator's atomic batch.
            // Observe CTE reads as well as ordinary SELECTs.
            const observe = (statement: ReturnType<typeof prepare>): ReturnType<typeof prepare> => {
                const bind = statement.bind.bind(statement);
                const all = statement.all.bind(statement);
                statement.bind = (...values) => observe(bind(...values));
                statement.all = async <T>() => {
                    const result = await all<T>();
                    returnedBytes += Buffer.byteLength(JSON.stringify(result.results ?? []));
                    return result;
                };
                return statement;
            };
            const spy = vi.spyOn(database, 'prepare').mockImplementation(query =>
                /^\s*(select|with)\b/i.test(query) ? observe(prepare(query)) : prepare(query));
            try {
                if (method === 'pull') {
                    const pull = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 0, limit: 100 });
                    expect(pull.hasMore).toBe(true);
                } else {
                    const snapshot = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, pageSize: 100 });
                    expect(snapshot.nextPageToken).toBeTruthy();
                }
                expect(returnedBytes).toBeGreaterThan(800_000);
                expect(returnedBytes).toBeLessThan(1_100_000);
            } finally { spy.mockRestore(); }
        });

        it.each(['sqlite', 'd1'] as const)('preserves every change and snapshot item across %s byte-limited pages', async runtime => {
            if (runtime === 'd1') await useD1TestDatabase();
            const ops = Array.from({ length: 8 }, (_, i) => makeOp({
                tableName: 'threads', pk: `large-${i}`,
                payload: { id: `large-${i}`, title: `${i}` + 'x'.repeat(200_000) },
            }));
            const pushed = await adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation: await readHistoryIncarnation() });
            expect(pushed.results.every(result => result.success)).toBe(true);
            const changes: string[] = [];
            const changePayloads: unknown[] = [];
            let cursor = 0;
            let more = true;
            let pullPages = 0;
            while (more) {
                const page = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor, limit: 100 });
                expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024 * 1024);
                expect(page.nextCursor).toBeGreaterThan(cursor);
                changes.push(...page.changes.map(change => change.pk));
                changePayloads.push(...page.changes.map(change => change.payload));
                cursor = page.nextCursor;
                more = page.hasMore;
                expect(++pullPages).toBeLessThan(10);
            }
            expect(changes).toEqual(ops.map(op => op.pk));
            expect(changePayloads).toMatchObject(ops.map(op => op.payload));
            expect(pullPages).toBeGreaterThan(1);
            const items: string[] = [];
            const itemPayloads: unknown[] = [];
            let pageToken: string | undefined;
            let snapshotId: string | undefined;
            let watermark: number | undefined;
            let snapshotPages = 0;
            do {
                const page = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, pageSize: 100, pageToken });
                expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(1024 * 1024);
                snapshotId ??= page.snapshotId;
                watermark ??= page.highWatermark;
                expect(page.snapshotId).toBe(snapshotId);
                expect(page.highWatermark).toBe(watermark);
                items.push(...page.items.map(item => item.pk));
                itemPayloads.push(...page.items.map(item => item.kind === 'row' ? item.payload : null));
                pageToken = page.nextPageToken ?? undefined;
                expect(++snapshotPages).toBeLessThan(10);
            } while (pageToken);
            expect(items).toEqual(ops.map(op => op.pk));
            expect(itemPayloads).toMatchObject(ops.map(op => op.payload));
            expect(snapshotPages).toBeGreaterThan(1);
        });
    });

    it.each(['sqlite', 'd1'] as const)('advances over filtered notification rows at %s byte boundaries', async runtime => {
        if (runtime === 'd1') await useD1TestDatabase();
        const alice = makeSessionEvent('user-alice');
        const bob = makeSessionEvent('user-bob');
        const large = (i: number) => makeOp({ tableName: 'threads', pk: `boundary-${i}`,
            payload: { id: `boundary-${i}`, title: 'x'.repeat(200_000) } });
        await adapter.push(alice, { ...makeBatch(Array.from({ length: 5 }, (_, i) => large(i))), historyIncarnation: await readHistoryIncarnation() });
        await adapter.push(bob, { ...makeBatch([makeOp({ tableName: 'notifications', pk: 'private' })]), historyIncarnation: await readHistoryIncarnation() });
        await adapter.push(alice, { ...makeBatch([large(5)]), historyIncarnation: await readHistoryIncarnation() });
        const first = await adapter.pull(alice, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 0, limit: 100 });
        expect(first.changes).toHaveLength(5);
        expect(first.nextCursor).toBe(6);
        expect(first.hasMore).toBe(true);
        const second = await adapter.pull(alice, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: first.nextCursor, limit: 100 });
        expect(second.changes.map(change => change.pk)).toEqual(['boundary-5']);
        expect(second.nextCursor).toBe(7);
        expect(second.hasMore).toBe(false);
    });

    describe('pull', () => {
        it.each(['native', 'd1'])('rejects unsafe version allocation atomically on %s', async driver => {
            if (driver === 'd1') await useD1TestDatabase();
            const db = getSqliteDb();
            await sql`INSERT INTO server_version_counter (workspace_id, value) VALUES (${WORKSPACE_ID}, ${Number.MAX_SAFE_INTEGER - 2})`.execute(db);
            const batch = makeBatch([1, 2].map(n => makeOp({ tableName: 'threads', pk: `overflow-${n}` })));
            await expect(adapter.push(stubEvent, { ...batch, historyIncarnation: await readHistoryIncarnation() })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
            expect((await db.selectFrom('server_version_counter').select('value').executeTakeFirst())?.value).toBe(Number.MAX_SAFE_INTEGER - 2);
            expect(await db.selectFrom('change_log').selectAll().execute()).toEqual([]);
            expect(await db.selectFrom('s_threads').selectAll().execute()).toEqual([]);
            const lastSafe = await adapter.push(stubEvent, { ...makeBatch([batch.ops[0]!]), historyIncarnation: await readHistoryIncarnation() });
            expect(lastSafe.serverVersion).toBe(Number.MAX_SAFE_INTEGER - 1);
            await expect(adapter.push(stubEvent, { ...makeBatch([batch.ops[1]!]), historyIncarnation: await readHistoryIncarnation() })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
            await sql`UPDATE change_log SET created_at = 0`.execute(db);
            await adapter.gcChangeLog(stubEvent, { scope: { workspaceId: WORKSPACE_ID }, retentionSeconds: 86400 });
            for (const cursor of [Number.MAX_SAFE_INTEGER - 2, Number.MAX_SAFE_INTEGER - 1]) {
                const pulled = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor, limit: 10 });
                expect(pulled).toMatchObject({ oldestRetainedVersion: Number.MAX_SAFE_INTEGER,
                    requiresSnapshot: cursor < Number.MAX_SAFE_INTEGER - 1 });
            }
        });

        it.each(['native', 'd1'].flatMap(driver => [0, 4].map(cursor => ({ driver, cursor }))))('signals recovery at cursor $cursor before decoding poisoned history on $driver', async ({ driver, cursor }) => {
            if (driver === 'd1') await useD1TestDatabase();
            await adapter.push(stubEvent, { ...makeBatch([1, 2, 3].map(n => makeOp({ tableName: 'threads', pk: `recovery-${n}` }))), historyIncarnation: await readHistoryIncarnation() });
            const db = getSqliteDb();
            await sql`DELETE FROM change_log WHERE server_version < 3`.execute(db);
            await sql`UPDATE change_log SET payload_json = '{broken'`.execute(db);
            await expect(adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor, limit: 10 }))
                .resolves.toEqual({ historyIncarnation: await readHistoryIncarnation(), unavailable: [], changes: [], nextCursor: cursor, hasMore: false, oldestRetainedVersion: 3, requiresSnapshot: true });
            // oldest - 1 is covered and must attempt to read the retained row.
            await expect(adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 2, limit: 10 })).resolves.toMatchObject({changes:[],nextCursor:3,unavailable:[{serverVersion:3}]});
            await sql`UPDATE change_log SET payload_json = ${JSON.stringify(validSyncPayload('threads','recovery-3',{clock:1}))}`.execute(db);
            const covered = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 2, limit: 10 });
            expect(covered.requiresSnapshot).toBe(false);
            expect(covered.changes.map(change => change.serverVersion)).toEqual([3]);
        });

        it('returns changes after cursor', async () => {
            const op1 = makeOp({ tableName: 'threads', pk: 't-1' });
            const op2 = makeOp({ tableName: 'threads', pk: 't-2' });
            const op3 = makeOp({ tableName: 'messages', pk: 'm-1' });

            await adapter.push(stubEvent, { ...makeBatch([op1, op2, op3]), historyIncarnation: await readHistoryIncarnation() });

            const pullReq: PullRequest = {
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 1, // after first
                limit: 10,
            };

            const result = await adapter.pull(stubEvent, { ...pullReq, historyIncarnation: await readHistoryIncarnation() });

            expect(result.changes.length).toBe(2);
            expect(result.changes[0]!.serverVersion).toBe(2);
            expect(result.changes[1]!.serverVersion).toBe(3);
            expect(result.hasMore).toBe(false);
            expect(result.nextCursor).toBe(3);
        });

        it('respects limit and hasMore', async () => {
            // Push 5 ops
            const ops = Array.from({ length: 5 }, (_, i) =>
                makeOp({ tableName: 'threads', pk: `t-${i}` })
            );
            await adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation: await readHistoryIncarnation() });

            const result = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 0,
                limit: 3,
            });

            expect(result.changes.length).toBe(3);
            expect(result.hasMore).toBe(true);
            expect(result.nextCursor).toBe(3);
        });

        it('uses safe default limit when limit is undefined or NaN', async () => {
            const ops = Array.from({ length: 3 }, (_, i) =>
                makeOp({ tableName: 'threads', pk: `t-default-${i}` })
            );
            await adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation: await readHistoryIncarnation() });

            const undefinedLimit = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 0,
                limit: undefined as unknown as number,
            });
            const nanLimit = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 0,
                limit: Number.NaN,
            });

            expect(undefinedLimit.changes.length).toBe(3);
            expect(undefinedLimit.hasMore).toBe(false);
            expect(nanLimit.changes.length).toBe(3);
            expect(nanLimit.hasMore).toBe(false);
        });

        it('clamps non-positive limits to 1', async () => {
            const ops = Array.from({ length: 5 }, (_, i) =>
                makeOp({ tableName: 'threads', pk: `t-min-${i}` })
            );
            await adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation: await readHistoryIncarnation() });

            const result = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 0,
                limit: 0,
            });

            expect(result.changes.length).toBe(1);
            expect(result.hasMore).toBe(true);
            expect(result.nextCursor).toBe(1);
        });

        it('filters by table', async () => {
            const ops = [
                makeOp({ tableName: 'threads', pk: 't-1' }),
                makeOp({ tableName: 'messages', pk: 'm-1' }),
                makeOp({ tableName: 'threads', pk: 't-2' }),
            ];
            await adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation: await readHistoryIncarnation() });

            const result = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 0,
                limit: 10,
                tables: ['threads'],
            });

            expect(result.changes.length).toBe(2);
            expect(result.changes.every((c) => c.tableName === 'threads')).toBe(true);
        });

        it('returns empty for no new changes', async () => {
            const result = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 0,
                limit: 10,
            });

            expect(result.changes.length).toBe(0);
            expect(result.hasMore).toBe(false);
            expect(result.nextCursor).toBe(0);
        });

        it('includes payload in pull response', async () => {
            const op = makeOp({
                tableName: 'threads',
                pk: 't-1',
                payload: { id: 't-1', title: 'Hello' },
            });
            await adapter.push(stubEvent, { ...makeBatch([op]), historyIncarnation: await readHistoryIncarnation() });

            const result = await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 0,
                limit: 10,
            });

            expect(result.changes[0]!.payload).toMatchObject({ id: 't-1', title: 'Hello' });
            expect(result.changes[0]!.stamp.opId).toBe(op.stamp.opId);
        });
    });

    describe('snapshot', () => {
        // Failure inventory: Trash payloads disappear in normal sync snapshots;
        // paging can mix archive/sync modes or observe later writes. Exercise the
        // real SQLite and D1 transaction paths; no snapshot implementation mocks.
        it.each(['sqlite', 'd1'] as const)('retains Trash metadata in a frozen, mode-bound %s backup', async runtime => {
            if (runtime === 'd1') await useD1TestDatabase();
            const scope = { workspaceId: WORKSPACE_ID };
            const hashes = ['a', 'b'].map(character => `sha256:${character.repeat(64)}`);
            const ops = hashes.map(hash => makeOp({ tableName: 'file_meta', pk: hash, payload: {
                hash, name: 'original.txt', mime_type: 'text/plain', kind: 'file', size_bytes: 8,
                storage_id: `object-${hash}`, storage_provider_id: 'fs', ref_count: 0,
                created_at: 1, updated_at: 1, clock: 1, deleted: false,
            } }));
            const deletion = makeOp({ tableName: 'file_meta', pk: hashes[1]!, operation: 'delete',
                stamp: { clock: 2, hlc: '2025-01-02T00:00:00.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() } });
            await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope, ops: [...ops, deletion], fileKindCapability: 'v1', workspaceItemCapability: 'v1' });
            const request = { scope, tables: ['file_meta'], pageSize: 1, fileKindCapability: 'v1' as const, workspaceItemCapability: 'v1' as const };
            const normal = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(), ...request, pageSize: 10 });
            expect(normal.items).toContainEqual(expect.objectContaining({ kind: 'tombstone', pk: hashes[1] }));
            const first = await adapter.backupSnapshot(stubEvent, { ...request, historyIncarnation: await readHistoryIncarnation() });
            expect(first.nextPageToken).toBeTruthy();
            await expect(adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(), ...request, pageToken: first.nextPageToken! })).rejects.toThrow(/mode/i);
            const syncFirst = await adapter.snapshot(stubEvent, { ...request, historyIncarnation: await readHistoryIncarnation() });
            await expect(adapter.backupSnapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(), ...request, pageToken: syncFirst.nextPageToken! })).rejects.toThrow(/mode/i);
            await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope, ops: [makeOp({ ...ops[1]!, payload: { ...ops[1]!.payload as object, name: 'later.txt' },
                stamp: { clock: 3, hlc: '2025-01-03T00:00:00.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() } })], fileKindCapability: 'v1', workspaceItemCapability: 'v1' });
            const next = await adapter.backupSnapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(), ...request, pageToken: first.nextPageToken! });
            expect(next.highWatermark).toBe(first.highWatermark);
            expect(next.nextPageToken).toBeNull();
            expect([...first.items, ...next.items]).toEqual([
                expect.objectContaining({ kind: 'row', pk: hashes[0] }),
                expect.objectContaining({ kind: 'row', pk: hashes[1], payload: expect.objectContaining({ deleted: true, name: 'original.txt', storage_id: `object-${hashes[1]}` }) }),
            ]);
        });
        async function collectRemainingPages(first: SnapshotResponse): Promise<{
            pages: SnapshotResponse[];
            items: SnapshotItem[];
        }> {
            const pages = [first];
            const items = [...first.items];
            let pageToken = first.nextPageToken;

            while (pageToken) {
                const page = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                    scope: { workspaceId: WORKSPACE_ID },
                    pageSize: 2,
                    pageToken,
                });
                pages.push(page);
                items.push(...page.items);
                pageToken = page.nextPageToken;
            }

            return { pages, items };
        }

        it('bootstraps unchanged materialized rows after their original change-log entries are pruned', async () => {
            const unchanged = makeOp({
                tableName: 'messages',
                pk: 'message-retained',
                payload: { id: 'message-retained', body: 'still here', deleted: false },
            });
            await adapter.push(stubEvent, { ...makeBatch([unchanged]), historyIncarnation: await readHistoryIncarnation() });

            const raw = getRawDb();
            raw.prepare('DELETE FROM change_log WHERE workspace_id = ?').run(WORKSPACE_ID);
            expect(
                (raw.prepare('SELECT COUNT(*) AS count FROM change_log').get() as { count: number }).count
            ).toBe(0);

            const page = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                pageSize: 10,
            });

            expect(page.highWatermark).toBe(1);
            expect(page.items).toContainEqual(expect.objectContaining({
                kind: 'row',
                tableName: 'messages',
                pk: 'message-retained',
                payload: expect.objectContaining({ id: 'message-retained', body: 'still here' }),
                revision: { opId: unchanged.stamp.opId, hlc: unchanged.stamp.hlc, clock: 1 },
            }));
        });

        it('returns every canonical live row and required tombstone exactly once across bounded pages', async () => {
            const message = makeOp({ tableName: 'messages', pk: 'message-a' });
            const project = makeOp({ tableName: 'projects', pk: 'project-deleted' });
            const threadB = makeOp({ tableName: 'threads', pk: 'thread-b' });
            const threadA = makeOp({ tableName: 'threads', pk: 'thread-a' });
            const deletion = makeOp({
                tableName: 'projects',
                pk: 'project-deleted',
                operation: 'delete',
                stamp: {
                    clock: 2,
                    hlc: '2025-01-01T00:00:01.000Z-0000',
                    deviceId: DEVICE_A,
                    opId: randomUUID(),
                },
            });

            await adapter.push(
                stubEvent,
                { ...makeBatch([threadB, message, project, threadA, deletion]), historyIncarnation: await readHistoryIncarnation() }
            );

            const first = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                pageSize: 2,
            });
            const { pages, items } = await collectRemainingPages(first);

            expect(pages).toHaveLength(2);
            expect(pages.every((page) => page.items.length <= 2)).toBe(true);
            expect(new Set(pages.map((page) => page.snapshotId))).toEqual(
                new Set([first.snapshotId])
            );
            expect(new Set(pages.map((page) => page.highWatermark))).toEqual(
                new Set([5])
            );
            expect(items.map((item) => `${item.tableName}:${item.pk}:${item.kind}`)).toEqual([
                'messages:message-a:row',
                'projects:project-deleted:tombstone',
                'threads:thread-a:row',
                'threads:thread-b:row',
            ]);
            expect(new Set(items.map((item) => `${item.tableName}:${item.pk}`)).size).toBe(4);

            const messageItem = items[0];
            expect(messageItem).toMatchObject({
                kind: 'row',
                revision: {
                    clock: message.stamp.clock,
                    hlc: message.stamp.hlc,
                    opId: message.stamp.opId,
                },
            });
            const tombstone = items[1];
            expect(tombstone).toMatchObject({
                kind: 'tombstone',
                revision: {
                    clock: deletion.stamp.clock,
                    hlc: deletion.stamp.hlc,
                    opId: deletion.stamp.opId,
                },
            });
            expect(
                tombstone?.kind === 'tombstone' && tombstone.serverDeletedAt
            ).toEqual(expect.any(Number));
        });

        it('keeps later pages pinned to the first-page high-watermark while writes continue', async () => {
            const originalThread = makeOp({
                tableName: 'threads',
                pk: 'thread-a',
                payload: { id: 'thread-a', title: 'before snapshot' },
            });
            const originalMessage = makeOp({
                tableName: 'messages',
                pk: 'message-a',
            });
            const originalProject = makeOp({
                tableName: 'projects',
                pk: 'project-a',
            });
            await adapter.push(
                stubEvent,
                { ...makeBatch([originalThread, originalMessage, originalProject]), historyIncarnation: await readHistoryIncarnation() }
            );

            const first = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                pageSize: 1,
            });
            expect(first.highWatermark).toBe(3);
            expect(first.items).toHaveLength(1);
            expect(first.nextPageToken).not.toBeNull();

            const updateThread = makeOp({
                tableName: 'threads',
                pk: 'thread-a',
                payload: { id: 'thread-a', title: 'after snapshot' },
                stamp: {
                    clock: 2,
                    hlc: '2025-01-01T00:00:02.000Z-0000',
                    deviceId: DEVICE_B,
                    opId: randomUUID(),
                },
            });
            const newNotification = makeOp({
                tableName: 'notifications',
                pk: 'notification-after',
            });
            const deleteProject = makeOp({
                tableName: 'projects',
                pk: 'project-a',
                operation: 'delete',
                stamp: {
                    clock: 2,
                    hlc: '2025-01-01T00:00:03.000Z-0000',
                    deviceId: DEVICE_B,
                    opId: randomUUID(),
                },
            });
            await adapter.push(
                makeSessionEvent('user-snapshot'),
                { ...makeBatch([updateThread, newNotification, deleteProject]), historyIncarnation: await readHistoryIncarnation() }
            );

            const pages = [first];
            const items = [...first.items];
            let pageToken = first.nextPageToken;
            while (pageToken) {
                const page = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                    scope: { workspaceId: WORKSPACE_ID },
                    pageSize: 1,
                    pageToken,
                });
                pages.push(page);
                items.push(...page.items);
                pageToken = page.nextPageToken;
            }

            expect(pages).toHaveLength(3);
            expect(pages.every((page) => page.highWatermark === 3)).toBe(true);
            expect(pages.every((page) => page.snapshotId === first.snapshotId)).toBe(true);
            expect(items.map((item) => `${item.tableName}:${item.pk}:${item.kind}`)).toEqual([
                'messages:message-a:row',
                'projects:project-a:row',
                'threads:thread-a:row',
            ]);
            expect(items).not.toContainEqual(
                expect.objectContaining({ pk: 'notification-after' })
            );
            expect(items.find((item) => item.pk === 'thread-a')).toMatchObject({
                kind: 'row',
                payload: { id: 'thread-a', title: 'before snapshot' },
                revision: { opId: originalThread.stamp.opId },
            });

            const replay = await adapter.pull(makeSessionEvent('user-snapshot'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: first.highWatermark,
                limit: 10,
            });
            expect(replay.changes.map((change) => change.stamp.opId)).toEqual([
                updateThread.stamp.opId,
                newNotification.stamp.opId,
                deleteProject.stamp.opId,
            ]);
        });
    });

    describe('canonical storage queries', () => {
        // Failure modes: retained queries accidentally read reference edges or the
        // prunable log, leak live/foreign rows, invent placeholder sizes, or lose
        // the metadata needed for read-only accounting after a winning delete.
        it.each(['native', 'd1'] as const)('keyset-pages retained materialized metadata independently of sync history with %s', async (runtime) => {
            if (runtime === 'd1') await useD1TestDatabase();
            const hashes = ['a', 'b', 'c', 'd'].map((letter) => `sha256:${letter.repeat(64)}`);
            const metadata = (hash: string) => makeOp({
                tableName: 'file_meta', pk: hash,
                payload: { hash, size_bytes: 321, storage_id: 'object-1', name: 'retained.png', mime_type: 'image/png', kind: 'image' },
            });
            await adapter.push(stubEvent, { ...makeBatch([
                metadata(hashes[0]!), metadata(hashes[2]!),
                makeOp({ tableName: 'messages', pk: 'reference', payload: { id: 'reference', file_hashes: JSON.stringify([hashes[2]]) } }),
            ]), historyIncarnation: await readHistoryIncarnation() });
            const deletion = (hash: string) => makeOp({
                tableName: 'file_meta', pk: hash, operation: 'delete',
                stamp: { clock: 2, hlc: '2025-01-01T00:00:02.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() },
            });
            await adapter.push(stubEvent, { ...makeBatch([deletion(hashes[0]!), deletion(hashes[1]!)]), historyIncarnation: await readHistoryIncarnation() });
            await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: 'foreign' }, ops: [metadata(hashes[3]!), deletion(hashes[3]!)] });
            await getSqliteDb().deleteFrom('change_log').execute();
            await getSqliteDb().deleteFrom('tombstones').execute();

            const query = { scope: { workspaceId: WORKSPACE_ID }, kind: 'retained_metadata' as const, limit: 1 };
            const first = await adapter.queryCanonicalStorage(makeSessionEvent('owner'), query);
            expect(first).toMatchObject({
                items: [{ kind: 'retained_metadata', hash: 'a'.repeat(64), sizeBytes: 321, storageId: 'object-1',
                    name: 'retained.png', mimeType: 'image/png', fileKind: 'image', updatedAt: expect.any(Number) }],
                hasMore: true, nextCursor: expect.any(String),
            });
            expect(adapter.capabilities.retainedStorageMetadata).toBe('v1');
            const second = await adapter.queryCanonicalStorage(stubEvent, { ...query, cursor: first.nextCursor });
            expect(second).toEqual({ items: [{ kind: 'retained_metadata', hash: 'b'.repeat(64), updatedAt: expect.any(Number) }], hasMore: false });
            expect(await adapter.queryCanonicalStorage(stubEvent, { ...query, hash: hashes[0]!.toUpperCase() })).toEqual({ items: first.items, hasMore: false });
            await expect(adapter.queryCanonicalStorage(stubEvent, { ...query, kind: 'live_metadata', cursor: first.nextCursor })).rejects.toThrow('Invalid canonical storage cursor');
            await expect(adapter.queryCanonicalStorage(makeSessionEvent('owner'), { ...query, scope: { workspaceId: 'foreign' } })).rejects.toThrow('Forbidden');
        });

        // Unknown retained sizes are allowed only when absent, never when a
        // stored value is malformed and would silently corrupt byte accounting.
        it.each([null, -1, '321', Number.MAX_SAFE_INTEGER + 1])('rejects malformed retained size %s', async (size) => {
            const hash = `sha256:${'a'.repeat(64)}`;
            await adapter.push(stubEvent, { ...makeBatch([makeOp({ tableName: 'file_meta', pk: hash, payload: { hash, size_bytes: 1 } })]), historyIncarnation: await readHistoryIncarnation() });
            await adapter.push(stubEvent, { ...makeBatch([makeOp({ tableName: 'file_meta', pk: hash, operation: 'delete',
                stamp: { clock: 2, hlc: '2025-01-01T00:00:02.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() } })]), historyIncarnation: await readHistoryIncarnation() });
            getRawDb().prepare("UPDATE s_file_meta SET data_json = json_set(data_json, '$.size_bytes', json(?))").run(JSON.stringify(size));
            await expect(adapter.queryCanonicalStorage(stubEvent, {
                scope: { workspaceId: WORKSPACE_ID }, kind: 'retained_metadata',
            })).rejects.toThrow('Invalid canonical file size');
        });

        it('reads live metadata from materialized state after logs are pruned and ignores a losing delete', async () => {
            const hash = `sha256:${'a'.repeat(64)}`;
            const put = makeOp({
                tableName: 'file_meta',
                pk: hash,
                payload: {
                    hash,
                    name: 'live.png',
                    mime_type: 'image/png',
                    kind: 'image',
                    size_bytes: 321,
                    storage_id: 'object-1',
                    deleted: false,
                },
                stamp: {
                    clock: 5,
                    hlc: '2025-01-01T00:00:05.000Z-0000',
                    deviceId: DEVICE_A,
                    opId: randomUUID(),
                },
            });
            const losingDelete = makeOp({
                tableName: 'file_meta',
                pk: hash,
                operation: 'delete',
                stamp: {
                    clock: 4,
                    hlc: '2025-01-01T00:00:04.000Z-0000',
                    deviceId: DEVICE_B,
                    opId: randomUUID(),
                },
            });
            await adapter.push(stubEvent, { ...makeBatch([put]), historyIncarnation: await readHistoryIncarnation() });
            await adapter.push(stubEvent, { ...makeBatch([losingDelete]), historyIncarnation: await readHistoryIncarnation() });
            getRawDb().prepare('DELETE FROM change_log WHERE workspace_id = ?').run(WORKSPACE_ID);

            const page = await adapter.queryCanonicalStorage(stubEvent, {
                scope: { workspaceId: WORKSPACE_ID },
                kind: 'live_metadata',
                hash,
                limit: 1,
            });

            expect(page).toEqual({
                items: [{
                    kind: 'metadata',
                    hash: 'a'.repeat(64),
                    sizeBytes: 321,
                    storageId: 'object-1',
                    mimeType: 'image/png',
                    name: 'live.png',
                    fileKind: 'image',
                    updatedAt: expect.any(Number),
                }],
                hasMore: false,
            });
        });

        it.each(['native', 'd1'] as const)('resumes a reference page after a long Unicode source ID on %s', async runtime => {
            if (runtime === 'd1') await useD1TestDatabase();
            const id = '文'.repeat(1024);
            const hashes = ['a', 'b'].map(letter => `sha256:${letter.repeat(64)}`);
            const batch = makeBatch([makeOp({
                tableName: 'messages', pk: id, payload: { id, file_hashes: JSON.stringify(hashes) },
            })]);
            await adapter.push(stubEvent, { ...batch, historyIncarnation: await readHistoryIncarnation() });

            const query = { scope: { workspaceId: WORKSPACE_ID }, kind: 'reference_edges' as const, limit: 1 };
            const first = await adapter.queryCanonicalStorage(stubEvent, query);
            expect(first).toMatchObject({ items: [{ sourceId: id, hash: 'a'.repeat(64) }], hasMore: true });
            const last = await adapter.queryCanonicalStorage(stubEvent, { ...query, cursor: first.nextCursor });
            expect(last).toMatchObject({ items: [{ sourceId: id, hash: 'b'.repeat(64) }], hasMore: false });
        });

        it('accepts a zero-byte upload reservation', async () => {
            const now = Math.floor(Date.now() / 1000);
            await expect(adapter.reserveUploadIntent(stubEvent, {
                intentId: 'intent-empty',
                workspaceId: WORKSPACE_ID,
                hash: `sha256:${'d'.repeat(64)}`,
                mimeType: 'application/octet-stream',
                sizeBytes: 0,
                expiresAt: now + 60,
            })).resolves.toBeUndefined();
            expect(getRawDb().prepare(
                'SELECT size_bytes FROM upload_intents WHERE id = ?',
            ).get('intent-empty')).toMatchObject({ size_bytes: 0 });
        });

        it.each([
            ['catalog', { post_type: 'or3:file' }],
            ['trashed catalog', { post_type: 'or3:file', meta: JSON.stringify({ 'or3.workspace-item': { version: 1, trashed_at: 10 } }) }],
            ['trashed document', { post_type: 'doc', meta: JSON.stringify({ 'or3.workspace-item': { version: 1, trashed_at: 10 } }) }],
            ['checkpoint', { post_type: 'or3:document-revision' }],
        ])('keyset-pages retained %s reference edges with a strict response bound', async (_label, state) => {
            const hashes = ['a', 'b', 'c'].map((letter) => `sha256:${letter.repeat(64)}`);
            const batch = makeBatch([
                makeOp({
                    tableName: 'messages',
                    pk: 'message-1',
                    payload: { id: 'message-1', file_hashes: JSON.stringify(hashes.slice(0, 2)), deleted: false },
                }),
                makeOp({
                    tableName: 'posts',
                    pk: 'post-1',
                    payload: { id: 'post-1', ...state, file_hashes: JSON.stringify(hashes.slice(2)), deleted: false },
                }),
            ]);
            await adapter.push(stubEvent, { historyIncarnation: await readHistoryIncarnation(), ...batch, workspaceItemCapability: 'v1' });

            const found: string[] = [];
            let cursor: string | undefined;
            do {
                const page = await adapter.queryCanonicalStorage(stubEvent, {
                    scope: { workspaceId: WORKSPACE_ID },
                    kind: 'reference_edges',
                    cursor,
                    limit: 1,
                });
                expect(page.items.length).toBeLessThanOrEqual(1);
                found.push(...page.items.map((item) => item.kind === 'reference' ? item.hash : 'wrong'));
                cursor = page.nextCursor;
            } while (cursor);

            expect(found).toEqual(['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]);
        });

        it.each(['native', 'd1'] as const)('pages repeated attachment references consistently on %s', async runtime => {
            if (runtime === 'd1') await useD1TestDatabase();
            const hash = `sha256:${'a'.repeat(64)}`;
            const batch = makeBatch(['message-1', 'message-2'].map(id => makeOp({
                tableName: 'messages', pk: id, payload: { id, file_hashes: JSON.stringify([hash, hash]) },
            })));
            await adapter.push(stubEvent, { ...batch, historyIncarnation: await readHistoryIncarnation() });

            const query = { scope: { workspaceId: WORKSPACE_ID }, kind: 'reference_edges' as const, limit: 1 };
            const first = await adapter.queryCanonicalStorage(stubEvent, query);
            expect(first.hasMore).toBe(true);
            const last = await adapter.queryCanonicalStorage(stubEvent, { ...query, cursor: first.nextCursor });
            expect(last.hasMore).toBe(false);
            const all = await adapter.queryCanonicalStorage(stubEvent, { ...query, limit: 10 });
            expect(all.items).toEqual([...first.items, ...last.items]);
            expect(all.items).toEqual(['message-1', 'message-2'].map(sourceId => ({
                kind: 'reference', sourceTable: 'messages', sourceId, hash: 'a'.repeat(64),
            })));
        });

        it('pages active persisted reservations and excludes expired/cancelled rows', async () => {
            const now = Math.floor(Date.now() / 1000);
            await adapter.reserveUploadIntent(stubEvent, {
                intentId: 'intent-active', workspaceId: WORKSPACE_ID, hash: `sha256:${'a'.repeat(64)}`,
                mimeType: 'image/png', sizeBytes: 12, expiresAt: now + 60,
            });
            await adapter.reserveUploadIntent(stubEvent, {
                intentId: 'intent-cancel', workspaceId: WORKSPACE_ID, hash: `sha256:${'b'.repeat(64)}`,
                mimeType: 'image/png', sizeBytes: 20, expiresAt: now + 60,
            });
            await adapter.cancelUploadIntent(stubEvent, { workspaceId: WORKSPACE_ID, intentId: 'intent-cancel' });
            await expect(adapter.queryCanonicalStorage(stubEvent, {
                scope: { workspaceId: WORKSPACE_ID },
                kind: 'active_reservations',
                limit: 10,
                now,
            })).resolves.toEqual({
                items: [{
                    kind: 'reservation', reservationId: 'intent-active', hash: 'a'.repeat(64),
                    sizeBytes: 12, expiresAt: now + 60,
                }],
                hasMore: false,
            });
        });

        describe.each(['native', 'd1'] as const)('upload-intent lifecycle with %s', (runtime) => {
            beforeEach(async () => {
                if (runtime === 'd1') await useD1TestDatabase();
            });

            // Failure modes: D1's asynchronous reads admit concurrent requests over
            // quota, consumed uploads release their charge before metadata arrives,
            // or a zero-byte duplicate loses its charge when the first is cancelled.
            // Retained bytes still incur storage charges after logical deletion.
            // Reservation expiry must not make a consumed original free either.
            it('keeps metadata-only sizes out of another writer\'s upload quota', async () => {
                const hash = `sha256:${'d'.repeat(64)}`;
                const result = await adapter.push(makeSessionEvent('writer-a'), { ...makeBatch([makeOp({
                    tableName: 'file_meta', pk: hash, payload: { hash, size_bytes: 1_000_000, storage_id: 'unverified' },
                })]), historyIncarnation: await readHistoryIncarnation() });
                expect(result.results[0]).toMatchObject({ success: true });
                await expect(adapter.reserveUploadIntent(makeSessionEvent('writer-b'), {
                    intentId: 'honest-upload', workspaceId: WORKSPACE_ID, hash: `sha256:${'e'.repeat(64)}`,
                    mimeType: 'text/plain', sizeBytes: 1, expiresAt: Math.floor(Date.now() / 1000) + 60, workspaceQuotaBytes: 10,
                })).resolves.toBeUndefined();
            });

            it('reconciles old metadata-derived charges from persisted commit receipts on upgrade', async () => {
                const now = Math.floor(Date.now() / 1000);
                const request = { intentId: 'verified-old', workspaceId: WORKSPACE_ID, hash: `sha256:${'a'.repeat(64)}`,
                    mimeType: 'text/plain', sizeBytes: 5, expiresAt: now + 60 };
                await adapter.reserveUploadIntent(stubEvent, request);
                await adapter.consumeUploadIntent(stubEvent, { ...request, storageId: 'verified-blob' });
                const db = getSqliteDb();
                await sql`UPDATE retained_storage SET size_bytes = 999`.execute(db);
                await reconcileVerifiedStorage(db as unknown as Kysely<unknown>);
                await expect(adapter.reserveUploadIntent(stubEvent, { ...request, intentId: 'after-upgrade',
                    hash: `sha256:${'b'.repeat(64)}`, sizeBytes: 5, workspaceQuotaBytes: 10 })).resolves.toBeUndefined();
                await expect(adapter.reserveUploadIntent(stubEvent, { ...request, intentId: 'over-verified-quota',
                    hash: `sha256:${'c'.repeat(64)}`, sizeBytes: 1, workspaceQuotaBytes: 10 })).rejects.toMatchObject({ statusCode: 413 });
            });

            it('keeps retained originals charged after Trash and receipt expiry', async () => {
                const now = Math.floor(Date.now() / 1000);
                const request = { intentId: 'retained', workspaceId: WORKSPACE_ID,
                    hash: `sha256:${'e'.repeat(64)}`, mimeType: 'image/png', sizeBytes: 60,
                    expiresAt: now + 60, workspaceQuotaBytes: 100 };
                await adapter.reserveUploadIntent(stubEvent, request);
                await adapter.consumeUploadIntent(stubEvent, { ...request, storageId: 'retained-object' });
                await adapter.push(stubEvent, { ...makeBatch([makeOp({ tableName: 'file_meta', pk: request.hash,
                    payload: { hash: request.hash, size_bytes: 60, storage_id: 'retained-object' } })]), historyIncarnation: await readHistoryIncarnation() });
                await adapter.push(stubEvent, { ...makeBatch([makeOp({ tableName: 'file_meta', pk: request.hash,
                    operation: 'delete', stamp: { deviceId: DEVICE_A, opId: randomUUID(), hlc: '2025-01-01T00:00:00.000Z-0001', clock: 2 } })]), historyIncarnation: await readHistoryIncarnation() });
                await getSqliteDb().updateTable('upload_intents').set({ expires_at: now - 1 }).where('id', '=', request.intentId).execute();
                await expect(adapter.reserveUploadIntent(stubEvent, { ...request,
                    intentId: 'over-quota', hash: `sha256:${'f'.repeat(64)}` })).rejects.toMatchObject({ statusCode: 413 });
                // Restoring/deduplicating the same immutable content adds no bytes.
                await expect(adapter.reserveUploadIntent(stubEvent, { ...request,
                    intentId: 'restore' })).resolves.toBeUndefined();
            });

            it('reserves size increases above retained metadata and keeps duplicate holds charged', async () => {
                const hash = `sha256:${'a'.repeat(64)}`;
                await adapter.push(stubEvent, { ...makeBatch([makeOp({ tableName: 'file_meta', pk: hash,
                    payload: { hash, size_bytes: 10, storage_id: 'legacy-original' } })]), historyIncarnation: await readHistoryIncarnation() });
                const now = Math.floor(Date.now() / 1000);
                const request = { intentId: 'larger', workspaceId: WORKSPACE_ID, hash,
                    mimeType: 'image/png', sizeBytes: 60, expiresAt: now + 60, workspaceQuotaBytes: 50 };
                await expect(adapter.reserveUploadIntent(stubEvent, request)).rejects.toMatchObject({ statusCode: 413 });
                await adapter.reserveUploadIntent(stubEvent, { ...request, workspaceQuotaBytes: 100 });
                await adapter.reserveUploadIntent(stubEvent, { ...request, intentId: 'duplicate', workspaceQuotaBytes: 100 });
                await expect(adapter.reserveUploadIntent(stubEvent, { ...request, intentId: 'other',
                    hash: `sha256:${'b'.repeat(64)}`, sizeBytes: 41, workspaceQuotaBytes: 100 })).rejects.toMatchObject({ statusCode: 413 });
            });

            it('atomically rejects concurrent reservations that collectively exceed quota', async () => {
                const now = Math.floor(Date.now() / 1000);
                const reserve = (intentId: string, hash: string) => adapter.reserveUploadIntent(stubEvent, {
                    intentId, workspaceId: WORKSPACE_ID, hash, mimeType: 'image/png', sizeBytes: 60,
                    expiresAt: now + 60, workspaceQuotaBytes: 100,
                });
                const results = await Promise.allSettled([
                    reserve('intent-a', `sha256:${'a'.repeat(64)}`),
                    reserve('intent-b', `sha256:${'b'.repeat(64)}`),
                ]);
                expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
                expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
                const pending = await adapter.queryCanonicalStorage(stubEvent, {
                    scope: { workspaceId: WORKSPACE_ID }, kind: 'active_reservations', now,
                });
                expect(pending.items).toHaveLength(1);
                expect(pending.items[0]).toMatchObject({ kind: 'reservation', sizeBytes: 60 });
            });

            it('holds consumed quota until canonical admission without double-counting live metadata', async () => {
                const now = Math.floor(Date.now() / 1000);
                const request = { intentId: 'first', workspaceId: WORKSPACE_ID, hash: `sha256:${'a'.repeat(64)}`,
                    mimeType: 'image/png', sizeBytes: 60, expiresAt: now + 60, workspaceQuotaBytes: 100 };
                await adapter.reserveUploadIntent(stubEvent, request);
                await adapter.consumeUploadIntent(stubEvent, { ...request, storageId: 'object-1' });
                const pending = () => adapter.queryCanonicalStorage(stubEvent, {
                    scope: { workspaceId: WORKSPACE_ID }, kind: 'active_reservations', now,
                });
                expect((await pending()).items).toEqual([{ kind: 'reservation', reservationId: 'first', hash: 'a'.repeat(64), sizeBytes: 60, expiresAt: now + 60 }]);
                await expect(adapter.reserveUploadIntent(stubEvent, { ...request, intentId: 'second', hash: `sha256:${'b'.repeat(64)}` })).rejects.toMatchObject({ statusCode: 413 });
                await adapter.push(stubEvent, { ...makeBatch([makeOp({ tableName: 'file_meta', pk: request.hash,
                    payload: { hash: request.hash, size_bytes: 60 } })]), historyIncarnation: await readHistoryIncarnation() });
                expect((await pending()).items).toEqual([]);
                await expect(adapter.reserveUploadIntent(stubEvent, { ...request, intentId: 'third', hash: `sha256:${'c'.repeat(64)}`, sizeBytes: 40 })).resolves.toBeUndefined();
            });

            // A consumed receipt can retry only within the original authorization
            // TTL. Its physically retained bytes remain charged after that TTL.
            it('expires consumed receipt replay while retaining its physical storage charge', async () => {
                const now = Math.floor(Date.now() / 1000);
                const currentTime = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
                try {
                    const request = { intentId: 'interrupted', workspaceId: WORKSPACE_ID, hash: `sha256:${'a'.repeat(64)}`,
                        mimeType: 'image/png', sizeBytes: 100, expiresAt: now + 60, workspaceQuotaBytes: 100 };
                    await adapter.reserveUploadIntent(stubEvent, request);
                    await adapter.consumeUploadIntent(stubEvent, { ...request, storageId: 'object-1' });
                    await expect(adapter.consumeUploadIntent(stubEvent, { ...request, storageId: 'object-1' })).resolves.toBeUndefined();
                    currentTime.mockReturnValue((now + 61) * 1000);
                    await expect(adapter.consumeUploadIntent(stubEvent, { ...request, storageId: 'object-1' })).rejects.toMatchObject({ statusCode: 409 });
                    await expect(adapter.reserveUploadIntent(stubEvent, { ...request, intentId: 'second',
                        hash: `sha256:${'b'.repeat(64)}`, expiresAt: now + 120 })).rejects.toMatchObject({ statusCode: 413 });
                    const pending = () => adapter.queryCanonicalStorage(stubEvent, {
                        scope: { workspaceId: WORKSPACE_ID }, kind: 'active_reservations', now: now + 61,
                    });
                    expect((await pending()).items).toEqual([]);
                    const receipt = await getSqliteDb().selectFrom('upload_intents').select('expires_at').where('id', '=', request.intentId).executeTakeFirstOrThrow();
                    expect(receipt.expires_at).toBe(now + 60);
                } finally {
                    currentTime.mockRestore();
                }
            });

            it('retains a same-hash reservation after its first intent is cancelled and releases it on expiry', async () => {
                const now = Math.floor(Date.now() / 1000);
                const request = { intentId: 'first', workspaceId: WORKSPACE_ID, hash: `sha256:${'a'.repeat(64)}`,
                    mimeType: 'image/png', sizeBytes: 60, expiresAt: now + 60, workspaceQuotaBytes: 100 };
                await adapter.reserveUploadIntent(stubEvent, request);
                await adapter.reserveUploadIntent(stubEvent, { ...request, intentId: 'duplicate' });
                await adapter.cancelUploadIntent(stubEvent, request);
                const pending = () => adapter.queryCanonicalStorage(stubEvent, {
                    scope: { workspaceId: WORKSPACE_ID }, kind: 'active_reservations', now,
                });
                expect((await pending()).items).toEqual([{ kind: 'reservation', reservationId: 'duplicate', hash: 'a'.repeat(64), sizeBytes: 60, expiresAt: now + 60 }]);
                await expect(adapter.reserveUploadIntent(stubEvent, { ...request, intentId: 'second', hash: `sha256:${'b'.repeat(64)}` })).rejects.toMatchObject({ statusCode: 413 });
                await getSqliteDb().updateTable('upload_intents').set({ expires_at: now - 1 }).where('id', '=', 'duplicate').execute();
                expect((await pending()).items).toEqual([]);
                await expect(adapter.reserveUploadIntent(stubEvent, { ...request, intentId: 'second', hash: `sha256:${'b'.repeat(64)}` })).resolves.toBeUndefined();
            });

            // Exact persisted receipts let storage commit retry after interruption.
            // A changed tuple must never turn the consumed intent into a fresh grant.
            it('accepts exact consumed receipt retries and rejects changed authorization fields', async () => {
                const now = Math.floor(Date.now() / 1000);
                const request = {
                    intentId: 'intent-commit', workspaceId: WORKSPACE_ID,
                    hash: `sha256:${'c'.repeat(64)}`, mimeType: 'image/png', sizeBytes: 10,
                    expiresAt: now + 60,
                };
                await adapter.reserveUploadIntent(stubEvent, request);
                await expect(adapter.consumeUploadIntent(stubEvent, {
                    ...request, sizeBytes: 11, storageId: 'object-1',
                })).rejects.toMatchObject({ statusCode: 409 });
                await expect(adapter.consumeUploadIntent(stubEvent, {
                    ...request, storageId: 'object-1',
                })).resolves.toBeUndefined();
                const before = await getSqliteDb().selectFrom('upload_intents').selectAll().where('id', '=', request.intentId).executeTakeFirstOrThrow();
                await expect(adapter.consumeUploadIntent(stubEvent, {
                    ...request, hash: request.hash.toUpperCase(), storageId: 'object-1',
                })).resolves.toBeUndefined();
                for (const changed of [
                    { intentId: 'missing' }, { workspaceId: 'foreign' }, { hash: `sha256:${'d'.repeat(64)}` },
                    { mimeType: 'image/jpeg' }, { sizeBytes: 11 }, { storageId: 'object-2' },
                ]) {
                    await expect(adapter.consumeUploadIntent(stubEvent, { ...request, storageId: 'object-1', ...changed })).rejects.toMatchObject({ statusCode: 409 });
                }
                const after = await getSqliteDb().selectFrom('upload_intents').selectAll().where('id', '=', request.intentId).executeTakeFirstOrThrow();
                expect(after).toEqual(before);
            });

            it.each(['expired', 'cancelled'] as const)('rejects a %s unconsumed authorization', async (status) => {
                const now = Math.floor(Date.now() / 1000);
                const request = { intentId: 'invalid', workspaceId: WORKSPACE_ID, hash: `sha256:${'a'.repeat(64)}`,
                    mimeType: 'image/png', sizeBytes: 60, expiresAt: now + 60 };
                await adapter.reserveUploadIntent(stubEvent, request);
                if (status === 'cancelled') await adapter.cancelUploadIntent(stubEvent, request);
                else await getSqliteDb().updateTable('upload_intents').set({ expires_at: now - 1 }).where('id', '=', request.intentId).execute();
                await expect(adapter.consumeUploadIntent(stubEvent, { ...request, storageId: 'object-1' })).rejects.toMatchObject({ statusCode: 409 });
            });
        });
    });

    it('shares a bounded version watcher and releases it after the last subscriber', async () => {
        vi.useFakeTimers();
        const first: number[] = [], second: number[] = [];
        const fail = vi.fn();
        let stopFirst: (() => void) | undefined, stopSecond: (() => void) | undefined;
        try {
            stopFirst = await adapter.watchVersion!(stubEvent, { workspaceId: WORKSPACE_ID }, position => first.push(position.version), fail);
            stopSecond = await adapter.watchVersion!(stubEvent, { workspaceId: WORKSPACE_ID }, position => second.push(position.version), fail);
            await vi.advanceTimersByTimeAsync(0);
            expect(first).toEqual([0]);
            expect(second).toEqual([0]);
            setWorkspaceVersion(2);
            await vi.advanceTimersByTimeAsync(2000);
            expect(first).toEqual([0, 2]);
            expect(second).toEqual([0, 2]);
            stopFirst(); stopSecond();
            setWorkspaceVersion(3);
            await vi.advanceTimersByTimeAsync(4000);
            expect(first).toEqual([0, 2]);
            expect(second).toEqual([0, 2]);
            expect(fail).not.toHaveBeenCalled();
        } finally { stopFirst?.(); stopSecond?.(); vi.useRealTimers(); }
    });

    describe('workspace scope authorization', () => {
        it('rejects access when resolved session workspace differs from sync scope', async () => {
            const scopedEvent = {
                context: {
                    __or3_session_context_test: {
                        authenticated: true,
                        workspace: { id: 'ws-allowed' },
                    },
                },
            } as unknown as H3Event;

            await expect(
                adapter.pull(scopedEvent, { historyIncarnation: await readHistoryIncarnation(),
                    scope: { workspaceId: 'ws-other' },
                    cursor: 0,
                    limit: 10,
                })
            ).rejects.toMatchObject({ statusCode: 403 });
        });

        it('allows access when resolved session workspace matches sync scope', async () => {
            const scopedEvent = {
                context: {
                    __or3_session_context_test: {
                        authenticated: true,
                        workspace: { id: WORKSPACE_ID },
                    },
                },
            } as unknown as H3Event;

            await adapter.push(scopedEvent, { ...makeBatch([makeOp({ tableName: 'threads', pk: 't-auth' })]), historyIncarnation: await readHistoryIncarnation() });
            const result = await adapter.pull(scopedEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 0,
                limit: 10,
            });

            expect(result.changes.length).toBe(1);
            expect(result.changes[0]!.pk).toBe('t-auth');
        });
    });

    describe('updateCursor', () => {
        it('requires an authenticated device owner', async () => {
            setWorkspaceVersion(1);
            await expect(adapter.updateCursor(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID }, deviceId: DEVICE_A, version: 1,
            })).rejects.toMatchObject({ statusCode: 401 });
        });

        it('creates cursor on first call', async () => {
            setWorkspaceVersion(5);
            await adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                deviceId: DEVICE_A,
                version: 5,
            });

            const raw = getRawDb();
            const row = raw
                .prepare(
                    'SELECT last_seen_version FROM device_cursors WHERE workspace_id = ? AND device_id = ?'
                )
                .get(WORKSPACE_ID, DEVICE_A) as { last_seen_version: number };

            expect(row.last_seen_version).toBe(5);
        });

        it('rejects a regressing cursor and preserves the prior value', async () => {
            setWorkspaceVersion(10);
            await adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                deviceId: DEVICE_A,
                version: 10,
            });

            await expect(adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID }, deviceId: DEVICE_A, version: 5,
            })).rejects.toMatchObject({ statusCode: 409 });

            const raw = getRawDb();
            const row = raw
                .prepare(
                    'SELECT last_seen_version FROM device_cursors WHERE workspace_id = ? AND device_id = ?'
                )
                .get(WORKSPACE_ID, DEVICE_A) as { last_seen_version: number };

            expect(row.last_seen_version).toBe(10);
        });

        it('tracks separate cursors per device', async () => {
            setWorkspaceVersion(10);
            await adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                deviceId: DEVICE_A,
                version: 10,
            });

            await adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                deviceId: DEVICE_B,
                version: 5,
            });

            const raw = getRawDb();
            const rowA = raw
                .prepare(
                    'SELECT last_seen_version FROM device_cursors WHERE workspace_id = ? AND device_id = ?'
                )
                .get(WORKSPACE_ID, DEVICE_A) as { last_seen_version: number };
            const rowB = raw
                .prepare(
                    'SELECT last_seen_version FROM device_cursors WHERE workspace_id = ? AND device_id = ?'
                )
                .get(WORKSPACE_ID, DEVICE_B) as { last_seen_version: number };

            expect(rowA.last_seen_version).toBe(10);
            expect(rowB.last_seen_version).toBe(5);
        });

        it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
            'rejects malformed cursor version %s',
            async (version) => {
                setWorkspaceVersion(10);
                await expect(adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                    scope: { workspaceId: WORKSPACE_ID }, deviceId: DEVICE_A, version,
                })).rejects.toMatchObject({ statusCode: 400 });
            }
        );

        it('rejects a cursor beyond the workspace maximum', async () => {
            setWorkspaceVersion(4);
            await expect(adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID }, deviceId: DEVICE_A, version: 5,
            })).rejects.toMatchObject({ statusCode: 400 });
        });

        it.each(['native', 'd1'] as const)('keeps same-device acknowledgements independent per user on %s', async runtime => {
            if (runtime === 'd1') await useD1TestDatabase();
            await getSqliteDb().insertInto('server_version_counter').values({ workspace_id: WORKSPACE_ID, value: 5 }).execute();
            await getSqliteDb().insertInto('device_cursors').values({ id: 'legacy', workspace_id: WORKSPACE_ID,
                device_id: DEVICE_A, owner_user_id: null, last_seen_version: 0, updated_at: 1 }).execute();
            await adapter.updateCursor(makeSessionEvent('user-b'), { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, deviceId: DEVICE_A, version: 3 });
            await expect(adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID }, deviceId: DEVICE_A, version: 4,
            })).resolves.toBeUndefined();
            const rows = await getSqliteDb().selectFrom('device_cursors').selectAll().where('workspace_id', '=', WORKSPACE_ID).execute();
            expect(rows).toEqual(expect.arrayContaining([
                expect.objectContaining({ owner_user_id: 'user-a', last_seen_version: 4 }),
                expect.objectContaining({ owner_user_id: 'user-b', last_seen_version: 3 }),
            ]));
            expect(rows.find(row => row.id === 'legacy')?.owner_user_id).toBeNull();
            await expect(adapter.updateCursor(makeSessionEvent('user-b'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID }, deviceId: DEVICE_A, version: 2,
            })).rejects.toMatchObject({ statusCode: 409 });
        });

        it('rejects a cross-workspace cursor claim', async () => {
            setWorkspaceVersion(5, 'ws-other');
            await expect(adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: 'ws-other' }, deviceId: DEVICE_A, version: 1,
            })).rejects.toMatchObject({ statusCode: 403 });
        });
    });

    describe('GC', () => {
        it.each(['native', 'd1'])('collects only the age-and-ACK eligible version prefix on %s', async driver => {
            if (driver === 'd1') await useD1TestDatabase();
            await adapter.push(stubEvent, { ...makeBatch(Array.from({ length: 5 }, (_, i) => makeOp({ tableName: 'threads', pk: `prefix-${i}` }))), historyIncarnation: await readHistoryIncarnation() });
            const db = getSqliteDb();
            const collect = () => adapter.gcChangeLog(stubEvent, { scope: { workspaceId: WORKSPACE_ID }, retentionSeconds: 86400 });
            const versions = async () => (await db.selectFrom('change_log').select('server_version').orderBy('server_version').execute()).map(row => row.server_version);
            await sql`UPDATE change_log SET created_at = 0 WHERE server_version IN (1, 3, 5)`.execute(db);
            await collect();
            expect(await versions()).toEqual([2, 3, 4, 5]);
            expect(await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 0, limit: 10 }))
                .toMatchObject({ oldestRetainedVersion: 2, requiresSnapshot: true, nextCursor: 0 });
            await sql`UPDATE change_log SET created_at = 0 WHERE server_version = 2`.execute(db);
            await adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, deviceId: DEVICE_A, version: 2 });
            await collect();
            expect(await versions()).toEqual([3, 4, 5]);
            await sql`DELETE FROM device_cursors`.execute(db);
            await collect();
            expect(await versions()).toEqual([4, 5]);
            expect(await adapter.pull(stubEvent, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 3, limit: 10 }))
                .toMatchObject({ oldestRetainedVersion: 4, requiresSnapshot: false });
        });

        it('gcChangeLog deletes only old history acknowledged by every device', async () => {
            // Push some ops
            const ops = Array.from({ length: 5 }, (_, i) =>
                makeOp({ tableName: 'threads', pk: `t-${i}` })
            );
            await adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation: await readHistoryIncarnation() });

            // Set device cursors — device A at 3, device B at 5
            await adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                deviceId: DEVICE_A,
                version: 3,
            });
            await adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                deviceId: DEVICE_B,
                version: 5,
            });

            // Backdate change_log entries to make them eligible
            const raw = getRawDb();
            raw.prepare(
                'UPDATE change_log SET created_at = 0 WHERE workspace_id = ?'
            ).run(WORKSPACE_ID);

            await adapter.gcChangeLog(stubEvent, {
                scope: { workspaceId: WORKSPACE_ID },
                retentionSeconds: 3600,
            });

            const remaining = raw
                .prepare('SELECT COUNT(*) as cnt FROM change_log WHERE workspace_id = ?')
                .get(WORKSPACE_ID) as { cnt: number };

            expect(remaining.cnt).toBe(2);

            const snapshot = await adapter.snapshot(stubEvent, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                pageSize: 10,
            });
            expect(snapshot.items.filter((item) => item.kind === 'row')).toHaveLength(5);
        });

        it('gcChangeLog preserves entries within retention window', async () => {
            const ops = Array.from({ length: 3 }, (_, i) =>
                makeOp({ tableName: 'threads', pk: `t-${i}` })
            );
            await adapter.push(stubEvent, { ...makeBatch(ops), historyIncarnation: await readHistoryIncarnation() });

            await adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                deviceId: DEVICE_A,
                version: 3,
            });

            // Don't backdate — entries are recent
            await adapter.gcChangeLog(stubEvent, {
                scope: { workspaceId: WORKSPACE_ID },
                retentionSeconds: 86400, // 24 hours
            });

            const raw = getRawDb();
            const remaining = raw
                .prepare('SELECT COUNT(*) as cnt FROM change_log WHERE workspace_id = ?')
                .get(WORKSPACE_ID) as { cnt: number };

            expect(remaining.cnt).toBe(3); // nothing deleted
        });

        it('gcChangeLog collects old history when no active device cursor exists', async () => {
            await adapter.push(stubEvent, { ...makeBatch([
                makeOp({ tableName: 'threads', pk: 'no-cursor-1' }),
                makeOp({ tableName: 'threads', pk: 'no-cursor-2' }),
            ]), historyIncarnation: await readHistoryIncarnation() });
            const raw = getRawDb();
            raw.prepare('UPDATE change_log SET created_at = 0 WHERE workspace_id = ?').run(WORKSPACE_ID);

            await adapter.gcChangeLog(stubEvent, {
                scope: { workspaceId: WORKSPACE_ID }, retentionSeconds: 3600,
            });

            const remaining = raw
                .prepare('SELECT COUNT(*) AS cnt FROM change_log WHERE workspace_id = ?')
                .get(WORKSPACE_ID) as { cnt: number };
            expect(remaining.cnt).toBe(0);
        });

        it('expires a stale cursor instead of allowing it to pin old history forever', async () => {
            await adapter.push(stubEvent, { ...makeBatch([
                makeOp({ tableName: 'threads', pk: 'stale-cursor-1' }),
                makeOp({ tableName: 'threads', pk: 'stale-cursor-2' }),
            ]), historyIncarnation: await readHistoryIncarnation() });
            await adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID }, deviceId: DEVICE_A, version: 0,
            });
            const raw = getRawDb();
            raw.prepare('UPDATE change_log SET created_at = 0 WHERE workspace_id = ?').run(WORKSPACE_ID);
            raw.prepare('UPDATE device_cursors SET updated_at = 0 WHERE workspace_id = ?').run(WORKSPACE_ID);

            await adapter.gcChangeLog(stubEvent, {
                scope: { workspaceId: WORKSPACE_ID }, retentionSeconds: 3600,
            });

            const remaining = raw
                .prepare('SELECT COUNT(*) AS cnt FROM change_log WHERE workspace_id = ?')
                .get(WORKSPACE_ID) as { cnt: number };
            const cursors = raw
                .prepare('SELECT COUNT(*) AS cnt FROM device_cursors WHERE workspace_id = ?')
                .get(WORKSPACE_ID) as { cnt: number };
            expect(remaining.cnt).toBe(0);
            expect(cursors.cnt).toBe(0);
        });

        it('gcTombstones deletes old tombstones acknowledged by every device', async () => {
            // Create a delete to produce a tombstone
            const putOp = makeOp({ tableName: 'threads', pk: 't-1' });
            await adapter.push(stubEvent, { ...makeBatch([putOp]), historyIncarnation: await readHistoryIncarnation() });

            const delOp = makeOp({
                tableName: 'threads',
                pk: 't-1',
                operation: 'delete',
                stamp: { clock: 2, hlc: '2025-01-01T00:00:01.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() },
            });
            await adapter.push(stubEvent, { ...makeBatch([delOp]), historyIncarnation: await readHistoryIncarnation() });

            // Cursor is ahead and the tombstone is old, so the legacy collector
            // would have deleted it.
            await adapter.updateCursor(makeSessionEvent('user-a'), { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                deviceId: DEVICE_A,
                version: 2,
            });

            const raw = getRawDb();
            raw.prepare('UPDATE tombstones SET created_at = 0 WHERE workspace_id = ?').run(WORKSPACE_ID);

            await adapter.gcTombstones(stubEvent, {
                scope: { workspaceId: WORKSPACE_ID },
                retentionSeconds: 3600,
            });

            const remaining = raw
                .prepare('SELECT COUNT(*) as cnt FROM tombstones WHERE workspace_id = ?')
                .get(WORKSPACE_ID) as { cnt: number };

            expect(remaining.cnt).toBe(0);
        });

        it.each([0, 1, 3599, 3600.5, 31536001])(
            'rejects unsafe retention window %s before collection',
            async (retentionSeconds) => {
                await expect(adapter.gcTombstones(stubEvent, {
                    scope: { workspaceId: WORKSPACE_ID }, retentionSeconds,
                })).rejects.toMatchObject({ statusCode: 400 });
                await expect(adapter.gcChangeLog(stubEvent, {
                    scope: { workspaceId: WORKSPACE_ID }, retentionSeconds,
                })).rejects.toMatchObject({ statusCode: 400 });
            }
        );
    });

    describe('notification ownership', () => {
        // A cursor advances over other users' filtered changes. The owner's
        // delete must remain visible after that gap, including ownerless wire
        // payloads emitted by the host's delete capture.
        it.each(['sqlite', 'd1'].flatMap(runtime => ['object', 'absent'].map(payloadMode => ({ runtime, payloadMode }))))('delivers an own notification delete with $payloadMode payload to the peer after filtered changes on $runtime', async ({ runtime, payloadMode }) => {
            if (runtime === 'd1') await useD1TestDatabase();
            const alice = makeSessionEvent('user-alice');
            const bob = makeSessionEvent('user-bob');
            await adapter.push(alice, { ...makeBatch([makeOp({ tableName: 'notifications', pk: 'deleted-note' })]), historyIncarnation: await readHistoryIncarnation() });
            const peer = await adapter.pull(alice, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 0, limit: 20 });
            expect(peer.changes.map(change => change.pk)).toEqual(['deleted-note']);
            await adapter.push(bob, { ...makeBatch([makeOp({ tableName: 'notifications', pk: 'filtered-note' })]), historyIncarnation: await readHistoryIncarnation() });
            const deletion = makeOp({ tableName: 'notifications', pk: 'deleted-note', operation: 'delete',
                payload: { id: 'deleted-note', deleted: true },
                stamp: { clock: 2, hlc: '2025-01-02T00:00:00.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() } });
            if (payloadMode === 'absent') delete deletion.payload;
            const result = await adapter.push(alice, { ...makeBatch([deletion]), historyIncarnation: await readHistoryIncarnation() });
            expect(result.results[0]).toMatchObject({ success: true, applied: true, serverVersion: 3 });
            const changes = await adapter.pull(alice, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: peer.nextCursor, limit: 20 });
            expect(changes.changes).toEqual([expect.objectContaining({ tableName: 'notifications', pk: 'deleted-note', op: 'delete',
                payload: expect.objectContaining({ user_id: 'user-alice' }) })]);
            expect(changes.nextCursor).toBe(3);
            const foreign = await adapter.pull(bob, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, cursor: 2, limit: 20 });
            expect(foreign.changes).toEqual([]);
            expect(foreign.nextCursor).toBe(3);
            const replay = await adapter.push(alice, { ...makeBatch([deletion]), historyIncarnation: await readHistoryIncarnation() });
            expect(replay.results[0]).toMatchObject({ success: true, replayed: true, serverVersion: 3 });
            expect(replay.serverVersion).toBe(3);
            // A lost acknowledgement can cross an upgrade. Earlier delete
            // receipts lack the server-owned user_id; intent is still equal.
            const query = 'UPDATE change_log SET payload_json = ? WHERE op_id = ?';
            if (runtime === 'd1') await d1TestDatabase!.database.prepare(query).bind(JSON.stringify(deletion.payload) ?? null, deletion.stamp.opId).run();
            else getRawDb().prepare(query).run(JSON.stringify(deletion.payload) ?? null, deletion.stamp.opId);
            const upgradedReplay = await adapter.push(alice, { ...makeBatch([deletion]), historyIncarnation: await readHistoryIncarnation() });
            expect(upgradedReplay.results[0]).toMatchObject({ success: true, replayed: true, serverVersion: 3 });
            expect(upgradedReplay.serverVersion).toBe(3);
            const foreignReplay = await adapter.push(bob, { ...makeBatch([deletion]), historyIncarnation: await readHistoryIncarnation() });
            expect(foreignReplay.results[0]).toMatchObject({ success: false, errorCode: 'UNAUTHORIZED' });
        });
        // A denied concurrent write must neither consume a version nor leave
        // gaps between successful operations in the same atomic push.
        it('keeps D1 notification ownership atomic across concurrent first puts', async () => {
            await useD1TestDatabase();
            const database = d1TestDatabase!.database;
            const batch = database.batch.bind(database);
            let raced = false;
            database.batch = async statements => {
                if (!raced) {
                    raced = true;
                    await adapter.push(makeSessionEvent('user-alice'), { ...makeBatch([makeOp({ tableName: 'notifications', pk: 'race', payload: { id: 'race', title: 'private' } })]), historyIncarnation: await readHistoryIncarnation() });
                }
                return batch(statements);
            };
            const result = await adapter.push(makeSessionEvent('user-bob'), { ...makeBatch([
                makeOp({ tableName: 'threads', pk: 'before' }),
                makeOp({ tableName: 'notifications', pk: 'race', payload: { id: 'race', title: 'stolen' },
                    stamp: { clock: 10, hlc: '2025-01-10T00:00:00.000Z-0000', deviceId: DEVICE_B, opId: randomUUID() } }),
                makeOp({ tableName: 'threads', pk: 'after' }),
            ]), historyIncarnation: await readHistoryIncarnation() });
            expect(result.results[1]).toMatchObject({ success: false, errorCode: 'UNAUTHORIZED' });
            expect(result.results[1]).not.toHaveProperty('winner');
            expect(result.results[1]).not.toHaveProperty('payload');
            expect(result.serverVersion).toBe(3);
            expect((await database.prepare('SELECT server_version FROM change_log ORDER BY server_version').all()).results)
                .toEqual([{ server_version: 1 }, { server_version: 2 }, { server_version: 3 }]);
            const deleted = await adapter.push(makeSessionEvent('user-bob'), { ...makeBatch([
                makeOp({ tableName: 'threads', pk: 'after', operation: 'delete',
                    stamp: { clock: 2, hlc: '2025-01-02T00:00:00.000Z-0000', deviceId: DEVICE_B, opId: randomUUID() } }),
            ]), historyIncarnation: await readHistoryIncarnation() });
            expect(deleted.serverVersion).toBe(4);
            expect((await database.prepare('SELECT server_version FROM tombstones WHERE pk = ?').bind('after').all()).results)
                .toEqual([{ server_version: 4 }]);
            const alice = await adapter.snapshot(makeSessionEvent('user-alice'), { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, tables: ['notifications'], pageSize: 10 });
            expect(alice.items).toEqual([expect.objectContaining({ payload: expect.objectContaining({ title: 'private' }) })]);
        });

        // Eviction after the header read must be reported as expiry, never an
        // empty final page that a consumer could accept as a complete snapshot.
        it.each(['snapshot', 'backupSnapshot'] as const)('rejects %s evicted during a D1 page read', async method => {
            await useD1TestDatabase();
            const actor = makeSessionEvent('user-alice');
            const request = { scope: { workspaceId: WORKSPACE_ID }, tables: ['notifications'], pageSize: 1 };
            await adapter.push(actor, { ...makeBatch(['a', 'b'].map(pk => makeOp({ tableName: 'notifications', pk }))), historyIncarnation: await readHistoryIncarnation() });
            const first = await adapter[method](actor, { ...request, historyIncarnation: await readHistoryIncarnation() });
            expect(first.nextPageToken).toBeTruthy();
            const database = d1TestDatabase!.database;
            await database.prepare('UPDATE sync_snapshots SET created_at = 0 WHERE id = ?').bind(first.snapshotId).run();
            const prepare = database.prepare.bind(database);
            let raced = false;
            database.prepare = sql => {
                const statement = prepare(sql);
                if (sql.includes('FROM sync_snapshot_items')) {
                    const bind = statement.bind.bind(statement);
                    statement.bind = (...args) => {
                        const bound = bind(...args);
                        const all = bound.all.bind(bound);
                        bound.all = async <T>() => {
                            if (!raced) {
                                raced = true;
                                for (let i = 0; i < 4; i++) await adapter[method](actor, { ...request, historyIncarnation: await readHistoryIncarnation() });
                            }
                            return all<T>();
                        };
                        return bound;
                    };
                }
                return statement;
            };
            await expect(adapter[method](actor, { historyIncarnation: await readHistoryIncarnation(), ...request, pageToken: first.nextPageToken! }))
                .rejects.toMatchObject({ statusCode: 410 });
            expect(raced).toBe(true);
        });

        // Failure inventory: high-clock puts steal rows, low-clock puts leak
        // winners, and a stolen snapshot token reads another user's frozen rows.
        it.each(['sqlite', 'd1'] as const)('rejects foreign notification puts without leaking winners on %s', async runtime => {
            if (runtime === 'd1') await useD1TestDatabase();
            const alice = makeSessionEvent('user-alice');
            const bob = makeSessionEvent('user-bob');
            await adapter.push(alice, { ...makeBatch([makeOp({ tableName: 'notifications', pk: 'owned',
                payload: { id: 'owned', title: 'private' },
                stamp: { clock: 5, hlc: '2025-01-05T00:00:00.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() } })]), historyIncarnation: await readHistoryIncarnation() });
            for (const clock of [1, 10]) {
                const result = await adapter.push(bob, { ...makeBatch([makeOp({ tableName: 'notifications', pk: 'owned',
                    payload: { id: 'owned', title: 'stolen' },
                    stamp: { clock, hlc: '2025-01-10T00:00:00.000Z-0000', deviceId: DEVICE_B, opId: randomUUID() } })]), historyIncarnation: await readHistoryIncarnation() });
                expect(result.results[0]).toMatchObject({ success: false, errorCode: 'UNAUTHORIZED' });
                expect(result.results[0]).not.toHaveProperty('winner');
                expect(result.results[0]).not.toHaveProperty('payload');
                expect(result.serverVersion).toBe(1);
            }
            const page = await adapter.snapshot(alice, { historyIncarnation: await readHistoryIncarnation(), scope: { workspaceId: WORKSPACE_ID }, tables: ['notifications'], pageSize: 10 });
            expect(page.items).toEqual([expect.objectContaining({ payload: expect.objectContaining({ title: 'private', user_id: 'user-alice' }) })]);
            const ownUpdate = await adapter.push(alice, { ...makeBatch([makeOp({ tableName: 'notifications', pk: 'owned',
                payload: { id: 'owned', title: 'updated' },
                stamp: { clock: 20, hlc: '2025-01-20T00:00:00.000Z-0000', deviceId: DEVICE_A, opId: randomUUID() } })]), historyIncarnation: await readHistoryIncarnation() });
            expect(ownUpdate.results[0]).toMatchObject({ success: true, applied: true });
        });

        it.each(['sqlite', 'd1'] as const)('binds sync and backup continuation to the capturing user on %s', async runtime => {
            if (runtime === 'd1') await useD1TestDatabase();
            const alice = makeSessionEvent('user-alice');
            const bob = makeSessionEvent('user-bob');
            await adapter.push(alice, { ...makeBatch(['a', 'b'].map(pk => makeOp({ tableName: 'notifications', pk, payload: { id: pk, title: 'private' } }))), historyIncarnation: await readHistoryIncarnation() });
            for (const method of ['snapshot', 'backupSnapshot'] as const) {
                const request = { scope: { workspaceId: WORKSPACE_ID }, tables: ['notifications'], pageSize: 1 };
                const first = await adapter[method](alice, { ...request, historyIncarnation: await readHistoryIncarnation() });
                expect(first.nextPageToken).toBeTruthy();
                await expect(adapter[method](bob, { historyIncarnation: await readHistoryIncarnation(), ...request, pageToken: first.nextPageToken! })).rejects.toMatchObject({ statusCode: 403 });
                const next = await adapter[method](alice, { historyIncarnation: await readHistoryIncarnation(), ...request, pageToken: first.nextPageToken! });
                expect(next.items).toEqual([expect.objectContaining({ pk: 'b' })]);
            }
        });

        // Repeated first pages must have bounded retained copies, independent
        // users must still bootstrap, and expiry must remove copied rows too.
        it.each(['sqlite', 'd1'] as const)('bounds retained copies per user and prunes expired copies on %s', async runtime => {
            if (runtime === 'd1') await useD1TestDatabase();
            const alice = makeSessionEvent('user-alice');
            const bob = makeSessionEvent('user-bob');
            await adapter.push(alice, { ...makeBatch(['a', 'b'].map(pk => makeOp({ tableName: 'notifications', pk }))), historyIncarnation: await readHistoryIncarnation() });
            const request = { scope: { workspaceId: WORKSPACE_ID }, tables: ['notifications'], pageSize: 1 };
            const first = await adapter.snapshot(alice, { ...request, historyIncarnation: await readHistoryIncarnation() });
            const bobFirst = await adapter.snapshot(bob, { ...request, historyIncarnation: await readHistoryIncarnation() });
            let last = first;
            for (let i = 0; i < 7; i++) last = await adapter[i % 2 ? 'backupSnapshot' : 'snapshot'](alice, { ...request, historyIncarnation: await readHistoryIncarnation() });
            const sql = 'SELECT count(*) AS count FROM sync_snapshots';
            const count = runtime === 'd1'
                ? (await d1TestDatabase!.database.prepare(sql).all<{ count: number }>()).results![0]!.count
                : (getRawDb().prepare(sql).get() as { count: number }).count;
            expect(count).toBeLessThanOrEqual(5);
            await expect(adapter.snapshot(alice, { historyIncarnation: await readHistoryIncarnation(), ...request, pageToken: first.nextPageToken! })).rejects.toMatchObject({ statusCode: 410 });
            expect(last.nextPageToken).toBeTruthy();
            expect((await adapter.snapshot(alice, { historyIncarnation: await readHistoryIncarnation(), ...request, pageToken: last.nextPageToken! })).items).toHaveLength(1);
            const retainedBob = runtime === 'd1'
                ? (await d1TestDatabase!.database.prepare('SELECT id FROM sync_snapshots WHERE id = ?').bind(bobFirst.snapshotId).all()).results
                : getRawDb().prepare('SELECT id FROM sync_snapshots WHERE id = ?').all(bobFirst.snapshotId);
            expect(retainedBob).toHaveLength(1);
            if (runtime === 'd1') await d1TestDatabase!.database.prepare('UPDATE sync_snapshots SET expires_at = 0').run();
            else getRawDb().prepare('UPDATE sync_snapshots SET expires_at = 0').run();
            const { pruneExpiredSyncSnapshots } = await import('#sqlite-runtime/server/sync/sqlite-sync-gateway-adapter');
            await pruneExpiredSyncSnapshots();
            for (const table of ['sync_snapshots', 'sync_snapshot_items']) {
                const query = `SELECT count(*) AS count FROM ${table}`;
                const remaining = runtime === 'd1'
                    ? (await d1TestDatabase!.database.prepare(query).all<{ count: number }>()).results![0]!.count
                    : (getRawDb().prepare(query).get() as { count: number }).count;
                expect(remaining).toBe(0);
            }
        });

        it('binds user_id, rejects spoofed owners, and scopes pull/snapshot', async () => {
            const alice = makeSessionEvent('user-alice');
            const bob = makeSessionEvent('user-bob');
            const aliceNote = makeOp({
                tableName: 'notifications',
                pk: 'note-alice',
                payload: { id: 'note-alice', title: 'alice note' },
            });
            const bobNote = makeOp({
                tableName: 'notifications',
                pk: 'note-bob',
                payload: { id: 'note-bob', title: 'bob note' },
            });
            const spoofed = makeOp({
                tableName: 'notifications',
                pk: 'note-spoof',
                payload: { id: 'note-spoof', title: 'spoof', user_id: 'user-bob' },
            });

            const alicePush = await adapter.push(alice, { ...makeBatch([aliceNote]), historyIncarnation: await readHistoryIncarnation() });
            const bobPush = await adapter.push(bob, { ...makeBatch([bobNote]), historyIncarnation: await readHistoryIncarnation() });
            const spoofPush = await adapter.push(alice, { ...makeBatch([spoofed]), historyIncarnation: await readHistoryIncarnation() });
            const anonymous = await adapter.push(stubEvent, { ...makeBatch([
                makeOp({
                    tableName: 'notifications',
                    pk: 'note-anon',
                    payload: { id: 'note-anon', title: 'anon' },
                }),
            ]), historyIncarnation: await readHistoryIncarnation() });

            expect(alicePush.results[0]?.success).toBe(true);
            expect(bobPush.results[0]?.success).toBe(true);
            expect(spoofPush.results[0]).toMatchObject({
                success: false,
                errorCode: 'UNAUTHORIZED',
            });
            expect(anonymous.results[0]).toMatchObject({
                success: false,
                errorCode: 'UNAUTHORIZED',
            });

            const alicePull = await adapter.pull(alice, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 0,
                limit: 50,
            });
            const bobPull = await adapter.pull(bob, { historyIncarnation: await readHistoryIncarnation(),
                scope: { workspaceId: WORKSPACE_ID },
                cursor: 0,
                limit: 50,
            });
            expect(alicePull.changes.filter((c) => c.tableName === 'notifications').map((c) => c.pk))
                .toEqual(['note-alice']);
            expect(bobPull.changes.filter((c) => c.tableName === 'notifications').map((c) => c.pk))
                .toEqual(['note-bob']);
            expect(alicePull.oldestRetainedVersion).toBe(1);
            expect(alicePull.requiresSnapshot).toBe(false);

            const collectSnapshot = async (event: H3Event) => {
                const items: SnapshotItem[] = [];
                let pageToken: string | undefined;
                do {
                    const page: SnapshotResponse = await adapter.snapshot(event, { historyIncarnation: await readHistoryIncarnation(),
                        scope: { workspaceId: WORKSPACE_ID },
                        pageSize: 20,
                        pageToken,
                    });
                    items.push(...page.items);
                    pageToken = page.nextPageToken ?? undefined;
                } while (pageToken);
                return items.filter((item) => item.tableName === 'notifications');
            };
            expect((await collectSnapshot(alice)).map((item) => item.pk)).toEqual(['note-alice']);
            expect((await collectSnapshot(bob)).map((item) => item.pk)).toEqual(['note-bob']);
            expect(await collectSnapshot(stubEvent)).toEqual([]);
        });

        it('rejects deleting another user notification without allocating a version', async () => {
            const alice = makeSessionEvent('user-alice');
            const bob = makeSessionEvent('user-bob');
            await adapter.push(alice, { ...makeBatch([
                makeOp({
                    tableName: 'notifications',
                    pk: 'note-owned',
                    payload: { id: 'note-owned', title: 'mine' },
                }),
            ]), historyIncarnation: await readHistoryIncarnation() });
            const before = getRawDb()
                .prepare('SELECT value FROM server_version_counter WHERE workspace_id = ?')
                .get(WORKSPACE_ID) as { value: number };

            const result = await adapter.push(bob, { ...makeBatch([
                makeOp({
                    tableName: 'notifications',
                    pk: 'note-owned',
                    operation: 'delete',
                }),
            ]), historyIncarnation: await readHistoryIncarnation() });
            expect(result.results[0]).toMatchObject({
                success: false,
                errorCode: 'UNAUTHORIZED',
            });
            const after = getRawDb()
                .prepare('SELECT value FROM server_version_counter WHERE workspace_id = ?')
                .get(WORKSPACE_ID) as { value: number };
            expect(after.value).toBe(before.value);
        });
    });

    describe('idempotency fingerprint and LWW', () => {
        it('rejects reuse of a processed op_id with a different fingerprint', async () => {
            const opId = randomUUID();
            const original = makeOp({
                tableName: 'threads',
                pk: 't-fp',
                payload: { id: 't-fp', title: 'original' },
                stamp: {
                    clock: 1,
                    hlc: '2025-01-01T00:00:00.000Z-0000',
                    deviceId: DEVICE_A,
                    opId,
                },
            });
            await adapter.push(stubEvent, { ...makeBatch([original]), historyIncarnation: await readHistoryIncarnation() });
            const reused = makeOp({
                tableName: 'threads',
                pk: 't-fp-other',
                payload: { id: 't-fp-other', title: 'different' },
                stamp: {
                    clock: 9,
                    hlc: '2025-01-01T00:00:09.000Z-0000',
                    deviceId: DEVICE_B,
                    opId,
                },
            });
            const result = await adapter.push(stubEvent, { ...makeBatch([reused]), historyIncarnation: await readHistoryIncarnation() });
            expect(result.results[0]).toMatchObject({
                success: false,
                errorCode: 'CONFLICT',
            });
            expect(result.serverVersion).toBe(1);
        });

        it('returns applied false and the winning payload for an LWW loser', async () => {
            const winnerOpId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
            const loserOpId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
            const winner = makeOp({
                tableName: 'threads',
                pk: 't-lww',
                payload: { id: 't-lww', title: 'winner' },
                stamp: {
                    clock: 4,
                    hlc: '2025-01-01T00:00:04.000Z-0000',
                    deviceId: DEVICE_A,
                    opId: winnerOpId,
                },
            });
            await adapter.push(stubEvent, { ...makeBatch([winner]), historyIncarnation: await readHistoryIncarnation() });
            const loser = makeOp({
                tableName: 'threads',
                pk: 't-lww',
                payload: { id: 't-lww', title: 'loser' },
                stamp: {
                    clock: 4,
                    hlc: '2025-01-01T00:00:04.000Z-0000',
                    deviceId: DEVICE_B,
                    opId: loserOpId,
                },
            });
            const result = await adapter.push(stubEvent, { ...makeBatch([loser]), historyIncarnation: await readHistoryIncarnation() });
            expect(result.results[0]).toMatchObject({
                success: true,
                applied: false,
                payload: { id: 't-lww', title: 'winner' },
            });
            const row = getRawDb()
                .prepare('SELECT data_json, op_id FROM s_threads WHERE id = ?')
                .get('t-lww') as { data_json: string; op_id: string };
            expect(JSON.parse(row.data_json).title).toBe('winner');
            expect(row.op_id).toBe(winnerOpId);
        });

        it('rejects a stale put against an orphan tombstone', async () => {
            await adapter.push(stubEvent, { ...makeBatch([
                makeOp({ tableName: 'threads', pk: 't-orphan' }),
            ]), historyIncarnation: await readHistoryIncarnation() });
            await adapter.push(stubEvent, { ...makeBatch([
                makeOp({
                    tableName: 'threads',
                    pk: 't-orphan',
                    operation: 'delete',
                    stamp: {
                        clock: 5,
                        hlc: '2025-01-01T00:00:05.000Z-0000',
                        deviceId: DEVICE_A,
                        opId: randomUUID(),
                    },
                }),
            ]), historyIncarnation: await readHistoryIncarnation() });
            getRawDb().prepare('DELETE FROM s_threads WHERE id = ?').run('t-orphan');
            const stale = makeOp({
                tableName: 'threads',
                pk: 't-orphan',
                payload: { id: 't-orphan', title: 'resurrect' },
                stamp: {
                    clock: 1,
                    hlc: '2025-01-01T00:00:01.000Z-0000',
                    deviceId: DEVICE_B,
                    opId: randomUUID(),
                },
            });
            const result = await adapter.push(stubEvent, { ...makeBatch([stale]), historyIncarnation: await readHistoryIncarnation() });
            expect(result.results[0]).toMatchObject({
                success: true,
                applied: false,
            });
            const row = getRawDb()
                .prepare('SELECT id FROM s_threads WHERE id = ?')
                .get('t-orphan');
            expect(row).toBeUndefined();
        });
    });
});
