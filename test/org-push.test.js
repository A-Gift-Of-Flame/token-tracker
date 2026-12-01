'use strict';

// Org client wire format against a local mock: v2 envelope push, legacy
// fallback, `tt enroll`, and account/memberHint attachment through sync().

const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('node:http');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-org-home-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-org-root-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TOKEN_TRACKER_DIR = root;
delete process.env.CLAUDE_CONFIG_DIR;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const remote = require('../src/remote');
const store = require('../src/store');
const device = require('../src/device');
const accounts = require('../src/accounts');
const { sync } = require('../src/collectors');

const UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

async function mock({ legacyOnly = false, enrollStatus = 200, ingestReject = null, disclosure = null } = {}) {
    const ingest = [];
    const enrolls = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (req.url === '/api/enroll') {
                const body = JSON.parse(raw);
                enrolls.push(body);
                if (enrollStatus !== 200) return send(enrollStatus, { error: 'invalid or expired code' });
                return send(200, {
                    token: 'org-token', org: { slug: 'acme', name: 'Acme' },
                    member: { handle: 'alice', displayName: 'Alice', role: 'member' },
                    disclosure: disclosure || 'DISCLOSURE: tokens, cost, model, tool names, session id. Never prompts.',
                });
            }
            if (req.url === '/api/ingest') {
                if (req.headers.authorization !== 'Bearer org-token') return send(401, { error: 'unauthorized' });
                const body = JSON.parse(raw);
                ingest.push(body);
                if (ingestReject) return send(ingestReject.status, { error: ingestReject.error });
                if (!Array.isArray(body) && legacyOnly) return send(400, { error: 'body must be a JSON array' });
                const recs = Array.isArray(body) ? body : body.records;
                return send(200, { added: recs.length, duplicate: 0, invalid: 0, ...(Array.isArray(body) ? {} : { device: { id: 7, member: 'alice', org: 'acme' } }) });
            }
            res.writeHead(404).end();
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    process.env.TT_ENDPOINT = 'http://127.0.0.1:' + server.address().port;
    return { ingest, enrolls, close: () => new Promise((r) => server.close(r)) };
}

function rec(id) {
    return { id, ts: '2026-06-14T01:00:00Z', agent: 'claude-code', model: 'm', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, priced: false };
}

function resetPushState() {
    const st = store.loadState();
    delete st.remote;
    store.saveState(st);
}

test('enroll stores token + org/member (0600), prints disclosure verbatim, sends device', async () => {
    const api = await mock();
    try {
        const lines = [];
        const r = await remote.enroll('  TT-AAAA-BBBB-CCCC ', { log: (m) => lines.push(m), force: true });
        assert.equal(api.enrolls[0].code, 'TT-AAAA-BBBB-CCCC');
        assert.equal(api.enrolls[0].device.deviceId, device.loadDevice().deviceId);
        assert.equal(api.enrolls[0].device.os, process.platform);
        assert.ok(lines.includes('DISCLOSURE: tokens, cost, model, tool names, session id. Never prompts.'));
        const cfg = remote.loadRemote();
        assert.equal(cfg.token, 'org-token');
        assert.equal(cfg.autoPush, true);
        assert.deepEqual(cfg.org, { slug: 'acme', name: 'Acme' });
        assert.equal(cfg.member.handle, 'alice');
        assert.equal(r.member.role, 'member');
        if (process.platform !== 'win32') assert.equal(fs.statSync(remote.REMOTE_FILE).mode & 0o777, 0o600);

        const s = remote.remoteStatus();
        assert.equal(s.org.slug, 'acme');
        assert.equal(s.member.handle, 'alice');
        assert.equal(s.deviceId, device.loadDevice().deviceId);

        // toggling auto-push keeps org/member
        remote.saveRemote({ ...remote.loadRemote(), autoPush: false });
        assert.equal(remote.loadRemote().org.slug, 'acme');
    } finally { await api.close(); }
});

