'use strict';

// Streaming completeness: Claude Code writes one JSONL line per content block,
// all sharing a requestId. A sync pass mid-reply must not consume the trailing
// (possibly incomplete) group, or later tool_use blocks are lost (the store and
// server keep the first record per id).

const os = require('os');
const fs = require('fs');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-stream-home-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-stream-root-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TOKEN_TRACKER_DIR = root;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.TT_CLAUDE_SETTLE_MS;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const cc = require('../src/collectors/claude-code');

let n = 0;
// Fresh projects dir per test so collect() only sees that test's transcript.
function freshProj() {
    fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
    const d = path.join(home, '.claude', 'projects', 'p' + (n++));
    fs.mkdirSync(d, { recursive: true });
    return d;
}

function asst(reqId, tool, extra = {}) {
    return JSON.stringify({
        type: 'assistant', requestId: reqId, sessionId: 's1', timestamp: '2026-06-13T10:00:00.000Z', cwd: '/x/proj',
        message: { model: 'm', usage: { input_tokens: 10, output_tokens: 5 }, content: tool ? [{ type: 'tool_use', name: tool }] : [{ type: 'text', text: 't' }] },
        ...extra,
    }) + '\n';
}
const USER = JSON.stringify({ type: 'user', message: { content: 'tool result' } }) + '\n';

function age(file, ms) { const t = new Date(Date.now() - ms); fs.utimesSync(file, t, t); }

test('mid-reply pass holds the trailing group; later blocks are merged once complete', () => {
    const f = path.join(freshProj(), 'a.jsonl');
    fs.writeFileSync(f, asst('A', 'Read') + asst('B', null) + asst('B', 'Read')); // B still streaming
    const state = {};
    let recs = cc.collect(state);
    assert.deepEqual(recs.map((r) => r.id), ['claude-code:A'], 'only the complete group is emitted');
    const bStart = Buffer.byteLength(asst('A', 'Read'), 'utf8');
    assert.equal(state.files[f], bStart, 'offset parked at the start of the trailing group');

    // Unchanged file: nothing new, A not re-emitted.
    assert.deepEqual(cc.collect(state), []);

    // More blocks of B arrive, then the tool result (user line): a tool_result does
    // NOT close the group while the file is fresh (the reply may still stream).
    fs.appendFileSync(f, asst('B', 'Edit') + USER + asst('B', 'Bash'));
    assert.deepEqual(cc.collect(state), [], 'B stays held across an interleaved tool_result');
    assert.equal(state.files[f], bStart);

    // A different requestId closes B, with every B block merged exactly once.
    fs.appendFileSync(f, asst('C', null));
    recs = cc.collect(state);
    assert.deepEqual(recs.map((r) => r.id), ['claude-code:B']);
    assert.deepEqual(recs[0].tools, { Read: 1, Edit: 1, Bash: 1 });
    assert.deepEqual(cc.collect(state), [], 'complete groups are emitted exactly once');
});

test('a following group closes the previous one even while the file is fresh', () => {
    const f = path.join(freshProj(), 'b.jsonl');
    fs.writeFileSync(f, asst('C', 'Read') + asst('C', 'Edit') + asst('D', 'Grep'));
    const state = {};
    const recs = cc.collect(state);
    assert.deepEqual(recs.map((r) => r.id), ['claude-code:C']);
    assert.deepEqual(recs[0].tools, { Read: 1, Edit: 1 });
    assert.equal(state.files[f], Buffer.byteLength(asst('C', 'Read') + asst('C', 'Edit'), 'utf8'));
});

test('a settled (old) file is consumed completely, including its last group', () => {
    const f = path.join(freshProj(), 'c.jsonl');
    fs.writeFileSync(f, asst('E', 'Read') + asst('F', null) + asst('F', 'Edit'));
    age(f, 120000);
    const state = {};
    const recs = cc.collect(state);
    assert.deepEqual(recs.map((r) => r.id).sort(), ['claude-code:E', 'claude-code:F']);
    assert.deepEqual(recs.find((r) => r.id === 'claude-code:F').tools, { Edit: 1 });
    assert.equal(state.files[f], fs.statSync(f).size);
});

