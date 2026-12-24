/**
 * Nitro plugin: registers SQLite AuthWorkspaceStore + SyncGatewayAdapter.
 *
 * Registers adapters synchronously. Requests wait for local startup or for
 * the shared first-request D1 migration attempt.
 * Activates for SQLite account workspaces, sync, Connect, background jobs or limits.
 */
import { createError, sendError } from 'h3';
import type { NitroApp } from 'nitropack';
import { defineNitroPlugin } from 'nitropack/runtime/plugin';
import { registerAuthWorkspaceStore } from '~~/server/auth/store/registry';
import { registerProviderAdminAdapter } from '~~/server/admin/providers/registry';
import { createWorkspaceTemplateStore } from '../admin/stores/workspace-templates';
import { registerAdminStoreProvider } from '~~/server/admin/stores/registry';
import { registerSyncGatewayAdapter } from '~~/server/sync/gateway/registry';
import { registerInboxStore } from '~~/server/mcp/store';
import { createInboxStore } from '../mcp/store';
import { registerWebhookStore } from '~~/server/utils/webhooks/store/registry';
import { registerConnectStore } from '~~/server/connect/store/registry';
import { registerPluginConnectionStore } from '~~/server/utils/plugins/connections/store/registry';
import { registerRateLimitProvider } from '~~/server/utils/rate-limit/registry';
import { registerBackgroundJobProvider } from '~~/server/utils/background-jobs/registry';
import { createSqliteAuthWorkspaceStore } from '../auth/sqlite-auth-workspace-store';
import { createSqliteSyncGatewayAdapter, pruneExpiredSyncSnapshots } from '../sync/sqlite-sync-gateway-adapter';
import { createSqliteWebhookStore } from '../webhooks/sqlite-webhook-store';
import {
    createSqliteAdminUserStore,
    createSqliteWorkspaceAccessStore,
    createSqliteWorkspaceSettingsStore,
} from '../admin/stores/sqlite-store';
import { sqliteSyncAdminAdapter } from '../admin/adapters/sync-sqlite';
import { createSqliteConnectStore } from '../connect/sqlite-connect-store';
import { createSqlitePluginConnectionStore } from '../plugin-connections/sqlite-connection-store';
import { getSqliteDriver, initializeSqliteDb, SqliteIntegrityError } from '../db/kysely';
import { runMigrations } from '../db/migrate';
import { sqliteRateLimitProvider } from '../rate-limit/sqlite-provider';
import { sqliteBackgroundJobProvider } from '../background-jobs/sqlite-provider';
import { useRuntimeConfig } from '#imports';

const SQLITE_PROVIDER_ID = 'sqlite';

function unavailable() {
    return createError({ statusCode: 503, statusMessage: 'SQLite storage is not ready' });
}

async function admitRequest(ready: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            ready,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(unavailable()), 2000);
            }),
        ]);
    } catch {
        // Preserve the actual cause in startup diagnostics only.
        throw unavailable();
    } finally {
        clearTimeout(timer);
    }
}

function installGate(app: NitroApp, ready: () => Promise<void>): void {
    // Nitro 2 catches request hook errors and then routes the request. Guard
    // the actual handler so a failed migration cannot fall through to stores.
    if (!app.h3App) {
        app.hooks.hook('request', ready);
        return;
    }
    const handle = app.h3App.handler;
    app.h3App.handler = async event => {
        const path = event.path.split('?')[0];
        const health = (event.method === 'GET' || event.method === 'HEAD')
            && (path === '/api/health' || path === '/api/healthz');
        // Preserve liveness even during initialization. Deep health uses the
        // admin status probe, which independently verifies completed migrations.
        if (health && !event.path.includes('?')) return handle(event);
        try {
            await ready();
        } catch {
            if (health) return handle(event);
            event.node.res.setHeader('Cache-Control', 'no-store');
            event.node.res.setHeader('Retry-After', '2');
            sendError(event, unavailable());
            return;
        }
        return handle(event);
    };
}

function d1Readiness(): () => Promise<void> {
    let current: Promise<void> | undefined;
    let retryAt = 0;
    let backoff = 100;
    return () => {
        if (current) return current;
        const delay = Math.max(0, retryAt - Date.now());
        if (delay > 1000) throw unavailable();
        const attempt = (async () => {
            if (delay) await new Promise(resolve => setTimeout(resolve, delay));
            await runMigrations(await initializeSqliteDb());
        })();
        current = attempt;
        void attempt.catch(error => {
            if (current !== attempt) return;
            if (error instanceof SqliteIntegrityError) {
                console.error('[or3-sqlite] D1 schema requires offline recovery', error);
                return;
            }
            current = undefined;
            retryAt = Date.now() + backoff;
            backoff = Math.min(30_000, backoff * 2);
        });
        return attempt;
    };
}

type RuntimeConfigWithSync = {
    auth?: { enabled?: boolean };
    sync?: { enabled?: boolean; provider?: string };
    connect?: { enabled?: boolean; provider?: string };
    backgroundJobs?: { enabled?: boolean; storageProvider?: string };
    limits?: { enabled?: boolean; storageProvider?: string };
};

