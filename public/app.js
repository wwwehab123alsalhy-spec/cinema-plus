'use strict';

/* ============================================
   سينما بلس — Frontend PWA Application
   Features: Auth, Weekly Auto-Update, Offline Downloads (IndexedDB + Cache Storage),
             Smart Player with Arabic Subtitles, iOS Standalone Guide
   ============================================ */

const OFFLINE_CACHE = 'cinemaplus-offline-media-v1';
const IDB_NAME = 'cinemaplus_downloads';
const IDB_STORE = 'movies';

const GUEST_DATA_KEY = 'cinemaplus_guest_data';

function loadGuestData() {
  try {
    const raw = localStorage.getItem(GUEST_DATA_KEY);
    if (raw) return JSON.parse(raw);
  } catch { /* ignore */ }
  return { favorites: [], ratings: {}, progress: {} };
}

function saveGuestData(data) {
  try {
    localStorage.setItem(GUEST_DATA_KEY, JSON.stringify(data));
  } catch { /* ignore */ }
}

function activeDataStore() {
  return state.user || state.guest;
}

const state = {
  movies: [],
  genres: [],
  updater: null,
  user: null,
  guest: loadGuestData(),
  token: localStorage.getItem('cinemaplus_token') || '',
  downloads: new Map(), // movieId -> offline record
  currentView: 'home',
  heroIndex: 0,
  heroTimer: null,
  explore: {
    q: '',
    era: '',
    genre: 'الكل',
    sort: 'featured',
    weekOnly: false
  },
  activeMovie: null,
  player: {
    movie: null,
    isPlaying: false,
    subsEnabled: true,
    speed: 1,
    previewMode: false,
    previewTime: 0,
    previewDuration: 36,
    tickTimer: null,
    progressSaveTimer: null
  },
  authMode: 'login'
};

// ---------------- Helpers ----------------
const $ = id => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function showToast(msg, type = 'info') {
  const wrap = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-8px)';
    el.style.transition = 'opacity 0.2s, transform 0.2s';
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function formatArabicDate(iso) {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('ar-IQ', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString();
  }
}

function daysUntil(iso) {
  if (!iso) return 7;
  const diff = Date.parse(iso) - Date.now();
  return Math.max(0, Math.ceil(diff / (1000 * 60 * 60 * 24)));
}

function apiHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (state.token) h.Authorization = `Bearer ${state.token}`;
  return h;
}

async function apiFetch(url, opts = {}) {
  const adapter = window.CinemaStaticAdapter;
  if (adapter?.isStatic()) {
    return adapter.request(url, opts);
  }
  try {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...opts,
      headers: { ...apiHeaders(), ...(opts.headers || {}) }
    });
    const contentType = res.headers.get('content-type') || '';
    if (res.status === 404 && !contentType.includes('application/json') && adapter) {
      adapter.setStatic(true);
      return adapter.request(url, opts);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  } catch (err) {
    if (adapter && err.name === 'TypeError') {
      adapter.setStatic(true);
      return adapter.request(url, opts);
    }
    throw err;
  }
}

// ---------------- IndexedDB Offline Store ----------------
function openDownloadsDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function loadDownloadsFromIDB() {
  try {
    const db = await openDownloadsDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.getAll();
      req.onsuccess = () => {
        state.downloads.clear();
        for (const rec of req.result || []) {
          state.downloads.set(rec.id, rec);
        }
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('IndexedDB unavailable:', err);
  }
}

async function saveDownloadToIDB(record) {
  const db = await openDownloadsDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(record);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function removeDownloadFromIDB(movieId) {
  const db = await openDownloadsDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).delete(movieId);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

// ---------------- Offline Download Engine ----------------
async function downloadMovieOffline(movie, onProgress) {
  const report = (pct, label) => {
    if (typeof onProgress === 'function') onProgress(pct, label);
  };

  if (state.downloads.has(movie.id)) {
    showToast('هذا الفيلم محفوظ مسبقاً في التنزيلات');
    return;
  }

  report(8, 'جاري تجهيز حزمة الفيلم…');
  const cache = await caches.open(OFFLINE_CACHE);

  // 1. Cache metadata & Arabic subtitles bundle
  const bundleUrl = `/api/movies/${encodeURIComponent(movie.id)}/offline-bundle`;
  let bundleData = { movie, savedAt: new Date().toISOString() };
  if (!window.CinemaStaticAdapter?.isStatic()) {
    try {
      const bRes = await fetch(bundleUrl);
      if (bRes.ok) {
        await cache.put(bundleUrl, bRes.clone());
        bundleData = await bRes.json();
      }
    } catch {
      // proceed with in-memory movie data
    }
  }
  report(28, 'تم حفظ البيانات والترجمة العربية…');

  // 2. Cache poster & backdrop locally for crisp offline viewing
  for (const imgUrl of [movie.poster, movie.backdrop].filter(Boolean)) {
    try {
      const iRes = await fetch(imgUrl);
      if (iRes.ok) await cache.put(imgUrl, iRes.clone());
    } catch {
      // ignore if offline
    }
  }
  report(52, 'تم حفظ الأغلفة… جاري حفظ الفيديو إن أمكن…');

  // 3. Try caching remote video stream (with short timeout so UI never hangs)
  let videoCached = false;
  let storedBytes = Math.round((movie.sizeMb || 18) * 1024 * 1024);
  if (movie.videoUrl) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 9000);
      const vRes = await fetch(movie.videoUrl, { signal: controller.signal, mode: 'cors' });
      clearTimeout(timeout);
      if (vRes.ok && vRes.headers.get('content-type')?.includes('video')) {
        const total = Number(vRes.headers.get('content-length') || 0);
        // Only cache videos <= 85MB automatically for iOS Safari safety
        if (!total || total <= 85 * 1024 * 1024) {
          await cache.put(movie.videoUrl, vRes.clone());
          videoCached = true;
          if (total > 0) storedBytes = total;
        }
      }
    } catch {
      videoCached = false;
    }
  }
  report(86, 'جاري فهرسة الملف داخل الجهاز…');

  const record = {
    id: movie.id,
    movie: bundleData.movie || movie,
    downloadedAt: new Date().toISOString(),
    sizeMb: Math.max(1, Math.round((videoCached ? storedBytes : 2_400_000) / (1024 * 1024) * 10) / 10),
    videoCached,
    modeLabel: videoCached ? 'فيديو كامل + ترجمة بدون نت' : 'معاينة + غلاف + ترجمة بدون نت'
  };

  await saveDownloadToIDB(record);
  state.downloads.set(movie.id, record);

  // Sync download metadata with server if signed in
  if (state.user) {
    apiFetch('/api/user/downloads', {
      method: 'POST',
      body: JSON.stringify({ movieId: movie.id, action: 'add' })
    }).catch(() => {});
  }

  report(100, 'اكتمل الحفظ بنجاح!');
  updateDownloadBadges();
  renderAllViews();
  showToast(`تم تنزيل "${movie.titleAr}" بنجاح`, 'success');
}

