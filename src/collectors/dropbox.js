'use strict';

// Drop-in collector for any agent without a dedicated collector (Gemini,
// Cursor, Copilot, ChatGPT exports, custom scripts...). Drop JSONL files into
// ~/.token-tracker/inbox/ and every line is ingested:
//
//   {"ts":"2026-06-13T10:00:00Z","agent":"gemini-cli","model":"gemini-3-pro",
//    "input":1200,"output":340,"cacheRead":0,"cacheWrite":0}
//
// `ts` defaults to now; `agent` defaults to the file name. Files are renamed
// to *.imported after ingestion so they are never double-counted.

const fs = require('fs');
const path = require('path');
const { ROOT, ensureDir } = require('../paths');

const NAME = 'inbox';
const INBOX = path.join(ROOT, 'inbox');

// Inbox files are untrusted: only regular files (no symlinks to elsewhere), size
// capped, and every line is guarded so a `null` / garbage / oversized line is
// skipped instead of aborting the pass (which would leave the file in place
// and fail the same way on every sync, forever).
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_LINE = 64 * 1024;

function collect() {
    ensureDir(INBOX);
    const records = [];
    let files;
    try { files = fs.readdirSync(INBOX); } catch { return records; }
    for (const f of files) {
        if (!f.endsWith('.jsonl') && !f.endsWith('.json')) continue;
        const file = path.join(INBOX, f);
        let st;
        try { st = fs.lstatSync(file); } catch { continue; }
        if (!st.isFile()) continue;
        if (st.size > MAX_FILE_BYTES) {
            console.error('token-tracker: inbox file ' + f + ' is too large, skipped');
            try { fs.renameSync(file, file + '.rejected'); } catch { /* ignore */ }
            continue;
        }
        const fallbackAgent = f.replace(/\.(jsonl|json)$/, '');
        let n = 0;
        let text;
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        for (const line of text.split('\n')) {
            if (!line.trim() || line.length > MAX_LINE) continue;
            let e;
            try { e = JSON.parse(line); } catch { continue; }
            if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
            n++;
            const ts = e.ts || new Date().toISOString();
            records.push({
                id: NAME + ':' + f + ':' + n + ':' + ts,
                ts,
                agent: e.agent || fallbackAgent,
                model: e.model || 'unknown',
                provider: e.provider || '',
                input: e.input || 0,
                output: e.output || 0,
                cacheRead: e.cacheRead || 0,
                cacheWrite: e.cacheWrite || 0,
            });
        }
        try { fs.renameSync(file, file + '.imported'); } catch { /* ignore */ }
    }
    return records;
}

module.exports = { name: NAME, collect };
