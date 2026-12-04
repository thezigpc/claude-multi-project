// Builder sessions: throwaway Claude sessions a planner asks for, one per job.
// Each runs as a terminal in the project's VS Code window, so the user can watch
// and type to it. Nothing starts without the user's approval: a dialog, or an
// auto-approve allowance the user turned on, which the failsafes can pause.

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const store = require('./store');

const CLAUDE_EXT_ID = 'anthropic.claude-code';
const ALLOW_KEY = 'claudeMulti.builderAutoApprove'; // { until: ms, 0 = until turned off }

function create(ctx, info, onChange) {
  const terminals = new Map(); // builder id -> terminal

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

  function isRunning(b) { return b.status === 'running' && store.pidAlive(b.ownerPid); }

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

  async function start(id) {
    const b = store.readBuilder(id);
    if (!b || b.status !== 'pending') return;
    try {
      if (!fs.existsSync(b.handoff)) { refuse(b, 'the job handoff file no longer exists.'); return; }
      const fsafe = failsafes();
      const auto = allowance();
      const admin = isElevated();
      let approvedBy = null;

      if (auto && !fsafe.reasons.length && !admin) {
        approvedBy = 'auto';
      } else {
        const lines = [
          `Planner: ${b.planner}`,
          `Job: ${b.topic}`,
          `Model: ${b.model}`,
          `Permission mode: ${b.mode}${b.mode === 'bypassPermissions' ? '  (runs every command without asking)' : ''}`,
          `Folder: ${b.folder}${b.worktree ? '  (in its own git worktree if this is a git repository)' : ''}`
        ];
        if (admin) lines.push('', 'WARNING: this VS Code window is running as administrator, so the builder would have administrator rights.');
        if (auto && fsafe.reasons.length) lines.push('', `Auto-approve is paused: ${fsafe.reasons.join('; ')}.`);
        const pick = await vscode.window.showWarningMessage(
          `Start builder session "${b.name}"?`, { modal: true, detail: lines.join('\n') }, 'Allow');
        if (pick !== 'Allow') { refuse(b, 'the user declined the request in VS Code.'); return; }
        approvedBy = 'user';
      }

      const fresh = store.readBuilder(id);
      if (!fresh || fresh.status !== 'pending') return; // cancelled meanwhile
      const args = ['--model', b.model, '--name', b.name, '--permission-mode', b.mode, b.prompt];
      // The worktree is made here with git, and the builder starts inside it. Claude's own
      // --worktree option fails on Windows: its trust records and its worktree check
      // disagree about the drive letter's case.
      let cwd = b.folder, worktreePath = null, branch = null;
      if (b.worktree && fs.existsSync(path.join(b.folder, '.git'))) {
        try { ({ worktreePath, branch } = makeWorktree(b.folder, b.worktreeName)); cwd = worktreePath; }
        catch (e) { refuse(b, `could not create a git worktree (${e.message}). Retry with --no-worktree to work in the project folder.`); return; }
      }
      let note = '';
      if (!terminalClaudeSetUp()) {
        note = 'Terminal Claude has not been through its first-run setup on this PC, so the builder may be waiting at the welcome screen in its terminal until the user completes it.';
        vscode.window.showWarningMessage(
          `Claude Multi: builder "${b.name}" may be waiting at Claude's first-run welcome screen. Open its terminal and complete the setup (a few key presses); it then starts its job.`, 'Show Terminal')
          .then((pick) => { if (pick === 'Show Terminal') { const t = terminals.get(id); if (t) t.show(); } });
      }
      const terminal = vscode.window.createTerminal({
        name: b.name, shellPath: claudeExe(), shellArgs: args, cwd,
        iconPath: new vscode.ThemeIcon('tools'), isTransient: true
      });
      terminals.set(id, terminal);
      terminal.show(true);
      let pid = null;
      try { pid = await terminal.processId; } catch { /* unknown */ }
      store.writeBuilder({
        ...b, status: 'running', approvedBy, startedAt: Date.now(), decidedAt: Date.now(),
        ownerPid: process.pid, terminalPid: pid || null, worktreeUsed: !!worktreePath, worktreePath, branch, note
      });
      info(`Builder ${b.name} started (${b.model}, ${b.mode}) in ${cwd}, approved by ${approvedBy}.`);
      if (approvedBy === 'auto') vscode.window.setStatusBarMessage(`$(tools) Claude Multi: started builder ${b.name}`, 8000);
      onChange();
    } catch (e) {
      refuse(b, `starting the session failed: ${e.message}`);
    }
  }

  function markClosed(id, by, exitCode) {
    const b = store.readBuilder(id);
    if (b && b.status === 'running') {
      const ranMs = Date.now() - b.startedAt;
      // A session that ends by itself within 20 seconds never got going.
      if (by === 'ended' && ranMs < 20000) {
        const reason = `the session exited ${Math.round(ranMs / 1000)}s after starting${exitCode !== undefined ? ` with exit code ${exitCode}` : ''}, before doing any work.`;
        store.writeBuilder({ ...b, status: 'failed', reason, closedAt: Date.now(), closedBy: by, exitCode });
        info(`Builder ${b.name} failed: ${reason}`);
        vscode.window.showErrorMessage(`Claude Multi: builder "${b.name}" stopped right after starting${exitCode !== undefined ? ` (exit code ${exitCode})` : ''}.`);
      } else {
        store.writeBuilder({ ...b, status: 'closed', closedAt: Date.now(), closedBy: by, exitCode });
      }
    }
    terminals.delete(id);
    onChange();
  }

  // <project>\.claude\worktrees\<name> on branch builder/<name>, from the project's current commit.
  function makeWorktree(root, name) {
    const { execFileSync } = require('child_process');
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

  // Terminal Claude shows a welcome flow the first time it runs for a user.
  function terminalClaudeSetUp() {
    try { return store.readJson(path.join(require('os').homedir(), '.claude.json')).hasCompletedOnboarding === true; }
    catch { return false; }
  }

  function setupTerminalClaude() {
    const f = (vscode.workspace.workspaceFolders || [])[0];
    const t = vscode.window.createTerminal({ name: 'Claude first-run setup', shellPath: claudeExe(), cwd: f ? f.uri.fsPath : undefined, iconPath: new vscode.ThemeIcon('sparkle') });
    t.show();
  }

  // Only ever closes terminals this window started itself.
  function close(req) {
    for (const [id, t] of [...terminals]) {
      if (req.all || req.builderId === id) {
        info(`Closing builder ${t.name} (${req.all ? 'stop all' : 'job finished'}).`);
        markClosed(id, req.all ? 'stop-all' : 'planner');
        t.dispose();
      }
    }
  }

  ctx.subscriptions.push(vscode.window.onDidCloseTerminal((t) => {
    for (const [id, term] of terminals) if (term === t) markClosed(id, 'ended', t.exitStatus ? t.exitStatus.code : undefined);
  }));

  // Ask about builders that have been running a long time.
  async function checkLongRunning() {
    const cfg = store.readConfig().builders;
    const limit = (Number(cfg.longRunningMinutes) || 90) * 60 * 1000;
    for (const [id, t] of terminals) {
      const b = store.readBuilder(id);
      if (!b || b.status !== 'running') continue;
      if (Date.now() - (b.lastNoticeAt || b.startedAt) < limit) continue;
      store.writeBuilder({ ...b, lastNoticeAt: Date.now() });
      const mins = Math.round((Date.now() - b.startedAt) / 60000);
      vscode.window.showWarningMessage(`Builder "${b.name}" has been running for ${mins} minutes.`, 'Keep Running', 'Show It', 'Close It')
        .then((pick) => {
          if (pick === 'Show It') t.show();
          else if (pick === 'Close It') close({ builderId: id });
        });
    }
  }

  async function chooseAutoApprove() {
    const cur = allowance();
    const items = [
      { label: '1 hour', ms: 3600e3 }, { label: '4 hours', ms: 4 * 3600e3 }, { label: '8 hours', ms: 8 * 3600e3 },
      { label: 'Until I turn it off', ms: 0 },
      { label: 'Turn off (ask me every time)', off: true }
    ];
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: cur ? `Auto-approve is ON${cur.until ? ` until ${new Date(cur.until).toLocaleTimeString()}` : ' until you turn it off'}` : 'Auto-approve is OFF: every builder start asks you first',
      title: 'Start builder sessions without asking (all permission modes, including bypass)'
    });
    if (!pick) return;
    if (pick.off) await ctx.globalState.update(ALLOW_KEY, undefined);
    else await ctx.globalState.update(ALLOW_KEY, { until: pick.ms ? Date.now() + pick.ms : 0, since: Date.now() });
    onChange();
  }

  // Kill switch: close every builder in every window and turn auto-approve off.
  async function stopAll() {
    await ctx.globalState.update(ALLOW_KEY, undefined);
    close({ all: true });
    for (const w of store.readHeartbeats()) {
      if (w.pid === process.pid) continue;
      for (const f of w.folders || []) store.queueRequest(f, { action: 'closeBuilder', all: true });
    }
    vscode.window.showInformationMessage('Claude Multi: all builders are being closed, and auto-approve is off.');
    onChange();
  }

  function summary() {
    const a = allowance();
    const f = failsafes();
    return {
      autoApprove: a ? (a.until ? `on until ${new Date(a.until).toLocaleTimeString()}` : 'on until turned off') : 'off',
      autoOn: !!a, paused: f.reasons, usage: f.usage, elevated: isElevated(),
      list: store.readBuilders()
        .filter((b) => isRunning(b) || b.status === 'pending' || Date.now() - (b.closedAt || b.decidedAt || b.requestedAt) < 24 * 3600e3)
        .slice(0, 20)
        .map((b) => ({
          id: b.id, name: b.name, project: b.label, topic: b.topic, model: b.model, mode: b.mode,
          status: b.status === 'running' && !isRunning(b) ? 'closed' : b.status, reason: b.reason || '',
          approvedBy: b.approvedBy || '', startedAt: b.startedAt || 0, closedAt: b.closedAt || 0,
          report: !!(b.report && fs.existsSync(b.report))
        }))
    };
  }

  return { start, close, checkLongRunning, chooseAutoApprove, stopAll, summary, allowance, setupTerminalClaude, terminalClaudeSetUp };
}

module.exports = { create };
