'use strict';

// One resolver for every Claude Code location the tracker reads. Mirrors Claude
// Code: when CLAUDE_CONFIG_DIR is set the config dir REPLACES ~/.claude, and
// `.claude.json` (oauthAccount) lives inside it; otherwise it is ~/.claude.json
// (legacy fallback ~/.claude/.config.json).

const os = require('os');
const path = require('path');

function configDir(env = process.env, home = os.homedir()) {
    return env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
}

function projectsDir(env = process.env, home = os.homedir()) {
    return path.join(configDir(env, home), 'projects');
}

function credentialsFile(env = process.env, home = os.homedir()) {
    return path.join(configDir(env, home), '.credentials.json');
}

function settingsFile(env = process.env, home = os.homedir()) {
    return path.join(configDir(env, home), 'settings.json');
}

// Ordered candidates for the file holding `oauthAccount`.
function claudeJsonCandidates(env = process.env, home = os.homedir()) {
    if (env.CLAUDE_CONFIG_DIR) return [path.join(env.CLAUDE_CONFIG_DIR, '.claude.json')];
    return [path.join(home, '.claude.json'), path.join(home, '.claude', '.config.json')];
}

module.exports = { configDir, projectsDir, credentialsFile, settingsFile, claudeJsonCandidates };
