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

const recoveryInterval = 15 * 60_000;
// A marker is stable across polls but rotates twice if a worker dies before
// pickup. A fetched turn gets its own recovery window starting at first read.
function wakeRound(row: Pick<Row, 'state' | 'created' | 'read_at' | 'due' | 'attempt'>, now: number) {
    const fetched = row.state === 'fetched';
    const start = fetched ? row.read_at ?? row.created : row.created;
    const round = Math.min(2, Math.floor((now - start) / recoveryInterval));
    if (!fetched) return Math.max(0, round);
    // Before recovery support, fetched turns had no deadline and their
    // attempt count belonged to the original delivery notification.
    if (round <= 0 || (row.due !== null && (now < row.due || round <= row.attempt))) return;
    return round;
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
            return atomic(() => {
                const g = live(id);
                if (g.ready !== 1) return;
                const row = one<Row>("SELECT * FROM mcp_turns LEFT JOIN mcp_reads USING(request) WHERE agent=? AND state IN ('queued','fetched')", id);
                if (!row || (queuedOnly && row.state !== 'queued')) return;
                const now = Date.now();
                const muse = g.binding?.startsWith('muse:');
                if (row.state === 'queued') {
                    run('INSERT INTO mcp_reads(request,read_at) VALUES(?,?)', row.request, now);
                    run(`UPDATE mcp_turns SET state='fetched',changed=?,due=?,attempt=?,
                        alert=CASE WHEN alert='waiting' THEN 'none' ELSE alert END WHERE request=?`,
                    next(id), muse ? now + recoveryInterval : null, muse ? 0 : row.attempt, row.request);
                } else if (muse) {
                    // Only an authenticated pickup advances recovery. A signal
                    // poll cannot hide the message or change its read receipt.
                    const round = wakeRound(row, now);
                    if (round) run('UPDATE mcp_turns SET attempt=?,due=? WHERE request=?',
                        round, now + recoveryInterval, row.request);
                }
                return turn(byRequest(id, row.request));
            });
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
                const rows = db.prepare('SELECT * FROM mcp_turns LEFT JOIN mcp_reads USING(request) WHERE agent=? AND question IS NOT NULL AND ' + order + ' LIMIT 26')
                    .all(id, after || before ? n : g.sequence + 1) as Row[];
                const more = rows.length > 25;
                if (more) rows.pop();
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
        museSignal(id: string) {
            const now = Date.now();
            const row = one<Row>(`SELECT request, state, mcp_turns.created, read_at, due, attempt
                FROM mcp_turns LEFT JOIN mcp_reads USING(request) JOIN mcp_grants g ON g.id=agent
                WHERE agent=? AND state IN ('queued','fetched') AND g.status='active'
                AND g.expires>? AND g.binding LIKE 'muse:%'`, id, now);
            if (!row) return;
            const round = wakeRound(row, now);
            if (round === undefined) return;
            return round ? `${row.request}:${row.state}:${round}` : row.request;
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
