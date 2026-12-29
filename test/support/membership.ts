import { sql } from 'kysely';
import { getSqliteDb } from '../../src/runtime/server/db/kysely';

/** Pushes and cursors from a signed-in user require a live membership row. */
export async function seedMembers(workspaceId: string, ...userIds: string[]): Promise<void> {
    const db = getSqliteDb();
    await sql`INSERT OR IGNORE INTO workspaces (id, name, owner_user_id) VALUES (${workspaceId}, 'Test', ${userIds[0]})`.execute(db);
    for (const userId of userIds) {
        await sql`INSERT INTO workspace_members (id, workspace_id, user_id, role)
            VALUES (${`${workspaceId}:${userId}`}, ${workspaceId}, ${userId}, 'editor')`.execute(db);
    }
}
