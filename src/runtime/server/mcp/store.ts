import crypto from 'node:crypto';
import { getRawDb, type SqliteRawDatabase } from '../db/kysely';

type Owner = { owner: string; workspace: string };
type Grant = Owner & {
    id: string; name: string; created: number; expires: number; generation: number;
    binding: string | null; challenge: string | null; ready: number; sequence: number; epoch: number;
    status: 'pending' | 'confirm' | 'testing' | 'active' | 'revoked';
};
type Row = {
    request: string; client: string; question: string; position: number; changed: number; created: number;
    read_at: number | null; state: 'queued' | 'fetched' | 'stopped' | 'replied'; stopped: number | null;
    due: number | null; attempt: number;
    answer: string | null; answered: number; receipt: string;
    alert: 'none' | 'waiting' | 'accepted' | 'failed' | 'uncertain';
};
type Alert = { id: string; request: string; attempt: number };
type IssuerRecord = {
    kind: string; id: string; uid: string | null; binding: string | null;
    owner: string | null; payload: string; expires: number;
};

function turn(row: Row) {
    return {
        requestId: row.request, clientId: row.client, text: row.question, order: row.position,
        createdAt: row.created, alert: row.alert, state: row.state,
        ...(row.read_at == null ? {} : { readAt: row.read_at }),
        ...(row.answer === null ? {} : { reply: { text: row.answer, at: row.answered, late: row.stopped !== null } }),
    };
}
function fail(code: string): never { throw new Error(code); }

const unreadInterval = 3 * 60_000;
const replyInterval = 5 * 60_000;
const maxRecoveries = 2;
type Pending = Pick<Row, 'request' | 'state' | 'created' | 'read_at' | 'due' | 'attempt' | 'alert'>;

// Reuse the notification deadline only after the push alert is retired.
// Older fetched turns have no deadline and may still have a push attempt count.
function recovery(row: Pending, now: number) {
    const requestId = row.request;
    if (row.state === 'queued') {
        const start = row.alert === 'none' && row.due !== null ? row.due : row.created;
        const round = Math.max(0, Math.min(maxRecoveries, Math.floor((now - start) / unreadInterval)));
        const stable = start === row.created ? requestId : `${requestId}:retry:${start}`;
        return {
            requestId, delayedAt: start + unreadInterval, retryAt: start + (maxRecoveries + 1) * unreadInterval,
            primary: round ? `${stable}:queued:${round}` : stable, backup: stable,
        };
    }
    const due = row.due ?? (row.read_at ?? row.created) + replyInterval;
    const attempts = row.due === null ? 0 : row.attempt;
    // A detector that was offline for an hour still gets both pickup attempts.
    const available = attempts < maxRecoveries;
    const marker = available && now >= due ? `${requestId}:fetched:${due}` : undefined;
    return {
        requestId, delayedAt: due, retryAt: available ? due + unreadInterval : due,
        primary: marker, backup: marker,
    };
}

