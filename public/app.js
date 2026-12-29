'use strict';

/* ==================== CONSTANTS & STATE ==================== */
const STORAGE_KEYS = {
  theme: 'hd_v2_theme',
  density: 'hd_v2_density',
  bookmarks: 'hd_v2_bookmarks',
  seen: 'hd_v2_seen',
  progress: 'hd_v2_pod_progress',
  speed: 'hd_v2_pod_speed',
  volume: 'hd_v2_pod_volume',
};

const SPEEDS = [1, 1.25, 1.5, 1.75, 2];
const PAGE_SIZE = 24;
const INSTA_PAGE_SIZE = 60;

const state = {
  apiMode: false,
  meta: null,
  staticCache: { instagram: null, podcast: null, youtube: null },

  tab: 'all', // all | instagram | youtube | podcast | saved
  ytChannel: 'all',
  ytFormat: 'all',
  podTheme: 'all',
  range: 'all', // all | today | 7d | 30d
  date: '',
  sort: 'newest',
  q: '',
  density: 'grid', // grid | compact | list

  items: [],
  total: 0,
  offset: 0,
  loading: false,

  bookmarks: new Map(), // key -> full item snapshot
  seen: new Set(),
  progress: {}, // podId -> { time, duration, updatedAt }

  modalItem: null,
  modalSlide: 0,
  modalDescExpanded: false,
  modalNeighbors: { prev: null, next: null },

  audio: null,
  audioItem: null,
  isPlaying: false,
  speedIdx: 0,
  muted: false,
  volume: 1,
};

let searchTimer = null;
let syncPollTimer = null;

/* ==================== UTILITIES (XSS-SAFE) ==================== */
function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  try {
    const u = new URL(raw, window.location.origin);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch {
    return '';
  }
  return '';
}

function itemKey(item) {
  return `${item.type}:${item.id}`;
}

function formatNumberFr(num) {
  const n = Number(num) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace('.', ',')} M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace('.', ',')} k`;
  return n.toLocaleString('fr-FR');
}

function formatTime(secs) {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

function formatDateTimeShort(iso) {
  if (!iso) return 'Hub d\'actualités';
  try {
    const d = new Date(iso);
    return `Mis à jour le ${d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} à ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
  } catch {
    return 'Hub d\'actualités';
  }
}

function toast(message, kind = 'info') {
  const stack = document.getElementById('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'opacity 0.2s, transform 0.2s';
    setTimeout(() => el.remove(), 220);
  }, 3400);
}

/* ==================== PERSISTENCE ==================== */
function loadPrefs() {
  try {
    const savedTheme = localStorage.getItem(STORAGE_KEYS.theme);
    if (savedTheme === 'light' || savedTheme === 'dark') {
      document.documentElement.setAttribute('data-theme', savedTheme);
    }
    const savedDensity = localStorage.getItem(STORAGE_KEYS.density);
    if (['grid', 'compact', 'list'].includes(savedDensity)) {
      state.density = savedDensity;
      updateDensityButtons();
    }
    const rawBm = JSON.parse(localStorage.getItem(STORAGE_KEYS.bookmarks) || '[]');
    if (Array.isArray(rawBm)) {
      rawBm.forEach((entry) => {
        if (entry && entry.id && entry.type) state.bookmarks.set(itemKey(entry), entry);
      });
    }
    const rawSeen = JSON.parse(localStorage.getItem(STORAGE_KEYS.seen) || '[]');
    if (Array.isArray(rawSeen)) {
      rawSeen.forEach((k) => state.seen.add(k));
    }
    state.progress = JSON.parse(localStorage.getItem(STORAGE_KEYS.progress) || '{}') || {};
    const savedSpeed = Number(localStorage.getItem(STORAGE_KEYS.speed));
    const idx = SPEEDS.indexOf(savedSpeed);
    if (idx !== -1) state.speedIdx = idx;
    document.getElementById('mpSpeed').textContent = `${SPEEDS[state.speedIdx]}×`;
    const savedVol = localStorage.getItem(STORAGE_KEYS.volume);
    if (savedVol !== null && !Number.isNaN(Number(savedVol))) {
      state.volume = Math.min(1, Math.max(0, Number(savedVol)));
    }
    const volEl = document.getElementById('mpVolume');
    if (volEl) volEl.value = String(state.volume);
  } catch {
    // ignore storage failures
  }
  updateSavedBadge();
}

function saveBookmarks() {
  try {
    localStorage.setItem(STORAGE_KEYS.bookmarks, JSON.stringify([...state.bookmarks.values()]));
  } catch {}
  updateSavedBadge();
}

function markSeen(item) {
  const key = itemKey(item);
  if (state.seen.has(key)) return;
  state.seen.add(key);
  try {
    const arr = [...state.seen].slice(-600);
    localStorage.setItem(STORAGE_KEYS.seen, JSON.stringify(arr));
  } catch {}
  const card = document.querySelector(`[data-item-key="${CSS.escape(key)}"]`);
  if (card) card.classList.add('is-seen');
}

function saveProgress(podId, time, duration) {
  if (!podId || !Number.isFinite(time)) return;
  state.progress[podId] = { time: Math.floor(time), duration: Math.floor(duration || 0), updatedAt: Date.now() };
  try {
    // keep latest 200 entries
    const keys = Object.keys(state.progress);
    if (keys.length > 220) {
      keys.sort((a, b) => (state.progress[a].updatedAt || 0) - (state.progress[b].updatedAt || 0));
      keys.slice(0, keys.length - 200).forEach((k) => delete state.progress[k]);
    }
    localStorage.setItem(STORAGE_KEYS.progress, JSON.stringify(state.progress));
  } catch {}
}

function updateSavedBadge() {
  document.getElementById('countSaved').textContent = state.bookmarks.size;
}

/* ==================== DATA LOADING (API + STATIC FALLBACK) ==================== */
async function initApp() {
  loadPrefs();
  bindEvents();
  renderSkeletons();

  try {
    const resp = await fetch('/api/meta', { cache: 'no-store' });
    if (resp.ok) {
      const ct = resp.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        state.meta = await resp.json();
        state.apiMode = true;
      }
    }
  } catch {
    state.apiMode = false;
  }

  if (!state.apiMode) {
    try {
      const resp = await fetch('data/meta.json');
      if (!resp.ok) throw new Error('Métadonnées introuvables');
      state.meta = await resp.json();
    } catch (err) {
      showError('Impossible de charger les données. Vérifie que les fichiers public/data/*.json existent.');
      return;
    }
  }

  updateHeaderMeta();
  renderTrendingHero();
  renderSubFilters();
  await fetchFeed(true);
  startLiveMetaWatcher();
}