async function deleteDownload(movieId) {
  const rec = state.downloads.get(movieId);
  if (!rec) return;
  try {
    const cache = await caches.open(OFFLINE_CACHE);
    await cache.delete(`/api/movies/${encodeURIComponent(movieId)}/offline-bundle`);
    if (rec.movie?.videoUrl) await cache.delete(rec.movie.videoUrl);
  } catch {
    // ignore
  }
  await removeDownloadFromIDB(movieId);
  state.downloads.delete(movieId);
  if (state.user) {
    apiFetch('/api/user/downloads', {
      method: 'POST',
      body: JSON.stringify({ movieId, action: 'remove' })
    }).catch(() => {});
  }
  updateDownloadBadges();
  renderAllViews();
  if (state.activeMovie?.id === movieId) updateDetailDownloadButton();
  showToast('تم حذف الفيلم من التنزيلات');
}

function updateDownloadBadges() {
  const count = state.downloads.size;
  for (const id of ['dlBadgeDesktop', 'dlBadgeMobile']) {
    const el = $(id);
    if (!el) continue;
    el.hidden = count === 0;
    el.textContent = String(count);
  }
}

// ---------------- Data Loading ----------------
async function fetchCatalog() {
  try {
    const data = await apiFetch('/api/movies');
    state.movies = data.movies || [];
    state.genres = data.genres || [];
    state.updater = data.updater || null;
  } catch (err) {
    // Fallback to offline downloaded catalog when no internet
    if (state.downloads.size > 0) {
      state.movies = Array.from(state.downloads.values()).map(d => d.movie);
      state.genres = Array.from(new Set(state.movies.flatMap(m => m.genres || [])));
    } else {
      showToast('تعذّر تحميل القائمة حالياً', 'error');
    }
  }
}

async function fetchCurrentUser() {
  try {
    const data = await apiFetch('/api/auth/me');
    state.user = data.user || null;
  } catch {
    state.user = null;
  }
  updateAuthUI();
}

// ---------------- Navigation ----------------
function switchView(viewName) {
  state.currentView = viewName;
  document.querySelectorAll('.view').forEach(v => {
    v.classList.toggle('active', v.dataset.view === viewName);
  });
  document.querySelectorAll('.desktop-nav .nav-link, .bottom-nav .bnav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (viewName === 'explore') renderExplore();
  if (viewName === 'downloads') renderDownloads();
  if (viewName === 'mylist') renderMyList();
  if (viewName === 'profile') renderProfile();
}

// ---------------- Hero Showcase ----------------
function getHeroMovies() {
  const featured = state.movies.filter(m => m.featured);
  return featured.length ? featured : state.movies.slice(0, 4);
}

function renderHero() {
  const heroes = getHeroMovies();
  if (!heroes.length) return;
  if (state.heroIndex >= heroes.length) state.heroIndex = 0;
  const m = heroes[state.heroIndex];

  $('heroBackdrop').style.backgroundImage = `url('${m.backdrop || m.poster}')`;
  $('heroTitle').textContent = m.titleAr;
  $('heroDesc').textContent = m.description;
  $('heroMetaTop').innerHTML = `
    ${m.addedThisWeek ? '<span class="meta-tag accent">جديد هذا الأسبوع</span>' : ''}
    <span class="meta-tag gold">★ ${m.rating}</span>
    <span class="meta-tag">${escapeHtml(m.quality)}</span>
    <span>${m.year}</span>
    <span>•</span>
    <span>${m.durationMin} دقيقة</span>
    <span>•</span>
    <span>${escapeHtml((m.genres || [])[0] || '')}</span>
  `;

  const isDl = state.downloads.has(m.id);
  $('heroDownloadBtn').innerHTML = isDl
    ? `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg><span>محفوظ</span>`
    : `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg><span>تنزيل</span>`;

  $('heroPlayBtn').onclick = () => openPlayer(m);
  $('heroDownloadBtn').onclick = () => isDl ? switchView('downloads') : downloadMovieOffline(m);
  $('heroInfoBtn').onclick = () => openMovieDetail(m);

  const dotsWrap = $('heroDots');
  dotsWrap.innerHTML = heroes
    .map((_, idx) => `<button class="hero-dot ${idx === state.heroIndex ? 'active' : ''}" data-idx="${idx}" aria-label="عرض مميز ${idx + 1}"></button>`)
    .join('');
  dotsWrap.querySelectorAll('.hero-dot').forEach(dot => {
    dot.onclick = () => {
      state.heroIndex = Number(dot.dataset.idx);
      renderHero();
      restartHeroTimer();
    };
  });
}

function restartHeroTimer() {
  if (state.heroTimer) clearInterval(state.heroTimer);
  state.heroTimer = setInterval(() => {
    if (state.currentView !== 'home') return;
    const heroes = getHeroMovies();
    if (heroes.length < 2) return;
    state.heroIndex = (state.heroIndex + 1) % heroes.length;
    renderHero();
  }, 7000);
}

// ---------------- Movie Card Builder ----------------
function createMovieCard(movie) {
  const el = document.createElement('article');
  el.className = 'movie-card';
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.setAttribute('aria-label', `${movie.titleAr} (${movie.year})`);

  const isDl = state.downloads.has(movie.id);
  const progress = activeDataStore().progress?.[movie.id];

  el.innerHTML = `
    <div class="poster-wrap">
      <img src="${escapeHtml(movie.poster)}" alt="${escapeHtml(movie.titleAr)}" loading="lazy" />
      <div class="poster-top-row">
        <span class="card-badge ${movie.addedThisWeek ? 'week' : ''}">${movie.addedThisWeek ? 'جديد' : escapeHtml(movie.quality)}</span>
        <span class="card-rating">★ ${movie.rating}</span>
      </div>
      ${isDl ? `<span class="card-dl-mark" title="محفوظ بدون نت"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg></span>` : ''}
      ${progress && progress.percent > 2 ? `<div class="card-progress"><span style="width:${progress.percent}%"></span></div>` : ''}
    </div>
    <div class="card-title">${escapeHtml(movie.titleAr)}</div>
    <div class="card-sub">
      <span>${movie.year}</span>
      <span>•</span>
      <span>${escapeHtml((movie.genres || [])[0] || '')}</span>
    </div>
  `;

  el.onclick = () => openMovieDetail(movie);
  el.onkeydown = e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openMovieDetail(movie);
    }
  };
  return el;
}

