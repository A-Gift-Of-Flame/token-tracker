'use strict';

// Bounded incremental reader for append-only JSONL transcripts.
//
// Collectors used to allocate `size - offset` bytes in one go, so a first sync
// over a multi-GB transcript (or a hostile sparse file) could OOM the process.
// forEachLine() reads in fixed chunks, hands complete lines to a callback, and
// stops after MAX_PASS_BYTES per file per pass; the returned offset lets the
// next sync continue where this one stopped. All offsets are BYTE offsets
// (no decode/re-encode round trip, so invalid UTF-8 cannot make them drift).
//
// A "line" longer than a whole chunk cannot be a transcript record we care
// about: it is skipped (its bytes are consumed) rather than buffered.

const fs = require('fs');

const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_PASS_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;

// Calls onLine(text, byteLength) for each complete line (byteLength includes the
// newline, so callers can map lines back to byte offsets) in file[offset, size). Returns
// { offset, more } where `offset` is the new byte offset (always at a line
// boundary, or past a skipped oversized line) and `more` says whether unread
// bytes remain because the per-pass budget was reached. Throws only on I/O
// errors opening/reading the file (callers skip the file and retry).
function forEachLine(file, offset, size, onLine, opts = {}) {
    const chunkBytes = opts.chunkBytes || CHUNK_BYTES;
    const maxPass = opts.maxPassBytes || MAX_PASS_BYTES;
    const maxLine = opts.maxLineBytes || MAX_LINE_BYTES;
    const fd = fs.openSync(file, 'r');
    try {
        const buf = Buffer.alloc(chunkBytes);
        let pos = offset;
        let consumed = 0;
        while (pos < size && consumed < maxPass) {
            const n = fs.readSync(fd, buf, 0, Math.min(chunkBytes, size - pos), pos);
            if (n <= 0) break;
            const lastNl = buf.lastIndexOf(0x0a, n - 1);
            if (lastNl === -1) {
                if (n === chunkBytes) { pos += n; consumed += n; continue; } // oversized line: skip it
                break; // partial trailing line: wait for the writer to finish it
            }
            let start = 0;
            while (start <= lastNl) {
                let end = buf.indexOf(0x0a, start);
                if (end === -1 || end > lastNl) end = lastNl;
                if (end - start <= maxLine) {
                    onLine(buf.toString('utf8', start, end), end - start + 1);
                } else {
                    onLine('', end - start + 1); // keep line counting stable; content skipped
                }
                start = end + 1;
            }
            pos += lastNl + 1;
            consumed += lastNl + 1;
        }
        return { offset: pos, more: pos < size && consumed >= maxPass };
    } finally {
        try { fs.closeSync(fd); } catch { /* ignore */ }
    }
}

module.exports = { forEachLine, CHUNK_BYTES, MAX_PASS_BYTES, MAX_LINE_BYTES };