let liveWatcherTimer = null;
function startLiveMetaWatcher() {
  clearInterval(liveWatcherTimer);
  liveWatcherTimer = setInterval(async () => {
    try {
      const url = state.apiMode ? '/api/meta' : `data/meta.json?t=${Date.now()}`;
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) return;
      const fresh = await resp.json();
      const prevTotal = state.meta?.counts?.total || 0;
      const freshTotal = fresh?.counts?.total || 0;
      const changed = freshTotal !== prevTotal || fresh.updatedAt !== state.meta?.updatedAt;
      state.meta = fresh;
      updateHeaderMeta();
      if (changed) {
        state.staticCache = { instagram: null, podcast: null, youtube: null };
        renderTrendingHero();
        renderSubFilters();
        // Refresh feed gently without interrupting audio playback or open modal
        const diff = freshTotal - prevTotal;
        if (diff > 0) {
          toast(`✨ ${diff} nouveau${diff > 1 ? 'x' : ''} contenu${diff > 1 ? 's' : ''} ajouté${diff > 1 ? 's' : ''} !`, 'ok');
        }
        await fetchFeed(true);
      }
    } catch {
      // ignore transient polling errors
    }
  }, 120 * 1000);
}

function updateHeaderMeta() {
  const m = state.meta;
  if (!m) return;
  const label = formatDateTimeShort(m.checkedAt || m.updatedAt);
  const autoTag = m.sync?.autoEnabled ? ` • Auto ${m.sync.intervalMinutes || 30} min` : '';
  document.getElementById('lastSyncLabel').textContent = `${label}${autoTag}`;
  if (m.counts) {
    document.getElementById('countAll').textContent = formatNumberFr(m.counts.total);
    document.getElementById('countInsta').textContent = formatNumberFr(m.counts.instagram);
    document.getElementById('countYt').textContent = formatNumberFr(m.counts.youtube);
    document.getElementById('countPod').textContent = formatNumberFr(m.counts.podcast);
  }
}

async function ensureStaticType(type) {
  if (state.staticCache[type]) return state.staticCache[type];
  const fileMap = { instagram: 'instagram.json', podcast: 'podcasts.json', youtube: 'youtube.json' };
  const resp = await fetch(`data/${fileMap[type]}`);
  if (!resp.ok) throw new Error(`Impossible de charger ${fileMap[type]}`);
  state.staticCache[type] = await resp.json();
  return state.staticCache[type];
}

async function fetchFeed(reset = false) {
  if (state.loading) return;
  if (reset) {
    state.offset = 0;
    state.items = [];
    renderSkeletons();
  }
  state.loading = true;
  const loadMoreBtn = document.getElementById('loadMoreBtn');
  if (loadMoreBtn) loadMoreBtn.disabled = true;

  try {
    const pageSize = state.tab === 'instagram' ? INSTA_PAGE_SIZE : PAGE_SIZE;
    let result;
    if (state.tab === 'saved') {
      result = queryLocalList([...state.bookmarks.values()], pageSize);
    } else if (state.apiMode) {
      const params = new URLSearchParams({
        type: state.tab,
        q: state.q,
        date: state.date,
        range: state.range,
        theme: state.podTheme,
        channel: state.ytChannel,
        format: state.ytFormat,
        sort: state.sort,
        offset: String(state.offset),
        limit: String(pageSize),
      });
      const resp = await fetch(`/api/media?${params.toString()}`, { cache: 'no-store' });
      if (!resp.ok) throw new Error('Erreur serveur API');
      result = await resp.json();
    } else {
      let pool = [];
      if (state.tab === 'all') {
        const [ig, pod, yt] = await Promise.all([
          ensureStaticType('instagram'),
          ensureStaticType('podcast'),
          ensureStaticType('youtube'),
        ]);
        pool = [...ig, ...pod, ...yt];
      } else {
        pool = await ensureStaticType(state.tab);
      }
      result = queryLocalList(pool, pageSize);
    }

    state.total = result.total;
    state.items = reset ? result.items : [...state.items, ...result.items];
    state.offset = state.items.length;

    renderActiveFilterChips();
    renderFeed();
  } catch (err) {
    console.error(err);
    showError('Erreur lors du chargement des actualités.');
  } finally {
    state.loading = false;
    if (loadMoreBtn) loadMoreBtn.disabled = false;
  }
}

