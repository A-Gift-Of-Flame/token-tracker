'use strict';

// Stable per-device identity. One (machine, OS user profile) = one
// ~/.token-tracker = one deviceId. The UUIDv4 is generated once and never
// rotated; hostname/os/osUser/client are sampled fresh at push time.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ROOT, ensureRoot } = require('./paths');

const DEVICE_FILE = path.join(ROOT, 'device.json');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function readDevice() {
    try {
        const d = JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8'));
        if (d && typeof d.deviceId === 'string' && UUID_RE.test(d.deviceId)) return d;
    } catch { /* missing or corrupt */ }
    return null;
}

function sleepSync(ms) {
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

// Returns { deviceId, createdAt }, creating device.json on first use. The file
// is created exclusively (`wx`) with mode 0600 at open time, so two processes
// racing on first run cannot both win: the loser gets EEXIST and re-reads the
// winner's id (briefly retrying while the winner's write lands). A file that
// stays unreadable/invalid is moved aside (kept, not destroyed) and re-created.
function loadDevice() {
    const existing = readDevice();
    if (existing) return existing;
    ensureRoot();
    const fresh = { deviceId: crypto.randomUUID(), createdAt: new Date().toISOString() };
    const data = JSON.stringify(fresh, null, 2) + '\n';
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            fs.writeFileSync(DEVICE_FILE, data, { flag: 'wx', mode: 0o600 });
            return fresh;
        } catch (err) {
            if (!err || err.code !== 'EEXIST') throw err;
            for (let i = 0; i < 6; i++) {
                const winner = readDevice();
                if (winner) return winner;
                sleepSync(25);
            }
            try { fs.renameSync(DEVICE_FILE, DEVICE_FILE + '.invalid-' + Date.now()); } catch { /* raced */ }
        }
    }
    throw new Error('cannot create ' + DEVICE_FILE);
}

function clientVersion() {
    try { return 'token-tracker@' + require('../package.json').version; } catch { return 'token-tracker@unknown'; }
}

function osUser() {
    try { return os.userInfo().username; } catch { return process.env.USER || process.env.USERNAME || 'unknown'; }
}

// Device descriptor for the ingest envelope / enrollment.
function deviceInfo() {
    return {
        deviceId: loadDevice().deviceId,
        hostname: String(os.hostname() || 'unknown').slice(0, 64),
        os: process.platform,
        osUser: String(osUser()).slice(0, 64),
        client: clientVersion(),
    };
}

module.exports = { DEVICE_FILE, loadDevice, deviceInfo, clientVersion };
