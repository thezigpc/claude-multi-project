// Copies a session's transcript into <project>\.claude-archive, keeps the ledger
// index up to date, and mirrors the archive and project memory to the backup folder.
// No tokens are spent: this is file copying plus a script-made readable transcript.

const fs = require('fs');
const path = require('path');
const os = require('os');
const store = require('../store');
const sessions = require('./sessions');

const ARCHIVE_DIR = '.claude-archive';

function isUnder(child, parent) {
  const c = store.normalize(child), p = store.normalize(parent);
  return c === p || c.startsWith(p + path.sep);
}

// Scratch folders, temp folders and Claude's own folders are not projects.
function shouldArchive(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return false;
  const skip = [os.tmpdir(), path.join(os.homedir(), '.claude'), path.join(os.homedir(), '.claude-multi')];
  if (process.env.APPDATA) skip.push(process.env.APPDATA);
  if (process.env.LOCALAPPDATA) skip.push(process.env.LOCALAPPDATA);
  if (skip.some((s) => isUnder(cwd, s))) return false;
  return store.normalize(cwd) !== store.normalize(os.homedir());
}

// The repo root (nearest folder holding .git), else the folder itself.
function projectRootFor(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    const git = path.join(dir, '.git');
    if (fs.existsSync(git)) {
      // In a git worktree, .git is a file pointing into the main repository:
      // "gitdir: <main>/.git/worktrees/<name>". Archive in the main repository,
      // so nothing is lost when the worktree is removed.
      try {
        if (fs.statSync(git).isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(git, 'utf8'));
          const i = m ? m[1].trim().replace(/\\/g, '/').lastIndexOf('/.git/worktrees/') : -1;
          if (i > 0) return path.resolve(m[1].trim().replace(/\\/g, '/').slice(0, i));
        }
      } catch { /* fall through */ }
      return dir;
    }
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(cwd);
    dir = up;
  }
}

function slug(s) {
  return String(s || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 50) || 'session';
}

// Keep the archive out of git without touching any committed file.
function ensureGitExclude(root) {
  try {
    const gitDir = path.join(root, '.git');
    if (!fs.statSync(gitDir).isDirectory()) return;
    const file = path.join(gitDir, 'info', 'exclude');
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { /* none yet */ }
    if (text.split(/\r?\n/).some((l) => l.trim() === `${ARCHIVE_DIR}/` || l.trim() === ARCHIVE_DIR)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text + (text && !text.endsWith('\n') ? '\n' : '') + `# Claude session archive (added by Claude Multi-Project)\n${ARCHIVE_DIR}/\n`);
  } catch { /* not a git repo */ }
}

function writeIfChanged(file, text) {
  try { if (fs.readFileSync(file, 'utf8') === text) return; } catch { /* new */ }
  fs.writeFileSync(file, text, 'utf8');
}

function readIndex(adir) {
  try { return store.readJson(path.join(adir, 'index.json')); } catch { return { sessions: {}, jobs: {} }; }
}

function renderIndex(adir, index, label) {
  const rows = Object.values(index.sessions || {}).sort((a, b) => String(b.lastActivity).localeCompare(String(a.lastActivity)));
  const d = (t) => sessions.localStamp(t);
  const out = [
    `# ${label} - Claude session ledger`,
    '',
    'Every Claude session in this project, newest first. Updated automatically.',
    'Each folder holds `transcript.md` (readable), `transcript.jsonl` (complete) and, after a handoff, `handoff.md`.',
    '',
    '| Last activity | Session | Model | Prompts | Handoff | Folder |',
    '|---|---|---|---|---|---|'
  ];
  for (const r of rows) {
    const handoff = r.handoff ? `[handoff](sessions/${r.folder}/handoff.md)` : '';
    out.push(`| ${d(r.lastActivity)} | ${String(r.name).replace(/\|/g, '/')} | ${r.model || ''} | ${r.turns || 0} | ${handoff} | [${r.folder}](sessions/${r.folder}/transcript.md) |`);
  }
  const jobs = Object.values(index.jobs || {});
  if (jobs.length) {
    out.push('', '## Jobs', '', '| Created | Job | Status | Folder |', '|---|---|---|---|');
    for (const j of jobs.sort((a, b) => String(b.created).localeCompare(String(a.created)))) {
      out.push(`| ${d(j.created)} | ${j.topic} | ${j.status || ''} | [${j.folder}](jobs/${j.folder}/handoff.md) |`);
    }
  }
  writeIfChanged(path.join(adir, 'INDEX.md'), out.join('\n') + '\n');
}