test('held group is released once the file goes quiet for the settle window', () => {
    const f = path.join(freshProj(), 'd.jsonl');
    fs.writeFileSync(f, asst('G', 'Read'));
    const state = {};
    assert.deepEqual(cc.collect(state), []);
    assert.equal(state.files[f] || 0, 0);
    age(f, 31000);
    assert.deepEqual(cc.collect(state).map((r) => r.id), ['claude-code:G']);
});

test('settle window is configurable (TT_CLAUDE_SETTLE_MS) and defaults to 30s', () => {
    assert.equal(cc.GROUP_SETTLE_MS, 30000);
    const f = path.join(freshProj(), 'e.jsonl');
    fs.writeFileSync(f, asst('H', 'Read'));
    process.env.TT_CLAUDE_SETTLE_MS = '0';
    try { assert.deepEqual(cc.collect({}).map((r) => r.id), ['claude-code:H']); }
    finally { delete process.env.TT_CLAUDE_SETTLE_MS; }
});

test('partial trailing line (no newline) is still left for the next pass', () => {
    const f = path.join(freshProj(), 'f.jsonl');
    const full = asst('I', 'Read') + asst('J', 'Read');
    fs.writeFileSync(f, full + asst('J', 'Edit').slice(0, 40));
    age(f, 120000);
    const state = {};
    const recs = cc.collect(state);
    assert.deepEqual(recs.map((r) => r.id).sort(), ['claude-code:I', 'claude-code:J']);
    assert.equal(state.files[f], Buffer.byteLength(full, 'utf8'));
});

// --- tool-count de-duplication across files / lines --------------------------

test('same requestId in two transcript files (resume/fork copy) is counted once, not summed', () => {
    const proj = freshProj();
    const a = path.join(proj, 'orig.jsonl');
    const b = path.join(proj, 'resumed.jsonl');
    const lines = asst('R', 'Read', { uuid: 'u-1' }) + asst('R', 'Edit', { uuid: 'u-2' }) + asst('S', null, { uuid: 'u-3' });
    fs.writeFileSync(a, lines);
    fs.writeFileSync(b, lines); // the resumed session copies the earlier history
    age(a, 120000); age(b, 120000);
    const recs = cc.collect({});
    const r = recs.filter((x) => x.id === 'claude-code:R');
    assert.equal(r.length, 1);
    assert.deepEqual(r[0].tools, { Read: 1, Edit: 1 }, 'not { Read: 2, Edit: 2 }');
});

test('a duplicate line (same uuid) inside one file is not merged twice; distinct uuids still merge', () => {
    const f = path.join(freshProj(), 'dup.jsonl');
    fs.writeFileSync(f, asst('Q', 'Read', { uuid: 'x1' }) + asst('Q', 'Read', { uuid: 'x1' })
        + asst('Q', 'Read', { uuid: 'x2' }) + asst('Q', 'Bash', { uuid: 'x3' }));
    age(f, 120000);
    const recs = cc.collect({});
    assert.equal(recs.length, 1);
    assert.deepEqual(recs[0].tools, { Read: 2, Bash: 1 });
});

test('first file wins when the same requestId appears in several files (no cross-file merge of tools)', () => {
    const proj = freshProj();
    const a = path.join(proj, 'a-first.jsonl');
    const b = path.join(proj, 'b-partial.jsonl');
    fs.writeFileSync(a, asst('T', 'Read', { uuid: 't1' }) + asst('T', 'Edit', { uuid: 't2' }));
    fs.writeFileSync(b, asst('T', 'Grep', { uuid: 't3' }));
    age(a, 120000); age(b, 120000);
    const recs = cc.collect({});
    assert.equal(recs.length, 1);
    assert.deepEqual(recs[0].tools, { Read: 1, Edit: 1 }, 'tools of different files are not combined');
});

// --- holdback edge cases ------------------------------------------------------