function fillRow(rowId, list) {
  const row = $(rowId);
  if (!row) return;
  row.innerHTML = '';
  for (const m of list) {
    row.appendChild(createMovieCard(m));
  }
}

// ---------------- Render Views ----------------
function renderHome() {
  renderHero();

  // Weekly strip text
  if (state.updater) {
    const days = daysUntil(state.updater.nextUpdate);
    $('weeklyStripTitle').textContent = `الأسبوع ${state.updater.weekNumber} — ${state.movies.length} فيلماً في المكتبة`;
    $('weeklyStripSub').textContent = `آخر تحديث: ${formatArabicDate(state.updater.lastUpdated)} • التحديث القادم خلال ${days} أيام`;
  }

  // Continue watching
  const progressMap = activeDataStore().progress || {};
  const continueIds = Object.entries(progressMap)
    .sort((a, b) => Date.parse(b[1].updatedAt || 0) - Date.parse(a[1].updatedAt || 0))
    .map(([id]) => id);
  const continueList = continueIds.map(id => state.movies.find(m => m.id === id)).filter(Boolean);
  $('continueSection').hidden = continueList.length === 0;
  fillRow('continueRow', continueList);

  const weekly = state.movies.filter(m => m.addedThisWeek);
  const modern = state.movies.filter(m => m.era === 'modern');
  const classic = state.movies.filter(m => m.era === 'classic');
  const popular = state.movies.slice().sort((a, b) => (b.views || 0) - (a.views || 0));

  fillRow('weeklyRow', weekly.length ? weekly : state.movies.slice(0, 6));
  fillRow('modernRow', modern);
  fillRow('classicRow', classic);
  fillRow('popularRow', popular);
}

function renderGenreChips() {
  const wrap = $('genreChips');
  const all = ['الكل', ...state.genres];
  wrap.innerHTML = all
    .map(g => `<button class="chip ${state.explore.genre === g ? 'active' : ''}" data-genre="${escapeHtml(g)}">${escapeHtml(g)}</button>`)
    .join('');
  wrap.querySelectorAll('.chip').forEach(btn => {
    btn.onclick = () => {
      state.explore.genre = btn.dataset.genre;
      state.explore.weekOnly = false;
      renderExplore();
    };
  });
}

function renderExplore() {
  renderGenreChips();
  $('exploreSearchInput').value = state.explore.q;
  $('clearSearchBtn').hidden = !state.explore.q;
  $('exploreSortSelect').value = state.explore.sort;
  document.querySelectorAll('#view-explore .seg-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.era === state.explore.era);
  });

  const q = state.explore.q.trim().toLowerCase();
  let list = state.movies.slice();
  if (state.explore.weekOnly) list = list.filter(m => m.addedThisWeek);
  if (state.explore.era) list = list.filter(m => m.era === state.explore.era);
  if (state.explore.genre && state.explore.genre !== 'الكل') {
    list = list.filter(m => (m.genres || []).includes(state.explore.genre));
  }
  if (q) {
    list = list.filter(m =>
      [m.titleAr, m.titleEn, m.director, String(m.year), ...(m.genres || []), ...(m.cast || [])]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }
  switch (state.explore.sort) {
    case 'rating': list.sort((a, b) => b.rating - a.rating); break;
    case 'year': list.sort((a, b) => b.year - a.year); break;
    case 'oldest': list.sort((a, b) => a.year - b.year); break;
    case 'views': list.sort((a, b) => (b.views || 0) - (a.views || 0)); break;
    default: list.sort((a, b) => Number(Boolean(b.addedThisWeek)) - Number(Boolean(a.addedThisWeek)) || b.rating - a.rating);
  }

  $('exploreResultsMeta').textContent = state.explore.weekOnly
    ? `مضاف هذا الأسبوع — ${list.length} أفلام`
    : `عدد النتائج: ${list.length} أفلام`;

  const grid = $('exploreGrid');
  grid.innerHTML = '';
  if (!list.length) {
    grid.innerHTML = `
      <div class="empty-state" style="grid-column:1/-1">
        <h3>لا توجد نتائج مطابقة</h3>
        <p>جرّب البحث بكلمة أخرى أو إعادة ضبط الفلاتر.</p>
        <button class="btn btn-secondary" id="resetFiltersBtn">عرض جميع الأفلام</button>
      </div>
    `;
    $('resetFiltersBtn').onclick = () => {
      state.explore = { q: '', era: '', genre: 'الكل', sort: 'featured', weekOnly: false };
      renderExplore();
    };
    return;
  }
  for (const m of list) grid.appendChild(createMovieCard(m));
}

