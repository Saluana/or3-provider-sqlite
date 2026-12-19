/** Startup wiring must make account storage usable without enabling transfer. */
import { createApp, eventHandler, toPlainHandler } from 'h3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqliteAuthWorkspaceStore } from '../server/auth/sqlite-auth-workspace-store';
import type { RateLimitProvider } from '~~/server/utils/rate-limit/types';
import type * as ChatRuntime from '../../shims/or3-chat-test-runtime';
import * as snapshots from '../server/sync/sqlite-sync-gateway-adapter';
import register from '../server/plugins/register';
import * as sqliteDb from '../server/db/kysely';
import { createD1TestDatabase } from '../../../test/support/d1-test-database';

const registrations = vi.hoisted(() => ({
    workspaces: new Map<string, { create: () => SqliteAuthWorkspaceStore }>(),
    sync: new Set<string>(),
    connect: new Set<string>(),
    jobs: new Set<string>(),
    limits: new Map<string, RateLimitProvider>(),
}));
const registrationOverrides = vi.hoisted(() => ({
    registerAuthWorkspaceStore: (entry: { id: string; create: () => SqliteAuthWorkspaceStore }) => registrations.workspaces.set(entry.id, entry),
    registerSyncGatewayAdapter: (entry: { id: string }) => registrations.sync.add(entry.id),
    registerConnectStore: (entry: { id: string }) => registrations.connect.add(entry.id),
    registerBackgroundJobProvider: (id: string) => registrations.jobs.add(id),
    registerRateLimitProvider: (id: string, provider: RateLimitProvider) => registrations.limits.set(id, provider),
    registerProviderAdminAdapter: () => {},
    registerAdminStoreProvider: () => {},
    registerWebhookStore: () => {},
    registerPluginConnectionStore: () => {},
}));

// Canonical-history tests use the actual pinned registry through this exact
// alias. Startup wiring still records the factory without replacing any store.
vi.mock('~~/server/sync/gateway/registry', () => ({
    registerSyncGatewayAdapter: (entry: { id: string }) => registrations.sync.add(entry.id),
}));

// A real host root resolves this registry separately from the standalone shim.
// Capture the registered factory in either configuration.
vi.mock('~~/server/auth/store/registry', async (importOriginal) => ({
    ...await importOriginal<object>(),
    ...registrationOverrides,
}));

// The standalone suite supplies Chat registries through one existing shim.
// Capture the actual factories registered by the plugin, not substitute stores.
vi.mock('../../shims/or3-chat-test-runtime', async (importOriginal) => ({
    ...await importOriginal<typeof ChatRuntime>(),
    ...registrationOverrides,
}));

function config() {
    return {
        auth: { enabled: true, provider: 'basic-auth' },
        sync: { enabled: false, provider: 'sqlite' },
        connect: { enabled: false, provider: 'sqlite' },
        backgroundJobs: { enabled: false, storageProvider: 'sqlite' },
        limits: { enabled: false, storageProvider: 'sqlite' },
        public: { sync: { provider: 'sqlite' }, storage: { provider: 'fs' } },
    };
}

async function start() {
    const requests: Array<() => Promise<void>> = [];
    await register({
        hooks: {
            hook: (name: string, handler: () => Promise<void>) => {
                if (name === 'request') requests.push(handler);
            },
        },
    } as unknown as Parameters<typeof register>[0]);
    return requests;
}

async function provision(provider: string) {
    const entry = registrations.workspaces.get('sqlite');
    expect(entry, 'startup must register SQLite account workspace storage').toBeDefined();
    const store = entry!.create();
    const identity = { provider, providerUserId: `${provider}-startup-user` };
    const { userId } = await store.getOrCreateUser(identity);
    const { workspaceId } = await store.getOrCreateDefaultWorkspace(userId);
    expect(await store.getUser(identity)).toMatchObject({ userId });
    expect(await store.listUserWorkspaces(userId)).toEqual([
        expect.objectContaining({ id: workspaceId, isActive: true }),
    ]);
}

