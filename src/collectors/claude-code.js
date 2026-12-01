'use strict';

// Claude Code collector — reads session transcripts under
// ~/.claude/projects/**/*.jsonl. Assistant lines carry `message.usage` with
// input/output/cache token counts. A single API request can span several
// JSONL lines (streamed content blocks) that repeat the same `requestId` and
// identical usage, so records are keyed by requestId.

const fs = require('fs');
const path = require('path');
const { forEachLine } = require('./tail');

const NAME = 'claude-code';

// A reply streams as several JSONL lines sharing one requestId (one per content
// block). While a file is still being written (mtime within this window) the
// trailing requestId group is held back, because the store and the server keep
// the first record per id and would otherwise lose later tool_use blocks.
const GROUP_SETTLE_MS = 30 * 1000;

function settleMs() {
    const v = process.env.TT_CLAUDE_SETTLE_MS;
    if (v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0) return Number(v);
    return GROUP_SETTLE_MS;
}

// requestId (group key) of an assistant line, or null for anything else.
function groupId(line) {
    if (!line.includes('"assistant"')) return null;
    let e;
    try { e = JSON.parse(line); } catch { return null; }
    if (!e || e.type !== 'assistant' || !e.message) return null;
    return e.requestId || e.message.id || e.uuid || null;
}

// Number of leading lines safe to consume. A settled file (untouched for
// settleMs) is consumed completely. While a file is still fresh, the trailing
// requestId group is held back: the group is the last assistant line plus every
// earlier assistant line with the same requestId, even when tool_result / other
// non-assistant lines are interleaved between them (Claude Code writes tool
// results while later content blocks of the same reply are still streaming). It
// closes only when an assistant line with a DIFFERENT requestId follows, or
// when the file settles.
function settledLineCount(lines, mtimeMs, now) {
    if (now - mtimeMs >= settleMs()) return lines.length;
    let last = lines.length - 1;
    let gid = null;
    while (last >= 0) {
        if (lines[last].trim()) {
            gid = groupId(lines[last]);
            if (gid) break;
        }
        last--;
    }
    if (!gid) return lines.length; // no assistant line at all: nothing to hold
    let start = last;
    for (let j = last - 1; j >= 0; j--) {
        if (!lines[j].trim()) continue;
        const g = groupId(lines[j]);
        if (g === null) continue; // interleaved non-assistant line
        if (g !== gid) break;
        start = j;
    }
    return start;
}

function transcriptFiles() {
    const root = require('../claude-config').projectsDir();
    const out = [];
    let dirs;
    try { dirs = fs.readdirSync(root).sort(); } catch { return out; }
    for (const d of dirs) {
        const dir = path.join(root, d);
        let files;
        try { files = fs.readdirSync(dir).sort(); } catch { continue; } // stable: first file wins on shared ids
        for (const f of files) {
            if (f.endsWith('.jsonl')) out.push(path.join(dir, f));
        }
    }
    return out;
}

const MAX_TOOL_KEYS = 32;

function collect(state) {
    const st = state.files || (state.files = {});
    const byId = new Map();
    // Shared-host attribution: session -> member handle from the SessionStart hook.
    const sessionMap = require('../attribution').loadSessionMap();
    for (const file of transcriptFiles()) {
        let size, mtimeMs;
        try { const stt = fs.statSync(file); size = stt.size; mtimeMs = stt.mtimeMs; } catch { continue; }
        let offset = st[file] || 0;
        if (offset > size) offset = 0; // file rewritten — rescan (store dedup catches repeats)
        if (offset === size) continue;
        // Bounded chunked read (tail.forEachLine): never allocates size - offset,
        // so a huge or sparse transcript cannot OOM. Oversized lines arrive as ''
        // (content skipped, bytes consumed); a partial trailing line is left for
        // the next sync. `all`/`lens` hold at most one pass (64 MiB) of lines.
        const all = [];
        const lens = [];
        let res;
        try {
            res = forEachLine(file, offset, size, (line, byteLen) => {
                all.push(typeof line === 'string' ? line : '');
                lens.push(byteLen > 0 ? byteLen : 0);
            });
        } catch { continue; }
        if (!all.length && res.offset === offset) continue;
        // While the file is fresh the trailing requestId group is held back, and
        // the stored offset stays at its first line (re-read next pass). Mid-file
        // passes (budget reached, res.more) have nothing to hold back.
        const keep = res.more ? all.length : settledLineCount(all, mtimeMs, Date.now());
        const lines = all.slice(0, keep);
        let held = 0;
        for (let i = keep; i < lens.length; i++) held += lens[i];
        st[file] = res.offset - held;
        // A streamed request spans several lines with one requestId; each carries
        // different content blocks, so merge tool counts, but ONLY within this
        // file and this requestId, and never the same line (uuid) twice. A
        // resumed/forked session copies earlier lines into a new transcript file:
        // those copies must not add to the counts (the first file wins; the
        // store keeps the first record per id anyway).
        const local = new Map();
        const seenUuids = new Set();
        for (const line of lines) {
            const parsed = parseEntry(line);
            if (!parsed) continue;
            const { rec, uuid } = parsed;
            if (uuid) {
                if (seenUuids.has(uuid)) continue;
                seenUuids.add(uuid);
            }
            const prev = local.get(rec.id);
            if (prev) { mergeTools(prev, rec.tools); continue; }
            local.set(rec.id, rec);
        }
        for (const [id, rec] of local) {
            if (byId.has(id)) continue;
            const member = rec.session && sessionMap.get(rec.session);
            if (member) rec.memberHint = member;
            byId.set(id, rec);
        }
    }
    return [...byId.values()];
}

