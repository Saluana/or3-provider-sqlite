import { it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, rm, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getRawDb, initializeSqliteDb, destroySqliteDb } from '../server/db/kysely';
import { runMigrations } from '../server/db/migrate';
import { createInboxStore } from '../server/mcp/store';

const owner = { owner: 'me', workspace: 'ws' };
afterEach(async () => { vi.useRealTimers(); await destroySqliteDb(); });
async function open(path = ':memory:') {
    const db = await initializeSqliteDb({ path });
    await runMigrations(db);
    return createInboxStore();
}
function activate(s: ReturnType<typeof createInboxStore>, key = 'one') {
    const { id } = s.invite(owner, 'name', key, 1);
    s.pair(owner, key, key, 'challenge', 1);
    s.confirm(id, 'challenge');
    s.routine(id);
    const first = s.read(id)!;
    expect(() => s.reply(id, first.requestId, 'wrong')).toThrow();
    s.reply(id, first.requestId, 'challenge');
    return id;
}
it('consumes once, expires at ten minutes and scopes invitations', async () => {
    const s = await open();
    vi.useFakeTimers();
    s.invite(owner, 'name', 'old', 1);
    vi.advanceTimersByTime(600000);
    expect(() => s.pair(owner, 'old', 'a', 'c', 1)).toThrow('expired');
    s.invite(owner, 'name', 'new', 1);
    expect(() => s.pair({ ...owner, owner: 'other' }, 'new', 'a', 'c', 1)).toThrow();
    const results = await Promise.allSettled(['a','b'].map(async k => s.pair(owner, 'new', k, 'c', 1)));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
});
it('preserves a single slot, ambiguous delivery, read and delayed answers through restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inbox-'));
    const path = join(dir, 'test.sqlite');
    try {
        let s = await open(path);
        const restart = async () => { await destroySqliteDb(); s = await open(path); };
        const id = activate(s);
        const other = activate(s, 'two');
        const sends = await Promise.allSettled(['a','b'].map(async k => s.send(id, k, 'question')));
        expect(sends.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        await restart();
        const a = s.status(id, 'a')!;
        expect(s.send(id, 'a', 'question')).toEqual(a);
        expect(() => s.send(id, 'a', 'changed')).toThrow('conflict');
        expect(s.claim()?.request).toBe(a.requestId);
        await restart();
        expect(s.claim()).toBeUndefined();
        expect(s.read(id)?.alert).toBe('uncertain');
        await restart();
        expect(s.read(id)?.state).toBe('fetched');
        expect(() => s.reply(other, a.requestId, 'wrong')).toThrow('missing');
        s.stop(id, a.requestId);
        const second = s.send(id, 'b', 'next');
        const answers = await Promise.all(Array.from({length:20}, async () => s.reply(id, a.requestId, 'late')));
        expect(new Set(answers).size).toBe(1);
        expect(s.status(id, 'a')?.reply?.late).toBe(true);
        expect(s.read(id)?.requestId).toBe(second.requestId);
        expect(() => s.reply(id, a.requestId, 'different')).toThrow('conflict');
        s.revoke(id);
        expect(() => s.read(id)).toThrow();
        expect(() => s.reply(id, second.requestId, 'denied')).toThrow();
        expect(s.page(id).turns.length).toBe(3);
    } finally { await destroySqliteDb(); await rm(dir, { recursive: true, force: true }); }
});
it('bounds known failures and invalidates restored authority, secrets and account data', async () => {
    const s = await open();
    vi.useFakeTimers();
    const db = getRawDb();
    db.exec("INSERT INTO users(id) VALUES('me'),('other')");
    const id = activate(s);
    s.send(id, 'a', 'test');
    for (let i=1; i<=3; i++) {
        const claim = s.claim()!;
        expect(claim.attempt).toBe(i);
        s.finish(claim, 'failed');
        expect(s.claim()).toBeUndefined();
        vi.advanceTimersByTime(60000);
    }
    expect(s.status(id,'a')?.alert).toBe('failed');
    s.restore();
    expect(s.maintain(1).map(g => g.id)).toEqual([id]);
    s.cleaned(id);
    expect(s.maintain(1)).toEqual([]);
    expect(() => s.read(id)).toThrow();
    s.maintain(1, Date.now()+1);
    expect(s.page(id).turns).toHaveLength(0);
    activate(s,'three');
    db.exec("DELETE FROM users WHERE id='me'");
    expect(s.list(owner)).toEqual([]);
    expect(db.prepare('SELECT * FROM mcp_turns').all()).toEqual([]);
    expect(db.prepare('SELECT id FROM users').all()).toEqual([{id:'other'}]);
});
it('pages 1000 turns for concurrent readers without leaking unrelated content', async () => {
    const s = await open();
    const id = activate(s);
    const other = activate(s, 'two');
    s.send(other,'a','SENTINEL');
    const db = getRawDb();
    db.exec('CREATE TABLE unshared(id INTEGER PRIMARY KEY, content TEXT)');
    for(let i=0;i<100;i++) db.prepare('INSERT INTO unshared(content) VALUES(?)').run('SENTINEL');
    const start = s.page(id).cursor;
    for (let i=0;i<1000;i++) {
        const t = s.send(id, String(i), 'q');
        s.read(id);
        s.reply(id, t.requestId, 'answer');
    }
    async function traverse() {
        let cursor = start;
        const seen = new Set<string>();
        for (;;) {
            const page = s.page(id, cursor);
            expect(page.turns.length).toBeLessThanOrEqual(25);
            expect(JSON.stringify(page)).not.toContain('SENTINEL');
            for(const t of page.turns) seen.add(t.requestId);
            cursor = page.cursor;
            if (!page.more) break;
            await Promise.resolve();
        }
        return seen.size;
    }
    expect(await Promise.all([traverse(),traverse()])).toEqual([1000,1000]);
    for(const [query,index] of [
        ["agent='x' AND changed>1 ORDER BY changed",'mcp_changes'],
        ["alert='waiting' AND due<=1 ORDER BY due",'mcp_due'],
    ] as const) expect(JSON.stringify(db.prepare('EXPLAIN QUERY PLAN SELECT * FROM mcp_turns WHERE '+query+' LIMIT 25').all())).toContain(index);
    s.erase(id);
    expect(s.page(id,start).reset).toBe(true);
    expect(() => s.send(id,'1','q')).toThrow('conflict');
});

