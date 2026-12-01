'use strict';

const fs = require('fs');
const { daemonPaths } = require('./daemon-paths');

function writeSessionEndMarker(payload = {}, opts = {}) {
    const fsObj = opts.fs || fs;
    const paths = opts.paths || daemonPaths(opts);
    fsObj.mkdirSync(paths.STATE_DIR, { recursive: true });
    fsObj.writeFileSync(paths.ENDED_FILE, JSON.stringify({
        sessionId: payload.session_id || payload.sessionId || null,
        ts: opts.now == null ? Date.now() : opts.now,
    }));
}

// Read one JSON object from a hook's stdin. Always resolves (never rejects):
// `{}` on timeout, oversize input, parse error or stream error. The timeout is
// a HARD bound even if the writer keeps the pipe open, and input beyond
// `maxBytes` is discarded rather than buffered.
function readStdinJson(stdin, timeoutMs = 800, maxBytes = 256 * 1024) {
    return new Promise((resolve) => {
        const chunks = [];
        let size = 0;
        let done = false;
        let timer = null;
        const finish = (ok = true) => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            try {
                stdin.removeListener('data', onData);
                stdin.removeListener('end', onEnd);
                stdin.removeListener('error', onError);
                if (typeof stdin.pause === 'function') stdin.pause();
            } catch { /* ignore */ }
            let obj = {};
            if (ok) {
                try {
                    const raw = Buffer.concat(chunks).toString('utf8');
                    obj = raw ? JSON.parse(raw) : {};
                } catch { obj = {}; }
            }
            resolve(obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {});
        };
        const onData = (d) => {
            const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d));
            size += buf.length;
            if (size > maxBytes) return finish(false);
            chunks.push(buf);
            // A hook payload is one JSON object: as soon as it is complete there
            // is no reason to wait for EOF (the parent may never close the pipe).
            try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (parsed && typeof parsed === 'object') finish(true);
            } catch { /* incomplete: keep reading until timeout/end */ }
        };
        const onEnd = () => finish(true);
        const onError = () => finish(false);
        stdin.on('data', onData);
        stdin.on('end', onEnd);
        stdin.on('error', onError);
        timer = setTimeout(() => finish(true), timeoutMs); // cleared in finish()
    });
}

async function runSessionEnd(opts = {}) {
    const payload = opts.payload || await readStdinJson(opts.stdin || process.stdin, opts.timeoutMs);
    writeSessionEndMarker(payload, opts);
    const exit = opts.exit || process.exit;
    exit(0);
}

module.exports = { readStdinJson, runSessionEnd, writeSessionEndMarker };