test('holdback: same requestId lines separated by tool_result lines stay one group while fresh', () => {
    const lines = [asst('A', 'Read'), USER, asst('A', 'Edit'), USER, asst('A', 'Bash'), USER].map((l) => l.trim());
    const now = Date.now();
    // fresh file: the whole A group (incl. interleaved results) is held back
    assert.equal(cc.settledLineCount(lines, now, now), 0);
    // a different requestId closes it
    assert.equal(cc.settledLineCount([...lines, asst('B', null).trim()], now, now), lines.length);
    // a settled file is consumed completely
    assert.equal(cc.settledLineCount(lines, now - 120000, now), lines.length);
    // an earlier closed group is released, the open one held
    const mixed = [asst('Z', 'Read').trim(), USER.trim(), asst('A', 'Read').trim(), USER.trim(), asst('A', 'Edit').trim()];
    assert.equal(cc.settledLineCount(mixed, now, now), 2);
    // no assistant line at all: nothing to hold
    assert.equal(cc.settledLineCount([USER.trim(), USER.trim()], now, now), 2);
});

test('holdback: interleaved tool_result does not split a reply across passes', () => {
    const f = path.join(freshProj(), 'inter.jsonl');
    fs.writeFileSync(f, asst('A', 'Read') + USER + asst('A', 'Edit'));
    const state = {};
    assert.deepEqual(cc.collect(state), []);
    fs.appendFileSync(f, USER + asst('A', 'Bash') + USER + asst('B', null));
    const recs = cc.collect(state);
    assert.deepEqual(recs.map((r) => r.id), ['claude-code:A']);
    assert.deepEqual(recs[0].tools, { Read: 1, Edit: 1, Bash: 1 });
});

test('chunked read: oversized line skipped, holdback offset stays exact after it, no size-wide allocation', () => {
    const f = path.join(freshProj(), 'big.jsonl');
    const huge = '{"junk":"' + 'x'.repeat(5 * 1024 * 1024) + '"}\n'; // longer than a 4 MiB chunk
    const medium = '{"type":"assistant","pad":"' + 'y'.repeat(1500 * 1024) + '"}\n'; // > MAX_LINE_BYTES, < chunk
    const head = huge + medium + asst('A', 'Read');
    fs.writeFileSync(f, head + asst('B', null)); // B streaming (fresh mtime)
    const orig = Buffer.alloc;
    let maxAlloc = 0;
    Buffer.alloc = function (n, ...rest) { if (n > maxAlloc) maxAlloc = n; return orig.call(this, n, ...rest); };
    let recs, state = {};
    try { recs = cc.collect(state); } finally { Buffer.alloc = orig; }
    assert.ok(maxAlloc <= 4 * 1024 * 1024, 'no allocation of size - offset (saw ' + maxAlloc + ')');
    assert.deepEqual(recs.map((r) => r.id), ['claude-code:A']);
    assert.equal(state.files[f], Buffer.byteLength(head, 'utf8'), 'parked exactly at the start of the held group');
    age(f, 60 * 1000);
    assert.deepEqual(cc.collect(state).map((r) => r.id), ['claude-code:B']);
    assert.equal(state.files[f], fs.statSync(f).size);
});

test('chunked read: a huge sparse transcript is consumed in bounded passes (no OOM, no stall)', () => {
    const f = path.join(freshProj(), 'sparse.jsonl');
    fs.writeFileSync(f, asst('A', null));
    fs.truncateSync(f, 150 * 1024 * 1024); // 150 MiB of NUL bytes, no newline
    age(f, 60 * 1000);
    const orig = Buffer.alloc;
    let maxAlloc = 0;
    Buffer.alloc = function (n, ...rest) { if (n > maxAlloc) maxAlloc = n; return orig.call(this, n, ...rest); };
    const state = {};
    try { cc.collect(state); } finally { Buffer.alloc = orig; }
    assert.ok(maxAlloc <= 4 * 1024 * 1024, 'bounded buffer (saw ' + maxAlloc + ')');
    assert.ok(state.files[f] > 0, 'progress made');
});