it('advances history and change cursors past a reply larger than the page budget', async () => {
    const store = await open();
    const id = activate(store);
    const start = store.page(id).cursor;
    const large = 'a'.repeat(2 * 1024 * 1024 + 1);
    const first = store.send(id, 'first', 'file');
    store.read(id);
    const receipt = store.reply(id, first.requestId, large);
    expect(store.reply(id, first.requestId, large)).toBe(receipt);
    store.send(id, 'second', 'next');
    const changes = store.page(id, start);
    expect(changes.more).toBe(true);
    expect(changes.turns.length).toBe(1);
    expect(changes.turns[0]?.reply?.text === large).toBe(true);
    expect(store.page(id, changes.cursor).turns.map(t => t.clientId)).toEqual(['second']);
    const recent = store.page(id);
    expect(recent.turns.map(t => t.clientId)).toEqual(['second']);
    if (!('older' in recent) || !recent.older) throw new Error('Expected an older inbox page cursor');
    expect(store.page(id, undefined, recent.older).turns.map(t => t.clientId)).toEqual(['first']);
});

it('restores an older physical backup offline and discards all authority before reopening', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inbox-restore-'));
    const path = join(dir, 'live.sqlite');
    const backup = join(dir, 'backup.sqlite');
    try {
        let s = await open(path);
        const id = activate(s);
        s.send(id, 'client', 'saved');
        s.saveIssuer({ kind: 'Grant', id: 'key', uid: null, binding: 'one', owner: 'me',
            payload: 'encrypted', expires: Date.now() + 60000 });
        await destroySqliteDb();
        await copyFile(path, backup);
        s = await open(path);
        s.revoke(id);
        expect(s.findIssuer('Grant', 'key')).toBeUndefined();
        await destroySqliteDb();
        s = await open(backup);
        expect(s.get(id)?.status).toBe('active');
        s.restore();
        expect(s.findIssuer('Grant', 'key')).toBeUndefined();
        expect(s.claim()).toBeUndefined();
        expect(() => s.read(id)).toThrow('denied');
        expect(s.status(id, 'client')?.text).toBe('saved');
        expect(s.maintain(1).map(g => g.id)).toEqual([id]);
    } finally { await destroySqliteDb(); await rm(dir, { recursive: true, force: true }); }
});

