'use strict';

// BL-119: multi-machine merge. Import a ledger exported from another machine
// (`tt export all --ledger` → native JSONL records) and fold it into this
// store. Dedup is by the unique record `id` against everything already stored
// AND within the batch, so re-importing the same file never double-counts —
// the same idempotency guarantee as `tt sync` (store.loadIds is the key set).
//
// Unlike the inbox collector (which mints fresh ids for foreign rows), import
// preserves the original id, which is what makes re-import safe.

const fs = require('fs');
const store = require('./store');
const { validateRecord } = require('./validate');
const { costFor } = require('./pricing');

// Every line goes through the shared record validator (validate.js): stable id,
// ISO ts, finite bounded token/cost numbers, capped strings. Anything else is
// counted invalid and skipped rather than poisoning the store. The ledger is
// untrusted input (another machine, a shared file), so records are rebuilt from
// known fields only and a hostile __proto__/extra key never reaches the store.
function valid(r) {
    return validateRecord(r) !== null;
}

// Cap per-line size so one huge line cannot exhaust memory in JSON.parse.
const MAX_LINE = 64 * 1024;

// The imported cost is not trusted when the model is priced locally: it is
// recomputed from this machine's pricing table (opts.table; an empty table
// falls through to the builtin Claude prices). Unpriced models keep the
// imported cost, which validateRecord has already bounded.
function repriced(r, table) {
    const { cost, priced } = costFor(table, r.model, r.provider, {
        input: r.input || 0, output: r.output || 0, cacheRead: r.cacheRead || 0,
        cacheWrite: r.cacheWrite || 0, cacheWrite1h: r.cacheWrite1h || 0,
    });
    if (!priced || !Number.isFinite(cost)) return r;
    return { ...r, cost, priced: true };
}

function importLedger(files, opts = {}) {
    const dryRun = !!opts.dryRun;
    const table = opts.table && typeof opts.table === 'object' ? opts.table : {};
    const existing = store.loadIds();
    const seen = new Set();
    const fresh = [];
    let total = 0;
    let duplicate = 0;
    let invalid = 0;

    for (const file of files) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            total++;
            let r;
            if (line.length > MAX_LINE) { invalid++; continue; }
            try { r = validateRecord(JSON.parse(line)); } catch { r = null; }
            if (!r) { invalid++; continue; }
            if (existing.has(r.id) || seen.has(r.id)) { duplicate++; continue; }
            seen.add(r.id);
            fresh.push(repriced(r, table));
        }
    }

    if (!dryRun && fresh.length) store.append(fresh);

    return { files: files.length, total, added: fresh.length, duplicate, invalid, records: fresh };
}

module.exports = { importLedger, valid };
