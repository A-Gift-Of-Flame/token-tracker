'use strict';

// settings.json safety for the presence + attribution hook installers:
// never destroy a file we cannot parse, keep BOM / symlink / mode, no-op writes
// are skipped, uninstall is surgical and never creates anything.

const os = require('os');
const fs = require('fs');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-settings-root-'));
process.env.TOKEN_TRACKER_DIR = root;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const presence = require('../src/presence/install');
const attr = require('../src/attribution');

const posix = process.platform !== 'win32';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'tt-settings-')); }
function put(raw, name = 'settings.json') {
    const dir = tmpDir();
    const file = path.join(dir, name);
    fs.writeFileSync(file, raw);
    return file;
}
const startCmds = (s) => (s.hooks.SessionStart || []).flatMap((e) => e.hooks.map((h) => h.command));

test('malformed JSON aborts every installer and never writes', () => {
    const raw = '{ "theme": "dark", // user comment\n  "hooks": { oops';
    const file = put(raw);
    for (const fn of [
        () => presence.installPresenceHooks({ settingsFile: file }),
        () => presence.uninstallPresenceHooks({ settingsFile: file }),
        () => attr.installAttribution({ settingsFile: file }),
        () => attr.uninstallAttribution({ settingsFile: file }),
    ]) {
        assert.throws(fn, (err) => err.code === 'SETTINGS_INVALID' && /not valid JSON/.test(err.message) && /nothing was changed/.test(err.message));
    }
    assert.equal(fs.readFileSync(file, 'utf8'), raw, 'file byte-identical');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json'], 'no temp files left behind');
    // status degrades gracefully instead of throwing
    const st = attr.attributionStatus({ settingsFile: file, env: {} });
    assert.equal(st.installed, false);
    assert.match(st.settingsError, /not valid JSON/);
});

test('non-object top level and non-object hooks are refused with a clear error (no TypeError)', () => {
    for (const raw of ['[]', '"x"', 'null', '{"hooks": []}', '{"hooks": "x"}', '{"hooks": 5}', '{"hooks": {"SessionStart": {}}}']) {
        const file = put(raw);
        for (const fn of [
            () => presence.installPresenceHooks({ settingsFile: file }),
            () => attr.installAttribution({ settingsFile: file }),
            () => attr.uninstallAttribution({ settingsFile: file }),
            () => presence.uninstallPresenceHooks({ settingsFile: file }),
        ]) {
            assert.throws(fn, (err) => err.name === 'SettingsError', 'input ' + raw);
        }
        assert.equal(fs.readFileSync(file, 'utf8'), raw, 'unchanged: ' + raw);
    }
});

test('UTF-8 BOM is stripped for parsing and preserved on write', () => {
    const file = put('﻿' + JSON.stringify({ theme: 'dark', hooks: {} }));
    attr.installAttribution({ settingsFile: file });
    const bytes = fs.readFileSync(file);
    assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'BOM kept');
    const s = JSON.parse(bytes.toString('utf8').slice(1));
    assert.equal(s.theme, 'dark');
    assert.deepEqual(startCmds(s), [attr.HOOK_COMMAND]);
    // a file without BOM stays without
    const plain = put(JSON.stringify({}));
    attr.installAttribution({ settingsFile: plain });
    assert.notEqual(fs.readFileSync(plain)[0], 0xEF);
});

test('empty file is treated as {}', () => {
    const file = put('');
    attr.installAttribution({ settingsFile: file });
    assert.deepEqual(startCmds(JSON.parse(fs.readFileSync(file, 'utf8'))), [attr.HOOK_COMMAND]);
});

test('symlinked settings.json stays a symlink; the target is updated', { skip: !posix }, () => {
    const dir = tmpDir();
    const real = path.join(dir, 'dotfiles', 'claude-settings.json');
    fs.mkdirSync(path.dirname(real));
    fs.writeFileSync(real, JSON.stringify({ theme: 'light' }));
    const link = path.join(dir, 'settings.json');
    fs.symlinkSync(real, link);
    presence.installPresenceHooks({ settingsFile: link });
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'still a symlink');
    assert.equal(fs.realpathSync(link), fs.realpathSync(real));
    const s = JSON.parse(fs.readFileSync(real, 'utf8'));
    assert.equal(s.theme, 'light');
    assert.deepEqual(startCmds(s), [presence.START_COMMAND]);
    presence.uninstallPresenceHooks({ settingsFile: link });
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.deepEqual(startCmds(JSON.parse(fs.readFileSync(real, 'utf8'))), []);
});