it('remembers an interrupted first vault write without letting an agent read early', async () => {
    const s = await open();
    const { id } = s.invite(owner, 'name', 'digest', 1);
    s.pair(owner, 'digest', 'binding', 'challenge', 1);
    s.confirm(id, 'challenge');
    s.reserveRoutine(id);
    expect(s.read(id)).toBeUndefined();
    expect(s.claim()).toBeUndefined();
    expect(s.maintain(2).map(g => g.id)).toEqual([id]);
    expect(s.get(id)?.status).toBe('revoked');
    s.cleaned(id);
    expect(s.maintain(2)).toEqual([]);
});

it('timestamps only the first authenticated read and never continues a duplicate reply', async () => {
    const store = await open();
    const id = activate(store, 'muse:one');
    vi.useFakeTimers();
    const sent = store.send(id, 'first', 'hello');
    expect(store.queuedMuse(id)).toBe(sent.requestId);
    expect(store.status(id, 'first')?.readAt).toBeUndefined();
    vi.advanceTimersByTime(4000);
    const readAt = Date.now();
    expect(store.read(id, true)?.readAt).toBe(readAt);
    vi.advanceTimersByTime(2000);
    expect(store.read(id, true)).toBeUndefined();
    expect(store.read(id)?.readAt).toBe(readAt);
    const saved = store.replyOnce(id, sent.requestId, 'hi');
    expect(saved.fresh).toBe(true);
    expect(store.replyOnce(id, sent.requestId, 'hi')).toEqual({ receipt: saved.receipt, fresh: false });
    expect(store.page(id).turns.at(-1)?.readAt).toBe(readAt);
    store.erase(id);
    expect(getRawDb().prepare('SELECT * FROM mcp_reads').all()).toHaveLength(0);
});

it('cancels only unfinished setup and preserves an activated or disconnected chat', async () => {
    const s = await open();
    const pending = s.invite(owner, 'name', 'pending', 1);
    s.cancelSetup(pending.id);
    expect(s.get(pending.id)).toBeUndefined();
    const testing = s.invite(owner, 'name', 'testing', 1);
    s.pair(owner, 'testing', 'muse:test', 'challenge', 1);
    s.confirm(testing.id, 'challenge');
    s.routine(testing.id);
    s.saveIssuer({ kind: 'Grant', owner: owner.owner, id: 'test', uid: null, binding: 'muse:test',
        expires: Date.now() + 60000, payload: 'temporary' });
    const request = s.read(testing.id)!.requestId;
    s.cancelSetup(testing.id);
    expect(s.get(testing.id)).toBeUndefined();
    expect(s.findIssuer('Grant', 'test')).toBeUndefined();
    expect(() => s.reply(testing.id, request, 'challenge')).toThrow('missing');
    expect(getRawDb().prepare('SELECT * FROM mcp_reads').all()).toHaveLength(0);

    const active = activate(s);
    s.send(active, 'kept', 'question');
    expect(() => s.cancelSetup(active)).toThrow('conflict');
    expect(s.get(active)?.status).toBe('active');
    s.revoke(active);
    s.cleaned(active);
    expect(() => s.cancelSetup(active)).toThrow('conflict');
    expect(s.status(active, 'kept')?.text).toBe('question');

    const routine = s.invite(owner, 'name', 'fixture', 1);
    s.pair(owner, 'fixture', 'other', 'challenge', 1);
    s.confirm(routine.id, 'challenge');
    s.reserveRoutine(routine.id);
    s.cancelSetup(routine.id, true);
    expect(s.maintain(1).map(g => g.id)).toEqual([routine.id]);
    s.cleaned(routine.id);
    s.erase(routine.id);
    expect(s.get(routine.id)).toBeUndefined();
});

