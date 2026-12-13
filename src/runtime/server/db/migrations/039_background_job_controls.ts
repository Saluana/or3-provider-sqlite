import { sql, type Kysely } from 'kysely';

/** Keep polling independent of response and execution size, including for legacy writers. */
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`CREATE TABLE IF NOT EXISTS background_job_controls (
        job_id TEXT PRIMARY KEY REFERENCES background_jobs(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        lease_owner TEXT,
        workspace_id TEXT,
        revision INTEGER NOT NULL DEFAULT 0
    )`.execute(db);
    await sql`CREATE TRIGGER IF NOT EXISTS background_job_control_insert
        AFTER INSERT ON background_jobs BEGIN
            INSERT INTO background_job_controls (job_id, user_id, status, attempts, lease_owner, workspace_id)
            VALUES (NEW.id, NEW.user_id, NEW.status, NEW.attempts, NEW.lease_owner,
                json_extract(NEW.execution_json, '$.workspaceId'));
        END`.execute(db);
    // Exclude lease heartbeats. Compare values so even same-length replacements
    // advance the revision, while a repeated identical checkpoint does not.
    await sql`CREATE TRIGGER IF NOT EXISTS background_job_control_update
        AFTER UPDATE OF user_id, status, attempts, lease_owner, content, reasoning, chunks_received,
            tool_calls_json, workflow_state_json, usage_json, error, completed_at, execution_json ON background_jobs
        WHEN OLD.user_id IS NOT NEW.user_id OR OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts
            OR OLD.lease_owner IS NOT NEW.lease_owner OR OLD.content IS NOT NEW.content
            OR OLD.reasoning IS NOT NEW.reasoning OR OLD.chunks_received IS NOT NEW.chunks_received
            OR OLD.tool_calls_json IS NOT NEW.tool_calls_json OR OLD.workflow_state_json IS NOT NEW.workflow_state_json
            OR OLD.usage_json IS NOT NEW.usage_json OR OLD.error IS NOT NEW.error
            OR OLD.completed_at IS NOT NEW.completed_at OR OLD.execution_json IS NOT NEW.execution_json
        BEGIN
            UPDATE background_job_controls SET user_id = NEW.user_id, status = NEW.status,
                attempts = NEW.attempts, lease_owner = NEW.lease_owner, revision = revision + 1,
                workspace_id = CASE WHEN OLD.execution_json IS NEW.execution_json THEN workspace_id
                    ELSE json_extract(NEW.execution_json, '$.workspaceId') END
            WHERE job_id = NEW.id;
        END`.execute(db);
    // D1 may restart after any statement. Preserve revisions already in use.
    await sql`INSERT INTO background_job_controls (job_id, user_id, status, attempts, lease_owner, workspace_id)
        SELECT id, user_id, status, attempts, lease_owner, json_extract(execution_json, '$.workspaceId')
        FROM background_jobs WHERE true ON CONFLICT(job_id) DO NOTHING`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
    await sql`DROP TRIGGER IF EXISTS background_job_control_update`.execute(db);
    await sql`DROP TRIGGER IF EXISTS background_job_control_insert`.execute(db);
    await sql`DROP TABLE IF EXISTS background_job_controls`.execute(db);
}
