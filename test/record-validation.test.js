'use strict';

// One choke point for untrusted records (validate.js): collectors/index.js sync,
// store.append, store.loadRange and `tt import` all go through it. Bad ts,
// absurd numbers and hostile keys are dropped and counted, never thrown on, and
// never able to address a path outside the data dir.

const os = require('os');
const fs = require('fs');
const path = require('path');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-validate-'));
const home = path.join(base, 'home');
const root = path.join(base, 'root', 'tt');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(root, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TOKEN_TRACKER_DIR = root;
delete process.env.CLAUDE_CONFIG_DIR;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateRecord, validateRecords, normalizeTs, sanitizeText, isSafeKey } = require('../src/validate');
const store = require('../src/store');
const { importLedger } = require('../src/import');
const collectors = require('../src/collectors');
const { forEachLine } = require('../src/collectors/tail');

const good = (over = {}) => ({
    id: 'r1', ts: '2026-06-02T10:00:00Z', agent: 'claude-code', model: 'm', provider: 'anthropic',
    input: 10, output: 5, cacheRead: 1, cacheWrite: 2, ...over,
});

function walk(dir) {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...walk(p)); else out.push(p);
    }
    return out;
}

test('validateRecord: accepts a normal record and normalizes ts', () => {
    const r = validateRecord(good());
    assert.equal(r.ts, '2026-06-02T10:00:00Z', 'canonical UTC spelling is kept');
    assert.equal(validateRecord(good({ ts: '2026-06-02T12:00:00+02:00' })).ts, '2026-06-02T10:00:00.000Z');
    assert.equal(validateRecord(good({ ts: '2026-06-02' })).ts, '2026-06-02T00:00:00.000Z');
    assert.equal(validateRecord(good({ cost: 1.5, priced: true })).cost, 1.5);
});

test('validateRecord: bad ts is rejected (traversal, garbage, impossible, out of range)', () => {
    for (const ts of ['../../zz', '../x', '2026-13-45T00:00:00Z', 'not a date', '', undefined, null, 12345,
        {}, ['2026-06-02T00:00:00Z'], '1', '0000-01-01T00:00:00Z', '9999-01-01T00:00:00Z',
        '2026-06-02T00:00:00Z/../..', '2026-06-02T00:00:00Z\n', 'x'.repeat(500)]) {
        assert.equal(validateRecord(good({ ts })), null, JSON.stringify(ts));
    }
});

test('validateRecord: token fields must be finite, non-negative and bounded', () => {
    for (const bad of [-1, NaN, Infinity, -Infinity, 9e18, 1e300, '12', '<img src=x onerror=1>', {}, [], true]) {
        for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h']) {
            assert.equal(validateRecord(good({ [field]: bad })), null, field + '=' + String(bad));
        }
    }
    assert.equal(validateRecord(good({ input: 1.9 })).input, 1, 'fractions truncate');
    assert.equal(validateRecord(good({ input: undefined })).input, 0, 'missing counts as 0');
});

test('validateRecord: cost bounded; strings capped and stripped of control characters', () => {
    for (const cost of [-0.01, NaN, Infinity, 1e12, '5', {}]) assert.equal(validateRecord(good({ cost })), null, String(cost));
    const r = validateRecord(good({ agent: 'a\x1b[31mred\x00\n', model: 'm'.repeat(1000), project: 'p‮q' }));
    assert.equal(r.agent, 'a[31mred');
    assert.equal(r.model.length, 128);
    assert.equal(r.project, 'pq');
    assert.equal(validateRecord(good({ agent: '' })), null);
    assert.equal(validateRecord(good({ agent: { a: 1 } })), null);
    assert.equal(validateRecord(good({ id: 'x'.repeat(600) })), null);
    assert.equal(validateRecord(good({ id: 'a\nb' })), null);
    assert.equal(validateRecord(null), null);
    assert.equal(validateRecord([]), null);
    assert.equal(validateRecord('str'), null);
});

