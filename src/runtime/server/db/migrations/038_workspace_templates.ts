import type { Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
    await db.schema.createTable('workspace_template_records').ifNotExists()
        .addColumn('key', 'text', col => col.primaryKey())
        .addColumn('value', 'text').execute();
}

export async function down(db: Kysely<unknown>) {
    await db.schema.dropTable('workspace_template_records').ifExists().execute();
}