function renderDownloads() {
  const list = Array.from(state.downloads.values()).sort((a, b) => Date.parse(b.downloadedAt) - Date.parse(a.downloadedAt));
  const totalMb = list.reduce((sum, item) => sum + (item.sizeMb || 0), 0);
  const quotaMb = 500;
  $('storageCountLabel').textContent = `${list.length} ${list.length === 1 ? 'فيلم محفوظ' : 'أفلام محفوظة'}`;
  $('storageMbLabel').textContent = `${totalMb.toFixed(1)} MB`;
  $('storageFill').style.width = `${Math.min(100, (totalMb / quotaMb) * 100)}%`;

  const wrap = $('downloadsList');
  if (!list.length) {
    wrap.innerHTML = `
      <div class="empty-state">
        <svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>
        <h3>لا توجد أفلام منزّلة بعد</h3>
        <p>افتح أي فيلم واضغط «تنزيل» لحفظه ومشاهدته لاحقاً بدون إنترنت.</p>
        <button class="btn btn-primary" id="browseForDlBtn">تصفح الأفلام</button>
      </div>
    `;
    $('browseForDlBtn').onclick = () => switchView('explore');
    return;
  }

  wrap.innerHTML = '';
  for (const item of list) {
    const m = item.movie;
    const row = document.createElement('div');
    row.className = 'dl-item';
    row.innerHTML = `
      <img src="${escapeHtml(m.poster)}" alt="${escapeHtml(m.titleAr)}" class="dl-thumb" />
      <div class="dl-info">
        <h3>${escapeHtml(m.titleAr)}</h3>
        <div class="dl-meta">${m.year} • ${escapeHtml(m.quality)} • <span dir="ltr">${item.sizeMb.toFixed(1)} MB</span></div>
        <span class="dl-status-ok">✓ ${escapeHtml(item.modeLabel || 'محفوظ محلياً')}</span>
      </div>
      <div class="dl-actions">
        <button class="btn btn-primary" data-play="${escapeHtml(m.id)}">تشغيل</button>
        <button class="btn btn-ghost" data-del="${escapeHtml(m.id)}">حذف</button>
      </div>
    `;
    row.querySelector('[data-play]').onclick = () => openPlayer(m, true);
    row.querySelector('[data-del]').onclick = () => deleteDownload(m.id);
    wrap.appendChild(row);
  }
}

function renderMyList() {
  const wrap = $('mylistContent');
  const favIds = activeDataStore().favorites || [];
  const favMovies = favIds.map(id => state.movies.find(m => m.id === id)).filter(Boolean);
  if (!favMovies.length) {
    wrap.innerHTML = `
      <div class="empty-state">
        <svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>
        <h3>قائمتك فارغة حالياً</h3>
        <p>اضغط على زر «قائمتي» داخل أي فيلم لإضافته هنا بدون الحاجة لتسجيل الدخول.</p>
        <button class="btn btn-secondary" id="mylistExploreBtn">استكشف المكتبة</button>
      </div>
    `;
    $('mylistExploreBtn').onclick = () => switchView('explore');
    return;
  }

  const grid = document.createElement('div');
  grid.className = 'movie-grid';
  for (const m of favMovies) grid.appendChild(createMovieCard(m));
  wrap.innerHTML = '';
  wrap.appendChild(grid);
}

function renderProfile() {
  const wrap = $('profileContent');
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const store = activeDataStore();
  const favCount = store.favorites?.length || 0;
  const dlCount = state.downloads.size;
  const ratedCount = Object.keys(store.ratings || {}).length;

  wrap.innerHTML = `
    <div class="profile-wrap">
      <div class="profile-card">
        ${state.user ? `
          <div class="profile-head">
            <div class="avatar-circle" style="background:${escapeHtml(state.user.avatarColor || '#E52836')}">${escapeHtml((state.user.name || 'م').charAt(0))}</div>
            <div>
              <h3 style="font-size:1.18rem">${escapeHtml(state.user.name)}</h3>
              <span style="color:var(--text-secondary);font-size:0.86rem" dir="ltr">${escapeHtml(state.user.email)}</span>
            </div>
          </div>
          <div class="profile-stats">
            <div class="stat-tile"><strong>${favCount}</strong><span>قائمتي</span></div>
            <div class="stat-tile"><strong>${dlCount}</strong><span>التنزيلات</span></div>
            <div class="stat-tile"><strong>${ratedCount}</strong><span>تقييماتي</span></div>
          </div>
        ` : `
          <div class="profile-head" style="justify-content:space-between;flex-wrap:wrap">
            <div>
              <h3 style="font-size:1.15rem">وضع الزائر (تسجيل الدخول اختياري)</h3>
              <span style="color:var(--text-secondary);font-size:0.86rem">كل الميزات تعمل الآن مباشرة بدون حساب، ومحفوظاتك تُخزّن على جهازك.</span>
            </div>
            <button class="btn btn-secondary" id="profileSignInBtn">تسجيل الدخول (اختياري)</button>
          </div>
          <div class="profile-stats">
            <div class="stat-tile"><strong>${favCount}</strong><span>قائمتي</span></div>
            <div class="stat-tile"><strong>${dlCount}</strong><span>التنزيلات</span></div>
            <div class="stat-tile"><strong>${ratedCount}</strong><span>تقييماتي</span></div>
          </div>
        `}
      </div>

      <div class="profile-card">
        <div class="menu-list">
          <button class="menu-row" id="profInstallRow">
            <div>تثبيت التطبيق على الآيفون<small>${isStandalone ? 'التطبيق يعمل الآن بوضع التثبيت المستقل' : 'إضافة إلى الشاشة الرئيسية عبر Safari'}</small></div>
            <span>←</span>
          </button>
          <button class="menu-row" id="profUpdatesRow">
            <div>مركز التحديث الأسبوعي<small>الأسبوع ${state.updater?.weekNumber || 1} • فحص الأفلام الجديدة أو ربط TMDB</small></div>
            <span>←</span>
          </button>
          <button class="menu-row" id="profDownloadsRow">
            <div>إدارة التنزيلات<small>${dlCount} ملفات محفوظة بدون نت</small></div>
            <span>←</span>
          </button>
          ${state.user ? `
            <button class="menu-row danger" id="profLogoutRow">
              <div>تسجيل الخروج<small>إنهاء الجلسة الحالية على هذا الجهاز</small></div>
              <span>←</span>
            </button>
          ` : ''}
        </div>
      </div>
    </div>
  `;

  if ($('profileSignInBtn')) $('profileSignInBtn').onclick = () => openAuthModal('login');
  $('profInstallRow').onclick = openInstallModal;
  $('profUpdatesRow').onclick = openUpdatesModal;
  $('profDownloadsRow').onclick = () => switchView('downloads');
  if ($('profLogoutRow')) $('profLogoutRow').onclick = logout;
}

