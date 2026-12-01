'use strict';

// One command to make `tt watch` always-on across reboots/crashes, on every OS.
// The watch loop is the portable core (see watch.js); the only per-OS difference
// is the boot supervisor. This module hides that difference behind
// `tt service install|uninstall|status` so a user never hand-writes a systemd
// unit / launchd plist / scheduled task.
//
// Design rules:
//   - Use the running Node binary (process.execPath) and the on-disk tt.js so the
//     installed service runs the same code the user just invoked.
//   - Preserve TOKEN_TRACKER_DIR if the user overrode the data dir.
//   - Idempotent: re-running install overwrites the unit and restarts cleanly.
//   - Never throw raw — return { ok, message } so the CLI prints one clear line.

const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { claimInstance } = require('./instance');

const TT_JS = path.resolve(__dirname, '..', 'bin', 'tt.js');
const NODE = process.execPath;

const SERVICES = {
    sync: {
        key: 'sync',
        label: 'token-tracker',
        launchdLabel: 'com.token-tracker.watch',
        taskName: 'token-tracker-watch',
        instance: 'watch',
        desc: 'token-tracker continuous sync+push',
        privateTmp: true,
        args: (interval) => ['watch', '--interval', String(interval)],
    },
    presence: {
        key: 'presence',
        label: 'token-tracker-presence',
        launchdLabel: 'token-tracker-presence',
        taskName: 'token-tracker-presence',
        instance: 'presence',
        desc: 'token-tracker Discord presence',
        args: () => ['presence', '--all'],
    },
};

function serviceSpecs(opts = {}) {
    const specs = [SERVICES.sync];
    if (opts.presence) specs.push(SERVICES.presence);
    return specs;
}

function uninstallSpecs(opts = {}) {
    if (opts.presenceOnly || (opts.presence && !opts.syncToo)) return [SERVICES.presence];
    return [SERVICES.sync, SERVICES.presence];
}

function argsFor(spec, interval) {
    return typeof spec.args === 'function' ? spec.args(interval) : spec.args;
}

// ---------- quoting ----------
//
// Paths and the data-dir override are user-controlled and may contain spaces,
// quotes, % or $. Each target format has its own rules; none of them may be
// fed raw text. Newlines and other control characters cannot be represented
// safely in any of the three formats, so they are rejected outright.

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function rejectControl(value, what) {
    if (CONTROL_CHARS.test(String(value))) {
        throw new Error(what + ' contains a newline or control character; refusing to write it into a service definition');
    }
    return String(value);
}

