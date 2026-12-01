'use strict';

// Server- and provider-supplied strings are untrusted when they reach the
// terminal: an escape sequence in a disclosure, login URL or error message could
// rewrite the screen, set the window title or hide text. Strip them first.

const OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;       // ESC ] ... BEL | ST
const CSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]?/g;                        // ESC [ ... final byte
const ESC2_RE = /\u001b[@-Z\\-_]?/g;                                 // other ESC sequences
const BIDI_RE = /[​-‏‪-‮⁦-⁩﻿]/g;  // invisible / bidi controls

// Removes ANSI/OSC escape sequences and every control character (C0, DEL, C1),
// plus invisible bidi controls. keepNewlines preserves \n and \t (multi-line
// text such as the disclosure); otherwise they become single spaces.
function stripControl(value, opts = {}) {
    let s = String(value == null ? '' : value)
        .replace(OSC_RE, '').replace(CSI_RE, '').replace(ESC2_RE, '')
        .replace(BIDI_RE, '');
    if (opts.keepNewlines) {
        s = s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
    } else {
        s = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
    }
    return s;
}

module.exports = { stripControl };
