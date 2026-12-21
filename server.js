'use strict';
// Slim single-country resident edition: Node front + core (userspace tunnel
// client) + periodic pool refresh. Entry path/UUID come from env, unchanged.
const http = require('http');
const net = require('net');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const CORE_PORT = 18102;
const API = 'http://127.0.0.1:19090';
const TMP = '/tmp';
const CORE_BIN = path.join(TMP, 'core');
const CORE_GZ = path.join(TMP, 'core.gz');
const CORE_CFG = path.join(TMP, 'core.yaml');
const LIST_DIR = path.join(TMP, 'lists');
const LIST_FILE = path.join(LIST_DIR, 'us.yaml');
const CORE_URL = process.env.CORE_URL ||
  'https://github.com/MetaCubeX/mihomo/releases/download/v1.19.35/mihomo-linux-amd64-v1.19.35.gz';
const MIRROR_INDEX = 'https://raw.githubusercontent.com/GeorgeXie2333/vpngate-list-mirror/main/pool/servers.json';
const MIRROR_BASE = 'https://raw.githubusercontent.com/GeorgeXie2333/vpngate-list-mirror/main/';
const OFFICIAL = 'https://www.vpngate.net/api/iphone/';
const MAX_N = 4;
const REFRESH_MS = 45 * 60 * 1000;

const UUID = process.env.UUID || '';
let WSPATH = process.env.WSPATH || '/ws';
if (!WSPATH.startsWith('/')) WSPATH = '/' + WSPATH;
if (!UUID) { console.error('missing UUID env'); process.exit(1); }

