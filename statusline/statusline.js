// Claude Code status line for Claude Multi-Project.
// Shows: model · folder · 5h usage · 7d usage
// and saves the usage numbers to %USERPROFILE%\.claude-multi\usage.json for the
// extension's builder failsafe. The extension copies this file there on startup.
const fs = require('fs');
const path = require('path');
const os = require('os');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  let j = {};
  try { j = JSON.parse(input); } catch { /* show what we can */ }
  const parts = [];
  if (j.model && j.model.display_name) parts.push(j.model.display_name);
  const dir = (j.workspace && j.workspace.current_dir) || j.cwd;
  if (dir) parts.push(path.basename(dir));

  const rl = j.rate_limits || {};
  const nowSec = Date.now() / 1000;
  const live = (w) => w && typeof w.used_percentage === 'number' && (!w.resets_at || w.resets_at > nowSec);
  if (live(rl.five_hour)) parts.push(`5h ${Math.round(rl.five_hour.used_percentage)}%`);
  if (live(rl.seven_day)) parts.push(`7d ${Math.round(rl.seven_day.used_percentage)}%`);

  if (live(rl.five_hour) || live(rl.seven_day)) {
    try {
      const root = process.env.CLAUDE_MULTI_HOME || path.join(os.homedir(), '.claude-multi');
      fs.mkdirSync(root, { recursive: true });
      const file = path.join(root, 'usage.json');
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        five_hour: live(rl.five_hour) ? rl.five_hour : null,
        seven_day: live(rl.seven_day) ? rl.seven_day : null,
        updated: Date.now()
      }));
      fs.renameSync(tmp, file);
    } catch { /* never break the status line */ }
  }
  process.stdout.write(parts.join(' · '));
});
