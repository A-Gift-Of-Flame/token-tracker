'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { daemonPaths } = require('./daemon-paths');
const { readStdinJson } = require('./session-end');

const CLAUDE_RE = /(?:^|[/\s])claude(?:-code)?(?:[/\s]|$)/;

function daemonScriptPath() {
    return path.join(__dirname, 'daemon.js');
}

function cliPath() {
    return path.join(__dirname, '..', '..', 'bin', 'tt.js');
}

function readProcText(pid, name, fsObj = fs) {
    return fsObj.readFileSync('/proc/' + pid + '/' + name, 'utf8');
}

function findClaudePid(startPid, opts = {}) {
    const fsObj = opts.fs || fs;
    let pid = Number(startPid);
    for (let i = 0; i < 24 && pid > 1; i++) {
        let comm = '';
        try { comm = readProcText(pid, 'comm', fsObj).trim(); } catch { return null; }
        if (CLAUDE_RE.test(comm)) return pid;
        try {
            const cmdline = readProcText(pid, 'cmdline', fsObj).replace(/\0/g, ' ');
            if (CLAUDE_RE.test(cmdline)) return pid;
        } catch { /* keep walking */ }
        let ppid = 0;
        try {
            const stat = readProcText(pid, 'stat', fsObj);
            const tail = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            ppid = parseInt(tail[1], 10);
        } catch { return null; }
        if (!ppid || ppid === pid) return null;
        pid = ppid;
    }
    return null;
}

function alive(pid, opts = {}) {
    if (!pid || Number.isNaN(pid)) return false;
    const kill = opts.kill || process.kill;
    try { kill(pid, 0); return true; } catch { return false; }
}

function readLock(paths, opts = {}) {
    const fsObj = opts.fs || fs;
    try {
        const [pidLine, script] = fsObj.readFileSync(paths.LOCK, 'utf8').split('\n');
        return { pid: parseInt(pidLine, 10), script: script || null };
    } catch { return null; }
}

// --- stale-pid safety ---------------------------------------------------------
//
// daemon.lock names a pid. The pid may have exited and been reused by an
// unrelated process, so before signalling (or trusting) it, check that the
// process really is our presence daemon. Per platform:
//   linux   /proc/<pid>/cmdline
//   macOS   ps -o command= -p <pid>
//   windows PowerShell Get-CimInstance Win32_Process (wmic is removed on
//           current Windows 11); if it cannot be queried we do NOT kill.

// Command line of a process as an args array, or null when it cannot be read.
function readProcessCommand(pid, opts = {}) {
    const platform = opts.platform || process.platform;
    const fsObj = opts.fs || fs;
    const run = opts.execFileSync || execFileSync;
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
        if (platform === 'linux') {
            const raw = readProcText(pid, 'cmdline', fsObj);
            return raw.split('\0').filter(Boolean);
        }
        if (platform === 'darwin') {
            const out = run('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
            const text = String(out).trim();
            return text ? text.split(/\s+/) : null;
        }
        if (platform === 'win32') {
            const script = "(Get-CimInstance Win32_Process -Filter 'ProcessId=" + pid + "').CommandLine";
            const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
                { encoding: 'utf8', timeout: 8000, windowsHide: true });
            const text = String(out).trim();
            return text ? text.split(/\s+/).map((a) => a.replace(/^"|"$/g, '')) : null;
        }
    } catch { /* unreadable: unknown */ }
    return null;
}

// 'ours' | 'foreign' | 'unknown' (could not be determined: callers must not kill).
function classifyDaemonPid(pid, lock, opts = {}) {
    const read = opts.procCommand || ((p) => readProcessCommand(p, opts));
    let args;
    try { args = read(pid); } catch { args = null; }
    if (!Array.isArray(args) || !args.length) return 'unknown';
    const i = args.indexOf('presence');
    const daemonArgs = i !== -1 && args[i + 1] === 'daemon';
    const ttBin = args.some((a) => /(^|[\\/])tt(\.js|\.cmd)?$/i.test(a))
        || (lock && lock.script && args.includes(lock.script));
    return daemonArgs && ttBin ? 'ours' : 'foreign';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitGone(pid, ms, opts = {}) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (!alive(pid, opts)) return true;
        await sleep(opts.stepMs || 50);
    }
    return !alive(pid, opts);
}

async function replaceOldDaemon(paths, opts = {}) {
    const fsObj = opts.fs || fs;
    const kill = opts.kill || process.kill;
    const script = opts.daemonScript || daemonScriptPath();
    const lock = readLock(paths, opts);
    if (!lock) return { action: 'none' };
    let killed = false;
    if (alive(lock.pid, opts)) {
        const who = classifyDaemonPid(lock.pid, lock, opts);
        if (who === 'ours' || who === 'unknown') {
            // Same version and (probably) running: keep it. 'unknown' errs on the
            // side of not touching a process we cannot identify.
            if (lock.script === script) return { action: 'already-running', pid: lock.pid };
        }
        if (who === 'ours') {
            try { kill(lock.pid, 'SIGTERM'); killed = true; } catch { /* process may have exited */ }
            if (!(await waitGone(lock.pid, opts.termWaitMs || 2000, opts))) {
                try { kill(lock.pid, 'SIGKILL'); } catch { /* best effort */ }
                await waitGone(lock.pid, opts.killWaitMs || 500, opts);
            }
        }
        // 'foreign' (pid reused by something else) or 'unknown': never signal it;
        // the lock is stale or unverifiable, so just replace the lock file.
    }
    try { fsObj.unlinkSync(paths.LOCK); } catch { /* stale lock already gone */ }
    return { action: 'replaced', pid: lock.pid, killed };
}

async function launchPresenceDaemon(payload = {}, opts = {}) {
    const fsObj = opts.fs || fs;
    const paths = opts.paths || daemonPaths(opts);
    const sessionId = payload.session_id || payload.sessionId || null;
    try { fsObj.unlinkSync(paths.ENDED_FILE); } catch { /* new session clears stale clean-exit marker */ }

    const claudePid = opts.claudePid === undefined
        ? findClaudePid(opts.parentPid || process.ppid, opts)
        : opts.claudePid;
    if (claudePid) {
        fsObj.mkdirSync(paths.STATE_DIR, { recursive: true });
        fsObj.writeFileSync(paths.LIVE_FILE, JSON.stringify({
            sessionId,
            pid: claudePid,
            ts: opts.now == null ? Date.now() : opts.now,
        }));
    }

    const guard = await replaceOldDaemon(paths, opts);
    if (guard.action === 'already-running') {
        const exit = opts.exit || process.exit;
        exit(0);
        return { spawned: false, guard };
    }

    fsObj.mkdirSync(paths.STATE_DIR, { recursive: true });
    const spawnFn = opts.spawn || spawn;
    const child = spawnFn(opts.execPath || process.execPath, [
        opts.cliPath || cliPath(),
        'presence',
        'daemon',
    ], {
        detached: true,
        stdio: 'ignore',
    });
    if (child && typeof child.unref === 'function') child.unref();
    const exit = opts.exit || process.exit;
    exit(0);
    return { spawned: true, guard, child };
}

async function runLauncher(opts = {}) {
    const payload = opts.payload || await readStdinJson(opts.stdin || process.stdin, opts.timeoutMs);
    return launchPresenceDaemon(payload, opts);
}

module.exports = {
    CLAUDE_RE,
    alive,
    cliPath,
    daemonScriptPath,
    findClaudePid,
    launchPresenceDaemon,
    classifyDaemonPid,
    readLock,
    readProcessCommand,
    replaceOldDaemon,
    runLauncher,
    waitGone,
};
