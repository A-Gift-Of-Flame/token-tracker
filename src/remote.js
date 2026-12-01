'use strict';

// CLI push client. Single-tenant: the server is hardcoded (DEFAULT_ENDPOINT),
// overridable only via TT_ENDPOINT for local dev. remote.json stores just the
// device token + autoPush flag at 0600 so the plaintext is not readable by
// other users on the host — the endpoint is no longer a per-config value.
// Zero-dep transport (global fetch / node:http+https fallback). Insertion-order
// high-water mark (state.remote.offsets: per-month-file pushed counts) so
// auto-push never drops late-flushed past-dated records; re-push stays
// idempotent — the server dedups by (user_id, record id) anyway.

const fs = require('fs');
const path = require('path');
const https = require('node:https');
const http = require('node:http');
const net = require('node:net');
const { ROOT, writeFileAtomic } = require('./paths');
const { stripControl } = require('./sanitize');
const store = require('./store');
const device = require('./device');
const accounts = require('./accounts');

const REMOTE_FILE = path.join(ROOT, 'remote.json');
const REMOTE_BACKUP = REMOTE_FILE + '.bak';
const DEFAULT_ENDPOINT = 'https://tt.agiftofflame.com';

function isLoopbackHost(hostname) {
    const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    if (h === 'localhost' || h.endsWith('.localhost')) return true;
    if (h === '::1' || h === '::ffff:127.0.0.1') return true;
    return net.isIPv4(h) && h.split('.')[0] === '127';
}

// The one and only server. TT_ENDPOINT exists for local-dev/test against a
// throwaway server; normal use always resolves to DEFAULT_ENDPOINT. The device
// token is sent as a bearer credential, so an override must be https unless it
// points at a loopback address (otherwise the token would cross the network in
// cleartext, or be sent to an attacker-chosen host without TLS).
function endpointInfo() {
    const raw = process.env.TT_ENDPOINT;
    if (raw == null || raw === '') return { url: DEFAULT_ENDPOINT, overridden: false };
    let u;
    try { u = new URL(String(raw)); } catch { throw new Error('TT_ENDPOINT is not a valid URL: ' + stripControl(raw).slice(0, 100)); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        throw new Error('TT_ENDPOINT must be an https:// URL (http:// only for localhost)');
    }
    if (u.username || u.password) throw new Error('TT_ENDPOINT must not contain credentials');
    if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) {
        throw new Error('TT_ENDPOINT must use https:// unless the host is localhost / 127.0.0.1 / ::1 (got '
            + stripControl(u.host).slice(0, 100) + ')');
    }
    return { url: String(raw).replace(/\/$/, ''), overridden: true };
}

function endpoint() {
    return endpointInfo().url;
}

function loadRemote() {
    try {
        return JSON.parse(fs.readFileSync(REMOTE_FILE, 'utf8'));
    } catch {
        return null;
    }
}

// Persist token + autoPush (+ org/member display info after `tt enroll`).
// autoPush defaults on (this is a personal always-sync tool); pass
// autoPush:false explicitly to opt out. The file is created 0600 at open time
// (writeFileAtomic), so the plaintext token is never briefly world-readable.
// opts.backup: when replacing a DIFFERENT token, keep the previous remote.json
// as remote.json.bak (0600) so `tt remote restore` can bring it back.
function saveRemote(cfg, opts = {}) {
    const out = { token: cfg.token, autoPush: cfg.autoPush !== false };
    const org = pick(cfg.org, ['slug', 'name']);
    const member = pick(cfg.member, ['handle', 'displayName', 'role']);
    if (org) out.org = org;
    if (member) out.member = member;
    if (opts.backup) backupRemote(cfg.token);
    writeFileAtomic(REMOTE_FILE, JSON.stringify(out, null, 2) + '\n', 0o600);
    return out;
}

// Copy the current remote.json to remote.json.bak unless it is absent, unusable
// or already holds `newToken`. Returns true when a backup was written.
function backupRemote(newToken) {
    let raw;
    try { raw = fs.readFileSync(REMOTE_FILE, 'utf8'); } catch { return false; }
    let prev;
    try { prev = JSON.parse(raw); } catch { prev = null; }
    if (!prev || typeof prev.token !== 'string' || !prev.token || prev.token === newToken) return false;
    writeFileAtomic(REMOTE_BACKUP, raw, 0o600);
    return true;
}

