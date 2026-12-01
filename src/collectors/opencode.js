'use strict';

// OpenCode collector — reads assistant messages from the OpenCode sqlite
// database (~/.local/share/opencode/opencode.db) via node:sqlite (Node 22+).
// Message `data` JSON carries modelID/providerID and a tokens object:
//   { input, output, reasoning, cache: { read, write } }

const fs = require('fs');
const os = require('os');
const path = require('path');

const NAME = 'opencode';
const DB = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');

// Hostile-input bounds: rows per sync pass (the rest is picked up next sync,
// lastTime advances monotonically) and bytes per message row.
const MAX_ROWS_PER_PASS = 20000;
const MAX_ROW_BYTES = 1024 * 1024;

function toRecord(row) {
    const d = JSON.parse(row.data);
    if (!d || typeof d !== 'object' || d.role !== 'assistant' || !d.tokens || typeof d.tokens !== 'object') return null;
    const t = d.tokens;
    const cache = t.cache && typeof t.cache === 'object' ? t.cache : {};
    const ms = (d.time && (d.time.completed || d.time.created)) || row.time_created;
    let when = typeof ms === 'number' ? new Date(ms) : null;
    if (!when || !Number.isFinite(when.getTime())) when = new Date(Number(row.time_created));
    if (!Number.isFinite(when.getTime())) return null;
    return {
        id: NAME + ':' + row.id,
        ts: when.toISOString(),
        agent: NAME,
        model: typeof d.modelID === 'string' && d.modelID ? d.modelID : 'unknown',
        provider: typeof d.providerID === 'string' ? d.providerID : '',
        input: t.input || 0,
        output: (t.output || 0) + (t.reasoning || 0),
        cacheRead: cache.read || 0,
        cacheWrite: cache.write || 0,
    };
}

function collect(state) {
    if (!fs.existsSync(DB)) return [];
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); } catch { return []; }
    const records = [];
    let db;
    try {
        db = new DatabaseSync(DB, { readOnly: true });
        const since = state.lastTime || 0;
        const rows = db.prepare(
            'SELECT id, time_created, data FROM message WHERE time_created > ? AND length(data) <= ? '
            + 'ORDER BY time_created LIMIT ?'
        ).all(Number(since) || 0, MAX_ROW_BYTES, MAX_ROWS_PER_PASS);
        for (const row of rows) {
            // Per-row guard: one malformed message must not abort the pass or
            // strand the rows after it. lastTime always advances past it.
            state.lastTime = row.time_created;
            try {
                const rec = toRecord(row);
                if (rec) records.push(rec);
            } catch { /* skip bad row */ }
        }
    } catch {
        return records;
    } finally {
        try { if (db) db.close(); } catch { /* ignore */ }
    }
    return records;
}

module.exports = { name: NAME, collect };
