'use strict';

// Account detection: ~/.claude.json oauthAccount + Codex auth.json -> accountKey
// (sha256 prefix), masked email, cached descriptor list. Env is pinned to temp
// dirs before any src/ module loads (paths.js reads TOKEN_TRACKER_DIR at require).

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-acct-home-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-acct-root-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TOKEN_TRACKER_DIR = root;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const accounts = require('../src/accounts');

const UUID = '11111111-2222-3333-4444-555555555555';

function writeJson(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj));
}

function jwt(claims) {
    const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return b({ alg: 'none' }) + '.' + b(claims) + '.sig';
}

test('accountKey is first 16 hex of sha256(provider:uuid)', () => {
    const want = crypto.createHash('sha256').update('anthropic:' + UUID).digest('hex').slice(0, 16);
    assert.equal(accounts.accountKey('anthropic', UUID), want);
    assert.match(want, /^[0-9a-f]{16}$/);
    assert.notEqual(accounts.accountKey('openai', UUID), want);
});

test('maskEmail keeps first char + domain only', () => {
    assert.equal(accounts.maskEmail('alice@example.com'), 'a***@example.com');
    assert.equal(accounts.maskEmail('nope'), null);
    assert.equal(accounts.maskEmail(undefined), null);
    assert.equal(accounts.scrubOrgName("alice@example.com's Organization"), "a***@example.com's Organization");
    assert.equal(accounts.scrubOrgName('Acme Inc'), 'Acme Inc');
});

test('detectClaude reads oauthAccount + plan; never exposes email or accountUuid', () => {
    writeJson(path.join(home, '.claude.json'), {
        oauthAccount: {
            accountUuid: UUID, organizationUuid: 'org-uuid', emailAddress: 'alice@example.com',
            organizationName: "alice@example.com's Organization", userRateLimitTier: 'default_claude_max_20x',
        },
    });
    writeJson(path.join(home, '.claude', '.credentials.json'), { claudeAiOauth: { subscriptionType: 'max', accessToken: 'SECRET' } });
    const d = accounts.detectClaude();
    assert.equal(d.provider, 'anthropic');
    assert.equal(d.accountKey, accounts.accountKey('anthropic', UUID));
    assert.equal(d.plan, 'max');
    assert.equal(d.tier, 'default_claude_max_20x');
    assert.equal(d.emailMasked, 'a***@example.com');
    const wire = JSON.stringify(d);
    assert.ok(!wire.includes('alice@'), 'full email must not appear');
    assert.ok(!wire.includes(UUID), 'raw accountUuid must not appear');
    assert.ok(!wire.includes('SECRET'));
});

test('detectClaude respects CLAUDE_CONFIG_DIR', () => {
    const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-acct-cfg-'));
    const other = '99999999-2222-3333-4444-555555555555';
    writeJson(path.join(cfg, '.claude.json'), { oauthAccount: { accountUuid: other, emailAddress: 'bob@corp.io' } });
    writeJson(path.join(cfg, '.credentials.json'), { claudeAiOauth: { subscriptionType: 'team' } });
    const d = accounts.detectClaude({ env: { CLAUDE_CONFIG_DIR: cfg }, home });
    assert.equal(d.accountKey, accounts.accountKey('anthropic', other));
    assert.equal(d.plan, 'team');
    assert.equal(d.emailMasked, 'b***@corp.io');
    // With the override set, ~/.claude.json must not leak in.
    const none = accounts.detectClaude({ env: { CLAUDE_CONFIG_DIR: path.join(cfg, 'missing') }, home });
    assert.equal(none, null);
});

