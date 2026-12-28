import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createSqliteWebhookStore } from '../server/webhooks/sqlite-webhook-store';

it('preserves concurrent partial webhook updates and keeps the custom hook index consistent', async () => {
    const database = new Database(':memory:');
    try {
        const store = createSqliteWebhookStore({ database });
        const { id } = await store.createWebhook({
            scope: 'admin', user_id: null, workspace_id: null,
            url: 'https://example.test', label: 'initial', events: [],
            custom_hooks: ['old'], signing_secret_enc: 'synthetic', enabled: true,
        });

        await Promise.all([
            store.updateWebhook(id, { custom_hooks: ['new'] }),
            store.updateWebhook(id, { label: 'renamed' }),
        ]);

        expect(await store.getWebhook(id)).toMatchObject({ label: 'renamed', custom_hooks: ['new'] });
        expect(await store.listWebhooksByCustomHook('old')).toEqual([]);
        expect(await store.listWebhooksByCustomHook('new')).toEqual([await store.getWebhook(id)]);
    } finally {
        database.close();
    }
});