test('enroll surfaces server rejection and saves nothing new', async () => {
    const api = await mock({ enrollStatus: 400 });
    try {
        const before = fs.readFileSync(remote.REMOTE_FILE, 'utf8');
        await assert.rejects(() => remote.enroll('TT-BAD', { log() {}, force: true }), /invalid or expired code/);
        assert.equal(fs.readFileSync(remote.REMOTE_FILE, 'utf8'), before);
        await assert.rejects(() => remote.enroll('', { log() {} }), /enrollment code/);
    } finally { await api.close(); }
});

test('push sends the v2 envelope {v,device,accounts,records} and batches', async () => {
    const api = await mock();
    try {
        resetPushState();
        fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
        fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: UUID, emailAddress: 'alice@example.com' } }));
        const AK = accounts.accountKey('anthropic', UUID);
        store.append([{ ...rec('e1'), account: AK }, { ...rec('e2'), account: AK }, { ...rec('e3'), account: AK }]);
        const res = await remote.push({ batchSize: 2 });
        assert.equal(res.pushed, 3);
        assert.equal(res.added, 3);
        assert.equal(api.ingest.length, 2, 'two batches');
        const env = api.ingest[0];
        assert.equal(env.v, 2);
        assert.equal(env.records.length, 2);
        assert.equal(env.device.deviceId, device.loadDevice().deviceId);
        assert.ok(env.device.hostname && env.device.osUser && /^token-tracker@/.test(env.device.client));
        assert.equal(env.accounts.length, 1);
        assert.equal(env.accounts[0].accountKey, accounts.accountKey('anthropic', UUID));
        assert.equal(env.accounts[0].emailMasked, 'a***@example.com');
        assert.ok(!JSON.stringify(env).includes('alice@example.com'));
        assert.ok(!JSON.stringify(env).includes(UUID));
        assert.deepEqual(store.loadState().remote.device, { member: 'alice', org: 'acme' });
        // offsets advanced: nothing left
        assert.equal((await remote.push()).pushed, 0);
    } finally { await api.close(); }
});

test('legacy server: 400 on envelope falls back to bare array once and is remembered', async () => {
    const api = await mock({ legacyOnly: true });
    try {
        resetPushState();
        store.append([rec('l1'), rec('l2')]);
        const first = await remote.push();
        assert.ok(first.added >= 2);
        // attempt 1 = envelope (400), attempt 2 = bare array
        assert.equal(api.ingest.length, 2);
        assert.equal(Array.isArray(api.ingest[0]), false);
        assert.equal(Array.isArray(api.ingest[1]), true);
        assert.equal(api.ingest[1].length, api.ingest[0].records.length, 'same chunk retried');
        assert.ok(store.loadState().remote.legacyAt, 'remembered in state');
        assert.equal(remote.remoteStatus().envelope, 'legacy');

        store.append([rec('l3')]);
        await remote.push();
        assert.equal(api.ingest.length, 3, 'no envelope retry while legacy is remembered');
        assert.equal(Array.isArray(api.ingest[2]), true);
        assert.equal(api.ingest[2][0].id, 'l3');
    } finally { await api.close(); }
});

test('legacy mark expires after 24h so an upgraded server gets the envelope again', async () => {
    const api = await mock();
    try {
        const st = store.loadState();
        st.remote = { ...st.remote, legacyAt: new Date(Date.now() - 25 * 3600e3).toISOString() };
        store.saveState(st);
        store.append([rec('x1')]);
        await remote.push();
        assert.equal(Array.isArray(api.ingest[0]), false, 'envelope re-probed');
        assert.equal(store.loadState().remote.legacyAt, undefined, 'legacy flag cleared on success');
    } finally { await api.close(); }
});

