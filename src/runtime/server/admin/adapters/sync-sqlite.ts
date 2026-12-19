import type { H3Event } from 'h3';
import { createError } from 'h3';
import type {
    ProviderAdminAdapter,
    ProviderActionContext,
    ProviderAdminStatusResult,
    ProviderStatusContext,
} from '~~/server/admin/providers/types';
import { SYNC_HISTORY_GC_POLICY, canRunSyncHistoryGc } from '../../sync/history-gc-policy';
import {
    beginSyncMaintenanceRun,
    completeSyncMaintenanceRun,
    computeSyncMaintenanceBacklog,
    failSyncMaintenanceRun,
    getSyncMaintenanceState,
    SYNC_MAINTENANCE_RETENTION_SECONDS,
} from '../../sync/maintenance-state';
import { createSqliteSyncGatewayAdapter } from '../../sync/sqlite-sync-gateway-adapter';
import { assertSqliteReady } from '../../db/migrate';
import { getSqliteDb } from '../../db/kysely';
import { getSqliteDriver } from '../../db/kysely';

const SQLITE_PROVIDER_ID = 'sqlite';

let gatewayInstance: ReturnType<typeof createSqliteSyncGatewayAdapter> | undefined;

function getGateway(): ReturnType<typeof createSqliteSyncGatewayAdapter> {
    gatewayInstance ??= createSqliteSyncGatewayAdapter();
    return gatewayInstance;
}

export const sqliteSyncAdminAdapter: ProviderAdminAdapter = {
    id: SQLITE_PROVIDER_ID,
    kind: 'sync',

    async check() {
        await assertSqliteReady(getSqliteDb());
        return { result: 'passed' as const, kind: 'database_read', scope: 'canonical SQLite database', code: 'read_ok' };
    },

    async getStatus(_event: H3Event, _ctx: ProviderStatusContext): Promise<ProviderAdminStatusResult> {
        const driver = getSqliteDriver();
        const isLocalDriver = driver === 'better-sqlite3' || driver === 'bun';
        const dbPath = process.env.OR3_SQLITE_DB_PATH;
        const warnings: ProviderAdminStatusResult['warnings'] = [];

        if (isLocalDriver && !dbPath) {
            warnings.push({
                level: 'warning',
                message: 'OR3_SQLITE_DB_PATH is not set. SQLite may run in ephemeral mode.',
            });
        } else if (
            isLocalDriver && dbPath === ':memory:'
        ) {
            warnings.push({
                level: 'warning',
                message: 'SQLite is configured with :memory:. Data will not persist across restarts.',
            });
        }
        if (driver === 'd1') {
            warnings.push({
                level: 'warning',
                message: 'Cloudflare D1 does not provide server-side admin stores or persistent webhooks.',
            });
        }

        const maintenance = getSyncMaintenanceState();
        if (maintenance.state === 'failed') {
            // Maintenance failure must never mark the provider unavailable: the
            // health endpoint only flips `available` on level==='error' warnings.
            warnings.push({
                level: 'warning',
                message: `Sync history maintenance failed: ${maintenance.lastError ?? 'unknown error'}`,
            });
        }

        let backlog: number | undefined;
        try {
            await assertSqliteReady(getSqliteDb());
            backlog = computeSyncMaintenanceBacklog(SYNC_MAINTENANCE_RETENTION_SECONDS);
        } catch {
            warnings.push({ level: 'error', message: 'SQLite sync storage is unavailable.' });
        }

        return {
            details: {
                driver,
                dbPath:
                    isLocalDriver ? dbPath ?? ':memory:' : undefined,
                tursoUrl:
                    driver === 'turso'
                        ? process.env.OR3_SQLITE_TURSO_URL
                        : undefined,
                d1Binding:
                    driver === 'd1'
                        ? process.env.OR3_SQLITE_D1_BINDING ?? 'DB'
                        : undefined,
                journalMode: isLocalDriver
                    ? process.env.OR3_SQLITE_PRAGMA_JOURNAL_MODE ?? 'WAL'
                    : undefined,
                synchronous: isLocalDriver
                    ? process.env.OR3_SQLITE_PRAGMA_SYNCHRONOUS ?? 'NORMAL'
                    : undefined,
                maintenance: {
                    ...maintenance,
                    backlog,
                },
            },
            warnings,
            actions: [
                ...['inspect','export','revalidate','repair'].map(action => ({
                    id: `sync.evidence-${action}`, label: `${action[0]!.toUpperCase()}${action.slice(1)} unavailable sync records`,
                    description: 'Retained original sync evidence; export is chunked and repair requires an explicit replacement.',
                    danger: action === 'repair',
                })),
                {
                    id: 'sync.gc-change-log',
                    label: 'Clear old sync history',
                    description: `Remove update history older than ${SYNC_MAINTENANCE_RETENTION_SECONDS / 86400} days after all active devices are up to date. Current chats and files are kept.`,
                    danger: true,
                },
                {
                    id: 'sync.gc-tombstones',
                    label: 'Clear old deletion history',
                    description: `Remove records of items deleted more than ${SYNC_MAINTENANCE_RETENTION_SECONDS / 86400} days ago, after all active devices are up to date. This does not empty Trash or remove stored files.`,
                    danger: true,
                },
            ],
        };
    },

    async runAction(
        event: H3Event,
        actionId: string,
        _payload: Record<string, unknown> | undefined,
        ctx: ProviderActionContext
    ): Promise<unknown> {
        if (!ctx.session.workspace?.id) {
            throw createError({
                statusCode: 400,
                statusMessage: 'Workspace not resolved',
            });
        }

        if (actionId.startsWith('sync.evidence-')) {
            return getGateway().maintainUnavailableRecords(event,ctx.session.workspace.id,actionId.slice('sync.evidence-'.length),_payload ?? {});
        }

        if (
            actionId === 'sync.gc-change-log' ||
            actionId === 'sync.gc-tombstones'
        ) {
            if (!canRunSyncHistoryGc()) {
                throw createError({
                    statusCode: 503,
                    statusMessage: SYNC_HISTORY_GC_POLICY.reason,
                });
            }

            const workspaceId = ctx.session.workspace.id;
            const retentionSeconds = SYNC_MAINTENANCE_RETENTION_SECONDS;
            const gateway = getGateway();

            beginSyncMaintenanceRun();
            try {
                if (actionId === 'sync.gc-change-log') {
                    await gateway.gcChangeLog!(event, { scope: { workspaceId }, retentionSeconds });
                } else {
                    await gateway.gcTombstones!(event, { scope: { workspaceId }, retentionSeconds });
                }
                const backlog = computeSyncMaintenanceBacklog(retentionSeconds, true);
                const lastRun = new Date().toISOString();
                completeSyncMaintenanceRun({ lastRun, backlog });
                return {
                    ok: true,
                    actionId,
                    workspaceId,
                    retentionSeconds,
                    lastRun,
                    backlog,
                };
            } catch (error) {
                failSyncMaintenanceRun(error instanceof Error ? error.message : String(error));
                throw error;
            }
        }

        throw createError({ statusCode: 400, statusMessage: 'Unknown action' });
    },
};