function queryLocalList(source, pageSize = PAGE_SIZE) {
  const q = state.q.trim().toLowerCase();
  const sortedBase = [...source].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

  let minTs = 0;
  let dayCutoff = '';
  if (state.range !== 'all' && !state.date && sortedBase.length) {
    const latestTs = sortedBase[0].timestamp || Date.now() / 1000;
    if (state.range === 'today') dayCutoff = sortedBase[0].dateIso || '';
    else if (state.range === '7d') minTs = latestTs - 7 * 86400;
    else if (state.range === '30d') minTs = latestTs - 30 * 86400;
  }

  let filtered = sortedBase.filter((item) => {
    if (dayCutoff && item.dateIso !== dayCutoff) return false;
    if (minTs > 0 && (item.timestamp || 0) < minTs) return false;
    if (state.date && item.dateIso !== state.date) return false;
    if (state.tab === 'podcast' && state.podTheme !== 'all' && item.theme !== state.podTheme) return false;
    if (state.tab === 'youtube') {
      if (state.ytChannel !== 'all' && item.channel !== state.ytChannel) return false;
      if (state.ytFormat !== 'all' && item.format !== state.ytFormat) return false;
    }
    if (q) {
      const hay = `${item.title || ''} ${item.caption || item.summary || item.description || ''} ${(item.topics || []).map((t) => t.topic).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (state.sort === 'oldest') filtered.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  else if (state.sort === 'popular') filtered.sort((a, b) => (b.engagement || b.likes || 0) - (a.engagement || a.likes || 0) || (b.timestamp || 0) - (a.timestamp || 0));
  else if (state.sort === 'comments') filtered.sort((a, b) => (b.comments || 0) - (a.comments || 0) || (b.timestamp || 0) - (a.timestamp || 0));

  return {
    total: filtered.length,
    offset: state.offset,
    limit: pageSize,
    items: filtered.slice(state.offset, state.offset + pageSize),
  };
}

/* ==================== RENDERING ==================== */
function renderSkeletons() {
  const container = document.getElementById('feedContainer');
  container.innerHTML = `<div class="feed-grid density-${escapeHtml(state.density)}">${'<div class="skeleton"></div>'.repeat(8)}</div>`;
  document.getElementById('paginationBar').hidden = true;
}

function showError(msg) {
  document.getElementById('feedContainer').innerHTML = `
    <div class="empty-state">
      <div class="empty-state-icon">⚠️</div>
      <h3>Oups, un problème est survenu</h3>
      <p>${escapeHtml(msg)}</p>
    </div>`;
}

function renderTrendingHero() {
  const hero = document.getElementById('trendingHero');
  const t = state.meta && state.meta.trending;
  const shouldShow = t && (state.tab === 'all' || state.tab === 'instagram') && !state.q && !state.date && state.range === 'all';
  if (!shouldShow) {
    hero.hidden = true;
    return;
  }
  const img = safeUrl(t.imageUrl || (t.images && t.images[0]));
  const slides = (t.images || []).length;
  hero.hidden = false;
  hero.innerHTML = `
    <div class="hero-thumb">
      ${img ? `<img src="${escapeHtml(img)}" alt="" referrerpolicy="no-referrer" onerror="this.parentElement.innerHTML='<div class=\\'img-fallback\\'>📸</div>'">` : '<div class="img-fallback">📸</div>'}
    </div>
    <div class="hero-content">
      <div class="hero-kicker">🔥 À la une • Post Instagram le plus populaire du ${escapeHtml(t.date || '')}</div>
      <div class="hero-title">${escapeHtml(t.title || 'Post Instagram à la une')}</div>
      <div class="hero-stats">
        <span>❤️ ${escapeHtml(formatNumberFr(t.likes))} j'aime</span>
        <span>💬 ${escapeHtml(formatNumberFr(t.comments))} commentaires</span>
        ${slides > 1 ? `<span>🖼️ ${slides} slides</span>` : ''}
      </div>
    </div>
    <button type="button" class="hero-cta">Découvrir</button>
  `;
  hero.onclick = () => openModal(t);
}

function renderSubFilters() {
  const el = document.getElementById('subFilters');
  if (state.tab === 'youtube') {
    const ch = state.meta?.youtubeChannels || {};
    const fm = state.meta?.youtubeFormats || {};
    el.hidden = false;
    el.innerHTML = `
      <div class="sub-group">
        <span class="sub-label">Chaîne</span>
        <button type="button" class="chip-btn ${state.ytChannel === 'all' ? 'active-yt' : ''}" data-yt-channel="all">Toutes</button>
        <button type="button" class="chip-btn ${state.ytChannel === 'actus' ? 'active-yt' : ''}" data-yt-channel="actus">Actus (${formatNumberFr(ch.actus || 0)})</button>
        <button type="button" class="chip-btn ${state.ytChannel === 'grands_formats' ? 'active-yt' : ''}" data-yt-channel="grands_formats">Grands formats (${formatNumberFr(ch.grands_formats || 0)})</button>
      </div>
      <div class="sub-group">
        <span class="sub-label">Format</span>
        <button type="button" class="chip-btn ${state.ytFormat === 'all' ? 'active-yt' : ''}" data-yt-format="all">Tous</button>
        <button type="button" class="chip-btn ${state.ytFormat === 'long' ? 'active-yt' : ''}" data-yt-format="long">Longues (${formatNumberFr(fm.long || 0)})</button>
        <button type="button" class="chip-btn ${state.ytFormat === 'short' ? 'active-yt' : ''}" data-yt-format="short">Shorts (${formatNumberFr(fm.short || 0)})</button>
      </div>
    `;
    el.querySelectorAll('[data-yt-channel]').forEach((b) => {
      b.onclick = () => { state.ytChannel = b.dataset.ytChannel; renderSubFilters(); fetchFeed(true); };
    });
    el.querySelectorAll('[data-yt-format]').forEach((b) => {
      b.onclick = () => { state.ytFormat = b.dataset.ytFormat; renderSubFilters(); fetchFeed(true); };
    });
  } else if (state.tab === 'podcast') {
    const th = state.meta?.podcastThemes || {};
    const options = [
      ['all', 'Tous', state.meta?.counts?.podcast || 0],
      ['Actus', 'Actus du jour', th.Actus || 0],
      ['Culture', 'Pop & Culture', th.Culture || 0],
      ['Interviews', 'Interviews', th.Interviews || 0],
    ];
    el.hidden = false;
    el.innerHTML = `
      <div class="sub-group">
        <span class="sub-label">Catégorie</span>
        ${options.map(([val, label, cnt]) => `
          <button type="button" class="chip-btn ${state.podTheme === val ? 'active-pod' : ''}" data-pod-theme="${escapeHtml(val)}">
            ${escapeHtml(label)} (${formatNumberFr(cnt)})
          </button>
        `).join('')}
      </div>
    `;
    el.querySelectorAll('[data-pod-theme]').forEach((b) => {
      b.onclick = () => { state.podTheme = b.dataset.podTheme; renderSubFilters(); fetchFeed(true); };
    });
  } else {
    el.hidden = true;
    el.innerHTML = '';
  }
}

function renderActiveFilterChips() {
  const el = document.getElementById('activeFilters');
  const chips = [];
  if (state.q) chips.push({ label: `Recherche : « ${state.q} »`, clear: () => { state.q = ''; document.getElementById('searchInput').value = ''; updateSearchUI(); } });
  if (state.date) chips.push({ label: `Date : ${state.date}`, clear: () => { state.date = ''; document.getElementById('datePicker').value = ''; document.getElementById('dateClearBtn').hidden = true; } });
  if (state.range !== 'all') {
    const labels = { today: 'Dernier jour', '7d': '7 derniers jours', '30d': '30 derniers jours' };
    chips.push({ label: labels[state.range], clear: () => { state.range = 'all'; updateRangeButtons(); } });
  }

  if (!chips.length) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  el.innerHTML = chips.map((c, i) => `
    <span class="active-chip">${escapeHtml(c.label)} <button type="button" data-clear-idx="${i}" aria-label="Retirer">✕</button></span>
  `).join('') + `<button type="button" class="reset-all-btn" id="resetFiltersBtn">Tout réinitialiser</button>`;

  el.querySelectorAll('[data-clear-idx]').forEach((btn) => {
    btn.onclick = () => {
      chips[Number(btn.dataset.clearIdx)].clear();
      renderTrendingHero();
      fetchFeed(true);
    };
  });
  document.getElementById('resetFiltersBtn').onclick = resetAllAndGoHome;
}

function renderFeed() {
  const container = document.getElementById('feedContainer');
  const countEl = document.getElementById('resultCount');
  countEl.textContent = `${state.total.toLocaleString('fr-FR')} résultat${state.total > 1 ? 's' : ''}`;

  if (!state.items.length) {
    const isSaved = state.tab === 'saved';
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">${isSaved ? '⭐' : '🔎'}</div>
        <h3>${isSaved ? 'Aucun favori enregistré' : 'Aucun contenu trouvé'}</h3>
        <p>${isSaved ? 'Clique sur l\'icône signet d\'un post, d\'une vidéo ou d\'un podcast pour le retrouver ici.' : 'Essaie d\'autres mots-clés ou réinitialise les filtres.'}</p>
      </div>`;
    document.getElementById('paginationBar').hidden = true;
    return;
  }

  const shouldGroupByDay = (state.sort === 'newest' || state.sort === 'oldest') && state.density !== 'compact';

  if (shouldGroupByDay) {
    const groups = [];
    const byDate = new Map();
    for (const item of state.items) {
      const key = item.dateIso || item.date || 'Sans date';
      if (!byDate.has(key)) {
        const grp = { label: item.date || key, items: [] };
        byDate.set(key, grp);
        groups.push(grp);
      }
      byDate.get(key).items.push(item);
    }
    container.innerHTML = groups.map((g) => `
      <div class="day-group">
        <div class="day-heading">${escapeHtml(g.label)}</div>
        <div class="feed-grid density-${escapeHtml(state.density)}">
          ${g.items.map(renderCardHtml).join('')}
        </div>
      </div>
    `).join('');
  } else {
    container.innerHTML = `
      <div class="feed-grid density-${escapeHtml(state.density)}">
        ${state.items.map(renderCardHtml).join('')}
      </div>
    `;
  }

  // Bind card events cleanly using item index map
  const itemMap = new Map(state.items.map((it) => [itemKey(it), it]));
  container.querySelectorAll('[data-item-key]').forEach((cardEl) => {
    const item = itemMap.get(cardEl.dataset.itemKey);
    if (!item) return;
    cardEl.addEventListener('click', (e) => {
      if (e.target.closest('.bookmark-btn') || e.target.closest('.pod-play-inline')) return;
      openModal(item);
    });
  });

  container.querySelectorAll('.bookmark-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = itemMap.get(btn.dataset.key);
      if (item) toggleBookmark(item, btn);
    });
  });

  container.querySelectorAll('.pod-play-inline').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = itemMap.get(btn.dataset.key);
      if (item) playPodcast(item);
    });
  });

  const pag = document.getElementById('paginationBar');
  const remaining = state.total - state.items.length;
  if (remaining > 0) {
    pag.hidden = false;
    document.getElementById('loadMoreBtn').textContent = `Afficher plus (${remaining.toLocaleString('fr-FR')} restant${remaining > 1 ? 's' : ''})`;
  } else {
    pag.hidden = true;
  }
}