it('resumes definitely unsent Dot events once without replaying uncertain or accepted deliveries', async () => {
    const s = await open();
    const id = activate(s);
    const sent = s.send(id, 'client', 'question');
    const first = s.claim()!;
    s.finish(first, 'deferred');
    expect(s.claim()).toBeUndefined();
    s.routine(id);
    const again = s.claim()!;
    expect(again.request).toBe(sent.requestId);
    expect(again.attempt).toBeGreaterThan(first.attempt);
    s.finish(first, 'deferred');
    s.routine(id);
    expect(s.claim()).toBeUndefined();
    s.finish(again, 'uncertain');
    s.routine(id);
    expect(s.claim()).toBeUndefined();
    s.stop(id, sent.requestId);

    const next = s.send(id, 'next', 'question');
    const race = s.claim()!;
    s.saveIssuer({ kind: 'DotEvent', id, owner: owner.owner, uid: null, binding: 'one',
        expires: Date.now() + 60000, payload: 'renewed' });
    s.routine(id);
    s.finish(race, 'deferred');
    const recovered = s.claim()!;
    expect(recovered.request).toBe(next.requestId);
    s.finish(recovered, 'accepted');
    s.routine(id);
    expect(s.claim()).toBeUndefined();
    s.stop(id, next.requestId);

    const stopped = s.send(id, 'stopped', 'question');
    const claim = s.claim()!;
    s.stop(id, stopped.requestId);
    s.finish(claim, 'deferred');
    s.routine(id);
    expect(s.claim()).toBeUndefined();
});

it('rotates missed Muse wakeups, recovers stalled pickups twice and keeps the original read time and request', async () => {
    const s = await open();
    const id = activate(s, 'muse:test');
    vi.useFakeTimers();
    const interval = 5 * 60_000;
    const unread = 3 * 60_000;
    const sent = s.send(id, 'first', 'message');
    expect(s.museSignal(id)).toBe(sent.requestId);
    vi.advanceTimersByTime(unread);
    expect(s.museSignal(id, true)).toBe(sent.requestId);
    expect(s.museRecovery(id)).toEqual({ requestId: sent.requestId, stalled: false });
    const firstWake = s.museSignal(id);
    expect(firstWake).toBeTruthy();
    expect(firstWake).not.toBe(sent.requestId);
    expect(s.museSignal(id)).toBe(firstWake);
    vi.advanceTimersByTime(unread);
    const lastWake = s.museSignal(id);
    expect(lastWake).not.toBe(firstWake);
    vi.advanceTimersByTime(unread);
    expect(s.museSignal(id)).toBe(lastWake);
    expect(s.museSignal(id, true)).toBe(sent.requestId);
    expect(s.museRecovery(id)?.stalled).toBe(true);
    expect(s.status(id, 'first')?.readAt).toBeUndefined();

    const firstRead = s.read(id, true)!;
    expect(s.museSignal(id)).toBeUndefined();
    vi.advanceTimersByTime(interval - 1);
    expect(s.museSignal(id)).toBeUndefined();
    vi.advanceTimersByTime(1);
    const stale = s.museSignal(id);
    expect(stale).toBeTruthy();
    expect(stale).not.toBe(lastWake);
    expect(s.queuedMuse(id)).toBeUndefined();
    expect(s.read(id, true)).toBeUndefined();
    expect(s.read(id)).toEqual(firstRead);
    expect(s.museSignal(id)).toBeUndefined();
    vi.advanceTimersByTime(interval);
    expect(s.museSignal(id)).toBeTruthy();
    expect(s.museSignal(id)).not.toBe(stale);
    expect(s.read(id)).toEqual(firstRead);
    vi.advanceTimersByTime(interval * 4);
    expect(s.museSignal(id)).toBeUndefined();
    const receipt = s.replyOnce(id, firstRead.requestId, 'ok');
    expect(s.replyOnce(id, firstRead.requestId, 'ok')).toEqual({ receipt: receipt.receipt, fresh: false });
    expect(s.status(id, 'first')?.readAt).toBe(firstRead.readAt);

    const second = s.send(id, 'second', 'next');
    s.read(id);
    vi.advanceTimersByTime(interval);
    expect(s.museSignal(id)).toBeTruthy();
    s.stop(id, second.requestId);
    expect(s.museSignal(id)).toBeUndefined();
    s.send(id, 'third', 'next');
    vi.setSystemTime(s.get(id)!.expires);
    expect(s.museSignal(id)).toBeUndefined();
});

