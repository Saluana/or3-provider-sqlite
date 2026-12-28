/**
 * Migration runner for the SQLite provider.
 * Runs all migrations in order on module init.
 */
import { sql, type Kysely, type Migration, type MigrationProvider, Migrator } from 'kysely';
import { SqliteIntegrityError } from './kysely';
import type { Or3SqliteDb } from './schema';
import * as m001 from './migrations/001_init';
import * as m002 from './migrations/002_sync_tables';
import * as m003 from './migrations/003_sync_hardening';
import * as m004 from './migrations/004_auth_invites';
import * as m005 from './migrations/005_admin_stores';
import * as m006 from './migrations/006_sync_snapshots';
import * as m007 from './migrations/007_device_cursor_ownership';
import * as m008 from './migrations/008_upload_intents';
import * as m009 from './migrations/009_or3_connect';
import * as m010 from './migrations/010_connect_user_code_hmac';
import * as m011 from './migrations/011_connect_environment_scope_indexes';
import * as m012 from './migrations/012_connect_credential_redelivery';
import * as m013 from './migrations/013_connect_environment_lifecycle';
import * as m014 from './migrations/014_connect_retention_activation';
import * as m015 from './migrations/015_rate_limits';
import * as m016 from './migrations/016_connect_runtime_binding';
import * as m017 from './migrations/017_background_jobs';
import * as m018 from './migrations/018_background_admission_cancels';
import * as m019 from './migrations/019_background_generation_history';
import * as m020 from './migrations/020_background_generation_receipts';
import * as m021 from './migrations/021_background_request_usage';
import * as m022 from './migrations/022_canonical_chat_reader';
import * as m023 from './migrations/023_legacy_chat_seek_index';

const REQUIRED_SCHEMA_TABLES = [
    'mcp_grants', 'mcp_turns', 'mcp_issuer', 'mcp_reads', 'mcp_agent_tools', 'mcp_tool_calls',
    'users',
    'auth_accounts',
    'workspaces',
    'workspace_members',
    'server_version_counter',
    'change_log',
    'device_cursors',
    'tombstones',
    's_threads',
    's_messages',
    's_projects',
    's_posts',
    's_kv',
    's_file_meta',
    's_notifications',
    'auth_invites',
    'signup_invites',
    'admin_users',
    'admin_workspace_settings',
    'sync_snapshots',
    'sync_snapshot_items',
    'upload_intents',
    'retained_storage',
    'storage_usage',
    'connect_device_authorizations',
    'connect_environments',
    'rate_limits',
    'background_jobs',
    'background_job_controls',
    'background_job_execution_quarantine',
    'background_admission_cancels',
    'background_generation_receipts',
    'storage_object_generations',
    'storage_object_heads',
    'storage_generation_uploads',
    'sync_unavailable_records',
    'sync_history',
    'sync_observations'
] as const;

import * as m024 from './migrations/024_signup_invites';
import * as m025 from './migrations/025_background_shutdown_accounting';
import * as m026 from './migrations/026_retained_storage_usage';
import * as m027 from './migrations/027_verified_storage_usage';
import * as m028 from './migrations/028_user_scoped_device_cursors';
import * as m029 from './migrations/029_delegation_wait';
import * as m030 from './migrations/030_storage_generations';
import * as m031 from './migrations/031_storage_generation_uploads';
import * as m032 from './migrations/032_sync_observations';
import * as m033 from './migrations/033_tool_result_operation_ids';

import * as m034 from './migrations/034_sync_intent_fingerprint';

import * as m035 from './migrations/035_sync_unavailable_records';
import * as m036 from './migrations/036_sync_history_incarnation';
import * as m037 from './migrations/037_workspace_members_by_user';
import { readHistoryIncarnation } from '../sync/history-incarnation';

import * as m038 from './migrations/038_workspace_templates';
import * as m039 from './migrations/039_background_job_controls';
import * as m040 from './migrations/040_agent_inbox';
import * as m041 from './migrations/041_inbox_read_time';
import * as m042 from './migrations/042_agent_tools';

const migrations: Record<string, Migration> = {
    '001_init': m001,
    '002_sync_tables': m002,
    '003_sync_hardening': m003,
    '004_auth_invites': m004,
    '005_admin_stores': m005,
    '006_sync_snapshots': m006,
    '007_device_cursor_ownership': m007,
    '008_upload_intents': m008,
    '009_or3_connect': m009,
    '010_connect_user_code_hmac': m010,
    '011_connect_environment_scope_indexes': m011,
    '012_connect_credential_redelivery': m012,
    '013_connect_environment_lifecycle': m013,
    '014_connect_retention_activation': m014,
    '015_rate_limits': m015,
    '016_connect_runtime_binding': m016,
    '017_background_jobs': m017,
    '018_background_admission_cancels': m018,
    '019_background_generation_history': m019,
    '020_background_generation_receipts': m020,
    '021_background_request_usage': m021,
    '022_canonical_chat_reader': m022,
    '023_legacy_chat_seek_index': m023,
    '024_signup_invites': m024,
    '025_background_shutdown_accounting': m025,
    '026_retained_storage_usage': m026,
    '027_verified_storage_usage': m027,
    '028_user_scoped_device_cursors': m028,
    '029_delegation_wait': m029,
    '030_storage_generations': m030,
    '031_storage_generation_uploads': m031,
    '032_sync_observations': m032,
    '033_tool_result_operation_ids': m033,
    '034_sync_intent_fingerprint': m034,
    '035_sync_unavailable_records': m035,
    '036_sync_history_incarnation': m036,
    '037_workspace_members_by_user': m037,
    '038_workspace_templates': m038,
    '039_background_job_controls': m039,
    '040_agent_inbox': m040,
    '041_inbox_read_time': m041,
    '042_agent_tools': m042,
};

