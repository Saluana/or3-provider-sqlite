import { expect, it } from 'vitest';
import { createD1TestDatabase } from '../../../test/support/d1-test-database';
import { SqliteAuthWorkspaceStore } from '../server/auth/sqlite-auth-workspace-store';
import { _resetForTest, destroySqliteDb, initializeSqliteDb } from '../server/db/kysely';
import { runMigrations } from '../server/db/migrate';

it('reports exactly one signup for concurrent D1 requests and none for retries', async () => {
    _resetForTest();
    const d1 = createD1TestDatabase();
    try {
        const db = await initializeSqliteDb({ driver: 'd1', d1Database: d1.database });
        await runMigrations(db);
        const store = new SqliteAuthWorkspaceStore();
        const identity = { provider: 'clerk', providerUserId: 'test-user' };
        const results = await Promise.all([store.getOrCreateUser(identity), store.getOrCreateUser(identity)]);
        expect(new Set(results.map(row => row.userId)).size).toBe(1);
        expect(results.filter(row => row.createdUser)).toHaveLength(1);
        expect((await store.getOrCreateUser(identity)).createdUser).toBe(false);
    } finally {
        await destroySqliteDb();
        d1.close();
    }
});