describe('SQLite Nitro startup registration', () => {
    let runtime: ReturnType<typeof config>;

    beforeEach(() => {
        sqliteDb._resetForTest();
        for (const registry of Object.values(registrations)) registry.clear();
        runtime = config();
        vi.stubGlobal('useRuntimeConfig', () => runtime);
        vi.stubEnv('OR3_SQLITE_DRIVER', 'better-sqlite3');
        vi.stubEnv('OR3_SQLITE_DB_PATH', ':memory:');
        vi.stubEnv('OR3_SQLITE_STRICT', 'false');
    });

    afterEach(async () => {
        await sqliteDb.destroySqliteDb();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
    });

    it.each(['true', 'false'])('guards startup cleanup when validation mode is %s', async mode => {
        vi.stubEnv('OR3_CLOUD_UPDATE_VALIDATION', mode);
        const prune = vi.spyOn(snapshots, 'pruneExpiredSyncSnapshots');
        const timers = vi.spyOn(globalThis, 'setInterval');
        await start();
        expect(sqliteDb.getSqliteDb()).toBeDefined();
        const expected = mode === 'true' ? 0 : 1;
        expect(prune).toHaveBeenCalledTimes(expected);
        expect(timers.mock.calls.filter(([, delay]) => delay === 60_000)).toHaveLength(expected);
    });

    it.each(['basic-auth', 'clerk'])(
        'provisions %s accounts with conversation transfer disabled',
        async (provider) => {
            runtime.auth.provider = provider;
            await start();
            await provision(provider);
            expect(registrations.sync.size).toBe(0);
            expect(registrations.connect.size).toBe(0);
            expect(runtime.sync.enabled).toBe(false);
        }
    );

    it('retains the SQLite sync gateway when transfer is enabled', async () => {
        runtime.sync.enabled = true;
        await start();
        expect(registrations.sync.has('sqlite')).toBe(true);
        expect(registrations.workspaces.has('sqlite')).toBe(true);
        expect(() => sqliteDb.getSqliteDb()).not.toThrow();
    });

    it.each(['connect', 'backgroundJobs'] as const)(
        'retains SQLite %s activation with another workspace provider',
        async (role) => {
            runtime.sync.provider = 'convex';
            runtime[role].enabled = true;
            await start();
            expect(registrations.workspaces.has('sqlite')).toBe(true);
            expect(role === 'connect'
                ? registrations.connect.has('sqlite')
                : registrations.jobs.has('sqlite')).toBe(true);
            expect(registrations.sync.size).toBe(0);
            expect(() => sqliteDb.getSqliteDb()).not.toThrow();
        }
    );

    // Limits are selected independently from sync and jobs. Startup must both
    // register and migrate their durable store; otherwise strict startup fails
    // or enforcement silently uses another provider.
    it('enforces durable limits when SQLite is selected only for limits', async () => {
        runtime.sync.provider = 'convex';
        runtime.limits.enabled = true;
        await start();
        const provider = registrations.limits.get('sqlite');
        expect(provider, 'startup must register the selected limits provider').toBeDefined();
        const config = { maxRequests: 1, windowMs: 60_000 };
        await expect(provider!.checkAndRecord('limits-only', config)).resolves.toMatchObject({
            allowed: true, remaining: 0,
        });
        await expect(provider!.checkAndRecord('limits-only', config)).resolves.toMatchObject({
            allowed: false, remaining: 0,
        });
        expect(registrations.sync.size).toBe(0);
    });

    it('leaves all SQLite roles inactive when accounts are disabled', async () => {
        runtime.auth.enabled = false;
        runtime.sync.enabled = true;
        runtime.connect.enabled = true;
        runtime.backgroundJobs.enabled = true;
        runtime.limits.enabled = true;
        await start();
        for (const registry of Object.values(registrations)) expect(registry.size).toBe(0);
        expect(() => sqliteDb.getSqliteDb()).toThrow('SQLite DB not initialized');
    });

    it('does not initialize an entirely unselected SQLite provider', async () => {
        runtime.sync.provider = 'convex';
        await start();
        for (const registry of Object.values(registrations)) expect(registry.size).toBe(0);
        expect(() => sqliteDb.getSqliteDb()).toThrow('SQLite DB not initialized');
    });

    it.each(['true', 'false'])('initializes D1 on request and guards cleanup when validation mode is %s', async mode => {
        vi.stubEnv('OR3_CLOUD_UPDATE_VALIDATION', mode);
        const prune = vi.spyOn(snapshots, 'pruneExpiredSyncSnapshots');
        vi.stubEnv('OR3_SQLITE_DRIVER', 'd1');
        const d1 = createD1TestDatabase();
        const initialize = sqliteDb.initializeSqliteDb;
        const initialization = vi.spyOn(sqliteDb, 'initializeSqliteDb')
            .mockImplementation(() => initialize({ driver: 'd1', d1Database: d1.database }));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const requests = await start();
            expect(registrations.workspaces.has('sqlite')).toBe(true);
            expect(registrations.sync.size).toBe(0);
            expect(initialization).not.toHaveBeenCalled();
            expect(() => sqliteDb.getSqliteDb()).toThrow('SQLite DB not initialized');
            expect(requests).toHaveLength(1);
            await requests[0]!();
            await provision('clerk');
            await requests[0]!();
            expect(prune).toHaveBeenCalledTimes(mode === 'true' ? 0 : 1);
            expect(initialization).toHaveBeenCalledTimes(1);
        } finally {
            await sqliteDb.destroySqliteDb();
            d1.close();
        }
    });

    it('keeps HTTP handlers behind initialization even when Nitro does not await the plugin', async () => {
        let resume!: () => void;
        const wait = new Promise<void>(resolve => { resume = resolve; });
        const initialize = sqliteDb.initializeSqliteDb;
        vi.spyOn(sqliteDb, 'initializeSqliteDb').mockImplementation(async () => {
            await wait;
            return initialize();
        });
        const app = createApp();
        const handler = vi.fn(async () => { await provision('clerk'); return 'ok'; });
        app.use(eventHandler(handler));
        const registering = register({ h3App: app, hooks: { hook: vi.fn() } } as never);
        expect(registrations.workspaces.has('sqlite')).toBe(true);
        const response = toPlainHandler(app)({ path: '/api/sync/pull', method: 'GET', headers: {} });
        await Promise.resolve();
        expect(handler).not.toHaveBeenCalled();
        await expect(provision('clerk')).rejects.toMatchObject({ statusCode: 503 });
        resume();
        await registering;
        expect((await response).status).toBe(200);
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('keeps the native handler closed after failed initialization without exposing errors', async () => {
        const failure = new Error('internal database path');
        vi.spyOn(sqliteDb, 'initializeSqliteDb').mockRejectedValue(failure);
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        const app = createApp();
        const handler = vi.fn(() => 'unexpected');
        app.use(eventHandler(handler));
        await register({ h3App: app, hooks: { hook: vi.fn() } } as never);
        for (let i = 0; i < 2; i++) {
            const result = await toPlainHandler(app)({ path: '/api/sync/push', method: 'POST', headers: {} });
            expect(result.status).toBe(503);
            expect(JSON.stringify(result.body)).not.toContain(failure.message);
        }
        for (const path of ['/api/ready', '/api/health/extra', '/api/healthz/other']) {
            expect((await toPlainHandler(app)({ path, method: 'GET', headers: {} })).status).toBe(503);
        }
        expect(handler).not.toHaveBeenCalled();
        expect(logged).toHaveBeenCalledTimes(1);
        for (const path of ['/api/health', '/api/health?deep=true', '/api/healthz']) {
            expect((await toPlainHandler(app)({ path, method: 'GET', headers: {} })).status).toBe(200);
        }
        expect(handler).toHaveBeenCalledTimes(3);
    });

    it('serializes D1 startup retries after a transient failure', async () => {
        vi.stubEnv('OR3_SQLITE_DRIVER', 'd1');
        const d1 = createD1TestDatabase();
        const initialize = sqliteDb.initializeSqliteDb;
        const init = vi.spyOn(sqliteDb, 'initializeSqliteDb')
            .mockRejectedValueOnce(new Error('temporary outage'))
            .mockImplementation(() => initialize({ driver: 'd1', d1Database: d1.database }));
        try {
            const [request] = await start();
            const first = await Promise.allSettled([request!(), request!()]);
            expect(first.every(result => result.status === 'rejected' && result.reason.statusCode === 503)).toBe(true);
            expect(init).toHaveBeenCalledTimes(1);
            await Promise.all([request!(), request!(), request!()]);
            await provision('clerk');
            expect(init).toHaveBeenCalledTimes(2);
        } finally {
            await sqliteDb.destroySqliteDb();
            d1.close();
        }
    });

    it('does not retry a failed integrity check on every D1 request', async () => {
        vi.stubEnv('OR3_SQLITE_DRIVER', 'd1');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const init = vi.spyOn(sqliteDb, 'initializeSqliteDb')
            .mockRejectedValue(new sqliteDb.SqliteIntegrityError('invalid schema'));
        const [request] = await start();
        await expect(request!()).rejects.toMatchObject({ statusCode: 503 });
        await expect(request!()).rejects.toMatchObject({ statusCode: 503 });
        expect(init).toHaveBeenCalledTimes(1);
    });

    it('continues to reject synchronous Connect persistence with D1', async () => {
        vi.stubEnv('OR3_SQLITE_DRIVER', 'd1');
        runtime.connect.enabled = true;
        await expect(start()).rejects.toThrow('still requires a synchronous SQLite runtime');
        expect(registrations.workspaces.size).toBe(0);
        expect(() => sqliteDb.getSqliteDb()).toThrow('SQLite DB not initialized');
    });
});