function bookmarkIconSvg(saved) {
  return saved
    ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>`
    : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>`;
}

function renderCardHtml(item) {
  const key = itemKey(item);
  const saved = state.bookmarks.has(key);
  const seen = state.seen.has(key);
  const seenCls = seen ? 'is-seen' : '';

  if (item.type === 'instagram') {
    const img = safeUrl(item.imageUrl || (item.images && item.images[0]));
    const slideCount = (item.images || []).length;
    return `
      <article class="card ${seenCls}" data-item-key="${escapeHtml(key)}">
        <div class="card-media ratio-ig">
          ${img
            ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(item.title)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.outerHTML='<div class=\\'img-fallback\\'><span>📸</span><span>Image expirée</span></div>'">`
            : `<div class="img-fallback"><span>📸</span><span>Instagram</span></div>`}
          ${slideCount > 1 ? `<span class="media-pill-tr">🖼️ ${slideCount}</span>` : ''}
        </div>
        <div class="card-body">
          <div class="card-top-row">
            <span class="badge badge-instagram">Instagram</span>
            <button type="button" class="bookmark-btn ${saved ? 'saved' : ''}" data-key="${escapeHtml(key)}" title="${saved ? 'Retirer des favoris' : 'Sauvegarder'}">${bookmarkIconSvg(saved)}</button>
          </div>
          <h3 class="card-title">${escapeHtml(item.title || 'Post Instagram')}</h3>
          <div class="card-footer">
            <div class="card-stats">
              ${item.likes ? `<span>❤️ ${escapeHtml(formatNumberFr(item.likes))}</span>` : ''}
              ${item.comments ? `<span>💬 ${escapeHtml(formatNumberFr(item.comments))}</span>` : ''}
            </div>
            <span>${escapeHtml(item.date || '')}</span>
          </div>
        </div>
      </article>
    `;
  }

  if (item.type === 'youtube') {
    const thumb = `https://i.ytimg.com/vi/${encodeURIComponent(item.id)}/hqdefault.jpg`;
    const badgeLabel = item.format === 'short' ? 'Short' : (item.channel === 'grands_formats' ? 'Grands formats' : 'Actus');
    return `
      <article class="card ${seenCls}" data-item-key="${escapeHtml(key)}">
        <div class="card-media ratio-yt">
          <img src="${thumb}" alt="${escapeHtml(item.title)}" loading="lazy">
          <span class="media-pill-tl">${escapeHtml(badgeLabel)}</span>
          <div class="play-overlay"><div class="play-circle">▶</div></div>
        </div>
        <div class="card-body">
          <div class="card-top-row">
            <span class="badge badge-youtube">YouTube</span>
            <button type="button" class="bookmark-btn ${saved ? 'saved' : ''}" data-key="${escapeHtml(key)}" title="${saved ? 'Retirer des favoris' : 'Sauvegarder'}">${bookmarkIconSvg(saved)}</button>
          </div>
          <h3 class="card-title">${escapeHtml(item.title)}</h3>
          ${item.description ? `<p class="card-excerpt">${escapeHtml(item.description)}</p>` : ''}
          <div class="card-footer">
            <span>${escapeHtml(item.channel === 'grands_formats' ? 'Grands formats' : 'HugoDécrypte Actus')}</span>
            <span>${escapeHtml(item.date || '')}</span>
          </div>
        </div>
      </article>
    `;
  }

  // Podcast card
  const prog = state.progress[item.id];
  const pct = prog && prog.duration > 0 ? Math.min(100, Math.round((prog.time / prog.duration) * 100)) : 0;
  const topics = Array.isArray(item.topics) ? item.topics : [];
  const isCurrent = state.audioItem && state.audioItem.id === item.id;
  const isCurrentPlaying = isCurrent && state.isPlaying;

  return `
    <article class="card ${seenCls}" data-item-key="${escapeHtml(key)}">
      <div class="pod-card-header">
        <button type="button" class="pod-play-inline" data-key="${escapeHtml(key)}" title="${isCurrentPlaying ? 'Pause' : 'Écouter dans le lecteur'}">${isCurrentPlaying ? '⏸' : '▶'}</button>
        <div style="min-width:0; flex:1;">
          <div class="card-top-row">
            <span class="badge badge-podcast">${escapeHtml(item.theme || 'Actus')}</span>
            <button type="button" class="bookmark-btn ${saved ? 'saved' : ''}" data-key="${escapeHtml(key)}" title="${saved ? 'Retirer des favoris' : 'Sauvegarder'}">${bookmarkIconSvg(saved)}</button>
          </div>
          ${pct > 0 ? `<div class="pod-progress-mini" title="Écouté à ${pct}%"><span style="width:${pct}%"></span></div>` : ''}
        </div>
      </div>
      <div class="card-body">
        <h3 class="card-title">${escapeHtml(item.title)}</h3>
        ${item.summary ? `<p class="card-excerpt">${escapeHtml(item.summary)}</p>` : ''}
        ${topics.length ? `<div class="topics-preview">${topics.slice(0, 3).map((t) => `<span class="topic-pill">${escapeHtml(t.topic)}</span>`).join('')}${topics.length > 3 ? `<span class="topic-pill">+${topics.length - 3}</span>` : ''}</div>` : ''}
        <div class="card-footer">
          <span>${item.duration ? `⏱ ${formatTime(item.duration)}` : (topics.length ? `📌 ${topics.length} sujet${topics.length > 1 ? 's' : ''}` : 'Épisode audio')}</span>
          <span>${escapeHtml(item.date || '')}</span>
        </div>
      </div>
    </article>
  `;
}

