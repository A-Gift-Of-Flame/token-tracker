'use strict';

// Service definitions embed user-controlled paths (home dir with spaces, a data
// dir override with %, $, quotes, ...). Each format must quote/escape per its own
// rules, and values that cannot be represented (newlines) must be refused.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');

delete process.env.TOKEN_TRACKER_DIR;

const {
    SERVICES, systemdUnitText, systemdWord, systemdEnvLine, plistText, schtasksXml, winQuote, xmlEscape,
} = require('../src/service');

const unitLines = (text) => text.split('\n');
const execLine = (text) => unitLines(text).find((l) => l.startsWith('ExecStart='));

test('systemd ExecStart: spaces, quotes, backslashes, % and $ are escaped; plain paths stay bare', () => {
    assert.equal(systemdWord('/usr/bin/node'), '/usr/bin/node');
    assert.equal(systemdWord('/home/my user/tt.js'), '"/home/my user/tt.js"');
    assert.equal(systemdWord('/p/a"b'), '"/p/a\\"b"');
    assert.equal(systemdWord('/p/a\\b'), '"/p/a\\\\b"');
    assert.equal(systemdWord('/p/100%/x'), '/p/100%%/x', '% is a specifier: literal is %%');
    assert.equal(systemdWord('/p/$HOME/x'), '/p/$$HOME/x', '$ substitutes in ExecStart: literal is $$');
    assert.equal(systemdWord("/p/it's"), '"/p/it\'s"');
    // The executable is not $-substituted by systemd, and may not contain quotes/backslashes at all.
    assert.equal(systemdWord('/opt/$x/node', 'node path', { executable: true }), '/opt/$x/node');
    assert.equal(systemdWord('/opt/100%/node', 'node path', { executable: true }), '/opt/100%%/node');
    for (const bad of ['/o/a"b/node', "/o/a'b/node", '/o/a\\b/node']) {
        assert.throws(() => systemdWord(bad, 'node path', { executable: true }), /cannot run as an executable path/);
    }
    const text = systemdUnitText(SERVICES.sync, 45, { node: '/opt/my node/bin/node', ttJs: '/home/a b/50%/$x/"q"/tt.js', env: {} });
    assert.equal(execLine(text), 'ExecStart="/opt/my node/bin/node" "/home/a b/50%%/$$x/\\"q\\"/tt.js" watch --interval 45');
});

test('systemd Environment=: quoted as one word, % doubled, quotes/backslashes escaped', () => {
    assert.equal(systemdEnvLine('TOKEN_TRACKER_DIR', '/data/tt'), 'Environment=TOKEN_TRACKER_DIR=/data/tt');
    assert.equal(systemdEnvLine('TOKEN_TRACKER_DIR', '/my data/tt'), 'Environment="TOKEN_TRACKER_DIR=/my data/tt"');
    assert.equal(systemdEnvLine('TOKEN_TRACKER_DIR', '/d/50%/x'), 'Environment=TOKEN_TRACKER_DIR=/d/50%%/x');
    assert.equal(systemdEnvLine('K', 'a"b\\c d'), 'Environment="K=a\\"b\\\\c d"');
    assert.equal(systemdEnvLine('K', '$HOME x'), 'Environment="K=$HOME x"', '$ is not substituted in Environment=');
    assert.throws(() => systemdEnvLine('bad name', 'x'), /invalid environment variable name/);
    const text = systemdUnitText(SERVICES.sync, 60, { node: '/n', ttJs: '/t.js', env: { TOKEN_TRACKER_DIR: '/my data/100%' } });
    assert.ok(unitLines(text).includes('Environment="TOKEN_TRACKER_DIR=/my data/100%%"'));
});

test('newlines and control characters are rejected everywhere', () => {
    assert.throws(() => systemdWord('/p/a\nExecStartPost=/bin/evil'), /control character/);
    assert.throws(() => systemdWord('/p/a\rb'), /control character/);
    assert.throws(() => systemdEnvLine('K', 'v\nExecStart=/bin/evil'), /control character/);
    assert.throws(() => systemdUnitText(SERVICES.sync, 60, { node: '/n', ttJs: '/t.js\n[Service]', env: {} }), /control character/);
    assert.throws(() => plistText(SERVICES.sync, 60, { node: '/n', ttJs: '/t\n.js', env: {} }), /control character/);
    assert.throws(() => winQuote('C:\\a\nb'), /control character/);
    assert.throws(() => schtasksXml(SERVICES.sync, 15, 'U', { node: 'C:\\n\node.exe', ttJs: 'C:\\t.js' }), /control character/);
});

test('systemd injection attempt cannot add a directive', () => {
    const text = systemdUnitText(SERVICES.sync, 60, { node: '/n', ttJs: '/t.js', env: { TOKEN_TRACKER_DIR: '/x" Foo=bar "' } });
    const envLine = unitLines(text).find((l) => l.startsWith('Environment='));
    assert.equal(envLine, 'Environment="TOKEN_TRACKER_DIR=/x\\" Foo=bar \\""');
    assert.equal(unitLines(text).filter((l) => l.startsWith('Environment=')).length, 1);
});

test('systemd unit sandboxing: NoNewPrivileges for both, PrivateTmp for sync only', () => {
    const sync = systemdUnitText(SERVICES.sync, 60, { node: '/n', ttJs: '/t.js', env: {} });
    const presence = systemdUnitText(SERVICES.presence, 60, { node: '/n', ttJs: '/t.js', env: {} });
    assert.ok(unitLines(sync).includes('NoNewPrivileges=yes'));
    assert.ok(unitLines(sync).includes('PrivateTmp=yes'));
    assert.ok(unitLines(presence).includes('NoNewPrivileges=yes'));
    assert.ok(!unitLines(presence).includes('PrivateTmp=yes'), 'Discord IPC may live in /tmp');
    assert.ok(unitLines(sync).includes('Restart=always'));
    for (const t of [sync, presence]) {
        // every directive sits in its own section, in order
        assert.ok(t.indexOf('[Unit]') < t.indexOf('[Service]') && t.indexOf('[Service]') < t.indexOf('[Install]'));
    }
});