it('claims a Muse turn once per deadline and preserves both retries after an offline interval', async () => {
    const s = await open();
    const id = activate(s, 'muse:slow');
    vi.useFakeTimers();
    const original = s.send(id, 'first', 'message');
    const first = s.claimMuse(id)!;
    expect(first.requestId).toBe(original.requestId);
    expect(s.claimMuse(id)).toBeUndefined();
    expect(s.read(id)).toEqual(first);
    const minute = 60_000;
    vi.advanceTimersByTime(31 * minute);
    const signal = s.museSignal(id);
    expect(signal).toBeTruthy();
    expect(s.museSignal(id, true)).toBe(signal);
    expect(s.claimMuse(id)).toEqual(first);
    expect(s.claimMuse(id)).toBeUndefined();
    expect(s.museRecovery(id)).toBeUndefined();
    vi.advanceTimersByTime(5 * minute - 1);
    expect(s.claimMuse(id)).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(s.museSignal(id)).not.toBe(signal);
    expect(s.claimMuse(id)).toEqual(first);
    vi.advanceTimersByTime(5 * minute);
    expect(s.claimMuse(id)).toBeUndefined();
    expect(s.museRecovery(id)).toEqual({ requestId: first.requestId, stalled: true });
    s.retryMuse(id, first.requestId);
    expect(() => s.retryMuse(id, first.requestId)).toThrow('conflict');
    expect(s.claimMuse(id)).toEqual(first);
    expect(s.claimMuse(id)).toBeUndefined();
    vi.advanceTimersByTime(5 * minute);
    expect(s.museSignal(id)).toBeUndefined();
    expect(s.replyOnce(id, first.requestId, 'answer').fresh).toBe(true);
    expect(() => s.retryMuse(id, first.requestId)).toThrow('conflict');
    expect(s.status(id, 'first')?.readAt).toBe(first.readAt);
});

it('does not spend a pickup on a missed signal or owner retry and keeps the deadline across restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'muse-recovery-'));
    const path = join(dir, 'trial.sqlite');
    try {
        let store = await open(path);
        const id = activate(store, 'muse:offline');
        vi.useFakeTimers({ toFake: ['Date'] });
        const { requestId } = store.send(id, 'message', 'hello');
        const first = store.claimMuse(id);
        vi.setSystemTime(Date.now() + 8 * 60_000);
        const marker = store.museSignal(id);
        store.retryMuse(id, requestId);
        expect(store.museSignal(id)).not.toBe(marker);
        expect(store.claimMuse(id)).toEqual(first);
        await destroySqliteDb();
        store = await open(path);
        vi.setSystemTime(Date.now() + 5 * 60_000 - 1);
        expect(store.claimMuse(id)).toBeUndefined();
        vi.setSystemTime(Date.now() + 1);
        expect(store.claimMuse(id)).toEqual(first);
        vi.setSystemTime(Date.now() + 5 * 60_000);
        expect(store.claimMuse(id)).toBeUndefined();
        expect(store.museRecovery(id)?.stalled).toBe(true);
    } finally { await destroySqliteDb(); await rm(dir, { recursive: true, force: true }); }
});

