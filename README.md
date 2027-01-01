# or3-provider-sqlite

SQLite sync and workspace store provider for OR3 Chat. Provides a lightweight, self-hosted alternative to Convex for SSR cloud mode.

Requires **Node.js 24.22.1 or newer on the 24.x line**, matching OR3 Chat. Development and CI pin **24.24.0** in `.node-version`.

## 0.0.43 release notes

Sync pushes and cursor updates re-read workspace membership inside the transaction that writes, so a member removed or demoted mid-request gets 403 and nothing is stored. Shared rules for ownership, paging and job eligibility now live in one place, with no change in behavior. The migration list is unchanged from 0.0.42.

## Test the inbox with a matching OR3 Chat checkout

For local or CI tests against provider source,
use a provider checkout with migration 042, `agentTools` and Muse recovery support. From the host checkout, adjust the example provider path and run

```sh
bun install --frozen-lockfile
export OR3_PROJECT_SQLITE_SOURCE=../worktrees/or3-agent-tools-sqlite
(cd "$OR3_PROJECT_SQLITE_SOURCE" && bun install --frozen-lockfile && bun run build)
bun run test server/mcp
```

With the same environment and an authenticated `better-sqlite3` sync profile,
`bun run dev` rebuilds the provider. For a local SSR qualification build,
run `bun run build --inbox-sqlite`. Ordinary builds keep the installed package.
Use a disposable database. A database migrated to 042 cannot be reopened
with the older provider. Keep a backup before switching versions.

### Agent tool permissions

Migration `042_agent_tools` adds `mcp_agent_tools` and `mcp_tool_calls`. Existing conversations start with no permissions. The host supplies a synchronous update to `agentTools` under the SQLite writer lock. A call requires a fetched message belonging to the active agent. One device can claim a call. State changes advance the normal chat cursor.

Replying, stopping or erasing removes call data. Revoking the connection also removes its grants. Restore the backup to downgrade.

## Agent inbox

