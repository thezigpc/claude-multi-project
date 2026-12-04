// Checks this extension's GitHub repository for a newer release and downloads it.
// Plain Node (no VS Code) so it can be tested alone:  node core/update.js

const https = require('https');
const fs = require('fs');
const path = require('path');

const ASSET = 'claude-multi.vsix';
const AGENT = 'claude-multi-extension';

function repoFromPackage(pkg) {
  const url = (pkg.repository && (pkg.repository.url || pkg.repository)) || '';
  const m = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(String(url));
  return m ? `${m[1]}/${m[2]}` : null;
}

function parseVersion(v) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function isNewer(candidate, current) {
  const a = parseVersion(candidate), b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] > b[i]; }
  return false;
}

function get(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': AGENT, Accept: 'application/vnd.github+json' }, timeout: 20000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) { reject(new Error('too many redirects')); return; }
        resolve(get(new URL(res.headers.location, url).toString(), redirects - 1));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode} from ${new URL(url).host}`)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

// { version, tag, notes, assetUrl, pageUrl } for the latest release, or null if there is none.
async function latestRelease(repo) {
  let body;
  try { body = await get(`https://api.github.com/repos/${repo}/releases/latest`); }
  catch (e) { if (/HTTP 404/.test(e.message)) return null; throw e; }
  const j = JSON.parse(body.toString('utf8'));
  const asset = (j.assets || []).find((a) => a.name === ASSET);
  const v = parseVersion(j.tag_name);
  if (!v) return null;
  return {
    version: v.join('.'), tag: j.tag_name, notes: String(j.body || '').slice(0, 600),
    assetUrl: asset ? asset.browser_download_url : null, pageUrl: j.html_url
  };
}

async function download(url, dest) {
  // Only ever fetch release files from GitHub.
  const host = new URL(url).host;
  if (host !== 'github.com') throw new Error(`refusing to download from ${host}`);
  const data = await get(url);
  if (data.length < 1000 || data[0] !== 0x50 || data[1] !== 0x4b) throw new Error('downloaded file is not a VSIX package');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, data);
  return data.length;
}

module.exports = { ASSET, repoFromPackage, isNewer, latestRelease, download };

if (require.main === module) {
  (async () => {
    const pkg = require('../package.json');
    const repo = repoFromPackage(pkg);
    const rel = await latestRelease(repo);
    console.log('repo:', repo, '| installed:', pkg.version, '| latest:', rel && rel.version, '| newer:', !!rel && isNewer(rel.version, pkg.version));
    if (rel && process.argv[2]) console.log('downloaded bytes:', await download(rel.assetUrl, process.argv[2]));
  })().catch((e) => { console.error('update check failed:', e.message); process.exit(1); });
}
