'use strict';

// File modes at creation, device.json first-run race, `tt login -`, endpoint
// reporting in `tt remote status`, and the shared control-character stripper.
// Everything runs against throwaway HOME/TOKEN_TRACKER_DIR dirs.

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('node:child_process');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stripControl } = require('../src/sanitize');

const TT = path.join(__dirname, '..', 'bin', 'tt.js');
const SRC = path.join(__dirname, '..', 'src');
const posix = process.platform !== 'win32';

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function envFor(home, extra = {}) {
    const e = { ...process.env, HOME: home, USERPROFILE: home, TOKEN_TRACKER_DIR: path.join(home, 'tt-root'), ...extra };
    delete e.TT_ENDPOINT; delete e.CLAUDE_CONFIG_DIR;
    return { ...e, ...extra };
}
const modeOf = (p) => fs.statSync(p).mode & 0o777;

function runNode(code, env) {
    return spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8' });
}

test('ROOT and data dirs are created 0700; secret files 0600 at creation', { skip: !posix }, () => {
    const home = tmp('tt-mode-');
    const env = envFor(home);
    const root = env.TOKEN_TRACKER_DIR;
    const r = runNode(`
        process.umask(0o022);
        const remote = require(${JSON.stringify(path.join(SRC, 'remote'))});
        const device = require(${JSON.stringify(path.join(SRC, 'device'))});
        const accounts = require(${JSON.stringify(path.join(SRC, 'accounts'))});
        const store = require(${JSON.stringify(path.join(SRC, 'store'))});
        remote.saveRemote({ token: 'one' });
        remote.saveRemote({ token: 'two' }, { backup: true });
        device.loadDevice();
        accounts.remember({ anthropic: { accountKey: 'k'.repeat(16), provider: 'anthropic', plan: null, tier: null, orgName: null, emailMasked: null } });
        store.append([{ id: 'x', ts: '2026-06-14T01:00:00Z', agent: 'a', model: 'm', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, priced: false }]);
        store.saveState({ remote: {} });
        require(${JSON.stringify(path.join(SRC, 'attribution'))}).recordSessionStart({ session_id: 's1' }, { env: { TT_MEMBER: 'bob' } });
    `, env);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(modeOf(root), 0o700, 'ROOT');
    assert.equal(modeOf(path.join(root, 'data')), 0o700, 'data dir');
    for (const f of ['remote.json', 'remote.json.bak', 'device.json', 'accounts.json', 'state.json', 'sessions-map.jsonl']) {
        assert.equal(modeOf(path.join(root, f)), 0o600, f);
    }
    assert.deepEqual(fs.readdirSync(root).filter((n) => n.endsWith('.tmp')), [], 'no temp files left');
});

test('secret temp files are born 0600 (never visible with a wider mode)', { skip: !posix }, () => {
    // Spy on the open flags/mode used by the atomic writer.
    const home = tmp('tt-born-');
    const env = envFor(home);
    const r = runNode(`
        process.umask(0o022);
        const fs = require('fs');
        const seen = [];
        const open = fs.openSync;
        fs.openSync = function (p, flags, mode) { if (String(p).endsWith('.tmp')) seen.push([flags, mode]); return open.apply(this, arguments); };
        require(${JSON.stringify(path.join(SRC, 'remote'))}).saveRemote({ token: 't' });
        require(${JSON.stringify(path.join(SRC, 'accounts'))}).remember({ anthropic: { accountKey: 'z'.repeat(16), provider: 'anthropic' } });
        console.log(JSON.stringify(seen));
    `, env);
    assert.equal(r.status, 0, r.stderr);
    const seen = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.ok(seen.length >= 2);
    for (const [flags, mode] of seen) { assert.equal(flags, 'wx'); assert.equal(mode, 0o600); }
});

test('device.json: concurrent first runs agree on one deviceId (exclusive create + re-read)', async () => {
    const home = tmp('tt-race-');
    const env = envFor(home);
    const script = `
        const d = require(${JSON.stringify(path.join(SRC, 'device'))});
        process.stdout.write(d.loadDevice().deviceId);
    `;
    const runs = Array.from({ length: 8 }, () => new Promise((resolve) => {
        const c = spawn(process.execPath, ['-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        c.stdout.on('data', (d) => { out += d; });
        c.on('exit', () => resolve(out));
    }));
    const ids = await Promise.all(runs);
    assert.equal(new Set(ids).size, 1, 'all processes got the same id: ' + ids.join(','));
    const onDisk = JSON.parse(fs.readFileSync(path.join(env.TOKEN_TRACKER_DIR, 'device.json'), 'utf8'));
    assert.equal(onDisk.deviceId, ids[0]);
    if (posix) assert.equal(modeOf(path.join(env.TOKEN_TRACKER_DIR, 'device.json')), 0o600);
});

test('device.json: a corrupt file is moved aside (kept), not silently overwritten, and a fresh id is created', () => {
    const home = tmp('tt-corrupt-');
    const env = envFor(home);
    fs.mkdirSync(env.TOKEN_TRACKER_DIR, { recursive: true });
    fs.writeFileSync(path.join(env.TOKEN_TRACKER_DIR, 'device.json'), '{not json');
    const r = runNode(`process.stdout.write(require(${JSON.stringify(path.join(SRC, 'device'))}).loadDevice().deviceId)`, env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^[0-9a-f-]{36}$/);
    const names = fs.readdirSync(env.TOKEN_TRACKER_DIR);
    assert.ok(names.some((n) => n.startsWith('device.json.invalid-')), names.join(','));
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.TOKEN_TRACKER_DIR, 'device.json'), 'utf8')).deviceId, r.stdout);
});