test('dangling symlink: the write lands on the link target, link kept', { skip: !posix }, () => {
    const dir = tmpDir();
    const real = path.join(dir, 'target.json');
    const link = path.join(dir, 'settings.json');
    fs.symlinkSync(real, link);
    attr.installAttribution({ settingsFile: link });
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.ok(fs.existsSync(real));
});

test('no-op install does not rewrite the file; uninstall of a missing file creates nothing', () => {
    const file = put(JSON.stringify({ a: 1 }));
    const first = attr.installAttribution({ settingsFile: file });
    assert.equal(first.changed, true);
    const old = new Date(Date.now() - 3600e3);
    fs.utimesSync(file, old, old);
    const before = fs.statSync(file);
    const second = attr.installAttribution({ settingsFile: file });
    assert.equal(second.changed, false);
    assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs, 'mtime untouched');
    assert.equal(attr.uninstallAttribution({ settingsFile: path.join(tmpDir(), 'nope', 'settings.json') }).changed, false);

    const dir = tmpDir();
    const missing = path.join(dir, 'sub', 'settings.json');
    presence.uninstallPresenceHooks({ settingsFile: missing });
    attr.uninstallAttribution({ settingsFile: missing });
    assert.equal(fs.existsSync(missing), false);
    assert.equal(fs.existsSync(path.dirname(missing)), false, 'no directory created either');

    // uninstall that finds nothing to remove leaves the original formatting alone
    const odd = put('{"x":1,   "y": 2}');
    presence.uninstallPresenceHooks({ settingsFile: odd });
    assert.equal(fs.readFileSync(odd, 'utf8'), '{"x":1,   "y": 2}');
});

test('uninstall removes only our hook objects; foreign hooks in the same entry survive', () => {
    const foreign = { type: 'command', command: 'echo foreign' };
    const file = put(JSON.stringify({
        hooks: {
            SessionStart: [
                { matcher: 'startup', hooks: [foreign, { type: 'command', command: attr.HOOK_COMMAND }, { type: 'command', command: presence.START_COMMAND }] },
                { hooks: [{ type: 'command', command: attr.HOOK_COMMAND }] },
            ],
            SessionEnd: [{ hooks: [{ type: 'command', command: presence.END_COMMAND }] }],
            Stop: [{ hooks: [foreign] }],
        },
    }));
    attr.uninstallAttribution({ settingsFile: file });
    presence.uninstallPresenceHooks({ settingsFile: file });
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(s.hooks.SessionStart, [{ matcher: 'startup', hooks: [foreign] }], 'entry kept with matcher + foreign hook; fully-ours entry dropped');
    assert.equal(s.hooks.SessionEnd, undefined, 'emptied event key removed');
    assert.deepEqual(s.hooks.Stop, [{ hooks: [foreign] }]);
});

test('file mode is preserved across a rewrite and no temp files remain', { skip: !posix }, () => {
    const file = put(JSON.stringify({}));
    fs.chmodSync(file, 0o640);
    attr.installAttribution({ settingsFile: file });
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    const file2 = put(JSON.stringify({}));
    fs.chmodSync(file2, 0o600);
    presence.installPresenceHooks({ settingsFile: file2 });
    assert.equal(fs.statSync(file2).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(file2)), ['settings.json']);
});

test('installed attribution hook carries a short timeout; an old entry without one is refreshed', () => {
    const file = put(JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: attr.HOOK_COMMAND }] }] },
    }));
    attr.installAttribution({ settingsFile: file });
    let s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(s.hooks.SessionStart.length, 1, 'not duplicated');
    assert.equal(s.hooks.SessionStart[0].hooks[0].timeout, attr.HOOK_TIMEOUT_S);
    assert.ok(attr.HOOK_TIMEOUT_S > 0 && attr.HOOK_TIMEOUT_S <= 10);
    const fresh = put('{}');
    attr.installAttribution({ settingsFile: fresh });
    s = JSON.parse(fs.readFileSync(fresh, 'utf8'));
    assert.equal(s.hooks.SessionStart[0].hooks[0].timeout, attr.HOOK_TIMEOUT_S);
});
