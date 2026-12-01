'use strict';

// Prototype pollution: fee config (dashboard POST, tt subsidy --set, the stored
// file), plan lookups and report group-bys all index objects with untrusted
// keys. Reserved names are rejected, tables are own-property only.

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proto-home-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proto-root-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TOKEN_TRACKER_DIR = root;
delete process.env.CLAUDE_CONFIG_DIR;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const subs = require('../src/subscriptions');
const store = require('../src/store');
const { report } = require('../src/report');

const TT = path.resolve(__dirname, '..', 'bin', 'tt.js');
const clean = () => {
    assert.equal({}.polluted, undefined);
    assert.equal({}.p2, undefined);
    assert.equal(Object.prototype.polluted, undefined);
};

test('saveConfig skips reserved provider/plan names and keeps the good values', () => {
    const payload = JSON.parse('{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}},'
        + '"claude":{"__proto__":{"p2":1},"constructor":7,"prototype":8,"pro":31},"bad key!":{"a":1},"x":"nope"}');
    const cfg = subs.saveConfig({ fees: payload });
    clean();
    assert.equal(cfg.fees.claude.pro, 31);
    for (const k of ['__proto__', 'constructor', 'prototype']) {
        assert.ok(!Object.hasOwn(cfg.fees, k), k);
        assert.ok(!Object.hasOwn(cfg.fees.claude, k), k);
    }
    assert.ok(!Object.hasOwn(cfg.fees, 'bad key!'));
    const onDisk = JSON.parse(fs.readFileSync(subs.SUBS_FILE, 'utf8'));
    assert.ok(!JSON.stringify(onDisk).includes('polluted'));
});

test('a hostile stored subscriptions.json is sanitized on load', () => {
    fs.writeFileSync(subs.SUBS_FILE, '{"fees":{"__proto__":{"polluted":1},"chatgpt":{"__proto__":{"p2":1},"plus":19,"pro":"abc","team":-4,"x":1e99}}}');
    const cfg = subs.loadConfig();
    clean();
    assert.equal(cfg.fees.chatgpt.plus, 19);
    assert.equal(cfg.fees.chatgpt.pro, 200, 'invalid override ignored, default kept');
    assert.equal(cfg.fees.chatgpt.team, 30);
    assert.ok(!Object.hasOwn(cfg.fees.chatgpt, 'x'));
});

test('fee values must be finite, non-negative and bounded; counts are capped', () => {
    const cfg = subs.saveConfig({ fees: { claude: { pro: Infinity, max: -1, team: '12', enterprise: 1e12, free: null } } });
    assert.equal(cfg.fees.claude.pro, 20);
    assert.equal(cfg.fees.claude.max, 100);
    assert.equal(cfg.fees.claude.team, 12, 'numeric strings from the CLI are accepted');
    assert.equal(cfg.fees.claude.enterprise, 0);
    const many = {};
    for (let i = 0; i < 200; i++) many['p' + i] = { a: 1 };
    const cfg2 = subs.saveConfig({ fees: many });
    assert.ok(Object.keys(cfg2.fees).length <= 32);
});

test('a detected plan named like an Object.prototype member never resolves to a fee', () => {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    for (const plan of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
        fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { subscriptionType: plan } }));
        store.append([{ id: 'sub-' + plan, ts: new Date().toISOString(), agent: 'claude-code', model: 'm', input: 1, output: 1, cost: 2 }]);
        const r = subs.subsidy('all');
        const row = r.rows.find((x) => x.agent === 'claude-code');
        assert.equal(row.monthlyFee, null, plan);
        assert.equal(row.proratedFee, null, plan);
    }
});

test('report group-bys use Maps: __proto__ / constructor agents, models and projects are just rows', () => {
    store.append([
        { id: 'g1', ts: '2026-05-01T00:00:00Z', agent: '__proto__', model: 'constructor', project: 'prototype', input: 3, output: 1, cost: 1 },
        { id: 'g2', ts: '2026-05-01T00:00:00Z', agent: 'constructor', model: '__proto__', project: '__proto__', input: 4, output: 1, cost: 2 },
    ]);
    for (const by of ['agent', 'model', 'project', 'agent-model', 'day', 'month']) {
        const r = report('all', by);
        assert.ok(r.rows.length >= 1, by);
        assert.ok(Number.isFinite(r.total.input));
    }
    const rows = report('all', 'agent').rows.map((g) => g.key);
    assert.ok(rows.includes('__proto__') && rows.includes('constructor'));
    clean();
});

test('CLI: tt subsidy --set rejects reserved names and writes nothing; valid names still work', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-proto-cli-'));
    const env = { ...process.env, HOME: home, USERPROFILE: home, TOKEN_TRACKER_DIR: dir };
    for (const set of ['__proto__.polluted=5', 'claude.__proto__=5', 'constructor.prototype=1', 'claude.constructor=3']) {
        const r = spawnSync(process.execPath, [TT, 'subsidy', '--set', set], { env, encoding: 'utf8', timeout: 20000 });
        assert.equal(r.status, 1, set + ' ' + r.stdout + r.stderr);
        assert.match(r.stderr, /bad --set/);
        assert.ok(!fs.existsSync(path.join(dir, 'subscriptions.json')), set);
    }
    const ok = spawnSync(process.execPath, [TT, 'subsidy', '--set', 'claude.pro=25,chatgpt.plus=21'], { env, encoding: 'utf8', timeout: 20000 });
    assert.equal(ok.status, 0, ok.stderr);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'subscriptions.json'), 'utf8'));
    assert.equal(saved.fees.claude.pro, 25);
    assert.equal(saved.fees.chatgpt.plus, 21);
});
