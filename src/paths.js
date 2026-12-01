'use strict';

// Local data layout. Privacy model: everything under ROOT is for this OS user
// only. On POSIX that is enforced with directory mode 0700 and file mode 0600,
// applied when each path is created (never chmod-after-rename, which would leave
// a window where the plaintext is world-readable). On Windows the POSIX mode
// bits are ignored by Node: protection relies on the default ACL of the user
// profile (%USERPROFILE%), which already restricts the directory to the owner,
// SYSTEM and Administrators. Do not point TOKEN_TRACKER_DIR outside the profile.

const os = require('os');
const path = require('path');
const fs = require('fs');

const ROOT = process.env.TOKEN_TRACKER_DIR
    || path.join(os.homedir(), '.token-tracker');

const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(ROOT, 'state.json');
const PRICING_FILE = path.join(ROOT, 'pricing.json');

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

// mkdir -p with owner-only mode for every directory it creates.
function ensureDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
}

function ensureRoot() {
    ensureDir(ROOT);
}

function ensureDirs() {
    ensureDir(DATA_DIR);
}

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return fallback;
    }
}

// Atomic write: temp file created exclusively with the final mode (0600 by
// default), then renamed over the target. The temp name is unique per process
// so concurrent writers never share (or inherit the mode of) a stale temp file.
function writeFileAtomic(file, data, mode = FILE_MODE) {
    ensureDir(path.dirname(file));
    const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    let fd;
    try {
        fd = fs.openSync(tmp, 'wx', mode);
        fs.writeSync(fd, data);
        try { fs.fsyncSync(fd); } catch { /* best effort */ }
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(tmp, file);
    } catch (err) {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
    }
}

// Append to a private file: created 0600 at open, and an existing file that
// this user owns but that is group/world-accessible (written by an older
// version) is tightened to 0600 before the data goes in.
function appendPrivate(file, data, mode = FILE_MODE) {
    const fd = fs.openSync(file, 'a', mode);
    try {
        try {
            const st = fs.fstatSync(fd);
            const uid = typeof process.getuid === 'function' ? process.getuid() : null;
            if (uid !== null && st.uid === uid && (st.mode & 0o077) !== 0) fs.fchmodSync(fd, mode);
        } catch { /* best effort (Windows / exotic fs) */ }
        fs.writeSync(fd, data);
    } finally {
        fs.closeSync(fd);
    }
}

function writeJson(file, obj, mode = FILE_MODE) {
    writeFileAtomic(file, JSON.stringify(obj), mode);
}

module.exports = { appendPrivate,
    ROOT, DATA_DIR, STATE_FILE, PRICING_FILE, DIR_MODE, FILE_MODE,
    ensureDir, ensureRoot, ensureDirs, readJson, writeJson, writeFileAtomic,
};
