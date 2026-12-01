'use strict';

// Claude Code settings.json hook management, shared by the presence hooks and
// the shared-host attribution hook. The file is the user's own configuration, so
// every path here is conservative:
//   - an unparseable (or non-object) file ABORTS with an error and is never written;
//   - a UTF-8 BOM is stripped before parsing and restored on write;
//   - writes go through realpath (a symlinked dotfile stays a symlink), atomically
//     (temp file in the same directory, same mode as the original);
//   - nothing is written when nothing changed, and uninstall never creates a file;
//   - uninstall removes only our own hook objects, never foreign hooks that share
//     an entry, and drops an entry only when it ends up empty.

const fs = require('fs');
const os = require('os');
const path = require('path');

const START_COMMAND = 'tt presence launch';
const END_COMMAND = 'tt presence session-end';
const BOM = '﻿';

class SettingsError extends Error {
    constructor(message, file) {
        super(message);
        this.name = 'SettingsError';
        this.code = 'SETTINGS_INVALID';
        this.file = file;
    }
}

function claudeSettingsPath(opts = {}) {
    if (opts.settingsFile) return opts.settingsFile;
    const env = opts.env || process.env;
    if (env.CLAUDE_SETTINGS_FILE) return env.CLAUDE_SETTINGS_FILE;
    return require('../claude-config').settingsFile(env, os.homedir());
}

// The file a write must target: the symlink's final target when `file` is a
// symlink (including a dangling one), otherwise `file` itself.
function resolveTarget(file, fsObj = fs) {
    try { return fsObj.realpathSync(file); } catch { /* missing or dangling */ }
    try {
        if (fsObj.lstatSync(file).isSymbolicLink()) {
            return path.resolve(path.dirname(file), fsObj.readlinkSync(file));
        }
    } catch { /* missing */ }
    return file;
}

// Full read of a settings file. Returns { target, exists, bom, mode, settings }.
// Missing file => exists:false, settings:{}. Throws SettingsError when the file
// exists but is not a JSON object.
function loadSettings(file, fsObj = fs) {
    const target = resolveTarget(file, fsObj);
    let raw;
    try {
        raw = fsObj.readFileSync(target, 'utf8');
    } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
            return { target, exists: false, bom: false, mode: null, settings: {} };
        }
        throw new SettingsError('cannot read ' + file + ': ' + (err && err.message ? err.message : err), file);
    }
    let mode = null;
    try { mode = fsObj.statSync(target).mode & 0o777; } catch { /* best effort */ }
    const bom = raw.charCodeAt(0) === 0xFEFF;
    if (bom) raw = raw.slice(1);
    if (!raw.trim()) return { target, exists: true, bom, mode, settings: {} };
    let settings;
    try {
        settings = JSON.parse(raw);
    } catch (err) {
        throw new SettingsError('refusing to modify ' + file + ': it is not valid JSON ('
            + (err && err.message ? err.message : err) + '). Fix or remove it, then retry; nothing was changed.', file);
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new SettingsError('refusing to modify ' + file + ': top level is not a JSON object; nothing was changed.', file);
    }
    return { target, exists: true, bom, mode, settings };
}

function readSettings(file, fsObj = fs) {
    return loadSettings(file, fsObj).settings;
}

