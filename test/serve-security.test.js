'use strict';

// `tt serve` hardening: DNS-rebinding Host check, same-origin + per-run token on
// every mutating request, JSON only, no CORS, body cap, no prototype pollution.
// Runs against a temp HOME / TOKEN_TRACKER_DIR; nothing real is touched.

const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-serve-home-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-serve-root-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TOKEN_TRACKER_DIR = root;
delete process.env.CLAUDE_CONFIG_DIR;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../src/server');
const subs = require('../src/subscriptions');

let server;
let port;
let token;

function request({ method = 'GET', url = '/', headers = {}, body, host }) {
    return new Promise((resolve, reject) => {
        const h = { host: host === undefined ? '127.0.0.1:' + port : host, ...headers };
        for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        req.on('error', reject);
        if (body !== undefined) req.write(body);
        req.end();
    });
}

function goodPost(url, bodyObjOrRaw, over = {}) {
    const raw = typeof bodyObjOrRaw === 'string' ? bodyObjOrRaw : JSON.stringify(bodyObjOrRaw);
    return request({
        method: 'POST',
        url,
        body: raw,
        headers: {
            origin: 'http://127.0.0.1:' + port,
            'x-tt-token': token,
            'content-type': 'application/json',
            ...over,
        },
    });
}

before(async () => {
    server = createServer({ offline: true, interval: 0 });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    const page = await request({ url: '/' });
    token = /const TOKEN = "([0-9a-f]{64})"/.exec(page.body)[1];
});

after(() => new Promise((resolve) => server.close(resolve)));

test('page: served on loopback Host with CSP, no CORS headers, token injected', async () => {
    const r = await request({ url: '/' });
    assert.equal(r.status, 200);
    assert.match(r.headers['content-security-policy'], /default-src 'none'/);
    assert.match(r.headers['content-security-policy'], /script-src 'nonce-/);
    assert.equal(r.headers['access-control-allow-origin'], undefined);
    assert.match(r.body, /<script nonce="[^"]+">/);
    assert.ok(!r.body.includes('__TT_TOKEN__'), 'placeholder replaced');
    const api = await request({ url: '/api/month' });
    assert.equal(api.status, 200);
    assert.equal(api.headers['access-control-allow-origin'], undefined);
});

test('loopback Host spellings with the bound port are accepted', async () => {
    for (const host of ['localhost:' + port, '127.0.0.1:' + port, '[::1]:' + port]) {
        const r = await request({ url: '/api/month', host });
        assert.equal(r.status, 200, host);
    }
});

test('DNS rebinding: foreign Host, wrong port or empty Host is rejected on every route', async () => {
    for (const host of ['evil.example:' + port, 'evil.example', '127.0.0.1:' + (port + 1), 'localhost.evil.example:' + port,
        '127.0.0.1.evil.example:' + port, '0.0.0.0:' + port]) {
        for (const url of ['/', '/api/month', '/api/subscriptions', '/api/subsidy']) {
            const r = await request({ url, host });
            assert.equal(r.status, 403, host + ' ' + url);
            assert.doesNotMatch(r.body, /const TOKEN/);
        }
    }
});

test('a request with no Host header at all is rejected', async () => {
    const net = require('net');
    const text = await new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => sock.write('GET /api/month HTTP/1.0\r\n\r\n'));
        let d = '';
        sock.on('data', (c) => { d += c; });
        sock.on('end', () => resolve(d));
        sock.on('error', reject);
    });
    assert.match(text, /^HTTP\/1\.[01] 403/);
});

