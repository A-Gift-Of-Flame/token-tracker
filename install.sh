#!/usr/bin/env bash
# token-tracker installer (Linux + macOS).
#
#   curl -fsSL https://raw.githubusercontent.com/A-Gift-Of-Flame/token-tracker/master/install.sh | bash
#   # or, from a clone:  ./install.sh
#
# End to end, no follow-up commands and nothing to configure — the server is
# baked in (tt.agiftofflame.com):
#   1. checks Node >= 22.5
#   2. puts the `tt` binary on your PATH
#   3. signs you in (GitHub device flow) with auto-push on
#   4. installs the always-on boot service (systemd / launchd) so usage syncs
#      forever, across reboots and crashes
#
# Re-running is safe: each step is skipped if already done.
# Dev-only: set TT_ENDPOINT to point at a throwaway server instead of prod.
#
# Pinning: the checkout is pinned instead of tracking a moving branch. Set
# TT_REF=<tag|commit|branch> to choose; by default the latest release tag
# (v* tags) is used, and only when the repo has no tags does it fall back to the
# default branch HEAD, with a warning. Existing ~/.local/bin/tt that is not a
# token-tracker link is left alone unless TT_FORCE=1.

set -euo pipefail

REPO_URL="${TT_REPO_URL:-https://github.com/A-Gift-Of-Flame/token-tracker.git}"

say()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarn:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# Everything runs inside main(), invoked on the LAST line. When this script is
# piped from curl and the download is cut short, bash has not yet seen the call
# to main, so a truncated script does nothing instead of running half of it.
main() {

# --- 1. Node ---------------------------------------------------------------
command -v node >/dev/null 2>&1 || die "Node.js not found. Install Node >= 22.5 from https://nodejs.org and re-run."
NODE_MAJOR=$(node -p 'process.versions.node.split(".").map(Number)[0]')
NODE_MINOR=$(node -p 'process.versions.node.split(".").map(Number)[1]')
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 5 ]; }; then
  die "Node >= 22.5 required (found $(node -v)). Upgrade and re-run."
fi
say "Node $(node -v) OK"

# --- locate source ---------------------------------------------------------
# When piped from curl there is no clone; fetch one. When run from a clone, use it.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/bin/tt.js" ]; then
  SRC="$SCRIPT_DIR"
else
  SRC="${TT_HOME:-$HOME/.local/share/token-tracker/repo}"
  command -v git >/dev/null 2>&1 || die "git not found and not running from a clone. Install git or clone the repo."

  # Which revision? TT_REF wins; else the highest v* release tag; else HEAD (warned).
  REF="${TT_REF:-}"
  if [ -n "$REF" ]; then
    case "$REF" in
      -*|*..*|*[!A-Za-z0-9._/-]*) die "TT_REF '$REF' is not a valid tag, branch or commit." ;;
    esac
  else
    REF="$(git ls-remote --tags --refs "$REPO_URL" 'v*' 2>/dev/null | sed 's#.*refs/tags/##' | sort -V | tail -n 1 || true)"
    if [ -n "$REF" ]; then
      say "Pinning to latest release tag $REF (override with TT_REF=<tag|commit>)"
    else
      REF="HEAD"
      warn "no release tags found; installing the repository HEAD, which is NOT pinned. Set TT_REF=<tag|commit> to pin."
    fi
  fi

  say "Fetching token-tracker ($REF) into $SRC"
  if [ ! -d "$SRC/.git" ]; then
    mkdir -p "$SRC"
    git -C "$SRC" init --quiet
    git -C "$SRC" remote add origin "$REPO_URL"
  fi
  git -C "$SRC" fetch --depth 1 --quiet origin "$REF" || die "could not fetch '$REF' from $REPO_URL"
  git -C "$SRC" checkout --detach --quiet FETCH_HEAD \
    || die "could not check out '$REF' in $SRC (local changes? remove $SRC and re-run)"
  say "Checked out $(git -C "$SRC" rev-parse --short HEAD)"
fi

# --- 2. PATH ---------------------------------------------------------------
# Prefer a stable symlink in ~/.local/bin so we never depend on npm global state.
# Never silently replace a `tt` that is not ours (another tool, a user script).
BIN_DIR="$HOME/.local/bin"
mkdir -p "$BIN_DIR"
chmod +x "$SRC/bin/tt.js"
LINK="$BIN_DIR/tt"
OWN_LINK=1
if [ -e "$LINK" ] || [ -L "$LINK" ]; then
  OWN_LINK=0
  CUR="$(node -e 'try{console.log(require("fs").realpathSync(process.argv[1]))}catch{}' "$LINK" 2>/dev/null || true)"
  if [ -n "$CUR" ] && [ "$(basename "$CUR")" = "tt.js" ] \
     && grep -q '"name": "token-tracker"' "$(dirname "$(dirname "$CUR")")/package.json" 2>/dev/null; then
    OWN_LINK=1
  fi
  if [ "$OWN_LINK" = "0" ] && [ "${TT_FORCE:-}" = "1" ]; then
    warn "replacing existing $LINK (TT_FORCE=1)"
    OWN_LINK=1
  fi
fi
if [ "$OWN_LINK" = "1" ]; then
  ln -sf "$SRC/bin/tt.js" "$LINK"
  TT="$LINK"
  say "Installed: $TT"
else
  warn "$LINK already exists and is not a token-tracker link; leaving it alone."
  warn "Re-run with TT_FORCE=1 to replace it, or call this install directly: $SRC/bin/tt.js"
  TT="$SRC/bin/tt.js"
fi
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR is not on your PATH. Add to your shell rc:  export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac

# --- 3. sign in (only if not already configured) ---------------------------
# The endpoint is baked into the client; the GitHub device flow prints a URL +
# code and polls, so it works even when piped from curl (no stdin needed).
REMOTE_JSON="${TOKEN_TRACKER_DIR:-$HOME/.token-tracker}/remote.json"
if [ -f "$REMOTE_JSON" ]; then
  say "Already signed in ($REMOTE_JSON) — leaving auth as is."
else
  say "Signing in (GitHub device flow, auto-push on)"
  "$TT" login
fi

# --- 4. boot service -------------------------------------------------------
INSTALL_PRESENCE=0
if [ "${TT_PRESENCE:-}" = "1" ]; then
  INSTALL_PRESENCE=1
elif [ -t 0 ]; then
  printf 'Install always-on Discord presence too? [y/N]: '
  read -r PRESENCE_REPLY
  case "$PRESENCE_REPLY" in
    y|Y|yes|YES|Yes) INSTALL_PRESENCE=1 ;;
  esac
fi

say "Installing always-on sync service"
if [ "$INSTALL_PRESENCE" = "1" ]; then
  "$TT" service install --presence
else
  "$TT" service install
fi

say "Done. Usage now syncs to tt.agiftofflame.com automatically, forever. Nothing else to run."

}

main "$@"