/* ==================== BOOKMARKS ==================== */
function toggleBookmark(item, btnEl) {
  const key = itemKey(item);
  if (state.bookmarks.has(key)) {
    state.bookmarks.delete(key);
    toast('Retiré des favoris', 'info');
  } else {
    state.bookmarks.set(key, item);
    toast('Ajouté aux favoris', 'ok');
  }
  saveBookmarks();
  const isSaved = state.bookmarks.has(key);
  if (btnEl) {
    btnEl.classList.toggle('saved', isSaved);
    btnEl.innerHTML = bookmarkIconSvg(isSaved);
    btnEl.title = isSaved ? 'Retirer des favoris' : 'Sauvegarder';
  }
  if (state.tab === 'saved') fetchFeed(true);
}

/* ==================== MODAL VIEWER ==================== */
function openModal(item) {
  state.modalItem = item;
  state.modalSlide = 0;
  state.modalDescExpanded = false;
  markSeen(item);

  const modal = document.getElementById('mediaModal');
  const mediaEl = document.getElementById('modalMedia');
  const bodyEl = document.getElementById('modalBody');
  const saved = state.bookmarks.has(itemKey(item));

  if (item.type === 'instagram') {
    const images = (item.images && item.images.length ? item.images : [item.imageUrl]).map(safeUrl).filter(Boolean);
    const hasMulti = images.length > 1;
    mediaEl.innerHTML = `
      <div class="carousel-viewport" id="carouselViewport">
        <div class="carousel-track" id="carouselTrack">
          ${images.map((src, i) => `
            <div class="carousel-slide">
              <img src="${escapeHtml(src)}" alt="Slide ${i + 1}" referrerpolicy="no-referrer" onerror="this.outerHTML='<div class=\\'img-fallback\\' style=\\'width:100%;height:100%\\'><span>📸</span><span>Image Instagram expirée</span></div>'">
            </div>
          `).join('')}
        </div>
        ${hasMulti ? `
          <span class="carousel-counter" id="carouselCounter">1 / ${images.length}</span>
          <button type="button" class="carousel-btn prev" id="carPrev" aria-label="Image précédente">❮</button>
          <button type="button" class="carousel-btn next" id="carNext" aria-label="Image suivante">❯</button>
        ` : ''}
      </div>
      ${hasMulti ? `
        <div class="carousel-dots" id="carouselDots">
          ${images.map((_, i) => `<button type="button" class="carousel-dot ${i === 0 ? 'active' : ''}" data-slide="${i}" aria-label="Slide ${i + 1}"></button>`).join('')}
        </div>
      ` : ''}
    `;

    const igLink = safeUrl(item.url) || 'https://www.instagram.com/hugodecrypte/';
    bodyEl.innerHTML = `
      <div class="modal-meta-row">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="badge badge-instagram">Instagram</span>
          <span class="badge badge-neutral">❤️ ${escapeHtml(formatNumberFr(item.likes))}</span>
          <span class="badge badge-neutral">💬 ${escapeHtml(formatNumberFr(item.comments))}</span>
        </div>
        <span style="font-size:0.84rem; color:var(--text-muted); font-weight:600;">${escapeHtml(item.date || '')}</span>
      </div>
      ${item.caption ? `
        <div id="modalCaption" class="modal-text clamped">${escapeHtml(item.caption)}</div>
        ${item.caption.length > 220 ? `<button type="button" class="btn-secondary" id="toggleCaptionBtn" style="align-self:flex-start;">Voir toute la légende</button>` : ''}
      ` : ''}
      <div class="modal-actions">
        <div class="modal-actions-group">
          <button type="button" class="btn-secondary" id="modalBookmarkBtn">${saved ? '★ Enregistré' : '☆ Favoris'}</button>
        </div>
        <a href="${escapeHtml(igLink)}" target="_blank" rel="noopener noreferrer" class="btn-secondary">Ouvrir sur Instagram ↗</a>
      </div>
    `;

    if (hasMulti) {
      document.getElementById('carPrev').onclick = () => moveCarousel(-1);
      document.getElementById('carNext').onclick = () => moveCarousel(1);
      document.querySelectorAll('#carouselDots .carousel-dot').forEach((d) => {
        d.onclick = () => goToSlide(Number(d.dataset.slide));
      });
      attachCarouselSwipe(document.getElementById('carouselViewport'));
    }
  } else if (item.type === 'youtube') {
    const ytUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(item.id)}`;
    mediaEl.innerHTML = `
      <div class="yt-iframe-wrap">
        <iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(item.id)}?autoplay=1&rel=0"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowfullscreen></iframe>
      </div>
    `;
    bodyEl.innerHTML = `
      <div class="modal-meta-row">
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <span class="badge badge-youtube">${item.format === 'short' ? 'Short YouTube' : 'YouTube'}</span>
          <span class="badge badge-neutral">${escapeHtml(item.channel === 'grands_formats' ? 'Grands formats' : 'HugoDécrypte Actus')}</span>
        </div>
        <span style="font-size:0.84rem; color:var(--text-muted); font-weight:600;">${escapeHtml(item.date || '')}</span>
      </div>
      <h2 class="modal-title" id="modalTitle">${escapeHtml(item.title)}</h2>
      ${item.description ? `<div class="modal-text">${escapeHtml(item.description)}</div>` : ''}
      <div class="modal-actions">
        <button type="button" class="btn-secondary" id="modalBookmarkBtn">${saved ? '★ Enregistré' : '☆ Favoris'}</button>
        <a href="${ytUrl}" target="_blank" rel="noopener noreferrer" class="btn-secondary">Voir sur YouTube ↗</a>
      </div>
    `;
  } else {
    // Podcast detail modal
    const art = safeUrl(item.imageUrl);
    const prog = state.progress[item.id];
    const resumeLabel = prog && prog.time > 10 ? `Reprendre à ${formatTime(prog.time)}` : 'Écouter l\'épisode';
    const topics = Array.isArray(item.topics) ? item.topics : [];
    const chapters = Array.isArray(item.chapters) ? item.chapters : [];

    mediaEl.innerHTML = `
      <div class="pod-modal-hero">
        <div class="pod-modal-art">
          ${art ? `<img src="${escapeHtml(art)}" alt="">` : '🎙️'}
        </div>
        <div style="min-width:0; flex:1;">
          <div style="display:flex; gap:8px; align-items:center; margin-bottom:6px; flex-wrap:wrap;">
            <span class="badge badge-podcast">${escapeHtml(item.theme || 'Actus')}</span>
            <span style="font-size:0.8rem; color:rgba(255,255,255,0.75);">${escapeHtml(item.date || '')}${item.duration ? ` • ${formatTime(item.duration)}` : ''}</span>
          </div>
          <h2 class="modal-title" id="modalTitle" style="color:#fff;">${escapeHtml(item.title)}</h2>
          <div class="pod-modal-cta">
            <button type="button" class="btn-primary" id="modalPlayPodBtn">▶ ${escapeHtml(resumeLabel)}</button>
            <button type="button" class="btn-secondary" id="modalSkipIntroBtn" style="background:rgba(255,255,255,0.1); border-color:rgba(255,255,255,0.2); color:#fff;">⏩ Passer l'intro (+1 min)</button>
          </div>
        </div>
      </div>
    `;

    bodyEl.innerHTML = `
      ${item.summary ? `<div class="modal-text">${escapeHtml(item.summary)}</div>` : ''}

      ${chapters.length ? `
        <div class="topics-section">
          <div class="topics-title">⏱ Chapitres</div>
          <div class="chapter-list">
            ${chapters.map((c) => `
              <button type="button" class="chapter-btn" data-seek="${Number(c.seconds) || 0}">
                <span class="chapter-time">${escapeHtml(c.time)}</span>
                <span>${escapeHtml(c.label)}</span>
              </button>
            `).join('')}
          </div>
        </div>
      ` : ''}

      ${topics.length ? `
        <div class="topics-section">
          <div class="topics-title">📌 Sujets & sources vérifiées (${topics.length})</div>
          ${topics.map((t) => `
            <div class="topic-card">
              <div class="topic-card-name">${escapeHtml(t.topic)}</div>
              <div class="source-links">
                ${(t.sources || []).map((s) => {
                  const href = safeUrl(s.url);
                  return href ? `<a class="source-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(s.label)} ↗</a>` : '';
                }).join('')}
              </div>
            </div>
          `).join('')}
        </div>
      ` : ''}

      <div class="modal-actions">
        <div class="modal-actions-group">
          <button type="button" class="btn-secondary" id="modalBookmarkBtn">${saved ? '★ Enregistré' : '☆ Favoris'}</button>
        </div>
        <div class="modal-actions-group">
          <button type="button" class="btn-secondary" id="modalPrevEpBtn">⏮ Plus récent</button>
          <button type="button" class="btn-secondary" id="modalNextEpBtn">Plus ancien ⏭</button>
        </div>
      </div>
    `;

    document.getElementById('modalPlayPodBtn').onclick = () => playPodcast(item);
    document.getElementById('modalSkipIntroBtn').onclick = () => playPodcast(item, 60);
    bodyEl.querySelectorAll('[data-seek]').forEach((btn) => {
      btn.onclick = () => playPodcast(item, Number(btn.dataset.seek) || 0);
    });
    document.getElementById('modalPrevEpBtn').onclick = () => jumpPodcastRelative(item, -1, true);
    document.getElementById('modalNextEpBtn').onclick = () => jumpPodcastRelative(item, 1, true);
  }

  const toggleCap = document.getElementById('toggleCaptionBtn');
  if (toggleCap) {
    toggleCap.onclick = () => {
      state.modalDescExpanded = !state.modalDescExpanded;
      document.getElementById('modalCaption').classList.toggle('clamped', !state.modalDescExpanded);
      toggleCap.textContent = state.modalDescExpanded ? 'Réduire la légende' : 'Voir toute la légende';
    };
  }

  const bmBtn = document.getElementById('modalBookmarkBtn');
  if (bmBtn) {
    bmBtn.onclick = () => {
      toggleBookmark(item);
      const nowSaved = state.bookmarks.has(itemKey(item));
      bmBtn.textContent = nowSaved ? '★ Enregistré' : '☆ Favoris';
      const cardBtn = document.querySelector(`.bookmark-btn[data-key="${CSS.escape(itemKey(item))}"]`);
      if (cardBtn) {
        cardBtn.classList.toggle('saved', nowSaved);
        cardBtn.innerHTML = bookmarkIconSvg(nowSaved);
      }
    };
  }

  modal.hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeModal() {
  const modal = document.getElementById('mediaModal');
  if (modal.hidden) return;
  modal.hidden = true;
  document.body.style.overflow = '';
  // Stop iframe playback (YouTube) while keeping persistent podcast mini-player alive!
  document.getElementById('modalMedia').innerHTML = '';
  state.modalItem = null;
}

function moveCarousel(delta) {
  const images = state.modalItem?.images || [];
  if (images.length < 2) return;
  goToSlide((state.modalSlide + delta + images.length) % images.length);
}

function goToSlide(idx) {
  const images = state.modalItem?.images || [];
  if (!images.length) return;
  state.modalSlide = idx;
  const track = document.getElementById('carouselTrack');
  if (track) track.style.transform = `translateX(-${idx * 100}%)`;
  const counter = document.getElementById('carouselCounter');
  if (counter) counter.textContent = `${idx + 1} / ${images.length}`;
  document.querySelectorAll('#carouselDots .carousel-dot').forEach((d, i) => {
    d.classList.toggle('active', i === idx);
  });
}

function attachCarouselSwipe(el) {
  let startX = 0;
  let dragging = false;
  el.addEventListener('touchstart', (e) => {
    startX = e.touches[0].clientX;
    dragging = true;
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    if (!dragging) return;
    dragging = false;
    const dx = e.changedTouches[0].clientX - startX;
    if (Math.abs(dx) > 45) moveCarousel(dx < 0 ? 1 : -1);
  }, { passive: true });
}

/* ==================== PERSISTENT AUDIO PLAYER ==================== */
function playPodcast(item, forceStartSec = null) {
  if (!item || !item.audioUrl) return;
  const safeAudio = safeUrl(item.audioUrl);
  if (!safeAudio) return;

  // Toggle if clicking same episode without explicit seek
  if (state.audioItem && state.audioItem.id === item.id && forceStartSec === null && state.audio) {
    toggleAudioPlayPause();
    return;
  }

  if (state.audio) {
    saveProgress(state.audioItem?.id, state.audio.currentTime, state.audio.duration);
    state.audio.pause();
  }

  const audio = new Audio(safeAudio);
  audio.preload = 'auto';
  audio.playbackRate = SPEEDS[state.speedIdx];
  audio.muted = state.muted;
  audio.volume = state.volume;
  state.audio = audio;
  state.audioItem = item;
  markSeen(item);

  audio.addEventListener('error', () => {
    state.isPlaying = false;
    updateMiniPlayerUI();
    syncInlinePlayButtons();
    toast('Impossible de lire le flux audio de cet épisode. Réessaie ou ouvre l\'appli dans Chrome/Edge.', 'error');
  });

  audio.addEventListener('waiting', () => {
    document.getElementById('miniSub').textContent = 'Chargement du flux audio…';
  });

  audio.addEventListener('playing', () => {
    document.getElementById('miniSub').textContent = `${item.theme || 'Actus'} • ${item.date || ''}`;
  });

  const savedPos = state.progress[item.id]?.time || 0;
  const targetStart = forceStartSec !== null ? forceStartSec : (savedPos > 10 ? savedPos : 0);

  audio.addEventListener('loadedmetadata', () => {
    if (targetStart > 0 && targetStart < (audio.duration || Infinity) - 5) {
      audio.currentTime = targetStart;
    }
    updateMiniPlayerUI();
  });

  let lastSaveTs = 0;
  audio.addEventListener('timeupdate', () => {
    updateMiniPlayerUI();
    if (Date.now() - lastSaveTs > 4000) {
      lastSaveTs = Date.now();
      saveProgress(item.id, audio.currentTime, audio.duration);
    }
  });

  audio.addEventListener('ended', () => {
    state.isPlaying = false;
    saveProgress(item.id, audio.duration || 0, audio.duration || 0);
    updateMiniPlayerUI();
    syncInlinePlayButtons();
  });

  audio.addEventListener('play', () => { state.isPlaying = true; updateMiniPlayerUI(); syncInlinePlayButtons(); });
  audio.addEventListener('pause', () => { state.isPlaying = false; updateMiniPlayerUI(); syncInlinePlayButtons(); });

  audio.play().catch(() => {
    toast('Impossible de lancer la lecture automatiquement. Clique sur ▶.', 'error');
  });

  // Update mini-player shell
  document.getElementById('miniPlayer').hidden = false;
  const art = safeUrl(item.imageUrl);
  document.getElementById('miniArt').innerHTML = art ? `<img src="${escapeHtml(art)}" alt="">` : '🎙️';
  document.getElementById('miniTitle').textContent = item.title || 'Podcast';
  document.getElementById('miniSub').textContent = `${item.theme || 'Actus'} • ${item.date || ''}`;
  updateMiniPlayerUI();
  syncInlinePlayButtons();
  updateMediaSession(item);
}

function toggleAudioPlayPause() {
  if (!state.audio) return;
  if (state.audio.paused) state.audio.play().catch(() => {});
  else state.audio.pause();
}

function updateMiniPlayerUI() {
  if (!state.audio) return;
  const cur = state.audio.currentTime || 0;
  const dur = state.audio.duration || 0;
  const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
  document.getElementById('miniProgressFill').style.width = `${pct}%`;
  document.getElementById('miniTime').textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
  document.getElementById('mpPlayPause').textContent = state.isPlaying ? '⏸' : '▶';
}

function syncInlinePlayButtons() {
  document.querySelectorAll('.pod-play-inline').forEach((btn) => {
    const isCur = state.audioItem && btn.dataset.key === itemKey(state.audioItem) && state.isPlaying;
    btn.textContent = isCur ? '⏸' : '▶';
  });
}

function updateMediaSession(item) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: item.title || 'Podcast HugoDécrypte',
      artist: 'HugoDécrypte',
      album: item.theme || 'Podcast',
    });
    navigator.mediaSession.setActionHandler('play', () => state.audio?.play());
    navigator.mediaSession.setActionHandler('pause', () => state.audio?.pause());
    navigator.mediaSession.setActionHandler('seekbackward', () => { if (state.audio) state.audio.currentTime = Math.max(0, state.audio.currentTime - 15); });
    navigator.mediaSession.setActionHandler('seekforward', () => { if (state.audio) state.audio.currentTime = Math.min(state.audio.duration || Infinity, state.audio.currentTime + 15); });
  } catch {}
}

async function jumpPodcastRelative(currentItem, delta, openInModal = false) {
  let list = state.items.filter((i) => i.type === 'podcast');
  if (list.length < 2 && state.apiMode) {
    try {
      const resp = await fetch(`/api/media/podcast/${encodeURIComponent(currentItem.id)}`);
      if (resp.ok) {
        const data = await resp.json();
        const targetRef = delta < 0 ? data.prev : data.next;
        if (!targetRef) return toast('Aucun autre épisode dans cette direction.', 'info');
        const fullResp = await fetch(`/api/media/podcast/${encodeURIComponent(targetRef.id)}`);
        if (fullResp.ok) {
          const full = (await fullResp.json()).item;
          if (openInModal) openModal(full);
          else playPodcast(full);
          return;
        }
      }
    } catch {}
  } else if (state.staticCache.podcast) {
    list = state.staticCache.podcast;
  }

  const idx = list.findIndex((x) => x.id === currentItem.id);
  if (idx === -1) return;
  const target = list[idx + delta];
  if (!target) return toast('Aucun autre épisode dans cette direction.', 'info');
  if (openInModal) openModal(target);
  else playPodcast(target);
}

/* ==================== SYNC ==================== */
async function triggerSync() {
  const btn = document.getElementById('syncBtn');
  if (!state.apiMode) {
    toast('Mode statique : la synchronisation tourne automatiquement via GitHub Actions.', 'info');
    return;
  }
  btn.classList.add('is-syncing');
  btn.disabled = true;
  try {
    const resp = await fetch('/api/sync', { method: 'POST' });
    const data = await resp.json();
    if (!resp.ok && data.reason === 'cooldown') {
      toast(`Patiente ${data.waitSec}s avant une nouvelle synchro.`, 'info');
      btn.classList.remove('is-syncing');
      btn.disabled = false;
      return;
    }
    toast('Synchronisation lancée en arrière-plan…', 'info');
    pollSyncStatus();
  } catch {
    toast('Impossible de lancer la synchronisation.', 'error');
    btn.classList.remove('is-syncing');
    btn.disabled = false;
  }
}

function pollSyncStatus() {
  clearInterval(syncPollTimer);
  const btn = document.getElementById('syncBtn');
  syncPollTimer = setInterval(async () => {
    try {
      const resp = await fetch('/api/sync/status', { cache: 'no-store' });
      const st = await resp.json();
      if (!st.running) {
        clearInterval(syncPollTimer);
        btn.classList.remove('is-syncing');
        btn.disabled = false;
        if (st.lastStatus === 'ok') {
          toast(st.lastMessage || 'Flux mis à jour !', 'ok');
          const m = await (await fetch('/api/meta', { cache: 'no-store' })).json();
          state.meta = m;
          updateHeaderMeta();
          renderTrendingHero();
          renderSubFilters();
          await fetchFeed(true);
        } else {
          toast(`Erreur synchro : ${st.lastMessage || 'inconnue'}`, 'error');
        }
      }
    } catch {
      clearInterval(syncPollTimer);
      btn.classList.remove('is-syncing');
      btn.disabled = false;
    }
  }, 1500);
}

/* ==================== UI HELPERS & EVENTS ==================== */
function updateSearchUI() {
  const input = document.getElementById('searchInput');
  const hasVal = input.value.trim().length > 0;
  document.getElementById('searchClearBtn').hidden = !hasVal;
  document.getElementById('searchKbd').hidden = hasVal;
}

function updateRangeButtons() {
  document.querySelectorAll('#rangePills .pill-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.range === state.range);
  });
}

function updateDensityButtons() {
  document.querySelectorAll('.density-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.density === state.density);
  });
}

function resetAllAndGoHome() {
  state.tab = 'all';
  state.ytChannel = 'all';
  state.ytFormat = 'all';
  state.podTheme = 'all';
  state.range = 'all';
  state.date = '';
  state.sort = 'newest';
  state.q = '';
  document.getElementById('searchInput').value = '';
  document.getElementById('datePicker').value = '';
  document.getElementById('dateClearBtn').hidden = true;
  document.getElementById('sortSelect').value = 'newest';
  document.querySelectorAll('#platformTabs .tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'all'));
  updateSearchUI();
  updateRangeButtons();
  renderSubFilters();
  renderTrendingHero();
  fetchFeed(true);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function bindEvents() {
  // Platform tabs
  document.querySelectorAll('#platformTabs .tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tab = btn.dataset.tab;
      document.querySelectorAll('#platformTabs .tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderSubFilters();
      renderTrendingHero();
      fetchFeed(true);
    });
  });

  // Search with debounce
  const searchInput = document.getElementById('searchInput');
  searchInput.addEventListener('input', () => {
    updateSearchUI();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.q = searchInput.value.trim();
      renderTrendingHero();
      fetchFeed(true);
    }, 220);
  });
  document.getElementById('searchClearBtn').addEventListener('click', () => {
    searchInput.value = '';
    state.q = '';
    updateSearchUI();
    renderTrendingHero();
    fetchFeed(true);
    searchInput.focus();
  });

  // Range pills
  document.querySelectorAll('#rangePills .pill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.range = btn.dataset.range;
      state.date = '';
      document.getElementById('datePicker').value = '';
      document.getElementById('dateClearBtn').hidden = true;
      updateRangeButtons();
      renderTrendingHero();
      fetchFeed(true);
    });
  });

  // Date picker
  const datePicker = document.getElementById('datePicker');
  const dateClear = document.getElementById('dateClearBtn');
  datePicker.addEventListener('change', () => {
    state.date = datePicker.value;
    dateClear.hidden = !state.date;
    if (state.date) { state.range = 'all'; updateRangeButtons(); }
    renderTrendingHero();
    fetchFeed(true);
  });
  dateClear.addEventListener('click', () => {
    datePicker.value = '';
    state.date = '';
    dateClear.hidden = true;
    renderTrendingHero();
    fetchFeed(true);
  });

  // Sort
  document.getElementById('sortSelect').addEventListener('change', (e) => {
    state.sort = e.target.value;
    fetchFeed(true);
  });

  // Density toggle
  document.querySelectorAll('.density-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.density = btn.dataset.density;
      localStorage.setItem(STORAGE_KEYS.density, state.density);
      updateDensityButtons();
      renderFeed();
    });
  });

  // Theme toggle
  document.getElementById('themeBtn').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem(STORAGE_KEYS.theme, next);
  });

  // Sync
  document.getElementById('syncBtn').addEventListener('click', triggerSync);

  // Pagination
  document.getElementById('loadMoreBtn').addEventListener('click', () => fetchFeed(false));

  // Modal close
  document.getElementById('modalCloseBtn').addEventListener('click', closeModal);
  document.getElementById('mediaModal').addEventListener('click', (e) => {
    if (e.target.id === 'mediaModal') closeModal();
  });

  // Mini player controls
  document.getElementById('mpPlayPause').addEventListener('click', toggleAudioPlayPause);
  document.getElementById('mpBack15').addEventListener('click', () => {
    if (state.audio) state.audio.currentTime = Math.max(0, state.audio.currentTime - 15);
  });
  document.getElementById('mpFwd15').addEventListener('click', () => {
    if (state.audio) state.audio.currentTime = Math.min(state.audio.duration || Infinity, state.audio.currentTime + 15);
  });
  document.getElementById('mpSkipIntro').addEventListener('click', () => {
    if (state.audio) {
      state.audio.currentTime = Math.max(60, state.audio.currentTime + 60);
      toast('Avancé d\'1 minute', 'info');
    }
  });
  document.getElementById('mpSpeed').addEventListener('click', () => {
    state.speedIdx = (state.speedIdx + 1) % SPEEDS.length;
    const speed = SPEEDS[state.speedIdx];
    localStorage.setItem(STORAGE_KEYS.speed, String(speed));
    document.getElementById('mpSpeed').textContent = `${speed}×`;
    if (state.audio) state.audio.playbackRate = speed;
  });
  document.getElementById('mpMute').addEventListener('click', () => {
    state.muted = !state.muted;
    if (state.audio) state.audio.muted = state.muted;
    document.getElementById('mpMute').textContent = state.muted ? '🔇' : (state.volume < 0.5 ? '🔉' : '🔊');
  });
  document.getElementById('mpVolume').addEventListener('input', (e) => {
    state.volume = Math.min(1, Math.max(0, Number(e.target.value)));
    state.muted = state.volume === 0;
    localStorage.setItem(STORAGE_KEYS.volume, String(state.volume));
    if (state.audio) {
      state.audio.volume = state.volume;
      state.audio.muted = state.muted;
    }
    document.getElementById('mpMute').textContent = state.muted ? '🔇' : (state.volume < 0.5 ? '🔉' : '🔊');
  });
  document.getElementById('mpPrev').addEventListener('click', () => {
    if (state.audioItem) jumpPodcastRelative(state.audioItem, -1, false);
  });
  document.getElementById('mpNext').addEventListener('click', () => {
    if (state.audioItem) jumpPodcastRelative(state.audioItem, 1, false);
  });
  document.getElementById('mpClose').addEventListener('click', () => {
    if (state.audio) {
      saveProgress(state.audioItem?.id, state.audio.currentTime, state.audio.duration);
      state.audio.pause();
      state.audio = null;
    }
    state.audioItem = null;
    state.isPlaying = false;
    document.getElementById('miniPlayer').hidden = true;
    syncInlinePlayButtons();
  });
  document.getElementById('miniOpenDetail').addEventListener('click', () => {
    if (state.audioItem) openModal(state.audioItem);
  });
  document.getElementById('miniProgressTrack').addEventListener('click', (e) => {
    if (!state.audio || !state.audio.duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    state.audio.currentTime = ratio * state.audio.duration;
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if (e.key === 'Escape') {
      closeModal();
      return;
    }
    if ((e.key === '/' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) && !typing) {
      e.preventDefault();
      searchInput.focus();
      return;
    }
    if (state.modalItem && state.modalItem.type === 'instagram' && !typing) {
      if (e.key === 'ArrowRight') moveCarousel(1);
      if (e.key === 'ArrowLeft') moveCarousel(-1);
    }
    if (e.key === ' ' && !typing && state.audio && !state.modalItem) {
      e.preventDefault();
      toggleAudioPlayPause();
    }
  });
}

document.addEventListener('DOMContentLoaded', initApp);
