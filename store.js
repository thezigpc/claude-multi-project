// Shared state for every VS Code window, kept in %USERPROFILE%\.claude-multi\
//   config.json        projects, auto-open list, groups (hand-editable)
//   windows\<pid>.json  heartbeat written by each open window
//   requests\<key>.json "open Claude" requests for a project, consumed by its window
// The PowerShell launcher (launcher\claude-multi.ps1) reads and writes the same files.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = process.env.CLAUDE_MULTI_HOME || path.join(os.homedir(), '.claude-multi');
const CONFIG = path.join(ROOT, 'config.json');
const WIN_DIR = path.join(ROOT, 'windows');
const REQ_DIR = path.join(ROOT, 'requests');

const HEARTBEAT_STALE_MS = 20000;
const REQUEST_MAX_AGE_MS = 3 * 60 * 1000;

const DEFAULT_CONFIG = {
  projectRoots: ['C:\\CodeProjects'],
  extraProjects: [],
  exclude: ['^_', '^\\.', '^New folder'],
  autoOpen: [],
  groups: {},
  startupDelaySeconds: 4,
  // Session-name prefix per project folder, e.g. { "C:\\CodeProjects\\MyProject": "MyProject" }.
  labels: {},
  // Every project's archive and memory are mirrored here for your own backup job.
  backupRoot: 'C:\\ClaudeArchives',
  handoff: {
    projects: [],               // folders where planners hand off automatically
    thresholdPct: 70,
    hardPct: 90,
    tokenLimit: 0,              // also hand off at this many tokens, whatever the percentage (0 = off)
    contextWindowTokens: 200000,
    modelContextWindows: {},    // e.g. { "fable": 1000000 } - key is matched inside the model id
    skipNamePattern: 'sonn?et|haiku|builder' // sessions with these names never auto-hand off
  },
  builders: {
    defaultModel: 'sonnet',
    defaultPermissionMode: 'acceptEdits',
    worktree: true,
    maxConcurrent: 3,
    maxStartsPer10Min: 5,
    fiveHourCeilingPct: 80,
    sevenDayCeilingPct: 90,
    longRunningMinutes: 90
  }
};

function ensureDirs() {
  for (const d of [ROOT, WIN_DIR, REQ_DIR]) fs.mkdirSync(d, { recursive: true });
}