test('sync attaches account + session + memberHint to Claude records and pushes them', async () => {
    const api = await mock();
    try {
        resetPushState();
        remote.saveRemote({ token: 'org-token', autoPush: true });
        const proj = path.join(home, '.claude', 'projects', 'p');
        fs.mkdirSync(proj, { recursive: true });
        const tfile = path.join(proj, 's.jsonl');
        fs.writeFileSync(tfile, JSON.stringify({
            type: 'assistant', requestId: 'rq1', sessionId: 'sess-z', isSidechain: true, timestamp: '2026-06-14T05:00:00.000Z', cwd: '/w/proj',
            message: { model: 'claude-opus-4', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'tool_use', name: 'Grep' }] },
        }) + '\n');
        const old = new Date(Date.now() - 120000);
        fs.utimesSync(tfile, old, old);
        fs.writeFileSync(path.join(root, 'sessions-map.jsonl'), JSON.stringify({ session: 'sess-z', member: 'bob', ts: 'x' }) + '\n');
        const res = await sync({ offline: true });
        assert.equal(res.total, 1);
        assert.ok(res.push, res.pushError);
        const pushed = api.ingest[api.ingest.length - 1].records.find((r) => r.id === 'claude-code:rq1');
        assert.equal(pushed.account, accounts.accountKey('anthropic', UUID));
        assert.equal(pushed.session, 'sess-z');
        assert.equal(pushed.sidechain, true);
        assert.deepEqual(pushed.tools, { Grep: 1 });
        assert.equal(pushed.memberHint, 'bob');
        assert.equal(pushed.project, 'proj');
    } finally { await api.close(); }
});

// --- legacy fallback signal --------------------------------------------------

// Empty local ledger + push state so a test sees exactly the records it appends.
function freshStore() {
    fs.rmSync(path.join(root, 'data'), { recursive: true, force: true });
    resetPushState();
}

const batchOf = (n, tag) => Array.from({ length: n }, (_, i) => rec(tag + i));

test('validation 400 does NOT trigger the legacy fallback and does not advance offsets', async () => {
    const api = await mock({ ingestReject: { status: 400, error: 'record 3: ts must be an ISO date' } });
    try {
        freshStore();
        store.append(batchOf(3, 'v'));
        await assert.rejects(() => remote.push({ log() {} }), (err) => err.status === 400 && /ISO date/.test(err.message));
        assert.equal(api.ingest.length, 1, 'no bare-array retry');
        assert.equal(Array.isArray(api.ingest[0]), false);
        const st = store.loadState();
        assert.equal((st.remote || {}).legacyAt, undefined, 'not marked legacy');
        assert.deepEqual((st.remote || {}).offsets || {}, {}, 'offsets not advanced');
        assert.equal(remote.remoteStatus().envelope, 'v2');
    } finally { await api.close(); }
    // once the server accepts, the very same records go out
    const ok = await mock();
    try {
        const res = await remote.push();
        assert.equal(res.pushed, 3);
        assert.equal(Array.isArray(ok.ingest[0]), false, 'envelope (device + attribution) still used');
    } finally { await ok.close(); }
});

test('a v2 server saying the envelope is malformed is not a legacy server', async () => {
    const api = await mock({ ingestReject: { status: 400, error: 'body must be a JSON array or a v2 envelope' } });
    try {
        freshStore();
        store.append(batchOf(2, 'm'));
        await assert.rejects(() => remote.push({ log() {} }), /v2 envelope/);
        assert.equal(api.ingest.length, 1);
        assert.equal((store.loadState().remote || {}).legacyAt, undefined);
    } finally { await api.close(); }
});

test('isLegacyRejection matches only the old server\'s exact array-only error', () => {
    const yes = (msg) => remote.isLegacyRejection({ status: 400, serverError: msg });
    assert.equal(yes('body must be a JSON array'), true);
    assert.equal(yes('Body must be a JSON array.'), true);
    assert.equal(yes('body must be a JSON array or a v2 envelope'), false);
    assert.equal(yes('ts invalid'), false);
    assert.equal(yes(''), false);
    assert.equal(remote.isLegacyRejection({ status: 413, serverError: 'body must be a JSON array' }), false);
    assert.equal(remote.isLegacyRejection(null), false);
});