Requires an OR3 host with the agent inbox contract, `server/mcp/store.ts`: [Saluana/or3-chat commit `8b74992cfa3d39e3126fdef3fb5d7159c0707479`](https://github.com/Saluana/or3-chat/commit/8b74992cfa3d39e3126fdef3fb5d7159c0707479) or later. An older host cannot build with this version. Update OR3 and the provider together.

- Adds migration `040_agent_inbox` and the inbox store for cloud agents. The host keeps the feature off by default.
- The tables are additive. Provider versions without the inbox migrations refuse to start on a database that already has migration 040, so going back means restoring the backup taken before the update.

## Release 0.0.31

Requires an OR3 host with the matching sync contracts: [Saluana/or3-chat commit `2f34682144f8cef26f76248cebf2c62f4c1178f8`](https://github.com/Saluana/or3-chat/commit/2f34682144f8cef26f76248cebf2c62f4c1178f8) or a later commit on `or3-cloud` containing those contracts. Upgrade the host and provider together; do not activate this provider on an older host.

- Validates final generic and background writes through the host's `prepareSyncWrite`, preserving atomic row/log writes and replay identity.
- Retains unavailable-record evidence before advancing pull or snapshot coverage, with bounded inspect/export and validated repair at a fresh winning version. Push containment requires `stored-record-v1` so matching clients hold affected intents recoverably while healthy siblings proceed.
- Adds persisted history incarnation `v1` fencing for pull, snapshot, push and ACK, and contiguous-prefix log GC. Recovery decisions run before stored payload reads or decode.
- Adds atomic native migrations and resumable, validated historical migration handling for 034–036 (intent fingerprints, unavailable evidence and history incarnation). Migration 033 guards malformed payloads so their original bytes survive for evidence and repair.

Keep a pre-upgrade database backup. These migrations are forward-only; rollback requires restoring the matching pre-upgrade snapshot. Native SQLite advertises history incarnation; D1 retains its explicit qualification boundary described below.

## What it provides

- **AuthWorkspaceStore** (`sqlite`) — user identity mapping, workspace CRUD, role resolution
- **SyncGatewayAdapter** (`sqlite`) — push/pull sync, consistent materialized snapshot pages, LWW conflict resolution, cursor tracking, and canonical background-generation history on synchronous SQLite runtimes
- **ConnectStore** (`sqlite`) — durable, atomic device enrollment and connected-computer records for OR3 Connect
- **WebhookStore** (`sqlite`) — durable webhook registrations and delivery logs (local, Bun, and Turso runtimes)
- **Admin stores** (`sqlite`) — workspace access/lifecycle, workspace settings, user search, and deployment-admin grants (local, Bun, and Turso runtimes)
- **RateLimitProvider** (`sqlite`) — durable rate-limit counters

OR3 Chat checks SQLite deployment-admin grants against the canonical user on
cached sessions. A granted account can manage settings only for a workspace it
owns; instance administration still requires the super-admin login. D1 does
not provide the deployment-admin grant store.

The access store also implements OR3's optional, read-only customer support reads:
`listCustomers` (keyset-paged by creation time, at most 50 rows, literal
substring search), `getCustomersByIds` and `getCustomerWorkspaces` (owned
workspaces including deleted ones, plus memberships). They never provision rows.
"Last contact" is the latest `device_cursors.updated_at` for the user. Hosts that
predate these reads ignore them.

Sync pushes and cursor updates from a signed-in user re-read workspace membership
inside the transaction that writes, on native SQLite and D1. A member removed or
demoted after the host authorized the request gets 403 and nothing is stored.
Pushes need the owner or editor role; cursors accept viewers. Server jobs without
a session user stay authorized by the host.

SSR-authenticated deployments also activate SQLite when it is selected only by
`OR3_LIMITS_ENABLED=true` and `OR3_LIMITS_STORAGE_PROVIDER=sqlite`, independently
of the account workspace backend.

Canonical storage queries include bounded retained deleted metadata pages and
advertise `retainedStorageMetadata: 'v1'` on native SQLite and D1. Missing sizes in
delete-before-put rows remain unknown; these reads never replay sync history.

Upload quota admission groups unexpired pending authorizations by hash and
reserves atomically on native SQLite and D1. Migration 027 replaces the
metadata-derived charges from migration 026 with persisted, verified consumed
upload receipts. Client-authored file sizes cannot create retained charges.
Trash, logical deletion and receipt replay expiry do not release verified
charges; restoring the same hash does not double-charge it. A larger upload
reserves the difference above its verified retained size.

Pre-receipt files and raw incomplete uploads are outside this verified ledger;
metadata alone cannot prove their physical size. Existing consumed receipts are
retained and reconciled during upgrade. Physical filesystem/S3 GC remains
disabled. The provider advertises `atomicUploadQuota: 'retained-v1'`; configure
`OR3_STORAGE_WORKSPACE_QUOTA_BYTES` to enforce a quota (the default is unlimited).

Migrations 027–028 are forward-only. Keep a pre-upgrade database backup;
rolling back the provider requires restoring that snapshot because the old
adapter expects the previous device-cursor unique key.

`watchVersion` shares one indexed workspace version-counter read every two
seconds per workspace per process across notification listeners. The host can
wake its ordinary sync pull immediately when the counter changes and use a
one-minute safety pull while connected. Last-listener teardown stops the timer;
unsupported notification routes retain normal gateway polling.

Set `OR3_SQLITE_WAKE_RESEARCH=1` (off by default) to bring that read forward to
about 80 ms after a committed sync push. Only the first change after a quiet
two seconds arrives early; under continuous edits changes are still announced
at most once every two seconds, because each one costs every open device a pull
and a cursor update against the host's per-user limits. The wake is in-process
only: Cloudflare D1, other processes and server-side background writes keep the
ordinary two-second read.

Background chat admissions emit the existing thread and user-message create hooks after commit when those rows are newly created. Replayed admissions do not emit them again; hook delivery failures do not fail admission.

## Sync gateway webhooks

Ordinary gateway pushes emit create, update or soft-delete hooks once per newly applied operation ID. Repeated IDs, retries of committed operations and losing writes do not emit again. Chat generation admission emits creates only. This describes gateway hook dispatch, not the delivery retry policy.

The provider bundles its mapping so an existing host does not need a new runtime import. Edit `server/utils/webhooks/sync-hook.ts` in OR3 Chat and run `bun run provider-host-contracts` there to refresh the provider copies. Check parity with `bun run provider-host-contracts:check`.

## Atomic webhook registration quotas

The webhook store advertises `registrationLimit: 'atomic-v1'`. `createWebhook(input, limit)` checks the user/workspace quota (or instance-wide admin quota) in the same immediate transaction as insertion. Independent connections share the limit; exhaustion throws `WEBHOOK_LIMIT_EXCEEDED`. The optional argument leaves non-quota internal calls unchanged. OR3 Chat requires this capability for registration; ship this provider change before integrating the coordinated host change.

## Install

```bash
bun add or3-provider-sqlite
```

Add to your provider module list (e.g. `or3.providers.generated.ts`):

```ts
export default ['or3-provider-sqlite/nuxt'];
```

## Native runtimes and configuration

`better-sqlite3` remains the default, so existing local-file installations do
not need to change. Set `OR3_SQLITE_DRIVER` only when selecting another native
runtime.

| Runtime | `OR3_SQLITE_DRIVER` | Required configuration | Extra install |
|---|---|---|---|
| Local Node (default) | `better-sqlite3` | `OR3_SQLITE_DB_PATH` | `better-sqlite3` |
| Bun | `bun` | `OR3_SQLITE_DB_PATH` | None for sync; uses built-in `bun:sqlite` |
| Turso/libSQL | `turso` | `OR3_SQLITE_TURSO_URL`, `OR3_SQLITE_TURSO_AUTH_TOKEN` | `libsql` |
| Cloudflare D1 | `d1` | `OR3_SQLITE_D1_BINDING` (defaults to `DB`) | None; uses the Worker binding |

### Local Node (existing default)

```bash
OR3_SQLITE_DB_PATH=/data/or3-sync.db
OR3_SQLITE_PRAGMA_JOURNAL_MODE=WAL
OR3_SQLITE_PRAGMA_SYNCHRONOUS=NORMAL
```

### Bun

```bash
OR3_SQLITE_DRIVER=bun
OR3_SQLITE_DB_PATH=/data/or3-sync.db
```

OR3 Chat's source launcher (`bun run dev:ssr`) selects Bun when this provider
uses the Bun driver, including when only the auth workspace store is active.
Use the Bun version pinned in the host's `package.json`. The launcher checks
the built-in driver and required native bindings before Nuxt starts. Run a
built Bun-configured server with `bun .output/server/index.mjs`.

Basic Auth still uses a separate `better-sqlite3` database; its native binding
must also be compatible with Bun. The managed Cloud image uses Node and the
default `better-sqlite3` sync driver.

### Turso/libSQL

```bash
bun add libsql
```

```bash
OR3_SQLITE_DRIVER=turso
OR3_SQLITE_TURSO_URL=libsql://your-database.turso.io
OR3_SQLITE_TURSO_AUTH_TOKEN=your-server-only-token
```

### Cloudflare D1

Run the application in a Cloudflare Worker that already has a D1 binding, then
set its binding name:

```toml
[[d1_databases]]
binding = "DB"
database_name = "or3"
database_id = "your-database-id"
```

```bash
OR3_SQLITE_DRIVER=d1
OR3_SQLITE_D1_BINDING=DB
```

The provider initializes D1 and applies pending migrations on the first Worker
request. Concurrent requests share one attempt. Transient initialization failures
retry on later requests with a delay that increases from 100 ms to 30 seconds.
A failed schema integrity check keeps the instance unavailable until recovery.

For D1, use Workers-compatible auth and storage providers. The local Basic
Auth and filesystem providers depend on Node-native local storage and are not
Workers-compatible. OR3 Connect with D1 throws at startup, persistent webhooks
are not registered (a warning is logged), and server-side admin stores are
registered with all capabilities disabled; the install wizard reports these
boundaries explicitly.

`OR3_SQLITE_PRAGMA_*`, `OR3_SQLITE_ALLOW_IN_MEMORY`, and
`OR3_SQLITE_STRICT` apply only to local-file runtimes. The Turso auth token is
server-only and must not be exposed through public runtime configuration.

| Variable | Default | Notes |
|---|---|---|
| `OR3_SQLITE_PRAGMA_JOURNAL_MODE` | `WAL` | better-sqlite3 and Bun only |
| `OR3_SQLITE_PRAGMA_SYNCHRONOUS` | `NORMAL` | better-sqlite3 and Bun only |
| `OR3_SQLITE_ALLOW_IN_MEMORY` | unset | required to run on `:memory:` outside tests; data is lost on restart |
| `OR3_SQLITE_STRICT` | unset | requires a persistent local file and checks the opened main database |

`OR3_SQLITE_DB_PATH` is required in non-test environments unless
`OR3_SQLITE_ALLOW_IN_MEMORY=true`. Local drivers reject blank or whitespace-padded
paths and unknown journal or synchronous modes. Correct the setting after
checking the existing database location. Turso and D1 ignore local path settings.

OR3 Connect uses the same database with local, Bun, or Turso runtimes:

```bash
OR3_CONNECT_ENABLED=true
OR3_CONNECT_PROVIDER=sqlite
```

## How it works

### Registration

On server startup, the Nitro plugin:

1. Registers `AuthWorkspaceStore` with ID `sqlite`
2. Registers `SyncGatewayAdapter` when SQLite conversation transfer is enabled
3. Registers `ConnectStore` when SQLite Connect persistence is selected
4. Registers `WebhookStore` on runtimes other than D1, and the admin store
   provider (D1 declares server-side admin capabilities unavailable)
5. Registers `RateLimitProvider` with ID `sqlite` and the sync admin adapter
6. Registers a durable `BackgroundJobProvider` with ID `sqlite`, so active chat
   and workflow jobs remain addressable across Nitro HMR/module reloads
7. Initializes the database and runs schema migrations eagerly on local
   runtimes, or on the first Worker request for D1

The HTTP handler waits up to two seconds for initialization. If the database
is still unavailable, it returns HTTP 503 with a retry delay. The readiness
probe checks completed migrations, required tables, sync indexes and the
history singleton. A missing maintenance backlog means the advisory count
could not be read. A reported zero means the count succeeded.

Registration is skipped when `auth.enabled` is `false`, or when SQLite is not
selected for account workspaces, Connect or background jobs. Account workspaces
use `sync.provider` even with `sync.enabled=false`; disabling conversation
transfer does not disable the workspace store. The sync gateway remains
unregistered while transfer is disabled.

Workspace-only account storage requires `or3-provider-sqlite@0.0.12` or later.
Version `0.0.11` skips workspace-store registration when sync, Connect and
background jobs are all disabled, causing Chat to exit before listening.
Upgrade the provider; conversation transfer can remain disabled.

Chat jobs preserve the committed text and reasoning when a worker loses its lease
after a model dispatch. The existing Continue action can extend the saved prefix.
An active worker settles a Stop request after cancelling its upstream reader.
Canonical admission and finalization receipts identify completed requests after
job retention expires. Admission and worker claims enforce per-workspace capacity
alongside the global and per-user limits. Set `OR3_BACKGROUND_MAX_JOBS_PER_WORKSPACE`
in OR3 Chat to change the default of 10.

SQLite background jobs also persist mixed-runtime tool handoffs. Browser-only
calls are atomically claimed and settled in `execution_json`; parked calls are
excluded from worker claims until their browser result makes the job runnable.
Parked handoffs have a separate global and per-user admission cap, so they do
not consume active worker slots or grow without bound.

### Schema

Ordered migrations create and evolve all tables:

- **001_init**: `users`, `auth_accounts`, `workspaces`, `workspace_members`
- **002_sync_tables**: `server_version_counter`, `change_log`, `device_cursors`, `tombstones`, plus materialized entity tables (`s_threads`, `s_messages`, etc.)
- **003–005**: workspace-scoped sync keys, invitations, and admin stores
- **006_sync_snapshots**: winning operation IDs plus immutable snapshot headers/items
- **009_or3_connect**: single-use device authorizations and connected computers
- **017_background_jobs**: durable job status, workflow snapshots, cancellation,
  inactivity timestamps, and worker leases
- **018–020**: durable pre-admission cancellation, reasoning/generation history
  phases, and idempotent canonical generation-write receipts
- **039_background_job_controls** backfills owner-scoped job controls and keeps
  them current with triggers. Stream viewers can poll a revision without
  loading response text or execution data. Lease renewals alone leave it unchanged.

- **040_agent_inbox** adds private grants, turns with alert state, and encrypted OAuth adapter records.
  Only the better-sqlite3 sync provider registers inbox capability v1. Dot trials require explicit host opt-in.
  The host also uses encrypted, grant-bound issuer records for ChatGPT event subscriptions.
  This store also holds encrypted one-time attachment tickets. The host checks the original turn
  and grant before using `consumeIssuer` to claim a download. Renewal replaces the active ticket.
  The issuer expiry sweep and revocation trigger remove those records. Grok remains fixture-only. User deletion removes inbox rows, membership removal revokes access,
  and disconnect keeps history. The host vault owns routine credentials. Include both SQLite and
  the vault in coordinated backups. Message text and sent attachments are readable by the server. OR3 stores compressed images
  and extracted text with the question in the same turn. They share its retention and deletion rules.
  Compatible hosts store up to four reply files totaling 2 MiB with the answer and receipt.
  These files are readable by the server and remain available after disconnect until history is deleted or expires.
  No additional SQLite migration is required.
  Muse grants last 30 days from approval or the last successful refresh. The host uses
  `renewMuse` to advance the live grant, sealed OAuth grant and opt-in signal together.
  `queuedMuse` checks the waiting request without fetching it or renewing access.
  `museSignal` rotates a queued primary marker after three and six minutes. The backup
  marker stays stable while confirming the same unread message. `claimMuse` serializes
  automatic pickups under the writer lock. Each pickup sets a five-minute deadline
  for another attempt. Two automatic recovery pickups are allowed, even after a long outage.
  `museRecovery` reports a delay, then a stall after nine minutes unread, three minutes
  without pickup of a recovery signal, or five minutes after the final pickup.
  `retryMuse` rechecks that stall under the lock and re-signals only the same request.
  It preserves first read time, history and the single answer receipt. A turn with a
  recorded tool call is excluded from recovery. These operations require migration
  042 and reuse the existing notification deadline and attempt fields.
  `cancelSetup` removes an unfinished setup without deleting an active conversation.
  The host uses the existing Muse signal poll time and Dot event subscription for delivery status.
  A check-in does not fetch a message. Reply timestamps come from the saved turn.
  Migration 041 records the first authenticated read per request in `mcp_reads`.
  These records follow turn erasure and deletion. Older messages have no estimated read time.
  `replyOnce` distinguishes new answers from retries and late answers so only a fresh reply
  can hold a worker for a follow-up. Other trial grants expire after 24 hours.
  Restoring a backup with OR3's own tools ends every connection in the same offline step as the
  history reset, and the host removes routine keys the restored database no longer knows. People
  connect their agents again. After any other kind of restore, call the store's `restore()` before
  startup. If the issuer's keys were in the backup, replace those too.
  Stop dispatch with `OR3_MCP_DISPATCH=false` or disable the entire feature with `OR3_MCP_ENABLED=false`
  and restart. Keep the additive tables in place. `OR3_MCP_RETENTION_DAYS` sets a positive age limit
  for settled turns. Otherwise history remains until deletion.

Background-job claims reset text and iteration progress back to the durable
checkpoint when reclaiming an expired lease, matching the memory/Convex recovery
contract. The provider implements `findJobByIdempotencyKey`, which lets the
server cancel an admission before the client has received its job ID.

Additional migrations (007–008, 010–016) evolve device-cursor ownership,
upload intents, and Connect credential/lifecycle hardening and rate limits.

All tables use snake_case aligned with the sync wire format.

Native SQLite migrations commit pending DDL, data changes, and migration ledger
entries atomically. D1 retains its separate nontransactional migration path.
Historical additive steps in 006, 007, 019, and 021 resume only when existing
columns match their expected definitions; 006 also validates existing snapshot
schema. A leftover historical rebuild table stops startup with a recovery error
and preserves the surviving tables for operator inspection. Do not delete those
tables to bypass the error. Migration 033 uses temporary repair indexes for its
legacy tool-operation updates, preserves its deterministic UUID mapping, and
does not rerun when already recorded as complete.

Startup verifies the receipt, workspace version, device owner and tombstone
indexes, including key order and uniqueness. A missing or incompatible index
requires offline investigation. Make and verify a backup, then check for
duplicate keys before planning any repair. Startup never rebuilds a missing
receipt index behind a completed migration ledger.

### Sync semantics

- **Push** validates operations up to 256 KiB, checks receipt IDs, assigns contiguous versions and applies each write against both the row and the tombstone. Only winning deletes start a new retention interval. Native writes borrow the same connection as admin transactions and finish the outer commit before acknowledging, waking subscribers or emitting hooks. A busy connection can return HTTP 503. D1 admission and version allocation share an atomic batch.
- **Pull** reads the retention floor, head, physical change window and bounded page bodies in one statement. A missing physical version, a cursor behind retention or a cursor ahead of the head returns an empty `requiresSnapshot` response with the cursor unchanged. Table and private notification filters apply after coverage checks, so a page can advance even when it returns no visible changes.
- **Snapshot**: captures canonical live rows and current tombstones at one `highWatermark`, then serves immutable, keyset-paginated pages ordered by `(tableName, pk, kind)`. Notification live rows are filtered to the session user. Invalid delete flags retain the original bytes in evidence and produce unavailable markers.
- **Page size**: pull and snapshot responses target at most 1 MiB of serialized JSON, including the envelope, as well as their row limit. A preliminary size scan limits payloads transferred from the database; the database may still read rows to determine their sizes. Oversized records retain their original bytes in durable evidence and produce unavailable markers within the page bounds. Filtered notifications still advance the pull cursor.
- **Cursor**: forward-only tracking per authenticated user and device within a workspace. Migration 028 changes the unique key so accounts sharing a browser device ID cannot claim each other’s acknowledgements. Legacy unowned rows are never adopted and expire through normal cursor GC.
- **Retention safety**: GC is enabled only under the explicit `snapshot-v1` capability. Change-log GC removes only the contiguous version prefix that is both older than retention and acknowledged by every active device, stopping at the first recent or unacknowledged version. It does not certify history already damaged by older GC; that requires a verified recovery boundary.
- **Notifications**: push forces `payload.user_id` to the session user on puts and deletes; foreign notification writes are rejected. Successful deletes remain visible to the owner's other devices while pull/snapshot omit other users' rows.
- **Numeric limits**: terminal background writes reject exhausted clocks, and all version allocations reject unsafe integers and reserve `Number.MAX_SAFE_INTEGER` for the empty-log retention sentinel, returning `VALIDATION_ERROR` on exhaustion. Rejection rolls back the transaction or D1 batch, preserving materialized rows, logs, counters, and generation receipts.
- **Workspace Files/Trash admission**: a client without `workspaceItemCapability: 'v1'` cannot replace or delete a canonical post/project carrying workspace Files/Trash semantics, even if the submitted payload omits those fields. Native write transactions and the D1 atomic batch check canonical state before any operation or version allocation; a rejected batch returns HTTP 426 and leaves sibling writes unchanged.

Snapshot continuations are bound to the capturing user and workspace, including
backup snapshots. Each user retains at most four copies per workspace across
both modes. A newer capture can supersede the oldest chain; expired,
superseded, and pre-upgrade tokens return HTTP 410 and require a fresh capture.
Copies expire after one hour. Native runtimes prune expired copies at startup
and every minute; D1 prunes on requests at most once per minute. Deleting a
snapshot also removes its copied items.
If a D1 snapshot is evicted while a page is being read, that request also returns
HTTP 410 instead of acknowledging a truncated final page.

LWW conflict resolution: incoming wins when `clock` is higher, then when clocks are equal and `hlc` is lexicographically greater, then when `op_id` is greater. Tombstones use the same `(clock, hlc, op_id)` tuple. LWW losers return `applied: false` with the current winner as either `{ kind: 'put', payload, revision }` or `{ kind: 'delete', revision, serverDeletedAt? }`. Idempotent `op_id` retries return `replayed: true` and, if superseded, the current winner. A replay does not allocate another server version.

Push callers advertising `historyIncarnationCapability: 'incarnation-v1'`
receive the winning value once in `winner`. Older callers retain the legacy
`payload` field on a new losing write. Split a batch that receives HTTP 413
and retry with the original operation IDs. Responses are bounded at 2 MiB.
A D1 batch can already have committed when its result exceeds the budget,
so preserving those IDs lets the next request reconcile the receipts.

Local, Bun, and Turso runtimes use `BEGIN IMMEDIATE` transactions. D1 uses its
native atomic batch API for grouped writes.

Canonical background generation history is advertised by the local, Bun, and
Turso adapters. It writes admission rows, contiguous change-log versions,
materialized state, and the receipt in one transaction, then commits a terminal
snapshot only if its generation still owns the assistant row. D1 does not
advertise this versioned capability, so background chat admission fails before
model execution there; ordinary sync and other D1 features are unchanged.

### Workspace store

Migration 037 adds a nonunique index on `workspace_members.user_id`. Workspace lists and default-workspace recovery can look up an individual user's memberships directly. Rolling back migration 037 removes the index and preserves membership rows.

- `getOrCreateUser` — maps `(provider, provider_user_id)` to internal user (idempotent). Native SQLite and D1 return `createdUser: true` only to the request whose candidate ID won the identity write. The host uses this result to avoid duplicate signup events.
- `getOrCreateDefaultWorkspace` returns the active workspace when its membership is valid. It repairs a stale selection using the earliest live membership and creates a personal workspace on first login. Simultaneous first requests recheck membership in the same atomic write and return the selected workspace.
- Full workspace CRUD with role-based access checks

## Backup

Workspace archives use `backupSnapshot` to include retained Trash file metadata
and originals. Normal sync snapshots continue to emit tombstones. Archive pages
share a frozen SQLite/D1 transaction snapshot and reject tokens from another
snapshot mode. Backup reads do not remove originals or unfinished uploads.

A file delete inserted before any metadata put has a server-authored
placeholder. An archive can include just its tombstone when no retained
storage, upload or generation record exists for that workspace and hash.
Ambiguous legacy `{}` rows, damaged metadata and missing retained originals
still block a complete archive and require recovery.

For local-file and Bun runtimes, everything lives in a single SQLite file:

```bash
# While the app is running (WAL mode supports this)
sqlite3 /data/or3-sync.db ".backup /backup/or3-sync-$(date +%s).db"
```

Use Turso or Cloudflare's own backup/export facilities for their managed
databases.

## Development

```bash
bun install
bun run test        # run unit tests
bun run build       # build the provider and its declarations
bun run type-check:standalone  # isolated provider types
bun run type-check  # full types with a prepared sibling host
```

The full type check uses generated runtime configuration declarations from
`../or3-chat/.nuxt/types/runtime-config.d.ts`. Run `bun run nuxt prepare` in
the sibling checkout first. Standalone checks and tests use local fixtures.

The normal test suite uses a hash-verified snapshot of a reviewed, committed
host revision; see [its provenance](test/fixtures/host-next.README.md).
`bun run test:host-integration` reruns the
same background-job, canonical-history and registration cases against a prepared
sibling `../or3-chat` at the exact reviewed source tree. It fails on missing or
mismatched source rather than falling back to fixtures. See the
[fixture provenance and prerequisites](test/fixtures/host-next.README.md).

`OR3_PROJECT_HOST_ROOT=/path/to/or3-chat bun run type-check:host-contract`
checks provider server code against that prepared host's actual contracts and
generated Nuxt server declarations. This is stronger than the standalone release
shim check; it does not establish that either checkout is a released artifact.

## Compatibility

- Works with multiple auth providers (`basic-auth`, `clerk`, or custom)
- Replaces `or3-provider-convex` for sync + workspace store functionality
- Provides OR3 Connect persistence without Convex for local, Bun, and Turso runtimes
- Does NOT provide storage — pair with `or3-provider-fs` for file storage

### Known differences vs Convex

- Single-process SQLite vs distributed Convex backend
- Gateway version notifications use a shared counter poll; no native reactive SQLite subscription
- Migrations run on boot, or on the first Worker request for D1; schema changes require restart

## Admin maintenance

**Operations → Maintenance** labels the history tools **Clear old sync history**
(`sync.gc-change-log`) and **Clear old deletion history** (`sync.gc-tombstones`).
Descriptions explain the retention period and active-device requirements without
internal terminology. They wrap fully on narrow screens. These tools preserve
current chats and files; they do not empty Trash or remove stored files.

## Troubleshooting

- **`OR3_SQLITE_DB_PATH is required in non-test environments`** — set a file
  path, or pass `OR3_SQLITE_ALLOW_IN_MEMORY=true` only for ephemeral storage.
- **`OR3_SQLITE_STRICT=true forbids in-memory SQLite`** — the two settings
  cannot be combined; set `OR3_SQLITE_DB_PATH`.
- **`Unsupported OR3_SQLITE_DRIVER value`** — use `better-sqlite3`, `bun`,
  `turso`, or `d1`.
- **`Unable to load better-sqlite3`** — install `better-sqlite3`, or select
  another driver via `OR3_SQLITE_DRIVER`.
- **`OR3_SQLITE_TURSO_URL` / `OR3_SQLITE_TURSO_AUTH_TOKEN` required** — both
  must be set when `OR3_SQLITE_DRIVER=turso`, and `libsql` must be installed.
- **`Cloudflare D1 binding "…" was not found`** — set `OR3_SQLITE_D1_BINDING`
  to the binding name declared in your Worker's `wrangler.jsonc`.
- **`Cloudflare D1 supports Auth and Sync, but OR3 Connect still requires a
  synchronous SQLite runtime`** — Connect is unavailable with D1; set
  `OR3_CONNECT_ENABLED=false` or switch to better-sqlite3, Bun, or Turso.
- **`OR3_SQLITE_DRIVER=bun requires Bun`** — the Bun driver only runs under
  the Bun runtime with its built-in `bun:sqlite`.

### Atomic workspace settings

The workspace settings store implements `compareAndSet(workspaceId, key, expectedValue, nextValue)` atomically. A `null` expected value means the key must be absent; a conflict returns `false` without overwriting it. The host uses this for concurrent plugin setup saves, bulk plugin enablement and permission review, and persistent AI spend reservations. A provider without this operation cannot safely run a bulk plugin rollout. A slow plugin write may outlive the HTTP response: the host reports pending after eight seconds and keeps the plugin lock until the atomic operation settles.


### Testing local changes in OR3 Chat

With this repository beside `or3-chat`, run `bun install` here once, then
`bun run dev:ssr` from Chat. Chat's dev wrapper rebuilds the local provider and
prints its selected path; restart it after provider edits. Missing repositories
or failed builds fall back to installed packages with a warning.
`OR3_LOCAL_PROVIDERS=false` disables local selection. Production builds use the
installed package, so local development does not publish these changes.

Manual runs of **Publish npm package** qualify the selected revision. To
publish the qualified tarball, push a `v<version>` tag matching `package.json`.

### Canonical compaction history reader (unreleased)

`canonicalChatHistory: 'v1'` and `readChatHistory` read current `s_threads`/`s_messages`, with explicit workspace membership (owner/editor/viewer), bounded by-ID queries and canonical `(index, order_key, id)` keyset pages. Migration 022 adds transactional per-thread revision triggers. Migration 023 matches the index to legacy missing-order-key normalization and preserves the existing orphan-row cleanup lifecycle; revision bookkeeping does not add a foreign key to otherwise independent sync rows. Current-chat tool result writes do not invalidate ancestor search cursors. The reader never consults retained sync logs. D1 omits the capability.

The additive local qualification command is `bun run build` followed by `bunx vitest run --config vitest.canonical-history.config.ts`. It checks committed current host contract bytes without replacing the older pinned fixture. The current-host lane passes 119 cases across three files, including the real gateway owner and source-built artifact reads after change-log deletion, legacy tie paging in both directions, bounded queries, revision changes, cancellation, revoked membership and an index plan without a temporary sort. These checks do not qualify a deployed rollout, second-client/background reconciliation or released pins. This compaction capability is not yet included in a published package.

The canonical-history qualification lane defaults to a sibling `../or3-chat` checkout. For an isolated host worktree, set `OR3_CANONICAL_HOST_ROOT=/absolute/path/to/or3-chat` before the command. Install the host dependencies too; the two-client fixture resolves its IndexedDB test dependency from that checkout. Its contract-byte checks fail closed on uncommitted changes; this does not replace the pinned host fixture or certify deployed/released provider behavior.

## Workspace Files and Trash admission

Persistent Projects uses this same capability for opaque `or3:project-settings`, `or3:project-memory`, and `or3:project-source` posts. Preserve their JSON, metadata, and every original/extraction `file_hashes` reference. The project-aware canonical reader resolves `threads.project_id` or a single legacy membership in its authorized SQLite snapshot, returning `project_ownership: resolved | conflict`. String entries and JSON-encoded membership arrays remain supported; chat IDs are trimmed and entry kinds ignore case and surrounding whitespace, matching the host's legacy normalization. Malformed or ambiguous memberships do not grant server execution. Hosts without this result must refuse project-sensitive server admission rather than infer ownership from the visible UI.

Explicit ownership requires a live project in the same workspace. A missing or deleted project releases the chat even if a concurrent thread write retained its former pointer; legacy folders do not override that explicit release. Canonical reads leave the persisted pointer untouched.

Malformed or oversized
legacy project membership returns `status: 'scope_incomplete'` rather than
assuming the chat is unowned. Explicit ownership and independent message reads
remain usable. Legacy membership reads fetch one size-bounded project payload
at a time through composite-key seeks; they still scan workspace projects and
do not claim indexed membership lookup. Deleted message placeholders use their authoritative column
identity/revision and do not fail a batch of sibling canonical reads.

Current hosts refuse server tools and workflows when the reader cannot return
resolved canonical ownership. Older providers require an upgrade even for chats
with no explicit project pointer, because legacy folder membership may own them.

Version 0.0.15 declares `projectOwnership: 'v1'` on the native canonical-history adapter. D1 does not advertise this contract. Projects qualification: `OR3_PROJECT_HOST_ROOT=/absolute/path/to/or3-chat bun x vitest run src/runtime/__tests__/sqlite-sync-gateway-adapter.test.ts`. This explicit lane uses the host's canonical-reader query contract while retaining the pinned standalone fixture for existing contracts. Qualify the published exact version with the disposable host cloud journey.

Native synchronous adapters advertise workspace-item capability v1. Canonical
posts/projects with catalog, logical Trash, or file-membership semantics require
a current writer even when the incoming update omits those fields. Admission is
checked inside the same write transaction, before versions or changes are
allocated. Canonical retained post references include logically trashed catalog
entries/documents and checkpoints. D1 does not advertise this transactional
capability.

This source change is a provider publication dependency for the host feature.
Rebuild the provider before testing a file-linked host; follow the existing OR3
release/update workflow separately. Local qualification does not authorize
publication or a production migration. Files cloud exposure remains gated until
the supported profile is qualified.

## Instance signup invitations

The updated host distinguishes signup invites from existing team invites. Signup invites create a private workspace for the recipient. A team invite also grants the chosen role in the shared workspace. When someone joins from a link or registration form, their first chat opens in their private workspace. They can select the joined team from the workspace switcher. This requires the updated host and rebuilt provider artifacts, rather than the existing published release alone.

Native SQLite implements five optional AuthWorkspaceStore methods with one additive signup_invites migration and one immediate acceptance transaction. User, identity mapping, recipient-only workspace membership, active pointer, and acceptance receipt commit together. Replay performs no provisioning writes. D1 deliberately does not advertise these methods. Dates are milliseconds; history pages contain at most 100 rows without hashes, with 90-day terminal retention and cleanup capped at 100 records per create/list call.

### Short signup codes

New signup invitations use eight random characters (shown as `K7MP-4X9Q`) and retain clickable invite links. Lowercase, spaces, and an optional dash are accepted. The host hashes codes with HMAC using `OR3_AUTH_INVITE_TOKEN_SECRET`, shares a 20/minute/IP lookup limit across invitation entry points, and preserves email binding, expiry, revocation, and atomic single use. Previously issued signed links remain supported. Codes and hashes are omitted from invitation history.

`findSignupInviteByTokenHash` resolves pending proofs through the existing unique `token_hash` index and returns only ID, email, and expiry to the host. No new migration is required. D1 continues to omit signup invitation capabilities.

## Dashboard restart drain accounting

The background provider implements `getShutdownBlockerCount`: streaming jobs
(including browser-tool handoffs and workflows), pending admission and terminal
history delivery prevent replacement. Database failures propagate so the host
cancels preparation and restores admission rather than treating failure as idle.
An additive covering index migration keeps counts off stored response bodies.

A host that tracks in-flight workers and reconciliation can opt into
`getShutdownBlockerCount({ allowPersistedDelegation: true })`. Native SQLite then
allows saved delegation waits and terminal delegation delivery to remain pending
across restart when there is no live or indeterminate worker lease. Active model
jobs still block. This read-only count changes no retention, authorization,
recovery or replay rules: inaccessible or damaged evidence stays preserved.
D1 and callers that omit the option retain the conservative count. This support
ships in 0.0.26 and requires a matching host update.

Admin workspace summaries, workspace details, and deployment-admin lists expose `createdAt` in Unix milliseconds for the host UI. SQLite continues to store the underlying creation timestamps in Unix seconds; no data migration is needed.

## Dormant immutable-generation foundation (unreleased)

Migration 030 adds generation records, current-hash heads, and canonical write barriers after the released migrations. Normal transfer routes do not create these records. Cleanup is disabled by default; the Linux adapter can expose the coordinator through the explicit opt-in described below. See [protocol invariants and activation blockers](docs/storage-generations.md).

Migrations 030–032 resume safely after interrupted startup and reject incompatible preexisting schema objects. Released migration 029 remains unchanged.

Tool-result retention writes deterministic UUID operation IDs so both incremental
pull and snapshot bootstrap remain valid. Migration 033 repairs legacy
`background-tool:<sha256>` IDs in the change log, canonical KV, tombstones and
captured snapshot pages, including embedded payload IDs. It preserves content,
clocks, server versions and cursors; replay allocates no duplicate versions.
With the updated host, every nonempty tool result uses immutable KV chunks and
bounded transcript references instead of consuming the assistant response budget.
Full results remain available after sync/reload and for model replay. The existing
256 KiB per-result limit remains in force. D1 background retention remains unsupported.

Migration 031 adds the upload ledger and restore tickets. Normal generation transfer routes remain unregistered. See [upload, restore, and recovery invariants](docs/storage-generation-uploads.md).

Background history admission and finalization failures expose structured codes for validation, authorization, conflicts, and supersession. Transient SQLite failures retain their original errors for retry.

`completeAdmissionHistoryPhase` uses an owner-scoped update and read, advancing streaming jobs to `ready` and already-terminal jobs directly to `finalization_pending`. `getPendingHistoryJobs` repairs legacy terminal `ready` jobs with canonical history to `finalization_pending`, transitions legacy canonical rows missing `syncProviderId` to a retained `blocked` state, and rejects new canonical job creation without `syncProviderId`. Cleanup retains pending and blocked canonical history rows until committed or superseded while deleting expired non-canonical rows (including explicit JSON `null` history).

`deferHistoryRetry` delays failed history delivery by at least 15 seconds without shortening longer existing retry deadlines (such as the 30-second delegation retry policy). Pending scans order eligible work by effective eligibility time (`started_at` for untried work, `delegation_history_retry_at` for due retries) with deterministic tie-breakers so neither failing jobs nor sustained fresh arrivals starve other workspaces.

The dormant generation coordinator now exposes `retainedGenerationQuotaVersion: 1`.
It charges allocations and Trash through the existing retained ledger and only
releases enrolled-object charges after confirmed removal acknowledgement. Restores
reuse their retained charge; replacement waits for confirmed deletion. Legacy
retained objects cannot be implicitly adopted. This adds no schema migration,
registration or production cleanup activation.

### Admin diagnostics and managed-generation inspection

The optional customer-read store includes bounded completed-sync observations
(migration `032_sync_observations`): last successful gateway operation and latest
classified failure per user/workspace. These observations contain no sync payload,
are independent of cursor contact, and cannot invalidate an accepted sync write.
The SQLite admin adapter's explicit health probe verifies a canonical database
read; configuration/enablement alone is not a health result.

The dormant generation coordinator also exposes `inspectCandidates` to trusted
server callers. It pages at most 100 exact enrolled generations per workspace,
uses the same bounded eligibility proof as claims, and changes no generation or
accounting state. Estimates describe logical managed bytes, not reclaimed disk
blocks. Mutable legacy storage is excluded. This read does not register deletion,
HTTP upload, restore, cleanup automation or a production capability. Installed
Linux filesystem and independent S3 backup/crash lifecycle gates remain required
before activation.

### Opt-in enrolled-generation cleanup

On Linux, the SQLite/filesystem pairing exposes managed-generation cleanup only when `OR3_STORAGE_FS_CLEANUP_NAMESPACE_ID` names the existing filesystem namespace UUID and SQLite runs with `OR3_SQLITE_PRAGMA_SYNCHRONOUS=FULL` (or `EXTRA`). The namespace must already have been provisioned by the generation protocol; this setting neither provisions it nor enrolls legacy files. It does not change normal upload/download routing. Leave the namespace setting unset to keep cleanup unavailable. D1 and other unsupported drivers remain unavailable.

Manual admin cleanup rechecks canonical eligibility and uses the installed filesystem remover. Optional `OR3_STORAGE_RETENTION_WORKSPACES` selects explicit workspace IDs for the same audited primitive, with seven-day retention and at most 25 examined generations per hourly turn. Changing these environment settings requires a managed restart. Defaults remain disabled. Use the repaired managed backup/restore path for enrolled data; raw file copying is not a supported restore.

### Unavailable sync records (matched host contract v1)

This provider requires the host's `shared/sync/prepare-sync-write` contract. New generic and background writes validate their final payload and stamp before database mutation. Native writers use their existing immediate transaction; D1 prepares immutable values before its atomic batch and asserts allocation/repair preconditions inside that batch. Row and log use the same normalized value. Migration 034 retains the original generic intent fingerprint so normalization does not change replay identity; existing 0.0.30 log receipts still compare their original intent. Delete metadata and historical background envelopes keep their exact receipt identity. Legacy messages without order_key validate using the revision HLC without changing their wire payloads. Reader-valid historical payloads may contain older redundant revision fields; reads preserve those bytes and clients install the authoritative envelope revision. New writes still require consistent revision metadata. The existing generic log-GC replay horizon is unchanged.

Migration 035 stores original unavailable bytes and metadata independently of logs and snapshots. Pull and snapshot pages classify each record, retain evidence before emitting `unavailable`, and account entries and markers together within the existing 1 MiB/1,000-entry limits. The payload transfer ceiling is 256 KiB per row, including the first row; larger evidence is copied within SQL. Stored revision metadata is measured before transfer and bounded by the 1 MiB page ceiling, including corrupt text in numeric columns; oversized revisions stay in SQL evidence. Backup capture also preserves pre-transformation file bytes for evidence. Unknown notification owners are retained privately and never emitted as keys or markers. Untrustworthy ordering, identities or server versions fail coverage. Storage failures fail the request. The provider advertises `unavailableRecords: 'v1'`; deploy with the matching host's browser capability gate before enabling it for clients.

Snapshot ordering and continuation use component-wise UTF-8 BINARY tuples, preserving NUL, supplementary and CJK keys. Native and D1 accept the shared 65,536-character token ceiling. Identifiers that cannot round-trip through UTF-8 are rejected rather than renamed.

The existing authorized provider-admin action endpoint supports these workspace-scoped actions:

- `sync.evidence-inspect`: `{ after?: string }` uses an indexed workspace/ID continuation to return at most 50 metadata records and a `next` ID. Oversized locator/revision display fields are null; original metadata remains available by export.
- `sync.evidence-export`: `{ id, offset?: number }` returns original payload and metadata as `payloadHex`/`metadataHex` chunks of 32,768 bytes. Decode hex and concatenate each field separately at offsets 0, 32768, … until `totalBytes` is covered. Oversized originals are never loaded whole into JavaScript.
- `sync.evidence-revalidate`: `{ id }` checks the retained entry against the current reader contract without mutating its original bytes.
- `sync.evidence-repair`: `{ id, historyIncarnation, payload, operation?: 'put'|'delete' }` requires an explicit valid replacement. It publishes a fresh UUID, winning clock and server version using the normal writer transaction and atomically records the resolution. Changed canonical revisions are marked superseded; exhausted/untrustworthy clocks require explicit offline recovery, with original evidence retained. Current orphan tombstones can be repaired through the same transaction, with an assertion that no materialized winner appeared concurrently. Repair never replays obsolete evidence over a newer winner.

Provider contract regressions run with `bun run test src/runtime/__tests__/sqlite-sync-hardening.test.ts`. Set `OR3_PROJECT_HOST_ROOT` to test live matched host sources with the ordinary provider config. The separate `test:host-integration` lane enforces the release's exact pinned host commit and fixture bytes, recorded in `test/fixtures/host-next.json`; it must be qualified independently. The checked-in `test/fixtures/sync-v1/provenance.json` records the exact reviewed sync-contract bytes used by standalone tests and typechecking.

### History incarnation (matched host contract v1)

Migration 036 initializes one persisted `sync_history` UUID per database and atomically clears pre-contract snapshot sessions/items and device ACKs. Committed migration retries, normal startup, restart, backup capture and GC preserve that identity. A migrated database with a missing or invalid singleton fails closed and requires offline recovery.

The internal `backupSnapshot` API allows server workspace exports to omit the initial incarnation: it discovers history on the first page and binds continuations to the incarnation in that page's token. A stale continuation is rejected after replacement; browser `snapshot` calls still require an explicit incarnation field.

A legacy host that omits both incarnation and recognized request capability receives structured HTTP 426 `OR3_SYNC_UPDATE_REQUIRED` from pull/snapshot/push/ACK, before history dispatch. Upgrade the matching host and client together; the provider never substitutes the current history for a legacy write. A capable request missing the required field still returns 400. The old host's empty/all-invalid push shortcut and event transport remain host-owned and cannot provide the complete new protocol; independent provider-only rollout is not qualified.

Native SQLite advertises `historyIncarnation: 'v1'`. The matching host requires browser `historyIncarnationCapability: 'incarnation-v1'` on all five HTTP endpoints, including empty pushes and ACKs; older browsers receive 426. Provider requests carry the expected `historyIncarnation` outside operations/fingerprints. Successful pull, snapshot and push responses carry the bound identity; ACK success is assembled by the host after the provider transaction. Push and ACK reject stale/null identity with structured 409 `OR3_SYNC_HISTORY_CHANGED` before receipts, allocation, writes or timestamp refresh, rechecking inside the transaction. Missing/malformed fields return 400. Pull accepts explicit null discovery and returns an empty snapshot-required recovery envelope for null/mismatch before decoding history, regardless of numeric cursor/head. Snapshot permits null only for an initial page; continuations bind identity, and old tokens return 409 even if presented with the new request identity. Same-history absent/expired sessions retain 410. Watcher hints carry `{historyIncarnation, version}` and close on a changed identity before comparing numeric heads.

The managed image uses the target-owned `/app/scripts/docker/sync-history-reset.mjs` helper with exact qualified migration history. This is the sole production reset owner; its caller must stop/fence all writers and connections, prevent restart, and durably journal a fresh UUID outside replaced data **before each extraction attempt**. One immediate SQLite transaction replaces the singleton and deletes all snapshot items/headers and device ACKs; verification precedes startup. A stopped-candidate reconciliation may repeat the same UUID; re-extraction, repeated restore, rollback or safety-snapshot restoration needs a new UUID. Never invoke rotation on startup/update/GC. The helper never edits canonical rows, tombstones, log, counters or unavailable evidence; retention remains `MIN(log version)` or `head+1`, without a cross-history floor. The host Cloud CLI owns external journaling, capability preflight, safety backup retention and startup gates.

New unavailable evidence deduplicates by `[incarnation, originalRevision]` with provenance in metadata. Legacy evidence remains unknown-origin and exportable. Rotation never resolves evidence. Repair requires both the supplied current identity and the evidence provenance to match; an old reference cannot publish or mark evidence superseded in a new history. D1 implements the runtime fences and passes the SQLite-backed D1 regression lane, but deliberately does **not** advertise history incarnation until its remote/offline lifecycle is separately qualified. Image profile/publication qualification, real managed lifecycle and browser-held-intent acceptance remain integration gates; this source change performs no release or deployment.

Run `bun run test src/runtime/__tests__/sqlite-sync-incarnation.test.ts` for provider P0-5 regressions, and the ordinary full suite plus `type-check:host-contract` with `OR3_PROJECT_HOST_ROOT` pointing to the matched host. Standalone sync fixture provenance includes the exact H5 working-tree bytes and hashes; the delegation fixture is refreshed from the release's pinned host commit.

### Push stored-record containment (`stored-record-v1`)

A matched client advertises `storedRecordCapability: 'stored-record-v1'` on push. An unreadable stored receipt, losing winner, missing replay winner or notification owner yields only that operation's `STORED_RECORD_UNAVAILABLE` failure, with `evidenceRef` and a bounded fixed `error` reason. The matching host must hold the exact intent recoverably, retain its evidence link and settle healthy siblings without retrying or counting an outage. Existing `unavailable-v1` is insufficient: older clients already send it without supporting push holds. An affected batch without the new capability receives structured HTTP 426 `OR3_SYNC_UPDATE_REQUIRED` / `requiredCapability: 'stored-record-v1'`.

Stored payload/fingerprint/revision reads are bounded in SQL. Original bad bytes stay in `sync_unavailable_records` independently of source GC; a separate `source='push'` entry retains each rejected intent and its evidence link. Operations rejected during preflight consume no version or receipt. A hold never invents a replacement UUID or reports a successful replay; a D1 fault discovered after its atomic commit retains the uncertain committed intent for recovery. A valid winning write may replace an unreadable older payload only after preserving its original bytes. Database/evidence storage failures remain request failures. Inspect/export uses the existing `sync.evidence-*` admin actions; rejected intent is exportable, and repair must target the original stored evidence rather than replaying an intent entry. The committed sync fixture records the explicit S4 additive contract delta and original source hashes; live-host qualification uses the host's actual shared contract.

### Local migration capacity measurement

A disposable native SQLite qualification on macOS arm64 used 1,000,000 log rows, 200,000 canonical KV rows and 200,000 snapshot items (256-character values; 1% exact legacy tool IDs). Historical schema structure was independently checked against published 0.0.30 source. Seed WAL was checkpointed; ordinary WAL/autocheckpoint settings were retained. External 5 ms sampling measured each candidate's logical files:

| Starting ledger | Pending migrations | Elapsed | Peak WAL | Peak DB + WAL + SHM + journal |
| --- | --- | ---: | ---: | ---: |
| 032 | 033–036 | 1.586 s | 180.18 MiB | 1,064.54 MiB |
| 033 | 034–036 | 0.528 s | 72.44 MiB | 956.80 MiB |

Both runs retained every log/canonical row, finished ledger 36 and invalidated the snapshot items. These sampled local measurements do not qualify production hardware, physical allocated space or remote D1 limits; plan additional space for source/rollback backups. Migration 033 preserves malformed payload bytes for subsequent unavailable-record handling and retains its original deterministic UUID mapping and ledger no-rerun behavior.

### Files and Projects folders

On OR3 Chat hosts that support Files and Projects folders, this provider syncs folder names and item locations as ordinary workspace KV records.

## Workspace signup templates

The provider stores private template publication and setup records for OR3 workspace signup templates. OR3 Chat also uses this store for the site default selected under **Admin → Workspaces** and for each new workspace’s pending setup. The host checks the approved publication revision and sharing status before assigning a copy. The current owner can resume setup using the same workspace assignment and lease. Initial settings use the provider’s atomic compare-and-set to preserve existing choices on retry.

## Linked document previews

Compatible hosts can request a read-only preview during first sync. SQLite checks current membership, workspace and document visibility in the point read. It returns up to 900 characters of paragraph and heading text. Trashed documents, oversized rows, and documents without supported text use the normal sync flow.

### Local dependency maintenance

Use the pinned Bun version and `bun install --frozen-lockfile`. The development
toolchain overrides `tar` to 8.1.12 for security fixes. The prepare script
applies a compatibility patch to `@mapbox/node-pre-gyp` 2.0.3 for promise-based
archive creation and stream extraction. Keep the override, patch and prepare
step together until the upstream dependency supports a patched tar release.
After changing them, verify a clean install, build, tests and a packed install
in OR3 Chat. The host manages its own transitive dependency fixes.
