'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const DATA_DIR = path.join(PUBLIC_DIR, 'data');
const SCRIPTS_DIR = path.resolve(__dirname, 'scripts');

// Lightweight .env loader (no external dependency required)
function loadDotEnv() {
  const envPath = path.resolve(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}
loadDotEnv();

const SYNC_INTERVAL_MIN = Math.max(5, Number(process.env.SYNC_INTERVAL_MINUTES) || 30);
const INSTAGRAM_INTERVAL_HOURS = Math.max(1, Number(process.env.INSTAGRAM_INTERVAL_HOURS) || 4);
const AUTO_SYNC_DISABLED = process.env.DISABLE_AUTO_SYNC === '1';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.json', '.svg', '.webmanifest']);

// In-memory dataset cache with mtime invalidation
const cache = {
  mtimes: {},
  instagram: [],
  podcasts: [],
  youtube: [],
  all: [],
  meta: null,
};

function readJsonIfChanged(fileName, fallback) {
  const fullPath = path.join(DATA_DIR, fileName);
  if (!fs.existsSync(fullPath)) return { changed: false, data: fallback };
  const stat = fs.statSync(fullPath);
  if (cache.mtimes[fileName] === stat.mtimeMs) {
    return { changed: false, data: null };
  }
  const raw = fs.readFileSync(fullPath, 'utf-8');
  cache.mtimes[fileName] = stat.mtimeMs;
  return { changed: true, data: JSON.parse(raw) };
}

function ensureDataLoaded() {
  let dirty = false;
  const ig = readJsonIfChanged('instagram.json', []);
  if (ig.changed) { cache.instagram = ig.data; dirty = true; }
  const pod = readJsonIfChanged('podcasts.json', []);
  if (pod.changed) { cache.podcasts = pod.data; dirty = true; }
  const yt = readJsonIfChanged('youtube.json', []);
  if (yt.changed) { cache.youtube = yt.data; dirty = true; }
  const meta = readJsonIfChanged('meta.json', null);
  if (meta.changed) { cache.meta = meta.data; }

  if (dirty || cache.all.length === 0) {
    cache.all = [...cache.instagram, ...cache.podcasts, ...cache.youtube]
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  }
}

// Sync job state
const syncState = {
  running: false,
  lastRunAt: null,
  lastFinishedAt: null,
  lastInstaSyncAt: null,
  nextAutoSyncAt: null,
  autoEnabled: !AUTO_SYNC_DISABLED,
  intervalMinutes: SYNC_INTERVAL_MIN,
  instagramIntervalHours: INSTAGRAM_INTERVAL_HOURS,
  lastStatus: 'idle',
  lastMessage: '',
};
const SYNC_COOLDOWN_MS = 60 * 1000;

function runPythonScript(scriptName, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(SCRIPTS_DIR, scriptName);
    if (!fs.existsSync(scriptPath)) {
      return reject(new Error(`Script introuvable : ${scriptName}`));
    }
    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    execFile(pyCmd, [scriptPath, ...extraArgs], { timeout: 120000, maxBuffer: 2 * 1024 * 1024, env: process.env }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error((stderr || err.message || 'Erreur de script').slice(0, 400)));
      }
      resolve(stdout || '');
    });
  });
}

async function startSync({ forceInstagram = false, reason = 'manual' } = {}) {
  if (syncState.running) return { started: false, reason: 'already_running' };
  const now = Date.now();
  if (reason === 'manual' && syncState.lastRunAt && now - syncState.lastRunAt < SYNC_COOLDOWN_MS) {
    const waitSec = Math.ceil((SYNC_COOLDOWN_MS - (now - syncState.lastRunAt)) / 1000);
    return { started: false, reason: 'cooldown', waitSec };
  }

  syncState.running = true;
  syncState.lastRunAt = now;
  syncState.lastStatus = 'running';
  syncState.lastMessage = reason === 'auto' ? 'Vérification automatique des nouveaux contenus...' : 'Synchronisation en cours...';

  (async () => {
    try {
      const prevCount = cache.all.length;
      const shouldRunInsta = Boolean(process.env.APIFY_TOKEN) && (
        forceInstagram ||
        !syncState.lastInstaSyncAt ||
        (Date.now() - syncState.lastInstaSyncAt) >= INSTAGRAM_INTERVAL_HOURS * 3600 * 1000
      );

      if (shouldRunInsta) {
        await runPythonScript('fetch_instagram.py', ['--min-interval-hours', String(forceInstagram ? 0 : INSTAGRAM_INTERVAL_HOURS)]);
        syncState.lastInstaSyncAt = Date.now();
      }
      await runPythonScript('fetch_all_feeds.py');

      cache.mtimes = {}; // force reload
      ensureDataLoaded();
      const added = Math.max(0, cache.all.length - prevCount);
      syncState.lastStatus = 'ok';
      if (added > 0) {
        syncState.lastMessage = `${added} nouveau(x) contenu(s) récupéré(s) !`;
      } else {
        syncState.lastMessage = process.env.APIFY_TOKEN
          ? 'Tous les flux sont déjà à jour (Instagram, Podcasts, YouTube).'
          : 'Podcasts et YouTube à jour (ajoute APIFY_TOKEN dans .env pour Instagram).';
      }
      console.log(`[AUTO-SYNC] ${syncState.lastMessage}`);
    } catch (err) {
      syncState.lastStatus = 'error';
      syncState.lastMessage = err.message;
      console.error(`[AUTO-SYNC ERROR] ${err.message}`);
    } finally {
      syncState.running = false;
      syncState.lastFinishedAt = Date.now();
      if (!AUTO_SYNC_DISABLED) {
        syncState.nextAutoSyncAt = Date.now() + SYNC_INTERVAL_MIN * 60 * 1000;
      }
    }
  })();

  return { started: true };
}