function renderAllViews() {
  renderHome();
  if (state.currentView === 'explore') renderExplore();
  if (state.currentView === 'downloads') renderDownloads();
  if (state.currentView === 'mylist') renderMyList();
  if (state.currentView === 'profile') renderProfile();
}

function updateAuthUI() {
  const chip = $('topAuthBtn');
  if (state.user) {
    chip.classList.add('logged-in');
    chip.innerHTML = `<span>${escapeHtml(state.user.name.split(' ')[0])}</span>`;
  } else {
    chip.classList.remove('logged-in');
    chip.innerHTML = `<span>تسجيل الدخول</span>`;
  }
}

// ---------------- Movie Detail Modal ----------------
function openMovieDetail(movie) {
  state.activeMovie = movie;
  $('detailBackdrop').src = movie.backdrop || movie.poster;
  $('detailBackdrop').alt = movie.titleAr;
  $('modalTitle').textContent = movie.titleAr;
  $('detailTitleEn').textContent = `${movie.titleEn || ''} (${movie.year})`;
  $('detailDesc').textContent = movie.description;

  $('detailBadges').innerHTML = `
    ${movie.addedThisWeek ? '<span class="meta-tag accent">جديد هذا الأسبوع</span>' : ''}
    <span class="meta-tag gold">★ ${movie.rating}</span>
    <span class="meta-tag">${escapeHtml(movie.quality)}</span>
    <span class="meta-tag">${escapeHtml(movie.ageRating || 'PG')}</span>
    <span class="meta-tag">${movie.era === 'classic' ? 'كلاسيك' : 'حديث'}</span>
  `;

  $('detailSpecs').innerHTML = `
    <div><span class="spec-label">التصنيف</span>${escapeHtml((movie.genres || []).join('، '))}</div>
    <div><span class="spec-label">المدة</span>${movie.durationMin} دقيقة</div>
    <div><span class="spec-label">المخرج</span>${escapeHtml(movie.director || '—')}</div>
    <div><span class="spec-label">اللغة</span>${escapeHtml(movie.language || 'مترجم عربي')}</div>
    <div><span class="spec-label">المشاهدات</span>${Number(movie.views || 0).toLocaleString('ar-IQ')}</div>
    <div><span class="spec-label">الطاقم</span>${escapeHtml((movie.cast || []).join('، ') || '—')}</div>
  `;

  $('detailLicense').textContent = `الترخيص / المصدر: ${movie.license || 'Demo Showcase'}`;
  $('detailDlProgress').hidden = true;

  updateDetailDownloadButton();
  updateDetailFavButton();
  renderDetailRatingStars(movie.id);

  $('detailPlayBtn').onclick = () => {
    closeModal('movieModal');
    openPlayer(movie);
  };
  $('detailDownloadBtn').onclick = () => {
    if (state.downloads.has(movie.id)) {
      closeModal('movieModal');
      switchView('downloads');
      return;
    }
    const progWrap = $('detailDlProgress');
    progWrap.hidden = false;
    downloadMovieOffline(movie, (pct, label) => {
      $('detailDlStatus').textContent = label;
      $('detailDlPercent').textContent = `${pct}%`;
      $('detailDlFill').style.width = `${pct}%`;
      if (pct >= 100) {
        updateDetailDownloadButton();
        setTimeout(() => { progWrap.hidden = true; }, 1200);
      }
    });
  };
  $('detailFavBtn').onclick = () => toggleFavorite(movie.id);

  $('movieModal').hidden = false;
}

function updateDetailDownloadButton() {
  if (!state.activeMovie) return;
  const saved = state.downloads.has(state.activeMovie.id);
  $('detailDownloadLabel').textContent = saved ? 'محفوظ (عرض)' : 'تنزيل';
}

function updateDetailFavButton() {
  if (!state.activeMovie) return;
  const saved = Boolean(activeDataStore().favorites?.includes(state.activeMovie.id));
  $('detailFavLabel').textContent = saved ? 'في قائمتي ✓' : 'قائمتي';
}

function renderDetailRatingStars(movieId) {
  const wrap = $('detailRatingStars');
  const current = activeDataStore().ratings?.[movieId] || 0;
  wrap.innerHTML = '';
  for (let i = 1; i <= 10; i++) {
    const b = document.createElement('button');
    b.className = `star-btn ${i <= current ? 'active' : ''}`;
    b.textContent = String(i);
    b.onclick = () => rateMovie(movieId, i);
    wrap.appendChild(b);
  }
}

