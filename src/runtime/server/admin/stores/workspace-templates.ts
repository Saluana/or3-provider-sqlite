import { sql } from 'kysely';
import { getSqliteDb } from '../../db/kysely';

type Changes = { checks?: Record<string, string | null>; set?: Record<string, string | null>; increment?: string[] };

export function createWorkspaceTemplateStore() {
    const db = getSqliteDb();
    return {
        async read(keys: string[]) {
            const result = await sql<{ value: string | null }>`
                SELECT r.value FROM json_each(${JSON.stringify(keys)}) k
                LEFT JOIN workspace_template_records r ON r.key = k.value ORDER BY k.key
            `.execute(db);
            return result.rows.map(row => row.value);
        },
        async commit({ checks = {}, set = {}, increment = [] }: Changes) {
            // One SQL statement also works on D1, which cannot hold a transaction open across requests.
            const result = await sql<{ key: string }>`
                WITH accepted AS MATERIALIZED (
                    SELECT NOT EXISTS (
                        SELECT 1 FROM json_each(${JSON.stringify(checks)}) c
                        LEFT JOIN workspace_template_records r ON r.key = c.key
                        WHERE r.value IS NOT c.value
                    ) AS ok
                ), writes(key, value) AS MATERIALIZED (
                    SELECT key, value FROM json_each(${JSON.stringify(set)})
                    UNION ALL
                    SELECT i.value, CAST(COALESCE(CAST(r.value AS INTEGER), 0) + 1 AS TEXT)
                    FROM json_each(${JSON.stringify(increment)}) i
                    LEFT JOIN workspace_template_records r ON r.key = i.value
                )
                INSERT INTO workspace_template_records(key, value)
                SELECT key, value FROM writes WHERE (SELECT ok FROM accepted)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value RETURNING key
            `.execute(db);
            return result.rows.length > 0;
        },
        async workspaceIsLive(id: string) {
            return Boolean(await db.selectFrom('workspaces').select('id')
                .where('id', '=', id).where('deleted', '=', 0).executeTakeFirst());
        },
    };
}