function fetchBuf(url, hops) {
  hops = hops || 0;
  return new Promise((resolve, reject) => {
    if (hops > 5) return reject(new Error('too many redirects'));
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume(); return resolve(fetchBuf(res.headers.location, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode + ' ' + url)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

async function ensureCore() {
  if (fs.existsSync(CORE_BIN) && fs.statSync(CORE_BIN).size > 30 * 1024 * 1024) return;
  console.log('downloading core');
  const gz = await fetchBuf(CORE_URL);
  fs.writeFileSync(CORE_GZ, gz);
  const bin = zlib.gunzipSync(gz);
  fs.writeFileSync(CORE_BIN, bin, { mode: 0o755 });
  console.log('core ready bytes=' + bin.length);
  if (bin.length < 30 * 1024 * 1024) throw new Error('core too small');
}

function writeConfig() {
  const tpl = fs.readFileSync(path.join(__dirname, 'core.yaml.template'), 'utf8');
  fs.writeFileSync(CORE_CFG, tpl.replace(/<UUID>/g, UUID).replace(/<WSPATH>/g, WSPATH));
  fs.mkdirSync(LIST_DIR, { recursive: true });
  if (!fs.existsSync(LIST_FILE)) {
    fs.copyFileSync(path.join(__dirname, 'seeds', 'us.yaml'), LIST_FILE);
  }
}

// --- pool refresh (dual source, anti-wipe, hot reload with rollback) ---
function block(cfg, tag) {
  const a = cfg.indexOf('<' + tag + '>'), b = cfg.indexOf('</' + tag + '>');
  return (a >= 0 && b > a) ? cfg.slice(a + tag.length + 2, b).trim() : '';
}
function render(c, name) {
  let s = '  - name: ' + name + '\n    type: openvpn\n    server: ' + c.server +
    '\n    port: ' + c.port + '\n    proto: tcp\n    cipher: AES-128-CBC\n    auth: SHA1\n';
  for (const t of ['ca', 'cert', 'key']) {
    s += '    ' + t + ': |\n' + block(c.cfg, t).split('\n')
      .filter((l) => l.trim()).map((l) => '      ' + l.trim() + '\n').join('');
  }
  return s;
}
function parseCfg(cfg) {
  let server = null, port = 0, proto = 'udp';
  for (const l of cfg.split('\n')) {
    const f = l.trim().split(/\s+/);
    if (f.length >= 3 && f[0] === 'remote') { server = f[1]; port = Number(f[2]); }
    if (f.length >= 2 && f[0] === 'proto') proto = f[1].replace(/[46]$/, '');
  }
  return { server, port, proto, cfg };
}
function tcpOk(server, port) {
  return new Promise((resolve) => {
    const s = net.connect(port, server);
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(5000, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}
async function candidatesOfficial() {
  const text = (await fetchBuf(OFFICIAL)).toString('utf8');
  const out = [];
  for (const line of text.split('\n')) {
    if (!line || line[0] === '*' || line[0] === '#') continue;
    // CSV with quoted fields; config is last field (base64, no commas)
    const parts = line.split(',');
    if (parts.length < 15) continue;
    const cc = (parts[6] || '').trim().toUpperCase();
    if (cc !== 'US') continue;
    try {
      const cfg = Buffer.from(parts[parts.length - 1].trim(), 'base64').toString('utf8');
      const c = parseCfg(cfg);
      c.speed = Number(parts[4]) || 0;
      if (c.server && c.proto === 'tcp') out.push(c);
    } catch (e) { /* skip */ }
  }
  return out;
}
async function candidatesMirror() {
  const idx = JSON.parse((await fetchBuf(MIRROR_INDEX)).toString('utf8'));
  const items = (idx.servers || []).filter((s) => s.country_code === 'US' &&
    s.vpn_probe && s.vpn_probe.status === 'verified' && s.vpn_probe.protocol === 'tcp' &&
    s.config && s.config.path);
  items.sort((a, b) => (b.speed_bps || 0) - (a.speed_bps || 0));
  const out = [];
  for (const s of items.slice(0, 24)) {
    try {
      const j = JSON.parse((await fetchBuf(MIRROR_BASE + s.config.path)).toString('utf8'));
      const cfg = Buffer.from(j.openvpn_config_base64, 'base64').toString('utf8');
      const c = parseCfg(cfg);
      c.speed = s.speed_bps || 0;
      if (c.server && c.proto === 'tcp') out.push(c);
    } catch (e) { /* skip */ }
    if (out.length >= 12) break;
  }
  return out;
}
function apiAlive() {
  return new Promise((resolve) => {
    http.get(API + '/providers/proxies/us', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const d = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve((d.proxies || []).filter((p) => p.alive).map((p) => p.name));
        } catch (e) { resolve([]); }
      });
    }).on('error', () => resolve([]));
  });
}
function apiReload() {
  return new Promise((resolve) => {
    const req = http.request(API + '/providers/proxies/us', { method: 'PUT' }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode < 300));
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}
// Parse current list file into entries keyed by name (for keeping healthy ones)
function currentEntries() {
  try {
    const text = fs.readFileSync(LIST_FILE, 'utf8');
    const map = {};
    const chunks = text.split(/\n(?=  - name: )/);
    for (const ch of chunks) {
      const m = ch.match(/- name: (\S+)/);
      if (m) map[m[1]] = ch.startsWith('  -') ? ch : '  ' + ch.replace(/^proxies:\n/, '');
    }
    return map;
  } catch (e) { return {}; }
}
async function refresh() {
  try {
    let cands = [];
    try { cands = await candidatesOfficial(); } catch (e) { console.log('official source failed:', e.message); }
    if (cands.length < MAX_N) {
      try { cands = cands.concat(await candidatesMirror()); }
      catch (e) { console.log('mirror source failed:', e.message); }
    }
    if (!cands.length) { console.log('refresh: no candidates, keep current list'); return; }
    const seen = new Set(); const uniq = [];
    for (const c of cands.sort((a, b) => b.speed - a.speed)) {
      const k = c.server + ':' + c.port;
      if (!seen.has(k)) { seen.add(k); uniq.push(c); }
    }
    const aliveNames = await apiAlive();
    const cur = currentEntries();
    const kept = aliveNames.filter((n) => cur[n]).slice(0, MAX_N);
    const keptKeys = new Set(kept.map((n) => {
      const m = cur[n].match(/server: (\S+)[\s\S]*?port: (\d+)/);
      return m ? m[1] + ':' + m[2] : '';
    }));
    const fresh = [];
    for (const c of uniq) {
      if (kept.length + fresh.length >= MAX_N) break;
      if (keptKeys.has(c.server + ':' + c.port)) continue;
      if (await tcpOk(c.server, c.port)) fresh.push(c);
    }
    if (!kept.length && !fresh.length) { console.log('refresh: nothing usable, keep current'); return; }
    let body = 'proxies:\n';
    kept.forEach((n) => { body += cur[n].endsWith('\n') ? cur[n] : cur[n] + '\n'; });
    fresh.forEach((c, i) => { body += render(c, 'US-R' + Date.now().toString(36) + '-' + (i + 1)); });
    const prev = fs.existsSync(LIST_FILE) ? fs.readFileSync(LIST_FILE) : null;
    const tmpFile = LIST_FILE + '.tmp';
    fs.writeFileSync(tmpFile, body);
    fs.renameSync(tmpFile, LIST_FILE);
    if (!(await apiReload())) {
      console.log('refresh: reload failed, rolling back');
      if (prev) { fs.writeFileSync(LIST_FILE, prev); await apiReload(); }
      return;
    }
    console.log('refresh ok kept=' + kept.length + ' fresh=' + fresh.length);
  } catch (e) {
    console.log('refresh error (list unchanged):', e.message);
  }
}

function startCore() {
  const child = spawn(CORE_BIN, ['-d', TMP, '-f', CORE_CFG], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: Object.assign({}, process.env, { GOMEMLIMIT: '160MiB' }),
  });
  child.on('exit', (code, signal) => {
    console.error('core exited code=' + code + ' signal=' + signal);
    process.exit(1);
  });
  child.on('error', (err) => { console.error('spawn core failed:', err.message); process.exit(1); });
  return child;
}

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok\n');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found\n');
});
server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; }
  catch (e) { socket.destroy(); return; }
  if (pathname !== WSPATH) { socket.destroy(); return; }
  const upstream = net.connect(CORE_PORT, '127.0.0.1', () => {
    let raw = req.method + ' ' + req.url + ' HTTP/' + req.httpVersion + '\r\n';
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      raw += req.rawHeaders[i] + ': ' + req.rawHeaders[i + 1] + '\r\n';
    }
    raw += '\r\n';
    upstream.write(raw);
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

(async () => {
  try {
    await ensureCore();
    writeConfig();
    startCore();
    server.listen(PORT, '0.0.0.0', () => console.log('front listening on ' + PORT));
    setTimeout(refresh, 5 * 60 * 1000);
    setInterval(refresh, REFRESH_MS);
  } catch (e) {
    console.error('startup failed:', e.message);
    process.exit(1);
  }
})();