// All read/modify/write operations take the SQLite writer lock before reading.
export function createInboxStore(db: SqliteRawDatabase = getRawDb()) {
    const atomic = <T>(fn: () => T) => db.transaction(fn).immediate();
    const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args).changes;
    const one = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as T | undefined;
    const get = (id: string) => one<Grant>('SELECT * FROM mcp_grants WHERE id=?', id);
    const requireGrant = (id: string) => get(id) ?? fail('missing');
    function live(id: string) {
        const g = requireGrant(id);
        if (g.expires <= Date.now()) fail('expired');
        if (g.status !== 'testing' && g.status !== 'active') fail('denied');
        return g;
    }
    function next(id: string) {
        run('UPDATE mcp_grants SET sequence=sequence+1 WHERE id=?', id);
        return requireGrant(id).sequence;
    }
    const lookup = (id: string, client: string) =>
        one<Row>('SELECT * FROM mcp_turns LEFT JOIN mcp_reads USING(request) WHERE agent=? AND client=?', id, client);
    const byRequest = (id: string, request: string) =>
        one<Row>('SELECT * FROM mcp_turns LEFT JOIN mcp_reads USING(request) WHERE agent=? AND request=? AND question IS NOT NULL', id, request) ?? fail('missing');
    function insert(g: Grant, client: string, text: string) {
        const n = next(g.id);
        const request = crypto.randomUUID();
        run(`INSERT INTO mcp_turns(request,agent,client,question,created,position,changed,alert,due)
            VALUES(?,?,?,?,?,?,?,?,?)`, request, g.id, client, text, Date.now(), n, n,
            g.ready === 1 ? 'waiting' : 'none', g.ready === 1 ? Date.now() : null);
        return turn(byRequest(g.id, request));
    }
    function revoke(id: string) {
        run(`UPDATE mcp_grants SET status='revoked',sequence=sequence+1,digest=NULL,challenge=NULL
            WHERE id=? AND status!='revoked'`, id);
        return requireGrant(id);
    }
    function pending(a: Alert) {
        return !!one(`SELECT 1 FROM mcp_turns WHERE agent=? AND request=? AND state='queued'
            AND alert='uncertain' AND attempt=?`, a.id, a.request, a.attempt);
    }
    function musePending(id: string, now: number) {
        // Never start another worker for a turn with tool activity. A lost
        // acknowledgement or a pending approval must not repeat an action.
        const row = one<Pending>(`SELECT t.request,t.state,t.created,read_at,t.due,t.attempt,t.alert
            FROM mcp_turns t LEFT JOIN mcp_reads USING(request) JOIN mcp_grants g ON g.id=t.agent
            WHERE t.agent=? AND t.state IN ('queued','fetched') AND g.status='active'
            AND g.expires>? AND g.binding LIKE 'muse:%'
            AND NOT EXISTS (SELECT 1 FROM mcp_tool_calls c WHERE c.request=t.request)`, id, now);
        return row && recovery(row, now);
    }
    function read(id: string, mode: 'normal' | 'queued' | 'automatic') {
        return atomic(() => {
            const g = live(id);
            if (g.ready !== 1) return;
            const now = Date.now();
            if (mode === 'automatic' && !musePending(id, now)?.primary) return;
            const row = one<Row>("SELECT * FROM mcp_turns LEFT JOIN mcp_reads USING(request) WHERE agent=? AND state IN ('queued','fetched')", id);
            if (!row || (mode === 'queued' && row.state !== 'queued')) return;
            const muse = g.binding?.startsWith('muse:');
            if (row.state === 'queued') {
                run('INSERT INTO mcp_reads(request,read_at) VALUES(?,?)', row.request, now);
                run(`UPDATE mcp_turns SET state='fetched',changed=?,due=?,attempt=?,
                    alert=CASE WHEN alert='waiting' THEN 'none' ELSE alert END WHERE request=?`,
                next(id), muse ? now + replyInterval : null, muse ? 0 : row.attempt, row.request);
            } else if (muse && recovery(row, now).primary) {
                // Count authenticated pickups, never elapsed intervals or signal GETs.
                run('UPDATE mcp_turns SET attempt=?,due=?,changed=? WHERE request=?',
                    row.due === null ? 1 : row.attempt + 1, now + replyInterval, next(id), row.request);
            }
            return turn(byRequest(id, row.request));
        });
    }
    return {
        version: 1 as const, get, revoke, pending,
        // Synchronous compare-and-update. Keep policy and payload formats in the host.
        agentTools<T>(id: string, request: string | null, update: (grants: string, calls: string) =>
            { value: T; grants?: string; calls?: string }): T {
            return atomic(() => {
                if (live(id).status !== 'active') fail('denied');
                if (request !== null && byRequest(id, request).state !== 'fetched') fail('denied');
                const grants = one<{ data: string }>('SELECT data FROM mcp_agent_tools WHERE agent=?', id);
                const calls = request === null ? undefined :
                    one<{ data: string }>('SELECT data FROM mcp_tool_calls WHERE request=?', request);
                const change = update(grants?.data ?? '[]', calls?.data ?? '[]');
                if (change.grants !== undefined) {
                    // A remembered approval commits the permission and completed call together.
                    if (request !== null && change.calls === undefined) fail('denied');
                    run('INSERT OR REPLACE INTO mcp_agent_tools(agent,data) VALUES(?,?)', id, change.grants);
                    if (request === null) run("UPDATE mcp_turns SET changed=? WHERE agent=? AND state='fetched'", next(id), id);
                }
                if (change.calls !== undefined) {
                    if (request === null) fail('denied');
                    run('INSERT OR REPLACE INTO mcp_tool_calls(request,data) VALUES(?,?)', request, change.calls);
                    run('UPDATE mcp_turns SET changed=? WHERE request=?', next(id), request);
                }
                return change.value;
            });
        },
        list({ owner, workspace }: Owner) {
            return db.prepare('SELECT * FROM mcp_grants WHERE owner=? AND workspace=? ORDER BY created DESC')
                .all(owner, workspace) as Grant[];
        },
        bound(binding: string) { return one<Grant>('SELECT * FROM mcp_grants WHERE binding=?', binding); },
        invite({ owner, workspace }: Owner, name: string, digest: string, generation: number) {
            const id = crypto.randomUUID();
            const now = Date.now();
            run(`INSERT INTO mcp_grants(id,owner,workspace,name,digest,generation,created,expires)
                VALUES(?,?,?,?,?,?,?,?)`, id, owner, workspace, name, digest, generation, now, now + 600000);
            return requireGrant(id);
        },
        pair({ owner, workspace }: Owner, digest: string, binding: string, challenge: string, generation: number) {
            return atomic(() => {
                const g = one<Grant>(`SELECT * FROM mcp_grants WHERE owner=? AND workspace=? AND generation=?
                    AND digest=? AND status='pending'`, owner, workspace, generation, digest) ?? fail('invalid');
                if (g.expires <= Date.now()) fail('expired');
                run("UPDATE mcp_grants SET status='confirm',digest=NULL,binding=?,challenge=? WHERE id=?",
                    binding, challenge, g.id);
                return requireGrant(g.id);
            });
        },
        confirm(id: string, challenge: string) {
            return atomic(() => {
                const g = requireGrant(id);
                if (g.expires <= Date.now()) fail('expired');
                if (g.status !== 'confirm' || g.challenge !== challenge) fail('denied');
                run("UPDATE mcp_grants SET status='testing',expires=? WHERE id=?", g.created + (g.binding?.startsWith('muse:') ? 30 : 1) * 86400000, id);
                insert(g, crypto.randomUUID(), challenge);
                return requireGrant(id);
            });
        },
        // A crash after a vault write must still leave a cleanup obligation.
        reserveRoutine(id: string) {
            atomic(() => {
                live(id);
                run('UPDATE mcp_grants SET ready=2 WHERE id=? AND ready=0', id);
            });
        },
        routine(id: string) {
            return atomic(() => {
                const g = live(id);
                run('UPDATE mcp_grants SET ready=1 WHERE id=?', id);
                // Only unattempted notifications can resume on subscription.
                // A failed setup test can also be retried when its routine changes.
                const pending = one<Row>("SELECT alert FROM mcp_turns WHERE agent=? AND state='queued'", id);
                if (pending?.alert === 'none' || (g.status === 'testing' && pending?.alert === 'failed'))
                    run(`UPDATE mcp_turns SET alert='waiting',due=?,changed=?,attempt=CASE WHEN alert='failed' THEN 0 ELSE attempt END
                        WHERE agent=? AND state='queued'`, Date.now(), next(id), id);
                return requireGrant(id);
            });
        },
        cancelSetup(id: string, hasVaultRoutine = false) {
            atomic(() => {
                const g = requireGrant(id);
                if (!['pending', 'confirm', 'testing'].includes(g.status)) fail('conflict');
                revoke(id);
                // A simulated routine may hold an external key. Keep its
                // revoked grant until the caller has removed that key.
                if (hasVaultRoutine) return;
                run('DELETE FROM mcp_turns WHERE agent=?', id);
                run('DELETE FROM mcp_grants WHERE id=?', id);
            });
        },
        send(id: string, client: string, text: string) {
            return atomic(() => {
                const g = live(id);
                if (g.status !== 'active' || g.ready !== 1) fail('denied');
                const old = lookup(id, client);
                if (old) return old.question === text ? turn(old) : fail('conflict');
                if (one("SELECT 1 FROM mcp_turns WHERE agent=? AND state IN ('queued','fetched')", id)) fail('waiting');
                return insert(g, client, text);
            });
        },
        status(id: string, client: string) {
            const row = lookup(id, client);
            return row?.question ? turn(row) : undefined;
        },
        read(id: string, queuedOnly = false) {
            return read(id, queuedOnly ? 'queued' : 'normal');
        },
        claimMuse(id: string) {
            return read(id, 'automatic');
        },
        reply(id: string, request: string, text: string) {
            return this.replyOnce(id, request, text).receipt;
        },
        replyOnce(id: string, request: string, text: string) {
            return atomic(() => {
                const g = live(id);
                const row = byRequest(id, request);
                if (row.answer !== null) return row.answer === text ? { receipt: row.receipt, fresh: false } : fail('conflict');
                if (row.state !== 'fetched' && row.state !== 'stopped') fail('denied');
                if (g.status === 'testing') {
                    if (g.challenge !== text || row.question !== text) fail('denied');
                    run("UPDATE mcp_grants SET status='active',challenge=NULL WHERE id=?", id);
                }
                const receipt = crypto.randomUUID();
                run(`UPDATE mcp_turns SET state='replied',answer=?,answered=?,receipt=?,changed=?
                    WHERE request=? AND answer IS NULL`, text, Date.now(), receipt, next(id), request);
                return { receipt, fresh: row.stopped === null };
            });
        },
        stop(id: string, request: string) {
            return atomic(() => {
                if (requireGrant(id).status !== 'active') fail('denied');
                run(`UPDATE mcp_turns SET state='stopped',stopped=?,changed=?,due=NULL,
                    alert=CASE WHEN alert='waiting' THEN 'none' ELSE alert END
                    WHERE agent=? AND request=? AND state IN ('queued','fetched')`, Date.now(), next(id), id, request);
                return turn(byRequest(id, request));
            });
        },
        erase(id: string) {
            atomic(() => {
                const g = requireGrant(id);
                if (g.status === 'testing') fail('denied');
                if (g.status === 'revoked') {
                    if (g.ready) fail('conflict');
                    run('DELETE FROM mcp_turns WHERE agent=?', id);
                    run('DELETE FROM mcp_grants WHERE id=?', id);
                    return;
                }
                run(`UPDATE mcp_turns SET question=NULL,answer=NULL,receipt=NULL,state='stopped',alert='none',due=NULL
                    WHERE agent=?`, id);
                run('UPDATE mcp_grants SET epoch=epoch+1 WHERE id=?', id);
            });
        },
        page(id: string, after?: string, before?: string) {
            return atomic(() => {
                const g = requireGrant(id);
                const cursor = (n: number) => Buffer.from([id, g.epoch, n].join(':')).toString('base64url');
                const [agent, epoch, pos] = Buffer.from(after ?? before ?? '', 'base64url').toString().split(':');
                const n = Number(pos);
                if ((after || before) && (agent !== id || Number(epoch) !== g.epoch || !Number.isSafeInteger(n) || n < 0 || n > g.sequence))
                    return { turns: [], reset: true, more: false, cursor: cursor(g.sequence) };
                const order = after ? 'changed>? ORDER BY changed' : 'position<? ORDER BY position DESC';
                // Stream rows so a page of large file replies never buffers all 26.
                // Always include the first turn, even when it alone exceeds the budget.
                const batch = db.prepare('SELECT * FROM mcp_turns LEFT JOIN mcp_reads USING(request) WHERE agent=? AND question IS NOT NULL AND ' + order + ' LIMIT 26')
                    .iterate(id, after || before ? n : g.sequence + 1) as IterableIterator<Row>;
                const rows: Row[] = [];
                let size = 0, more = false;
                for (const row of batch) {
                    size += Buffer.byteLength(row.question) + Buffer.byteLength(row.answer ?? '');
                    if (rows.length === 25 || (rows.length > 0 && size > 2 * 1024 * 1024)) {
                        more = true;
                        break;
                    }
                    rows.push(row);
                }
                if (!after) rows.reverse();
                return { turns: rows.map(turn), more: !!after && more,
                    cursor: cursor(after && more ? rows.at(-1)!.changed : g.sequence),
                    ...(!after && more ? { older: cursor(rows[0]!.position) } : {}) };
            });
        },
        claim() {
            return atomic(() => {
                const a = one<Alert>(`SELECT agent AS id,request,attempt+1 AS attempt FROM mcp_turns
                    WHERE alert='waiting' AND due<=? ORDER BY due LIMIT 1`, Date.now());
                if (!a) return;
                // Commit uncertainty before crossing the network. A crash never re-enqueues this row.
                run("UPDATE mcp_turns SET alert='uncertain',due=NULL,attempt=?,changed=? WHERE request=?",
                    a.attempt, next(a.id), a.request);
                return a;
            });
        },
        finish(a: Alert, outcome: 'accepted' | 'failed' | 'uncertain' | 'deferred') {
            atomic(() => {
                if (!pending(a)) return;
                live(a.id);
                if (outcome === 'deferred') {
                    // The subscription disappeared before the POST. A renewal
                    // may already have completed while this claim was in flight.
                    const now = Date.now();
                    const resumed = one("SELECT 1 FROM mcp_issuer WHERE kind='DotEvent' AND id=? AND expires>?", a.id, now);
                    run('UPDATE mcp_turns SET alert=?,due=?,changed=? WHERE request=?',
                        resumed ? 'waiting' : 'none', resumed ? now : null, next(a.id), a.request);
                    return;
                }
                const retry = outcome === 'failed' && a.attempt < 3;
                run('UPDATE mcp_turns SET alert=?,due=?,changed=? WHERE request=?',
                    retry ? 'waiting' : outcome, retry ? Date.now() + 10000 * a.attempt : null, next(a.id), a.request);
            });
        },
        queuedMuse(id: string) {
            return one<{request: string}>("SELECT request FROM mcp_turns WHERE agent=? AND state='queued'", id)?.request;
        },
        museSignal(id: string, backup = false) {
            const pending = musePending(id, Date.now());
            return backup ? pending?.backup : pending?.primary;
        },
        museRecovery(id: string) {
            const now = Date.now();
            const pending = musePending(id, now);
            if (!pending || now < pending.delayedAt) return;
            return { requestId: pending.requestId, stalled: now >= pending.retryAt };
        },
        retryMuse(id: string, request: string) {
            atomic(() => {
                const g = live(id);
                if (g.status !== 'active' || !g.binding?.startsWith('muse:')) fail('denied');
                const now = Date.now();
                const pending = musePending(id, now);
                if (pending?.requestId !== request || now < pending.retryAt) fail('conflict');
                // Restart unread signalling. Restore one pickup only if exhausted.
                // Never requeue the text, reset the first read or resend an alert.
                run(`UPDATE mcp_turns SET changed=?,due=?,alert='none',
                    attempt=CASE WHEN state='queued' OR due IS NULL THEN 0 ELSE min(attempt,?) END
                    WHERE request=? AND agent=?`,
                next(id), now, maxRecoveries - 1, request, id);
            });
        },
        // Rotate both deadlines together. Neither a detector poll nor a stale token can revive access.
        renewMuse(binding: string, owner: string, expires: number, key: string, payload: string) {
            atomic(() => {
                const now = Date.now();
                if (!binding.startsWith('muse:') || expires <= now ||
                    !run(`UPDATE mcp_grants SET expires=? WHERE binding=? AND owner=? AND expires>?
                          AND status IN ('testing','active')`, expires, binding, owner, now) ||
                    !run(`UPDATE mcp_issuer SET expires=?,payload=? WHERE kind='Grant' AND id=?
                          AND binding=? AND owner=? AND expires>?`, expires, payload, key, binding, owner, now))
                    fail('denied');
                run(`UPDATE mcp_issuer SET expires=? WHERE kind='MuseSignal' AND binding=? AND owner=? AND expires>?`,
                    expires, binding, owner, now);
            });
        },
        saveIssuer(r: IssuerRecord) {
            run(`INSERT INTO mcp_issuer(kind,id,uid,binding,owner,payload,expires) VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,expires=excluded.expires,
                binding=excluded.binding,owner=excluded.owner,uid=excluded.uid`,
            r.kind, r.id, r.uid, r.binding, r.owner, r.payload, r.expires);
        },
        findIssuer(kind: string, id: string, byUid = false) {
            return one<{payload: string; consumed: number | null}>(`SELECT payload,consumed FROM mcp_issuer
                WHERE kind=? AND ${byUid ? 'uid' : 'id'}=? AND expires>?`, kind, id, Date.now());
        },
        removeIssuer(kind: string, id: string) { run('DELETE FROM mcp_issuer WHERE kind=? AND id=?', kind, id); },
        consumeIssuer(kind: string, id: string) {
            if (!run('UPDATE mcp_issuer SET consumed=unixepoch() WHERE kind=? AND id=? AND consumed IS NULL', kind, id))
                fail('conflict');
        },
        invalidate(binding: string) {
            atomic(() => {
                run("UPDATE mcp_grants SET status='revoked',sequence=sequence+1 WHERE binding=?", binding);
                run('DELETE FROM mcp_issuer WHERE binding=?', binding);
            });
        },
        maintain(generation: number, cutoff?: number) {
            return atomic(() => {
                run('DELETE FROM mcp_issuer WHERE expires<=?', Date.now());
                run(`UPDATE mcp_grants SET status='revoked',sequence=sequence+1,digest=NULL,challenge=NULL
                    WHERE status!='revoked' AND ((status!='pending' AND expires<=?) OR generation!=?)`, Date.now(), generation);
                if (cutoff !== undefined) {
                    run(`UPDATE mcp_grants SET epoch=epoch+1 WHERE id IN
                        (SELECT agent FROM mcp_turns WHERE created<? AND question IS NOT NULL AND state IN ('replied','stopped'))`, cutoff);
                    run("DELETE FROM mcp_turns WHERE created<? AND state IN ('replied','stopped')", cutoff);
                }
                return db.prepare("SELECT * FROM mcp_grants WHERE status='revoked' AND ready!=0 LIMIT 25").all() as Grant[];
            });
        },
        cleaned(id: string) { run("UPDATE mcp_grants SET ready=0 WHERE id=? AND status='revoked'", id); },
        restore() {
            atomic(() => {
                run("UPDATE mcp_grants SET status='revoked',sequence=sequence+1,digest=NULL,challenge=NULL");
                run('DELETE FROM mcp_issuer');
            });
        },
    };
}