export default defineNitroPlugin(async (nitroApp) => {
    const config = useRuntimeConfig() as RuntimeConfigWithSync;
    if (!config.auth?.enabled) return;
    const workspaceSelected = config.sync?.provider === SQLITE_PROVIDER_ID;
    const syncSelected =
        config.sync?.enabled === true &&
        config.sync?.provider === SQLITE_PROVIDER_ID;
    const connectSelected =
        config.connect?.enabled === true &&
        config.connect?.provider === SQLITE_PROVIDER_ID;
    const backgroundJobsSelected =
        config.backgroundJobs?.enabled === true &&
        config.backgroundJobs?.storageProvider === SQLITE_PROVIDER_ID;
    const limitsSelected =
        config.limits?.enabled === true &&
        config.limits?.storageProvider === SQLITE_PROVIDER_ID;
    if (!workspaceSelected && !connectSelected && !backgroundJobsSelected && !limitsSelected)
        return;

    // Match Chat's validation-only startup without requiring a newer host API.
    const validationOnly = process.env.OR3_CLOUD_UPDATE_VALIDATION === 'true';
    const driver = getSqliteDriver();
    if (driver === 'd1' && connectSelected) {
        throw new Error(
            '[or3-sqlite] Cloudflare D1 supports Auth and Sync, but OR3 Connect ' +
                'still requires a synchronous SQLite runtime. Set OR3_CONNECT_ENABLED=false ' +
                'or choose better-sqlite3, Bun, or Turso.'
        );
    }

    registerAuthWorkspaceStore({
        id: SQLITE_PROVIDER_ID,
        order: 100,
        create: createSqliteAuthWorkspaceStore,
    });
    registerRateLimitProvider(SQLITE_PROVIDER_ID, sqliteRateLimitProvider);
    registerBackgroundJobProvider(
        SQLITE_PROVIDER_ID,
        sqliteBackgroundJobProvider
    );

    if (syncSelected && driver === 'better-sqlite3') {
        registerInboxStore({ id: SQLITE_PROVIDER_ID, create: () => createInboxStore() });
    }

    if (syncSelected) {
        registerSyncGatewayAdapter({
            id: SQLITE_PROVIDER_ID,
            order: 100,
            create: createSqliteSyncGatewayAdapter,
        });
    }

    if (connectSelected) {
        registerConnectStore({
            id: SQLITE_PROVIDER_ID,
            order: 100,
            create: createSqliteConnectStore,
        });
    }

    if (driver !== 'd1') {
        registerWebhookStore({
            id: SQLITE_PROVIDER_ID,
            order: 100,
            create: createSqliteWebhookStore,
        });
    } else {
        console.warn(
            '[or3-sqlite] Webhook persistence is unavailable with Cloudflare D1.'
        );
    }

    if (driver !== 'd1') {
        registerPluginConnectionStore({
            id: SQLITE_PROVIDER_ID,
            order: 100,
            create: createSqlitePluginConnectionStore,
        });
    } else {
        console.warn(
            '[or3-sqlite] Plugin connection persistence is unavailable with Cloudflare D1.'
        );
    }

    const adminStores = {
        id: SQLITE_PROVIDER_ID,
        createWorkspaceAccessStore: createSqliteWorkspaceAccessStore,
        createWorkspaceTemplateStore,
        createWorkspaceSettingsStore: createSqliteWorkspaceSettingsStore,
        createAdminUserStore: createSqliteAdminUserStore,
        getCapabilities: () => ({
            supportsServerSideAdmin: driver !== 'd1',
            supportsUserSearch: driver !== 'd1',
            supportsWorkspaceList: driver !== 'd1',
            supportsWorkspaceManagement: driver !== 'd1',
            supportsDeploymentAdminGrants: driver !== 'd1',
        }),
    };
    registerAdminStoreProvider(adminStores);

    registerProviderAdminAdapter(sqliteSyncAdminAdapter);

    // D1 bindings can be read from `cloudflare:workers` during module setup,
    // but their I/O must happen inside a Worker request context. Keep normal
    // runtimes eager and make D1 initialization/migrations first-request work.
    if (driver === 'd1') {
        const ready = d1Readiness();
        let nextSnapshotCleanup = 0;
        installGate(nitroApp, async () => {
            await admitRequest(ready());
            if (!validationOnly && Date.now() >= nextSnapshotCleanup) {
                nextSnapshotCleanup = Date.now() + 60_000;
                await pruneExpiredSyncSnapshots().catch(error => {
                    console.warn('[or3-sqlite] Snapshot cleanup failed', error);
                });
            }
        });
        return;
    }

    // Nitro 2 invokes plugins synchronously, so registration happens before
    // initialization awaits for strict provider validation to observe it.
    const ready = initializeSqliteDb().then(runMigrations);
    installGate(nitroApp, () => admitRequest(ready));
    try {
        await ready;
    } catch (error) {
        // Nitro does not await plugin execution. Keep the gate closed and
        // report one startup error instead of leaking an unhandled rejection.
        console.error('[or3-sqlite] Initialization failed', error);
        return;
    }
    if (validationOnly) return;
    const cleanup = () => pruneExpiredSyncSnapshots().catch(error => {
        console.warn('[or3-sqlite] Snapshot cleanup failed', error);
    });
    await cleanup();
    const snapshotCleanup = setInterval(cleanup, 60_000);
    snapshotCleanup.unref?.();
    nitroApp.hooks.hook('close', () => { clearInterval(snapshotCleanup); });
});
