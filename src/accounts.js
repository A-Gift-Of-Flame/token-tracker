'use strict';

// Subscription-account detection. The provider login a record was produced
// under is identified by accountKey = first 16 hex of sha256("<provider>:<accountUuid>").
// The raw accountUuid and the full email never leave this module: only the hash
// and a masked email (first char + "***@" + domain) are stored or sent.
//
// Sampled at collection time (the watcher runs every 60s) and attached to
// records collected in that pass. Descriptors seen so far are cached in
// ~/.token-tracker/accounts.json so the push envelope can describe them.

const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ROOT, readJson, writeJson } = require('./paths');
const { stripControl } = require('./sanitize');

const ACCOUNTS_FILE = path.join(ROOT, 'accounts.json');
const MAX_CACHED = 50;
const ACCOUNT_TTL_MS = 90 * 24 * 3600 * 1000;
// Any whitespace-delimited token containing an @ is treated as an email.
const EMAIL_TOKEN_RE = /\S+@\S+/g;

function accountKey(provider, accountUuid) {
    return crypto.createHash('sha256').update(provider + ':' + accountUuid).digest('hex').slice(0, 16);
}

// First code point + "***@" + domain. Code points, not UTF-16 units, so an
// astral first character (emoji, rare CJK) is not cut in half.
function maskEmail(email) {
    if (typeof email !== 'string') return null;
    const at = email.lastIndexOf('@');
    if (at < 1 || at === email.length - 1) return null;
    const first = String.fromCodePoint(email.codePointAt(0));
    return stripControl(first + '***@' + email.slice(at + 1)).slice(0, 120);
}

// Provider org names are often "<email>'s Organization" — never ship the email.
// Every \S+@\S+ token is masked (even exotic local parts such as O'Brien@x.com).
function scrubOrgName(name) {
    if (typeof name !== 'string') return null;
    const clean = stripControl(name).trim();
    if (!clean) return null;
    return Array.from(clean.replace(EMAIL_TOKEN_RE, (m) => maskEmail(m) || '***')).slice(0, 120).join('');
}

function str(v) { return typeof v === 'string' && v ? v : null; }

const { configDir: claudeConfigDir, claudeJsonCandidates, credentialsFile } = require('./claude-config');

function detectClaude(opts = {}) {
    const env = opts.env || process.env;
    const home = opts.home || os.homedir();
    let acct = null;
    for (const f of claudeJsonCandidates(env, home)) {
        const cfg = readJson(f, null);
        if (cfg && cfg.oauthAccount && cfg.oauthAccount.accountUuid) { acct = cfg.oauthAccount; break; }
    }
    if (!acct) return null;
    const cred = readJson(credentialsFile(env, home), null);
    const oauth = (cred && cred.claudeAiOauth) || {};
    return {
        accountKey: accountKey('anthropic', String(acct.accountUuid)),
        provider: 'anthropic',
        plan: str(oauth.subscriptionType),
        tier: str(acct.userRateLimitTier) || str(acct.organizationRateLimitTier) || str(oauth.rateLimitTier),
        orgName: scrubOrgName(acct.organizationName),
        emailMasked: maskEmail(acct.emailAddress),
    };
}

function decodeJwtPayload(token) {
    try {
        const seg = String(token).split('.')[1];
        return seg ? JSON.parse(Buffer.from(seg, 'base64url').toString('utf8')) : null;
    } catch { return null; }
}

function detectCodex(opts = {}) {
    const env = opts.env || process.env;
    const home = opts.home || os.homedir();
    const dir = env.CODEX_HOME || path.join(home, '.codex');
    const auth = readJson(path.join(dir, 'auth.json'), null);
    if (!auth) return null;
    const tokens = auth.tokens || {};
    const claims = decodeJwtPayload(tokens.id_token) || {};
    const a = claims['https://api.openai.com/auth'] || {};
    const uuid = str(a.chatgpt_account_id) || str(tokens.account_id) || str(claims.sub);
    if (!uuid) return null; // API-key mode: no stable account identity
    return {
        accountKey: accountKey('openai', uuid),
        provider: 'openai',
        plan: str(a.chatgpt_plan_type),
        tier: null,
        orgName: null,
        emailMasked: maskEmail(claims.email),
    };
}

// provider -> descriptor for the logins currently present on this machine.
function detectAccounts(opts = {}) {
    const out = {};
    let d;
    try { d = detectClaude(opts); } catch { d = null; }
    if (d) out.anthropic = d;
    try { d = detectCodex(opts); } catch { d = null; }
    if (d) out.openai = d;
    return out;
}

// Drop descriptors not seen for ACCOUNT_TTL_MS (stale logins). Returns true if any went.
function prune(cache, nowMs) {
    let pruned = false;
    for (const [k, d] of Object.entries(cache.accounts)) {
        const seen = Date.parse(d && d.lastSeen);
        if (!Number.isFinite(seen) || nowMs - seen > ACCOUNT_TTL_MS) { delete cache.accounts[k]; pruned = true; }
    }
    return pruned;
}

function loadCache() {
    const c = readJson(ACCOUNTS_FILE, null);
    return c && typeof c === 'object' && c.accounts && typeof c.accounts === 'object' ? c : { accounts: {} };
}

// Merge detected descriptors into the cache (0600). Returns the same map.
function remember(detected) {
    const list = Object.values(detected || {});
    if (!list.length) return detected;
    const cache = loadCache();
    const now = new Date().toISOString();
    let dirty = prune(cache, Date.parse(now));
    for (const d of list) {
        const prev = cache.accounts[d.accountKey];
        const same = prev && Object.keys(d).every((k) => prev[k] === d[k]);
        // Avoid rewriting the file every 60s pass: refresh lastSeen hourly.
        if (same && Date.parse(now) - Date.parse(prev.lastSeen || 0) < 3600e3) continue;
        cache.accounts[d.accountKey] = { ...d, lastSeen: now };
        dirty = true;
    }
    if (!dirty) return detected;
    const keys = Object.keys(cache.accounts);
    if (keys.length > MAX_CACHED) {
        keys.sort((x, y) => (cache.accounts[x].lastSeen < cache.accounts[y].lastSeen ? 1 : -1))
            .slice(MAX_CACHED).forEach((k) => delete cache.accounts[k]);
    }
    writeJson(ACCOUNTS_FILE, cache); // 0600 at creation
    return detected;
}

// Detect + cache; returns provider -> descriptor.
function refresh(opts = {}) {
    return remember(detectAccounts(opts));
}

// Envelope `accounts` array: descriptors (no lastSeen) seen within the last 90
// days. Pass `keys` (iterable of accountKey) to restrict it to the accounts the
// records of ONE push batch actually reference; stale personal/other logins that
// no record in the batch uses are never sent.
function envelopeAccounts(keys) {
    const want = keys == null ? null : new Set(keys);
    const cache = loadCache();
    const now = Date.now();
    return Object.values(cache.accounts)
        .filter((d) => d && (!want || want.has(d.accountKey)) && now - Date.parse(d.lastSeen) <= ACCOUNT_TTL_MS)
        .map((d) => ({
            accountKey: d.accountKey,
            provider: d.provider,
            plan: d.plan || null,
            tier: d.tier || null,
            orgName: d.orgName || null,
            emailMasked: d.emailMasked || null,
        }));
}

module.exports = {
    ACCOUNTS_FILE, ACCOUNT_TTL_MS, accountKey, maskEmail, scrubOrgName, claudeConfigDir,
    detectClaude, detectCodex, detectAccounts, remember, refresh, envelopeAccounts,
};
