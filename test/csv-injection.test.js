'use strict';

// CSV formula injection: agent / model / project names are untrusted text that a
// spreadsheet would evaluate if a cell starts with = + - @ tab or CR.

const os = require('os');
const fs = require('fs');
const path = require('path');

process.env.TOKEN_TRACKER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-csv-'));

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toCsv } = require('../src/export');

test('cells starting with = + - @ tab CR get a leading quote', () => {
    const rows = [['=HYPERLINK("http://evil","x")'], ['+1+1'], ['-2+3'], ['@SUM(A1)'], ['\tcmd'], ['\rcmd'], ['normal'], ['a=b'], ['']];
    const lines = toCsv({ headers: ['h'], rows }).split('\n');
    assert.equal(lines[1], '"\'=HYPERLINK(""http://evil"",""x"")"');
    assert.equal(lines[2], "'+1+1");
    assert.equal(lines[3], "'-2+3");
    assert.equal(lines[4], "'@SUM(A1)");
    const out = toCsv({ headers: ['h'], rows: [['\tcmd'], ['\rcmd']] });
    assert.ok(out.includes("'\tcmd"));
    assert.ok(out.includes('"\'\rcmd"'), 'CR cell is also quoted for CSV framing');
    assert.ok(lines.includes('normal'));
    assert.ok(lines.includes('a=b'), 'only a LEADING trigger is neutralized');
});

test('real numbers (including negatives) and headers of normal names are untouched', () => {
    const out = toCsv({ headers: ['agent', 'delta'], rows: [['x', -5], ['y', 0.25], ['z', 1e-7]] });
    assert.equal(out, 'agent,delta\nx,-5\ny,0.25\nz,1e-7');
});

test('existing quoting rules still apply', () => {
    assert.equal(toCsv({ headers: ['h'], rows: [['a,b'], ['say "hi"'], ['l1\nl2']] }), 'h\n"a,b"\n"say ""hi"""\n"l1\nl2"');
});
