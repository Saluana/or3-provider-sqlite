import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
    await db.schema.createIndex('idx_workspace_members_user')
        .ifNotExists().on('workspace_members').column('user_id').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
    await db.schema.dropIndex('idx_workspace_members_user').ifExists().execute();
}