// systemd.syntax(7) / systemd.service(5) "Command lines": words are split on
// whitespace; double quotes group a word and process C-style escapes (so \ and
// \" need escaping); `%` starts a specifier (literal is %%); `$` starts an
// environment substitution in ExecStart (literal is $$). Plain words stay bare
// for readability.
//
// The executable (first word) is special: systemd does no `$` substitution on
// it, so `$` stays literal there, and it refuses quotes and backslashes in the
// path altogether ("Executable path contains special characters") — better to
// fail the install with a clear message than to write a unit that never starts.
function systemdWord(arg, what = 'argument', { executable = false } = {}) {
    const raw = rejectControl(arg, what);
    if (executable && /["'\\]/.test(raw)) {
        throw new Error(what + ' contains a quote or backslash, which systemd cannot run as an executable path: ' + raw);
    }
    let text = raw.replace(/%/g, '%%');
    if (!executable) text = text.replace(/\$/g, '$$$$');
    if (/^[A-Za-z0-9_@+=:,./%$-]+$/.test(text)) return text;
    return '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

// Environment=: the whole assignment is one (quoted if needed) word. `%`
// specifiers are expanded here too; `$` is NOT substituted in Environment=.
function systemdEnvLine(key, value) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('invalid environment variable name: ' + key);
    const raw = rejectControl(value, 'environment value for ' + key);
    const text = key + '=' + raw.replace(/%/g, '%%');
    if (/^[A-Za-z0-9_@+=:,./%-]+$/.test(text)) return 'Environment=' + text;
    return 'Environment="' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

// Windows command-line quoting (CommandLineToArgvW rules): quote when the
// argument is empty or has whitespace/quotes; backslashes that precede a quote
// (or the closing quote) are doubled, embedded quotes are backslash-escaped.
function winQuote(arg, { always = false } = {}) {
    const raw = rejectControl(arg, 'argument');
    if (!always && raw !== '' && !/[\s"]/.test(raw)) return raw;
    let out = '"';
    let backslashes = 0;
    for (const ch of raw) {
        if (ch === '\\') { backslashes++; continue; }
        if (ch === '"') { out += '\\'.repeat(backslashes * 2 + 1) + '"'; backslashes = 0; continue; }
        out += '\\'.repeat(backslashes) + ch;
        backslashes = 0;
    }
    return out + '\\'.repeat(backslashes * 2) + '"';
}

function ttEnv() {
    // Only forward an explicit data-dir override; default resolves the same way
    // in the service as it does here.
    return process.env.TOKEN_TRACKER_DIR
        ? { TOKEN_TRACKER_DIR: process.env.TOKEN_TRACKER_DIR }
        : {};
}

function run(cmd, args, opts = {}) {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

function tryRun(cmd, args, opts = {}) {
    try {
        return { ok: true, out: run(cmd, args, opts) };
    } catch (err) {
        return { ok: false, out: (err.stdout || '') + (err.stderr || '') || err.message };
    }
}

// ---------- Linux: systemd user unit ----------

const SYSTEMD_DIR = path.join(os.homedir(), '.config', 'systemd', 'user');

function systemdUnitPath(spec) {
    return path.join(SYSTEMD_DIR, spec.label + '.service');
}

// opts (tests): { node, ttJs, env } override the running binary / data dir.
function systemdUnitText(spec, interval, opts = {}) {
    const node = opts.node || NODE;
    const ttJs = opts.ttJs || TT_JS;
    const env = opts.env || ttEnv();
    const envLines = Object.entries(env).map(([k, v]) => systemdEnvLine(k, v));
    const execStart = [node, ttJs, ...argsFor(spec, interval)]
        .map((a, i) => systemdWord(a, i === 0 ? 'node path' : 'argument', { executable: i === 0 })).join(' ');
    return [
        '[Unit]',
        'Description=' + rejectControl(spec.desc, 'description'),
        'After=network-online.target',
        'Wants=network-online.target',
        '',
        '[Service]',
        'Type=simple',
        'ExecStart=' + execStart,
        ...envLines,
        // Presence exits non-zero when Discord is not up yet; Restart=always
        // retries it until Discord is available.
        'Restart=always',
        'RestartSec=10',
        // Basic sandboxing that cannot affect what these services do: they only
        // read agent transcripts and write under the user's own data dir.
        // PrivateTmp is left off the presence unit because the Discord IPC
        // socket can live in /tmp (non-XDG fallback), which it must be able to see.
        'NoNewPrivileges=yes',
        ...(spec.privateTmp ? ['PrivateTmp=yes'] : []),
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
    ].join('\n') + '\n';
}

function installSystemd(spec, interval) {
    const unit = systemdUnitPath(spec);
    fs.mkdirSync(SYSTEMD_DIR, { recursive: true });
    fs.writeFileSync(unit, systemdUnitText(spec, interval));
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', '--now', spec.label + '.service']);
    // Linger lets the service run without an active login session (after reboot,
    // before the user logs in). Best-effort: may need polkit; warn if it fails.
    const linger = tryRun('loginctl', ['enable-linger', os.userInfo().username]);
    let msg = 'installed systemd user service (' + unit + ') — running now, starts on boot.';
    if (!linger.ok) msg += '\nnote: could not enable-linger (service may pause when logged out). run: sudo loginctl enable-linger ' + os.userInfo().username;
    return { ok: true, message: msg };
}

function uninstallSystemd(spec) {
    tryRun('systemctl', ['--user', 'disable', '--now', spec.label + '.service']);
    try { fs.unlinkSync(systemdUnitPath(spec)); } catch {}
    tryRun('systemctl', ['--user', 'daemon-reload']);
    return { ok: true, message: 'removed systemd user service: ' + spec.label + '.' };
}

function statusSystemd(spec) {
    const active = tryRun('systemctl', ['--user', 'is-active', spec.label + '.service']);
    const enabled = tryRun('systemctl', ['--user', 'is-enabled', spec.label + '.service']);
    return {
        ok: true,
        message: spec.key + ': ' + active.out.trim() + ' / ' + enabled.out.trim()
            + (fs.existsSync(systemdUnitPath(spec)) ? '' : ' (not installed)'),
    };
}

// ---------- macOS: launchd LaunchAgent ----------

const PLIST_DIR = path.join(os.homedir(), 'Library', 'LaunchAgents');

function plistPath(spec) {
    return path.join(PLIST_DIR, spec.launchdLabel + '.plist');
}

// Every value is XML-escaped (a path or data dir with & < > " ' must not
// break out of its <string>) and control characters are rejected.
// opts (tests): { node, ttJs, env }.
function plistText(spec, interval, opts = {}) {
    const node = opts.node || NODE;
    const ttJs = opts.ttJs || TT_JS;
    const env = opts.env || ttEnv();
    const x = (v) => xmlEscape(rejectControl(v, 'plist value'));
    const envDict = Object.keys(env).length
        ? '  <key>EnvironmentVariables</key>\n  <dict>\n'
          + Object.entries(env).map(([k, v]) => '    <key>' + x(k) + '</key><string>' + x(v) + '</string>').join('\n')
          + '\n  </dict>\n'
        : '';
    return '<?xml version="1.0" encoding="UTF-8"?>\n'
        + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
        + '<plist version="1.0">\n<dict>\n'
        + '  <key>Label</key><string>' + x(spec.launchdLabel) + '</string>\n'
        + '  <key>ProgramArguments</key>\n  <array>\n'
        + '    <string>' + x(node) + '</string>\n'
        + '    <string>' + x(ttJs) + '</string>\n'
        + argsFor(spec, interval).map((arg) => '    <string>' + x(arg) + '</string>').join('\n') + '\n'
        + '  </array>\n'
        + envDict
        + '  <key>RunAtLoad</key><true/>\n'
        // Presence exits non-zero when Discord is not up yet; KeepAlive retries
        // it until Discord is available.
        + '  <key>KeepAlive</key><true/>\n'
        + '</dict>\n</plist>\n';
}

function installLaunchd(spec, interval) {
    const file = plistPath(spec);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, plistText(spec, interval));
    const uid = process.getuid();
    // bootout first so re-install reloads cleanly; ignore if not loaded.
    tryRun('launchctl', ['bootout', 'gui/' + uid + '/' + spec.launchdLabel]);
    const boot = tryRun('launchctl', ['bootstrap', 'gui/' + uid, file]);
    if (!boot.ok) {
        // Older macOS fallback.
        tryRun('launchctl', ['load', '-w', file]);
    }
    tryRun('launchctl', ['kickstart', 'gui/' + uid + '/' + spec.launchdLabel]);
    return { ok: true, message: 'installed launchd agent (' + file + ') — running now, starts on login.' };
}

function uninstallLaunchd(spec) {
    const uid = process.getuid();
    tryRun('launchctl', ['bootout', 'gui/' + uid + '/' + spec.launchdLabel]);
    tryRun('launchctl', ['unload', '-w', plistPath(spec)]);
    try { fs.unlinkSync(plistPath(spec)); } catch {}
    return { ok: true, message: 'removed launchd agent: ' + spec.launchdLabel + '.' };
}

function statusLaunchd(spec) {
    const r = tryRun('launchctl', ['list', spec.launchdLabel]);
    const missing = fs.existsSync(plistPath(spec)) ? '' : ' (not installed)';
    return { ok: true, message: spec.key + ': ' + (r.ok ? 'service loaded.' : 'service not loaded' + missing + '.') };
}

// ---------- Windows: Scheduled Task ----------

function xmlEscape(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function windowsUser() {
    const name = process.env.USERNAME || os.userInfo().username;
    return process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' + name : name;
}

// Task definition as XML rather than /sc onlogon flags, because the flag form:
//   - creates an any-user logon trigger, which needs admin ("Access is denied"
//     from a normal shell); a trigger scoped to the current user does not;
//   - inherits a 72h execution limit that kills the long-running loop;
//   - refuses to start on battery and stops when unplugged (laptops);
//   - opens a visible node console window, which closing kills the loop.
// conhost --headless runs node with no window.
function schtasksXml(spec, interval, user = windowsUser(), opts = {}) {
    const node = opts.node || NODE;
    const ttJs = opts.ttJs || TT_JS;
    // conhost.exe re-parses this as a Windows command line: quote node and
    // tt.js always (paths with spaces), every other argument when needed.
    const env = opts.env || ttEnv();
    const envEntries = Object.entries(env);
    let args = winQuote(node, { always: true }) + ' ' + winQuote(ttJs, { always: true })
        + ' ' + argsFor(spec, interval).map((a) => winQuote(a)).join(' ');
    if (envEntries.length) {
        // Task Scheduler has no environment element (systemd Environment= /
        // launchd EnvironmentVariables equivalent), so when a data-dir override
        // is set run the loop through `cmd /d /s /c "set "K=V"&& node tt.js ..."`.
        // cmd expands %VAR% even inside quotes and cannot escape a quote, so
        // those characters are rejected rather than mis-quoted.
        const cmdSafe = (v, what) => {
            const text = rejectControl(v, what);
            if (/[%"]/.test(text)) throw new Error(what + ' contains a character (% or ") that cannot be passed through cmd.exe safely: ' + text);
            return text;
        };
        const sets = envEntries.map(([k, v]) => {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error('invalid environment variable name: ' + k);
            return 'set "' + k + '=' + cmdSafe(v, 'environment value') + '"&& ';
        }).join('');
        [node, ttJs, ...argsFor(spec, interval)].forEach((a) => cmdSafe(a, 'task argument'));
        args = 'cmd.exe /d /s /c "' + sets + args + '"';
    }
    args = '--headless ' + args;
    return '<?xml version="1.0" encoding="UTF-16"?>\n'
        + '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\n'
        + '  <RegistrationInfo><Description>' + xmlEscape(spec.desc) + '</Description></RegistrationInfo>\n'
        + '  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>' + xmlEscape(user) + '</UserId></LogonTrigger></Triggers>\n'
        + '  <Principals><Principal id="Author"><UserId>' + xmlEscape(user) + '</UserId>'
        + '<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>\n'
        + '  <Settings>\n'
        + '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\n'
        + '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\n'
        + '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\n'
        + '    <StartWhenAvailable>true</StartWhenAvailable>\n'
        + '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\n'
        // Presence exits non-zero when Discord is not up yet; restart retries it.
        + '    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>\n'
        + '  </Settings>\n'
        + '  <Actions Context="Author"><Exec><Command>conhost.exe</Command>'
        + '<Arguments>' + xmlEscape(args) + '</Arguments></Exec></Actions>\n'
        + '</Task>\n';
}

function schtasksArgs(spec, xmlFile) {
    return ['/create', '/tn', spec.taskName, '/xml', xmlFile, '/f'];
}

function standDown(spec) {
    try { claimInstance(spec.instance, 0); } catch { /* best effort */ }
}

function installSchtasks(spec, interval) {
    // Logon task that runs the watch loop. /f overwrites on re-install.
    const xmlFile = path.join(os.tmpdir(), 'tt-' + spec.taskName + '-' + process.pid + '.xml');
    // schtasks reads task XML as UTF-16LE (BOM + declared encoding).
    fs.writeFileSync(xmlFile, '﻿' + schtasksXml(spec, interval), 'utf16le');
    // End the running task first, or IgnoreNew skips the /run below. /end only
    // kills conhost; its orphaned node child exits via its pidfile once the new
    // instance claims it (see instance.js).
    tryRun('schtasks', ['/end', '/tn', spec.taskName]);
    let r;
    try {
        r = tryRun('schtasks', schtasksArgs(spec, xmlFile));
    } finally {
        try { fs.unlinkSync(xmlFile); } catch {}
    }
    if (!r.ok) return { ok: false, message: 'schtasks create failed: ' + r.out.trim() };
    tryRun('schtasks', ['/run', '/tn', spec.taskName]);
    return { ok: true, message: 'installed scheduled task "' + spec.taskName + '" — running now, starts on logon.' };
}

function uninstallSchtasks(spec) {
    tryRun('schtasks', ['/end', '/tn', spec.taskName]);
    // /end leaves the node child running; pid 0 makes it stand down.
    standDown(spec);
    const r = tryRun('schtasks', ['/delete', '/tn', spec.taskName, '/f']);
    return { ok: true, message: r.ok ? 'removed scheduled task: ' + spec.taskName + '.' : 'no scheduled task to remove: ' + spec.taskName + '.' };
}

function statusSchtasks(spec) {
    const r = tryRun('schtasks', ['/query', '/tn', spec.taskName]);
    return { ok: true, message: spec.key + ': ' + (r.ok ? r.out.trim().split('\n').slice(-1)[0] : 'task not installed.') };
}

// ---------- dispatch ----------

function platformInstall(spec, interval) {
    switch (process.platform) {
        case 'linux': return installSystemd(spec, interval);
        case 'darwin': return installLaunchd(spec, interval);
        case 'win32': return installSchtasks(spec, interval);
        default: return { ok: false, message: 'unsupported platform: ' + process.platform };
    }
}

function platformUninstall(spec) {
    switch (process.platform) {
        case 'linux': return uninstallSystemd(spec);
        case 'darwin': return uninstallLaunchd(spec);
        case 'win32': return uninstallSchtasks(spec);
        default: return { ok: false, message: 'unsupported platform: ' + process.platform };
    }
}

function platformStatus(spec) {
    switch (process.platform) {
        case 'linux': return statusSystemd(spec);
        case 'darwin': return statusLaunchd(spec);
        case 'win32': return statusSchtasks(spec);
        default: return { ok: false, message: 'unsupported platform: ' + process.platform };
    }
}

function install(opts = {}) {
    const interval = Number(opts.interval) > 0 ? Number(opts.interval) : 60;
    const results = serviceSpecs(opts).map((spec) => {
        // Unrepresentable paths/values (newlines, ...) are refused, not mangled.
        try { return platformInstall(spec, interval); } catch (err) { return { ok: false, message: 'install failed: ' + (err && err.message ? err.message : err) }; }
    });
    return {
        ok: results.every((r) => r.ok),
        message: results.map((r) => r.message).join('\n'),
    };
}

function uninstall(opts = {}) {
    const results = uninstallSpecs(opts).map((spec) => platformUninstall(spec));
    return {
        ok: results.every((r) => r.ok),
        message: results.map((r) => r.message).join('\n'),
    };
}

function status() {
    const results = [SERVICES.sync, SERVICES.presence].map((spec) => platformStatus(spec));
    return {
        ok: results.every((r) => r.ok),
        message: results.map((r) => r.message).join('\n'),
    };
}

module.exports = {
    SERVICES,
    install,
    plistText,
    schtasksArgs,
    schtasksXml,
    status,
    systemdWord,
    systemdEnvLine,
    winQuote,
    xmlEscape,
    systemdUnitText,
    uninstall,
};
