'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const { loadDB, saveDB } = require('./src/store');
const {
  hashPassword,
  verifyPassword,
  sanitizeUser,
  getAuthenticatedUser,
  createSession,
  destroySession,
  cookieHeader
} = require('./src/auth');
const { getUpdateStatus, runWeeklyUpdate, startWeeklyScheduler } = require('./src/updater');

const PORT = Number(process.env.PORT || 3080);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.vtt': 'text/vtt; charset=utf-8',
  '.woff2': 'font/woff2'
};

const AVATAR_COLORS = ['#E52836', '#D97706', '#0D9488', '#2563EB', '#BE123C', '#CA8A04'];

function sendJSON(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function readBody(req, maxBytes = 1024 * 64) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, '.' + path.normalize(safePath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback only for non-asset routes
    if (!path.extname(safePath)) {
      filePath = path.join(PUBLIC_DIR, 'index.html');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  let mime = MIME_TYPES[ext] || 'application/octet-stream';
  if (path.basename(filePath) === 'manifest.json') {
    mime = 'application/manifest+json; charset=utf-8';
  }

  const headers = { 'Content-Type': mime };
  if (path.basename(filePath) === 'sw.js') {
    headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
    headers['Service-Worker-Allowed'] = '/';
  } else if (['.png', '.jpg', '.jpeg', '.webp', '.svg', '.ico', '.woff2'].includes(ext)) {
    headers['Cache-Control'] = 'public, max-age=604800';
  } else {
    headers['Cache-Control'] = 'no-cache';
  }

  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

function filterMovies(movies, searchParams) {
  const q = (searchParams.get('q') || '').trim().toLowerCase();
  const era = (searchParams.get('era') || '').trim();
  const genre = (searchParams.get('genre') || '').trim();
  const weekOnly = searchParams.get('weekOnly') === '1';
  const sort = searchParams.get('sort') || 'featured';

  let list = movies.slice();

  if (era === 'modern' || era === 'classic') {
    list = list.filter(m => m.era === era);
  }
  if (genre && genre !== 'الكل') {
    list = list.filter(m => (m.genres || []).includes(genre));
  }
  if (weekOnly) {
    list = list.filter(m => m.addedThisWeek);
  }
  if (q) {
    list = list.filter(m => {
      const hay = [
        m.titleAr,
        m.titleEn,
        m.director,
        String(m.year),
        ...(m.genres || []),
        ...(m.cast || [])
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }

  switch (sort) {
    case 'rating':
      list.sort((a, b) => b.rating - a.rating);
      break;
    case 'year':
      list.sort((a, b) => b.year - a.year);
      break;
    case 'oldest':
      list.sort((a, b) => a.year - b.year);
      break;
    case 'views':
      list.sort((a, b) => (b.views || 0) - (a.views || 0));
      break;
    default:
      list.sort((a, b) => Number(Boolean(b.addedThisWeek)) - Number(Boolean(a.addedThisWeek)) || b.rating - a.rating);
  }
  return list;
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;
  const method = req.method;
  const db = loadDB();

  // ---- Health ----
  if (method === 'GET' && pathname === '/api/health') {
    return sendJSON(res, 200, { ok: true, time: new Date().toISOString() });
  }

  // ---- Catalog ----
  if (method === 'GET' && pathname === '/api/movies') {
    const filtered = filterMovies(db.movies, urlObj.searchParams);
    const allGenres = Array.from(new Set(db.movies.flatMap(m => m.genres || [])));
    return sendJSON(res, 200, {
      movies: filtered,
      total: filtered.length,
      genres: allGenres,
      updater: getUpdateStatus()
    });
  }

  const movieMatch = pathname.match(/^\/api\/movies\/([^/]+)$/);
  if (method === 'GET' && movieMatch) {
    const id = decodeURIComponent(movieMatch[1]);
    const movie = db.movies.find(m => m.id === id);
    if (!movie) return sendJSON(res, 404, { error: 'الفيلم غير موجود' });
    return sendJSON(res, 200, { movie });
  }

  const viewMatch = pathname.match(/^\/api\/movies\/([^/]+)\/view$/);
  if (method === 'POST' && viewMatch) {
    const id = decodeURIComponent(viewMatch[1]);
    const movie = db.movies.find(m => m.id === id);
    if (!movie) return sendJSON(res, 404, { error: 'الفيلم غير موجود' });
    movie.views = (movie.views || 0) + 1;
    saveDB();
    return sendJSON(res, 200, { views: movie.views });
  }

  const bundleMatch = pathname.match(/^\/api\/movies\/([^/]+)\/offline-bundle$/);
  if (method === 'GET' && bundleMatch) {
    const id = decodeURIComponent(bundleMatch[1]);
    const movie = db.movies.find(m => m.id === id);
    if (!movie) return sendJSON(res, 404, { error: 'الفيلم غير موجود' });
    return sendJSON(res, 200, {
      version: 1,
      savedAt: new Date().toISOString(),
      movie
    });
  }

  // ---- Auth ----
  if (method === 'POST' && pathname === '/api/auth/register') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (name.length < 2) return sendJSON(res, 400, { error: 'الاسم قصير جداً (حرفين على الأقل)' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJSON(res, 400, { error: 'البريد الإلكتروني غير صحيح' });
    if (password.length < 6) return sendJSON(res, 400, { error: 'كلمة المرور يجب أن تكون 6 أحرف على الأقل' });
    if (db.users.some(u => u.email === email)) {
      return sendJSON(res, 409, { error: 'هذا البريد الإلكتروني مسجّل مسبقاً' });
    }

    const user = {
      id: 'u_' + crypto.randomBytes(8).toString('hex'),
      name,
      email,
      passwordHash: hashPassword(password),
      avatarColor: AVATAR_COLORS[db.users.length % AVATAR_COLORS.length],
      createdAt: new Date().toISOString(),
      favorites: [],
      progress: {},
      ratings: {},
      downloadsMeta: []
    };
    db.users.push(user);
    saveDB();
    const token = createSession(user.id);
    return sendJSON(
      res,
      201,
      { user: sanitizeUser(user), token },
      { 'Set-Cookie': cookieHeader(token) }
    );
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    const user = db.users.find(u => u.email === email);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return sendJSON(res, 401, { error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة' });
    }

    const token = createSession(user.id);
    return sendJSON(
      res,
      200,
      { user: sanitizeUser(user), token },
      { 'Set-Cookie': cookieHeader(token) }
    );
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    destroySession(req);
    return sendJSON(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader('', true) });
  }

  if (method === 'GET' && pathname === '/api/auth/me') {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJSON(res, 200, { user: null });
    return sendJSON(res, 200, { user: sanitizeUser(user) });
  }

  // ---- User Features (requires auth) ----
  const favMatch = pathname.match(/^\/api\/user\/favorites\/([^/]+)$/);
  if (method === 'POST' && favMatch) {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJSON(res, 401, { error: 'سجّل الدخول لحفظ الأفلام في قائمتك' });
    const movieId = decodeURIComponent(favMatch[1]);
    if (!db.movies.some(m => m.id === movieId)) {
      return sendJSON(res, 404, { error: 'الفيلم غير موجود' });
    }
    user.favorites = user.favorites || [];
    const idx = user.favorites.indexOf(movieId);
    let saved = false;
    if (idx === -1) {
      user.favorites.unshift(movieId);
      saved = true;
    } else {
      user.favorites.splice(idx, 1);
      saved = false;
    }
    saveDB();
    return sendJSON(res, 200, { saved, favorites: user.favorites });
  }

  if (method === 'POST' && pathname === '/api/user/progress') {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJSON(res, 401, { error: 'سجّل الدخول لحفظ موضع المشاهدة' });
    const body = await readBody(req);
    const movieId = String(body.movieId || '');
    const positionSec = Math.max(0, Number(body.positionSec || 0));
    const durationSec = Math.max(1, Number(body.durationSec || 60));
    user.progress = user.progress || {};
    user.progress[movieId] = {
      positionSec: Math.round(positionSec),
      durationSec: Math.round(durationSec),
      percent: Math.min(100, Math.round((positionSec / durationSec) * 100)),
      updatedAt: new Date().toISOString()
    };
    saveDB();
    return sendJSON(res, 200, { progress: user.progress });
  }

  if (method === 'POST' && pathname === '/api/user/rate') {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJSON(res, 401, { error: 'سجّل الدخول لتقييم الفيلم' });
    const body = await readBody(req);
    const movieId = String(body.movieId || '');
    const score = Math.min(10, Math.max(1, Math.round(Number(body.score || 0))));
    user.ratings = user.ratings || {};
    user.ratings[movieId] = score;
    saveDB();
    return sendJSON(res, 200, { ratings: user.ratings });
  }

  if (method === 'PATCH' && pathname === '/api/user/profile') {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJSON(res, 401, { error: 'غير مصرح' });
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    if (name.length >= 2) user.name = name;
    saveDB();
    return sendJSON(res, 200, { user: sanitizeUser(user) });
  }

  if (method === 'POST' && pathname === '/api/user/downloads') {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJSON(res, 200, { ok: true, guest: true });
    const body = await readBody(req);
    const movieId = String(body.movieId || '');
    const action = String(body.action || 'add');
    user.downloadsMeta = user.downloadsMeta || [];
    if (action === 'remove') {
      user.downloadsMeta = user.downloadsMeta.filter(id => id !== movieId);
    } else if (movieId && !user.downloadsMeta.includes(movieId)) {
      user.downloadsMeta.unshift(movieId);
    }
    saveDB();
    return sendJSON(res, 200, { downloadsMeta: user.downloadsMeta });
  }

  // ---- Weekly Updates ----
  if (method === 'GET' && pathname === '/api/updates/status') {
    return sendJSON(res, 200, getUpdateStatus());
  }

  if (method === 'POST' && pathname === '/api/updates/check') {
    const result = await runWeeklyUpdate('manual');
    return sendJSON(res, 200, result);
  }

  if (method === 'POST' && pathname === '/api/updates/config') {
    const body = await readBody(req);
    if (typeof body.enabled === 'boolean') {
      db.updater.enabled = body.enabled;
    }
    if (typeof body.tmdbApiKey === 'string') {
      db.updater.tmdbApiKey = body.tmdbApiKey.trim();
    }
    saveDB();
    return sendJSON(res, 200, { ok: true, status: getUpdateStatus() });
  }

  return sendJSON(res, 404, { error: 'المسار غير موجود' });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname.startsWith('/api/')) {
      return await handleApi(req, res, urlObj);
    }
    return serveStatic(req, res, urlObj.pathname);
  } catch (err) {
    console.error('Server error:', err);
    if (!res.headersSent) {
      sendJSON(res, err.message === 'Invalid JSON' ? 400 : 500, { error: err.message || 'خطأ في الخادم' });
    }
  }
});

// Ensure DB initializes immediately & seed weekly scheduler
loadDB();
startWeeklyScheduler();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🎬 سينما بلس يعمل الآن على: http://localhost:${PORT}`);
});