test('validateRecord: only known fields survive; __proto__/constructor keys cannot pollute', () => {
    const raw = JSON.parse('{"id":"p","ts":"2026-06-02T10:00:00Z","agent":"a","input":1,"output":1,'
        + '"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted2":1}},"evil":"x",'
        + '"tools":{"Read":2,"__proto__":3,"constructor":4,"prototype":5}}');
    const r = validateRecord(raw);
    assert.equal(r.evil, undefined);
    assert.deepEqual(Object.keys(r).filter((k) => ['__proto__', 'constructor'].includes(k)), []);
    assert.deepEqual(r.tools, { Read: 2 });
    assert.equal({}.polluted, undefined);
    assert.equal({}.polluted2, undefined);
});

test('validateRecords counts the dropped ones', () => {
    const { ok, dropped } = validateRecords([good(), good({ id: 'b', ts: 'x' }), null, good({ id: 'c', input: -1 })]);
    assert.equal(ok.length, 1);
    assert.equal(dropped, 3);
});

test('helpers: normalizeTs, sanitizeText, isSafeKey', () => {
    assert.equal(normalizeTs('2026-06-02T10:00:00.123Z'), '2026-06-02T10:00:00.123Z');
    assert.equal(normalizeTs('../..'), null);
    assert.equal(sanitizeText('ok\x1b]0;title\x07x'), 'ok]0;titlex');
    for (const k of ['__proto__', 'constructor', 'prototype', '', 'a b', '../x', 'x'.repeat(65), 5, null]) assert.equal(isSafeKey(k), false, String(k));
    for (const k of ['claude', 'max_5x', 'plus', 'a.b-c']) assert.equal(isSafeKey(k), true, k);
});

test('store.append: traversal ts is dropped (no file outside the data dir), bad records counted, never throws', () => {
    const marker = path.join(base, 'root', 'zz.jsonl');
    const res = store.append([
        good({ id: 'ok1' }),
        good({ id: 't1', ts: '../../zz' }),
        good({ id: 't2', ts: '../../../../../../tmp/evil' }),
        good({ id: 't3', ts: undefined }),
        good({ id: 'n1', input: 9e18 }),
        null,
    ]);
    assert.equal(res.written, 1);
    assert.equal(res.dropped, 5);
    assert.ok(!fs.existsSync(marker));
    const files = walk(path.join(base, 'root')).map((f) => path.relative(base, f));
    assert.deepEqual(files.filter((f) => !f.startsWith('root/tt/data/')), [], 'nothing written outside the data dir: ' + files);
    assert.throws(() => store.monthFile('../../zz'), /invalid month key/);
    assert.throws(() => store.monthFile('2026-6'), /invalid month key/);
});

test('store.loadRange: hostile lines already on disk are skipped, not served', () => {
    const f = path.join(root, 'data', '2026-07.jsonl');
    fs.writeFileSync(f, [
        JSON.stringify(good({ id: 'h1', ts: '2026-07-01T00:00:00Z', input: '<img src=x onerror=alert(1)>' })),
        JSON.stringify(good({ id: 'h2', ts: 'bogus' })),
        'not json',
        'null',
        JSON.stringify(good({ id: 'h3', ts: '2026-07-01T00:00:00Z' })),
    ].join('\n') + '\n');
    const recs = store.loadRange('2026-07-01T00:00:00.000Z', null);
    assert.deepEqual(recs.map((r) => r.id), ['h3']);
});

