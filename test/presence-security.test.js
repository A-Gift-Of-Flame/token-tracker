'use strict';

// Presence hardening: Discord IPC socket ownership + frame cap, the stale-pid
// kill in the launcher, and project-name redaction.

const os = require('os');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const EventEmitter = require('events');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-psec-root-'));
process.env.TOKEN_TRACKER_DIR = root;
delete process.env.TT_PRESENCE_REDACT_PROJECT;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DiscordIPC, OP, MAX_FRAME_BYTES, decodeFrames, encodeFrame, verifySocketOwner } = require('../src/presence/discord-ipc');
const { replaceOldDaemon, classifyDaemonPid, readProcessCommand } = require('../src/presence/launcher');
const { daemonPaths } = require('../src/presence/daemon-paths');
const { renderPresenceActivity, redactProjectSetting } = require('../src/presence/render');

const posix = process.platform !== 'win32';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function listen(sockPath) {
    return new Promise((resolve) => {
        const srv = net.createServer();
        srv.listen(sockPath, () => resolve(srv));
    });
}

// --- frame cap ---------------------------------------------------------------

test('decodeFrames: oversized or negative frame length is refused, normal frames pass', () => {
    const head = (len) => { const b = Buffer.alloc(8); b.writeInt32LE(OP.FRAME, 0); b.writeInt32LE(len, 4); return b; };
    assert.throws(() => decodeFrames(head(MAX_FRAME_BYTES + 1)), /invalid Discord IPC frame length/);
    assert.throws(() => decodeFrames(head(0x7fffffff)), /invalid/);
    assert.throws(() => decodeFrames(head(-1)), /invalid/);
    const ok = decodeFrames(encodeFrame(OP.FRAME, { cmd: 'x' }));
    assert.equal(ok.frames.length, 1);
});

test('DiscordIPC drops the connection when a peer announces a gigantic frame', () => {
    const sock = new EventEmitter();
    let destroyed = false;
    sock.destroy = () => { destroyed = true; };
    sock.write = (c, cb) => { if (cb) cb(); return true; };
    const ipc = new DiscordIPC('c', {});
    ipc.socket = sock;
    const b = Buffer.alloc(8);
    b.writeInt32LE(OP.FRAME, 0);
    b.writeInt32LE(0x7fffffff, 4);
    ipc._onData(b);
    assert.equal(destroyed, true);
    assert.equal(ipc._buf.length, 8, 'nothing more than the header was buffered');
});

// --- socket ownership --------------------------------------------------------

test('verifySocketOwner: own unix socket ok; regular file, missing, foreign uid refused', { skip: !posix }, async () => {
    const dir = tmp('tt-psec-sock-');
    const sock = path.join(dir, 'discord-ipc-0');
    const srv = await listen(sock);
    try {
        assert.equal(verifySocketOwner(sock, { bases: [dir] }), true);
        assert.equal(verifySocketOwner(sock, { uid: process.getuid() + 1, bases: [dir] }), false, 'owned by someone else');
        const file = path.join(dir, 'discord-ipc-1');
        fs.writeFileSync(file, 'x');
        assert.equal(verifySocketOwner(file, { bases: [dir] }), false, 'not a socket');
        assert.equal(verifySocketOwner(path.join(dir, 'nope'), { bases: [dir] }), false);
    } finally { srv.close(); }
});

test('verifySocketOwner: symlink is followed only inside trusted runtime dirs', { skip: !posix }, async () => {
    const trusted = tmp('tt-psec-trusted-');
    const elsewhere = tmp('tt-psec-elsewhere-');
    const realSock = path.join(trusted, 'snap.discord-ipc');
    const foreignSock = path.join(elsewhere, 'attacker-ipc');
    const s1 = await listen(realSock);
    const s2 = await listen(foreignSock);
    try {
        const okLink = path.join(trusted, 'discord-ipc-0');
        fs.symlinkSync(realSock, okLink);
        assert.equal(verifySocketOwner(okLink, { bases: [trusted] }), true, 'symlink within the trusted dir');
        const evilLink = path.join(trusted, 'discord-ipc-1');
        fs.symlinkSync(foreignSock, evilLink);
        assert.equal(verifySocketOwner(evilLink, { bases: [trusted] }), false, 'symlink to elsewhere');
        const toFile = path.join(trusted, 'discord-ipc-2');
        fs.symlinkSync('/etc/passwd', toFile);
        assert.equal(verifySocketOwner(toFile, { bases: [trusted] }), false);
        const dangling = path.join(trusted, 'discord-ipc-3');
        fs.symlinkSync(path.join(trusted, 'gone'), dangling);
        assert.equal(verifySocketOwner(dangling, { bases: [trusted] }), false);
    } finally { s1.close(); s2.close(); }
});

