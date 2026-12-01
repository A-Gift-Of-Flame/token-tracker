'use strict';

// Data files are private: created 0600 at open, and an existing looser file
// owned by this user is tightened on the next append.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-mode-'));
process.env.TOKEN_TRACKER_DIR = tmp;
const store = require('../src/store');

const rec = (id, ts) => ({ id, ts, agent: 'x', model: 'm', input: 1, output: 1, cost: 0 });
const posix = process.platform !== 'win32';
const mode = (f) => fs.statSync(f).mode & 0o777;

test('new month files are created 0600 even under a permissive umask', { skip: !posix }, () => {
    const old = process.umask(0o000);
    try {
        store.append([rec('m1', '2026-07-02T00:00:00Z')]);
    } finally { process.umask(old); }
    assert.equal(mode(path.join(tmp, 'data', '2026-07.jsonl')), 0o600);
});

test('existing 0644 file is tightened on next append', { skip: !posix }, () => {
    const f = path.join(tmp, 'data', '2026-08.jsonl');
    fs.writeFileSync(f, JSON.stringify(rec('old', '2026-08-01T00:00:00Z')) + '\n', { mode: 0o644 });
    fs.chmodSync(f, 0o644);
    assert.equal(mode(f), 0o644);
    store.append([rec('m2', '2026-08-02T00:00:00Z')]);
    assert.equal(mode(f), 0o600);
    assert.ok(store.loadIds().has('m2') && store.loadIds().has('old'), 'data intact');
});
