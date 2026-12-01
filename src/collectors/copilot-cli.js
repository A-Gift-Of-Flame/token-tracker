'use strict';

// Copilot CLI collector — reads ~/.copilot/session-state/*/events.jsonl.
// Each session's events.jsonl ends with a "session.shutdown" event that
// carries full per-model token counts in data.modelMetrics:
//   { "<model>": { usage: { inputTokens, outputTokens, cacheReadTokens,
//                            cacheWriteTokens, reasoningTokens } } }
// reasoningTokens is a subset of outputTokens (Claude extended thinking),
// already included in outputTokens — no separate billing needed.
// cwd comes from the "session.start" event's data.context.cwd.
//
// One record is emitted per model per session. Sessions without a shutdown
// event (still active or empty) are skipped and retried on the next sync.

const fs = require('fs');
const os = require('os');
const path = require('path');

const NAME = 'copilot-cli';

function providerFor(model) {
    if (/^claude/.test(model)) return 'anthropic';
    if (/^(gpt-|o[1-9]-|o[1-9]$|text-|dall-e)/.test(model)) return 'openai';
    if (/^gemini/.test(model)) return 'google';
    return 'unknown';
}

function sessionDirs(copilotRoot) {
    const stateDir = path.join(copilotRoot || path.join(os.homedir(), '.copilot'), 'session-state');
    let entries;
    try { entries = fs.readdirSync(stateDir); } catch { return []; }
    return entries.map(e => ({ id: e, dir: path.join(stateDir, e) }));
}

// events.jsonl can be huge. The two events we need sit at the ends of the file
// (session.start first, session.shutdown last), so above MAX_FULL_READ only a
// head and a tail window are read instead of the whole file.
const MAX_FULL_READ = 32 * 1024 * 1024;
const HEAD_BYTES = 1024 * 1024;
const TAIL_BYTES = 8 * 1024 * 1024;
const MAX_LINE = 1024 * 1024;

function readWindow(fd, pos, len) {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, pos);
    return buf.toString('utf8', 0, n);
}

function readEventLines(eventsFile) {
    const fd = fs.openSync(eventsFile, 'r');
    try {
        const size = fs.fstatSync(fd).size;
        if (size <= MAX_FULL_READ) return readWindow(fd, 0, size).split('\n');
        const head = readWindow(fd, 0, HEAD_BYTES).split('\n');
        head.pop(); // possibly cut mid-line
        const tail = readWindow(fd, size - TAIL_BYTES, TAIL_BYTES).split('\n');
        tail.shift(); // starts mid-line
        return head.concat(tail);
    } finally {
        try { fs.closeSync(fd); } catch { /* ignore */ }
    }
}

function parseSession(eventsFile) {
    let lines;
    try { lines = readEventLines(eventsFile); } catch { return null; }

    let cwd = null;
    let shutdown = null;

    for (const line of lines) {
        if (!line.trim() || line.length > MAX_LINE) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (!e || typeof e !== 'object') continue;

        if (e.type === 'session.start' && e.data && e.data.context && typeof e.data.context.cwd === 'string') {
            cwd = e.data.context.cwd || null;
        }
        if (e.type === 'session.shutdown' && e.data && e.data.modelMetrics && typeof e.data.modelMetrics === 'object') {
            shutdown = { data: e.data, timestamp: e.timestamp };
        }
    }

    if (!shutdown) return null; // session still active or empty

    return { cwd, shutdown };
}

// ISO string for an untrusted date value, or null when it is not a real date.
function isoOrNull(v) {
    if (typeof v !== 'string' && typeof v !== 'number') return null;
    const d = new Date(v);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

const MAX_SESSION_FAILURES = 3;

function collect(state, copilotRoot) {
    const processed = new Set(state.processedSessions || []);
    const records = [];

    for (const { id: sessionId, dir } of sessionDirs(copilotRoot)) {
        if (processed.has(sessionId)) continue;

        const eventsFile = path.join(dir, 'events.jsonl');
        if (!fs.existsSync(eventsFile)) continue;

        try {
            const parsed = parseSession(eventsFile);
            if (!parsed) continue; // still active

            const { cwd, shutdown } = parsed;
            const { modelMetrics, sessionStartTime } = shutdown.data;
            const ts = isoOrNull(sessionStartTime) || isoOrNull(shutdown.timestamp);
            const project = cwd ? path.basename(cwd) : null;

            if (ts) {
                for (const model of Object.keys(modelMetrics)) {
                    const metrics = modelMetrics[model];
                    if (!metrics || typeof metrics !== 'object') continue;
                    const u = metrics.usage && typeof metrics.usage === 'object' ? metrics.usage : {};
                    if (!(u.inputTokens || u.outputTokens || u.cacheReadTokens || u.cacheWriteTokens)) continue;
                    records.push({
                        id: NAME + ':' + sessionId + ':' + model,
                        ts,
                        agent: NAME,
                        model,
                        provider: providerFor(model),
                        input: u.inputTokens || 0,
                        output: u.outputTokens || 0,
                        cacheRead: u.cacheReadTokens || 0,
                        cacheWrite: u.cacheWriteTokens || 0,
                        ...(project ? { project } : {}),
                        session: sessionId,
                    });
                }
            }
            processed.add(sessionId);
        } catch (err) {
            // A session that keeps failing is skipped for good after a few
            // tries so it can never wedge the collector.
            const fails = state.failedSessions || (state.failedSessions = {});
            fails[sessionId] = (fails[sessionId] || 0) + 1;
            if (fails[sessionId] >= MAX_SESSION_FAILURES) { processed.add(sessionId); delete fails[sessionId]; }
            console.error('token-tracker: copilot session ' + sessionId + ' skipped: ' + (err && err.message));
        }
    }

    state.processedSessions = [...processed];
    return records;
}

module.exports = { name: NAME, collect, providerFor, sessionDirs, parseSession };