test('legacy fallback is logged', async () => {
    const api = await mock({ legacyOnly: true });
    try {
        freshStore();
        store.append(batchOf(2, 'lg'));
        const logs = [];
        await remote.push({ log: (m) => logs.push(m) });
        assert.equal(logs.length, 1);
        assert.match(logs[0], /legacy/i);
        assert.match(logs[0], /not sent/);
    } finally { await api.close(); }
});

// --- envelope accounts -------------------------------------------------------

function seedAccounts(entries) {
    const accts = {};
    for (const [key, ageDays] of entries) {
        accts[key] = {
            accountKey: key, provider: 'anthropic', plan: 'max', tier: null, orgName: null,
            emailMasked: key[0] + '***@x.io', lastSeen: new Date(Date.now() - ageDays * 24 * 3600e3).toISOString(),
        };
    }
    fs.writeFileSync(accounts.ACCOUNTS_FILE, JSON.stringify({ accounts: accts }));
}

test('envelope sends only accounts referenced by records in that batch', async () => {
    const api = await mock();
    try {
        freshStore();
        // no detectable logins on this temp HOME, so the seeded cache is what exists
        fs.rmSync(path.join(home, '.claude.json'), { force: true });
        seedAccounts([['aaaaaaaaaaaaaaaa', 1], ['bbbbbbbbbbbbbbbb', 1], ['cccccccccccccccc', 1]]);
        store.append([
            { ...rec('a1'), account: 'aaaaaaaaaaaaaaaa' },
            { ...rec('a2'), account: 'aaaaaaaaaaaaaaaa' },
            { ...rec('b1'), account: 'bbbbbbbbbbbbbbbb' },
            rec('n1'), // no account at all
        ]);
        await remote.push({ batchSize: 2 });
        assert.equal(api.ingest.length, 2);
        assert.deepEqual(api.ingest[0].accounts.map((a) => a.accountKey), ['aaaaaaaaaaaaaaaa']);
        assert.deepEqual(api.ingest[1].accounts.map((a) => a.accountKey), ['bbbbbbbbbbbbbbbb'], 'c is never sent');
        for (const e of api.ingest) assert.ok(!JSON.stringify(e.accounts).includes('cccccccc'));
    } finally { await api.close(); }
});

test('records without an account send an empty accounts list', async () => {
    const api = await mock();
    try {
        freshStore();
        seedAccounts([['dddddddddddddddd', 1]]);
        store.append([rec('na1')]);
        await remote.push();
        assert.deepEqual(api.ingest[0].accounts, []);
    } finally { await api.close(); }
});

test('accounts cache prunes entries not seen for 90 days (cache + envelope)', () => {
    seedAccounts([['eeeeeeeeeeeeeeee', 1], ['ffffffffffffffff', 120]]);
    assert.deepEqual(accounts.envelopeAccounts(['eeeeeeeeeeeeeeee', 'ffffffffffffffff']).map((a) => a.accountKey), ['eeeeeeeeeeeeeeee'],
        'stale entry is never sent even if referenced');
    accounts.remember({ anthropic: { accountKey: 'gggggggggggggggg', provider: 'anthropic', plan: null, tier: null, orgName: null, emailMasked: null } });
    const cache = JSON.parse(fs.readFileSync(accounts.ACCOUNTS_FILE, 'utf8'));
    assert.deepEqual(Object.keys(cache.accounts).sort(), ['eeeeeeeeeeeeeeee', 'gggggggggggggggg']);
});

// --- enroll over an existing token --------------------------------------------