test('import: hostile ledger lines are counted invalid; __proto__ line pollutes nothing', () => {
    const f = path.join(base, 'ledger.jsonl');
    fs.writeFileSync(f, [
        JSON.stringify(good({ id: 'imp-ok', ts: '2026-08-01T00:00:00Z' })),
        '{"__proto__":{"polluted":"yes"},"id":"imp-proto","ts":"2026-08-01T00:00:00Z","agent":"a","input":1,"output":1}',
        JSON.stringify(good({ id: 'imp-trav', ts: '../../zz' })),
        JSON.stringify(good({ id: 'imp-huge', input: 1e300 })),
        JSON.stringify(good({ id: 'imp-str', output: '<script>alert(1)</script>' })),
        JSON.stringify(good({ id: 'imp-cost', cost: 1e15 })),
        'x'.repeat(200000),
        'null',
    ].join('\n') + '\n');
    const r = importLedger([f]);
    assert.equal(r.total, 8);
    assert.equal(r.added, 2, 'imp-ok and the proto line (its __proto__ key is dropped, record kept)');
    assert.equal(r.invalid, 6);
    assert.equal({}.polluted, undefined);
    const stored = store.loadRange(null, null).filter((x) => x.id.startsWith('imp-'));
    assert.deepEqual(stored.map((x) => x.id).sort(), ['imp-ok', 'imp-proto']);
    assert.ok(!fs.readFileSync(path.join(root, 'data', '2026-08.jsonl'), 'utf8').includes('polluted'));
});

test('sync: hostile inbox + gemini lines are dropped and counted; valid ones land; nothing throws', async () => {
    const inbox = path.join(root, 'inbox');
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(path.join(inbox, 'mix.jsonl'), [
        JSON.stringify({ ts: '2026-09-01T10:00:00Z', agent: 'gemini-cli', model: 'gemini-3-pro', input: 100, output: 20 }),
        'null',
        '42',
        JSON.stringify({ ts: '../../zz', agent: 'x', model: 'm', input: 1, output: 1 }),
        JSON.stringify({ ts: '2026-09-01T10:00:00Z', agent: 'x', model: 'm', input: '<img src=x onerror=1>', output: 1 }),
        JSON.stringify({ ts: '2026-09-01T10:00:00Z', agent: 'x', model: 'm', input: 9e18, output: 1 }),
        JSON.stringify({ ts: '2026-09-01T10:00:00Z', agent: { a: 1 }, model: 'm', input: 1, output: 1 }),
        '{"__proto__":{"polluted":1},"ts":"2026-09-01T11:00:00Z","agent":"proto","input":1,"output":1}',
    ].join('\n') + '\n');
    const gem = path.join(home, '.gemini', 'tmp', 'proj', 'chats');
    fs.mkdirSync(gem, { recursive: true });
    fs.writeFileSync(path.join(gem, 's.jsonl'), [
        JSON.stringify({ type: 'gemini', id: 'g-bad-ts', timestamp: 'garbage', model: 'gemini-3-pro', tokens: { input: 5, output: 5 } }),
        JSON.stringify({ type: 'gemini', id: 'g-ok', timestamp: '2026-09-02T10:00:00Z', model: 'gemini-3-pro', tokens: { input: 7, output: 3 } }),
        JSON.stringify({ type: 'gemini', id: 'g-str', timestamp: '2026-09-02T10:00:00Z', model: 'gemini-3-pro', tokens: { input: 'lots' } }),
    ].join('\n') + '\n');

    const res = await collectors.sync({ offline: true, push: false });
    assert.ok(res.invalid >= 5, 'invalid counted: ' + res.invalid);
    assert.equal(res.added.inbox, 2, 'valid inbox line + proto line (key stripped)');
    assert.equal(res.added['gemini-cli'], 1, 'only the valid gemini line');
    assert.equal({}.polluted, undefined);
    const stored = store.loadRange('2026-09-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
    assert.ok(stored.every((r) => typeof r.input === 'number' && Number.isFinite(r.input)));
    assert.ok(!fs.existsSync(path.join(base, 'root', 'zz.jsonl')));
    // Second pass: the bad lines were consumed (file renamed / offset advanced), nothing wedged.
    const again = await collectors.sync({ offline: true, push: false });
    assert.equal(again.total, 0);
    assert.deepEqual(again.errors, {});
});

test('sync: one collector throwing does not stop the others, rolls back, then stops wedging after 3 tries', async () => {
    const boom = { name: 'boom', collect(state) { state.progress = (state.progress || 0) + 1; throw new Error('kaboom'); } };
    const fine = { name: 'fine', collect() { return [good({ id: 'fine:' + Math.random(), agent: 'fine', ts: '2026-10-01T00:00:00Z' })]; } };
    collectors.COLLECTORS.unshift(boom);
    collectors.COLLECTORS.push(fine);
    const origErr = console.error;
    console.error = () => {};
    try {
        const r1 = await collectors.sync({ offline: true, push: false });
        assert.equal(r1.errors.boom, 'kaboom');
        assert.equal(r1.added.fine, 1, 'later collectors still ran');
        assert.equal(store.loadState().collectors.boom.progress, undefined, 'partial progress rolled back so the pass is retried');
        await collectors.sync({ offline: true, push: false });
        const r3 = await collectors.sync({ offline: true, push: false });
        assert.equal(r3.errors.boom, 'kaboom');
        const st = store.loadState().collectors.boom;
        assert.equal(st.progress, 1, 'after 3 failures the progress is kept: the poison input is skipped, never wedged');
        assert.equal(st.failures, 0);
    } finally {
        console.error = origErr;
        collectors.COLLECTORS.splice(collectors.COLLECTORS.indexOf(boom), 1);
        collectors.COLLECTORS.splice(collectors.COLLECTORS.indexOf(fine), 1);
    }
});

test('codex collector: null / garbage / oversized lines are skipped, good lines before and after survive', () => {
    const dir = path.join(home, '.codex', 'sessions', '2026', '12', '01');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'rollout-x.jsonl');
    const tc = (ts, input) => JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: 1 } } } });
    fs.writeFileSync(file, [
        tc('2026-12-01T10:00:00Z', 10),
        'null', '123', '"str"', '[]', '{"type":"event_msg","payload":null}', '{bad',
        JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: 5 } } }),
        'x'.repeat(2 * 1024 * 1024),
        tc('2026-12-01T10:00:01Z', 20),
    ].join('\n') + '\n');
    const codex = require('../src/collectors/codex');
    const state = {};
    const recs = codex.collect(state);
    assert.deepEqual(recs.map((r) => r.input), [10, 20]);
    assert.equal(state.files[file].offset, fs.statSync(file).size, 'offset advanced past everything');
    assert.deepEqual(codex.collect(state), [], 'nothing re-read');
});

