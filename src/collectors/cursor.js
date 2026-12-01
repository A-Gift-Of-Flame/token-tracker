'use strict';

// Cursor collector — reads ~/.cursor/chats/<chatId>/<agentId>/store.db.
//
// Each store.db has two tables: meta (one row, hex-encoded JSON with agentId
// and createdAt) and blobs (id TEXT, data BLOB).  Blobs are either JSON
// (conversation messages) or protobuf (tree nodes with context-window usage).
//
// What we can extract:
//   input  — total context-window tokens from the root protobuf blob (field 5,
//             sub-field 1).  This is the context size at session end, not a
//             per-request API input count, but it's the only token signal
//             available locally.
//   output — 0 (not stored in local DB; Cursor proxies requests server-side)
//   model  — from providerOptions.cursor.modelName in assistant message blobs
//   ts     — createdAt from the meta row
//   project — basename of the file URL in root blob field 9
//
// Cursor is a subscription service; cost comes back $0 (model not in LiteLLM
// table → priced=false, cost=0).
//
// One record per agentId. Sessions with no root blob or no context tokens are
// skipped (empty/corrupt sessions).

const fs = require('fs');
const os = require('os');
const path = require('path');

const NAME = 'cursor';

// --- minimal protobuf varint + field parser (no deps) ------------------------

// Hostile-input limits: store.db blobs are untrusted bytes. Every read below is
// bounds-checked, every loop strictly advances, and work is capped, so a
// crafted blob (negative/huge length varint, truncated field, ...) terminates
// immediately instead of looping or allocating.
const MAX_BLOB_BYTES = 1024 * 1024;
const MAX_FIELDS = 10000;
const MAX_BLOBS_SCANNED = 5000;
const MAX_CONTEXT_TOKENS = 1e12;
const MAX_SESSION_FAILURES = 3;

// Reads one varint at buf[off]. Returns { val, off } with val a non-negative
// double (exact up to 2^53; larger values are still returned as a finite
// approximation and rejected by the callers' range checks), or null when the
// varint is truncated or longer than the 10 bytes protobuf allows.
function readVarint(buf, off) {
    let val = 0;
    let mul = 1;
    for (let n = 0; n < 10; n++) {
        if (off + n >= buf.length) return null;
        const b = buf[off + n];
        val += (b & 0x7f) * mul;
        if (!(b & 0x80)) return { val, off: off + n + 1 };
        mul *= 128;
    }
    return null;
}

function parseTopFields(buf) {
    const fields = [];
    let off = 0;
    while (off < buf.length && fields.length < MAX_FIELDS) {
        const tag = readVarint(buf, off);
        if (!tag) break;
        off = tag.off;
        const fieldNum = Math.floor(tag.val / 8);
        const wireType = tag.val % 8;
        if (fieldNum <= 0 || fieldNum > 10000) break;
        if (wireType === 0) {
            const v = readVarint(buf, off);
            if (!v) break;
            off = v.off;
            fields.push({ fn: fieldNum, v: v.val });
        } else if (wireType === 2) {
            const l = readVarint(buf, off);
            if (!l) break;
            off = l.off;
            // A length past the end of the buffer (or absurd) ends the parse:
            // never slice backwards, never move the offset backwards.
            if (!Number.isSafeInteger(l.val) || l.val > buf.length - off) break;
            fields.push({ fn: fieldNum, d: buf.subarray(off, off + l.val) });
            off += l.val;
        } else if (wireType === 1 || wireType === 5) {
            const w = wireType === 1 ? 8 : 4;
            if (off + w > buf.length) break;
            off += w;
        } else break; // groups / unknown wire types: stop, keep what we have
    }
    return fields;
}

// Extract context-window total token count and project URL from root blob.
// Root blob layout (protobuf):
//   field 1 (repeated): 32-byte blob-ID SHA-256 hashes (child blobs)
//   field 5: nested proto with f1=total_tokens, f2=context_limit, f3=summaries
//   field 9: project file URL (e.g. "file:///home/user/projects/my-repo")
function parseRootBlob(buf) {
    if (!buf || buf.length > MAX_BLOB_BYTES) return null;
    const top = parseTopFields(buf);
    const f5 = top.find(x => x.fn === 5 && x.d);
    const f9 = top.find(x => x.fn === 9 && x.d);
    if (!f5) return null;
    const f5fields = parseTopFields(f5.d);
    let contextTokens = f5fields.find(x => x.fn === 1 && x.v !== undefined)?.v || 0;
    if (!Number.isSafeInteger(contextTokens) || contextTokens < 0 || contextTokens > MAX_CONTEXT_TOKENS) contextTokens = 0;
    const projectUrl = f9 ? f9.d.toString('utf8') : null;
    return { contextTokens, projectUrl };
}

// --- DB discovery + parsing ---------------------------------------------------

