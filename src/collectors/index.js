'use strict';

const store = require('../store');
const { getPricing, costFor } = require('../pricing');
const accounts = require('../accounts');
const { validateRecord } = require('../validate');

// A collector that throws keeps its previous state (so the pass is retried and
// nothing is lost) for this many consecutive failures; after that the partial
// state is kept and the pass is skipped, so one poison input can never wedge a
// collector's offset forever.
const MAX_COLLECTOR_FAILURES = 3;

// Which provider login each collector's records are produced under. Only
// collectors bound to a single provider login are attributed to an account.
const ACCOUNT_PROVIDER = { 'claude-code': 'anthropic', codex: 'openai' };

const COLLECTORS = [
    require('./claude-code'),
    require('./codex'),
    require('./opencode'),
    require('./gemini-cli'),
    require('./copilot-cli'),
    require('./cursor'),
    require('./dropbox'),
];

// Run all collectors, price new records, append to store. Returns
// { added: { collectorName: count }, total, invalid, errors, pricing, push?, pushError? }.
// Every record is validated here (validate.js) before pricing: invalid ones are
// dropped and counted in `invalid`, a collector that throws is logged in
// `errors` and never stops the others.
//
// push is tri-state: true forces a remote push, false suppresses it, undefined
// (default) pushes when remote.json has autoPush on AND this ingest produced new
// records. Centralizing the push here means EVERY ingest path — `tt sync`, the
// auto-sync inside `tt serve`, and reports that sync first — pushes to the VPS,
// not just the CLI sync command. Push failure never breaks ingest: the error is
// returned as pushError and the high-water mark stays put so the next sync retries.
async function sync({ offline = false, push } = {}) {
    const pricing = await getPricing({ offline });
    const state = store.loadState();
    const seen = store.loadIds();
    const added = {};
    const errors = {};
    const fresh = [];
    let invalid = 0;

    // Account sampled once per pass and attached to the records collected in it.
    let detected = {};
    try { detected = accounts.refresh(); } catch { /* account detection is best effort */ }

    for (const c of COLLECTORS) {
        const cState = state.collectors[c.name] || (state.collectors[c.name] = {});
        let recs = [];
        const snapshot = JSON.stringify(cState);
        try {
            recs = c.collect(cState) || [];
            delete cState.failures;
        } catch (err) {
            recs = [];
            errors[c.name] = err && err.message ? err.message : String(err);
            console.error('token-tracker: collector ' + c.name + ' failed: ' + errors[c.name]);
            const failures = (Number(cState.failures) || 0) + 1;
            if (failures < MAX_COLLECTOR_FAILURES) {
                // Roll back partial progress so the next pass retries it.
                for (const k of Object.keys(cState)) delete cState[k];
                Object.assign(cState, JSON.parse(snapshot), { failures });
            } else {
                cState.failures = 0; // give up on this input: keep progress, move on
            }
        }
        const acct = detected[ACCOUNT_PROVIDER[c.name]];
        let n = 0;
        for (const raw of recs) {
            const v = validateRecord(raw);
            if (!v) { invalid++; continue; }
            if (seen.has(v.id)) continue;
            seen.add(v.id);
            const { cost, priced } = costFor(pricing.table, v.model, v.provider, v);
            const final = validateRecord({ ...v, cost, priced });
            if (!final) { invalid++; continue; }
            fresh.push(acct && !final.account ? { ...final, account: acct.accountKey } : final);
            n++;
        }
        added[c.name] = n;
    }

    if (fresh.length) store.append(fresh);
    store.saveState(state);

    const result = { added, total: fresh.length, invalid, errors, pricing };

    // Push to the VPS at ingest. Lazy-require avoids a load cycle and keeps the
    // collector pipeline usable without a remote configured.
    if (push !== false) {
        const remote = require('../remote');
        const cfg = remote.loadRemote();
        const wantPush = push === true || (fresh.length > 0 && cfg && cfg.autoPush);
        if (wantPush && cfg) {
            try {
                result.push = await remote.push();
            } catch (err) {
                result.pushError = err && err.message ? err.message : String(err);
            }
        }
    }

    return result;
}

module.exports = { sync, COLLECTORS };