test('browser-labelled cross-site requests are refused', async () => {
    const r = await request({ url: '/api/month', headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(r.status, 403);
    const ok = await request({ url: '/api/month', headers: { 'sec-fetch-site': 'same-origin' } });
    assert.equal(ok.status, 200);
});

test('POST without Origin is rejected', async () => {
    const r = await request({
        method: 'POST', url: '/api/subscriptions', body: '{"fees":{"claude":{"pro":1}}}',
        headers: { 'x-tt-token': token, 'content-type': 'application/json' },
    });
    assert.equal(r.status, 403);
});

test('POST with a foreign Origin is rejected even with the token', async () => {
    const r = await goodPost('/api/subscriptions', { fees: { claude: { pro: 1 } } }, { origin: 'http://evil.example' });
    assert.equal(r.status, 403);
    const sameHostDifferentPort = await goodPost('/api/subscriptions', { fees: {} }, { origin: 'http://127.0.0.1:' + (port + 1) });
    assert.equal(sameHostDifferentPort.status, 403);
});

test('POST without or with a wrong token is rejected', async () => {
    const noToken = await goodPost('/api/subscriptions', { fees: { claude: { pro: 1 } } }, { 'x-tt-token': undefined });
    assert.equal(noToken.status, 403);
    const bad = await goodPost('/api/subscriptions', { fees: { claude: { pro: 1 } } }, { 'x-tt-token': 'a'.repeat(64) });
    assert.equal(bad.status, 403);
    const short = await goodPost('/api/subscriptions', { fees: { claude: { pro: 1 } } }, { 'x-tt-token': 'x' });
    assert.equal(short.status, 403);
    assert.notEqual(subs.loadConfig().fees.claude.pro, 1, 'nothing was saved');
});

test('POST must be application/json (a plain HTML form cannot send it)', async () => {
    for (const ct of ['application/x-www-form-urlencoded', 'text/plain', 'multipart/form-data; boundary=x', undefined]) {
        const r = await goodPost('/api/subscriptions', 'fees=1', { 'content-type': ct });
        assert.equal(r.status, 415, String(ct));
    }
});

test('same-origin POST with token and JSON works and persists', async () => {
    const r = await goodPost('/api/subscriptions', { fees: { claude: { pro: 23 } } });
    assert.equal(r.status, 200, r.body);
    assert.equal(JSON.parse(r.body).fees.claude.pro, 23);
    assert.equal(subs.loadConfig().fees.claude.pro, 23);
    const sync = await goodPost('/api/sync', {});
    assert.equal(sync.status, 200, sync.body);
});

test('POST with __proto__ / constructor payload is rejected and pollutes nothing', async () => {
    const payloads = [
        '{"fees":{"__proto__":{"polluted":5}}}',
        '{"fees":{"claude":{"__proto__":9}}}',
        '{"fees":{"constructor":{"prototype":{"x":1}}}}',
        '{"fees":{"claude":{"constructor":1}}}',
        '{"fees":{"prototype":{"a":1}}}',
        '{"fees":{"claude":{"pro":1},"ev il":{"a":1}}}',
    ];
    for (const p of payloads) {
        const r = await goodPost('/api/subscriptions', p);
        assert.equal(r.status, 400, p);
    }
    assert.equal({}.polluted, undefined);
    assert.equal({}.x, undefined);
    assert.equal(Object.prototype.polluted, undefined);
    // The config file still loads and nothing from the payloads leaked into it.
    const stored = JSON.parse(fs.readFileSync(subs.SUBS_FILE, 'utf8'));
    assert.ok(!Object.hasOwn(stored.fees, '__proto__'));
    assert.ok(!Object.hasOwn(stored.fees, 'constructor'));
    assert.ok(!Object.hasOwn(stored.fees, 'prototype'));
    assert.ok(!Object.hasOwn(stored.fees.claude, '__proto__'));
});

test('non-object bodies are rejected', async () => {
    for (const p of ['[1,2]', '"str"', 'null', '{bad json']) {
        const r = await goodPost('/api/subscriptions', p);
        assert.equal(r.status, 400, p);
    }
});

test('oversized body is cut off with 413', async () => {
    const big = JSON.stringify({ fees: { claude: { pro: 1 } }, pad: 'x'.repeat(200 * 1024) });
    let r;
    try { r = await goodPost('/api/subscriptions', big); } catch { r = { status: 413 }; /* reset behind the 413 */ }
    assert.equal(r.status, 413);
    assert.notEqual(subs.loadConfig().fees.claude.pro, 1);
});

test('preflight and other methods are not allowed; no CORS headers appear', async () => {
    const opt = await request({ method: 'OPTIONS', url: '/api/subscriptions', headers: { origin: 'http://evil.example', 'access-control-request-method': 'POST' } });
    assert.ok(opt.status === 403 || opt.status === 405, 'status ' + opt.status);
    assert.equal(opt.headers['access-control-allow-origin'], undefined);
    const del = await goodPost('/api/subscriptions', '{}', {});
    assert.notEqual(del.status, 200, 'empty fees body is not accepted');
    const put = await request({ method: 'PUT', url: '/api/subscriptions', body: '{}', headers: { origin: 'http://127.0.0.1:' + port, 'x-tt-token': token, 'content-type': 'application/json' } });
    assert.equal(put.status, 405);
});
