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
// A job is named by its folder; accept the folder's full path as well as its name.
if (/^job-(start|wait|send|status)$/.test(cmd || '') && args[1] && !args[1].startsWith('--')) {
  args[1] = path.basename(args[1].replace(/[\\/]+$/, ''));
}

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
      const open = store.readBuilders().filter((b) => b.jobFolder === folder && ['running', 'finished', 'failed'].includes(b.status) && store.samePath(b.root, res.root));
      for (const b of open) {
        // Mark it closed here, so status is right at once; the window stops its process if one is running.
        store.writeBuilder({ ...b, status: 'closed', closedAt: Date.now(), closedBy: 'planner', queued: [], messagePendingAt: 0 });
        store.queueRequest(b.folder, { action: 'closeBuilder', builderId: b.id });
      }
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
    const active = store.readBuilders().find((b) => b.jobFolder === folder && store.samePath(b.root, res.root) && (b.status === 'running' || b.status === 'finished' || (b.status === 'pending' && Date.now() - b.requestedAt < 30 * 60 * 1000)));
    if (active) fail(`this job already has a builder (${active.name}, ${active.status}). Send it a message with: node "${handoff.CM}" job-send ${folder} "<message>"   or check it with builder-status.`);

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
      'Follow them exactly; where they differ from this message, they win. Unless they say not to commit: if you start in a git worktree on a branch whose name begins with builder/, commit your work on that branch, otherwise create a branch first. Never push, merge or release.',
      'You run unattended: nobody can answer questions or approve anything while you work. If the instructions are wrong or unclear, or a command you need is refused, do not guess and do not work around it: stop and say so.',
      `When you are finished, or blocked, write your report to: ${reportFile}`,
      'Then end with a short final reply for the planner: what you did, what you tested and the result, the branch and commits, and anything the planner must know or decide. The planner reads that reply, reviews your work, and may send follow-up messages.'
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
      const settle = Date.now() + 6000;
      while (Date.now() < settle && now.status === 'running') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
        now = store.readBuilder(reqId) || now;
      }
    }
    if (now.status === 'failed') {
      process.stdout.write(`Builder FAILED: ${now.reason || 'the session ended with an error.'}\nTell the user. Do not retry in a loop. You can try once more with --no-worktree, do the job yourself, or use the Agent tool for a subagent.\n`);
      process.exit(2);
    } else if (now.status === 'running' || now.status === 'finished') {
      index.jobs[folder].status = 'building';
      index.jobs[folder].builder = name;
      store.writeJson(path.join(res.adir, 'index.json'), index);
      archive.renderIndex(res.adir, index, res.label);
      process.stdout.write([
        `Builder started: ${name} (${model}, permission mode ${mode}), approved ${now.approvedBy === 'auto' ? 'automatically' : 'by the user'}.`,
        now.worktreeUsed ? `It works in its own git worktree: ${now.worktreePath} on branch ${now.branch}, created from the project's current commit. Review that branch.` : 'It works in the project folder itself (no worktree).',
        'It runs in the background with nobody attending it. It cannot message you; you wait for it.',
        `NEXT: run this as a background command, so you are told when the builder finishes its turn:  node "${handoff.CM}" job-wait ${folder}`,
        `Its report will be at: ${reportFile}`,
        `To send it a follow-up afterwards: node "${handoff.CM}" job-send ${folder} "<message>"   then job-wait again.`,
        `When you have reviewed and accepted the work: node "${handoff.CM}" job-status ${folder} done   (this closes the builder)`
      ].join('\n') + '\n');
    } else if (now.status === 'refused') {
      process.stdout.write(`Builder NOT started: ${now.reason || 'the request was refused.'}\nDo not retry unless the user asks. You can do the job yourself, use the Agent tool for a subagent, or ask the user how to proceed.\n`);
      process.exit(2);
    } else {
      process.stdout.write(`Waiting for the user's approval in VS Code (a dialog is open in this project's window). Builder ${name} starts when they allow it.\nCheck later with: node "${handoff.CM}" builder-status\nDo not send another job-start for this job.\n`);
    }
  } else if (cmd === 'job-wait') {
    // Blocks until the job's builder is no longer working, then prints its final reply.
    const folder = args[1];
    if (!folder || folder.startsWith('--')) fail('usage: cm.js job-wait <folder> [--minutes 120]');
    const { res } = current();
    const find = () => store.readBuilders().find((b) => b.jobFolder === folder && store.samePath(b.root, res.root) && b.status !== 'refused');
    let b = find();
    if (!b) fail(`no builder has been started for job "${folder}".`);
    const end = Date.now() + Math.min(Math.max(Number(flag('minutes')) || 120, 1), 600) * 60000;
    // A message sent with job-send counts as work in progress until the window has started its turn.
    const unsent = (x) => !!x.messagePendingAt && Date.now() - x.messagePendingAt < 90000;
    const working = (x) => x.status === 'pending' || (x.status === 'running' && store.pidAlive(x.ownerPid)) || unsent(x);
    while (working(b) && Date.now() < end) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
      b = store.readBuilder(b.id) || b;
    }
    if (b.messagePendingAt && b.status !== 'closed') {
      process.stdout.write(`Your last message to ${b.name} was NOT picked up within 90 seconds: the project's VS Code window may be closed or busy. Tell the user, then send it again with job-send.\n`);
      process.exit(2);
    }
    const mins = b.turnStartedAt ? Math.max(1, Math.round(((b.endedAt || Date.now()) - b.turnStartedAt) / 60000)) : 0;
    const where = b.worktreePath ? `worktree ${b.worktreePath}, branch ${b.branch}` : `folder ${b.cwd || b.folder}`;
    const reportLine = `Report: ${fs.existsSync(b.report) ? b.report : 'NOT written (' + b.report + ')'}`;
    if (working(b)) {
      process.stdout.write(`Builder ${b.name} is still working after the wait limit. Run job-wait again, or check builder-status.\n`);
    } else if (b.status === 'finished') {
      process.stdout.write([
        `Builder ${b.name} finished its turn (${mins} min, turn ${b.turns}, total cost $${(b.costUsd || 0).toFixed(2)}). ${where}.`,
        reportLine, '', 'Its final reply:', '', String(b.resultText || '(empty)').slice(0, 6000), '',
        `Review the work. Then either send a follow-up (job-send ${folder} "<message>", then job-wait) or close the job (job-status ${folder} done).`
      ].join('\n') + '\n');
    } else if (b.status === 'running') {
      process.stdout.write(`Builder ${b.name} was INTERRUPTED: the VS Code window running it was closed or reloaded. ${where}. ${reportLine}\nWork committed so far is on its branch. Tell the user; you can continue it with job-send ${folder} "<message>".\n`);
      process.exit(2);
    } else {
      process.stdout.write(`Builder ${b.name} is ${b.status}${b.reason ? `: ${b.reason}` : ''}. ${where}. ${reportLine}\n${b.resultText ? `Last reply:\n${String(b.resultText).slice(0, 3000)}\n` : ''}Tell the user what happened. Do not restart it in a loop.\n`);
      process.exit(b.status === 'closed' ? 0 : 2);
    }
  } else if (cmd === 'job-send') {
    const folder = args[1];
    const text = args.slice(2).filter((a) => !a.startsWith('--')).join(' ').trim();
    if (!folder || !text) fail('usage: cm.js job-send <folder> "<message>"');
    const { res } = current();
    const b = store.readBuilders().find((x) => x.jobFolder === folder && store.samePath(x.root, res.root) && x.sessionId && x.status !== 'refused');
    if (!b) fail(`no builder has been started for job "${folder}".`);
    if (b.status === 'closed') fail('this job is closed, so its builder takes no more messages. Start a new job for further work.');
    const win = store.windowFor(store.readHeartbeats(), b.folder);
    if (!win || !win.version) fail(`no VS Code window with a current Claude Multi-Project extension is open on ${b.folder}. Ask the user to open or reload it.`);
    store.queueRequest(b.folder, { action: 'builderMessage', builderId: b.id, message: text, from: 'planner', ttlMs: 90000 });
    const latest = store.readBuilder(b.id) || b;
    store.writeBuilder({ ...latest, messagePendingAt: Date.now() }); // cleared when its turn starts
    process.stdout.write(`Message queued for ${b.name}. It starts working on it within a few seconds${b.status === 'running' ? ' after it finishes its current turn' : ''}.\nNEXT: run as a background command:  node "${handoff.CM}" job-wait ${folder}\n`);
  } else if (cmd === 'builder-status') {
    const { res } = current();
    const list = store.readBuilders().filter((b) => store.samePath(b.root, res.root)).slice(0, 15);
    if (!list.length) process.stdout.write('No builders have been started for this project.\n');
    for (const b of list) {
      const status = b.status === 'running' && !store.pidAlive(b.ownerPid) ? 'interrupted' : b.status;
      process.stdout.write(`${b.name} | job ${b.jobFolder} | ${status}${b.reason ? ` (${String(b.reason).slice(0, 120)})` : ''} | ${b.model}, ${b.mode} | turns ${b.turns || 0}, $${(b.costUsd || 0).toFixed(2)} | report ${fs.existsSync(b.report) ? 'written' : 'not yet'}\n`);
    }
  } else {
    fail('commands: handoff-info, handoff-defer, handoff-done, archive-now, job-new <topic>, job-start <folder>, job-wait <folder>, job-send <folder> <message>, job-status <folder> <status>, builder-status');
  }
} catch (e) {
  fail(e.message);
}