test('enroll refuses to replace an existing sign-in without --force, before contacting the server', async () => {
    const api = await mock();
    try {
        fs.rmSync(remote.REMOTE_BACKUP, { force: true });
        remote.saveRemote({ token: 'personal-token', autoPush: true });
        const before = fs.readFileSync(remote.REMOTE_FILE, 'utf8');
        const calls = api.enrolls.length;
        await assert.rejects(() => remote.enroll('TT-AAAA-BBBB-CCCC', { log() {} }), /already signed in[\s\S]*--force/);
        await assert.rejects(() => remote.enroll('TT-AAAA-BBBB-CCCC', { log() {}, confirm: async () => false }), /--force/);
        assert.equal(api.enrolls.length, calls, 'enrollment code not redeemed');
        assert.equal(fs.readFileSync(remote.REMOTE_FILE, 'utf8'), before, 'remote.json untouched');
        assert.equal(fs.existsSync(remote.REMOTE_BACKUP), false);
    } finally { await api.close(); }
});

test('enroll --force (or a confirmed prompt) replaces it, keeps a 0600 backup, and `restore` brings it back', async () => {
    const api = await mock();
    try {
        fs.rmSync(remote.REMOTE_BACKUP, { force: true });
        remote.saveRemote({ token: 'personal-token', autoPush: false });
        let asked = '';
        await remote.enroll('TT-AAAA-BBBB-CCCC', { log() {}, confirm: async (q) => { asked = q; return true; } });
        assert.match(asked, /already signed in/);
        assert.equal(remote.loadRemote().token, 'org-token');
        const bak = JSON.parse(fs.readFileSync(remote.REMOTE_BACKUP, 'utf8'));
        assert.equal(bak.token, 'personal-token');
        if (process.platform !== 'win32') assert.equal(fs.statSync(remote.REMOTE_BACKUP).mode & 0o777, 0o600);

        const r = remote.restoreRemote();
        assert.equal(r.autoPush, false);
        assert.equal(remote.loadRemote().token, 'personal-token');
        assert.equal(JSON.parse(fs.readFileSync(remote.REMOTE_BACKUP, 'utf8')).token, 'org-token', 'swap: restore is reversible');
        if (process.platform !== 'win32') assert.equal(fs.statSync(remote.REMOTE_FILE).mode & 0o777, 0o600);

        // --force path
        await remote.enroll('TT-AAAA-BBBB-CCCC', { log() {}, force: true });
        assert.equal(remote.loadRemote().token, 'org-token');
        assert.equal(JSON.parse(fs.readFileSync(remote.REMOTE_BACKUP, 'utf8')).token, 'personal-token');

        fs.rmSync(remote.REMOTE_BACKUP);
        assert.throws(() => remote.restoreRemote(), /no previous sign-in/);
    } finally { await api.close(); }
});

test('re-enrolling with the same token does not overwrite the backup of the real previous sign-in', async () => {
    const api = await mock();
    try {
        remote.saveRemote({ token: 'personal-token' });
        await remote.enroll('TT-AAAA-BBBB-CCCC', { log() {}, force: true });
        await remote.enroll('TT-AAAA-BBBB-CCCC', { log() {}, force: true }); // server hands back org-token again
        assert.equal(JSON.parse(fs.readFileSync(remote.REMOTE_BACKUP, 'utf8')).token, 'personal-token');
    } finally { await api.close(); }
});

// --- terminal safety -----------------------------------------------------------