function scheduleAutoSync() {
  if (AUTO_SYNC_DISABLED) return;
  const intervalMs = SYNC_INTERVAL_MIN * 60 * 1000;
  syncState.nextAutoSyncAt = Date.now() + 8000;
  // First background check shortly after startup (non-blocking)
  setTimeout(() => {
    startSync({ forceInstagram: false, reason: 'auto' });
  }, 8000).unref();
  // Recurring background checks
  setInterval(() => {
    startSync({ forceInstagram: false, reason: 'auto' });
  }, intervalMs).unref();
}

function sendJson(req, res, statusCode, payload, cacheControl = 'no-store') {
  const body = Buffer.from(JSON.stringify(payload), 'utf-8');
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  };

  if (acceptEncoding.includes('gzip') && body.length > 1024) {
    zlib.gzip(body, (err, gz) => {
      if (err) {
        res.writeHead(statusCode, headers);
        res.end(body);
        return;
      }
      headers['Content-Encoding'] = 'gzip';
      res.writeHead(statusCode, headers);
      res.end(gz);
    });
    return;
  }

  res.writeHead(statusCode, headers);
  res.end(body);
}

function filterAndSortMedia(params) {
  ensureDataLoaded();
  const type = (params.get('type') || 'all').toLowerCase();
  const q = (params.get('q') || '').trim().toLowerCase();
  const dateFilter = (params.get('date') || '').trim();
  const range = (params.get('range') || 'all').toLowerCase();
  const theme = (params.get('theme') || 'all').trim();
  const channel = (params.get('channel') || 'all').trim();
  const format = (params.get('format') || 'all').trim();
  const sort = (params.get('sort') || 'newest').toLowerCase();
  const offset = Math.max(0, parseInt(params.get('offset') || '0', 10) || 0);
  const limit = Math.min(100, Math.max(1, parseInt(params.get('limit') || '24', 10) || 24));

  let source;
  if (type === 'instagram') source = cache.instagram;
  else if (type === 'podcast') source = cache.podcasts;
  else if (type === 'youtube') source = cache.youtube;
  else source = cache.all;

  // Date cutoff for range presets (based on newest item date or today, whichever makes sense)
  let minTimestamp = 0;
  if (range !== 'all' && !dateFilter) {
    const latestTs = source.length ? (source[0].timestamp || Date.now() / 1000) : Date.now() / 1000;
    const refTs = Math.max(latestTs, Date.now() / 1000 - 86400 * 365 * 2) === latestTs ? latestTs : Date.now() / 1000;
    if (range === 'today') {
      const targetDate = source[0] ? source[0].dateIso : new Date().toISOString().slice(0, 10);
      source = source.filter((item) => item.dateIso === targetDate);
    } else if (range === '7d') {
      minTimestamp = refTs - 7 * 86400;
    } else if (range === '30d') {
      minTimestamp = refTs - 30 * 86400;
    }
  }

  const filtered = [];
  for (let i = 0; i < source.length; i++) {
    const item = source[i];
    if (minTimestamp > 0 && (item.timestamp || 0) < minTimestamp) continue;
    if (dateFilter && item.dateIso !== dateFilter) continue;
    if (item.type === 'podcast' && theme !== 'all' && item.theme !== theme) continue;
    if (item.type === 'youtube') {
      if (channel !== 'all' && item.channel !== channel) continue;
      if (format !== 'all' && item.format !== format) continue;
    }
    if (q) {
      const hayTitle = (item.title || '').toLowerCase();
      const hayBody = (item.caption || item.summary || item.description || '').toLowerCase();
      const hayTopics = Array.isArray(item.topics)
        ? item.topics.map((t) => t.topic || '').join(' ').toLowerCase()
        : '';
      if (!hayTitle.includes(q) && !hayBody.includes(q) && !hayTopics.includes(q)) continue;
    }
    filtered.push(item);
  }

  if (sort === 'oldest') {
    filtered.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  } else if (sort === 'popular') {
    filtered.sort((a, b) => (b.engagement || b.likes || 0) - (a.engagement || a.likes || 0) || (b.timestamp || 0) - (a.timestamp || 0));
  } else if (sort === 'comments') {
    filtered.sort((a, b) => (b.comments || 0) - (a.comments || 0) || (b.timestamp || 0) - (a.timestamp || 0));
  } else if (sort === 'newest') {
    // Source is already sorted newest first, ensure stable order if filtered across arrays
    filtered.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  }

  return {
    total: filtered.length,
    offset,
    limit,
    items: filtered.slice(offset, offset + limit),
  };
}