function runTT(args, { input, env }) {
    return spawnSync(process.execPath, [TT, ...args], { env, encoding: 'utf8', input, timeout: 20000 });
}

test('tt login - reads the token from stdin; argv token warns about shell history', () => {
    const home = tmp('tt-login-');
    const env = envFor(home, { TT_ENDPOINT: 'http://127.0.0.1:1' });
    const viaStdin = runTT(['login', '-'], { input: 'tt_secret_stdin_token\n', env });
    assert.equal(viaStdin.status, 0, viaStdin.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.TOKEN_TRACKER_DIR, 'remote.json'), 'utf8')).token, 'tt_secret_stdin_token');
    assert.ok(!/history/i.test(viaStdin.stderr), 'no warning when stdin is used');
    assert.ok(!viaStdin.stdout.includes('tt_secret_stdin_token'), 'token never echoed');

    const viaArgv = runTT(['login', 'tt_argv_token'], { env });
    assert.equal(viaArgv.status, 0, viaArgv.stderr);
    assert.match(viaArgv.stderr, /shell history/);
    assert.match(viaArgv.stderr, /tt login -/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.TOKEN_TRACKER_DIR, 'remote.json'), 'utf8')).token, 'tt_argv_token');
    // replaced token is kept for restore
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.TOKEN_TRACKER_DIR, 'remote.json.bak'), 'utf8')).token, 'tt_secret_stdin_token');
});

test('tt login - with empty stdin fails without writing', () => {
    const home = tmp('tt-login-empty-');
    const env = envFor(home, { TT_ENDPOINT: 'http://127.0.0.1:1' });
    const r = runTT(['login', '-'], { input: '\n\n', env });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /no token on stdin/);
    assert.equal(fs.existsSync(path.join(env.TOKEN_TRACKER_DIR, 'remote.json')), false);
});

test('tt enroll over an existing token exits non-zero without --force (non-interactive)', () => {
    const home = tmp('tt-enroll-');
    const env = envFor(home, { TT_ENDPOINT: 'http://127.0.0.1:1' }); // nothing listens: must fail BEFORE any request
    runTT(['login', '-'], { input: 'personal\n', env });
    const r = runTT(['enroll', 'TT-AAAA-BBBB-CCCC'], { env });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /already signed in/);
    assert.match(r.stderr, /--force/);
    assert.ok(!/ECONNREFUSED/.test(r.stderr), 'did not try to contact the server');
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.TOKEN_TRACKER_DIR, 'remote.json'), 'utf8')).token, 'personal');
});

test('tt remote status prints the active endpoint and flags a TT_ENDPOINT override; restore command works', () => {
    const home = tmp('tt-status-');
    const env = envFor(home, { TT_ENDPOINT: 'http://127.0.0.1:1' });
    runTT(['login', '-'], { input: 'tok1\n', env });
    runTT(['login', '-'], { input: 'tok2\n', env });
    const st = runTT(['remote', 'status'], { env });
    assert.equal(st.status, 0, st.stderr);
    assert.match(st.stdout, /endpoint: http:\/\/127\.0\.0\.1:1 .*OVERRIDDEN by TT_ENDPOINT/);
    const restored = runTT(['remote', 'restore'], { env });
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.TOKEN_TRACKER_DIR, 'remote.json'), 'utf8')).token, 'tok1');

    const plain = runTT(['remote', 'status'], { env: envFor(home) });
    assert.ok(!/OVERRIDDEN/.test(plain.stdout));
    assert.match(plain.stdout, /endpoint: https:\/\/tt\.agiftofflame\.com/);
    const bad = runTT(['remote', 'status'], { env: envFor(home, { TT_ENDPOINT: 'http://tt.example.org' }) });
    assert.match(bad.stdout, /warning: TT_ENDPOINT must use https/);
});

test('stripControl removes ANSI/OSC sequences, C0/C1 controls and bidi overrides', () => {
    assert.equal(stripControl('a\x1b[31mred\x1b[0m b'), 'ared b');
    assert.equal(stripControl('x\x1b]0;title\x07y'), 'xy');
    assert.equal(stripControl('x\x1b]8;;http://e\x1b\\link\x1b]8;;\x1b\\'), 'xlink');
    assert.equal(stripControl('tab\there\nnew'), 'tab here new');
    assert.equal(stripControl('tab\there\nnew', { keepNewlines: true }), 'tab\there\nnew');
    assert.equal(stripControl('a\u009bb\u0000c\u007fd'), 'a b c d'.replace(/ /g, ' '));
    assert.equal(stripControl('abc‮def'), 'abcdef');
    assert.equal(stripControl('line1\r\nline2', { keepNewlines: true }), 'line1\nline2');
    assert.equal(stripControl(null), '');
    assert.equal(stripControl('plain text 100%'), 'plain text 100%');
    assert.equal(stripControl('naïve \u{1F600}'), 'naïve \u{1F600}');
});