function findStoreDbs(cursorRoot) {
    const chatsDir = path.join(cursorRoot || path.join(os.homedir(), '.cursor'), 'chats');
    const out = [];
    let chatIds;
    try { chatIds = fs.readdirSync(chatsDir); } catch { return out; }
    for (const chatId of chatIds) {
        const chatDir = path.join(chatsDir, chatId);
        let agentIds;
        try { agentIds = fs.readdirSync(chatDir); } catch { continue; }
        for (const agentId of agentIds) {
            const db = path.join(chatDir, agentId, 'store.db');
            if (fs.existsSync(db)) out.push({ chatId, agentId, db });
        }
    }
    return out;
}

function parseSession(dbPath) {
    // node:sqlite — requires Node 22+; throws if unavailable (caught by sync())
    const { DatabaseSync } = require('node:sqlite');
    let db;
    try { db = new DatabaseSync(dbPath, { readonly: true }); } catch { return null; }
    try {
        const metaRows = db.prepare('SELECT value FROM meta WHERE key=?').all('0');
        if (!metaRows.length) return null;
        let meta;
        try { meta = JSON.parse(Buffer.from(metaRows[0].value, 'hex').toString('utf8')); } catch { return null; }
        if (!meta || typeof meta !== 'object') return null;
        const { agentId, createdAt, latestRootBlobId } = meta;
        if (typeof agentId !== 'string' || !agentId || agentId.length > 128) return null;
        if (typeof latestRootBlobId !== 'string' || !latestRootBlobId) return null;

        const rootRow = db.prepare('SELECT data FROM blobs WHERE id=? AND length(data) <= ?')
            .get(latestRootBlobId, MAX_BLOB_BYTES);
        if (!rootRow || !rootRow.data) return null;
        const rootBuf = Buffer.from(rootRow.data);
        const parsed = parseRootBlob(rootBuf);
        if (!parsed || parsed.contextTokens === 0) return null;

        // Extract model from assistant message blobs (JSON blobs)
        // Bounded scan: oversized blobs are skipped in SQL, at most
        // MAX_BLOBS_SCANNED rows are looked at, and rows stream lazily so the
        // first hit stops the scan.
        let model = 'unknown';
        const stmt = db.prepare('SELECT data FROM blobs WHERE length(data) <= ? LIMIT ?');
        const rows = typeof stmt.iterate === 'function'
            ? stmt.iterate(MAX_BLOB_BYTES, MAX_BLOBS_SCANNED)
            : stmt.all(MAX_BLOB_BYTES, 500);
        outer: for (const row of rows) {
            let j;
            try { j = JSON.parse(Buffer.from(row.data).toString('utf8')); } catch { continue; }
            if (!j || j.role !== 'assistant' || !Array.isArray(j.content)) continue;
            for (const c of j.content) {
                const m = c && c.providerOptions && c.providerOptions.cursor && c.providerOptions.cursor.modelName;
                if (typeof m === 'string' && m) { model = m; break outer; }
            }
        }

        const project = parsed.projectUrl
            ? path.basename(parsed.projectUrl.replace(/^file:\/\//, ''))
            : null;

        // createdAt is untrusted: an unparseable date must not throw (that would
        // wedge the whole collector); fall back to the database file's mtime.
        let when = typeof createdAt === 'number' || typeof createdAt === 'string' ? new Date(createdAt) : null;
        if (!when || !Number.isFinite(when.getTime())) {
            try { when = fs.statSync(dbPath).mtime; } catch { when = new Date(); }
        }
        return {
            agentId,
            ts: when.toISOString(),
            model,
            contextTokens: parsed.contextTokens,
            project,
        };
    } finally {
        db.close();
    }
}

function collect(state, cursorRoot) {
    const processed = new Set(state.processedSessions || []);
    const records = [];

    for (const { agentId, db } of findStoreDbs(cursorRoot)) {
        if (processed.has(agentId)) continue;

        let session;
        try {
            session = parseSession(db);
        } catch (err) {
            // Unexpected failure on one session: retry a few times (a locked
            // db is transient), then skip it for good so it can't wedge the
            // collector or block the sessions after it.
            const fails = state.failedSessions || (state.failedSessions = {});
            fails[agentId] = (fails[agentId] || 0) + 1;
            if (fails[agentId] >= MAX_SESSION_FAILURES) { processed.add(agentId); delete fails[agentId]; }
            console.error('token-tracker: cursor session ' + agentId + ' skipped: ' + (err && err.message));
            continue;
        }
        if (!session) {
            // Mark clearly-empty sessions done so we don't re-read them every sync.
            // Only if agentId matches path (sanity check already done above).
            continue;
        }

        processed.add(agentId);
        const rec = {
            id: NAME + ':' + agentId,
            ts: session.ts,
            agent: NAME,
            model: session.model,
            provider: NAME, // subscription; not in LiteLLM → cost=0, priced=false
            input: session.contextTokens,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
        };
        if (session.project) rec.project = session.project;
        records.push(rec);
    }

    state.processedSessions = [...processed];
    return records;
}

module.exports = { NAME, name: NAME, collect, findStoreDbs, parseSession, parseRootBlob };
