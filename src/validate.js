'use strict';

// Single choke point for untrusted data entering the store.
//
// Records come from files other tools write (agent transcripts, the inbox
// drop-in dir, `tt import` ledgers, sqlite databases), so every field is
// untrusted. validateRecord() returns a fresh, normalized record containing
// ONLY the known fields, or null when the record is unusable. It never throws.
//
//   - ts must be an ISO-8601 date string; it is normalized to canonical UTC.
//     The store derives its month file name from it, so this is also what
//     keeps a hostile ts from escaping the data dir.
//   - token fields are finite non-negative numbers below MAX_TOKENS
//     (truncated to integers); cost is finite, non-negative and bounded.
//   - strings lose control characters (terminal escapes, newlines, bidi
//     overrides) and are length-capped.
//
// Adding a new optional record field means adding it here too, otherwise it is
// dropped on write and on read.

const MAX_TOKENS = 1e12;
const MAX_COST = 1e7;
const MAX_TOOLS = 32;
const MAX_ID = 512;

const RECORD_FIELDS = [
    'id', 'ts', 'agent', 'model', 'provider', 'project', 'input', 'output',
    'cacheRead', 'cacheWrite', 'cacheWrite1h', 'cost', 'priced',
    'session', 'sidechain', 'tools', 'account', 'memberHint',
];

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;
// eslint-disable-next-line no-control-regex
const HAS_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/;
const TS_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i;
const CANONICAL_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const ACCOUNT_RE = /^[0-9a-f]{16}$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

// Strip control characters and cap the length. Null when not a string.
function cleanString(s, max) {
    if (typeof s !== 'string') return null;
    const out = s.replace(CONTROL_RE, '');
    return out.length > max ? out.slice(0, max) : out;
}

// Safe for printing untrusted text (e.g. server strings) to a terminal.
function sanitizeText(s, max = 200) {
    return cleanString(String(s == null ? '' : s), max) || '';
}

// Keys that index config objects (fee providers/plans, ...): a short
// identifier, never one that reaches Object.prototype.
function isSafeKey(k) {
    return typeof k === 'string' && SAFE_KEY_RE.test(k) && !DANGEROUS_KEYS.has(k);
}

// Returns the canonical ISO timestamp for a string, or null.
function normalizeTs(ts) {
    if (typeof ts !== 'string' || ts.length > 40 || !TS_RE.test(ts)) return null;
    const d = new Date(ts);
    const t = d.getTime();
    if (!Number.isFinite(t)) return null;
    const y = d.getUTCFullYear();
    if (y < 2000 || y > 2100) return null;
    // Already canonical UTC: keep the original spelling (stable ids/ordering).
    if (CANONICAL_TS_RE.test(ts)) return ts;
    return d.toISOString();
}

// Token count: missing -> 0; finite number in [0, MAX_TOKENS] -> truncated.
// Anything else (strings, NaN, Infinity, negatives, huge) -> null (invalid).
function toCount(v) {
    if (v === undefined || v === null) return 0;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_TOKENS) return null;
    return Math.trunc(v);
}

function toTools(t) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return undefined;
    const out = {};
    let n = 0;
    for (const name of Object.keys(t)) {
        if (n >= MAX_TOOLS) break;
        const k = cleanString(name, 64);
        if (!k || DANGEROUS_KEYS.has(k)) continue;
        const c = toCount(t[name]);
        if (c === null) continue;
        out[k] = c;
        n++;
    }
    return n ? out : undefined;
}

function validateRecord(r) {
    try {
        if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
        if (typeof r.id !== 'string' || !r.id || r.id.length > MAX_ID || HAS_CONTROL_RE.test(r.id)) return null;
        const ts = normalizeTs(r.ts);
        if (!ts) return null;
        const agent = cleanString(r.agent, 64);
        if (!agent) return null;
        const input = toCount(r.input);
        const output = toCount(r.output);
        const cacheRead = toCount(r.cacheRead);
        const cacheWrite = toCount(r.cacheWrite);
        if (input === null || output === null || cacheRead === null || cacheWrite === null) return null;
        const out = {
            id: r.id,
            ts,
            agent,
            model: (r.model === undefined ? 'unknown' : cleanString(r.model, 128)) || 'unknown',
            provider: cleanString(r.provider === undefined ? '' : r.provider, 64) || '',
            input,
            output,
            cacheRead,
            cacheWrite,
        };
        if (r.cacheWrite1h !== undefined) {
            const c = toCount(r.cacheWrite1h);
            if (c === null) return null;
            out.cacheWrite1h = c;
        }
        if (r.cost !== undefined) {
            if (typeof r.cost !== 'number' || !Number.isFinite(r.cost) || r.cost < 0 || r.cost > MAX_COST) return null;
            out.cost = r.cost;
        }
        if (typeof r.priced === 'boolean') out.priced = r.priced;
        const project = cleanString(r.project, 128);
        if (project) out.project = project;
        const session = cleanString(r.session, 128);
        if (session) out.session = session;
        if (r.sidechain === true) out.sidechain = true;
        const tools = toTools(r.tools);
        if (tools) out.tools = tools;
        if (typeof r.account === 'string' && ACCOUNT_RE.test(r.account)) out.account = r.account;
        const hint = cleanString(r.memberHint, 64);
        if (hint) out.memberHint = hint;
        return out;
    } catch {
        return null;
    }
}

// Validate a batch. Returns { ok: [records], dropped: n }.
function validateRecords(list) {
    const ok = [];
    let dropped = 0;
    for (const r of list || []) {
        const v = validateRecord(r);
        if (v) ok.push(v); else dropped++;
    }
    return { ok, dropped };
}

module.exports = {
    validateRecord, validateRecords, normalizeTs, cleanString, sanitizeText, isSafeKey,
    DANGEROUS_KEYS, RECORD_FIELDS, MAX_TOKENS, MAX_COST,
};