function normalize(p) {
  let s = path.resolve(String(p)).replace(/[\\/]+$/, '');
  if (process.platform === 'win32') s = s.replace(/\//g, '\\').toLowerCase();
  return s;
}

function keyOf(p) {
  return crypto.createHash('sha1').update(normalize(p), 'utf8').digest('hex').slice(0, 12);
}

function samePath(a, b) {
  return normalize(a) === normalize(b);
}

function writeJson(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function readJson(file) {
  let text = fs.readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // BOM from PowerShell
  return JSON.parse(text);
}

let lastConfigError = null;

function readConfig() {
  ensureDirs();
  if (!fs.existsSync(CONFIG)) writeJson(CONFIG, DEFAULT_CONFIG);
  try {
    const cfg = { ...DEFAULT_CONFIG, ...readJson(CONFIG) };
    for (const k of ['projectRoots', 'extraProjects', 'exclude', 'autoOpen']) {
      if (!Array.isArray(cfg[k])) cfg[k] = [];
    }
    if (!cfg.groups || typeof cfg.groups !== 'object') cfg.groups = {};
    cfg.builders = { ...DEFAULT_CONFIG.builders, ...(cfg.builders || {}) };
    cfg.handoff = { ...DEFAULT_CONFIG.handoff, ...(cfg.handoff || {}) };
    if (!Array.isArray(cfg.handoff.projects)) cfg.handoff.projects = [];
    if (!cfg.labels || typeof cfg.labels !== 'object') cfg.labels = {};
    lastConfigError = null;
    return cfg;
  } catch (e) {
    // Never overwrite a file the user is halfway through editing.
    lastConfigError = `config.json could not be read: ${e.message}`;
    return { ...DEFAULT_CONFIG, _readOnly: true };
  }
}

function updateConfig(mutate) {
  const cfg = readConfig();
  if (cfg._readOnly) throw new Error(lastConfigError);
  mutate(cfg);
  writeJson(CONFIG, cfg);
  return cfg;
}

function isAuto(cfg, p) {
  return cfg.autoOpen.some((a) => samePath(a, p));
}

function setAuto(p, on) {
  return updateConfig((cfg) => {
    cfg.autoOpen = cfg.autoOpen.filter((a) => !samePath(a, p));
    if (on) cfg.autoOpen.push(p);
    cfg.autoOpen.sort((a, b) => a.localeCompare(b));
  });
}

// Every project the sidebar should show: subfolders of projectRoots, extraProjects,
// and anything named in autoOpen or a group (so nothing listed ever goes missing).
function discoverProjects(cfg) {
  const out = new Map();
  const add = (p, missing) => {
    const k = normalize(p);
    if (!out.has(k)) out.set(k, { name: path.basename(p) || p, path: p, missing: !!missing });
  };
  const excludes = cfg.exclude.map((r) => { try { return new RegExp(r, 'i'); } catch { return null; } }).filter(Boolean);
  for (const root of cfg.projectRoots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (excludes.some((r) => r.test(e.name))) continue;
      add(path.join(root, e.name));
    }
  }
  const listed = [...cfg.extraProjects, ...cfg.autoOpen, ...Object.values(cfg.groups).flat()];
  for (const p of listed) add(p, !fs.existsSync(p));
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

// The session-name prefix for a project: its configured label, else the folder name.
function labelFor(cfg, p) {
  for (const [k, v] of Object.entries(cfg.labels || {})) {
    if (v && samePath(k, p)) return String(v);
  }
  return path.basename(String(p).replace(/[\\/]+$/, '')) || 'Project';
}

function setLabel(p, label) {
  return updateConfig((cfg) => {
    for (const k of Object.keys(cfg.labels)) if (samePath(k, p)) delete cfg.labels[k];
    if (label) cfg.labels[p] = label;
  });
}

function isHandoffProject(cfg, p) {
  return cfg.handoff.projects.some((a) => samePath(a, p));
}

function setHandoffProject(p, on) {
  return updateConfig((cfg) => {
    cfg.handoff.projects = cfg.handoff.projects.filter((a) => !samePath(a, p));
    if (on) cfg.handoff.projects.push(p);
  });
}

function contextWindowFor(cfg, model) {
  const m = String(model || '').toLowerCase();
  for (const [k, v] of Object.entries(cfg.handoff.modelContextWindows || {})) {
    if (k && m.includes(k.toLowerCase()) && Number(v) > 0) return Number(v);
  }
  // Otherwise use the auto-compact window set for the model in Claude's own settings.
  const own = claudeModelWindows();
  let best = null;
  for (const [k, v] of Object.entries(own)) {
    if (m === k || m.startsWith(k)) { if (!best || k.length > best[0].length) best = [k, v]; }
  }
  if (best) return best[1];
  return Number(cfg.handoff.contextWindowTokens) || 200000;
}

let modelWindowsCache = null;
function claudeModelWindows() {
  if (modelWindowsCache) return modelWindowsCache;
  modelWindowsCache = {};
  try {
    const s = readJson(path.join(os.homedir(), '.claude', 'settings.json'));
    for (const [k, v] of Object.entries(s.modelSettings || {})) {
      if (v && Number(v.autoCompactWindow) > 0) modelWindowsCache[k.toLowerCase()] = Number(v.autoCompactWindow);
    }
  } catch { /* no settings */ }
  return modelWindowsCache;
}

// Per-session state written by the hooks: context level, name, handoff progress.
const SESS_DIR = path.join(ROOT, 'sessions');

function sessionStateFile(id) { return path.join(SESS_DIR, `${id}.json`); }

function readSessionState(id) {
  try { return readJson(sessionStateFile(id)); } catch { return null; }
}

function writeSessionState(id, state) {
  fs.mkdirSync(SESS_DIR, { recursive: true });
  writeJson(sessionStateFile(id), state);
}

function readSessionStates() {
  let files = [];
  try { files = fs.readdirSync(SESS_DIR).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files) { try { out.push(readJson(path.join(SESS_DIR, f))); } catch { /* skip */ } }
  return out;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function writeHeartbeat(hb) {
  ensureDirs();
  writeJson(path.join(WIN_DIR, `${hb.id}.json`), hb);
}

function removeHeartbeat(id) {
  try { fs.unlinkSync(path.join(WIN_DIR, `${id}.json`)); } catch { /* ignore */ }
}

function readHeartbeats() {
  ensureDirs();
  const now = Date.now();
  const live = [];
  for (const f of fs.readdirSync(WIN_DIR)) {
    if (!f.endsWith('.json')) continue;
    const file = path.join(WIN_DIR, f);
    let hb;
    try { hb = readJson(file); } catch { continue; }
    const fresh = now - (hb.updated || 0) < HEARTBEAT_STALE_MS;
    if (fresh && pidAlive(hb.pid)) live.push(hb);
    else if (!pidAlive(hb.pid) || now - (hb.updated || 0) > 5 * 60 * 1000) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  }
  return live;
}

function windowFor(heartbeats, p) {
  return heartbeats.find((hb) => (hb.folders || []).some((f) => samePath(f, p)));
}

function writeRequest(p, action = 'openClaude') {
  ensureDirs();
  writeJson(path.join(REQ_DIR, `${keyOf(p)}.json`), { action, path: p, at: Date.now() });
}

// A request that must not overwrite another one for the same folder (builder starts).
function queueRequest(p, req) {
  ensureDirs();
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  writeJson(path.join(REQ_DIR, `${keyOf(p)}.${id}.json`), { ...req, id, path: p, at: Date.now() });
  return id;
}

// Returns one pending request for any of these folders (and deletes it), or null.
// Files are <key>.json (latest wins) or <key>.<id>.json (queued).
function takeRequest(folders) {
  let names = [];
  try { names = fs.readdirSync(REQ_DIR).sort(); } catch { return null; }
  for (const p of folders) {
    const key = keyOf(p);
    for (const n of names) {
      if (n !== `${key}.json` && !(n.startsWith(`${key}.`) && n.endsWith('.json'))) continue;
      const file = path.join(REQ_DIR, n);
      let req = null;
      try { req = readJson(file); } catch { /* corrupt: drop it */ }
      try { fs.unlinkSync(file); } catch { continue; } // another window took it
      const maxAge = req && req.ttlMs ? req.ttlMs : REQUEST_MAX_AGE_MS;
      if (req && Date.now() - (req.at || 0) < maxAge) return req;
    }
  }
  return null;
}

// Builder sessions the extension started: one record each.
const BUILD_DIR = path.join(ROOT, 'builders');

function builderFile(id) { return path.join(BUILD_DIR, `${id}.json`); }

function writeBuilder(b) {
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  writeJson(builderFile(b.id), b);
}

function readBuilder(id) {
  try { return readJson(builderFile(id)); } catch { return null; }
}

function readBuilders() {
  let files = [];
  try { files = fs.readdirSync(BUILD_DIR).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files) { try { out.push(readJson(path.join(BUILD_DIR, f))); } catch { /* skip */ } }
  return out.sort((a, b) => (b.requestedAt || 0) - (a.requestedAt || 0));
}

// Plan usage saved by the status line script, or null when unknown or stale.
function readUsage() {
  try {
    const u = readJson(path.join(ROOT, 'usage.json'));
    if (!u.updated || Date.now() - u.updated > 30 * 60 * 1000) return null;
    return u;
  } catch { return null; }
}

module.exports = {
  ROOT, CONFIG, DEFAULT_CONFIG,
  readJson, writeJson, pidAlive, ensureDirs,
  labelFor, setLabel, isHandoffProject, setHandoffProject, contextWindowFor,
  readSessionState, writeSessionState, readSessionStates,
  normalize, keyOf, samePath,
  readConfig, updateConfig, isAuto, setAuto, discoverProjects,
  writeHeartbeat, removeHeartbeat, readHeartbeats, windowFor,
  writeRequest, queueRequest, takeRequest,
  writeBuilder, readBuilder, readBuilders, readUsage,
  get lastConfigError() { return lastConfigError; }
};