class StaticMigrationProvider implements MigrationProvider {
    async getMigrations(): Promise<Record<string, Migration>> {
        return migrations;
    }
}

const migrated = new WeakSet<Kysely<Or3SqliteDb>>();

const SYNC_INDEXES = [
    ['change_log', 'idx_change_log_op_id', 1, ['op_id']],
    ['change_log', 'idx_change_log_ws_sv', 0, ['workspace_id', 'server_version']],
    ['device_cursors', 'idx_device_cursors_ws_user_device', 1, ['workspace_id', 'owner_user_id', 'device_id']],
    ['tombstones', 'idx_tombstones_ws_table_pk', 1, ['workspace_id', 'table_name', 'pk']],
] as const;

async function assertLatestSchemaIntegrity(db: Kysely<Or3SqliteDb>): Promise<void> {
    // Restrict inspection to fixed schema metadata. Never count workspace rows
    // or attempt a repair on a damaged/restored database during readiness.
    const { rows } = await sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${sql.join(REQUIRED_SCHEMA_TABLES)})
    `.execute(db);
    const tableNames = new Set(rows.map(table => table.name));
    const missing = REQUIRED_SCHEMA_TABLES.filter(name => !tableNames.has(name));
    if (missing.length > 0) {
        throw new SqliteIntegrityError(
            `SQLite schema integrity check failed; required tables are missing: ${missing.join(', ')}`
        );
    }

    const indexes = await sql<{
        table_name: string; name: string; is_unique: number; column_name: string;
    }>`SELECT t.name AS table_name, i.name, i."unique" AS is_unique, c.name AS column_name
       FROM sqlite_master AS t
       JOIN pragma_index_list(t.name) AS i
       JOIN pragma_index_xinfo(i.name) AS c
       WHERE t.type = 'table' AND t.name IN ('change_log', 'tombstones', 'device_cursors')
         AND i.name IN (${sql.join(SYNC_INDEXES.map(entry => entry[1]))})
         AND i.partial = 0 AND c."key" = 1
       ORDER BY i.name, c.seqno`.execute(db);
    for (const [table, index, unique, columns] of SYNC_INDEXES) {
        const keys = indexes.rows.filter(row => row.table_name === table && row.name === index);
        if (keys.length !== columns.length || keys.some((row, position) =>
            row.is_unique !== unique || row.column_name !== columns[position])) {
            throw new SqliteIntegrityError(`SQLite schema integrity check failed; missing or invalid index: ${index}`);
        }
    }
    await readHistoryIncarnation();
}

export async function assertSqliteReady(db: Kysely<Or3SqliteDb>): Promise<void> {
    if (!migrated.has(db)) throw new Error('SQLite initialization incomplete');
    await assertLatestSchemaIntegrity(db);
    await sql`SELECT 1 FROM users LIMIT 1`.execute(db);
}

/**
 * Run all pending migrations. Safe to call repeatedly.
 */
export async function runMigrations(db: Kysely<Or3SqliteDb>): Promise<void> {
    migrated.delete(db);
    // Old nontransactional rebuilds may have committed DROP/RENAME steps.
    // Do not discard their only surviving copy or silently mark them complete.
    const rebuildTables = [
        ...['s_threads', 's_messages', 's_projects', 's_posts', 's_kv', 's_file_meta', 's_notifications'].map(table => `${table}__new`),
        'connect_device_authorizations_legacy', 'connect_device_authorizations_before_redelivery',
        'connect_device_authorizations_before_lifecycle', 'connect_environments_before_lifecycle',
        'chat_history_revisions_v2',
    ];
    const interrupted = (await sql<{ name: string }>`SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN (${sql.join(rebuildTables)})`.execute(db)).rows;
    if (interrupted.length) {
        throw new SqliteIntegrityError(`Recover interrupted SQLite rebuild before retrying migrations; preserved tables: ${interrupted.map(row => row.name).join(', ')}`);
    }
    const migrator = new Migrator({
        db,
        provider: new StaticMigrationProvider(),
    });

    const { error, results } = await migrator.migrateToLatest();

    if (results?.length) {
        for (const r of results) {
            if (r.status === 'Success') {
                console.log(`[or3-sqlite] migration "${r.migrationName}" applied`);
            } else if (r.status === 'Error') {
                console.error(`[or3-sqlite] migration "${r.migrationName}" failed`);
            }
        }
    }

    if (error) {
        console.error('[or3-sqlite] migration error:', error);
        if (error instanceof Error && error.message.startsWith('corrupted migrations:')) {
            throw new SqliteIntegrityError(error.message, { cause: error });
        }
        throw error;
    }

    await assertLatestSchemaIntegrity(db);
    migrated.add(db);
}
