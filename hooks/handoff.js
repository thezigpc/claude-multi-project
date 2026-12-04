// Shared handoff logic for hook.js (automatic) and cm.js (the helper a session runs).

const fs = require('fs');
const path = require('path');
const store = require('../store');
const sessions = require('../core/sessions');
const archive = require('../core/archive');

const CM = path.join(__dirname, 'cm.js').replace(/\\/g, '/');
const PENDING_DIR = path.join(store.ROOT, 'pending-names');

function handoffPath(res) { return path.join(res.dir, 'handoff.md'); }

function instructions(res, { pct, threshold, hard, auto, tokenLimit }) {
  const mem = sessions.memoryDirFor(res.meta.cwd || res.root) || '(project memory folder)';
  const why = tokenLimit && pct < threshold
    ? `this session's context has reached ${res.meta.contextTokens.toLocaleString()} tokens (automatic handoff starts at ${Number(tokenLimit).toLocaleString()})`
    : `this session's context is about ${pct}% full (automatic handoff starts at ${threshold}%)`;
  const lead = auto
    ? `Claude Multi-Project: ${why}. Hand this work off to a fresh session now, before quality drops.`
    : 'Claude Multi-Project: hand this work off to a fresh session.';
  const defer = hard
    ? '1. Context is at the hard limit, so hand off now even if builders or other sessions still owe you a report. List every open job under "Jobs in flight".'
    : `1. If builders or other sessions you dispatched still owe you a report, do not hand off yet: run \`node "${CM}" handoff-defer\`, then finish your reply normally. You will be asked again later.`;
  return [
    lead,
    '',
    defer,
    `2. Write the handoff to: ${handoffPath(res)}`,
    '   Write it for a session that has none of your context. Use these headings: Goal, Current state, Decisions made (with reasons), Open items and next steps, Jobs in flight, Key files, Gotchas, Memory changes.',
    `3. Update the project memory in ${mem} with the durable facts and decisions from this session, following the memory rules you already have. Under "Memory changes" in the handoff, list every memory file you added or changed.`,
    `4. Run: node "${CM}" handoff-done`,
    '   It records the handoff in the ledger and starts the replacement session, which reads the handoff.',
    '5. Tell the user in one or two lines that you handed off, the name of the new session, and that this tab can be closed once they are satisfied.'
  ].join('\n');
}

function uniqueName(res, base) {
  const index = archive.readIndex(res.adir);
  const taken = new Set(Object.values(index.sessions || {}).map((s) => String(s.name).toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; n < 50; n++) if (!taken.has(`${base}-${n}`.toLowerCase())) return `${base}-${n}`;
  return `${base}-${Date.now()}`;
}

function newSessionName(res) {
  const date = new Date();
  const ymd = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return uniqueName(res, `${res.label}-${res.meta.modelLabel}-${ymd}`);
}

function writePendingName(folder, name) {
  fs.mkdirSync(PENDING_DIR, { recursive: true });
  store.writeJson(path.join(PENDING_DIR, `${store.keyOf(folder)}.json`), { name, folder, at: Date.now() });
}

// A session the extension just started has no name yet: give it the one that was reserved.
function applyPendingName(transcriptPath, meta) {
  if (meta.title || !meta.cwd) return null;
  const file = path.join(PENDING_DIR, `${store.keyOf(meta.cwd)}.json`);
  let p;
  try { p = store.readJson(file); } catch { return null; }
  const started = Date.parse(meta.firstTs || '') || 0;
  if (Date.now() - p.at > 15 * 60 * 1000) { try { fs.unlinkSync(file); } catch { /* ignore */ } return null; }
  if (started < p.at - 5000) return null; // an older session, not the replacement
  try { fs.unlinkSync(file); } catch { return null; } // another hook took it
  sessions.appendTitle(transcriptPath, p.name);
  return p.name;
}

// Called by the outgoing session once handoff.md is written.
function complete(res, sessionId) {
  const file = handoffPath(res);
  if (!fs.existsSync(file) || fs.statSync(file).size < 200) {
    throw new Error(`No handoff found at ${file}. Write it first, then run handoff-done again.`);
  }
  const name = newSessionName(res);
  const folder = res.meta.cwd || res.root;
  const prompt = [
    `You are taking over from the session "${res.meta.displayName}" in this project, which handed off because its context was filling up.`,
    `Read the handoff first: ${file}`,
    'Then check the project memory. After that, tell me in a few lines what you understand the current state and the next step to be, and wait for my go-ahead before changing anything.',
    `The full previous conversation is at ${path.join(res.dir, 'transcript.md')}. Search it for a specific detail when you need one; do not read it all.`
  ].join('\n');
  writePendingName(folder, name);
  store.writeRequest(folder, 'newSession');
  // writeRequest stores only the action; add the prompt and name beside it.
  const reqFile = path.join(store.ROOT, 'requests', `${store.keyOf(folder)}.json`);
  store.writeJson(reqFile, { action: 'newSession', path: folder, at: Date.now(), prompt, name });

  const state = store.readSessionState(sessionId) || { id: sessionId };
  state.handoff = { ...(state.handoff || {}), status: 'done', doneAt: Date.now(), replacedBy: name, file };
  store.writeSessionState(sessionId, state);
  return { name, file };
}

module.exports = { CM, instructions, handoffPath, newSessionName, applyPendingName, complete };
