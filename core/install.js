// Installs the parts that live outside VS Code:
//  - a copy of the scripts in %USERPROFILE%\.claude-multi\bin (a path that does not
//    change when the extension updates, so Claude's settings can point at it)
//  - the hooks in %USERPROFILE%\.claude\settings.json
//  - the /handoff command in %USERPROFILE%\.claude\commands
// Can be run directly:  node core/install.js [--check]

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = process.env.CLAUDE_MULTI_HOME || path.join(os.homedir(), '.claude-multi');
const BIN = path.join(HOME, 'bin');
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const SETTINGS = path.join(CLAUDE_DIR, 'settings.json');
const HOOK_PATH = path.join(BIN, 'hooks', 'hook.js').replace(/\\/g, '/');
const CM_PATH = path.join(BIN, 'hooks', 'cm.js').replace(/\\/g, '/');
const HOOK_COMMAND = `node "${HOOK_PATH}"`;
const MARKER = '.claude-multi/bin/hooks/hook.js';
const EVENTS = ['Stop', 'SessionEnd', 'PreCompact'];
const KEEP_DAYS = 3650;

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const f of fs.readdirSync(src)) {
    if (!f.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(src, f));
    let same = false;
    try { same = fs.readFileSync(path.join(dest, f)).equals(text); } catch { /* new */ }
    if (!same) fs.writeFileSync(path.join(dest, f), text);
  }
}

function installRuntime(srcRoot) {
  fs.mkdirSync(BIN, { recursive: true });
  const text = fs.readFileSync(path.join(srcRoot, 'store.js'));
  let same = false;
  try { same = fs.readFileSync(path.join(BIN, 'store.js')).equals(text); } catch { /* new */ }
  if (!same) fs.writeFileSync(path.join(BIN, 'store.js'), text);
  copyDir(path.join(srcRoot, 'core'), path.join(BIN, 'core'));
  copyDir(path.join(srcRoot, 'hooks'), path.join(BIN, 'hooks'));
  try { copyDir(path.join(srcRoot, 'statusline'), path.join(BIN, 'statusline')); } catch { /* optional */ }
  try {
    fs.mkdirSync(path.join(BIN, 'launcher'), { recursive: true });
    fs.copyFileSync(path.join(srcRoot, 'launcher', 'claude-multi.ps1'), path.join(BIN, 'launcher', 'claude-multi.ps1'));
  } catch { /* launcher is optional */ }
  return BIN;
}

// A Claude Code skill, so every session on this machine knows how to use the extension.
function installSkill(srcRoot) {
  const src = path.join(srcRoot, 'skill', 'SKILL.md');
  const dir = path.join(CLAUDE_DIR, 'skills', 'claude-multi');
  const file = path.join(dir, 'SKILL.md');
  const fwd = (p) => p.replace(/\\/g, '/');
  const text = fs.readFileSync(src, 'utf8')
    .split('{{CM}}').join(CM_PATH)
    .split('{{HOME}}').join(fwd(HOME))
    .split('{{LAUNCHER}}').join(fwd(path.join(BIN, 'launcher', 'claude-multi.ps1')));
  let existing = null;
  try { existing = fs.readFileSync(file, 'utf8'); } catch { /* none */ }
  if (existing === text) return false;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}

function hasOurHook(list) {
  return (list || []).some((g) => (g.hooks || []).some((h) => String(h.command || '').replace(/\\/g, '/').includes(MARKER)));
}

function hooksStatus() {
  let s;
  try { s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch (e) { return { ok: false, error: e.message, missing: EVENTS }; }
  const missing = EVENTS.filter((e) => !hasOurHook((s.hooks || {})[e]));
  return { ok: missing.length === 0, missing, cleanupPeriodDays: s.cleanupPeriodDays, statusLine: !!s.statusLine };
}

// Adds our hooks beside whatever is already there. Never removes or reorders anything.
function installHooks() {
  const raw = fs.readFileSync(SETTINGS, 'utf8');
  const s = JSON.parse(raw); // throws on a broken file: better than overwriting it
  const changes = [];
  s.hooks = s.hooks || {};
  for (const e of EVENTS) {
    if (hasOurHook(s.hooks[e])) continue;
    s.hooks[e] = s.hooks[e] || [];
    s.hooks[e].push({ hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 30 }] });
    changes.push(`added ${e} hook`);
  }
  // The status line shows model, folder and plan usage in terminal sessions, and
  // saves the usage figures for the builder failsafe. An existing one is left alone.
  if (!s.statusLine) {
    s.statusLine = { type: 'command', command: `node "${path.join(BIN, 'statusline', 'statusline.js').replace(/\\/g, '/')}"` };
    changes.push('added status line');
  }
  if (s.cleanupPeriodDays === undefined) {
    s.cleanupPeriodDays = KEEP_DAYS;
    changes.push(`set cleanupPeriodDays to ${KEEP_DAYS}`);
  }
  if (changes.length) {
    fs.writeFileSync(`${SETTINGS}.before-claude-multi.bak`, raw);
    fs.writeFileSync(SETTINGS, JSON.stringify(s, null, 2) + '\n');
  }
  return changes;
}

function installCommand() {
  const dir = path.join(CLAUDE_DIR, 'commands');
  const file = path.join(dir, 'handoff.md');
  const text = [
    '---',
    'description: Write a handoff for this session and start a fresh replacement session (Claude Multi-Project)',
    '---',
    '',
    'Hand this session off to a fresh one.',
    '',
    `Run \`node "${CM_PATH}" handoff-info\` and follow the steps it prints exactly, in order.`,
    'It tells you where to write the handoff, which memory folder to update, and the command that starts the replacement session.',
    '',
    'Extra instructions from the user, if any: $ARGUMENTS',
    ''
  ].join('\n');
  let existing = null;
  try { existing = fs.readFileSync(file, 'utf8'); } catch { /* none */ }
  if (existing === text) return false;
  if (existing !== null && !existing.includes('Claude Multi-Project')) return false; // someone else's /handoff
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}

module.exports = { BIN, HOOK_COMMAND, CM_PATH, installRuntime, installHooks, installCommand, installSkill, hooksStatus };

if (require.main === module) {
  if (process.argv.includes('--check')) {
    console.log(JSON.stringify(hooksStatus()));
  } else {
    console.log('runtime:', installRuntime(path.join(__dirname, '..')));
    console.log('hooks:', installHooks().join('; ') || 'already installed');
    console.log('/handoff command:', installCommand() ? 'written' : 'unchanged');
    console.log('claude-multi skill:', installSkill(path.join(__dirname, '..')) ? 'written' : 'unchanged');
  }
}
