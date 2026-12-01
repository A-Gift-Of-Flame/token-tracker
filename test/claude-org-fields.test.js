'use strict';

// Claude collector org fields: session, sidechain, tool_use counts (names only),
// and memberHint attached from the shared-host sessions map.

const os = require('os');
const fs = require('fs');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-cc-home-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-cc-root-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TOKEN_TRACKER_DIR = root;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const cc = require('../src/collectors/claude-code');

function line(over = {}) {
    return JSON.stringify({
        type: 'assistant', requestId: 'req_1', sessionId: 'sess-a', timestamp: '2026-06-13T10:00:00.000Z', cwd: '/x/proj',
        message: { model: 'claude-opus-4', usage: { input_tokens: 10, output_tokens: 5 }, content: [] },
        ...over,
    });
}

test('parseLine extracts session, sidechain and tool counts', () => {
    const rec = cc.parseLine(line({
        isSidechain: true,
        message: {
            model: 'm', usage: { input_tokens: 1, output_tokens: 1 },
            content: [
                { type: 'text', text: 'SECRET PROMPT TEXT' },
                { type: 'tool_use', name: 'Read', input: { file_path: '/etc/passwd' } },
                { type: 'tool_use', name: 'Read', input: { file_path: '/b' } },
                { type: 'tool_use', name: 'Bash', input: { command: 'rm -rf secret' } },
            ],
        },
    }));
    assert.equal(rec.session, 'sess-a');
    assert.equal(rec.sidechain, true);
    assert.deepEqual(rec.tools, { Read: 2, Bash: 1 });
    const wire = JSON.stringify(rec);
    for (const leak of ['SECRET', 'passwd', 'rm -rf', 'file_path', 'command']) assert.ok(!wire.includes(leak), leak);
});

test('non-sidechain, tool-less turn carries no sidechain/tools fields', () => {
    const rec = cc.parseLine(line({ isSidechain: false }));
    assert.equal(rec.session, 'sess-a');
    assert.equal('sidechain' in rec, false);
    assert.equal('tools' in rec, false);
});

test('tools are capped at 32 distinct names', () => {
    const content = [];
    for (let i = 0; i < 40; i++) content.push({ type: 'tool_use', name: 'tool' + i });
    content.push({ type: 'tool_use', name: 'tool0' });
    const tools = cc.countTools(content);
    assert.equal(Object.keys(tools).length, 32);
    assert.equal(tools.tool0, 2);
    assert.equal(cc.countTools([{ type: 'text' }]), null);
});

test('collect merges tool counts across streamed lines of one request and attaches memberHint', () => {
    const proj = path.join(home, '.claude', 'projects', 'p1');
    fs.mkdirSync(proj, { recursive: true });
    const l1 = line({ message: { model: 'm', usage: { input_tokens: 5, output_tokens: 5 }, content: [{ type: 'tool_use', name: 'Read' }] } });
    const l2 = line({ message: { model: 'm', usage: { input_tokens: 5, output_tokens: 5 }, content: [{ type: 'tool_use', name: 'Read' }, { type: 'tool_use', name: 'Edit' }] } });
    const l3 = line({ requestId: 'req_2', sessionId: 'sess-b' });
    fs.writeFileSync(path.join(proj, 's.jsonl'), [l1, l2, l3].join('\n') + '\n');
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(path.join(proj, 's.jsonl'), old, old);
    fs.writeFileSync(path.join(root, 'sessions-map.jsonl'),
        JSON.stringify({ session: 'sess-a', member: 'alice', ts: '2026-06-13T09:59:00Z' }) + '\n');

    const recs = cc.collect({});
    assert.equal(recs.length, 2);
    const r1 = recs.find((r) => r.id === 'claude-code:req_1');
    assert.deepEqual(r1.tools, { Read: 2, Edit: 1 });
    assert.equal(r1.memberHint, 'alice');
    const r2 = recs.find((r) => r.id === 'claude-code:req_2');
    assert.equal(r2.memberHint, undefined);
});
