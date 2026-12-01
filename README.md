# token-tracker

Track AI agent token usage across Claude Code, OpenAI Codex CLI, OpenCode,
Gemini CLI, Copilot CLI, Cursor, and manual JSONL logs. Reports include
input/output/cache tokens, model pricing, cost trends, budgets, subscription
subsidy, project grouping, and a localhost dashboard.

token-tracker is local-first and zero-dependency. It reads each agent's own
local logs and stores normalized records as plain JSONL under
`~/.token-tracker/`. Once you sign in, it auto-pushes those records to the
hosted server at **tt.agiftofflame.com** so your usage is aggregated in one
place across every machine.

## Install

One line. Puts `tt` on your PATH, signs you in (GitHub device flow), and
installs an always-on background service so usage syncs forever — no follow-up
commands, nothing to configure, survives reboots and crashes.

```bash
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/A-Gift-Of-Flame/token-tracker/master/install.sh | bash
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/A-Gift-Of-Flame/token-tracker/master/install.ps1 | iex
```

The server is baked in — there is no URL to enter. The installer is idempotent;
re-running just updates and re-checks each step. It also installs the always-on
Discord presence service if you set `TT_PRESENCE=1` first (see
[Discord Rich Presence](#discord-rich-presence)).

The installer pins what it installs: it checks out the latest `v*` release tag
(or the repository HEAD with a warning when there are no tags). Set
`TT_REF=<tag|commit>` (`$env:TT_REF` in PowerShell) to pin an exact version. It
will not replace an existing `~/.local/bin/tt` that is not a token-tracker link
unless you set `TT_FORCE=1`.

> **Windows installs from before 2026-09-29:** the installer could print "Done"
> without installing the background service (`Access is denied` without an admin
> shell), and then usage only synced when you ran `tt` by hand. Check with
> `tt service status`. If it says `task not installed`, re-run the installer
> line above. No admin shell needed.

Prefer npm, or only want the CLI without the background service:

```bash
npm i -g github:A-Gift-Of-Flame/token-tracker
tt today
```

Requires Node.js >= 22.5.0.

## Supported Sources

| Agent | Collection path |
| --- | --- |
| Claude Code | `~/.claude/projects/**/*.jsonl` |
| OpenAI Codex CLI | `~/.codex/sessions/**/*.jsonl` |
| OpenCode | local OpenCode SQLite database |
| Gemini CLI | `~/.gemini/tmp/*/chats/session-*.jsonl` and history chats |
| Copilot CLI | `~/.copilot/session-state/*/events.jsonl` shutdown events |
| Cursor | `~/.cursor/chats/<chatId>/<agentId>/store.db` |
| Anything else | `tt log` or JSONL files dropped into `~/.token-tracker/inbox/` |

Local models such as ollama, LM Studio, llama.cpp, and vLLM are tracked and
priced at `$0`.

## Common Commands

```bash
tt today
tt week
tt month
tt year
tt all
tt last --last 7

tt month --by agent
tt month --by model
tt month --by project
tt month --trend
tt month --forecast
tt month --vs last
tt month --efficiency
tt month --compact
tt month --json
tt month --no-sync
tt month --offline
```

Reports auto-sync first unless `--no-sync` is passed.

## Local Dashboard

```bash
tt serve
tt serve --port 8080
tt serve --interval 30
```

The dashboard binds to `127.0.0.1`, uses hand-written HTML/CSS/SVG, and runs in
the foreground. Its refresh timer is tied to the `tt serve` process and dies
with Ctrl-C. It only answers requests whose `Host` is `127.0.0.1`, `localhost`
or `[::1]` on its own port (DNS-rebinding guard), sends no CORS headers, and
the page it serves carries a per-run token that every state-changing request
(`POST`, JSON only, same origin) must present.

## Manual And JSONL Import

```bash
tt log --agent gemini-cli --model gemini-2.5-pro --input 50000 --output 8000
tt export all --ledger --out ledger.jsonl
tt import ledger.jsonl
```

Drop JSONL files into `~/.token-tracker/inbox/` and run `tt sync` for bulk
imports. Native ledger imports dedupe by record id, so re-importing is safe.
Every record from the inbox, a ledger or an agent transcript is validated
before it is stored (ISO `ts`, finite non-negative token counts, bounded cost,
capped strings); invalid records are dropped and counted, never stored.

## Budgets, Subsidy, And Repricing

```bash
tt budget --set 200
tt budget --set-daily 25
tt subsidy month
tt subsidy --set claude.pro=20,chatgpt.pro=200
tt reprice --dry-run
```

Stored cost is always metered API-equivalent token cost. Subscription subsidy,
budget progress, forecasts, and cache-efficiency metrics are derived views.

## Cloud Sync

The server is hardcoded to **tt.agiftofflame.com**; there is no endpoint to
configure. Sign in once and auto-push is on by default — every `tt sync` (and
the always-on service) pushes new records up automatically. The installer wires
this up for you; the commands below are the manual path.

```bash
tt login                 # GitHub device flow; saves the minted device token
echo "$TOKEN" | tt login -   # token from stdin (keeps it out of shell history)
tt login <device-token>  # token as an argument works but lands in shell history (warned)
tt push                  # push new local records now
tt remote status         # sign-in state + last-push time
tt remote auto-push off  # opt out of automatic push (re-enable with: on)
tt remote restore        # bring back the sign-in that tt login/enroll replaced
```

`tt push` uploads local ledger records to `/api/ingest`. Pushes are idempotent —
the server dedupes by record id, so re-pushing never double-counts. Pass
`--no-auto-push` at login if you want to push only manually. Dev-only: set
`TT_ENDPOINT` to point the CLI at a throwaway server instead of production; it
must be `https://` unless the host is `localhost`, `127.0.0.0/8` or `::1`, and
`tt remote status` shows the active endpoint and flags an override. Replacing a
device token keeps the previous `remote.json` as `remote.json.bak` (0600).

## Teams / Organisations

Teams share one dashboard on tt.agiftofflame.com. An org admin creates an
enrollment code for you; on each machine you use:

```bash
tt enroll TT-XXXX-XXXX-XXXX   # redeem the code, print the disclosure, turn on auto-push, push once
tt enroll CODE --force        # needed when this device already holds a sign-in (e.g. your personal token)
tt remote restore             # undo: go back to the sign-in enroll replaced
tt whoami                     # org, member, device id (same as: tt remote status)
```

Each machine (one OS user profile = one `~/.token-tracker`) gets a stable random
`deviceId` in `~/.token-tracker/device.json`, sent with every push together with
hostname, OS, OS user and client version. Members see their own usage and the
team leaderboard; org owners/admins see every member, device and subscription.

**Exactly what is sent** (nothing else leaves the machine):

- Per request record: record id, timestamp, agent, model, token counts
  (input / output / cache read / cache write), cost, **project folder basename**
  (not the path), **session id**, whether it was a subagent turn, **tool names with
  call counts** (e.g. `Read: 3`; never tool inputs or outputs), an opaque
  subscription-account key, and (shared hosts only) the `TT_MEMBER` handle.
- Per push, about the device: **deviceId** (random UUID), **hostname**, **OS name**,
  **OS username** and the client version. This is sent on every push, also on a
  personal (non-org) sign-in.
- Per push, about subscription accounts: only the accounts that records in that
  batch belong to: account key (first 16 hex of `sha256("<provider>:<account id>")`),
  provider, **plan** and rate-limit tier, organisation name (any email-looking text
  in it is masked), and the **masked email** (`a***@example.com`: first character
  and domain only; the full address and raw account id are never sent).
- `tt enroll` additionally sends the enrollment code and the device descriptor.

**Never collected:** prompts or replies, file contents or paths (beyond the
project folder name), tool inputs or outputs, full emails, credentials or access
tokens of your provider logins, or anyone else's data.

### Shared hosts (several people on one VPS)

Prefer **one Linux account per member**: each gets its own device, no setup.
If people must share one account, set `TT_MEMBER=<handle>` in each member's shell
profile (or ssh `SetEnv`; handle = `a-z 0-9 . _ -`, max 40 chars) and run once:

```bash
tt attribution install     # adds a Claude Code SessionStart hook (tt hook session-start)
tt attribution status      # hook installed? TT_MEMBER set? sessions mapped
tt attribution uninstall   # removes only that hook; presence hooks are untouched
```

The hook records `session id -> TT_MEMBER` in `~/.token-tracker/sessions-map.jsonl`
(entries older than 30 days are pruned; the hook exits within about a second, has a
5 s Claude Code `timeout`, and never prints) and records of that session carry a
`memberHint`. The server only honours it when
an admin flagged the device as a shared host. Without `TT_MEMBER` the hook does nothing.

## Always-On Background Sync

The installer sets this up for you. To manage it directly:

```bash
tt service install      # install + start the boot service (auto-detects OS)
tt service status       # is it running?
tt service uninstall    # stop and remove it
```

`tt service` installs a real OS supervisor — systemd user unit (Linux), launchd
LaunchAgent (macOS), or Scheduled Task (Windows) — that runs `tt watch`
(sync + push every 60s) with auto-restart, starting on boot (Linux) or login
(macOS, Windows). This is the supported way to keep the dashboard live; you
never hand-write a unit file.

On Windows the task is scoped to your user, so it installs from a normal
(non-admin) shell. It runs without a console window, keeps running on battery,
and has no time limit. Only one watcher runs at a time: a newly started
`tt watch` takes over and the older one exits on its next tick, so re-installing
or upgrading never leaves two loops running.

Large backlogs (e.g. after a machine has been offline for a while) push in
batches of 2,000 records. If a batch fails, the next push resumes from there.

For a one-off foreground run instead (Ctrl-C to stop):

```bash
tt watch --interval 60
```

## Discord Rich Presence

token-tracker can publish your live agent usage to Discord as Rich Presence,
agent-agnostic across Claude Code, Codex, Gemini, and OpenCode.

```bash
tt presence                       # foreground; Ctrl-C clears activity
tt presence --source claude       # pick a source: store|claude|codex|gemini|opencode
tt presence install               # opt-in Claude Code hooks for a bounded daemon
tt presence --all                 # every agent at once: busiest headlines, rest aggregated
```

To keep multi-agent presence running in the background, install it as a second
service next to the sync watcher. It starts at boot/login and keeps retrying
until Discord is up:

```bash
tt service install --presence     # sync + presence services
tt service uninstall --presence   # remove presence only; sync keeps running
```

With the one-line installer, set `TT_PRESENCE=1` before running it
(`$env:TT_PRESENCE='1'` in PowerShell).

**What presence publishes.** Presence sends the following to Discord, which
shows it on your profile to anyone who can see your activity: the agent name,
the **project** (working-directory name), the **model**, the current tool
activity (tool name only), the **token total** and the **cost** of the latest
session, plus how long it has been running. Nothing else (no prompts, file
contents or paths) is sent. If project names are sensitive, withhold them with
`TT_PRESENCE_REDACT_PROJECT=1` in the environment, or `"redactProject": true`
in `~/.token-tracker/presence.json`; the rest is still published, so stop
presence entirely (`tt service uninstall --presence`) if that is not acceptable.
On Linux/macOS the Discord socket is only used if it is a socket owned by your
own user.

Presence is truthful by design: it reflects actual live state and never
fabricates fields — stale data shows as stale, session-end-only usage is not
labelled "live", and missing fields are shown as missing rather than invented.
Richness is per-agent (Claude Code is hook-rich; others are live-tail or
session-end), so each agent reports to its real ceiling, not a faked uniform one.

## Data And Privacy

Default local files:

```text
~/.token-tracker/data/YYYY-MM.jsonl
~/.token-tracker/state.json
~/.token-tracker/pricing.json
~/.token-tracker/inbox/
~/.token-tracker/remote.json
~/.token-tracker/device.json
~/.token-tracker/accounts.json
~/.token-tracker/sessions-map.jsonl
~/.token-tracker/presence.json
```

Everything under `~/.token-tracker` is created owner-only (directories 0700, files
0600, set when each file is created). On Windows the POSIX mode bits are ignored by
Node, so protection relies on the default ACL of your user profile; keep
`TOKEN_TRACKER_DIR` inside it. Claude Code's `settings.json` is edited only by
`tt presence install` / `tt attribution install`: an unparseable file is never
touched (the command aborts), a BOM and symlinks are preserved, nothing is written
when nothing changes, and uninstall removes only the tracker's own hook.

Freshness note: records of a Claude reply that is still being written are held back
(up to 30 s after the transcript last changed) before entering the local ledger,
so `tt today` and pushes can lag the very latest reply by that long; Discord
presence reads transcripts directly and is not delayed.

Records stay on the machine until you sign in; after that, auto-push uploads
them to tt.agiftofflame.com on each sync (turn it off with
`tt remote auto-push off`). The other network request is the public LiteLLM
pricing table fetch.

## Development

```bash
npm test
node bin/tt.js --help
npm pack --dry-run
```

## License

MIT