// Copy files that are new or changed. Nothing is ever deleted from the backup.
function mirror(src, dest) {
  let entries;
  try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch { return; }
  fs.mkdirSync(dest, { recursive: true });
  for (const e of entries) {
    const s = path.join(src, e.name), d = path.join(dest, e.name);
    if (e.isDirectory()) { mirror(s, d); continue; }
    if (!e.isFile()) continue;
    try {
      const a = fs.statSync(s);
      let b = null;
      try { b = fs.statSync(d); } catch { /* new */ }
      if (b && b.size === a.size && Math.abs(b.mtimeMs - a.mtimeMs) < 2000) continue;
      fs.copyFileSync(s, d);
      fs.utimesSync(d, a.atime, a.mtime);
    } catch { /* locked or gone: next run picks it up */ }
  }
}

function backupProject(cfg, root, label) {
  if (!cfg.backupRoot) return null;
  const dest = path.join(cfg.backupRoot, slug(label));
  try {
    mirror(path.join(root, ARCHIVE_DIR), path.join(dest, 'archive'));
    const mem = sessions.memoryDirFor(root);
    if (mem) mirror(mem, path.join(dest, 'memory'));
    return dest;
  } catch { return null; }
}

function sessionFolder(adir, meta) {
  const id8 = meta.sessionId.slice(0, 8);
  const date = sessions.localStamp(meta.firstTs).slice(0, 10);
  const want = `${date}_${slug(meta.displayName)}_${id8}`;
  const base = path.join(adir, 'sessions');
  fs.mkdirSync(base, { recursive: true });
  const existing = fs.readdirSync(base).find((n) => n.endsWith(`_${id8}`));
  if (existing && existing !== want) {
    try { fs.renameSync(path.join(base, existing), path.join(base, want)); return { name: want, renamedFrom: existing }; }
    catch { return { name: existing }; }
  }
  return { name: want };
}

// Where a session's archive folder is (creating it), without copying anything.
function locate(cwd, meta) {
  const root = projectRootFor(cwd);
  const adir = path.join(root, ARCHIVE_DIR);
  const folder = sessionFolder(adir, meta);
  const dir = path.join(adir, 'sessions', folder.name);
  fs.mkdirSync(dir, { recursive: true });
  return { root, adir, dir, folder };
}

function archiveSession({ transcriptPath, cwd }) {
  const entries = sessions.parseLines(transcriptPath);
  const meta = sessions.readSessionMeta(transcriptPath, entries);
  const where = meta.cwd || cwd;
  if (!shouldArchive(where)) return null;
  if (!meta.turns && !meta.contextTokens) return null; // nothing said yet

  const cfg = store.readConfig();
  const { root, adir, dir, folder } = locate(where, meta);
  const label = store.labelFor(cfg, root);
  ensureGitExclude(root);

  fs.copyFileSync(transcriptPath, path.join(dir, 'transcript.jsonl'));
  writeIfChanged(path.join(dir, 'transcript.md'), sessions.renderMarkdown(transcriptPath, entries));

  const windowTokens = store.contextWindowFor(cfg, meta.model);
  const contextPct = Math.round((meta.contextTokens / windowTokens) * 100);
  const index = readIndex(adir);
  index.sessions = index.sessions || {};
  index.sessions[meta.sessionId] = {
    id: meta.sessionId, folder: folder.name, name: meta.displayName, model: meta.modelLabel,
    started: meta.firstTs, lastActivity: meta.lastTs, turns: meta.turns, contextPct,
    handoff: fs.existsSync(path.join(dir, 'handoff.md'))
  };
  store.writeJson(path.join(adir, 'index.json'), index);
  renderIndex(adir, index, label);

  if (folder.renamedFrom && cfg.backupRoot) {
    const b = path.join(cfg.backupRoot, slug(label), 'archive', 'sessions');
    try { fs.renameSync(path.join(b, folder.renamedFrom), path.join(b, folder.name)); } catch { /* not there */ }
  }
  const backup = backupProject(cfg, root, label);
  return { root, adir, dir, meta, label, contextPct, windowTokens, backup, cfg };
}

module.exports = { ARCHIVE_DIR, archiveSession, backupProject, projectRootFor, shouldArchive, locate, readIndex, renderIndex, slug, ensureGitExclude };