it('rearms only the overdue request, keeps a stable backup marker and protects tool work', async () => {
    const s = await open();
    const id = activate(s, 'muse:retry');
    const other = activate(s, 'dot');
    vi.useFakeTimers();
    const { requestId } = s.send(id, 'first', 'message');
    const marker = s.museSignal(id, true);
    vi.advanceTimersByTime(9 * 60_000 - 1);
    expect(() => s.retryMuse(id, requestId)).toThrow('conflict');
    vi.advanceTimersByTime(1);
    expect(() => s.retryMuse(other, requestId)).toThrow('denied');
    expect(() => s.retryMuse(id, 'wrong')).toThrow('conflict');
    expect(s.museSignal(id, true)).toBe(marker);
    s.retryMuse(id, requestId);
    expect(s.museSignal(id, true)).not.toBe(marker);
    expect(s.museRecovery(id)).toBeUndefined();
    expect(() => s.retryMuse(id, requestId)).toThrow('conflict');
    expect(s.claimMuse(id)?.requestId).toBe(requestId);
    s.agentTools(id, requestId, () => ({ value: true, calls: '[{"state":"pending"}]' }));
    vi.advanceTimersByTime(60 * 60_000);
    expect(s.museRecovery(id)).toBeUndefined();
    expect(s.museSignal(id)).toBeUndefined();
    expect(s.claimMuse(id)).toBeUndefined();
    expect(() => s.retryMuse(id, requestId)).toThrow('conflict');
    s.stop(id, requestId);
    expect(() => s.retryMuse(id, requestId)).toThrow('conflict');
    const next = s.send(id, 'second', 'new');
    vi.advanceTimersByTime(10 * 60_000);
    expect(() => s.retryMuse(id, requestId)).toThrow('conflict');
    expect(s.claimMuse(id)?.requestId).toBe(next.requestId);
    s.revoke(id);
    expect(() => s.retryMuse(id, next.requestId)).toThrow('denied');
});

it('isolates tool state to an active grant and a fetched turn and forgets results on stop', async () => {
    const store = await open();
    const id = activate(store);
    const other = activate(store, 'two');
    const { requestId } = store.send(id, 'first', 'message');
    const read = (a: string, r: string | null) => store.agentTools(a, r, (grants, calls) => ({ value: [grants, calls] }));
    expect(() => read(id, requestId)).toThrow();
    store.read(id);
    store.agentTools(id, null, () => ({ grants: '[1]', value: true }));
    store.agentTools(id, requestId, () => ({ calls: '[2]', value: true }));
    expect(read(id, requestId)).toEqual(['[1]', '[2]']);
    expect(read(other, null)).toEqual(['[]', '[]']);
    expect(() => read(other, requestId)).toThrow();
    expect(() => store.agentTools(id, requestId, () => ({ grants: '[]', value: true }))).toThrow();
    store.agentTools(id, requestId, () => ({ grants: '[3]', calls: '[4]', value: true }));
    expect(read(id, requestId)).toEqual(['[3]', '[4]']);
    store.stop(id, requestId);
    expect(() => read(id, requestId)).toThrow();
    expect(getRawDb().prepare('SELECT * FROM mcp_tool_calls').all()).toHaveLength(0);
    store.revoke(id);
    expect(getRawDb().prepare('SELECT * FROM mcp_agent_tools').all()).toHaveLength(0);
});
