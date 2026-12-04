// Runs one turn of a builder session with Claude Code's headless mode
// (claude -p ... --output-format stream-json) and records what it does as a
// small event log that the builder viewer and cm.js read.
// Plain Node, no VS Code. A builder is: first turn (--session-id), then any
// number of follow-up turns (--resume) while its job is open.

const { spawn } = require('child_process');
const fs = require('fs');

function short(v, n) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function toolLine(c) {
  const i = c.input || {};
  const hint = i.file_path || i.path || i.pattern || i.description || i.command || i.query || i.skill || i.to || i.prompt || '';
  return `${c.name}${hint ? ': ' + short(String(hint).split('\n')[0], 160) : ''}`;
}

function appendEvent(logFile, kind, text, extra) {
  const ev = { t: Date.now(), kind, text: String(text || ''), ...(extra || {}) };
  try { fs.appendFileSync(logFile, JSON.stringify(ev) + '\n'); } catch { /* log is best effort */ }
  return ev;
}

function readEvents(logFile, max = 400) {
  let text;
  try { text = fs.readFileSync(logFile, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) { if (!line) continue; try { out.push(JSON.parse(line)); } catch { /* partial */ } }
  return out.slice(-max);
}

// opts: { exe, cwd, sessionId, resume, model, name, mode, prompt, logFile, onEvent, onExit }
// Returns { pid, kill }. onExit receives { ok, code, result, costUsd, turns, error }.
function runTurn(opts) {
  const args = ['--model', opts.model, '--permission-mode', opts.mode, '--output-format', 'stream-json', '--verbose'];
  if (opts.resume) args.push('--resume', opts.sessionId);
  else args.push('--session-id', opts.sessionId, '--name', opts.name);
  args.push('-p', opts.prompt);

  const env = { ...process.env };
  // The builder is its own session: it must not inherit another session's identity.
  for (const k of Object.keys(env)) if (/^CLAUDE(_|CODE)|^AI_AGENT$/.test(k)) delete env[k];

  const emit = (kind, text, extra) => { const ev = appendEvent(opts.logFile, kind, text, extra); if (opts.onEvent) opts.onEvent(ev); };
  let child;
  try {
    child = spawn(opts.exe, args, { cwd: opts.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    emit('error', `could not start Claude: ${e.message}`);
    if (opts.onExit) opts.onExit({ ok: false, code: null, error: e.message });
    return { pid: null, kill() {} };
  }

  let buf = '', stderr = '', result = null, killed = false, done = false;
  const finish = (code, spawnError) => {
    if (done) return;
    done = true;
    const errText = spawnError || stderr.split('\n').filter((l) => l.trim() && !/Permission allow rule|sign-in can end/.test(l)).join(' ').trim();
    const ok = !!result && result.subtype === 'success' && !result.is_error && code === 0;
    const out = {
      ok, code, killed,
      result: result ? String(result.result || '') : '',
      costUsd: result ? Number(result.total_cost_usd || 0) : 0,
      turns: result ? Number(result.num_turns || 0) : 0,
      error: ok ? '' : (killed ? 'stopped' : (result && result.subtype !== 'success' ? `ended with ${result.subtype}` : short(errText || `exit code ${code}`, 500)))
    };
    if (!ok) emit('error', out.error);
    if (opts.onExit) opts.onExit(out);
  };

  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (j.type === 'system' && j.subtype === 'init') {
        emit('init', `${opts.resume ? 'Follow-up turn' : 'Started'} · model ${j.model} · permission mode ${j.permissionMode}`, { model: j.model });
      } else if (j.type === 'assistant' && j.message) {
        for (const c of j.message.content || []) {
          if (c.type === 'text' && c.text && c.text.trim()) emit('says', short(c.text.trim(), 4000));
          else if (c.type === 'tool_use') emit('tool', toolLine(c));
        }
      } else if (j.type === 'user' && j.message && Array.isArray(j.message.content)) {
        for (const c of j.message.content) {
          if (c.type === 'tool_result' && c.is_error) emit('toolerror', short(typeof c.content === 'string' ? c.content : JSON.stringify(c.content), 400));
        }
      } else if (j.type === 'result') {
        result = j;
        // The final reply was already logged as "says"; this line only marks the end of the turn.
        emit('result', `Turn ${j.subtype === 'success' ? 'finished' : 'ended: ' + j.subtype} · ${j.num_turns || 0} steps · $${Number(j.total_cost_usd || 0).toFixed(2)}`, { subtype: j.subtype, costUsd: Number(j.total_cost_usd || 0), turns: j.num_turns });
      }
    }
  });
  child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-10000); });
  child.on('error', (e) => finish(null, e.message));
  child.on('close', (code) => finish(code));

  return {
    pid: child.pid,
    kill() { killed = true; try { child.kill(); } catch { /* gone */ } }
  };
}

module.exports = { runTurn, appendEvent, readEvents };
