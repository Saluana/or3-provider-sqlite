import type { Kysely } from 'kysely';
import { ensureMigrationSchema } from '../migration-schema';

// Preserve the 040 table definition for resumable migrations and older writers.
// No backfill: an answered message doesn't tell us when the connector first read it.
export async function up(db: Kysely<unknown>) {
    await ensureMigrationSchema(db, 'CREATE TABLE mcp_reads (request TEXT PRIMARY KEY, read_at INTEGER NOT NULL)');
    await ensureMigrationSchema(db, `CREATE TRIGGER mcp_read_deleted AFTER DELETE ON mcp_turns BEGIN
        DELETE FROM mcp_reads WHERE request=OLD.request;
    END`);
    await ensureMigrationSchema(db, `CREATE TRIGGER mcp_read_erased AFTER UPDATE OF question ON mcp_turns WHEN NEW.question IS NULL BEGIN
        DELETE FROM mcp_reads WHERE request=OLD.request;
    END`);
}
