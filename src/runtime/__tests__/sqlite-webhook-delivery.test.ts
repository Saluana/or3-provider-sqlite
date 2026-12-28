import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createSqliteWebhookStore } from '../server/webhooks/sqlite-webhook-store';

it('keeps a cancelled in-flight delivery out of the queue when its retry arrives late', async () => {
    const database = new Database(':memory:');
    try {
        const store = createSqliteWebhookStore({ database });
        const hook = await store.createWebhook({
            scope: 'admin', user_id: null, workspace_id: null, url: 'https://example.test',
            label: '', events: [], custom_hooks: [], signing_secret_enc: 'synthetic', enabled: true,
        });
        const log = await store.createDeliveryLog({
            webhook_id: hook.id, event_id: 'event', event_type: 'thread.created', attempt: 1,
            status: 'pending', claimed_by: null, claimed_at: null, http_status: null, error_message: null,
            request_payload: '{}', response_body: null, duration_ms: null, next_retry_at: null, created_at: Date.now(),
        });
        expect(await store.claimPendingDeliveries('first', 1)).toMatchObject([{ id: log.id }]);
        expect(await store.cancelDeliveriesByWebhook(hook.id)).toBe(1);

        await store.updateDeliveryLog(log.id, { status: 'pending', attempt: 2, next_retry_at: Date.now() });
        expect(await store.claimPendingDeliveries('next', 1)).toEqual([]);
        expect(await store.getDeliveryLogs(hook.id, 0)).toMatchObject([{ status: 'cancelled', next_retry_at: null }]);
    } finally {
        database.close();
    }
});
