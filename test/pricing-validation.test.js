'use strict';

// The LiteLLM price table is fetched over the network and cached for 24h, so its
// shape and values are untrusted. A table that fails validation must never be
// used or cached: getPricing() falls back to the previous good cache or to the
// builtin Claude prices, and never throws.

const os = require('os');
const fs = require('fs');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-pricing-'));
process.env.TOKEN_TRACKER_DIR = root;

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { getPricing, costFor, ratesFor, sanitizeTable } = require('../src/pricing');

const PRICING_FILE = path.join(root, 'pricing.json');
const realFetch = global.fetch;

function bigTable(n = 30) {
    const t = { sample_spec: { note: 'x', input_cost_per_token: 'string' } };
    for (let i = 0; i < n; i++) t['model-' + i] = { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
    return t;
}

function mockFetch(payload, { chunks, contentLength, ok = true, status = 200 } = {}) {
    global.fetch = async () => ({
        ok, status,
        headers: { get: (h) => (h.toLowerCase() === 'content-length' && contentLength !== undefined ? String(contentLength) : null) },
        body: (async function* () {
            if (chunks) { for (const c of chunks) yield c; return; }
            yield Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
        })(),
    });
}

beforeEach(() => { try { fs.unlinkSync(PRICING_FILE); } catch { /* none */ } });
afterEach(() => { global.fetch = realFetch; });

test('a good table is accepted, sanitized and cached', async () => {
    mockFetch(bigTable());
    const p = await getPricing({ refresh: true });
    assert.equal(p.live, true);
    assert.equal(p.table['model-3'].input_cost_per_token, 1e-6);
    assert.ok(fs.existsSync(PRICING_FILE));
    assert.ok(!('sample_spec' in p.table), 'non-priced entries are not carried');
});

test('negative / NaN / string / absurd prices: table rejected, not cached, builtin fallback', async () => {
    for (const bad of [-1, 'abc', null, 1e9]) {
        const t = bigTable();
        for (let i = 0; i < 10; i++) t['model-' + i].output_cost_per_token = bad === null ? { x: 1 } : bad;
        mockFetch(t);
        const p = await getPricing({ refresh: true });
        assert.equal(p.live, false, String(bad));
        assert.deepEqual(Object.keys(p.table), [], 'nothing from the bad table is used: ' + String(bad));
        assert.ok(!fs.existsSync(PRICING_FILE), 'bad data is not cached: ' + String(bad));
    }
    // NaN cannot appear in JSON, but a value that overflows to Infinity can.
    mockFetch('{"a":{"input_cost_per_token":1e999,"output_cost_per_token":1}}');
    assert.equal((await getPricing({ refresh: true })).live, false);
    // Builtin still prices Claude models.
    const c = costFor({}, 'claude-sonnet-4-5', 'anthropic', { input: 1000, output: 1000 });
    assert.equal(c.priced, true);
});

test('wrong shapes and too-small tables are rejected', async () => {
    for (const payload of [[], 'string', 42, null, {}, { a: { input_cost_per_token: 1e-6 } }, '{not json']) {
        mockFetch(payload);
        const p = await getPricing({ refresh: true });
        assert.equal(p.live, false, JSON.stringify(payload));
        assert.ok(!fs.existsSync(PRICING_FILE));
    }
});

test('oversized responses are refused (content-length and streamed)', async () => {
    mockFetch(bigTable(), { contentLength: 500 * 1024 * 1024 });
    assert.equal((await getPricing({ refresh: true })).live, false);
    const mb = Buffer.alloc(1024 * 1024, 0x20);
    mockFetch(null, { chunks: Array(30).fill(mb) });
    assert.equal((await getPricing({ refresh: true })).live, false);
    assert.ok(!fs.existsSync(PRICING_FILE));
});

test('HTTP errors, network failures and timeouts never throw and fall back', async () => {
    mockFetch(bigTable(), { ok: false, status: 503 });
    assert.equal((await getPricing({ refresh: true })).live, false);
    global.fetch = async () => { throw new Error('ENOTFOUND'); };
    assert.equal((await getPricing({ refresh: true })).live, false);
    global.fetch = async () => { const e = new Error('aborted'); e.name = 'TimeoutError'; throw e; };
    assert.equal((await getPricing({ refresh: true })).live, false);
});

test('a bad refresh keeps the previous good cache instead of replacing it', async () => {
    mockFetch(bigTable());
    await getPricing({ refresh: true });
    const before = fs.readFileSync(PRICING_FILE, 'utf8');
    const t = bigTable();
    for (let i = 0; i < 15; i++) t['model-' + i].input_cost_per_token = -5;
    mockFetch(t);
    const p = await getPricing({ refresh: true });
    assert.equal(p.live, false, 'stale-but-good cache is reported as not live');
    assert.equal(p.table['model-20'].input_cost_per_token, 1e-6, 'previous good table still served');
    assert.equal(fs.readFileSync(PRICING_FILE, 'utf8'), before, 'cache untouched');
});

test('a tampered cache file is validated on read', async () => {
    fs.writeFileSync(PRICING_FILE, JSON.stringify({
        fetchedAt: Date.now(),
        table: { 'claude-opus-4-8': { input_cost_per_token: -1, output_cost_per_token: 25e-6 } },
    }));
    global.fetch = async () => { throw new Error('offline'); };
    const p = await getPricing({ offline: true });
    assert.deepEqual(Object.keys(p.table), []);
    const c = costFor(p.table, 'claude-opus-4-8', 'anthropic', { input: 1_000_000, output: 0 });
    assert.equal(c.cost, 5, 'builtin $5/M, not the tampered -$1/M');
});

test('prototype keys in the table or as model names cannot reach Object.prototype', async () => {
    const t = bigTable();
    const raw = JSON.stringify(t).slice(0, -1) + ',"__proto__":{"input_cost_per_token":1e-6,"polluted":1},"constructor":{"input_cost_per_token":1e-6}}';
    mockFetch(raw);
    const p = await getPricing({ refresh: true });
    assert.equal({}.polluted, undefined);
    assert.ok(!Object.hasOwn(p.table, '__proto__'));
    assert.ok(!Object.hasOwn(p.table, 'constructor'));
    for (const m of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
        const r = ratesFor(p.table, m, '');
        assert.equal(r.priced, false, m);
    }
    assert.equal(ratesFor({}, 'constructor', '').priced, false, 'plain {} table too');
});

test('sanitizeTable keeps only the rate fields', () => {
    const t = sanitizeTable(bigTable());
    assert.deepEqual(Object.keys(t['model-1']).sort(), ['input_cost_per_token', 'output_cost_per_token']);
    const t2 = bigTable();
    t2['model-1'].litellm_provider = '<script>';
    t2['model-1'].cache_read_input_token_cost = 1e-7;
    assert.deepEqual(Object.keys(sanitizeTable(t2)['model-1']).sort(),
        ['cache_read_input_token_cost', 'input_cost_per_token', 'output_cost_per_token']);
});

test('builtin fallback has claude-opus-5 and claude-opus-5-5 (LiteLLM-sourced values)', () => {
    const o5 = ratesFor({}, 'claude-opus-5-20261101', 'anthropic');
    assert.equal(o5.priced, true);
    assert.equal(o5.inC, 5e-6);
    assert.equal(o5.outC, 25e-6);
    const o55 = ratesFor({}, 'claude-opus-5-5', 'anthropic');
    assert.equal(o55.inC, 4e-6, 'longer key wins over the claude-opus-5 prefix');
    assert.equal(o55.outC, 20e-6);
    assert.equal(o55.crC, 2e-7, 'published cache-read rate, not 0.1x');
});