test('DiscordIPC.connect never connects to a candidate that fails verification', { skip: !posix }, async () => {
    const connected = [];
    const make = (verify) => new DiscordIPC('client', {
        paths: ['/x/discord-ipc-0', '/x/discord-ipc-1'],
        existsSync: () => true,
        verifySocket: verify,
        createConnection: (p) => {
            connected.push(p);
            const s = new EventEmitter();
            s.destroy = () => {}; s.write = (c, cb) => { if (cb) cb(); return true; }; s.end = () => {};
            process.nextTick(() => s.emit('error', new Error('refused')));
            return s;
        },
    });
    await assert.rejects(make((p) => p.endsWith('-1')).connect(), /not found/);
    assert.deepEqual(connected, ['/x/discord-ipc-1'], 'only the verified candidate was dialled');
    connected.length = 0;
    await assert.rejects(make(() => false).connect(), /not found/);
    assert.deepEqual(connected, []);
    // Default verifier on a real, non-socket file: refused without dialling.
    const dir = tmp('tt-psec-def-');
    const decoy = path.join(dir, 'discord-ipc-0');
    fs.writeFileSync(decoy, 'x');
    const ipc = new DiscordIPC('client', { paths: [decoy], createConnection: () => { throw new Error('must not dial'); } });
    await assert.rejects(ipc.connect(), /not found/);
});

// --- stale pid ---------------------------------------------------------------

function lockFor(pid, script) {
    const dir = tmp('tt-psec-lock-');
    const paths = daemonPaths({ root: dir });
    fs.mkdirSync(paths.STATE_DIR, { recursive: true });
    fs.writeFileSync(paths.LOCK, pid + '\n' + script);
    return paths;
}

test('stale pid reused by an unrelated process is NOT signalled; lock is replaced', async () => {
    const paths = lockFor(4242, '/old/daemon.js');
    const signals = [];
    const r = await replaceOldDaemon(paths, {
        daemonScript: '/new/daemon.js',
        procCommand: () => ['/usr/bin/vim', 'notes.txt'],
        kill: (pid, sig) => { if (sig === 0) return true; signals.push([pid, sig]); return true; },
    });
    assert.deepEqual(signals, []);
    assert.equal(r.action, 'replaced');
    assert.equal(r.killed, false);
    assert.ok(!fs.existsSync(paths.LOCK));
});

test('same-script lock but pid reused by something else is stale, not "already running"', async () => {
    const script = '/same/daemon.js';
    const paths = lockFor(4243, script);
    const r = await replaceOldDaemon(paths, {
        daemonScript: script,
        procCommand: () => ['/usr/bin/python3', 'server.py'],
        kill: (pid, sig) => { if (sig === 0) return true; throw new Error('must not signal'); },
    });
    assert.equal(r.action, 'replaced');
});

test('unverifiable pid (command unreadable) is never killed', async () => {
    const paths = lockFor(4244, '/old/daemon.js');
    const r = await replaceOldDaemon(paths, {
        daemonScript: '/new/daemon.js',
        procCommand: () => null,
        kill: (pid, sig) => { if (sig === 0) return true; throw new Error('must not signal'); },
    });
    assert.equal(r.action, 'replaced');
    assert.equal(r.killed, false);
});

test('our own old-version daemon IS terminated', async () => {
    const paths = lockFor(4245, '/old/daemon.js');
    let alive = true;
    const signals = [];
    const r = await replaceOldDaemon(paths, {
        daemonScript: '/new/daemon.js',
        procCommand: () => ['/usr/bin/node', '/home/u/.local/bin/tt', 'presence', 'daemon'],
        kill: (pid, sig) => { if (sig === 0) { if (alive) return true; throw new Error('dead'); } signals.push([pid, sig]); alive = false; return true; },
    });
    assert.deepEqual(signals, [[4245, 'SIGTERM']]);
    assert.equal(r.killed, true);
});

