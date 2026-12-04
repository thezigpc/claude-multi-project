// Builder sessions: throwaway Claude sessions a planner asks for, one per job.
// Each runs headless (no chat tab, no terminal): this extension starts Claude Code
// in its non-interactive mode, records what it does, and shows it in a viewer panel.
// Nothing starts without the user's approval: a dialog, or an auto-approve allowance
// the user turned on, which the failsafes can pause.

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execSync, execFileSync, execFile } = require('child_process');
const store = require('./store');
const headless = require('./core/headless');

const CLAUDE_EXT_ID = 'anthropic.claude-code';
const ALLOW_KEY = 'claudeMulti.builderAutoApprove'; // { until: ms, 0 = until turned off }

function create(ctx, info, onChange) {
  const procs = new Map();   // builder id -> { kill, pid } for the turn running in this window
  const viewers = new Map(); // builder id -> webview panel

  const logFile = (id) => path.join(store.ROOT, 'builders', `${id}.log.jsonl`);

  let elevated = null;
  function isElevated() {
    if (elevated !== null) return elevated;
    if (process.platform !== 'win32') { elevated = typeof process.getuid === 'function' && process.getuid() === 0; return elevated; }
    try { execSync('net session', { stdio: 'ignore', timeout: 5000, windowsHide: true }); elevated = true; }
    catch { elevated = false; }
    return elevated;
  }

  function claudeExe() {
    const ext = vscode.extensions.getExtension(CLAUDE_EXT_ID);
    if (ext) {
      const exe = path.join(ext.extensionPath, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude');
      if (fs.existsSync(exe)) return exe;
    }
    return 'claude';
  }

  function allowance() {
    const a = ctx.globalState.get(ALLOW_KEY);
    if (!a) return null;
    if (a.until !== 0 && a.until <= Date.now()) return null;
    return a;
  }

  // "running" in the record only counts while the window that runs it is alive.
  function isRunning(b) { return b.status === 'running' && store.pidAlive(b.ownerPid); }
  function shownStatus(b) { return b.status === 'running' && !isRunning(b) ? 'interrupted' : b.status; }

  // Reasons auto-approve is paused right now. Empty means it may proceed.
  function failsafes() {
    const cfg = store.readConfig().builders;
    const reasons = [];
    const usage = store.readUsage();
    const five = usage && usage.five_hour ? usage.five_hour.used_percentage : null;
    const seven = usage && usage.seven_day ? usage.seven_day.used_percentage : null;
    if (five !== null && five >= cfg.fiveHourCeilingPct) reasons.push(`5-hour usage is at ${Math.round(five)}% (limit ${cfg.fiveHourCeilingPct}%)`);
    if (seven !== null && seven >= cfg.sevenDayCeilingPct) reasons.push(`7-day usage is at ${Math.round(seven)}% (limit ${cfg.sevenDayCeilingPct}%)`);
    const all = store.readBuilders();
    const running = all.filter(isRunning).length;
    if (running >= cfg.maxConcurrent) reasons.push(`${running} builders are already running (limit ${cfg.maxConcurrent})`);
    const recent = all.filter((b) => b.startedAt && Date.now() - b.startedAt < 10 * 60 * 1000).length;
    if (recent >= cfg.maxStartsPer10Min) reasons.push(`${recent} builders were started in the last 10 minutes (limit ${cfg.maxStartsPer10Min})`);
    return { reasons, usage: { five, seven, known: !!usage }, running };
  }

  function refuse(b, reason) {
    store.writeBuilder({ ...b, status: 'refused', reason, decidedAt: Date.now() });
    info(`Builder ${b.name} refused: ${reason}`);
    onChange();
  }

  // <project>\.claude\worktrees\<name> on branch builder/<name>, from the project's current commit.
  function makeWorktree(root, name) {
    const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 60000 });
    const worktreePath = path.join(root, '.claude', 'worktrees', name);
    const branch = `builder/${name}`;
    try { // keep worktrees out of the project's own git status
      const ex = path.join(root, '.git', 'info', 'exclude');
      const text = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '';
      if (!/^\.claude\/worktrees\/?$/m.test(text)) {
        fs.mkdirSync(path.dirname(ex), { recursive: true });
        fs.writeFileSync(ex, text + (text && !text.endsWith('\n') ? '\n' : '') + '# Claude builder worktrees (added by Claude Multi-Project)\n.claude/worktrees/\n');
      }
    } catch { /* .git is not a folder: leave it */ }
    if (fs.existsSync(path.join(worktreePath, '.git'))) return { worktreePath, branch }; // a restart of the same job
    let hasBranch = true;
    try { git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`); } catch { hasBranch = false; }
    try {
      if (hasBranch) git('worktree', 'add', worktreePath, branch);
      else git('worktree', 'add', '-b', branch, worktreePath);
    } catch (e) {
      throw new Error(String(e.stderr || e.message).trim().split('\n').pop());
    }
    return { worktreePath, branch };
  }

  function killTree(pid) {
    if (!pid) return;
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    else { try { process.kill(pid); } catch { /* gone */ } }
  }

  // Run one turn of a builder: the first prompt, or a follow-up message.
  function beginTurn(id, prompt, resume) {
    const b = store.readBuilder(id);
    if (!b) return;
    store.writeBuilder({ ...b, status: 'running', ownerPid: process.pid, turnStartedAt: Date.now(), lastNoticeAt: 0, reason: '', messagePendingAt: 0 });
    const handle = headless.runTurn({
      exe: claudeExe(), cwd: b.cwd, sessionId: b.sessionId, resume,
      model: b.model, name: b.name, mode: b.mode, prompt, logFile: logFile(id),
      onEvent: () => pushViewer(id),
      onExit: (r) => {
        procs.delete(id);
        const cur = store.readBuilder(id);
        if (!cur) return;
        const next = {
          ...cur,
          turns: (cur.turns || 0) + 1,
          costUsd: (cur.costUsd || 0) + (r.costUsd || 0),
          resultText: r.result || cur.resultText || '',
          endedAt: Date.now(), procPid: null
        };
        if (cur.status === 'closed') { store.writeBuilder(next); onChange(); pushViewer(id); return; }
        next.status = r.ok ? 'finished' : 'failed';
        next.reason = r.ok ? '' : (r.error || 'the session ended with an error.');
        const queued = (cur.queued || []).slice();
        next.queued = [];
        if (queued.length && next.status === 'finished') next.messagePendingAt = Date.now(); // its next turn starts right below
        store.writeBuilder(next);
        info(`Builder ${cur.name} turn ${next.turns} ${next.status}${r.ok ? '' : `: ${next.reason}`} ($${(r.costUsd || 0).toFixed(2)}).`);
        if (!r.ok && !r.killed) vscode.window.showErrorMessage(`Claude Multi: builder "${cur.name}" failed: ${next.reason.slice(0, 160)}`, 'Show').then((p) => { if (p === 'Show') openViewer(id); });
        onChange();
        pushViewer(id);
        if (queued.length && next.status === 'finished') deliver(id, queued.join('\n\n'), 'planner');
      }
    });
    procs.set(id, handle);
    const cur = store.readBuilder(id);
    if (cur) store.writeBuilder({ ...cur, procPid: handle.pid || null });
    onChange();
    pushViewer(id);
  }

  async function start(id) {
    const b = store.readBuilder(id);
    if (!b || b.status !== 'pending') return;
    try {
      if (!fs.existsSync(b.handoff)) { refuse(b, 'the job handoff file no longer exists.'); return; }
      const fsafe = failsafes();
      const auto = allowance();
      const admin = isElevated();
      let approvedBy = null;

      // An allowance covers an administrator window only if it was given in one,
      // where the picker says that builders get administrator rights.
      const covered = !!auto && (!admin || auto.elevatedOk === true);
      if (covered && !fsafe.reasons.length) {
        approvedBy = 'auto';
      } else {
        const modeNote = { bypassPermissions: '  (runs every command without asking)', auto: '  (Claude\'s safety classifier decides each command)', acceptEdits: '  (edits files; most shell commands are refused)' }[b.mode] || '';
        const lines = [
          `Planner: ${b.planner}`,
          `Job: ${b.topic}`,
          `Model: ${b.model}`,
          `Permission mode: ${b.mode}${modeNote}`,
          `Folder: ${b.folder}${b.worktree ? '  (in its own git worktree if this is a git repository)' : ''}`,
          '', 'It runs in the background. You can watch it and message it from the Builders list on the dashboard.'
        ];
        if (admin) lines.push('', 'WARNING: this VS Code window is running as administrator, so the builder would have administrator rights.');
        if (auto && !covered) lines.push('', 'Auto-approve is on, but it was not given for administrator windows. Choose "Allow and Stop Asking..." to extend it.');
        if (covered && fsafe.reasons.length) lines.push('', `Auto-approve is paused: ${fsafe.reasons.join('; ')}.`);
        // Offered whenever auto-approve does not already cover this window.
        const canStopAsking = !covered;
        const STOP_ASKING = 'Allow and Stop Asking...';
        const pick = await vscode.window.showWarningMessage(
          `Start builder session "${b.name}"?`, { modal: true, detail: lines.join('\n') }, 'Allow', ...(canStopAsking ? [STOP_ASKING] : []));
        if (pick !== 'Allow' && pick !== STOP_ASKING) { refuse(b, 'the user declined the request in VS Code.'); return; }
        approvedBy = 'user';
        if (pick === STOP_ASKING) setTimeout(() => chooseAutoApprove(), 300); // pick how long, after this one starts
      }

      const fresh = store.readBuilder(id);
      if (!fresh || fresh.status !== 'pending') return; // cancelled meanwhile
      let cwd = b.folder, worktreePath = null, branch = null;
      if (b.worktree && fs.existsSync(path.join(b.folder, '.git'))) {
        try { ({ worktreePath, branch } = makeWorktree(b.folder, b.worktreeName)); cwd = worktreePath; }
        catch (e) { refuse(b, `could not create a git worktree (${e.message}). Retry with --no-worktree to work in the project folder.`); return; }
      }
      store.writeBuilder({
        ...b, approvedBy, startedAt: Date.now(), decidedAt: Date.now(), sessionId: crypto.randomUUID(),
        cwd, worktreeUsed: !!worktreePath, worktreePath, branch, turns: 0, costUsd: 0, queued: []
      });
      headless.appendEvent(logFile(id), 'note', `Job: ${b.topic} · planner: ${b.planner} · ${worktreePath ? `worktree ${worktreePath} on ${branch}` : `folder ${cwd}`} · approved ${approvedBy === 'auto' ? 'automatically' : 'by you'}`);
      beginTurn(id, b.prompt, false);
      info(`Builder ${b.name} started (${b.model}, ${b.mode}) in ${cwd}, approved by ${approvedBy}.`);
      if (approvedBy === 'auto') {
        vscode.window.showInformationMessage(`Claude Multi: started builder "${b.name}".`, 'Watch').then((p) => { if (p === 'Watch') openViewer(id); });
      } else openViewer(id);
    } catch (e) {
      refuse(b, `starting the session failed: ${e.message}`);
    }
  }

  // Send a follow-up to a builder whose job is still open. Queued if it is mid-turn.
  function deliver(id, text, from) {
    const b = store.readBuilder(id);
    if (!b) return 'no such builder';
    if (!b.sessionId || ['pending', 'refused', 'closed'].includes(b.status)) return `the builder is ${b.status}; it cannot take messages.`;
    if (isRunning(b)) {
      store.writeBuilder({ ...b, queued: [...(b.queued || []), text] });
      headless.appendEvent(logFile(id), 'message', text, { from, queued: true });
      pushViewer(id);
      return null;
    }
    headless.appendEvent(logFile(id), 'message', text, { from });
    beginTurn(id, text, true);
    return null;
  }

  function message(req) {
    const err = deliver(req.builderId, String(req.message || ''), req.from || 'planner');
    if (err) info(`Message to builder ${req.builderId} not delivered: ${err}`);
  }

  function stopTurn(id, why) {
    const h = procs.get(id);
    const b = store.readBuilder(id);
    headless.appendEvent(logFile(id), 'note', why);
    if (h) { h.kill(); killTree(h.pid); }
    else if (b && b.status === 'running') store.writeBuilder({ ...b, status: 'failed', reason: why, endedAt: Date.now() });
  }

  // Ends a builder's job: no more turns. Its transcript, worktree and branch stay.
  function close(req) {
    for (const b of store.readBuilders()) {
      const mine = req.all ? (b.status === 'running' || b.status === 'finished' || b.status === 'failed') : b.id === req.builderId;
      if (!mine || b.status === 'refused') continue;
      if (b.status === 'closed') { // already marked by the planner's command: just stop its process
        if (procs.has(b.id)) { stopTurn(b.id, 'Job closed by the planner.'); pushViewer(b.id); }
        continue;
      }
      if (b.status === 'running' && b.ownerPid !== process.pid && store.pidAlive(b.ownerPid)) continue; // its own window handles it
      store.writeBuilder({ ...b, status: 'closed', closedAt: Date.now(), closedBy: req.all ? 'stop-all' : 'planner', queued: [] });
      if (procs.has(b.id)) stopTurn(b.id, req.all ? 'Stopped by Stop All Builders.' : 'Job closed by the planner.');
      else headless.appendEvent(logFile(b.id), 'note', req.all ? 'Closed by Stop All Builders.' : 'Job closed by the planner.');
      info(`Builder ${b.name} closed.`);
      pushViewer(b.id);
    }
    onChange();
  }

  async function checkLongRunning() {
    const cfg = store.readConfig().builders;
    const limit = (Number(cfg.longRunningMinutes) || 90) * 60 * 1000;
    for (const id of procs.keys()) {
      const b = store.readBuilder(id);
      if (!b || b.status !== 'running') continue;
      if (Date.now() - (b.lastNoticeAt || b.turnStartedAt) < limit) continue;
      store.writeBuilder({ ...b, lastNoticeAt: Date.now() });
      const mins = Math.round((Date.now() - b.turnStartedAt) / 60000);
      vscode.window.showWarningMessage(`Builder "${b.name}" has been working for ${mins} minutes.`, 'Keep Running', 'Show It', 'Stop It')
        .then((pick) => {
          if (pick === 'Show It') openViewer(id);
          else if (pick === 'Stop It') stopTurn(id, 'Stopped by you after running a long time.');
        });
    }
  }

  async function chooseAutoApprove() {
    const cur = allowance();
    const admin = isElevated();
    const items = [
      { label: '1 hour', ms: 3600e3 }, { label: '4 hours', ms: 4 * 3600e3 }, { label: '8 hours', ms: 8 * 3600e3 },
      { label: 'Until I turn it off', ms: 0 },
      { label: 'Turn off (ask me every time)', off: true }
    ];
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: cur ? `Auto-approve is ON${cur.until ? ` until ${new Date(cur.until).toLocaleTimeString()}` : ' until you turn it off'}` : 'Auto-approve is OFF: every builder start asks you first',
      title: admin
        ? 'Start builders without asking. VS Code is running as administrator: builders get administrator rights.'
        : 'Start builder sessions without asking (all permission modes, including bypass)'
    });
    if (!pick) return;
    if (pick.off) await ctx.globalState.update(ALLOW_KEY, undefined);
    else await ctx.globalState.update(ALLOW_KEY, { until: pick.ms ? Date.now() + pick.ms : 0, since: Date.now(), elevatedOk: admin });
    onChange();
  }

  // Kill switch: stop every builder in every window and turn auto-approve off.
  async function stopAll() {
    await ctx.globalState.update(ALLOW_KEY, undefined);
    close({ all: true });
    for (const w of store.readHeartbeats()) {
      if (w.pid === process.pid) continue;
      for (const f of w.folders || []) store.queueRequest(f, { action: 'closeBuilder', all: true });
    }
    vscode.window.showInformationMessage('Claude Multi: all builders are stopped, and auto-approve is off.');
    onChange();
  }

  function publicRecord(b) {
    return {
      id: b.id, name: b.name, project: b.label, topic: b.topic, model: b.model, mode: b.mode,
      status: shownStatus(b), reason: b.reason || '', approvedBy: b.approvedBy || '',
      startedAt: b.startedAt || 0, turnStartedAt: b.turnStartedAt || 0, endedAt: b.endedAt || 0,
      turns: b.turns || 0, costUsd: b.costUsd || 0, queued: (b.queued || []).length,
      where: b.worktreePath ? `${b.worktreePath}  (branch ${b.branch})` : (b.cwd || b.folder),
      report: !!(b.report && fs.existsSync(b.report)), planner: b.planner
    };
  }

  function summary() {
    const a = allowance();
    const f = failsafes();
    return {
      autoApprove: a ? (a.until ? `on until ${new Date(a.until).toLocaleTimeString()}` : 'on until turned off') : 'off',
      autoOn: !!a, paused: f.reasons, usage: f.usage, elevated: isElevated() && !(a && a.elevatedOk === true),
      list: store.readBuilders()
        .filter((b) => isRunning(b) || b.status === 'pending' || Date.now() - (b.closedAt || b.endedAt || b.decidedAt || b.requestedAt) < 24 * 3600e3)
        .slice(0, 20).map(publicRecord)
    };
  }

  // ----- viewer: what one builder is doing, with a box to message it -----

  function pushViewer(id) {
    const panel = viewers.get(id);
    if (!panel) return;
    const b = store.readBuilder(id);
    if (!b) return;
    panel.webview.postMessage({ builder: publicRecord(b), events: headless.readEvents(logFile(id)), now: Date.now() });
  }

  function openViewer(id) {
    const b = store.readBuilder(id);
    if (!b) return;
    let panel = viewers.get(id);
    if (panel) { panel.reveal(undefined, true); pushViewer(id); return; }
    panel = vscode.window.createWebviewPanel('claudeMultiBuilder', `Builder: ${b.name}`, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, retainContextWhenHidden: true });
    panel.iconPath = new vscode.ThemeIcon('tools');
    viewers.set(id, panel);
    const nonce = crypto.randomBytes(16).toString('hex');
    panel.webview.html = viewerHtml(nonce, panel.webview.cspSource);
    panel.webview.onDidReceiveMessage((m) => {
      if (m.cmd === 'ready') pushViewer(id);
      else if (m.cmd === 'send' && String(m.text || '').trim()) {
        const err = deliver(id, String(m.text).trim(), 'you');
        if (err) vscode.window.showWarningMessage(`Claude Multi: ${err}`);
      } else if (m.cmd === 'stop') stopTurn(id, 'Stopped by you.');
    });
    const timer = setInterval(() => pushViewer(id), 2000); // also follows builders run by another window
    panel.onDidDispose(() => { clearInterval(timer); viewers.delete(id); });
  }

  function viewerHtml(nonce, csp) {
    return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  html, body { height: 100%; }
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); margin: 0; display: flex; flex-direction: column; }
  header { padding: 12px 16px 10px; border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25)); }
  h1 { font-size: 1.15em; margin: 0 0 4px; font-weight: 600; }
  .meta { color: var(--vscode-descriptionForeground); font-size: .9em; line-height: 1.5; word-break: break-all; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: .85em; margin-right: 6px; }
  .ok { background: rgba(60,170,90,.18); color: var(--vscode-charts-green); }
  .warn { background: rgba(220,170,40,.18); color: var(--vscode-charts-yellow); }
  .bad { background: rgba(220,70,70,.18); color: var(--vscode-charts-red); }
  #log { flex: 1; overflow-y: auto; padding: 10px 16px; }
  .ev { margin: 0 0 9px; display: flex; gap: 10px; }
  .time { color: var(--vscode-descriptionForeground); font-size: .8em; min-width: 62px; padding-top: 2px; font-variant-numeric: tabular-nums; }
  .body { flex: 1; white-space: pre-wrap; word-break: break-word; line-height: 1.45; }
  .tool .body { color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family); font-size: .9em; }
  .note .body, .init .body { color: var(--vscode-descriptionForeground); font-style: italic; }
  .message .body { background: var(--vscode-textBlockQuote-background, rgba(128,128,128,.12)); border-left: 3px solid var(--vscode-focusBorder); padding: 6px 10px; border-radius: 2px; }
  .result .body { border-left: 3px solid var(--vscode-charts-green); padding: 6px 10px; background: rgba(60,170,90,.08); border-radius: 2px; }
  .error .body, .toolerror .body { color: var(--vscode-charts-red); }
  .who { font-weight: 600; font-size: .85em; display: block; margin-bottom: 2px; font-style: normal; }
  footer { border-top: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25)); padding: 10px 16px; display: flex; gap: 8px; align-items: flex-end; }
  textarea { flex: 1; resize: vertical; min-height: 38px; max-height: 200px; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); padding: 6px 8px; border-radius: 2px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 7px 14px; border-radius: 2px; cursor: pointer; font: inherit; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button:disabled { opacity: .45; cursor: default; }
  .hint { color: var(--vscode-descriptionForeground); font-size: .85em; padding: 0 16px 8px; }
</style></head><body>
<header><h1 id="name">Builder</h1><div class="meta" id="meta"></div></header>
<div id="log"></div>
<div class="hint" id="hint"></div>
<footer><textarea id="box" placeholder="Message this builder (Ctrl+Enter to send)"></textarea><button id="send">Send</button><button id="stop" class="secondary">Stop</button></footer>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const pills = { running: ['warn', 'working'], finished: ['ok', 'finished, waiting'], failed: ['bad', 'failed'], closed: ['', 'closed'], interrupted: ['bad', 'interrupted'], pending: ['warn', 'waiting for approval'], refused: ['bad', 'not started'] };
let count = -1;
function render(d) {
  const b = d.builder;
  const p = pills[b.status] || ['', b.status];
  document.getElementById('name').textContent = b.name;
  document.getElementById('meta').innerHTML = '<span class="pill ' + p[0] + '">' + esc(p[1]) + '</span>' +
    esc(b.model) + ' · ' + esc(b.mode) + ' · ' + b.turns + ' turn' + (b.turns === 1 ? '' : 's') + ' · $' + b.costUsd.toFixed(2) + (b.report ? ' · report written' : '') +
    '<br>Job: ' + esc(b.topic) + ' · planner: ' + esc(b.planner) + '<br>' + esc(b.where) + (b.reason ? '<br><span style="color:var(--vscode-charts-red)">' + esc(b.reason) + '</span>' : '');
  const log = document.getElementById('log');
  if (d.events.length !== count) {
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    log.innerHTML = d.events.map((e) => {
      const who = e.kind === 'message' ? '<span class="who">' + (e.from === 'you' ? 'You' : 'Planner') + (e.queued ? ' (sent when it finishes this turn)' : '') + '</span>' : e.kind === 'result' ? '<span class="who">Result</span>' : '';
      const mark = e.kind === 'tool' ? '▸ ' : e.kind === 'toolerror' ? '✗ ' : '';
      return '<div class="ev ' + esc(e.kind) + '"><span class="time">' + clock(e.t) + '</span><div class="body">' + who + mark + esc(e.text) + '</div></div>';
    }).join('');
    if (atEnd || count === -1) log.scrollTop = log.scrollHeight;
    count = d.events.length;
  }
  const open = ['running', 'finished', 'failed', 'interrupted'].includes(b.status);
  document.getElementById('send').disabled = !open;
  document.getElementById('box').disabled = !open;
  document.getElementById('stop').disabled = b.status !== 'running';
  document.getElementById('hint').textContent = b.status === 'closed' ? 'This job is closed. The transcript is in the project ledger.' : b.status === 'running' ? (b.queued ? b.queued + ' message(s) waiting for it to finish this turn.' : 'Working. A message you send is delivered when it finishes this turn.') : open ? 'Waiting. A message starts it working again.' : '';
}
function send() { const box = document.getElementById('box'); if (!box.value.trim()) return; vscode.postMessage({ cmd: 'send', text: box.value }); box.value = ''; }
document.getElementById('send').addEventListener('click', send);
document.getElementById('box').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } });
document.getElementById('stop').addEventListener('click', () => vscode.postMessage({ cmd: 'stop' }));
window.addEventListener('message', (e) => render(e.data));
vscode.postMessage({ cmd: 'ready' });
</script></body></html>`;
  }

  // A window that closes takes its running builders with it: say so in their records.
  ctx.subscriptions.push({
    dispose() {
      for (const [id, h] of procs) {
        const b = store.readBuilder(id);
        if (b && b.status === 'running') store.writeBuilder({ ...b, status: 'failed', reason: 'the VS Code window that was running it was closed or reloaded.', endedAt: Date.now() });
        h.kill(); killTree(h.pid);
      }
    }
  });

  return { start, close, message, checkLongRunning, chooseAutoApprove, stopAll, summary, allowance, openViewer };
}

module.exports = { create };
