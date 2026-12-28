import type { Kysely } from 'kysely';
import { ensureMigrationSchema } from '../migration-schema';

export async function up(db: Kysely<unknown>) {
    await ensureMigrationSchema(db, 'CREATE TABLE mcp_agent_tools (agent TEXT PRIMARY KEY, data TEXT NOT NULL)');
    await ensureMigrationSchema(db, 'CREATE TABLE mcp_tool_calls (request TEXT PRIMARY KEY, data TEXT NOT NULL)');
    for (const [name, event] of [
        ['revoked', "UPDATE OF status ON mcp_grants WHEN NEW.status='revoked'"],
        ['deleted', 'DELETE ON mcp_grants'],
    ]) {
        await ensureMigrationSchema(db, `CREATE TRIGGER mcp_tools_${name} AFTER ${event} BEGIN
            DELETE FROM mcp_agent_tools WHERE agent=OLD.id;
            DELETE FROM mcp_tool_calls WHERE request IN (SELECT request FROM mcp_turns WHERE agent=OLD.id);
        END`);
    }
    await ensureMigrationSchema(db, `CREATE TRIGGER mcp_calls_finished AFTER UPDATE OF state,question ON mcp_turns
        WHEN NEW.state!='fetched' OR NEW.question IS NULL BEGIN
        DELETE FROM mcp_tool_calls WHERE request=OLD.request;
    END`);
    await ensureMigrationSchema(db, `CREATE TRIGGER mcp_calls_deleted AFTER DELETE ON mcp_turns BEGIN
        DELETE FROM mcp_tool_calls WHERE request=OLD.request;
    END`);
}