test('tail.forEachLine: chunked, per-pass budget, partial trailing line waits, oversize line skipped', () => {
    const f = path.join(base, 'tail.jsonl');
    const lines = Array.from({ length: 50 }, (_, i) => 'line-' + i);
    fs.writeFileSync(f, lines.join('\n') + '\n' + 'partial-no-newline');
    const size = fs.statSync(f).size;
    const got = [];
    let res = forEachLine(f, 0, size, (l) => got.push(l), { chunkBytes: 64, maxPassBytes: 200 });
    assert.ok(res.more, 'budget reached, more to read');
    assert.ok(got.length > 0 && got.length < 50);
    while (res.more) res = forEachLine(f, res.offset, size, (l) => got.push(l), { chunkBytes: 64, maxPassBytes: 200 });
    assert.deepEqual(got, lines, 'every complete line exactly once, partial tail held back');
    assert.equal(res.offset, size - 'partial-no-newline'.length);
    // an oversized "line" (longer than a whole chunk) is consumed, not buffered
    const g = path.join(base, 'huge.jsonl');
    fs.writeFileSync(g, 'y'.repeat(1000) + '\nok\n');
    const seen = [];
    const r2 = forEachLine(g, 0, fs.statSync(g).size, (l) => seen.push(l), { chunkBytes: 128 });
    assert.ok(seen.includes('ok'));
    assert.equal(r2.offset, fs.statSync(g).size);
});
