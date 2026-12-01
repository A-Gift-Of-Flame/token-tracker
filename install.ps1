# token-tracker installer (Windows).
#
#   irm https://raw.githubusercontent.com/A-Gift-Of-Flame/token-tracker/master/install.ps1 | iex
#   # or, from a clone:  ./install.ps1
#
# End to end, nothing to configure — the server is baked in (tt.agiftofflame.com):
#   1. checks Node >= 22.5
#   2. puts `tt` on your PATH (user scope)
#   3. signs you in (GitHub device flow) with auto-push on
#   4. installs the always-on Scheduled Task so usage syncs forever
#
# Re-running is safe. Dev-only: set $env:TT_ENDPOINT to use a throwaway server.
#
# Pinning: the checkout is pinned. Set $env:TT_REF = '<tag|commit|branch>' to
# choose; by default the latest release tag (v*) is used, and only when the repo
# has no tags does it fall back to the repository HEAD, with a warning.

$ErrorActionPreference = 'Stop'
$RepoUrl = if ($env:TT_REPO_URL) { $env:TT_REPO_URL } else { 'https://github.com/A-Gift-Of-Flame/token-tracker.git' }
function Say  ($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Warn ($m) { Write-Host "warn: $m" -ForegroundColor Yellow }

# Everything runs inside Install-TokenTracker, called on the LAST line, so a
# download cut short during `irm | iex` cannot run half of the installer.
function Install-TokenTracker {

# --- 1. Node ---------------------------------------------------------------
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js not found. Install Node >= 22.5 from https://nodejs.org and re-run."
}
$v = (node -p 'process.versions.node').Split('.')
if ([int]$v[0] -lt 22 -or ([int]$v[0] -eq 22 -and [int]$v[1] -lt 5)) {
  throw "Node >= 22.5 required (found $(node -v)). Upgrade and re-run."
}
Say "Node $(node -v) OK"

# --- locate source ---------------------------------------------------------
$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { $null }
if ($scriptDir -and (Test-Path (Join-Path $scriptDir 'bin/tt.js'))) {
  $src = $scriptDir
} else {
  $src = Join-Path $env:LOCALAPPDATA 'token-tracker\repo'
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw "git not found and not running from a clone." }

  # Which revision? TT_REF wins; else the highest v* release tag; else HEAD (warned).
  $ref = $env:TT_REF
  if ($ref) {
    if ($ref -notmatch '^[A-Za-z0-9._/][A-Za-z0-9._/-]*$' -or $ref.Contains('..')) {
      throw "TT_REF '$ref' is not a valid tag, branch or commit."
    }
  } else {
    $tags = @(git ls-remote --tags --refs $RepoUrl 'v*' 2>$null |
      ForEach-Object { ($_ -split "`t")[1] -replace '^refs/tags/', '' } |
      Where-Object { $_ -match '^v\d+\.\d+(\.\d+)*$' })
    if ($tags.Count -gt 0) {
      $ref = ($tags | Sort-Object { [version]($_ -replace '^v', '') } | Select-Object -Last 1)
      Say "Pinning to latest release tag $ref (override with `$env:TT_REF)"
    } else {
      $ref = 'HEAD'
      Warn "no release tags found; installing the repository HEAD, which is NOT pinned. Set `$env:TT_REF to pin."
    }
  }

  Say "Fetching token-tracker ($ref) into $src"
  if (-not (Test-Path (Join-Path $src '.git'))) {
    New-Item -ItemType Directory -Force -Path $src | Out-Null
    git -C $src init --quiet
    git -C $src remote add origin $RepoUrl
  }
  git -C $src fetch --depth 1 --quiet origin $ref
  if ($LASTEXITCODE -ne 0) { throw "could not fetch '$ref' from $RepoUrl" }
  git -C $src checkout --detach --quiet FETCH_HEAD
  if ($LASTEXITCODE -ne 0) { throw "could not check out '$ref' in $src (local changes? remove it and re-run)" }
  Say "Checked out $(git -C $src rev-parse --short HEAD)"
}

# --- 2. PATH ---------------------------------------------------------------
$binDir = Join-Path $env:LOCALAPPDATA 'token-tracker\bin'
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$shim = Join-Path $binDir 'tt.cmd'
"@echo off`r`nnode `"$src\bin\tt.js`" %*" | Set-Content -Encoding ascii $shim
$tt = $shim
Say "Installed: $tt"
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($userPath -notlike "*$binDir*") {
  [Environment]::SetEnvironmentVariable('Path', "$userPath;$binDir", 'User')
  Warn "Added $binDir to your PATH. Open a new terminal for `tt` to resolve."
}

# --- 3. sign in (only if not already configured) ---------------------------
# Endpoint is baked into the client; the GitHub device flow prints a URL + code
# and polls, so no server URL is needed.
$dataDir   = if ($env:TOKEN_TRACKER_DIR) { $env:TOKEN_TRACKER_DIR } else { Join-Path $env:USERPROFILE '.token-tracker' }
$remoteJson = Join-Path $dataDir 'remote.json'
if (Test-Path $remoteJson) {
  Say "Already signed in ($remoteJson) - leaving auth as is."
} else {
  Say "Signing in (GitHub device flow, auto-push on)"
  & cmd /c "`"$tt`" login"
}

# --- 4. boot service -------------------------------------------------------
Say "Installing always-on sync service"
if ($env:TT_PRESENCE -eq '1') {
  & cmd /c "`"$tt`" service install --presence"
} else {
  & cmd /c "`"$tt`" service install"
}
if ($LASTEXITCODE -ne 0) {
  throw "service install failed (exit $LASTEXITCODE). Usage will NOT sync automatically; fix the error above and re-run."
}

Say "Done. Usage now syncs to tt.agiftofflame.com automatically, forever. Nothing else to run."
}

Install-TokenTracker
