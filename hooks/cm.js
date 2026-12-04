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
    process.stdout.write(`Job ${folder}: ${status}\n`);
  } else {
    fail('commands: handoff-info, handoff-defer, handoff-done, archive-now, job-new <topic>, job-status <folder> <status>');
  }
} catch (e) {
  fail(e.message);
}
