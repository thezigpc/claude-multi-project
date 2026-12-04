const vscode = require('vscode');
const path = require('path');
const store = require('./store');
const sessionsLib = require('./core/sessions');
const archive = require('./core/archive');
const install = require('./core/install');

const CLAUDE_EXT_ID = 'anthropic.claude-code';
const CLAUDE_OPEN_CMD = 'claude-vscode.editor.open'; // always an editor tab
const CLAUDE_FOCUS_CMD = 'claude-vscode.focus';
const CLAUDE_VIEWTYPE = 'claudeVSCodePanel';
const POLL_MS = 3000;

const windowId = String(process.pid); // one extension host per window
const startedAt = Date.now();
let claudeStatus = 'idle'; // idle | opening | open | failed | missing
let ensuring = null;
let log;

// ---------- helpers ----------

function folders() {
  return (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
}

function claudeTabCount() {
  let n = 0;
  for (const g of vscode.window.tabGroups.all) {
    for (const t of g.tabs) {
      if (t.input instanceof vscode.TabInputWebview && t.input.viewType.includes(CLAUDE_VIEWTYPE)) n++;
    }
  }
  return n;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(400);
  }
  return cond();
}

function info(msg) { log.appendLine(`[${new Date().toLocaleTimeString()}] ${msg}`); }

// ---------- opening Claude ----------

// Make sure a Claude tab is open in this window. If one is already open and
// `focus` is set, just focus it. Retries because the Claude extension can be
// slow to register its commands right after startup.
function ensureClaude(reason, focus = false) {
  if (ensuring) return ensuring;
  ensuring = (async () => {
    try {
      const ext = vscode.extensions.getExtension(CLAUDE_EXT_ID);
      if (!ext) {
        claudeStatus = 'missing';
        info('Claude Code extension is not installed.');
        vscode.window.showWarningMessage('Claude Multi: the Claude Code extension is not installed.');
        return false;
      }
      if (!ext.isActive) {
        try { await ext.activate(); } catch (e) { info(`Activating Claude failed: ${e.message}`); }
      }
      if (claudeTabCount() > 0) {
        claudeStatus = 'open';
        info(`${reason}: Claude tab already open.`);
        if (focus) await vscode.commands.executeCommand(CLAUDE_FOCUS_CMD).then(undefined, () => {});
        return true;
      }
      claudeStatus = 'opening';
      for (let attempt = 1; attempt <= 4; attempt++) {
        info(`${reason}: opening Claude (attempt ${attempt}).`);
        try {
          await vscode.commands.executeCommand(CLAUDE_OPEN_CMD);
        } catch (e) {
          info(`  ${CLAUDE_OPEN_CMD} failed: ${e.message}`);
        }
        if (await waitFor(() => claudeTabCount() > 0, 6000)) {
          claudeStatus = 'open';
          info('  Claude tab is open.');
          return true;
        }
        await sleep(1500 * attempt);
      }
      claudeStatus = 'failed';
      const pick = await vscode.window.showWarningMessage(
        'Claude Multi: Claude Code did not open in this window.', 'Retry', 'Show Log');
      if (pick === 'Retry') { ensuring = null; return ensureClaude('retry'); }
      if (pick === 'Show Log') log.show();
      return false;
    } finally {
      ensuring = null;
      heartbeat();
    }
  })();
  return ensuring;
}

// ---------- heartbeat + requests ----------

function heartbeat() {
  const fs = folders();
  const cfg = store.readConfig();
  const tabs = claudeTabCount();
  if (tabs > 0 && claudeStatus !== 'opening') claudeStatus = 'open';
  if (tabs === 0 && claudeStatus === 'open') claudeStatus = 'idle';
  try {
    store.writeHeartbeat({
      id: windowId,
      pid: process.pid,
      version: extVersion,
      name: vscode.workspace.name || '(no folder)',
      folders: fs,
      claudeTabs: tabs,
      claudeStatus,
      autoOpen: fs.some((f) => store.isAuto(cfg, f)),
      startedAt,
      updated: Date.now()
    });
  } catch (e) { info(`Heartbeat write failed: ${e.message}`); }
}

function checkRequests() {
  const req = store.takeRequest(folders());
  if (!req) return;
  if (req.action === 'openClaude') ensureClaude('request', true);
  else if (req.action === 'newSession') startNewSession(req);
  else if (req.action === 'startBuilder' && builders) builders.start(req.id);
  else if (req.action === 'closeBuilder' && builders) builders.close(req);
  else if (req.action === 'builderMessage' && builders) builders.message(req);
  else if (req.action === 'reloadWindow') {
    // Lets a script reload this window, e.g. to load a newly installed version.
    info('Reload requested by file.');
    setTimeout(() => vscode.commands.executeCommand('workbench.action.reloadWindow'), 500);
    return;
  }
  setTimeout(checkRequests, 200); // more may be queued
}

let builders = null; // set in activate
let extVersion = '';

// Open a brand-new Claude tab with a first prompt (used for the session that takes
// over after a handoff). The hook names it from the reserved name on its first reply.
async function startNewSession(req) {
  try {
    const ext = vscode.extensions.getExtension(CLAUDE_EXT_ID);
    if (ext && !ext.isActive) await ext.activate();
    info(`Starting new session${req.name ? ` "${req.name}"` : ''}.`);
    await vscode.commands.executeCommand(CLAUDE_OPEN_CMD, undefined, req.prompt);
    vscode.window.showInformationMessage(`Claude Multi: started ${req.name ? `"${req.name}"` : 'a new session'} from a handoff. The old tab is still open.`);
  } catch (e) {
    info(`Starting new session failed: ${e.message}`);
    const pick = await vscode.window.showWarningMessage(
      'Claude Multi: could not start the replacement session. Its first prompt can be copied instead.', 'Copy Prompt');
    if (pick === 'Copy Prompt') await vscode.env.clipboard.writeText(req.prompt || '');
  }
}

// ---------- sessions of this project ----------

const metaCache = new Map(); // file -> { key, meta }

