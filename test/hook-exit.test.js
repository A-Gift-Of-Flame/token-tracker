'use strict';

// `tt hook session-start` must never stall Claude startup: it exits 0 promptly
// even when the parent keeps stdin open, caps what it reads, and keeps
// sessions-map.jsonl bounded.

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-hook-root-'));
process.env.TOKEN_TRACKER_DIR = root;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const attr = require('../src/attribution');
const { readStdinJson } = require('../src/presence/session-end');
const { PassThrough } = require('node:stream');

const TT = path.join(__dirname, '..', 'bin', 'tt.js');

// Runs the real CLI hook with stdin kept open (never ended) unless `end`.
function runHookProcess({ write, end = false, member = 'bob', env = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-hook-run-'));
    const child = spawn(process.execPath, [TT, 'hook', 'session-start'], {
        env: { ...process.env, HOME: dir, USERPROFILE: dir, TOKEN_TRACKER_DIR: path.join(dir, 'tt'), TT_MEMBER: member, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.on('error', () => {});
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    const t0 = Date.now();
    if (write) child.stdin.write(write);
    if (end) child.stdin.end();
    return new Promise((resolve) => {
        const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 6000);
        child.on('exit', (code, signal) => {
            clearTimeout(killer);
            const map = path.join(dir, 'tt', 'sessions-map.jsonl');
            resolve({ code, signal, ms: Date.now() - t0, stdout, map: fs.existsSync(map) ? fs.readFileSync(map, 'utf8') : null });
        });
    });
}

test('hook exits 0 in <2s with stdin held open and no data at all', async () => {
    const r = await runHookProcess({});
    assert.equal(r.code, 0);
    assert.ok(r.ms < 2000, 'took ' + r.ms + 'ms');
    assert.equal(r.stdout, '', 'never prints (stdout is injected into the Claude session)');
});

test('hook with a complete payload and stdin held open records the session and exits promptly', async () => {
    const r = await runHookProcess({ write: JSON.stringify({ session_id: 'sess-1' }) });
    assert.equal(r.code, 0);
    assert.ok(r.ms < 2000, 'took ' + r.ms + 'ms');
    assert.equal(JSON.parse(r.map.trim()).session, 'sess-1');
    assert.equal(JSON.parse(r.map.trim()).member, 'bob');
});

test('hook with an endless/oversize stdin and a partial payload still exits 0 quickly, writes nothing', async () => {
    const r = await runHookProcess({ write: '{"session_id": "x"' + ' '.repeat(300 * 1024) });
    assert.equal(r.code, 0);
    assert.ok(r.ms < 2000, 'took ' + r.ms + 'ms');
    assert.equal(r.map, null);
});

test('hook never throws to Claude: garbage stdin, unwritable ROOT => still exit 0', async () => {
    const r = await runHookProcess({ write: 'not json', end: true });
    assert.equal(r.code, 0);
    assert.equal(r.map, null);
    const bad = await runHookProcess({ write: JSON.stringify({ session_id: 's' }), end: true, env: { TOKEN_TRACKER_DIR: path.join(__filename, 'not-a-dir') } }); // ENOTDIR
    assert.equal(bad.code, 0);
    assert.equal(bad.stdout, '');
});

test('runHook calls exit(0) after writing (so the event loop cannot keep it alive)', async () => {
    const mapFile = path.join(root, 'rh-map.jsonl');
    const codes = [];
    const stdin = new PassThrough(); // never ended
    stdin.write(JSON.stringify({ session_id: 'rh-1' }));
    const handled = await attr.runHook('session-start', { stdin, mapFile, env: { TT_MEMBER: 'amy' }, exit: (c) => codes.push(c) });
    assert.equal(handled, true);
    assert.deepEqual(codes, [0]);
    assert.equal(attr.loadSessionMap(mapFile).get('rh-1'), 'amy');
    assert.equal(await attr.runHook('bogus', { exit: (c) => codes.push(c) }), false);
});

test('readStdinJson: hard timeout, byte cap, non-object payloads are {}', async () => {
    const held = new PassThrough();
    const t0 = Date.now();
    assert.deepEqual(await readStdinJson(held, 150), {});
    assert.ok(Date.now() - t0 < 1000);
    const big = new PassThrough();
    big.write('{"a":"' + 'x'.repeat(5000));
    assert.deepEqual(await readStdinJson(big, 2000, 1024), {}, 'over the byte cap');
    const arr = new PassThrough();
    arr.end('[1,2]');
    assert.deepEqual(await readStdinJson(arr, 500), {});
});

test('sessions-map.jsonl is created 0600 and pruned of old entries once it grows', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-map-'));
    const mapFile = path.join(dir, 'sessions-map.jsonl');
    const env = { TT_MEMBER: 'bob' };
    const now = Date.parse('2026-12-01T12:00:00Z');
    attr.recordSessionStart({ session_id: 'first' }, { mapFile, env, now });
    if (process.platform !== 'win32') assert.equal(fs.statSync(mapFile).mode & 0o777, 0o600);

    const day = 24 * 3600 * 1000;
    const lines = [];
    for (let i = 0; i < 3000; i++) {
        lines.push(JSON.stringify({ session: 'old-' + i, member: 'bob', ts: new Date(now - 60 * day).toISOString() }));
    }
    for (let i = 0; i < 5; i++) {
        lines.push(JSON.stringify({ session: 'new-' + i, member: 'bob', ts: new Date(now - 2 * day).toISOString() }));
    }
    lines.push('{garbage');
    fs.writeFileSync(mapFile, lines.join('\n') + '\n');
    assert.ok(fs.statSync(mapFile).size > 128 * 1024);

    attr.recordSessionStart({ session_id: 'fresh' }, { mapFile, env, now });
    const map = attr.loadSessionMap(mapFile);
    assert.equal(map.has('old-0'), false, 'entries older than 30 days dropped');
    assert.equal(map.has('new-4'), true);
    assert.equal(map.get('fresh'), 'bob');
    assert.ok(fs.statSync(mapFile).size < 2048);
});

test('sessions-map.jsonl is capped even when every entry is recent', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-map2-'));
    const mapFile = path.join(dir, 'm.jsonl');
    const now = Date.now();
    const ts = new Date(now).toISOString();
    const lines = [];
    for (let i = 0; i < 6000; i++) lines.push(JSON.stringify({ session: 's-' + i, member: 'bob', ts }));
    fs.writeFileSync(mapFile, lines.join('\n') + '\n');
    attr.recordSessionStart({ session_id: 'z' }, { mapFile, env: { TT_MEMBER: 'bob' }, now });
    const kept = fs.readFileSync(mapFile, 'utf8').split('\n').filter(Boolean);
    assert.ok(kept.length <= 2001, 'kept ' + kept.length);
    assert.equal(attr.loadSessionMap(mapFile).get('s-5999'), 'bob', 'newest survive');
});