// Swap remote.json with remote.json.bak (so a second restore undoes the first).
function restoreRemote() {
    let raw;
    try { raw = fs.readFileSync(REMOTE_BACKUP, 'utf8'); } catch { throw new Error('no previous sign-in to restore (no remote.json.bak)'); }
    let prev;
    try { prev = JSON.parse(raw); } catch { prev = null; }
    if (!prev || typeof prev.token !== 'string' || !prev.token) throw new Error('remote.json.bak is not a usable sign-in; nothing restored');
    let current = null;
    try { current = fs.readFileSync(REMOTE_FILE, 'utf8'); } catch { /* none */ }
    writeFileAtomic(REMOTE_FILE, raw, 0o600);
    if (current) writeFileAtomic(REMOTE_BACKUP, current, 0o600);
    else { try { fs.unlinkSync(REMOTE_BACKUP); } catch { /* ignore */ } }
    return { org: pick(prev.org, ['slug', 'name']), member: pick(prev.member, ['handle', 'displayName', 'role']), autoPush: prev.autoPush !== false };
}

// Copy only the named string fields; null when nothing usable.
function pick(obj, fields) {
    if (!obj || typeof obj !== 'object') return null;
    const out = {};
    for (const f of fields) if (typeof obj[f] === 'string') out[f] = stripControl(obj[f]).slice(0, 200);
    return Object.keys(out).length ? out : null;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loginWithGithubDevice(opts = {}) {
    const base = endpoint();
    const log = opts.log || console.log;
    const sleeper = opts.sleep || sleep;

    const start = await jsonRequest('POST', base + '/api/auth/github/device/start', {});
    if (!start.body || !start.body.poll_token) throw new Error('server did not return a GitHub device poll token');

    const uri = stripControl(start.body.verification_uri_complete || start.body.verification_uri || '').trim();
    log('GitHub device login');
    log('open: ' + (/^https:\/\//i.test(uri) ? uri : '(server returned no usable https URL; open https://github.com/login/device)'));
    log('code: ' + stripControl(start.body.user_code).slice(0, 32));
    log('waiting for authorization...');

    let intervalMs = opts.pollMs != null
        ? Number(opts.pollMs)
        : Math.max(1, Number(start.body.interval || 5)) * 1000;
    const expiresAt = Date.now() + Math.max(1, Number(start.body.expires_in || 900)) * 1000;

    while (Date.now() < expiresAt) {
        await sleeper(intervalMs);
        const poll = await jsonRequest('POST', base + '/api/auth/github/device/poll', {
            poll_token: start.body.poll_token,
        }, { allowStatuses: new Set([200, 202, 403, 410, 409, 502]) });

        if (poll.status === 202) {
            if (poll.body && poll.body.status === 'slow_down') {
                intervalMs = poll.body.interval ? Math.max(intervalMs, Number(poll.body.interval) * 1000) : intervalMs + 5000;
            }
            continue;
        }
        if (poll.status === 200 && poll.body && poll.body.status === 'complete' && poll.body.token) {
            const autoPush = opts.autoPush !== false;
            const saved = saveRemote({ token: poll.body.token, autoPush }, { backup: true });
            log('saved remote config (remote.json)');
            log('endpoint: ' + base);
            log('auto-push: ' + (saved.autoPush ? 'on' : 'off'));
            return { token: saved.token, endpoint: base, autoPush: saved.autoPush };
        }
        const msg = poll.body && poll.body.error ? stripControl(poll.body.error) : 'GitHub device login failed';
        throw new Error(msg);
    }
    throw new Error('GitHub device login expired');
}

// Join an org: redeem an enrollment code for a device token. The server returns
// {token, org, member, disclosure}; the disclosure is printed (control characters
// stripped) so the member sees exactly what is collected. Auto-push is switched on.
// An existing sign-in is never replaced silently: without opts.force (or an
// interactive opts.confirm answering yes) this refuses BEFORE contacting the
// server, so the single-use code is not burned. The replaced remote.json is kept
// as remote.json.bak; `tt remote restore` brings it back.
async function enroll(code, opts = {}) {
    const log = opts.log || console.log;
    const trimmed = String(code || '').trim();
    if (!trimmed || trimmed.length > 64) throw new Error('need an enrollment code, e.g. tt enroll TT-XXXX-XXXX-XXXX');
    const base = endpoint();
    const existing = loadRemote();
    if (existing && existing.token && !opts.force) {
        const who = existing.org ? ' (' + (existing.org.name || existing.org.slug || 'org') + ')'
            : ' (personal sign-in)';
        const msg = 'this device is already signed in' + who + '; enrolling would replace that token. ';
        const ok = typeof opts.confirm === 'function' ? await opts.confirm(msg + 'Replace it?') : false;
        if (!ok) throw new Error(msg + 'Re-run with --force to replace it (the old sign-in is kept; `tt remote restore` brings it back).');
    }
    const res = await jsonRequest('POST', base + '/api/enroll', { code: trimmed, device: device.deviceInfo() });
    const body = res.body || {};
    if (typeof body.token !== 'string' || !body.token) throw new Error('server did not return a device token');
    const saved = saveRemote({ token: body.token, autoPush: opts.autoPush !== false, org: body.org, member: body.member }, { backup: true });
    if (existing && existing.token && existing.token !== body.token) {
        log('replaced the previous sign-in on this device (backup: remote.json.bak; restore with: tt remote restore)');
    }
    log('enrolled' + (saved.org ? ' in ' + (saved.org.name || saved.org.slug) : '')
        + (saved.member ? ' as ' + (saved.member.handle || saved.member.displayName) : ''));
    const disclosure = typeof body.disclosure === 'string' ? stripControl(body.disclosure, { keepNewlines: true }).slice(0, 8000) : '';
    if (disclosure) {
        log('');
        log(disclosure);
        log('');
    }
    log('endpoint: ' + base);
    log('auto-push: ' + (saved.autoPush ? 'on' : 'off'));
    return { endpoint: base, org: saved.org || null, member: saved.member || null, autoPush: saved.autoPush, disclosure };
}

// Push new ledger records to the remote /api/ingest endpoint. Two selection
// modes:
//   default (auto-push / `tt push`): insertion-order high-water mark — every
//     record appended since the last successful push, tracked as per-month-file
//     counts in state.remote.offsets. This survives out-of-order timestamps
//     (see store.loadUnpushed); a ts-based mark drops late-flushed past-dated
//     records.
//   `tt push --since ISO|all`: explicit ts-range backfill, unchanged. Re-push is
//     safe either way — the server dedups by (user_id, record id).
// Records go out in batches of PUSH_BATCH: the server rejects oversized batches
// (413), so a single POST of a large backlog would fail forever.
const PUSH_BATCH = 2000;
// An old (pre-v2) server rejects the envelope with 400 and exactly this body:
// {"error":"body must be a JSON array"} (server/app.js before feat/orgs). Only
// that signal means "envelope unsupported". Any other 400 — a v2 server saying the
// envelope is malformed ("... or a v2 envelope"), validation errors — is a real
// error: no fallback, no offset advance. After a fallback the client sends bare
// arrays and re-probes the envelope once a day in case the server was upgraded.
const LEGACY_REPROBE_MS = 24 * 3600 * 1000;
const LEGACY_ERROR_RE = /^body must be a (?:json )?array\.?$/i;

function isLegacyRejection(err) {
    if (!err || err.status !== 400) return false;
    const msg = String(err.serverError || '').trim();
    return LEGACY_ERROR_RE.test(msg) && !/envelope/i.test(msg);
}

function isLegacy(remoteState) {
    const at = remoteState && remoteState.legacyAt ? Date.parse(remoteState.legacyAt) : NaN;
    return Number.isFinite(at) && Date.now() - at < LEGACY_REPROBE_MS;
}

async function push(opts = {}) {
    const remote = loadRemote();
    if (!remote) throw new Error('not signed in — run: tt login');

    const state = store.loadState();
    state.remote = state.remote || {};

    let records, keys = null, offsets = null, finalOffsets = null;
    if (opts.since != null) {
        const since = opts.since === 'all' ? null : opts.since;
        records = store.loadRange(since, null).sort((a, b) => (a.ts < b.ts ? -1 : 1));
    } else {
        const unpushed = store.loadUnpushed(state.remote.offsets || {});
        records = unpushed.records;
        keys = unpushed.keys;
        offsets = { ...(state.remote.offsets || {}), ...unpushed.starts };
        finalOffsets = unpushed.counts;
    }

    const base = endpoint();
    if (!records.length) {
        return { added: 0, duplicate: 0, invalid: 0, pushed: 0, endpoint: base };
    }

    try { accounts.refresh(); } catch { /* best effort */ }
    const dev = device.deviceInfo();
    const log = opts.log || ((m) => console.error(m));
    const url = base + '/api/ingest';
    const batch = Number(opts.batchSize) > 0 ? Number(opts.batchSize) : PUSH_BATCH;
    const total = { added: 0, duplicate: 0, invalid: 0 };
    let envelopeOk = false;
    for (let i = 0; i < records.length; i += batch) {
        const chunk = records.slice(i, i + batch);
        let result;
        if (isLegacy(state.remote)) {
            result = await request(url, JSON.stringify(chunk), remote.token);
        } else {
            // Only the accounts that records of THIS batch reference are sent.
            const accts = accounts.envelopeAccounts(chunk.map((r) => r.account).filter(Boolean));
            try {
                result = await request(url, JSON.stringify({ v: 2, device: dev, accounts: accts, records: chunk }), remote.token);
                delete state.remote.legacyAt;
                envelopeOk = true;
            } catch (err) {
                // The legacy signal on the very first envelope = server predates
                // v2: retry this chunk as a bare array and remember. Everything
                // else (validation 400s, later 400s) is a real error and throws.
                if (envelopeOk || !isLegacyRejection(err)) throw err;
                log('server does not support the v2 envelope (device/account/attribution data not sent); falling back to the legacy array format, re-probing in 24h');
                result = await request(url, JSON.stringify(chunk), remote.token);
                state.remote.legacyAt = new Date().toISOString();
            }
        }
        if (result && result.device && typeof result.device === 'object') {
            state.remote.device = pick(result.device, ['member', 'org']) || undefined;
        }
        for (const k of Object.keys(total)) total[k] += Number(result[k]) || 0;

        state.remote.pushedAt = new Date().toISOString();
        // Advance the insertion-order mark per successful batch; on throw the
        // offsets stay at the last good batch and the rest retries next push.
        if (offsets) {
            for (let j = i; j < i + chunk.length; j++) offsets[keys[j]]++;
            state.remote.offsets = i + chunk.length >= records.length ? finalOffsets : { ...offsets };
        }
        store.saveState(state);
    }

    return { ...total, pushed: records.length, endpoint: base };
}

// HTTP/HTTPS request — uses global fetch when available (Node 18+), falls back
// to node:http/https so this stays zero-npm-dep in either runtime.
function request(url, body, token) {
    if (typeof fetch === 'function') {
        return fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + token },
            body,
        }).then(async (res) => {
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                throw httpError(res.status, text);
            }
            return res.json();
        });
    }
    return nativePost(url, body, token);
}

