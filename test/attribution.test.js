'use strict';

// Shared-host attribution: SessionStart hook install/uninstall coexisting with
// the presence hooks, `tt hook session-start` writing sessions-map.jsonl.

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-attr-root-'));
process.env.TOKEN_TRACKER_DIR = root;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const attr = require('../src/attribution');
const presence = require('../src/presence/install');

function tmpSettings(initial) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-attr-settings-'));
    const file = path.join(dir, 'settings.json');
    if (initial) fs.writeFileSync(file, JSON.stringify(initial));
    return file;
}
const cmds = (settings, ev) => (settings.hooks[ev] || []).flatMap((e) => e.hooks.map((h) => h.command));

test('install is idempotent and coexists with presence hooks and user hooks', () => {
    const settingsFile = tmpSettings({
        theme: 'dark',
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }] },
    });
    presence.installPresenceHooks({ settingsFile });
    attr.installAttribution({ settingsFile });
    attr.installAttribution({ settingsFile });
    let s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.equal(s.theme, 'dark');
    assert.deepEqual(cmds(s, 'SessionStart'), ['echo user-hook', presence.START_COMMAND, attr.HOOK_COMMAND]);
    assert.deepEqual(cmds(s, 'SessionEnd'), [presence.END_COMMAND]);
    assert.equal(attr.attributionStatus({ settingsFile, env: {} }).installed, true);

    // uninstall removes only our hook
    attr.uninstallAttribution({ settingsFile });
    s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.deepEqual(cmds(s, 'SessionStart'), ['echo user-hook', presence.START_COMMAND]);
    assert.deepEqual(cmds(s, 'SessionEnd'), [presence.END_COMMAND]);
    assert.equal(attr.attributionStatus({ settingsFile, env: {} }).installed, false);

    // and presence uninstall leaves attribution alone
    attr.installAttribution({ settingsFile });
    presence.uninstallPresenceHooks({ settingsFile });
    s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.deepEqual(cmds(s, 'SessionStart'), ['echo user-hook', attr.HOOK_COMMAND]);
});

test('install honors CLAUDE_CONFIG_DIR via settings path resolution', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-attr-cfg-'));
    const r = attr.installAttribution({ env: { CLAUDE_CONFIG_DIR: dir } });
    assert.equal(r.file, path.join(dir, 'settings.json'));
    assert.ok(fs.existsSync(r.file));
});

test('recordSessionStart: no-op unless TT_MEMBER is a valid handle', () => {
    const mapFile = path.join(root, 'm1.jsonl');
    assert.equal(attr.recordSessionStart({ session_id: 's1' }, { env: {}, mapFile }), null);
    assert.equal(attr.recordSessionStart({ session_id: 's1' }, { env: { TT_MEMBER: 'bad handle!' }, mapFile }), null);
    assert.equal(attr.recordSessionStart({ session_id: 's1' }, { env: { TT_MEMBER: 'a'.repeat(41) }, mapFile }), null);
    assert.equal(attr.recordSessionStart({}, { env: { TT_MEMBER: 'alice' }, mapFile }), null);
    assert.equal(attr.recordSessionStart({ session_id: '../../etc' }, { env: { TT_MEMBER: 'alice' }, mapFile }), null);
    assert.ok(!fs.existsSync(mapFile));
    const e = attr.recordSessionStart({ session_id: 's1' }, { env: { TT_MEMBER: 'Alice.B-1_x' }, mapFile, now: 0 });
    assert.deepEqual(e, { session: 's1', member: 'alice.b-1_x', ts: '1970-01-01T00:00:00.000Z' });
    attr.recordSessionStart({ session_id: 's2' }, { env: { TT_MEMBER: 'bob' }, mapFile });
    attr.recordSessionStart({ session_id: 's1' }, { env: { TT_MEMBER: 'carol' }, mapFile }); // last wins
    const map = attr.loadSessionMap(mapFile);
    assert.equal(map.get('s1'), 'carol');
    assert.equal(map.get('s2'), 'bob');
});

test('CLI: `tt hook session-start` reads stdin JSON and writes the map, printing nothing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-attr-cli-'));
    const run = (env) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'tt.js'), 'hook', 'session-start'], {
        input: JSON.stringify({ session_id: 'cli-sess', hook_event_name: 'SessionStart', cwd: '/secret/path' }),
        env: { PATH: process.env.PATH, TOKEN_TRACKER_DIR: dir, ...env },
        encoding: 'utf8',
    });
    const none = run({});
    assert.equal(none.status, 0);
    assert.equal(none.stdout, '');
    assert.ok(!fs.existsSync(path.join(dir, 'sessions-map.jsonl')), 'no TT_MEMBER => no-op');
    const ok = run({ TT_MEMBER: 'dave' });
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout, '');
    const text = fs.readFileSync(path.join(dir, 'sessions-map.jsonl'), 'utf8');
    const entry = JSON.parse(text.trim());
    assert.equal(entry.session, 'cli-sess');
    assert.equal(entry.member, 'dave');
    assert.ok(!text.includes('/secret/path'), 'no cwd/path stored');
});
