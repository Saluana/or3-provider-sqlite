import type { Kysely } from 'kysely';
import { ensureMigrationSchema } from '../migration-schema';

const schema = [
    `CREATE TABLE mcp_grants (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace TEXT NOT NULL, name TEXT NOT NULL,
        generation INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        digest TEXT UNIQUE, binding TEXT UNIQUE, challenge TEXT, created INTEGER NOT NULL,
        expires INTEGER NOT NULL, ready INTEGER NOT NULL DEFAULT 0,
        sequence INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 0)`,
    'CREATE INDEX mcp_owner ON mcp_grants(owner, workspace)',
    `CREATE TABLE mcp_turns (
        request TEXT PRIMARY KEY, agent TEXT NOT NULL, client TEXT NOT NULL, question TEXT,
        created INTEGER NOT NULL, position INTEGER NOT NULL, changed INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued', stopped INTEGER, answer TEXT, answered INTEGER,
        receipt TEXT, alert TEXT NOT NULL, due INTEGER, attempt INTEGER NOT NULL DEFAULT 0,
        UNIQUE(agent, client))`,
    "CREATE UNIQUE INDEX mcp_pending ON mcp_turns(agent) WHERE state IN ('queued','fetched')",
    'CREATE INDEX mcp_changes ON mcp_turns(agent, changed)',
    'CREATE INDEX mcp_history ON mcp_turns(agent, position)',
    "CREATE INDEX mcp_due ON mcp_turns(due) WHERE alert = 'waiting'",
    `CREATE TABLE mcp_issuer (
        kind TEXT NOT NULL, id TEXT NOT NULL, uid TEXT, binding TEXT, owner TEXT, payload TEXT NOT NULL,
        expires INTEGER NOT NULL, consumed INTEGER, PRIMARY KEY(kind,id))`,
    'CREATE INDEX mcp_uid ON mcp_issuer(kind,uid)',
    'CREATE INDEX mcp_binding ON mcp_issuer(binding)',
    'CREATE INDEX mcp_expiry ON mcp_issuer(expires)',
    `CREATE TRIGGER mcp_user_delete AFTER DELETE ON users BEGIN
        DELETE FROM mcp_issuer WHERE owner=OLD.id OR binding IN (SELECT binding FROM mcp_grants WHERE owner=OLD.id);
        DELETE FROM mcp_turns WHERE agent IN (SELECT id FROM mcp_grants WHERE owner=OLD.id);
        DELETE FROM mcp_grants WHERE owner=OLD.id;
    END`,
    `CREATE TRIGGER mcp_member_delete AFTER DELETE ON workspace_members BEGIN
        UPDATE mcp_grants SET status='revoked', sequence=sequence+1, digest=NULL, challenge=NULL
        WHERE owner=OLD.user_id AND workspace=OLD.workspace_id;
    END`,
    `CREATE TRIGGER mcp_revoke AFTER UPDATE OF status ON mcp_grants WHEN NEW.status='revoked' BEGIN
        DELETE FROM mcp_issuer WHERE binding=OLD.binding;
        UPDATE mcp_turns SET state='stopped', stopped=unixepoch()*1000, changed=NEW.sequence,
            alert=CASE WHEN alert='waiting' THEN 'none' ELSE alert END, due=NULL
            WHERE agent=OLD.id AND state IN ('queued','fetched');
    END`,
];

export async function up(db: Kysely<unknown>) {
    for (const statement of schema) await ensureMigrationSchema(db, statement);
}
