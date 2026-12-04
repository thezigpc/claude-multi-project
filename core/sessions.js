// Reading Claude Code session transcripts (~/.claude/projects/<project>/<id>.jsonl).
// Plain Node, no VS Code: used by the extension, the hooks and the cm.js helper.

const fs = require('fs');
const path = require('path');
const os = require('os');

const CLAUDE_PROJECTS = path.join(os.homedir(), '.claude', 'projects');

// Claude Code names a project's folder by replacing every non-alphanumeric
// character of the working directory with "-". Drive-letter case varies, so match loosely.
function encodeProjectDir(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

function projectStoreFor(cwd) {
  const want = encodeProjectDir(cwd).toLowerCase();
  let names = [];
  try { names = fs.readdirSync(CLAUDE_PROJECTS); } catch { return null; }
  const hit = names.find((n) => n.toLowerCase() === want);
  return hit ? path.join(CLAUDE_PROJECTS, hit) : null;
}

function memoryDirFor(cwd) {
  const store = projectStoreFor(cwd);
  return store ? path.join(store, 'memory') : null;
}

function parseLines(file) {
  const out = [];
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* partial line while the session writes */ }
  }
  return out;
}

function contextTokens(usage) {
  if (!usage) return 0;
  return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
}

// Short model label for names: claude-opus-5-5 -> Opus, claude-fable-5-2 -> Fable.
function modelLabel(model) {
  const m = /claude-([a-z]+)/i.exec(model || '');
  if (!m) return model ? String(model) : 'Claude';
  return m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
}

function readSessionMeta(file, entries) {
  const lines = entries || parseLines(file);
  const meta = {
    file,
    sessionId: path.basename(file, '.jsonl'),
    title: null, aiTitle: null, agentName: null,
    cwd: null, firstTs: null, lastTs: null,
    model: null, contextTokens: 0, turns: 0, sizeBytes: 0, mtimeMs: 0
  };
  try { const st = fs.statSync(file); meta.sizeBytes = st.size; meta.mtimeMs = st.mtimeMs; } catch { /* ignore */ }
  for (const l of lines) {
    if (l.type === 'custom-title' && l.customTitle) meta.title = l.customTitle;
    else if (l.type === 'ai-title' && l.aiTitle) meta.aiTitle = l.aiTitle;
    else if (l.type === 'agent-name' && l.agentName) meta.agentName = l.agentName;
    if (l.timestamp) { if (!meta.firstTs) meta.firstTs = l.timestamp; meta.lastTs = l.timestamp; }
    if (!meta.cwd && l.cwd) meta.cwd = l.cwd;
    if (l.isSidechain) continue;
    if (l.type === 'user' && l.message && !l.isMeta) {
      const t = textOf(l.message.content).trim();
      if (t && !(t.startsWith('<system-reminder>') && t.endsWith('</system-reminder>'))) meta.turns++;
    }
    if (l.type === 'assistant' && l.message && l.message.usage) {
      meta.model = l.message.model || meta.model;
      const t = contextTokens(l.message.usage);
      if (t > 0) meta.contextTokens = t;
    }
  }
  meta.displayName = meta.title || meta.agentName || meta.aiTitle || meta.sessionId.slice(0, 8);
  meta.modelLabel = modelLabel(meta.model);
  return meta;
}

function listSessions(cwd) {
  const store = projectStoreFor(cwd);
  if (!store) return [];
  let files = [];
  try { files = fs.readdirSync(store).filter((f) => f.endsWith('.jsonl')); } catch { return []; }
  return files.map((f) => readSessionMeta(path.join(store, f))).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// Same record Claude Code writes for /rename.
function appendTitle(file, title) {
  const sessionId = path.basename(file, '.jsonl');
  let prefix = '';
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size > 0) {
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, size - 1);
      if (b[0] !== 0x0a) prefix = '\n';
    }
    fs.closeSync(fd);
  } catch { /* new file */ }
  const rec = (t, k, v) => JSON.stringify({ type: t, [k]: v, sessionId }) + '\n';
  fs.appendFileSync(file, prefix + rec('custom-title', 'customTitle', title) + rec('agent-name', 'agentName', title), 'utf8');
}

// "2026-12-04 01:17" in this PC's local time.
function localStamp(ts) {
  const d = ts ? new Date(ts) : new Date();
  if (isNaN(d)) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c && c.type === 'text' && c.text).map((c) => c.text).join('\n\n');
}

function toolSummary(block) {
  const i = block.input || {};
  const hint = i.file_path || i.path || i.pattern || i.description || i.command || i.query || i.skill || i.to || '';
  return `> **${block.name}** ${String(hint).split('\n')[0].slice(0, 160)}`;
}

// A readable copy of the conversation: prompts, replies, and one line per tool call.
// Tool output and thinking are left out; the raw .jsonl beside it has everything.
function renderMarkdown(file, entries) {
  const lines = entries || parseLines(file);
  const meta = readSessionMeta(file, lines);
  const out = [
    `# ${meta.displayName}`,
    '',
    `- Session: \`${meta.sessionId}\``,
    `- Project: \`${meta.cwd || ''}\``,
    `- Started: ${localStamp(meta.firstTs)}`,
    `- Last activity: ${localStamp(meta.lastTs)}`,
    `- Model (latest): ${meta.model || ''}`,
    '',
    'Prompts, replies and one line per tool call. Tool output is in `transcript.jsonl`.',
    ''
  ];
  for (const l of lines) {
    if (l.isSidechain || !l.message) continue;
    const when = l.timestamp ? ` · ${localStamp(l.timestamp)}` : '';
    if (l.type === 'user') {
      if (l.isMeta) continue;
      const c = l.message.content;
      const text = textOf(c).trim();
      if (!text) continue; // tool results
      if (text.startsWith('<system-reminder>') && text.endsWith('</system-reminder>')) continue;
      out.push(`## User${when}`, '', text, '');
    } else if (l.type === 'assistant') {
      const c = Array.isArray(l.message.content) ? l.message.content : [];
      const parts = [];
      for (const b of c) {
        if (b.type === 'text' && b.text && b.text.trim()) parts.push(b.text.trim());
        else if (b.type === 'tool_use') parts.push(toolSummary(b));
      }
      if (!parts.length) continue;
      out.push(`## Claude${when}`, '', parts.join('\n\n'), '');
    }
  }
  return out.join('\n');
}

module.exports = {
  CLAUDE_PROJECTS, encodeProjectDir, projectStoreFor, memoryDirFor,
  parseLines, readSessionMeta, listSessions, appendTitle, renderMarkdown, modelLabel, localStamp
};
