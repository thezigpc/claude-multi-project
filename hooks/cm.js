#!/usr/bin/env node
// Helper that a Claude session runs for Claude Multi-Project.
//   node cm.js handoff-info     where to write the handoff (also used by /handoff)
//   node cm.js handoff-defer    not now: builders still owe a report
//   node cm.js handoff-done     handoff.md is written: record it and start the replacement
//   node cm.js archive-now      copy this session's transcript into the archive now
//   node cm.js job-new <topic>  create a job folder for a builder handoff
//   node cm.js job-status <folder> <status>
// The session is found from CLAUDE_CODE_SESSION_ID, or --session <id>.

const fs = require('fs');
const path = require('path');
const store = require('../store');
const sessions = require('../core/sessions');
const archive = require('../core/archive');
const handoff = require('./handoff');

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

function fail(msg) { process.stderr.write(`cm: ${msg}\n`); process.exit(1); }

function findTranscript(id) {
  const state = store.readSessionState(id);
  if (state && state.transcriptPath && fs.existsSync(state.transcriptPath)) return state.transcriptPath;
  const local = sessions.projectStoreFor(process.cwd());
  if (local && fs.existsSync(path.join(local, `${id}.jsonl`))) return path.join(local, `${id}.jsonl`);
  for (const d of fs.readdirSync(sessions.CLAUDE_PROJECTS)) {
    const f = path.join(sessions.CLAUDE_PROJECTS, d, `${id}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function current() {
  const id = flag('session') || process.env.CLAUDE_CODE_SESSION_ID;
  if (!id) fail('no session id (CLAUDE_CODE_SESSION_ID is not set; pass --session <id>).');
  const transcriptPath = findTranscript(id);
  if (!transcriptPath) fail(`no transcript found for session ${id}.`);
  const res = archive.archiveSession({ transcriptPath, cwd: process.cwd() });
  if (!res) fail('this folder is not archived (temporary or system folder, or the session is empty).');
  return { id, res };
}

function ymd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

try {
  if (cmd === 'handoff-info') {
    const { res } = current();
    const cfg = res.cfg;
    process.stdout.write(handoff.instructions(res, {
      pct: res.contextPct, threshold: cfg.handoff.thresholdPct, hard: true, auto: false
    }).replace(/^1\. .*\n/m, '1. List any builders or sessions that still owe you a report under "Jobs in flight".\n') + '\n');
  } else if (cmd === 'handoff-defer') {
    const { id, res } = current();
    const state = store.readSessionState(id) || { id };
    state.handoff = { ...(state.handoff || {}), status: 'deferred', deferredAtPct: res.contextPct, deferredAt: Date.now() };
    store.writeSessionState(id, state);
    process.stdout.write(`Handoff deferred at ${res.contextPct}% context. You will be asked again after about 5 more points, or at the hard limit.\n`);
  } else if (cmd === 'handoff-done') {
    const { id, res } = current();
    const done = handoff.complete(res, id);
    archive.archiveSession({ transcriptPath: findTranscript(id), cwd: process.cwd() }); // index now shows the handoff
    process.stdout.write(`Handoff recorded: ${done.file}\nReplacement session "${done.name}" will open in this project's VS Code window within a few seconds.\n`);
  } else if (cmd === 'archive-now') {
    const { res } = current();
    process.stdout.write(`${res.dir}\n`);
  } else if (cmd === 'job-new') {
    const topic = args.slice(1).filter((a) => !a.startsWith('--')).join(' ').trim();
    if (!topic) fail('usage: cm.js job-new <topic>');
    const { res } = current();
    const folder = `${ymd()}_${archive.slug(topic)}`;
    const dir = path.join(res.adir, 'jobs', folder);
    fs.mkdirSync(dir, { recursive: true });
    const index = archive.readIndex(res.adir);
    index.jobs = index.jobs || {};
    index.jobs[folder] = index.jobs[folder] || { folder, topic, created: new Date().toISOString(), status: 'open', planner: res.meta.displayName };
    store.writeJson(path.join(res.adir, 'index.json'), index);
    archive.renderIndex(res.adir, index, res.label);
    process.stdout.write([
      `Job folder: ${dir}`,
      `Write the builder handoff to: ${path.join(dir, 'handoff.md')}`,
      `Ask the builder to write its report to: ${path.join(dir, 'report.md')}`,
      `When the job is reviewed, run: node "${handoff.CM}" job-status ${folder} done`
    ].join('\n') + '\n');
  } else if (cmd === 'job-status') {
    const [, folder, status] = args;
    if (!folder || !status) fail('usage: cm.js job-status <folder> <status>');
    const { res } = current();
    const index = archive.readIndex(res.adir);
    if (!index.jobs || !index.jobs[folder]) fail(`no job "${folder}" in the ledger.`);
    index.jobs[folder].status = status;
    index.jobs[folder].updated = new Date().toISOString();
    store.writeJson(path.join(res.adir, 'index.json'), index);
    archive.renderIndex(res.adir, index, res.label);
    archive.backupProject(res.cfg, res.root, res.label);
    let closing = '';
    if (/^(done|rejected|cancelled|canceled|closed)$/i.test(status)) {
      const open = store.readBuilders().filter((b) => b.jobFolder === folder && b.status === 'running' && store.samePath(b.root, res.root));
      for (const b of open) store.queueRequest(b.folder, { action: 'closeBuilder', builderId: b.id });
      if (open.length) closing = ` Closing builder session ${open.map((b) => b.name).join(', ')}.`;
    }
    process.stdout.write(`Job ${folder}: ${status}.${closing}\n`);
  } else if (cmd === 'job-start') {
    const folder = args[1];
    if (!folder || folder.startsWith('--')) fail('usage: cm.js job-start <folder> [--model sonnet] [--mode acceptEdits] [--no-worktree] [--wait 75]');
    const { id: plannerId, res } = current();
    const index = archive.readIndex(res.adir);
    const job = index.jobs && index.jobs[folder];
    if (!job) fail(`no job "${folder}" in the ledger. Create it with job-new first.`);
    const jobDir = path.join(res.adir, 'jobs', folder);
    const handoffFile = path.join(jobDir, 'handoff.md');
    const reportFile = path.join(jobDir, 'report.md');
    if (!fs.existsSync(handoffFile) || fs.statSync(handoffFile).size < 100) fail(`write the builder's instructions to ${handoffFile} first.`);

    const windowFolder = res.meta.cwd || res.root;
    const win = store.windowFor(store.readHeartbeats(), windowFolder);
    if (!win) fail(`no VS Code window with the Claude Multi-Project extension is open on ${windowFolder}. Ask the user to open it; you can still start a builder yourself with the Agent tool.`);
    if (!win.version) fail('the VS Code window for this project is running an older version of the extension that cannot start builders. Ask the user to run "Developer: Reload Window" there, then try again.');
    const active = store.readBuilders().find((b) => b.jobFolder === folder && store.samePath(b.root, res.root) && (b.status === 'running' || (b.status === 'pending' && Date.now() - b.requestedAt < 30 * 60 * 1000)));
    if (active) fail(`this job already has a builder (${active.name}, ${active.status}). Check it with: node "${handoff.CM}" builder-status`);

    const b = res.cfg.builders;
    const model = flag('model') || b.defaultModel || 'sonnet';
    const mode = flag('mode') || b.defaultPermissionMode || 'acceptEdits';
    const modes = ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'];
    if (!modes.includes(mode)) fail(`--mode must be one of: ${modes.join(', ')}`);
    if (!/^[A-Za-z0-9._\-[\]]+$/.test(model)) fail('--model has characters that are not allowed.');
    const topicSlug = archive.slug(folder.replace(/^\d{4}-\d{2}-\d{2}_/, '')).slice(0, 30);
    const modelName = sessions.modelLabel(/^claude-/.test(model) ? model : `claude-${model}`);
    const name = `${res.label}-${modelName}-${topicSlug}`;
    const planner = res.meta.displayName;
    // One line and no double quotes: it is passed as a command-line argument.
    const prompt = [
      `You are a builder session named ${name}, started for one job by the planner session named ${planner} in the project ${res.label}.`,
      `Read your instructions first: ${handoffFile}`,
      'Follow them exactly. If you start in a git worktree on a branch whose name begins with builder/, commit your work on that branch; otherwise create a branch first. Do not push, merge or release.',
      `When you are finished, or blocked, write your report to: ${reportFile}`,
      `Then tell the planner: find the session named ${planner} with ListAgents and send it a short message with SendMessage saying the report is ready and where it is.`,
      'After that, stop and wait. The planner reviews your work and may send follow-ups. This session is closed when the job is done.'
    ].join(' ').replace(/"/g, "'");

    const record = {
      name, jobFolder: folder, jobDir, handoff: handoffFile, report: reportFile, topic: job.topic,
      model, mode, worktree: !args.includes('--no-worktree') && b.worktree !== false, worktreeName: topicSlug,
      planner, plannerSession: plannerId, folder: windowFolder, root: res.root, label: res.label,
      prompt, requestedAt: Date.now(), status: 'pending'
    };
    const reqId = store.queueRequest(windowFolder, { action: 'startBuilder', ttlMs: 30 * 60 * 1000 });
    record.id = reqId;
    store.writeBuilder(record); // the window reads this record by the request's id

    const waitMs = Math.min(Math.max(Number(flag('wait')) || 75, 0), 110) * 1000;
    const end = Date.now() + waitMs;
    let now = record;
    while (Date.now() < end) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      now = store.readBuilder(reqId) || now;
      if (now.status !== 'pending') break;
    }
    if (now.status === 'running') {
      // A session that cannot start dies within a few seconds: wait to see that it stays up.
      const settle = Date.now() + 8000;
      while (Date.now() < settle && now.status === 'running') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
        now = store.readBuilder(reqId) || now;
      }
    }
    if (now.status === 'failed') {
      process.stdout.write(`Builder FAILED to start: ${now.reason || 'the session exited at once.'}\nTell the user; the "Claude Multi" output channel in VS Code has the details. Do not retry in a loop. You can try once more with --no-worktree, do the job yourself, or use the Agent tool for a subagent.\n`);
      process.exit(2);
    } else if (now.status === 'running') {
      index.jobs[folder].status = 'building';
      index.jobs[folder].builder = name;
      store.writeJson(path.join(res.adir, 'index.json'), index);
      archive.renderIndex(res.adir, index, res.label);
      process.stdout.write([
        `Builder started: ${name} (${model}, permission mode ${mode}), approved ${now.approvedBy === 'auto' ? 'automatically' : 'by the user'}.`,
        now.worktreeUsed ? `It works in its own git worktree: ${now.worktreePath} on branch ${now.branch}, created from the project's current commit. Review that branch.` : 'It works in the project folder itself (no worktree).',
        ...(now.note ? [`Note: ${now.note}`] : []),
        'It runs in a terminal in this project\'s VS Code window. It reports to you by SendMessage; you can reach it with ListAgents and SendMessage under that name once it has started.',
        `Its report will be at: ${reportFile}`,
        `When you have reviewed the work, run: node "${handoff.CM}" job-status ${folder} done   (this also closes the builder session)`
      ].join('\n') + '\n');
    } else if (now.status === 'refused') {
      process.stdout.write(`Builder NOT started: ${now.reason || 'the request was refused.'}\nDo not retry unless the user asks. You can do the job yourself, use the Agent tool for a subagent, or ask the user how to proceed.\n`);
      process.exit(2);
    } else {
      process.stdout.write(`Waiting for the user's approval in VS Code (a dialog is open in this project's window). Builder ${name} starts when they allow it.\nCheck later with: node "${handoff.CM}" builder-status\nDo not send another job-start for this job.\n`);
    }
  } else if (cmd === 'builder-status') {
    const { res } = current();
    const list = store.readBuilders().filter((b) => store.samePath(b.root, res.root)).slice(0, 15);
    if (!list.length) process.stdout.write('No builders have been started for this project.\n');
    for (const b of list) {
      const mins = b.startedAt ? Math.round(((b.closedAt || Date.now()) - b.startedAt) / 60000) : 0;
      process.stdout.write(`${b.name} | job ${b.jobFolder} | ${b.status}${b.reason ? ` (${b.reason})` : ''} | ${b.model}, ${b.mode}${b.startedAt ? ` | ${mins} min` : ''} | report ${fs.existsSync(b.report) ? 'written' : 'not yet'}\n`);
    }
  } else {
    fail('commands: handoff-info, handoff-defer, handoff-done, archive-now, job-new <topic>, job-start <folder>, job-status <folder> <status>, builder-status');
  }
} catch (e) {
  fail(e.message);
}
