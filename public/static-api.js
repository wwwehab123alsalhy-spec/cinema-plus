'use strict';

/* ============================================
   سينما بلس — Static / GitHub Pages Adapter
   Enables full Auth, Favorites, Ratings, Progress,
   Weekly Auto-Update & optional live TMDB sync directly
   on static HTTPS hosting (GitHub Pages — 100% free, no card).
   ============================================ */

(function () {
  const DB_KEY = 'cinemaplus_static_db_v1';
  const SESSION_KEY = 'cinemaplus_static_session';
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
  const AVATAR_COLORS = ['#E52836', '#D97706', '#0D9488', '#2563EB', '#BE123C', '#CA8A04'];

  const fixPath = p => (typeof p === 'string' && p.startsWith('/assets/')) ? '.' + p : p;
  const normalizeMovie = m => ({ ...m, poster: fixPath(m.poster), backdrop: fixPath(m.backdrop) });

  function readStaticDB() {
    try {
      const raw = localStorage.getItem(DB_KEY);
      if (raw) return JSON.parse(raw);
    } catch { /* ignore */ }
    return null;
  }

  function writeStaticDB(db) {
    localStorage.setItem(DB_KEY, JSON.stringify(db));
  }

  async function sha256(str) {
    const data = new TextEncoder().encode(str);
    const buf = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function randomHex(bytes = 12) {
    const arr = new Uint8Array(bytes);
    crypto.getRandomValues(arr);
    return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function sanitizeUser(u) {
    if (!u) return null;
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      avatarColor: u.avatarColor,
      createdAt: u.createdAt,
      favorites: u.favorites || [],
      progress: u.progress || {},
      ratings: u.ratings || {},
      downloadsMeta: u.downloadsMeta || []
    };
  }

  async function ensureSeededDB() {
    let db = readStaticDB();
    if (db && Array.isArray(db.movies) && db.movies.length) return db;

    const res = await fetch('./catalog.json');
    const seed = await res.json();
    const now = new Date();
    db = {
      users: [],
      movies: (seed.movies || []).map(normalizeMovie),
      weeklyQueue: (seed.weeklyQueue || []).map(normalizeMovie),
      updater: {
        enabled: true,
        intervalDays: 7,
        weekNumber: 1,
        lastUpdated: now.toISOString(),
        nextUpdate: new Date(now.getTime() + SEVEN_DAYS_MS).toISOString(),
        tmdbApiKey: '',
        log: [
          {
            at: now.toISOString(),
            source: 'catalog-seed',
            addedCount: (seed.movies || []).length,
            message: 'تم تجهيز المكتبة الأساسية وتفعيل التحديث الأسبوعي التلقائي (وضع مجاني بدون خادم).'
          }
        ]
      }
    };
    writeStaticDB(db);
    return db;
  }

  function getUpdateStatus(db) {
    const u = db.updater;
    return {
      enabled: u.enabled !== false,
      intervalDays: u.intervalDays || 7,
      weekNumber: u.weekNumber || 1,
      lastUpdated: u.lastUpdated,
      nextUpdate: u.nextUpdate,
      remainingInQueue: (db.weeklyQueue || []).length,
      totalMovies: (db.movies || []).length,
      tmdbConfigured: Boolean(u.tmdbApiKey),
      log: (u.log || []).slice(0, 12)
    };
  }

  function getCurrentUser(db) {
    const uid = localStorage.getItem(SESSION_KEY);
    if (!uid) return null;
    return db.users.find(u => u.id === uid) || null;
  }

  async function fetchTmdbWeekly(apiKey) {
    const url = `https://api.themoviedb.org/3/trending/movie/week?language=ar-SA&api_key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`);
    const data = await res.json();
    return (data.results || []).slice(0, 4).map(item => {
      const year = item.release_date ? Number(item.release_date.slice(0, 4)) : new Date().getFullYear();
      return {
        id: `tmdb-${item.id}`,
        titleAr: item.title || item.original_title || 'فيلم جديد',
        titleEn: item.original_title || item.title || '',
        year,
        era: year >= 2005 ? 'modern' : 'classic',
        type: 'movie',
        rating: Number((item.vote_average || 7.0).toFixed(1)),
        durationMin: 115,
        quality: '4K',
        ageRating: item.adult ? 'R' : 'PG-13',
        genres: ['جديد', 'دراما'],
        director: 'TMDB Catalog',
        cast: [],
        poster: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : './assets/images/poster_desert_echo.jpg',
        backdrop: item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : './assets/images/hero_main.jpg',
        badge: 'تحديث TMDB',
        featured: false,
        addedThisWeek: true,
        views: Math.round((item.popularity || 100) * 12),
        language: item.original_language === 'ar' ? 'عربي' : 'مترجم عربي',
        sizeMb: 25,
        license: 'TMDB Live Metadata (licensed stream required)',
        description: item.overview || 'تم جلب تفاصيل هذا الفيلم تلقائياً من قاعدة بيانات TMDB ضمن التحديث الأسبوعي.',
        videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4',
        subtitles: [
          { start: 0, end: 6, text: 'تمت مزامنة البيانات عبر TMDB. أضف رابط البث المرخّص للتشغيل.' }
        ]
      };
    });
  }

  async function runStaticWeeklyUpdate(db, trigger = 'manual') {
    const now = new Date();
    const added = [];
    let note = '';
    if (db.updater.tmdbApiKey) {
      try {
        const items = await fetchTmdbWeekly(db.updater.tmdbApiKey);
        const ids = new Set(db.movies.map(m => m.id));
        for (const it of items) {
          if (!ids.has(it.id)) added.push(it);
        }
        note = added.length
          ? `تم جلب ${added.length} أفلام حديثة مباشرة من TMDB.`
          : 'تمت مزامنة TMDB ولا توجد أفلام جديدة مضافة اليوم.';
      } catch (err) {
        note = `تعذّر الاتصال بـ TMDB (${err.message})، تم استخدام الدفعة المحلية.`;
      }
    }
    if (added.length === 0 && (db.weeklyQueue || []).length > 0) {
      const batch = db.weeklyQueue.splice(0, 2);
      const ids = new Set(db.movies.map(m => m.id));
      for (const m of batch) {
        if (!ids.has(m.id)) added.push({ ...m, addedThisWeek: true, addedAt: now.toISOString() });
      }
      note = note || `تمت إضافة ${added.length} أفلام جديدة في التحديث الأسبوعي رقم ${(db.updater.weekNumber || 1) + 1}.`;
    }
    if (added.length > 0) {
      db.movies.unshift(...added);
      db.updater.weekNumber = (db.updater.weekNumber || 1) + 1;
    } else if (!note) {
      note = 'المكتبة محدثة بالكامل. اربط مفتاح TMDB لجلب أفلام جديدة أسبوعياً.';
    }
    db.updater.lastUpdated = now.toISOString();
    db.updater.nextUpdate = new Date(now.getTime() + SEVEN_DAYS_MS).toISOString();
    db.updater.log.unshift({
      at: now.toISOString(),
      trigger,
      addedCount: added.length,
      message: note
    });
    db.updater.log = db.updater.log.slice(0, 20);
    writeStaticDB(db);
    return { added, message: note, status: getUpdateStatus(db) };
  }

  async function staticRequest(url, opts = {}) {
    const db = await ensureSeededDB();
    // Auto-check weekly schedule on load
    if (db.updater.enabled && Date.now() >= Date.parse(db.updater.nextUpdate || 0)) {
      await runStaticWeeklyUpdate(db, 'scheduled');
    }

    const method = (opts.method || 'GET').toUpperCase();
    const path = url.split('?')[0];
    const body = opts.body ? JSON.parse(opts.body) : {};

    if (path === '/api/health') return { ok: true, staticMode: true };

    if (method === 'GET' && path === '/api/movies') {
      const genres = Array.from(new Set(db.movies.flatMap(m => m.genres || [])));
      return { movies: db.movies, total: db.movies.length, genres, updater: getUpdateStatus(db) };
    }

    const viewMatch = path.match(/^\/api\/movies\/([^/]+)\/view$/);
    if (method === 'POST' && viewMatch) {
      const m = db.movies.find(x => x.id === decodeURIComponent(viewMatch[1]));
      if (m) {
        m.views = (m.views || 0) + 1;
        writeStaticDB(db);
        return { views: m.views };
      }
      return { views: 0 };
    }

    const bundleMatch = path.match(/^\/api\/movies\/([^/]+)\/offline-bundle$/);
    if (method === 'GET' && bundleMatch) {
      const m = db.movies.find(x => x.id === decodeURIComponent(bundleMatch[1]));
      if (!m) throw new Error('الفيلم غير موجود');
      return { version: 1, savedAt: new Date().toISOString(), movie: m };
    }

    if (method === 'POST' && path === '/api/auth/register') {
      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (name.length < 2) throw new Error('الاسم قصير جداً (حرفين على الأقل)');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('البريد الإلكتروني غير صحيح');
      if (password.length < 6) throw new Error('كلمة المرور يجب أن تكون 6 أحرف على الأقل');
      if (db.users.some(u => u.email === email)) throw new Error('هذا البريد الإلكتروني مسجّل مسبقاً');
      const salt = randomHex(12);
      const user = {
        id: 'u_' + randomHex(6),
        name,
        email,
        salt,
        passHash: await sha256(salt + ':' + password),
        avatarColor: AVATAR_COLORS[db.users.length % AVATAR_COLORS.length],
        createdAt: new Date().toISOString(),
        favorites: [],
        progress: {},
        ratings: {},
        downloadsMeta: []
      };
      db.users.push(user);
      writeStaticDB(db);
      localStorage.setItem(SESSION_KEY, user.id);
      return { user: sanitizeUser(user), token: 'static-' + user.id };
    }

    if (method === 'POST' && path === '/api/auth/login') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const user = db.users.find(u => u.email === email);
      if (!user) throw new Error('البريد الإلكتروني أو كلمة المرور غير صحيحة');
      const testHash = await sha256(user.salt + ':' + password);
      if (testHash !== user.passHash) throw new Error('البريد الإلكتروني أو كلمة المرور غير صحيحة');
      localStorage.setItem(SESSION_KEY, user.id);
      return { user: sanitizeUser(user), token: 'static-' + user.id };
    }

    if (method === 'POST' && path === '/api/auth/logout') {
      localStorage.removeItem(SESSION_KEY);
      return { ok: true };
    }

    if (method === 'GET' && path === '/api/auth/me') {
      return { user: sanitizeUser(getCurrentUser(db)) };
    }

    const favMatch = path.match(/^\/api\/user\/favorites\/([^/]+)$/);
    if (method === 'POST' && favMatch) {
      const user = getCurrentUser(db);
      if (!user) throw new Error('سجّل الدخول لحفظ الأفلام في قائمتك');
      const id = decodeURIComponent(favMatch[1]);
      user.favorites = user.favorites || [];
      const idx = user.favorites.indexOf(id);
      let saved = false;
      if (idx === -1) { user.favorites.unshift(id); saved = true; }
      else { user.favorites.splice(idx, 1); saved = false; }
      writeStaticDB(db);
      return { saved, favorites: user.favorites };
    }

    if (method === 'POST' && path === '/api/user/progress') {
      const user = getCurrentUser(db);
      if (!user) return { progress: {} };
      const pos = Math.max(0, Number(body.positionSec || 0));
      const dur = Math.max(1, Number(body.durationSec || 60));
      user.progress = user.progress || {};
      user.progress[body.movieId] = {
        positionSec: Math.round(pos),
        durationSec: Math.round(dur),
        percent: Math.min(100, Math.round((pos / dur) * 100)),
        updatedAt: new Date().toISOString()
      };
      writeStaticDB(db);
      return { progress: user.progress };
    }

    if (method === 'POST' && path === '/api/user/rate') {
      const user = getCurrentUser(db);
      if (!user) throw new Error('سجّل الدخول لتقييم الفيلم');
      user.ratings = user.ratings || {};
      user.ratings[body.movieId] = Math.min(10, Math.max(1, Math.round(Number(body.score || 0))));
      writeStaticDB(db);
      return { ratings: user.ratings };
    }

    if (method === 'POST' && path === '/api/user/downloads') {
      const user = getCurrentUser(db);
      if (!user) return { ok: true };
      user.downloadsMeta = user.downloadsMeta || [];
      if (body.action === 'remove') user.downloadsMeta = user.downloadsMeta.filter(x => x !== body.movieId);
      else if (body.movieId && !user.downloadsMeta.includes(body.movieId)) user.downloadsMeta.unshift(body.movieId);
      writeStaticDB(db);
      return { downloadsMeta: user.downloadsMeta };
    }

    if (method === 'GET' && path === '/api/updates/status') {
      return getUpdateStatus(db);
    }

    if (method === 'POST' && path === '/api/updates/check') {
      return await runStaticWeeklyUpdate(db, 'manual');
    }

    if (method === 'POST' && path === '/api/updates/config') {
      if (typeof body.tmdbApiKey === 'string') db.updater.tmdbApiKey = body.tmdbApiKey.trim();
      writeStaticDB(db);
      return { ok: true, status: getUpdateStatus(db) };
    }

    throw new Error('المسار غير متاح');
  }

  // Decide static mode immediately on GitHub Pages or when local backend isn't reachable
  let useStatic = /\.github\.io$/i.test(window.location.hostname) || window.location.protocol === 'file:';

  window.CinemaStaticAdapter = {
    isStatic: () => useStatic,
    setStatic: v => { useStatic = v; },
    request: staticRequest
  };
})();
