// Laboratory only. Not imported or packaged by the provider.
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

if (typeof process.send !== 'function') throw new Error('This fixture must be started via IPC');
const [source, target, workspaceId] = process.argv.slice(2);
const sidecar = new DatabaseSync(target);
try {
    sidecar.prepare('ATTACH DATABASE ? AS source').run(pathToFileURL(source).href + '?mode=ro');
    sidecar.exec(`
        CREATE TABLE frozen (
            table_name TEXT NOT NULL, pk TEXT NOT NULL, kind TEXT NOT NULL,
            payload_json TEXT, clock INTEGER NOT NULL, hlc TEXT NOT NULL,
            op_id TEXT NOT NULL, server_deleted_at INTEGER,
            PRIMARY KEY (table_name, pk, kind)
        ) WITHOUT ROWID;
        CREATE TABLE capture (watermark INTEGER NOT NULL);
        BEGIN DEFERRED;
    `);
    const { value: watermark } = sidecar.prepare(
        'SELECT value FROM source.server_version_counter WHERE workspace_id = ?',
    ).get(workspaceId);
    process.send({ phase: 'pinned', watermark });

    // Deterministic barrier: the interoperability check writes while this
    // source view is pinned, rather than depending on a race or sleep.
    const [command] = await once(process, 'message');
    if (command !== 'copy') throw new Error('Unexpected snapshot fixture command');
    sidecar.prepare('INSERT INTO capture VALUES (?)').run(watermark);
    for (const [table, materialized] of [['posts', 's_posts'], ['threads', 's_threads']]) {
        sidecar.prepare(`
            INSERT INTO frozen
            SELECT ?, id, 'row', data_json, clock, hlc, op_id, NULL
            FROM source.${materialized} WHERE workspace_id = ? AND deleted = 0
        `).run(table, workspaceId);
        sidecar.prepare(`
            INSERT INTO frozen
            SELECT ?, pk, 'tombstone', NULL, clock, hlc, op_id, deleted_at
            FROM source.tombstones WHERE workspace_id = ? AND table_name = ?
        `).run(table, workspaceId, table);
    }
    sidecar.exec('COMMIT');
    process.send({ phase: 'complete', watermark });
} finally {
    sidecar.close();
    process.disconnect?.();
}
