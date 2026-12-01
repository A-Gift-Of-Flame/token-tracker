'use strict';

// The local dashboard builds tables with innerHTML. Record fields are untrusted
// (agent transcripts, inbox files, imports), so every cell must be escaped and
// every number coerced. The page script is run in a vm with a tiny DOM stub and
// hostile API payloads; no cell may carry live markup.

const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-xss-home-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-xss-root-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TOKEN_TRACKER_DIR = root;
delete process.env.CLAUDE_CONFIG_DIR;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../src/server');

const EVIL = '<img src=x onerror=alert(1)>';
const EVIL_ATTR = '"><script>alert(2)</script>';

async function getPage() {
    const server = createServer({ offline: true, interval: 0 });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const html = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/', headers: { host: '127.0.0.1:' + port } }, (res) => {
            let d = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { d += c; });
            res.on('end', () => resolve(d));
        }).on('error', reject);
    });
    await new Promise((resolve) => server.close(resolve));
    return html;
}

function makeDom() {
    const els = new Map();
    const make = () => ({
        innerHTML: '', textContent: '', className: '', value: 'agent-model', children: [], dataset: {},
        classList: { toggle() {}, add() {}, remove() {} },
        appendChild(c) { this.children.push(c); },
        querySelectorAll() { return []; },
    });
    return {
        els,
        document: {
            hidden: false,
            getElementById(id) { if (!els.has(id)) els.set(id, make()); return els.get(id); },
            createElement() { return make(); },
            querySelectorAll() { return []; },
            addEventListener() {},
        },
    };
}

test('hostile API payloads render as inert text: cells escaped, numbers coerced', async () => {
    const html = await getPage();
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)[1];

    const row = (key) => ({ key, requests: EVIL, input: EVIL, output: '<b>1</b>', cacheRead: { x: 1 }, cacheWrite: null, cost: EVIL });
    const payloads = {
        '/api/today?by=agent-model': { label: EVIL, rows: [row(EVIL), row(EVIL_ATTR)], total: row('t') },
        '/api/today?by=day': { rows: [{ key: EVIL, cost: EVIL }] },
        '/api/subsidy?period=today': {
            days: EVIL,
            rows: [{ agent: EVIL, plan: EVIL_ATTR, spend: EVIL, proratedFee: 5, monthlyFee: EVIL, net: EVIL, coverage: EVIL }],
            totals: {
                net: EVIL, coverage: EVIL, spend: EVIL, proratedFee: EVIL,
                crossover: { dailyBurn: EVIL, crossoverDaily: EVIL, monthlyFee: EVIL, breakEvenDays: EVIL, verdict: 'flat' },
            },
        },
        '/api/subscriptions': {
            fees: { [EVIL]: { [EVIL_ATTR]: EVIL } },
            plans: { a: { provider: EVIL, plan: EVIL_ATTR } },
        },
    };
    const { document, els } = makeDom();
    const sandbox = {
        document,
        fetch: async (url) => {
            if (!(url in payloads)) throw new Error('unexpected fetch ' + url);
            return { json: async () => payloads[url] };
        },
        setInterval() {}, setTimeout() {}, console,
        encodeURIComponent,
    };
    vm.createContext(sandbox);
    vm.runInContext(script, sandbox);
    // Let the async load()/loadFees() settle.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const rendered = ['kpis', 'dailychart', 'out', 'covbars', 'subsout', 'crossover', 'fees']
        .map((id) => ({ id, html: document.getElementById(id).innerHTML }));
    for (const { id, html: h } of rendered) {
        assert.ok(h.length > 0, id + ' rendered');
        assert.ok(!h.includes('<img'), id + ' contains live <img>: ' + h.slice(0, 200));
        assert.ok(!h.includes('<script'), id + ' contains live <script>');
        assert.ok(!h.includes('<b>'), id + ' contains live <b>');
        assert.ok(!h.includes(EVIL), id + ' contains the raw payload');
        assert.ok(!h.includes(EVIL_ATTR), id + ' broke out of an attribute');
    }
    // Hostile text is still shown, as text.
    assert.ok(document.getElementById('out').innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
    // Non-numeric values were coerced, not printed.
    assert.ok(!document.getElementById('kpis').innerHTML.includes('alert'));
    assert.equal(document.getElementById('label').textContent, EVIL, 'label goes through textContent');
    assert.ok(els.size > 0);
});

test('page script has no unescaped interpolation of API fields', async () => {
    const html = await getPage();
    // The one raw-HTML escape hatch is {html: ...}; it may only wrap esc()/numbers.
    const uses = html.match(/\{ html: [^\n]*/g) || [];
    assert.ok(uses.length >= 1);
    for (const u of uses) assert.match(u, /esc\(|num\(/, u);
});