function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  // Normalize and enforce PUBLIC_DIR containment (prevents path traversal)
  const resolved = path.resolve(PUBLIC_DIR, '.' + path.posix.normalize('/' + relPath.replace(/\\/g, '/')));
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const ext = path.extname(resolved).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isDataFile = resolved.startsWith(DATA_DIR + path.sep);
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': isDataFile ? 'public, max-age=60' : 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  };

  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (COMPRESSIBLE.has(ext) && acceptEncoding.includes('gzip')) {
    const raw = fs.readFileSync(resolved);
    zlib.gzip(raw, (err, gz) => {
      if (err) {
        res.writeHead(200, headers);
        res.end(raw);
        return;
      }
      headers['Content-Encoding'] = 'gzip';
      res.writeHead(200, headers);
      res.end(gz);
    });
    return;
  }

  res.writeHead(200, headers);
  fs.createReadStream(resolved).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  if (req.method === 'GET' && pathname === '/api/meta') {
    ensureDataLoaded();
    return sendJson(req, res, 200, {
      ...(cache.meta || {}),
      counts: {
        total: cache.all.length,
        instagram: cache.instagram.length,
        podcast: cache.podcasts.length,
        youtube: cache.youtube.length,
      },
      capabilities: {
        api: true,
        sync: true,
        instagramSyncConfigured: Boolean(process.env.APIFY_TOKEN),
        youtubeApiConfigured: Boolean(process.env.YOUTUBE_API_KEY),
      },
      sync: syncState,
    });
  }

  if (req.method === 'GET' && pathname === '/api/media') {
    const result = filterAndSortMedia(reqUrl.searchParams);
    return sendJson(req, res, 200, result);
  }

  if (req.method === 'GET' && pathname.startsWith('/api/media/')) {
    ensureDataLoaded();
    const parts = pathname.split('/').filter(Boolean); // ['api', 'media', type, id]
    if (parts.length === 4) {
      const [, , type, rawId] = parts;
      const id = decodeURIComponent(rawId);
      const list = type === 'instagram' ? cache.instagram : type === 'podcast' ? cache.podcasts : type === 'youtube' ? cache.youtube : cache.all;
      const idx = list.findIndex((x) => x.id === id);
      if (idx === -1) return sendJson(req, res, 404, { error: 'Média introuvable' });
      const prev = idx > 0 ? { id: list[idx - 1].id, type: list[idx - 1].type, title: list[idx - 1].title } : null;
      const next = idx < list.length - 1 ? { id: list[idx + 1].id, type: list[idx + 1].type, title: list[idx + 1].title } : null;
      return sendJson(req, res, 200, { item: list[idx], prev, next });
    }
    return sendJson(req, res, 400, { error: 'Requête invalide' });
  }

  if (req.method === 'GET' && pathname === '/api/sync/status') {
    return sendJson(req, res, 200, syncState);
  }

  if (req.method === 'POST' && pathname === '/api/sync') {
    const outcome = await startSync({ forceInstagram: true, reason: 'manual' });
    return sendJson(req, res, outcome.started ? 202 : 429, { ...outcome, sync: syncState });
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStatic(req, res, pathname);
  }

  res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method Not Allowed');
});

ensureDataLoaded();

server.listen(PORT, HOST, () => {
  console.log(`HugoDécrypte Hub v2 en ligne sur http://localhost:${PORT}`);
  console.log(`Médias chargés : ${cache.all.length} (Instagram: ${cache.instagram.length}, YouTube: ${cache.youtube.length}, Podcasts: ${cache.podcasts.length})`);
  if (!AUTO_SYNC_DISABLED) {
    console.log(`Synchronisation automatique active toutes les ${SYNC_INTERVAL_MIN} min (Instagram toutes les ${INSTAGRAM_INTERVAL_HOURS} h si APIFY_TOKEN configuré).`);
    scheduleAutoSync();
  }
});
