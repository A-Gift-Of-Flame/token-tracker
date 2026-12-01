'use strict';

// Cursor store.db blobs are untrusted bytes. A negative / huge length varint used
// to send the protobuf walker backwards forever (crash-looping the service), and
// a bad createdAt threw out of the whole collector. Every parse here must
// terminate immediately; the pure-parser cases run in a child process with a
// hard timeout so a regression fails fast instead of hanging the suite.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const CURSOR_JS = path.resolve(__dirname, '..', 'src', 'collectors', 'cursor.js');

function varint(v) {
    const out = [];
    while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    out.push(v & 0x7f);
    return Buffer.from(out);
}
const tag = (field, wire) => varint((field << 3) | wire);
// 5-byte varint of 0xFFFFFFFF: read as int32 it is -1 (the old failure mode).
const NEG32 = Buffer.from([0xff, 0xff, 0xff, 0xff, 0x0f]);
// 10-byte varint of 2^64-1.
const MAX64 = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);

const hostile = {
    // length = int32 -6: lands the old walker back on the same tag, forever
    backwardsLoop: Buffer.from([0x2a, 0xfa, 0xff, 0xff, 0xff, 0x0f, 0x61]),
    negativeLength: Buffer.concat([tag(5, 2), NEG32, Buffer.from('abc')]),
    maxLength: Buffer.concat([tag(5, 2), MAX64, Buffer.from('abc')]),
    lengthPastEnd: Buffer.concat([tag(5, 2), varint(1000), Buffer.from('abc')]),
    truncatedVarint: Buffer.from([0x2a, 0x80, 0x80, 0x80]),
    overlongVarint: Buffer.from(Array(40).fill(0x80)),
    truncatedTag: Buffer.from([0x80]),
    zeroLengthLoop: Buffer.concat(Array(5000).fill(Buffer.concat([tag(1, 2), varint(0)]))),
    nestedNegative: Buffer.concat([tag(5, 2), varint(8), tag(1, 2), NEG32, Buffer.from('x')]),
    fixedWidthTruncated: Buffer.concat([tag(2, 1), Buffer.from([1, 2, 3])]),
    unknownWire: Buffer.concat([tag(3, 7), Buffer.from('zzzz')]),
    hugeTokens: Buffer.concat([tag(5, 2), varint(11), tag(1, 0), MAX64]),
    empty: Buffer.alloc(0),
};

test('malicious protobuf blobs terminate fast in a child process (no infinite loop / OOM)', () => {
    const code = `
      const { parseRootBlob } = require(${JSON.stringify(CURSOR_JS)});
      const inputs = JSON.parse(process.argv[1]);
      const out = {};
      for (const [name, hex] of Object.entries(inputs)) {
        const t = Date.now();
        const r = parseRootBlob(Buffer.from(hex, 'hex'));
        out[name] = { ms: Date.now() - t, r };
      }
      console.log(JSON.stringify(out));
    `;
    const inputs = Object.fromEntries(Object.entries(hostile).map(([k, v]) => [k, v.toString('hex')]));
    const res = spawnSync(process.execPath, ['-e', code, JSON.stringify(inputs)], { encoding: 'utf8', timeout: 10000 });
    assert.equal(res.error, undefined, 'child did not time out: ' + (res.error && res.error.message));
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    for (const [name, o] of Object.entries(out)) {
        assert.ok(o.ms < 1000, name + ' took ' + o.ms + 'ms');
        assert.ok(o.r === null || (Number.isSafeInteger(o.r.contextTokens) && o.r.contextTokens >= 0), name);
    }
    assert.equal(out.hugeTokens.r === null || out.hugeTokens.r.contextTokens === 0, true, 'absurd token count rejected');
});

test('well-formed blobs still parse (varint across 32 bits, fixed-width fields skipped)', () => {
    const { parseRootBlob } = require(CURSOR_JS);
    const big = 5000000000; // > 2^32: the old `|=` parser corrupted this
    const f5 = Buffer.concat([tag(1, 0), varint(big), tag(2, 0), varint(200000)]);
    const blob = Buffer.concat([tag(2, 1), Buffer.alloc(8), tag(5, 2), varint(f5.length), f5,
        tag(9, 2), varint(4), Buffer.from('/a/b')]);
    const r = parseRootBlob(blob);
    assert.equal(r.contextTokens, big);
    assert.equal(r.projectUrl, '/a/b');
});

function stage(root, id, { createdAt, rootBlob, meta = {} }) {
    const dir = path.join(root, '.cursor', 'chats', 'c' + id, id);
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, 'store.db'));
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)');
    db.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)');
    const rootId = 'aaaa' + '0'.repeat(60);
    const metaVal = JSON.stringify({ agentId: id, createdAt, latestRootBlobId: rootId, ...meta });
    db.prepare('INSERT INTO meta VALUES (?, ?)').run('0', Buffer.from(metaVal).toString('hex'));
    db.prepare('INSERT INTO blobs VALUES (?, ?)').run(rootId, rootBlob);
    db.close();
}

test('collector: bad createdAt, hostile root blob and non-string ids never throw; healthy sessions still collected', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-cursor-hostile-'));
    const f5 = Buffer.concat([tag(1, 0), varint(1234), tag(2, 0), varint(200000)]);
    const goodBlob = Buffer.concat([tag(5, 2), varint(f5.length), f5]);
    stage(home, 'good-1', { createdAt: 1781386747699, rootBlob: goodBlob });
    stage(home, 'badate-2', { createdAt: 'not a date', rootBlob: goodBlob });
    stage(home, 'hugedate-3', { createdAt: 1e20, rootBlob: goodBlob });
    stage(home, 'objdate-4', { createdAt: { x: 1 }, rootBlob: goodBlob });
    stage(home, 'evil-5', { createdAt: 1781386747699, rootBlob: hostile.negativeLength });
    stage(home, 'objid-6', { createdAt: 1781386747699, rootBlob: goodBlob, meta: { agentId: { a: 1 } } });

    const cursor = require('../src/collectors/cursor');
    const state = {};
    const t0 = Date.now();
    const recs = cursor.collect(state, path.join(home, '.cursor'));
    assert.ok(Date.now() - t0 < 5000);
    const ids = recs.map((r) => r.id).sort();
    assert.deepEqual(ids, ['cursor:badate-2', 'cursor:good-1', 'cursor:hugedate-3', 'cursor:objdate-4']);
    for (const r of recs) {
        assert.ok(!Number.isNaN(Date.parse(r.ts)), r.id + ' has a real ts: ' + r.ts);
        assert.equal(r.input, 1234);
    }
    assert.ok(!state.processedSessions.includes('evil-5'), 'hostile blob yields no record');
});
