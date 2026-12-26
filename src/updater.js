'use strict';

const { loadDB, saveDB, SEVEN_DAYS_MS } = require('./store');

function getUpdateStatus() {
  const db = loadDB();
  const u = db.updater;
  const tmdbKey = process.env.TMDB_API_KEY || u.tmdbApiKey || '';
  return {
    enabled: u.enabled !== false,
    intervalDays: u.intervalDays || 7,
    weekNumber: u.weekNumber || 1,
    lastUpdated: u.lastUpdated,
    nextUpdate: u.nextUpdate,
    remainingInQueue: (db.weeklyQueue || []).length,
    totalMovies: (db.movies || []).length,
    tmdbConfigured: Boolean(tmdbKey),
    log: (u.log || []).slice(0, 12)
  };
}

async function fetchFromTmdb(apiKey) {
  const url = `https://api.themoviedb.org/3/trending/movie/week?language=ar-SA&api_key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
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
      poster: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : '/assets/images/poster_desert_echo.jpg',
      backdrop: item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : '/assets/images/hero_main.jpg',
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

async function runWeeklyUpdate(trigger = 'scheduled') {
  const db = loadDB();
  const now = new Date();
  const tmdbKey = process.env.TMDB_API_KEY || db.updater.tmdbApiKey || '';
  const added = [];
  let source = 'weekly-queue';
  let note = '';

  // Clear previous "addedThisWeek" highlight only if we have fresh items coming in
  if (tmdbKey) {
    try {
      const liveItems = await fetchFromTmdb(tmdbKey);
      const existingIds = new Set(db.movies.map(m => m.id));
      for (const item of liveItems) {
        if (!existingIds.has(item.id)) {
          added.push(item);
        }
      }
      source = 'tmdb-live';
      note = added.length
        ? `تم جلب ${added.length} أفلام حديثة مباشرة من TMDB.`
        : 'تمت مزامنة TMDB ولا توجد أفلام جديدة مضافة اليوم.';
    } catch (err) {
      note = `تعذّر الاتصال بـ TMDB (${err.message})، تم استخدام دفعة المكتبة الأسبوعية.`;
    }
  }

  if (added.length === 0 && (db.weeklyQueue || []).length > 0) {
    const batch = db.weeklyQueue.splice(0, 2);
    const existingIds = new Set(db.movies.map(m => m.id));
    for (const item of batch) {
      if (!existingIds.has(item.id)) {
        added.push({ ...item, addedThisWeek: true, addedAt: now.toISOString() });
      }
    }
    source = 'weekly-queue';
    note = note || `تمت إضافة ${added.length} أفلام جديدة (حديثة وكلاسيكية) في التحديث الأسبوعي رقم ${(db.updater.weekNumber || 1) + 1}.`;
  }

  if (added.length > 0) {
    db.movies.unshift(...added);
    db.updater.weekNumber = (db.updater.weekNumber || 1) + 1;
  } else if (!note) {
    note = 'المكتبة محدثة بالكامل لأحدث إصدارات الأسبوع. اربط مفتاح TMDB لجلب أفلام لا محدودة أسبوعياً.';
  }

  db.updater.lastUpdated = now.toISOString();
  db.updater.nextUpdate = new Date(now.getTime() + SEVEN_DAYS_MS).toISOString();
  db.updater.log.unshift({
    at: now.toISOString(),
    trigger,
    source,
    addedCount: added.length,
    titles: added.map(a => a.titleAr),
    message: note
  });
  db.updater.log = db.updater.log.slice(0, 20);
  saveDB();

  return {
    added,
    message: note,
    status: getUpdateStatus()
  };
}

let timer = null;

function startWeeklyScheduler() {
  if (timer) return;
  // Check once per hour whether 7 days elapsed since last update
  timer = setInterval(async () => {
    try {
      const db = loadDB();
      if (!db.updater.enabled) return;
      const nextMs = Date.parse(db.updater.nextUpdate || 0);
      if (Date.now() >= nextMs) {
        console.log('[WeeklyUpdater] Scheduled weekly refresh triggered...');
        await runWeeklyUpdate('scheduled');
      }
    } catch (err) {
      console.error('[WeeklyUpdater] Error:', err.message);
    }
  }, 60 * 60 * 1000);
  if (timer.unref) timer.unref();
}

module.exports = { getUpdateStatus, runWeeklyUpdate, startWeeklyScheduler };