function projectSessions(folder) {
  const dir = sessionsLib.projectStoreFor(folder);
  if (!dir) return [];
  const fs = require('fs');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { return []; }
  const out = [];
  for (const f of files) {
    const file = path.join(dir, f);
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    const key = `${st.size}:${st.mtimeMs}`;
    let c = metaCache.get(file);
    if (!c || c.key !== key) { c = { key, meta: sessionsLib.readSessionMeta(file) }; metaCache.set(file, c); }
    if (c.meta.turns || c.meta.contextTokens) out.push(c.meta);
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m ago`;
  if (m < 60 * 24) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
}

class SessionItem extends vscode.TreeItem {
  constructor(meta, cfg) {
    super(meta.displayName, vscode.TreeItemCollapsibleState.None);
    this.meta = meta;
    const win = store.contextWindowFor(cfg, meta.model);
    const pct = Math.round((meta.contextTokens / win) * 100);
    this.pct = pct;
    const st = store.readSessionState(meta.sessionId);
    const handed = st && st.handoff && st.handoff.status === 'done';
    this.description = `${meta.modelLabel} · ${pct}% · ${ago(meta.mtimeMs)}${handed ? ' · handed off' : ''}`;
    this.tooltip = `${meta.displayName}\n${meta.model || ''}\nContext: ${meta.contextTokens.toLocaleString()} of ${win.toLocaleString()} tokens (${pct}%)\nPrompts: ${meta.turns}\nStarted: ${meta.firstTs || ''}\nSession: ${meta.sessionId}`;
    this.contextValue = meta.title ? 'session;named;' : 'session;unnamed;';
    const threshold = Number(cfg.handoff.thresholdPct) || 70;
    this.iconPath = handed ? new vscode.ThemeIcon('archive')
      : pct >= threshold ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'))
        : new vscode.ThemeIcon(meta.title ? 'comment-discussion' : 'comment');
  }
}

class SessionsProvider {
  constructor(state) { this.state = state; this._e = new vscode.EventEmitter(); this.onDidChangeTreeData = this._e.event; }
  refresh() { this._e.fire(); }
  getTreeItem(i) { return i; }
  getChildren() {
    const fs = folders();
    if (!fs.length) return [];
    return projectSessions(fs[0]).map((m) => new SessionItem(m, this.state.cfg));
  }
}

// ---------- tree views ----------

class ProjectItem extends vscode.TreeItem {
  constructor(p, kind, state, groupName) {
    super(p.name, vscode.TreeItemCollapsibleState.None);
    this.projectPath = p.path;
    this.groupName = groupName;
    const win = state.windowFor(p.path);
    const auto = store.isAuto(state.cfg, p.path);
    const parts = [];
    if (win) parts.push(win.claudeTabs > 0 ? 'open · Claude ✓' : `open · Claude ${win.claudeStatus === 'opening' ? '…' : '✗'}`);
    const handoffOn = store.isHandoffProject(state.cfg, p.path);
    const label = store.labelFor(state.cfg, p.path);
    if (auto) parts.push('★ auto');
    if (handoffOn) parts.push('⇄ handoff');
    if (label !== p.name) parts.push(`“${label}”`);
    if (p.missing) parts.push('missing');
    this.description = parts.join('  ');
    this.tooltip = `${p.path}\n${win ? `Window open, ${win.claudeTabs} Claude tab(s)` : 'Not open'}\nAuto-open Claude: ${auto ? 'on' : 'off'}\nAutomatic handoff: ${handoffOn ? 'on' : 'off'}\nSession name prefix: ${label}`;
    this.contextValue = `${kind};${win ? 'open' : 'closed'};${auto ? 'auto-on' : 'auto-off'};${handoffOn ? 'handoff-on' : 'handoff-off'};`;
    this.iconPath = p.missing
      ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'))
      : win
        ? new vscode.ThemeIcon(win.claudeTabs > 0 ? 'pass-filled' : 'window',
          new vscode.ThemeColor(win.claudeTabs > 0 ? 'charts.green' : 'charts.yellow'))
        : new vscode.ThemeIcon(auto ? 'star-full' : 'folder');
    this.command = { command: 'claudeMulti.openProject', title: 'Open', arguments: [this] };
  }
}

class GroupItem extends vscode.TreeItem {
  constructor(name, members, state) {
    super(name, vscode.TreeItemCollapsibleState.Collapsed);
    this.groupName = name;
    this.members = members;
    const open = members.filter((m) => state.windowFor(m)).length;
    this.description = `${open}/${members.length} open`;
    this.contextValue = 'group';
    this.iconPath = new vscode.ThemeIcon('folder-library');
  }
}

class State {
  constructor() { this.reload(); }
  reload() {
    this.cfg = store.readConfig();
    this.windows = store.readHeartbeats();
    this.projects = store.discoverProjects(this.cfg);
  }
  windowFor(p) { return store.windowFor(this.windows, p); }
  signature() {
    return JSON.stringify(this.windows.map((w) => [w.id, w.folders, w.claudeTabs, w.claudeStatus]).sort());
  }
}

class ProjectsProvider {
  constructor(state) { this.state = state; this._e = new vscode.EventEmitter(); this.onDidChangeTreeData = this._e.event; }
  refresh() { this._e.fire(); }
  getTreeItem(i) { return i; }
  getChildren() {
    const s = this.state;
    const open = (p) => (s.windowFor(p.path) ? 0 : 1);
    return [...s.projects]
      .sort((a, b) => open(a) - open(b) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
      .map((p) => new ProjectItem(p, 'project', s));
  }
}

class GroupsProvider {
  constructor(state) { this.state = state; this._e = new vscode.EventEmitter(); this.onDidChangeTreeData = this._e.event; }
  refresh() { this._e.fire(); }
  getTreeItem(i) { return i; }
  getChildren(el) {
    const s = this.state;
    if (!el) {
      const names = Object.keys(s.cfg.groups).sort((a, b) => a.localeCompare(b));
      if (!names.length) return [];
      return names.map((n) => new GroupItem(n, s.cfg.groups[n] || [], s));
    }
    return el.members.map((m) => {
      const known = s.projects.find((p) => store.samePath(p.path, m)) || { name: path.basename(m), path: m };
      return new ProjectItem(known, 'member', s, el.groupName);
    });
  }
}

// ---------- dashboard ----------

let dashboard;

function dashboardData(state) {
  const cfg = state.cfg;
  const windows = state.windows
    .map((w) => ({
      name: w.name,
      path: (w.folders || [])[0] || '',
      folders: w.folders || [],
      claudeTabs: w.claudeTabs,
      claudeStatus: w.claudeStatus,
      auto: w.autoOpen,
      since: w.startedAt,
      thisWindow: w.id === windowId
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const closedAuto = cfg.autoOpen
    .filter((p) => !state.windowFor(p))
    .map((p) => ({ name: path.basename(p), path: p }));
  const groups = Object.entries(cfg.groups).map(([name, members]) => ({
    name,
    members: members.map((m) => {
      const w = state.windowFor(m);
      return { name: path.basename(m), path: m, open: !!w, claude: !!(w && w.claudeTabs > 0) };
    })
  }));
  const threshold = Number(cfg.handoff.thresholdPct) || 70;
  const sessions = store.readSessionStates()
    .filter((s) => s.updated && Date.now() - s.updated < 24 * 3600 * 1000 && !s.ended)
    .map((s) => ({
      name: s.name || s.id.slice(0, 8), model: s.model || '', project: path.basename(s.root || s.cwd || ''),
      pct: s.contextPct || 0, tokens: s.contextTokens || 0, updated: s.updated,
      handoff: (s.handoff && s.handoff.status) || 'none',
      auto: !!(s.cwd && store.isHandoffProject(cfg, s.cwd)), over: (s.contextPct || 0) >= threshold
    }))
    .sort((a, b) => b.pct - a.pct);
  return { windows, closedAuto, groups, sessions, threshold, builders: builders ? builders.summary() : null, backupRoot: cfg.backupRoot, now: Date.now(), configError: store.lastConfigError };
}

function showDashboard(ctx, state, actions) {
  if (dashboard) { dashboard.reveal(); return; }
  dashboard = vscode.window.createWebviewPanel('claudeMultiDashboard', 'Claude Projects', vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: false });
  dashboard.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'icon.svg');
  const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  dashboard.webview.html = dashboardHtml(nonce, dashboard.webview.cspSource);
  dashboard.webview.onDidReceiveMessage(async (m) => {
    try {
      if (m.cmd === 'focus') await actions.openProject(m.path, false);
      else if (m.cmd === 'claude') await actions.openProject(m.path, true);
      else if (m.cmd === 'auto') { store.setAuto(m.path, m.on); actions.refreshAll(); }
      else if (m.cmd === 'openGroup') await actions.openGroup(m.name);
      else if (m.cmd === 'viewBuilder' && builders) builders.openViewer(m.id);
      else if (m.cmd === 'stopBuilders') await vscode.commands.executeCommand('claudeMulti.stopAllBuilders');
      else if (m.cmd === 'autoApprove') await vscode.commands.executeCommand('claudeMulti.builderAutoApprove');
      else if (m.cmd === 'ready') postDashboard(state);
    } catch (e) { vscode.window.showErrorMessage(`Claude Multi: ${e.message}`); }
  });
  dashboard.onDidDispose(() => { dashboard = undefined; });
}

function postDashboard(state) {
  if (dashboard) dashboard.webview.postMessage(dashboardData(state));
}

function dashboardHtml(nonce, csp) {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 20px 24px; }
  h1 { font-size: 1.4em; font-weight: 600; margin: 18px 0 4px; }
  h2 { font-size: 1.05em; font-weight: 600; margin: 26px 0 8px; color: var(--vscode-descriptionForeground); text-transform: uppercase; letter-spacing: .04em; }
  .sub { color: var(--vscode-descriptionForeground); margin-bottom: 8px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,.2)); vertical-align: middle; }
  th { font-weight: 600; color: var(--vscode-descriptionForeground); font-size: .9em; }
  td.path { color: var(--vscode-descriptionForeground); font-size: .9em; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: .85em; }
  .ok { background: rgba(60,170,90,.18); color: var(--vscode-charts-green); }
  .warn { background: rgba(220,170,40,.18); color: var(--vscode-charts-yellow); }
  .bad { background: rgba(220,70,70,.18); color: var(--vscode-charts-red); }
  .muted { color: var(--vscode-descriptionForeground); }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 4px 10px; border-radius: 3px; cursor: pointer; margin-right: 4px; font: inherit; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button:hover { filter: brightness(1.15); }
  .group { margin: 10px 0 16px; }
  .group-head { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
  .group-head b { font-size: 1.05em; }
  .chip { display: inline-block; margin: 3px 6px 3px 0; padding: 3px 10px; border-radius: 12px; border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.3)); font-size: .9em; }
  .chip .dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 6px; background: var(--vscode-descriptionForeground); opacity: .5; }
  .chip .dot.open { background: var(--vscode-charts-yellow); opacity: 1; }
  .chip .dot.claude { background: var(--vscode-charts-green); opacity: 1; }
  .error { background: rgba(220,70,70,.15); padding: 8px 12px; border-radius: 4px; margin-top: 12px; }
  label { cursor: pointer; }
</style></head><body>
<h1>Claude Projects</h1>
<div class="sub" id="summary"></div>
<div id="err"></div>
<h2>Open windows</h2>
<table><thead><tr><th>Project</th><th>Claude</th><th>Auto-open</th><th>Open for</th><th></th></tr></thead><tbody id="windows"></tbody></table>
<h2>Sessions active in the last 24 hours</h2>
<div class="sub" id="sessnote"></div>
<table><thead><tr><th>Session</th><th>Project</th><th>Model</th><th>Context</th><th>Handoff</th><th>Last reply</th></tr></thead><tbody id="sessions"></tbody></table>
<h2>Builders</h2>
<div class="sub" id="buildnote"></div>
<div style="margin-bottom:8px"><button data-act="autoApprove">Auto-approve...</button><button data-act="stopBuilders">Stop all builders</button></div>
<table><thead><tr><th>Builder</th><th>Project</th><th>Job</th><th>Model / mode</th><th>Status</th><th>Report</th></tr></thead><tbody id="builders"></tbody></table>
<h2>Auto-open projects not running</h2>
<div id="closed"></div>
<h2>Groups</h2>
<div id="groups"></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ago = (t, now) => { const m = Math.round((now - t) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min' : Math.floor(m/60) + ' h ' + (m%60) + ' min'; };
function claudeCell(w) {
  if (w.claudeTabs > 0) return '<span class="pill ok">✓ ' + w.claudeTabs + ' tab' + (w.claudeTabs > 1 ? 's' : '') + '</span>';
  if (w.claudeStatus === 'opening') return '<span class="pill warn">opening…</span>';
  if (w.claudeStatus === 'failed') return '<span class="pill bad">failed</span>';
  if (w.claudeStatus === 'missing') return '<span class="pill bad">not installed</span>';
  return '<span class="pill warn">not open</span>';
}
function render(d) {
  const withClaude = d.windows.filter(w => w.claudeTabs > 0).length;
  document.getElementById('summary').textContent = d.windows.length + ' window(s) open · ' + withClaude + ' with Claude · ' + d.closedAuto.length + ' auto-open project(s) not running';
  document.getElementById('err').innerHTML = d.configError ? '<div class="error">' + esc(d.configError) + '</div>' : '';
  document.getElementById('windows').innerHTML = d.windows.length ? d.windows.map(w =>
    '<tr><td><b>' + esc(w.name) + '</b>' + (w.thisWindow ? ' <span class="muted">(this window)</span>' : '') + '<br><span class="muted">' + esc(w.folders.join(', ')) + '</span></td>' +
    '<td>' + claudeCell(w) + '</td>' +
    '<td>' + (w.path ? '<label><input type="checkbox" data-auto="' + esc(w.path) + '"' + (w.auto ? ' checked' : '') + '> auto</label>' : '') + '</td>' +
    '<td class="muted">' + ago(w.since, d.now) + '</td>' +
    '<td>' + (w.path ? '<button data-focus="' + esc(w.path) + '">Focus</button>' + (w.claudeTabs > 0 ? '' : '<button class="primary" data-claude="' + esc(w.path) + '">Open Claude</button>') : '') + '</td></tr>'
  ).join('') : '<tr><td colspan="5" class="muted">No windows reporting.</td></tr>';
  document.getElementById('sessnote').textContent = 'Automatic handoff starts at ' + d.threshold + '% in projects where it is on. Archives are copied to ' + (d.backupRoot || '(no backup folder)') + '.';
  const hand = (s) => s.handoff === 'done' ? '<span class="pill ok">handed off</span>' : s.handoff === 'requested' ? '<span class="pill warn">in progress</span>' : s.handoff === 'deferred' ? '<span class="pill warn">waiting on builders</span>' : s.auto ? '<span class="muted">automatic</span>' : s.over ? '<span class="pill warn">suggested: /handoff</span>' : '';
  document.getElementById('sessions').innerHTML = (d.sessions || []).length ? d.sessions.map(s =>
    '<tr><td><b>' + esc(s.name) + '</b></td><td>' + esc(s.project) + '</td><td>' + esc(s.model) + '</td>' +
    '<td><span class="pill ' + (s.over ? 'warn' : 'ok') + '">' + s.pct + '%</span> <span class="muted">' + Math.round(s.tokens / 1000) + 'k tokens</span></td>' +
    '<td>' + hand(s) + '</td><td class="muted">' + ago(s.updated, d.now) + '</td></tr>'
  ).join('') : '<tr><td colspan="6" class="muted">No sessions have reported yet. They appear after their next reply.</td></tr>';
  const b = d.builders;
  if (b) {
    const use = b.usage.known ? 'Usage: 5-hour ' + (b.usage.five === null ? '?' : Math.round(b.usage.five) + '%') + ', 7-day ' + (b.usage.seven === null ? '?' : Math.round(b.usage.seven) + '%') + '.' : 'Usage not known yet (it is reported by terminal sessions).';
    document.getElementById('buildnote').innerHTML = 'Auto-approve: <b>' + esc(b.autoApprove) + '</b>. ' +
      (b.autoOn && b.paused.length ? '<span class="pill warn">paused: ' + esc(b.paused.join('; ')) + '</span> ' : '') +
      (b.elevated ? '<span class="pill bad">VS Code is running as administrator and auto-approve was not given for that: every start asks</span> ' : '') + esc(use);
    const bst = (x) => x.status === 'running' ? '<span class="pill warn">working ' + ago(x.turnStartedAt || x.startedAt, d.now) + '</span>' + (x.approvedBy === 'auto' ? ' <span class="muted">auto-approved</span>' : '')
      : x.status === 'finished' ? '<span class="pill ok">finished, waiting</span>'
      : x.status === 'pending' ? '<span class="pill warn">waiting for your approval</span>'
      : x.status === 'refused' ? '<span class="pill bad">not started</span> <span class="muted">' + esc(x.reason) + '</span>'
      : x.status === 'failed' || x.status === 'interrupted' ? '<span class="pill bad">' + esc(x.status) + '</span> <span class="muted">' + esc(x.reason).slice(0, 120) + '</span>'
      : '<span class="muted">closed</span>';
    document.getElementById('builders').innerHTML = b.list.length ? b.list.map(x =>
      '<tr><td><b>' + esc(x.name) + '</b></td><td>' + esc(x.project) + '</td><td>' + esc(x.topic) + '</td><td>' + esc(x.model) + ' <span class="muted">' + esc(x.mode) + '</span></td><td>' + bst(x) + ' <span class="muted">$' + x.costUsd.toFixed(2) + '</span></td><td>' + (x.report ? '✓ ' : '') + (x.status === 'pending' || x.status === 'refused' ? '' : '<button data-view="' + esc(x.id) + '">View</button>') + '</td></tr>'
    ).join('') : '<tr><td colspan="6" class="muted">No builders in the last 24 hours.</td></tr>';
  }
  document.getElementById('closed').innerHTML = d.closedAuto.length ? '<table><tbody>' + d.closedAuto.map(p =>
    '<tr><td><b>' + esc(p.name) + '</b></td><td class="path">' + esc(p.path) + '</td><td><button class="primary" data-claude="' + esc(p.path) + '">Open with Claude</button></td></tr>').join('') + '</tbody></table>'
    : '<div class="muted">Every auto-open project is running.</div>';
  document.getElementById('groups').innerHTML = d.groups.length ? d.groups.map(g =>
    '<div class="group"><div class="group-head"><b>' + esc(g.name) + '</b><span class="muted">' + g.members.filter(m => m.open).length + '/' + g.members.length + ' open</span>' +
    '<button class="primary" data-group="' + esc(g.name) + '">Open group</button></div>' +
    g.members.map(m => '<span class="chip"><span class="dot ' + (m.claude ? 'claude' : m.open ? 'open' : '') + '"></span>' + esc(m.name) + '</span>').join('') + '</div>'
  ).join('') : '<div class="muted">No groups yet. Use “Save Open Windows as Group” or “Add to Group” in the Claude Projects sidebar.</div>';
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.focus) vscode.postMessage({ cmd: 'focus', path: b.dataset.focus });
  if (b.dataset.claude) vscode.postMessage({ cmd: 'claude', path: b.dataset.claude });
  if (b.dataset.group) vscode.postMessage({ cmd: 'openGroup', name: b.dataset.group });
  if (b.dataset.act) vscode.postMessage({ cmd: b.dataset.act });
  if (b.dataset.view) vscode.postMessage({ cmd: 'viewBuilder', id: b.dataset.view });
});
document.addEventListener('change', (e) => {
  const c = e.target; if (c.dataset && c.dataset.auto) vscode.postMessage({ cmd: 'auto', path: c.dataset.auto, on: c.checked });
});
window.addEventListener('message', (e) => render(e.data));
vscode.postMessage({ cmd: 'ready' });
</script></body></html>`;
}

// ---------- activation ----------

function activate(ctx) {
  log = vscode.window.createOutputChannel('Claude Multi');
  ctx.subscriptions.push(log);

  extVersion = ctx.extension.packageJSON.version;
  const state = new State();
  builders = require('./builders').create(ctx, info, () => { try { postDashboard(state); } catch { /* not open */ } });
  const projects = new ProjectsProvider(state);
  const groups = new GroupsProvider(state);
  const sessionsView = new SessionsProvider(state);
  ctx.subscriptions.push(
    vscode.window.registerTreeDataProvider('claudeMulti.projects', projects),
    vscode.window.registerTreeDataProvider('claudeMulti.sessions', sessionsView),
    vscode.window.registerTreeDataProvider('claudeMulti.groups', groups));

  // Keep the scripts that Claude's hooks call up to date, and say so if the hooks are missing.
  try {
    install.installRuntime(ctx.extensionPath);
    install.installCommand();
    install.installSkill(ctx.extensionPath);
    const hs = install.hooksStatus();
    if (hs.ok && !hs.statusLine) {
      // Hooks were accepted earlier; an update added the status line (usage for the builder failsafe).
      try { info(`Settings: ${install.installHooks().join('; ')}`); } catch (e) { info(`Status line install failed: ${e.message}`); }
    }
    if (!hs.ok) {
      info(`Claude hooks missing: ${hs.missing.join(', ')}${hs.error ? ` (${hs.error})` : ''}`);
      vscode.window.showWarningMessage(
        'Claude Multi: automatic archiving is off because its hooks are not in Claude\'s settings.', 'Install Hooks')
        .then((pick) => { if (pick === 'Install Hooks') vscode.commands.executeCommand('claudeMulti.installHooks'); });
    }
  } catch (e) { info(`Runtime install failed: ${e.message}`); }

  // VS Code settings -> shared config (only values the user has actually set).
  function syncSettings() {
    const c = vscode.workspace.getConfiguration('claudeMulti');
    const set = (key) => { const i = c.inspect(key); return i && i.globalValue !== undefined ? i.globalValue : undefined; };
    const backup = set('backupFolder'), th = set('handoff.thresholdPercent'), hard = set('handoff.hardLimitPercent'), tok = set('handoff.tokenLimit');
    if ([backup, th, hard, tok].every((v) => v === undefined)) return;
    try {
      store.updateConfig((cfg) => {
        if (backup !== undefined) cfg.backupRoot = String(backup);
        cfg.handoff = cfg.handoff || {};
        if (th !== undefined) cfg.handoff.thresholdPct = Number(th);
        if (hard !== undefined) cfg.handoff.hardPct = Number(hard);
        if (tok !== undefined) cfg.handoff.tokenLimit = Number(tok);
      });
    } catch (e) { info(`Settings sync failed: ${e.message}`); }
  }
  syncSettings();
  ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('claudeMulti')) { syncSettings(); refreshAll(); }
  }));

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'claudeMulti.toggleAutoOpenHere';
  ctx.subscriptions.push(status);

  function updateStatus() {
    const fs = folders();
    if (!fs.length) { status.hide(); return; }
    const on = fs.some((f) => store.isAuto(state.cfg, f));
    status.text = on ? '$(sparkle) Auto-Claude' : '$(circle-slash) Auto-Claude';
    status.tooltip = `Auto-open Claude for this project is ${on ? 'ON' : 'OFF'}. Click to turn it ${on ? 'off' : 'on'}.`;
    status.show();
  }

  function refreshAll() {
    state.reload();
    projects.refresh();
    groups.refresh();
    sessionsView.refresh();
    updateStatus();
    postDashboard(state);
  }

  async function openProject(p, withClaude) {
    if (withClaude) store.writeRequest(p);
    if (folders().some((f) => store.samePath(f, p))) {
      if (withClaude) checkRequests();
      return;
    }
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(p), { forceNewWindow: true });
  }

  async function pickGroup(placeHolder, allowNew) {
    const names = Object.keys(state.cfg.groups).sort();
    const items = names.map((n) => ({ label: n }));
    if (allowNew) items.push({ label: '$(add) New group...', isNew: true });
    if (!items.length) { vscode.window.showInformationMessage('No groups yet.'); return undefined; }
    const pick = await vscode.window.showQuickPick(items, { placeHolder });
    if (!pick) return undefined;
    if (pick.isNew) return askGroupName();
    return pick.label;
  }

  async function askGroupName(value) {
    const name = await vscode.window.showInputBox({
      prompt: 'Group name', value,
      validateInput: (v) => (v.trim() ? undefined : 'Enter a name')
    });
    return name && name.trim();
  }

  async function openGroup(name) {
    const members = state.cfg.groups[name] || [];
    if (!members.length) { vscode.window.showInformationMessage(`Group "${name}" is empty.`); return; }
    info(`Opening group "${name}" (${members.length} projects).`);
    for (const p of members) {
      await openProject(p, true);
      await sleep(800); // let each window start before the next one
    }
  }

  const pathOf = (item) => item && (item.projectPath || item.path);
  const cmd = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, async (...a) => {
    try { await fn(...a); } catch (e) { vscode.window.showErrorMessage(`Claude Multi: ${e.message}`); }
  }));

  cmd('claudeMulti.refresh', refreshAll);
  cmd('claudeMulti.showDashboard', () => { showDashboard(ctx, state, { openProject, openGroup, refreshAll }); postDashboard(state); });
  cmd('claudeMulti.editConfig', async () => {
    store.readConfig();
    await vscode.window.showTextDocument(vscode.Uri.file(store.CONFIG));
  });
  cmd('claudeMulti.addProjectFolder', async () => {
    const pick = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: true, openLabel: 'Add project' });
    if (!pick) return;
    store.updateConfig((c) => {
      for (const u of pick) if (!c.extraProjects.some((p) => store.samePath(p, u.fsPath))) c.extraProjects.push(u.fsPath);
    });
    refreshAll();
  });
  cmd('claudeMulti.openClaudeHere', () => ensureClaude('command', true));
  cmd('claudeMulti.toggleAutoOpenHere', () => {
    const fs = folders();
    if (!fs.length) return;
    const on = !fs.some((f) => store.isAuto(state.cfg, f));
    store.setAuto(fs[0], on);
    refreshAll();
    vscode.window.showInformationMessage(`Auto-open Claude ${on ? 'ON' : 'OFF'} for ${path.basename(fs[0])}.`);
    if (on && claudeTabCount() === 0) ensureClaude('auto-open turned on');
  });

  cmd('claudeMulti.openProject', (item) => openProject(pathOf(item), false));
  cmd('claudeMulti.openProjectWithClaude', (item) => openProject(pathOf(item), true));
  cmd('claudeMulti.openClaudeInProject', (item) => openProject(pathOf(item), true));
  cmd('claudeMulti.enableAutoOpen', (item) => { store.setAuto(pathOf(item), true); refreshAll(); });
  cmd('claudeMulti.disableAutoOpen', (item) => { store.setAuto(pathOf(item), false); refreshAll(); });
  cmd('claudeMulti.addToGroup', async (item) => {
    const p = pathOf(item);
    const name = await pickGroup(`Add ${path.basename(p)} to group`, true);
    if (!name) return;
    store.updateConfig((c) => {
      c.groups[name] = c.groups[name] || [];
      if (!c.groups[name].some((m) => store.samePath(m, p))) c.groups[name].push(p);
    });
    refreshAll();
  });
  cmd('claudeMulti.removeFromGroup', (item) => {
    store.updateConfig((c) => {
      c.groups[item.groupName] = (c.groups[item.groupName] || []).filter((m) => !store.samePath(m, item.projectPath));
    });
    refreshAll();
  });
  cmd('claudeMulti.openGroup', async (item) => {
    const name = item && item.groupName ? item.groupName : await pickGroup('Open which group?', false);
    if (name) await openGroup(name);
  });
  cmd('claudeMulti.newGroup', async () => {
    const name = await askGroupName();
    if (!name) return;
    store.updateConfig((c) => { c.groups[name] = c.groups[name] || []; });
    refreshAll();
  });
  cmd('claudeMulti.saveOpenWindowsAsGroup', async () => {
    state.reload();
    const open = [...new Set(state.windows.flatMap((w) => w.folders || []))];
    if (!open.length) { vscode.window.showInformationMessage('No project windows are open.'); return; }
    const picks = await vscode.window.showQuickPick(
      open.map((p) => ({ label: path.basename(p), description: p, picked: true })),
      { canPickMany: true, placeHolder: 'Projects to include' });
    if (!picks || !picks.length) return;
    const name = await askGroupName();
    if (!name) return;
    store.updateConfig((c) => { c.groups[name] = picks.map((x) => x.description); });
    refreshAll();
  });
  cmd('claudeMulti.deleteGroup', async (item) => {
    const ok = await vscode.window.showWarningMessage(`Delete group "${item.groupName}"? (Projects are not touched.)`, { modal: true }, 'Delete');
    if (ok !== 'Delete') return;
    store.updateConfig((c) => { delete c.groups[item.groupName]; });
    refreshAll();
  });

  // ----- sessions, names, handoff, backup -----

  cmd('claudeMulti.renameSession', async (item) => {
    if (!item || !item.meta) return;
    const m = item.meta;
    const label = store.labelFor(state.cfg, folders()[0] || m.cwd || '');
    const name = await vscode.window.showInputBox({
      prompt: `Rename session (prefix for this project: ${label})`,
      value: m.title || `${label}-${m.modelLabel}`,
      validateInput: (v) => (v.trim() ? undefined : 'Enter a name')
    });
    if (!name || name.trim() === m.title) return;
    sessionsLib.appendTitle(m.file, name.trim());
    metaCache.delete(m.file);
    refreshAll();
    if (Date.now() - m.mtimeMs < 5 * 60 * 1000) {
      vscode.window.showInformationMessage(
        `Renamed to "${name.trim()}". This session looks active: if its tab still shows the old name, type /rename ${name.trim()} in it.`);
    }
  });
  cmd('claudeMulti.openSession', async (item) => {
    if (item && item.meta) await vscode.commands.executeCommand(CLAUDE_OPEN_CMD, item.meta.sessionId);
  });
  cmd('claudeMulti.openSessionTranscript', async (item) => {
    if (!item || !item.meta) return;
    const res = archive.archiveSession({ transcriptPath: item.meta.file, cwd: folders()[0] });
    if (!res) { vscode.window.showInformationMessage('This session is not archived (empty, or in a temporary folder).'); return; }
    await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(path.join(res.dir, 'transcript.md')));
  });
  cmd('claudeMulti.openLedger', async () => {
    const f = folders()[0];
    if (!f) return;
    const file = path.join(archive.projectRootFor(f), archive.ARCHIVE_DIR, 'INDEX.md');
    if (!require('fs').existsSync(file)) { vscode.window.showInformationMessage('No ledger yet. It is created the first time a Claude session in this project finishes a reply.'); return; }
    await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(file));
  });
  cmd('claudeMulti.setLabel', async (item) => {
    const p = pathOf(item) || folders()[0];
    if (!p) return;
    const current = store.labelFor(state.cfg, p);
    const label = await vscode.window.showInputBox({
      prompt: `Session name prefix for ${path.basename(p)} (new sessions are named Prefix-Model-date). Leave empty to use the folder name.`,
      value: current
    });
    if (label === undefined) return;
    store.setLabel(p, label.trim() === path.basename(p) ? '' : label.trim());
    refreshAll();
  });
  cmd('claudeMulti.enableHandoff', (item) => { store.setHandoffProject(pathOf(item) || folders()[0], true); refreshAll(); });
  cmd('claudeMulti.disableHandoff', (item) => { store.setHandoffProject(pathOf(item) || folders()[0], false); refreshAll(); });
  cmd('claudeMulti.chooseBackupFolder', async () => {
    const pick = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Use as backup folder',
      defaultUri: vscode.Uri.file(state.cfg.backupRoot || 'C:\\')
    });
    if (!pick) return;
    await vscode.workspace.getConfiguration('claudeMulti').update('backupFolder', pick[0].fsPath, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(`Claude Multi: archives and memory are now copied to ${pick[0].fsPath}.`);
  });
  cmd('claudeMulti.backupNow', async () => {
    const cfg = store.readConfig();
    let n = 0;
    for (const p of store.discoverProjects(cfg)) {
      const root = archive.projectRootFor(p.path);
      const has = require('fs').existsSync(path.join(root, archive.ARCHIVE_DIR)) || sessionsLib.memoryDirFor(root);
      if (has && archive.backupProject(cfg, root, store.labelFor(cfg, root))) n++;
    }
    vscode.window.showInformationMessage(`Claude Multi: copied archives and memory for ${n} project(s) to ${cfg.backupRoot}.`);
  });
  cmd('claudeMulti.installHooks', async () => {
    install.installRuntime(ctx.extensionPath);
    const changes = install.installHooks();
    install.installCommand();
    vscode.window.showInformationMessage(changes.length
      ? `Claude Multi: ${changes.join('; ')}. New Claude sessions pick this up; open ones may need a restart.`
      : 'Claude Multi: hooks are already installed.');
  });

  cmd('claudeMulti.builderAutoApprove', () => builders.chooseAutoApprove());
  cmd('claudeMulti.showBuilder', async () => {
    const list = builders.summary().list;
    if (!list.length) { vscode.window.showInformationMessage('No builders in the last 24 hours.'); return; }
    const pick = await vscode.window.showQuickPick(
      list.map((b) => ({ label: b.name, description: `${b.status} · ${b.project} · ${b.topic}`, id: b.id })), { placeHolder: 'Which builder?' });
    if (pick) builders.openViewer(pick.id);
  });

  // Take a session out of the project's list. Its archive copy and ledger entry stay,
  // and the original goes to a holding folder instead of being deleted.
  cmd('claudeMulti.removeSession', async (item) => {
    if (!item || !item.meta) {
      // Run from the command palette or the view's title bar: ask which session.
      const f = folders()[0];
      const list = f ? projectSessions(f) : [];
      if (!list.length) { vscode.window.showInformationMessage('No Claude sessions found for this folder.'); return; }
      const pick = await vscode.window.showQuickPick(
        list.map((s) => ({ label: s.displayName, description: `${s.modelLabel} · ${s.turns} prompts · last active ${ago(s.mtimeMs)}`, meta: s })),
        { placeHolder: 'Remove which session from this project?' });
      if (!pick) return;
      item = { meta: pick.meta };
    }
    const m = item.meta;
    const fsx = require('fs');
    if (Date.now() - m.mtimeMs < 2 * 60 * 1000) {
      vscode.window.showWarningMessage(`"${m.displayName}" was active in the last 2 minutes. Close its tab and wait a moment, then remove it.`);
      return;
    }
    const ok = await vscode.window.showWarningMessage(
      `Remove session "${m.displayName}" from this project?`,
      { modal: true, detail: 'It disappears from Claude\'s session list and can no longer be resumed from there. Its transcript stays in the project archive and ledger, and the original is moved to a holding folder (not deleted), so it can be put back.' },
      'Remove');
    if (ok !== 'Remove') return;
    try { archive.archiveSession({ transcriptPath: m.file, cwd: folders()[0] }); } catch (e) { info(`Archive before remove failed: ${e.message}`); }
    const holding = path.join(store.ROOT, 'removed-sessions', path.basename(path.dirname(m.file)));
    fsx.mkdirSync(holding, { recursive: true });
    fsx.renameSync(m.file, path.join(holding, path.basename(m.file)));
    const side = m.file.replace(/\.jsonl$/, ''); // folder Claude keeps beside some transcripts
    if (fsx.existsSync(side)) { try { fsx.renameSync(side, path.join(holding, path.basename(side))); } catch { /* in use: leave it */ } }
    metaCache.delete(m.file);
    refreshAll();
    vscode.window.showInformationMessage(`Removed "${m.displayName}". The original is in ${holding}.`);
  });
  cmd('claudeMulti.stopAllBuilders', async () => {
    const ok = await vscode.window.showWarningMessage(
      'Close every builder session in every VS Code window and turn auto-approve off?', { modal: true }, 'Stop All Builders');
    if (ok === 'Stop All Builders') await builders.stopAll();
  });

  // ----- updates from the GitHub repository -----
  // One check a day for the whole PC (shared stamp file), one prompt a day, and
  // only in the window you are looking at. Nothing installs without a click.

  const updater = require('./core/update');
  const pkg = ctx.extension.packageJSON;
  const repo = updater.repoFromPackage(pkg);
  const updateFile = path.join(store.ROOT, 'update.json');
  const DAY = 24 * 3600 * 1000;
  const CHECK_EVERY = 6 * 3600 * 1000;
  const readUpdate = () => { try { return store.readJson(updateFile); } catch { return {}; } };
  const saveUpdate = (patch) => { const u = { ...readUpdate(), ...patch }; store.writeJson(updateFile, u); return u; };
  let updating = false;

  async function installUpdate(rel) {
    if (updating) return;
    updating = true;
    try {
      if (!rel.assetUrl) throw new Error(`release ${rel.tag} has no ${updater.ASSET} file`);
      const dest = path.join(ctx.globalStorageUri.fsPath, `claude-multi-${rel.version}.vsix`);
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Claude Multi: installing ${rel.version}...` },
        async () => {
          await updater.download(rel.assetUrl, dest);
          await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(dest));
        });
      saveUpdate({ installed: rel.version, installedAt: Date.now() });
      info(`Installed ${rel.version}.`);
      const pick = await vscode.window.showInformationMessage(
        `Claude Multi ${rel.version} is installed. Reload each VS Code window to start using it.`, 'Reload This Window');
      if (pick === 'Reload This Window') await vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch (e) {
      info(`Update failed: ${e.message}`);
      const pick = await vscode.window.showErrorMessage(`Claude Multi: update failed (${e.message}).`, 'Open Release Page');
      if (pick === 'Open Release Page' && rel.pageUrl) vscode.env.openExternal(vscode.Uri.parse(rel.pageUrl));
    } finally { updating = false; }
  }

  async function offerUpdate(rel) {
    saveUpdate({ promptedAt: Date.now() });
    const pick = await vscode.window.showInformationMessage(
      `Claude Multi ${rel.version} is available (you have ${pkg.version}).`, 'Update', 'Release Notes', 'Skip This Version');
    if (pick === 'Update') await installUpdate(rel);
    else if (pick === 'Release Notes') { if (rel.pageUrl) vscode.env.openExternal(vscode.Uri.parse(rel.pageUrl)); saveUpdate({ promptedAt: 0 }); }
    else if (pick === 'Skip This Version') saveUpdate({ skipped: rel.version });
    else saveUpdate({ promptedAt: Date.now() - DAY + 3600e3 }); // ignored or timed out: ask again in an hour
    showUpdateBadge();
  }

  // Stays in the status bar while a newer release is waiting, so a missed prompt is not lost.
  const updateBadge = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  updateBadge.command = 'claudeMulti.checkForUpdates';
  ctx.subscriptions.push(updateBadge);
  function showUpdateBadge() {
    const u = readUpdate();
    const rel = u.latest;
    if (rel && updater.isNewer(rel.version, pkg.version) && u.skipped !== rel.version) {
      const installed = u.installed === rel.version;
      updateBadge.text = installed ? '$(sync) Claude Multi: reload to finish update' : `$(cloud-download) Claude Multi ${rel.version}`;
      updateBadge.tooltip = installed ? `Claude Multi ${rel.version} is installed. Reload this window to start using it.` : `Claude Multi ${rel.version} is available (you have ${pkg.version}). Click to update.`;
      updateBadge.command = installed ? 'workbench.action.reloadWindow' : 'claudeMulti.checkForUpdates';
      updateBadge.show();
    } else updateBadge.hide();
  }

  async function checkForUpdates(manual) {
    if (!repo) { if (manual) vscode.window.showWarningMessage('Claude Multi: no repository is set in package.json.'); return; }
    const enabled = vscode.workspace.getConfiguration('claudeMulti').get('checkForUpdates', true);
    if (!manual && !enabled) return;
    let u = readUpdate();
    if (manual || !u.checkedAt || Date.now() - u.checkedAt > CHECK_EVERY) {
      saveUpdate({ checkedAt: Date.now() }); // stamp first so other windows do not check too
      try {
        const rel = await updater.latestRelease(repo);
        u = saveUpdate({ latest: rel, error: null });
        info(`Update check: latest release is ${rel ? rel.version : 'none'}, installed ${pkg.version}.`);
      } catch (e) {
        u = saveUpdate({ error: e.message });
        info(`Update check failed: ${e.message}`);
        if (manual) vscode.window.showWarningMessage(`Claude Multi: could not check for updates (${e.message}).`);
        return;
      }
    }
    const rel = u.latest;
    const newer = rel && updater.isNewer(rel.version, pkg.version);
    showUpdateBadge();
    if (manual) {
      if (newer) await offerUpdate(rel);
      else vscode.window.showInformationMessage(`Claude Multi ${pkg.version} is up to date.`);
      return;
    }
    if (!newer || u.skipped === rel.version || u.installed === rel.version) return;
    if (!vscode.window.state.focused) return; // another tick, or another window, will ask
    if (u.promptedAt && Date.now() - u.promptedAt < DAY) return;
    await offerUpdate(rel);
  }

  cmd('claudeMulti.checkForUpdates', () => checkForUpdates(true));
  const updateTimer = setInterval(() => checkForUpdates(false).catch(() => {}), 10 * 60 * 1000);
  ctx.subscriptions.push({ dispose: () => clearInterval(updateTimer) });
  setTimeout(() => checkForUpdates(false).catch(() => {}), 45 * 1000);

  // Poll: heartbeat, pick up requests, refresh views when another window changes.
  let sessionTick = 0;
  let lastSig = '';
  let lastCfgMtime = 0;
  const tick = () => {
    heartbeat();
    checkRequests();
    let mtime = 0;
    try { mtime = require('fs').statSync(store.CONFIG).mtimeMs; } catch { /* ignore */ }
    state.windows = store.readHeartbeats();
    const sig = state.signature();
    if (sig !== lastSig || mtime !== lastCfgMtime) {
      lastSig = sig;
      lastCfgMtime = mtime;
      refreshAll();
    } else if (++sessionTick % 5 === 0) {
      sessionsView.refresh(); // context levels move while sessions work
      postDashboard(state);
    }
    if (sessionTick % 20 === 0) builders.checkLongRunning().catch(() => {});
  };
  const timer = setInterval(tick, POLL_MS);
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) });
  ctx.subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(() => heartbeat()));
  ctx.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => refreshAll()));

  refreshAll();
  heartbeat();

  // Startup: open Claude if this project is on the auto-open list or was asked for.
  const delay = Math.max(0, Number(state.cfg.startupDelaySeconds) || 0) * 1000;
  setTimeout(() => {
    const fs = folders();
    if (!fs.length) return;
    const req = store.takeRequest(fs);
    const auto = fs.some((f) => store.isAuto(store.readConfig(), f));
    info(`Startup in ${fs.join(', ')}: auto-open ${auto ? 'on' : 'off'}${req ? ', open request pending' : ''}.`);
    if (req && req.action === 'newSession') startNewSession(req);
    else if (auto || req) ensureClaude(auto ? 'auto-open' : 'request');
  }, delay);
}

function deactivate() {
  store.removeHeartbeat(windowId);
}

module.exports = { activate, deactivate };