test('classifyDaemonPid matches only `<tt> presence daemon`', () => {
    const c = (args, lock) => classifyDaemonPid(1, lock || null, { procCommand: () => args });
    assert.equal(c(['node', '/x/bin/tt.js', 'presence', 'daemon']), 'ours');
    assert.equal(c(['node', '/x/bin/tt.js', 'presence']), 'foreign');
    assert.equal(c(['node', '/x/bin/tt.js', 'watch']), 'foreign');
    assert.equal(c(['node', 'other.js', 'presence', 'daemon']), 'foreign');
    assert.equal(c(['node', '/x/daemon.js', 'presence', 'daemon'], { script: '/x/daemon.js' }), 'ours');
    assert.equal(c(null), 'unknown');
    assert.equal(c([]), 'unknown');
});

test('readProcessCommand: linux /proc, macOS ps, Windows powershell; failures are null', () => {
    const fakeFs = { readFileSync: (f) => { if (f === '/proc/7/cmdline') return 'node\0/x/tt.js\0presence\0daemon\0'; throw new Error('ENOENT'); } };
    assert.deepEqual(readProcessCommand(7, { platform: 'linux', fs: fakeFs }), ['node', '/x/tt.js', 'presence', 'daemon']);
    assert.equal(readProcessCommand(8, { platform: 'linux', fs: fakeFs }), null);
    const calls = [];
    const mac = (cmd, args) => { calls.push([cmd, args]); return 'node /x/tt.js presence daemon\n'; };
    assert.deepEqual(readProcessCommand(7, { platform: 'darwin', execFileSync: mac }), ['node', '/x/tt.js', 'presence', 'daemon']);
    assert.deepEqual(calls[0], ['ps', ['-o', 'command=', '-p', '7']]);
    const win = (cmd, args) => { calls.push([cmd, args]); return '"C:\\node.exe" "C:\\x\\tt.js" presence daemon\r\n'; };
    assert.deepEqual(readProcessCommand(7, { platform: 'win32', execFileSync: win }), ['C:\\node.exe', 'C:\\x\\tt.js', 'presence', 'daemon']);
    assert.match(calls[1][1].join(' '), /Win32_Process -Filter 'ProcessId=7'/);
    assert.equal(readProcessCommand(7, { platform: 'win32', execFileSync: () => { throw new Error('no powershell'); } }), null);
    assert.equal(readProcessCommand('7; rm -rf /', { platform: 'darwin', execFileSync: mac }), null, 'pid must be an integer');
    assert.equal(readProcessCommand(7, { platform: 'freebsd' }), null);
});

test('a real unrelated process named in the lock is left alive', { skip: process.platform !== 'linux' }, async () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
        const paths = lockFor(child.pid, '/old/daemon.js');
        const r = await replaceOldDaemon(paths, { daemonScript: '/new/daemon.js' });
        assert.equal(r.action, 'replaced');
        assert.equal(r.killed, false);
        assert.doesNotThrow(() => process.kill(child.pid, 0), 'sleep is still running');
    } finally {
        try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ }
    }
});

// --- redaction ---------------------------------------------------------------

const STATE = {
    status: 'fresh', agent: 'claude-code', project: 'secret-client-x', model: 'claude-opus-5',
    tokens: { input: 1000, output: 500 }, cost: { amount: 1.5, exact: true },
    timestamps: { lastActivityAt: new Date().toISOString(), startedAt: new Date().toISOString() },
};

test('presence publishes the project by default and withholds it when redaction is on', () => {
    const on = renderPresenceActivity(STATE, { redactProject: false });
    assert.match(on.details, /secret-client-x/);
    const off = renderPresenceActivity(STATE, { redactProject: true });
    assert.doesNotMatch(JSON.stringify(off), /secret-client-x/);
    assert.doesNotMatch(JSON.stringify(off), /project missing/);
    assert.match(off.details, /claude-code recent/);
    // missing project + redaction: no "project missing" hint either
    const none = renderPresenceActivity({ ...STATE, project: null }, { redactProject: true });
    assert.doesNotMatch(JSON.stringify(none), /project/);
});

test('redaction setting: env var and presence.json, explicit env wins', () => {
    assert.equal(redactProjectSetting({ TT_PRESENCE_REDACT_PROJECT: '1' }), true);
    assert.equal(redactProjectSetting({ TT_PRESENCE_REDACT_PROJECT: 'true' }), true);
    assert.equal(redactProjectSetting({ TT_PRESENCE_REDACT_PROJECT: '0' }), false);
    fs.writeFileSync(path.join(root, 'presence.json'), JSON.stringify({ redactProject: true }));
    assert.equal(redactProjectSetting({}, Date.now() + 120000), true, 'config file');
    assert.equal(redactProjectSetting({ TT_PRESENCE_REDACT_PROJECT: '0' }, Date.now() + 240000), false, 'env overrides config');
});