// Push failure carrying the status and the server's `error` string. Both the
// message and serverError are stripped of control characters (terminal safety).
function httpError(status, text) {
    let serverError = '';
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.error === 'string') serverError = parsed.error;
    } catch { /* not JSON */ }
    const shown = stripControl(serverError || text).slice(0, 200);
    return Object.assign(new Error('push failed (' + status + '): ' + shown), {
        status, serverError: stripControl(serverError).slice(0, 200),
    });
}

function nativePost(url, body, token) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const lib = u.protocol === 'https:' ? https : http;
        const req = lib.request({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'authorization': 'Bearer ' + token,
                'content-length': Buffer.byteLength(body),
            },
        }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => {
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    return reject(httpError(res.statusCode, data));
                }
                try { resolve(JSON.parse(data)); } catch {
                    reject(new Error('bad JSON from server: ' + data.slice(0, 100)));
                }
            });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

function jsonRequest(method, url, body, opts = {}) {
    return new Promise((resolve, reject) => {
        const raw = body === undefined ? '' : JSON.stringify(body);
        const u = new URL(url);
        const lib = u.protocol === 'https:' ? https : http;
        const headers = {
            accept: 'application/json',
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(raw),
        };
        const req = lib.request({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method,
            headers,
        }, (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (c) => {
                size += c.length;
                if (size > 1024 * 1024) {
                    req.destroy(new Error('response too large'));
                    return;
                }
                chunks.push(c);
            });
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let parsed = {};
                try { parsed = text ? JSON.parse(text) : {}; } catch (err) { return reject(err); }
                const ok = res.statusCode >= 200 && res.statusCode < 300;
                const allowed = opts.allowStatuses && opts.allowStatuses.has(res.statusCode);
                if (!ok && !allowed) {
                    const msg = parsed && parsed.error ? String(parsed.error) : text;
                    return reject(new Error('request failed (' + res.statusCode + '): ' + stripControl(msg).slice(0, 200)));
                }
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        if (raw) req.write(raw);
        req.end();
    });
}

function remoteStatus() {
    const remote = loadRemote();
    const state = store.loadState();
    let info = { url: null, overridden: false };
    let endpointError = null;
    try { info = endpointInfo(); } catch (err) { endpointError = err.message; }
    return {
        configured: !!remote,
        endpoint: remote ? info.url : null,
        endpointOverridden: info.overridden,
        endpointError,
        autoPush: remote ? !!remote.autoPush : false,
        pushedAt: state.remote ? state.remote.pushedAt : null,
        org: (remote && remote.org) || null,
        member: (remote && remote.member) || null,
        deviceId: remote ? device.loadDevice().deviceId : null,
        envelope: state.remote && isLegacy(state.remote) ? 'legacy' : 'v2',
        hasBackup: fs.existsSync(REMOTE_BACKUP),
    };
}

module.exports = { REMOTE_FILE, REMOTE_BACKUP, DEFAULT_ENDPOINT, endpoint, endpointInfo, isLoopbackHost, isLegacyRejection, backupRemote, restoreRemote, loadRemote, saveRemote, push, enroll, remoteStatus, loginWithGithubDevice };