test('server-supplied disclosure and errors are stripped of escape/control characters', async () => {
    const evil = 'Collected: tokens.\x1b[2J\x1b[31m RED\x1b]0;pwned\x07\nline two\x07\x00\u202etxt';
    const api = await mock({ disclosure: evil });
    try {
        const lines = [];
        const r = await remote.enroll('TT-AAAA-BBBB-CCCC', { log: (m) => lines.push(m), force: true });
        const out = lines.join('\n');
        assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/.test(out), 'no control/bidi chars printed: ' + JSON.stringify(out));
        assert.ok(out.includes('Collected: tokens.'));
        assert.ok(out.includes('line two'), 'newlines inside the disclosure are kept');
        assert.ok(!out.includes('pwned'), 'OSC payload dropped');
        assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(r.disclosure));
    } finally { await api.close(); }
    const bad = await mock({ ingestReject: { status: 500, error: 'oops \x1b[31mred\x1b]8;;http://evil\x07link' } });
    try {
        freshStore();
        store.append(batchOf(1, 'esc'));
        await assert.rejects(() => remote.push({ log() {} }), (err) => !/[\u0000-\u001f\u007f-\u009f]/.test(err.message) && /oops/.test(err.message));
    } finally { await bad.close(); }
});

// --- TT_ENDPOINT hardening ------------------------------------------------------

test('TT_ENDPOINT must be https unless the host is loopback', () => {
    const prev = process.env.TT_ENDPOINT;
    try {
        const ok = (v) => { process.env.TT_ENDPOINT = v; return remote.endpoint(); };
        assert.equal(ok('https://tt.example.org/'), 'https://tt.example.org');
        assert.equal(ok('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
        assert.equal(ok('http://127.1.2.3'), 'http://127.1.2.3');
        assert.equal(ok('http://localhost:3000'), 'http://localhost:3000');
        assert.equal(ok('http://dev.localhost'), 'http://dev.localhost');
        assert.equal(ok('http://[::1]:9000'), 'http://[::1]:9000');
        for (const bad of ['http://tt.example.org', 'http://192.168.1.5:8080', 'http://10.0.0.2', 'http://127.0.0.1.evil.com',
            'http://localhost.evil.com', 'ftp://127.0.0.1', 'file:///etc/passwd', 'not a url', 'https://user:pw@tt.example.org']) {
            process.env.TT_ENDPOINT = bad;
            assert.throws(() => remote.endpoint(), /TT_ENDPOINT/, bad);
        }
        delete process.env.TT_ENDPOINT;
        assert.equal(remote.endpoint(), remote.DEFAULT_ENDPOINT);
        assert.equal(remote.endpointInfo().overridden, false);
    } finally {
        if (prev === undefined) delete process.env.TT_ENDPOINT; else process.env.TT_ENDPOINT = prev;
    }
});

test('push and enroll refuse a cleartext remote endpoint before sending anything', async () => {
    const prev = process.env.TT_ENDPOINT;
    process.env.TT_ENDPOINT = 'http://tt.example.org';
    try {
        remote.saveRemote({ token: 'org-token' });
        store.append(batchOf(1, 'cl'));
        await assert.rejects(() => remote.push({ log() {} }), /https/);
        await assert.rejects(() => remote.enroll('TT-AAAA-BBBB-CCCC', { log() {}, force: true }), /https/);
    } finally {
        if (prev === undefined) delete process.env.TT_ENDPOINT; else process.env.TT_ENDPOINT = prev;
    }
});

test('remoteStatus flags an overridden endpoint', () => {
    const prev = process.env.TT_ENDPOINT;
    try {
        remote.saveRemote({ token: 'org-token' });
        process.env.TT_ENDPOINT = 'http://127.0.0.1:1';
        let s = remote.remoteStatus();
        assert.equal(s.endpointOverridden, true);
        assert.equal(s.endpoint, 'http://127.0.0.1:1');
        delete process.env.TT_ENDPOINT;
        s = remote.remoteStatus();
        assert.equal(s.endpointOverridden, false);
        assert.equal(s.endpoint, remote.DEFAULT_ENDPOINT);
        process.env.TT_ENDPOINT = 'http://evil.example.org';
        s = remote.remoteStatus();
        assert.match(s.endpointError, /https/);
    } finally {
        if (prev === undefined) delete process.env.TT_ENDPOINT; else process.env.TT_ENDPOINT = prev;
    }
});
