# Research: isolate SQLite first-sync capture from workspace saves

**Draft only.** This proposal adds an isolated lab, not a provider feature.
There is no runtime import, endpoint, configuration, deployment, or schema
change. In particular, the fixture's two-table projection is not the full
provider snapshot contract.

## Hypothesis

Capture the requested workspace from a pinned SQLite WAL read transaction in
a worker process, then materialize the copy into a separate private database.
The source stays writable while the worker copies. A later change still
belongs after the captured watermark, not in the frozen page.

In one local authenticated lab, four first-sync attempts across two large
workspaces ran concurrently with saves in a third. With a single stock
capture at a time, unrelated save latency was **854 ms p95**; with a single
off-process reader lane it was **17 ms p95** (16 writes per arm, 32 checked in
total). The two synthetic workspaces each had more than 15,000 records.
Worker materializations matched their stock capture digests. The worker
was not serving HTTP pages, so these results do not establish candidate
end-to-end first-sync latency. A large uncompressed temporary capture used
127,086,592 bytes on disk. A separate per-record compression trial reduced
that to 77,799,424 bytes but increased fourth-capture p95 from **2.28 s to
7.33 s**; it is not the recommended default.

## Reproduce the correctness check

Run with the repository's Node version, using no installed dependencies:

```sh
node --test scripts/research/snapshot-isolation.test.mjs
```

The synthetic fixture demonstrates the locking control, an unrelated commit
while the worker holds its pinned source view, correct workspace filtering with
reused IDs, exact frozen fields including tombstones, and no visible capture
header or frozen rows when a pinned worker fails before materialization. It
only writes to a fresh temporary directory and cleans it up. There is no wall
clock performance assertion. Neither the lab above nor this fixture proves
interchangeable provider continuation tokens or whole-host crash recovery.

## Required before wiring production traffic

- Enforce a shared temporary-disk budget across active and retained captures,
  with byte and time caps for workers and bounds for WAL retention. Test with
  a constrained volume and multiple processes; release admission on abort.
- Prove that a restart cleans up abandoned files without deleting active
  workers' captures; make completion and retention explicit so partial files
  cannot be served.
- Preserve the existing authorized projection, including notifications and
  unavailable markers, and recheck permissions at publication and every
  continuation. Route tokens must remain workspace-, principal-, and
  history-bound.
- Verify byte and record equivalence, writes during capture, edits and deletes
  after capture, expiry and fallback, and handoff to incremental replay in the
  actual SQLite gateway. Keep the stock capture path until this is qualified.