// Atomic write to `target` with the given mode (default: process umask).
function writeAtomic(target, text, mode, fsObj = fs) {
    fsObj.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = target + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    let fd;
    try {
        fd = fsObj.openSync(tmp, 'wx', mode == null ? 0o666 : mode);
        if (mode != null) { try { fsObj.fchmodSync(fd, mode); } catch { /* best effort (Windows) */ } }
        fsObj.writeSync(fd, text);
        try { fsObj.fsyncSync(fd); } catch { /* best effort */ }
        fsObj.closeSync(fd);
        fd = undefined;
        fsObj.renameSync(tmp, target);
    } catch (err) {
        if (fd !== undefined) { try { fsObj.closeSync(fd); } catch { /* ignore */ } }
        try { fsObj.unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
    }
}

function writeSettings(file, settings, fsObj = fs, meta = {}) {
    const target = meta.target || resolveTarget(file, fsObj);
    const text = (meta.bom ? BOM : '') + JSON.stringify(settings, null, 2) + '\n';
    writeAtomic(target, text, meta.mode == null ? null : meta.mode, fsObj);
}

// read -> mutate -> write-if-changed. `mutate(settings)` edits in place.
// `createIfMissing:false` (uninstall) never creates a file.
function updateSettings(file, mutate, opts = {}) {
    const fsObj = opts.fs || fs;
    const loaded = loadSettings(file, fsObj);
    const before = JSON.stringify(loaded.settings);
    mutate(loaded.settings);
    const changed = JSON.stringify(loaded.settings) !== before;
    const write = changed && (loaded.exists || opts.createIfMissing !== false);
    if (write) writeSettings(file, loaded.settings, fsObj, loaded);
    return { file, settings: loaded.settings, changed: write };
}

function hookObject(command, timeout) {
    const h = { type: 'command', command };
    if (timeout != null) h.timeout = timeout;
    return h;
}

function isOurs(h, command) {
    return !!(h && typeof h === 'object' && h.type === 'command' && h.command === command);
}

function entryHasCommand(entry, command) {
    return !!(entry && Array.isArray(entry.hooks) && entry.hooks.some((h) => isOurs(h, command)));
}

function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

// `hooks` must be absent or an object; anything else is user data we must not clobber.
function hooksObject(settings, file, create) {
    if (settings.hooks === undefined || settings.hooks === null) {
        if (!create) return null;
        settings.hooks = {};
    }
    if (!isPlainObject(settings.hooks)) {
        throw new SettingsError('refusing to modify ' + (file || 'settings') + ': "hooks" is not an object; nothing was changed.', file);
    }
    return settings.hooks;
}

// Ensure one hook (`command`, optional `timeout` seconds) exists under eventName.
// An existing hook of ours gets its timeout refreshed; foreign hooks are untouched.
function ensureHook(settings, eventName, command, opts = {}) {
    const hooks = hooksObject(settings, opts.file, true);
    if (hooks[eventName] !== undefined && !Array.isArray(hooks[eventName])) {
        throw new SettingsError('refusing to modify ' + (opts.file || 'settings') + ': hooks.' + eventName + ' is not an array; nothing was changed.', opts.file);
    }
    const arr = hooks[eventName] || [];
    let found = false;
    for (const entry of arr) {
        if (!entry || !Array.isArray(entry.hooks)) continue;
        for (const h of entry.hooks) {
            if (!isOurs(h, command)) continue;
            found = true;
            if (opts.timeout != null && h.timeout !== opts.timeout) h.timeout = opts.timeout;
        }
    }
    if (!found) arr.push({ hooks: [hookObject(command, opts.timeout)] });
    hooks[eventName] = arr;
}

// Remove only our hook objects. An entry that still holds foreign hooks is kept
// (minus ours); an entry that becomes empty is dropped.
function removeHook(settings, eventName, command, opts = {}) {
    const hooks = hooksObject(settings, opts.file, false);
    if (!hooks || hooks[eventName] === undefined) return;
    if (!Array.isArray(hooks[eventName])) {
        throw new SettingsError('refusing to modify ' + (opts.file || 'settings') + ': hooks.' + eventName + ' is not an array; nothing was changed.', opts.file);
    }
    const out = [];
    for (const entry of hooks[eventName]) {
        if (!entryHasCommand(entry, command)) { out.push(entry); continue; }
        const kept = entry.hooks.filter((h) => !isOurs(h, command));
        if (kept.length) out.push({ ...entry, hooks: kept });
    }
    if (out.length) hooks[eventName] = out;
    else delete hooks[eventName];
}

function installPresenceHooks(opts = {}) {
    const file = claudeSettingsPath(opts);
    return updateSettings(file, (s) => {
        ensureHook(s, 'SessionStart', opts.startCommand || START_COMMAND, { file });
        ensureHook(s, 'SessionEnd', opts.endCommand || END_COMMAND, { file });
    }, opts);
}

function uninstallPresenceHooks(opts = {}) {
    const file = claudeSettingsPath(opts);
    return updateSettings(file, (s) => {
        removeHook(s, 'SessionStart', opts.startCommand || START_COMMAND, { file });
        removeHook(s, 'SessionEnd', opts.endCommand || END_COMMAND, { file });
    }, { ...opts, createIfMissing: false });
}

module.exports = {
    END_COMMAND,
    START_COMMAND,
    SettingsError,
    claudeSettingsPath,
    ensureHook,
    entryHasCommand,
    loadSettings,
    readSettings,
    removeHook,
    resolveTarget,
    updateSettings,
    writeSettings,
    installPresenceHooks,
    uninstallPresenceHooks,
};