function mergeTools(rec, tools) {
    if (!tools) return;
    const into = rec.tools || (rec.tools = {});
    for (const [name, n] of Object.entries(tools)) {
        if (name in into) into[name] += n;
        else if (Object.keys(into).length < MAX_TOOL_KEYS) into[name] = n;
    }
}

// tool_use counts by tool name from message.content[] — names only, never
// inputs/outputs/text. Null when the turn used no tools.
function countTools(content) {
    if (!Array.isArray(content)) return null;
    const tools = {};
    let n = 0;
    for (const item of content) {
        if (!item || item.type !== 'tool_use' || typeof item.name !== 'string' || !item.name) continue;
        const name = item.name.slice(0, 64);
        if (!(name in tools)) {
            if (n >= MAX_TOOL_KEYS) continue;
            n++;
            tools[name] = 0;
        }
        tools[name]++;
    }
    return n ? tools : null;
}

// Parse one transcript JSONL line into a usage record, or null.
function parseLine(line) {
    const p = parseEntry(line);
    return p ? p.rec : null;
}

// Like parseLine, also returning the line's own `uuid` (for de-duplication).
function parseEntry(line) {
    if (!line.includes('"usage"')) return null;
    let e;
    try { e = JSON.parse(line); } catch { return null; }
    if (e.type !== 'assistant' || !e.message || !e.message.usage) return null;
    const u = e.message.usage;
    const reqId = e.requestId || e.message.id || e.uuid;
    if (!reqId) return null;
    // Skip synthetic/error placeholder messages with no usage
    if (!(u.input_tokens || u.output_tokens || u.cache_read_input_tokens || u.cache_creation_input_tokens)) return null;
    const rec = {
        id: NAME + ':' + reqId,
        ts: e.timestamp || new Date().toISOString(),
        agent: NAME,
        model: e.message.model || 'unknown',
        provider: 'anthropic',
        input: u.input_tokens || 0,
        output: u.output_tokens || 0,
        cacheRead: u.cache_read_input_tokens || 0,
        cacheWrite: u.cache_creation_input_tokens || 0,
    };
    // Project attribution (BL-112): transcript lines carry the session cwd.
    // Store its basename as a friendly grouping label (same-basename repos in
    // different paths collapse together — acceptable for a usage breakdown).
    if (e.cwd) rec.project = path.basename(String(e.cwd)) || undefined;
    // Newer transcripts split cache writes by TTL: cache_creation_input_tokens
    // equals ephemeral_5m_input_tokens + ephemeral_1h_input_tokens. Record the
    // 1h portion so pricing can apply the 2x write tier (5m is 1.25x). Older
    // lines without the split mean all-5m — cacheWrite1h stays omitted.
    if (u.cache_creation) {
        rec.cacheWrite1h = u.cache_creation.ephemeral_1h_input_tokens || 0;
    }
    // Org/usage-depth fields (all optional): session id, subagent flag, tool names.
    if (typeof e.sessionId === 'string' && e.sessionId) rec.session = e.sessionId;
    if (e.isSidechain === true) rec.sidechain = true;
    const tools = countTools(e.message.content);
    if (tools) rec.tools = tools;
    return { rec, uuid: typeof e.uuid === 'string' && e.uuid ? e.uuid : null };
}

module.exports = { name: NAME, collect, parseLine, parseEntry, settledLineCount, transcriptFiles, countTools, GROUP_SETTLE_MS };