test('systemd-analyze accepts a unit with hostile-looking paths (when available)', { skip: (() => { try { execFileSync('systemd-analyze', ['--version'], { stdio: 'ignore' }); return false; } catch { return true; } })() }, () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-unit-'));
    // verify only parses the unit; the binary must exist, so use real absolute paths with odd characters.
    const odd = path.join(dir, 'my dir 100% $x');
    fs.mkdirSync(odd);
    const node = path.join(odd, 'node');
    fs.writeFileSync(node, '#!/bin/sh\n', { mode: 0o755 });
    const unit = path.join(dir, 'tt-test.service');
    fs.writeFileSync(unit, systemdUnitText(SERVICES.sync, 60, { node, ttJs: path.join(odd, 'a "q" tt.js'), env: { TOKEN_TRACKER_DIR: odd + ' "e"' } }));
    let out = '';
    try { out = execFileSync('systemd-analyze', ['--user', 'verify', unit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    assert.doesNotMatch(out, /Invalid|invalid|Unknown|not absolute|Failed to parse|Unbalanced|quote/i, out);
});

test('launchd plist: every value is XML-escaped', () => {
    const text = plistText(SERVICES.sync, 30, { node: '/n/<node>', ttJs: '/a&b/"t".js', env: { TOKEN_TRACKER_DIR: "/d/</string><key>X</key>'q" } });
    assert.ok(!text.includes('</string><key>X</key>'), 'no break-out of the string element');
    assert.match(text, /<string>\/n\/&lt;node&gt;<\/string>/);
    assert.match(text, /<string>\/a&amp;b\/&quot;t&quot;\.js<\/string>/);
    assert.match(text, /<string>\/d\/&lt;\/string&gt;&lt;key&gt;X&lt;\/key&gt;&apos;q<\/string>/);
    assert.equal(xmlEscape(`&<>"'`), '&amp;&lt;&gt;&quot;&apos;');
    // still the plist the old tests expect
    assert.match(plistText(SERVICES.sync, 30, { env: {} }), /<key>Label<\/key><string>com\.token-tracker\.watch<\/string>/);
});

test('Windows: CommandLineToArgvW quoting and XML escaping in the task definition', () => {
    assert.equal(winQuote('plain'), 'plain');
    assert.equal(winQuote('C:\\Program Files\\node.exe'), '"C:\\Program Files\\node.exe"');
    assert.equal(winQuote('a"b'), '"a\\"b"');
    assert.equal(winQuote('C:\\dir with space\\'), '"C:\\dir with space\\\\"', 'trailing backslashes are doubled before the closing quote');
    assert.equal(winQuote('x\\"y'), '"x\\\\\\"y"');
    assert.equal(winQuote(''), '""');
    assert.equal(winQuote('node', { always: true }), '"node"');
    const xml = schtasksXml(SERVICES.sync, 15, 'D\\u&ser', { node: 'C:\\Program Files\\nodejs\\node.exe', ttJs: 'C:\\Users\\a b\\R&D\\tt.js' });
    assert.match(xml, /<Arguments>--headless &quot;C:\\Program Files\\nodejs\\node\.exe&quot; &quot;C:\\Users\\a b\\R&amp;D\\tt\.js&quot; watch --interval 15<\/Arguments>/);
    assert.match(xml, /<UserId>D\\u&amp;ser<\/UserId>/);
});

test('schtasks forwards TOKEN_TRACKER_DIR through cmd.exe; no wrapper without an override', () => {
    const plain = schtasksXml(SERVICES.sync, 15, 'U', { node: 'C:\\n\\node.exe', ttJs: 'C:\\t.js', env: {} });
    assert.doesNotMatch(plain, /cmd\.exe/);
    const xml = schtasksXml(SERVICES.sync, 15, 'U', { node: 'C:\\n\\node.exe', ttJs: 'C:\\t.js', env: { TOKEN_TRACKER_DIR: 'C:\\Data & Co\\tt' } });
    assert.match(xml, /<Arguments>--headless cmd\.exe \/d \/s \/c &quot;set &quot;TOKEN_TRACKER_DIR=C:\\Data &amp; Co\\tt&quot;&amp;&amp; &quot;C:\\n\\node\.exe&quot; &quot;C:\\t\.js&quot; watch --interval 15&quot;<\/Arguments>/);
    assert.throws(() => schtasksXml(SERVICES.sync, 15, 'U', { node: 'n', ttJs: 't', env: { TOKEN_TRACKER_DIR: 'C:\\%PATH%' } }), /cmd\.exe/);
    assert.throws(() => schtasksXml(SERVICES.sync, 15, 'U', { node: 'n', ttJs: 't', env: { 'BAD NAME': 'x' } }), /invalid environment variable name/);
});

test('schtasks picks up TOKEN_TRACKER_DIR from the process env like systemd/launchd', () => {
    process.env.TOKEN_TRACKER_DIR = 'C:\\tt-data';
    try {
        const xml = schtasksXml(SERVICES.sync, 15, 'U', { node: 'n', ttJs: 't' });
        assert.match(xml, /set &quot;TOKEN_TRACKER_DIR=C:\\tt-data&quot;/);
        assert.match(systemdUnitText(SERVICES.sync, 60, { node: '/n', ttJs: '/t.js' }), /Environment="?TOKEN_TRACKER_DIR=/);
    } finally { delete process.env.TOKEN_TRACKER_DIR; }
});
