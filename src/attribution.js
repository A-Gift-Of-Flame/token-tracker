'use strict';

// Shared-host attribution (fallback when several members share one OS account).
// `tt attribution install` adds a Claude Code SessionStart hook running
// `tt hook session-start`; the hook reads the hook JSON on stdin and appends
// {session, member, ts} to ~/.token-tracker/sessions-map.jsonl, with member taken
// from $TT_MEMBER. The Claude collector then stamps records of that session with
// `memberHint`. Only the session id and the member handle are stored — never
// prompt text or paths. Coexists with the presence hooks (same settings.json,
// separate entries); uninstall removes only this hook.

const fs = require('fs');
const path = require('path');
const { ROOT, ensureDir, writeFileAtomic, appendPrivate } = require('./paths');
const install = require('./presence/install');

const HOOK_COMMAND = 'tt hook session-start';
// Claude Code hook timeout (seconds): the hook only appends one line, so a
// stuck one must never delay session startup for long.
const HOOK_TIMEOUT_S = 5;
const MAP_FILE = path.join(ROOT, 'sessions-map.jsonl');
const MEMBER_RE = /^[a-z0-9._-]{1,40}$/;
const SESSION_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_MAP_BYTES = 128 * 1024;
const KEEP_LINES = 2000;
const MAX_ENTRY_AGE_MS = 30 * 24 * 3600 * 1000;
const STDIN_TIMEOUT_MS = 1000;
const STDIN_MAX_BYTES = 64 * 1024;

// Lowercased + validated handle, or null.
function validMember(v) {
    if (typeof v !== 'string') return null;
    const m = v.trim().toLowerCase();
    return MEMBER_RE.test(m) ? m : null;
}

function installAttribution(opts = {}) {
    const file = install.claudeSettingsPath(opts);
    return install.updateSettings(file, (settings) => {
        install.ensureHook(settings, 'SessionStart', opts.command || HOOK_COMMAND, { file, timeout: HOOK_TIMEOUT_S });
    }, opts);
}

function uninstallAttribution(opts = {}) {
    const file = install.claudeSettingsPath(opts);
    return install.updateSettings(file, (settings) => {
        install.removeHook(settings, 'SessionStart', opts.command || HOOK_COMMAND, { file });
    }, { ...opts, createIfMissing: false });
}

function attributionStatus(opts = {}) {
    const fsObj = opts.fs || fs;
    const env = opts.env || process.env;
    const file = install.claudeSettingsPath(opts);
    let arr = [];
    let settingsError = null;
    try {
        const settings = install.readSettings(file, fsObj);
        arr = settings.hooks && Array.isArray(settings.hooks.SessionStart) ? settings.hooks.SessionStart : [];
    } catch (err) {
        settingsError = err && err.message ? err.message : String(err);
    }
    const command = opts.command || HOOK_COMMAND;
    const raw = env.TT_MEMBER;
    return {
        settingsFile: file,
        settingsError,
        installed: arr.some((e) => install.entryHasCommand(e, command)),
        member: validMember(raw),
        memberRaw: raw ? String(raw) : null,
        mapFile: opts.mapFile || MAP_FILE,
        sessions: loadSessionMap(opts.mapFile || MAP_FILE).size,
    };
}

// Append one session -> member line. No-op unless $TT_MEMBER is a valid handle
// and the payload carries a sane session_id. Returns the written entry or null.
function recordSessionStart(payload, opts = {}) {
    const env = opts.env || process.env;
    const member = validMember(env.TT_MEMBER);
    if (!member) return null;
    const p = payload || {};
    const session = p.session_id || p.sessionId;
    if (typeof session !== 'string' || !SESSION_RE.test(session)) return null;
    const file = opts.mapFile || MAP_FILE;
    const nowMs = opts.now == null ? Date.now() : opts.now;
    const entry = { session, member, ts: new Date(nowMs).toISOString() };
    ensureDir(path.dirname(file));
    compactIfLarge(file, nowMs);
    // 0600 at creation (the mode is ignored when the file already exists).
    appendPrivate(file, JSON.stringify(entry) + '\n');
    return entry;
}

// Keep the map bounded: once it outgrows MAX_MAP_BYTES drop entries older than
// MAX_ENTRY_AGE_MS (unparseable lines too), then cap at KEEP_LINES newest.
function compactIfLarge(file, nowMs = Date.now()) {
    try {
        if (fs.statSync(file).size <= MAX_MAP_BYTES) return;
        const cutoff = nowMs - MAX_ENTRY_AGE_MS;
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => {
            if (!l) return false;
            try {
                const t = Date.parse(JSON.parse(l).ts);
                return Number.isFinite(t) && t >= cutoff;
            } catch { return false; }
        }).slice(-KEEP_LINES);
        writeFileAtomic(file, lines.length ? lines.join('\n') + '\n' : '');
    } catch { /* missing file or race: append path still works */ }
}

// session id -> member handle (last write wins). Missing/corrupt file => empty.
function loadSessionMap(file = MAP_FILE) {
    const map = new Map();
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return map; }
    for (const line of text.split('\n')) {
        if (!line) continue;
        try {
            const e = JSON.parse(line);
            const member = validMember(e.member);
            if (member && typeof e.session === 'string') map.set(e.session, member);
        } catch { /* skip bad line */ }
    }
    return map;
}

// `tt hook session-start`: read hook JSON from stdin, record, never fail or
// print (SessionStart stdout is injected into the session context). It always
// exits 0 promptly: stdin is read with a hard ~1 s timeout and a byte cap (the
// parent may hold the pipe open), and the process exits right after the write
// instead of waiting for the event loop to drain.
async function runHook(sub, opts = {}) {
    if (sub !== 'session-start') return false;
    const exit = opts.exit || ((code) => process.exit(code));
    // Last-resort guard against a stuck filesystem call.
    const guard = setTimeout(() => exit(0), opts.guardMs || 3000);
    try {
        const { readStdinJson } = require('./presence/session-end');
        const payload = opts.payload
            || await readStdinJson(opts.stdin || process.stdin, opts.timeoutMs || STDIN_TIMEOUT_MS, STDIN_MAX_BYTES);
        recordSessionStart(payload, opts);
    } catch { /* hooks must never break the session */ }
    clearTimeout(guard);
    exit(0);
    return true;
}

module.exports = {
    HOOK_COMMAND, HOOK_TIMEOUT_S, MAP_FILE, validMember, compactIfLarge,
    installAttribution, uninstallAttribution, attributionStatus,
    recordSessionStart, loadSessionMap, runHook,
};
