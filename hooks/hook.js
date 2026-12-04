// Claude Code hook for Claude Multi-Project. Registered for Stop, SessionEnd and PreCompact.
//  - copies the session transcript into <project>\.claude-archive (no tokens)
//  - records the session's context level for the dashboard
//  - on Stop, in projects with automatic handoff on, asks a nearly-full planner to hand off
// It must never break a session: every failure is swallowed and logged.

const fs = require('fs');
const path = require('path');
const store = require('../store');
const archive = require('../core/archive');
const handoff = require('./handoff');

function log(msg) {
  try { fs.appendFileSync(path.join(store.ROOT, 'hook.log'), `${new Date().toISOString()} ${msg}\n`); } catch { /* ignore */ }
}

function run(input) {
  const j = JSON.parse(input);
  const event = j.hook_event_name;
  if (!j.transcript_path || !j.session_id) return null;

  const res = archive.archiveSession({ transcriptPath: j.transcript_path, cwd: j.cwd });
  if (!res) return null;

  const named = handoff.applyPendingName(j.transcript_path, res.meta);
  const name = named || res.meta.displayName;
  const cfg = res.cfg;
  const state = store.readSessionState(j.session_id) || { id: j.session_id };
  Object.assign(state, {
    name, model: res.meta.modelLabel, cwd: res.meta.cwd || j.cwd, root: res.root,
    contextPct: res.contextPct, contextTokens: res.meta.contextTokens, windowTokens: res.windowTokens,
    transcriptPath: j.transcript_path, archiveDir: res.dir,
    updated: Date.now(), ended: event === 'SessionEnd' ? Date.now() : null,
    waitingOnTasks: (j.background_tasks || []).length
  });
  const h = state.handoff || { status: 'none' };
  state.handoff = h;

  let out = null;
  const threshold = Number(cfg.handoff.thresholdPct) || 70;
  const hardPct = Number(cfg.handoff.hardPct) || 90;
  const tokenLimit = Number(cfg.handoff.tokenLimit) || 0;
  const overTokens = tokenLimit > 0 && res.meta.contextTokens >= tokenLimit;
  let skipName = null;
  try { skipName = cfg.handoff.skipNamePattern ? new RegExp(cfg.handoff.skipNamePattern, 'i') : null; } catch { /* bad pattern */ }

  const eligible = event === 'Stop' && !j.stop_hook_active && h.status !== 'done'
    && store.isHandoffProject(cfg, state.cwd)
    && !(skipName && skipName.test(name))
    && (res.contextPct >= threshold || overTokens);

  if (eligible) {
    const hard = res.contextPct >= hardPct;
    const lastAsk = Math.max(h.askedAtPct || 0, h.deferredAtPct || 0);
    const waiting = state.waitingOnTasks > 0;
    const askedBefore = h.status === 'requested' || h.status === 'deferred';
    const due = hard ? (!askedBefore || h.hardAsked !== true) : (!waiting && (!askedBefore || res.contextPct >= lastAsk + 5));
    if (due) {
      state.handoff = { ...h, status: 'requested', askedAtPct: res.contextPct, askCount: (h.askCount || 0) + 1, hardAsked: hard || h.hardAsked };
      out = { decision: 'block', reason: handoff.instructions(res, { pct: res.contextPct, threshold, hard, auto: true, tokenLimit: overTokens ? tokenLimit : 0 }) };
      log(`handoff requested: ${name} at ${res.contextPct}%${hard ? ' (hard limit)' : ''}`);
    }
  }
  store.writeSessionState(j.session_id, state);
  return out;
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  try {
    const out = run(input);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (e) {
    log(`error: ${e && e.stack ? e.stack : e}`);
  }
  process.exit(0);
});