test('detectCodex derives the key from id_token chatgpt_account_id', () => {
    writeJson(path.join(home, '.codex', 'auth.json'), {
        tokens: { id_token: jwt({ email: 'carol@mail.org', sub: 'auth0|x', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-123', chatgpt_plan_type: 'pro' } }) },
    });
    const d = accounts.detectCodex();
    assert.equal(d.provider, 'openai');
    assert.equal(d.accountKey, accounts.accountKey('openai', 'acct-123'));
    assert.equal(d.plan, 'pro');
    assert.equal(d.emailMasked, 'c***@mail.org');
    assert.ok(!JSON.stringify(d).includes('carol@'));
});

test('codex API-key auth (no identity) yields no account', () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-acct-h2-'));
    writeJson(path.join(h, '.codex', 'auth.json'), { OPENAI_API_KEY: 'sk-secret' });
    assert.equal(accounts.detectCodex({ env: {}, home: h }), null);
});

test('refresh caches descriptors; envelopeAccounts lists them without lastSeen', () => {
    const detected = accounts.refresh();
    assert.ok(detected.anthropic && detected.openai);
    const list = accounts.envelopeAccounts();
    const keys = list.map((a) => a.accountKey).sort();
    assert.deepEqual(keys, [detected.anthropic.accountKey, detected.openai.accountKey].sort());
    for (const a of list) {
        assert.deepEqual(Object.keys(a).sort(), ['accountKey', 'emailMasked', 'orgName', 'plan', 'provider', 'tier']);
    }
    const mode = fs.statSync(accounts.ACCOUNTS_FILE).mode & 0o777;
    if (process.platform !== 'win32') assert.equal(mode, 0o600);
});

test('one resolver: CLAUDE_CONFIG_DIR drives projects dir, credentials, settings and .claude.json together', () => {
    const cc = require('../src/claude-config');
    const cfg = path.join(home, 'custom-claude');
    const env = { CLAUDE_CONFIG_DIR: cfg };
    assert.equal(cc.configDir(env, home), cfg);
    assert.equal(cc.projectsDir(env, home), path.join(cfg, 'projects'));
    assert.equal(cc.credentialsFile(env, home), path.join(cfg, '.credentials.json'));
    assert.equal(cc.settingsFile(env, home), path.join(cfg, 'settings.json'));
    assert.deepEqual(cc.claudeJsonCandidates(env, home), [path.join(cfg, '.claude.json')]);
    // Unset: ~/.claude, with ~/.claude.json first.
    assert.equal(cc.configDir({}, home), path.join(home, '.claude'));
    assert.equal(cc.projectsDir({}, home), path.join(home, '.claude', 'projects'));
    assert.equal(cc.claudeJsonCandidates({}, home)[0], path.join(home, '.claude.json'));
});

test('collector transcript discovery and subscriptions plan detection follow CLAUDE_CONFIG_DIR', () => {
    const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-acct-cfg2-'));
    fs.mkdirSync(path.join(cfg, 'projects', 'px'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'projects', 'px', 'only-in-cfg.jsonl'), '');
    writeJson(path.join(cfg, '.credentials.json'), { claudeAiOauth: { subscriptionType: 'enterprise' } });
    writeJson(path.join(home, '.claude', '.credentials.json'), { claudeAiOauth: { subscriptionType: 'max' } });
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'py'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'projects', 'py', 'only-in-home.jsonl'), '');
    const subs = require('../src/subscriptions');
    const collector = require('../src/collectors/claude-code');
    const prev = process.env.CLAUDE_CONFIG_DIR;
    try {
        process.env.CLAUDE_CONFIG_DIR = cfg;
        assert.deepEqual(collector.transcriptFiles().map((f) => path.basename(f)), ['only-in-cfg.jsonl']);
        assert.equal(subs.detectPlans()['claude-code'].plan, 'enterprise');
        delete process.env.CLAUDE_CONFIG_DIR;
        assert.deepEqual(collector.transcriptFiles().map((f) => path.basename(f)), ['only-in-home.jsonl']);
        assert.equal(subs.detectPlans()['claude-code'].plan, 'max');
        // Presence source uses the same resolver.
        const ps = require('../src/presence/claude-source');
        assert.equal(ps.claudeProjectsDir(home, { CLAUDE_CONFIG_DIR: cfg }), path.join(cfg, 'projects'));
        assert.equal(ps.claudeProjectsDir(home, {}), path.join(home, '.claude', 'projects'));
    } finally {
        if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    }
});

test('maskEmail works on code points (astral first character stays whole)', () => {
    assert.equal(accounts.maskEmail('\u{1F600}smile@example.com'), '\u{1F600}***@example.com');
    assert.equal(accounts.maskEmail('\u{20BB7}野@example.jp'), '\u{20BB7}***@example.jp');
    assert.ok(accounts.maskEmail('\u{1F600}x@y.io').isWellFormed(), 'no lone surrogate');
    assert.equal(accounts.maskEmail('@example.com'), null);
    assert.equal(accounts.maskEmail('user@'), null);
    assert.equal(accounts.maskEmail('a@b@example.com'), 'a***@example.com');
});

test('scrubOrgName masks any email-looking token, including exotic local parts', () => {
    assert.equal(accounts.scrubOrgName("O'Brien@corp.example.com's Organization"), "O***@corp.example.com's Organization");
    assert.equal(accounts.scrubOrgName('"weird"@example.com team'), '"***@example.com team');
    assert.equal(accounts.scrubOrgName('a+b@c.io and d@e.org'), 'a***@c.io and d***@e.org');
    assert.equal(accounts.scrubOrgName('x@localhost'), 'x***@localhost');
    const out = accounts.scrubOrgName("\u{1F600}me@example.com's Org");
    assert.equal(out, "\u{1F600}***@example.com's Org");
    for (const secret of ['brien', 'weird', 'alice.smith', 'b@c']) {
        assert.ok(!accounts.scrubOrgName(`${secret}@evil.example`).includes(secret + '@'));
    }
    assert.equal(accounts.scrubOrgName('   '), null);
    assert.equal(accounts.scrubOrgName(5), null);
    assert.equal(accounts.scrubOrgName('Acme \x1b[31mInc\x07'), 'Acme Inc', 'escape sequences stripped');
});

test('scrubOrgName truncates by code points (never splits a surrogate pair)', () => {
    const long = '\u{1F600}'.repeat(200);
    const out = accounts.scrubOrgName(long);
    assert.equal(Array.from(out).length, 120);
    assert.ok(out.isWellFormed());
});