async function toggleFavorite(movieId) {
  if (!state.user) {
    const list = state.guest.favorites || [];
    const idx = list.indexOf(movieId);
    let saved = false;
    if (idx === -1) { list.unshift(movieId); saved = true; }
    else { list.splice(idx, 1); saved = false; }
    state.guest.favorites = list;
    saveGuestData(state.guest);
    updateDetailFavButton();
    if (state.currentView === 'mylist') renderMyList();
    showToast(saved ? 'أضيف إلى قائمتك على هذا الجهاز' : 'أزيل من قائمتك', 'success');
    return;
  }
  try {
    const data = await apiFetch(`/api/user/favorites/${encodeURIComponent(movieId)}`, { method: 'POST' });
    state.user.favorites = data.favorites;
    updateDetailFavButton();
    if (state.currentView === 'mylist') renderMyList();
    showToast(data.saved ? 'أضيف إلى قائمتك المفضلة' : 'أزيل من قائمتك', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function rateMovie(movieId, score) {
  if (!state.user) {
    state.guest.ratings = state.guest.ratings || {};
    state.guest.ratings[movieId] = score;
    saveGuestData(state.guest);
    renderDetailRatingStars(movieId);
    showToast(`تم تسجيل تقييمك: ${score}/10`, 'success');
    return;
  }
  try {
    const data = await apiFetch('/api/user/rate', {
      method: 'POST',
      body: JSON.stringify({ movieId, score })
    });
    state.user.ratings = data.ratings;
    renderDetailRatingStars(movieId);
    showToast(`تم تسجيل تقييمك: ${score}/10`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ---------------- Smart Video Player ----------------
function openPlayer(movie, preferOffline = false) {
  const p = state.player;
  p.movie = movie;
  p.previewMode = false;
  p.isPlaying = false;
  p.speed = 1;
  p.previewTime = 0;

  $('playerTitle').textContent = movie.titleAr;
  $('playerSubtitleMeta').textContent = `${movie.year} • ${movie.quality} • ${movie.durationMin} دقيقة`;
  $('speedBtn').textContent = '1x';
  $('toggleSubsBtn').classList.toggle('active', p.subsEnabled);

  const isSavedOffline = state.downloads.has(movie.id);
  const badge = $('playerSourceBadge');
  badge.textContent = preferOffline || !navigator.onLine ? 'تشغيل بدون نت' : (isSavedOffline ? 'محفوظ / مباشر' : 'بث مباشر');
  badge.classList.toggle('offline', preferOffline || !navigator.onLine || isSavedOffline);

  const video = $('videoEl');
  const preview = $('previewStage');
  video.hidden = false;
  preview.hidden = true;
  $('previewBackdrop').src = movie.backdrop || movie.poster;

  // Record view count quietly
  apiFetch(`/api/movies/${encodeURIComponent(movie.id)}/view`, { method: 'POST' }).catch(() => {});

  // Restore saved progress
  const savedPos = activeDataStore().progress?.[movie.id]?.positionSec || 0;

  video.src = movie.videoUrl || '';
  video.playbackRate = 1;

  const activatePreviewFallback = reasonText => {
    if (p.previewMode) return;
    p.previewMode = true;
    video.pause();
    video.hidden = true;
    preview.hidden = false;
    $('previewStatusNote').textContent = reasonText;
    p.previewDuration = Math.max(30, (movie.subtitles?.[movie.subtitles.length - 1]?.end || 30) + 4);
    p.previewTime = savedPos < p.previewDuration ? savedPos : 0;
    startPreviewPlayback();
  };

  video.onerror = () => {
    activatePreviewFallback(
      preferOffline || !navigator.onLine
        ? 'وضع بدون إنترنت — عرض الغلاف مع الترجمة العربية المحفوظة'
        : 'تعذّر بث الرابط الخارجي حالياً — وضع المعاينة السينمائية مع الترجمة العربية'
    );
  };

  video.onloadedmetadata = () => {
    if (p.previewMode) return;
    if (savedPos > 2 && savedPos < video.duration - 5) {
      video.currentTime = savedPos;
    }
    updatePlayerUI(video.currentTime, video.duration);
  };

  video.ontimeupdate = () => {
    if (p.previewMode) return;
    updatePlayerUI(video.currentTime, video.duration || 1);
  };

  video.onplay = () => {
    p.isPlaying = true;
    updatePlayIcon();
  };
  video.onpause = () => {
    p.isPlaying = false;
    updatePlayIcon();
  };

  $('playerOverlay').hidden = false;
  document.body.style.overflow = 'hidden';

  if (preferOffline && !state.downloads.get(movie.id)?.videoCached) {
    activatePreviewFallback('تشغيل محلي بدون إنترنت — الغلاف والترجمة العربية محفوظة');
  } else {
    video.play().catch(() => {
      // Autoplay blocked or unreachable — activate graceful preview mode after short grace
      activatePreviewFallback('وضع المعاينة السينمائية التفاعلية مع الترجمة العربية (اضغط تشغيل)');
    });
  }

  // Save watch progress periodically
  if (p.progressSaveTimer) clearInterval(p.progressSaveTimer);
  p.progressSaveTimer = setInterval(() => {
    if (!p.movie) return;
    const pos = p.previewMode ? p.previewTime : video.currentTime;
    const dur = p.previewMode ? p.previewDuration : (video.duration || 1);
    if (pos > 2) {
      if (!state.user) {
        state.guest.progress = state.guest.progress || {};
        state.guest.progress[p.movie.id] = {
          positionSec: Math.round(pos),
          durationSec: Math.round(dur),
          percent: Math.min(100, Math.round((pos / dur) * 100)),
          updatedAt: new Date().toISOString()
        };
        saveGuestData(state.guest);
        return;
      }
      apiFetch('/api/user/progress', {
        method: 'POST',
        body: JSON.stringify({ movieId: p.movie.id, positionSec: pos, durationSec: dur })
      })
        .then(d => { state.user.progress = d.progress; })
        .catch(() => {});
    }
  }, 8000);
}

function startPreviewPlayback() {
  const p = state.player;
  p.isPlaying = true;
  $('previewStage').classList.add('playing');
  updatePlayIcon();
  updatePlayerUI(p.previewTime, p.previewDuration);
  if (p.tickTimer) clearInterval(p.tickTimer);
  p.tickTimer = setInterval(() => {
    if (!p.isPlaying) return;
    p.previewTime += 0.25 * p.speed;
    if (p.previewTime >= p.previewDuration) p.previewTime = 0;
    updatePlayerUI(p.previewTime, p.previewDuration);
  }, 250);
}

function updatePlayerUI(current, duration) {
  const dur = Math.max(1, duration || 1);
  $('playerCurrentTime').textContent = formatTime(current);
  $('playerDuration').textContent = formatTime(dur);
  $('playerSeek').value = String((current / dur) * 100);

  // Sync Arabic subtitle cues
  const subs = state.player.movie?.subtitles || [];
  const box = $('subtitleBox');
  if (state.player.subsEnabled && subs.length) {
    const t = current % Math.max(30, subs[subs.length - 1].end + 3);
    const cue = subs.find(s => t >= s.start && t <= s.end);
    if (cue) {
      $('subtitleText').textContent = cue.text;
      box.hidden = false;
      return;
    }
  }
  box.hidden = true;
}

function updatePlayIcon() {
  $('playPauseIcon').innerHTML = state.player.isPlaying
    ? '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>'
    : '<polygon points="6 4 20 12 6 20 6 4"/>';
}

function closePlayer() {
  const p = state.player;
  if (p.tickTimer) clearInterval(p.tickTimer);
  if (p.progressSaveTimer) clearInterval(p.progressSaveTimer);
  const video = $('videoEl');
  // Save final progress snapshot
  if (p.movie) {
    const pos = p.previewMode ? p.previewTime : video.currentTime;
    const dur = p.previewMode ? p.previewDuration : (video.duration || 1);
    if (pos > 1) {
      if (!state.user) {
        state.guest.progress = state.guest.progress || {};
        state.guest.progress[p.movie.id] = {
          positionSec: Math.round(pos),
          durationSec: Math.round(dur),
          percent: Math.min(100, Math.round((pos / dur) * 100)),
          updatedAt: new Date().toISOString()
        };
        saveGuestData(state.guest);
        renderHome();
      } else {
        apiFetch('/api/user/progress', {
          method: 'POST',
          body: JSON.stringify({ movieId: p.movie.id, positionSec: pos, durationSec: dur })
        })
          .then(d => { state.user.progress = d.progress; renderHome(); })
          .catch(() => {});
      }
    }
  }
  video.pause();
  video.removeAttribute('src');
  video.load();
  $('previewStage').classList.remove('playing');
  $('playerOverlay').hidden = true;
  document.body.style.overflow = '';
  p.movie = null;
}

// ---------------- Auth Modal ----------------
function openAuthModal(mode = 'login') {
  state.authMode = mode;
  const isReg = mode === 'register';
  $('authTabLogin').classList.toggle('active', !isReg);
  $('authTabRegister').classList.toggle('active', isReg);
  $('authModalTitle').textContent = isReg ? 'إنشاء حساب جديد' : 'تسجيل الدخول';
  $('authSubmitBtn').textContent = isReg ? 'إنشاء الحساب' : 'تسجيل الدخول';
  $('nameFieldGroup').hidden = !isReg;
  $('authError').hidden = true;
  $('authModal').hidden = false;
}

async function handleAuthSubmit(e) {
  e.preventDefault();
  const isReg = state.authMode === 'register';
  const name = $('authName').value.trim();
  const email = $('authEmail').value.trim();
  const password = $('authPassword').value;
  const errEl = $('authError');
  errEl.hidden = true;

  try {
    const endpoint = isReg ? '/api/auth/register' : '/api/auth/login';
    const data = await apiFetch(endpoint, {
      method: 'POST',
      body: JSON.stringify(isReg ? { name, email, password } : { email, password })
    });
    state.user = data.user;
    if (data.token) {
      state.token = data.token;
      localStorage.setItem('cinemaplus_token', data.token);
    }
    updateAuthUI();
    closeModal('authModal');
    renderAllViews();
    showToast(`أهلاً بك ${state.user.name}`, 'success');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
}

async function logout() {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' });
  } catch {
    // ignore
  }
  state.user = null;
  state.token = '';
  localStorage.removeItem('cinemaplus_token');
  updateAuthUI();
  renderAllViews();
  showToast('تم تسجيل الخروج بنجاح');
}

// ---------------- Weekly Updates Modal ----------------
function openUpdatesModal() {
  renderUpdatesModal();
  $('updatesModal').hidden = false;
}

function renderUpdatesModal() {
  const u = state.updater;
  if (!u) return;
  $('updatesStats').innerHTML = `
    <div class="stat-tile"><strong>${u.totalMovies}</strong><span>إجمالي الأفلام</span></div>
    <div class="stat-tile"><strong>الأسبوع ${u.weekNumber}</strong><span>رقم الإصدار</span></div>
    <div class="stat-tile"><strong>${daysUntil(u.nextUpdate)} أيام</strong><span>للتحديث التلقائي القادم</span></div>
    <div class="stat-tile"><strong>${u.remainingInQueue}</strong><span>في طابور الإصدار</span></div>
  `;
  $('tmdbStatusHint').textContent = u.tmdbConfigured
    ? 'الحالة: مرتبط مع TMDB API لجلب أفلام أسبوعية حية.'
    : 'الحالة: يتم التحديث من دفعات المكتبة الأسبوعية المدمجة (أدخل مفتاح TMDB لتفعيل الجلب الحي).';

  $('updatesLog').innerHTML = (u.log || [])
    .map(item => `
      <div class="log-entry">
        <time>${formatArabicDate(item.at)}</time>
        <div>${escapeHtml(item.message)}</div>
      </div>
    `)
    .join('');
}

async function triggerWeeklyUpdate() {
  const btn = $('runUpdateNowBtn');
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/updates/check', { method: 'POST' });
    state.updater = res.status;
    await fetchCatalog();
    renderAllViews();
    if (!$('updatesModal').hidden) renderUpdatesModal();
    showToast(res.message, res.added?.length ? 'success' : 'info');
  } catch (err) {
    showToast('تعذّر تنفيذ التحديث الآن', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openInstallModal() {
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  $('installStandaloneBadge').hidden = !isStandalone;
  $('installModal').hidden = false;
}

function closeModal(id) {
  $(id).hidden = true;
}

// ---------------- Event Bindings ----------------
function bindEvents() {
  window.addEventListener('scroll', () => {
    $('topbar').classList.toggle('scrolled', window.scrollY > 36);
  }, { passive: true });

  window.addEventListener('online', () => {
    $('offlineBanner').hidden = true;
    fetchCatalog().then(renderAllViews);
  });
  window.addEventListener('offline', () => {
    $('offlineBanner').hidden = false;
  });
  $('offlineBanner').hidden = navigator.onLine;

  $('brandBtn').onclick = () => switchView('home');
  document.querySelectorAll('.desktop-nav .nav-link, .bottom-nav .bnav-item').forEach(btn => {
    btn.onclick = () => switchView(btn.dataset.view);
  });

  $('openSearchBtn').onclick = () => {
    switchView('explore');
    setTimeout(() => $('exploreSearchInput').focus(), 120);
  };
  $('openInstallBtn').onclick = openInstallModal;
  $('openUpdatesBtn').onclick = openUpdatesModal;
  $('weeklyStripBtn').onclick = triggerWeeklyUpdate;
  $('topAuthBtn').onclick = () => state.user ? switchView('profile') : openAuthModal('login');

  // Row "عرض الكل" triggers
  document.querySelectorAll('[data-filter-era]').forEach(btn => {
    btn.onclick = () => {
      state.explore = { q: '', era: btn.dataset.filterEra, genre: 'الكل', sort: 'featured', weekOnly: false };
      switchView('explore');
    };
  });
  document.querySelectorAll('[data-filter-week]').forEach(btn => {
    btn.onclick = () => {
      state.explore = { q: '', era: '', genre: 'الكل', sort: 'featured', weekOnly: true };
      switchView('explore');
    };
  });
  document.querySelectorAll('[data-filter-sort]').forEach(btn => {
    btn.onclick = () => {
      state.explore = { q: '', era: '', genre: 'الكل', sort: btn.dataset.filterSort, weekOnly: false };
      switchView('explore');
    };
  });

  // Explore controls
  $('exploreSearchInput').addEventListener('input', e => {
    state.explore.q = e.target.value;
    state.explore.weekOnly = false;
    renderExplore();
  });
  $('clearSearchBtn').onclick = () => {
    state.explore.q = '';
    renderExplore();
  };
  $('exploreSortSelect').onchange = e => {
    state.explore.sort = e.target.value;
    renderExplore();
  };
  document.querySelectorAll('#view-explore .seg-btn').forEach(btn => {
    btn.onclick = () => {
      state.explore.era = btn.dataset.era;
      state.explore.weekOnly = false;
      renderExplore();
    };
  });

  // Modals close buttons & backdrop click
  $('closeMovieModal').onclick = () => closeModal('movieModal');
  $('closeAuthModal').onclick = () => closeModal('authModal');
  $('closeInstallModal').onclick = () => closeModal('installModal');
  $('closeUpdatesModal').onclick = () => closeModal('updatesModal');
  document.querySelectorAll('.modal-backdrop').forEach(bd => {
    bd.addEventListener('click', e => {
      if (e.target === bd) bd.hidden = true;
    });
  });

  // Auth modal controls
  $('authTabLogin').onclick = () => openAuthModal('login');
  $('authTabRegister').onclick = () => openAuthModal('register');
  $('authForm').onsubmit = handleAuthSubmit;

  // Weekly updater controls
  $('runUpdateNowBtn').onclick = triggerWeeklyUpdate;
  $('saveTmdbBtn').onclick = async () => {
    const key = $('tmdbKeyInput').value.trim();
    try {
      const data = await apiFetch('/api/updates/config', {
        method: 'POST',
        body: JSON.stringify({ tmdbApiKey: key })
      });
      state.updater = data.status;
      $('tmdbKeyInput').value = '';
      renderUpdatesModal();
      showToast(key ? 'تم حفظ مفتاح TMDB بنجاح' : 'تمت العودة للدفعات المحلية', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  // Player controls
  $('closePlayerBtn').onclick = closePlayer;
  $('playPauseBtn').onclick = () => {
    const p = state.player;
    const video = $('videoEl');
    if (p.previewMode) {
      p.isPlaying = !p.isPlaying;
      $('previewStage').classList.toggle('playing', p.isPlaying);
      updatePlayIcon();
    } else if (video.paused) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  };
  $('seekBackBtn').onclick = () => {
    const p = state.player;
    const video = $('videoEl');
    if (p.previewMode) {
      p.previewTime = Math.max(0, p.previewTime - 10);
      updatePlayerUI(p.previewTime, p.previewDuration);
    } else {
      video.currentTime = Math.max(0, video.currentTime - 10);
    }
  };
  $('seekFwdBtn').onclick = () => {
    const p = state.player;
    const video = $('videoEl');
    if (p.previewMode) {
      p.previewTime = Math.min(p.previewDuration, p.previewTime + 10);
      updatePlayerUI(p.previewTime, p.previewDuration);
    } else {
      video.currentTime = Math.min(video.duration || 0, video.currentTime + 10);
    }
  };
  $('playerSeek').oninput = e => {
    const pct = Number(e.target.value) / 100;
    const p = state.player;
    const video = $('videoEl');
    if (p.previewMode) {
      p.previewTime = pct * p.previewDuration;
      updatePlayerUI(p.previewTime, p.previewDuration);
    } else if (video.duration) {
      video.currentTime = pct * video.duration;
    }
  };
  $('toggleSubsBtn').onclick = () => {
    state.player.subsEnabled = !state.player.subsEnabled;
    $('toggleSubsBtn').classList.toggle('active', state.player.subsEnabled);
    const v = $('videoEl');
    updatePlayerUI(state.player.previewMode ? state.player.previewTime : v.currentTime, state.player.previewMode ? state.player.previewDuration : v.duration);
  };
  $('speedBtn').onclick = () => {
    const speeds = [0.75, 1, 1.25, 1.5, 2];
    const next = speeds[(speeds.indexOf(state.player.speed) + 1) % speeds.length];
    state.player.speed = next;
    $('speedBtn').textContent = `${next}x`;
    $('videoEl').playbackRate = next;
  };
  $('fullscreenBtn').onclick = () => {
    const overlay = $('playerOverlay');
    if (!document.fullscreenElement) {
      overlay.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  };
}

// ---------------- Service Worker Registration ----------------
function registerSW() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(err => {
      console.warn('SW registration skipped:', err.message);
    });
  }
}

// ---------------- Bootstrap ----------------
async function init() {
  bindEvents();
  registerSW();
  await loadDownloadsFromIDB();
  updateDownloadBadges();
  await Promise.all([fetchCatalog(), fetchCurrentUser()]);
  renderAllViews();
  restartHeroTimer();
}

init();
