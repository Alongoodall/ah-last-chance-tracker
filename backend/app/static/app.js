/**
 * AH Last Chance Tracker — Dashboard Application Logic
 *
 * Architecture:
 *   state   → single source of truth
 *   API     → thin wrappers around fetch()
 *   render  → pure DOM functions driven by state
 *   events  → wires UI interactions to state + render
 */

'use strict';

// ═══════════════════════════════════ STATE ═══════════════════════════════════

const state = {
  stores: [],
  storesError: false,
  view: null,
  results: new Map(),
  pending: new Map(),
  errors: new Set(),
  bargains: [],
  filtered: [],
  search: '',
  minDiscount: 0,
  category: '',         // '' = all
  activity: '',
  activityDay: null,
  inStockOnly: true,
  favoritesOnly: false,
  loading: false,
  historyChart: null,
  historyRequest: 0,
  autoRefreshMs: 5 * 60 * 1000,   // 5 minutes (fallback when SSE is down)
  autoRefreshTimer: null,
  sseSource: null,            // active EventSource, or null
  sseConnected: false,
};

// ═══════════════════════════════════ FAVOURITES ══════════════════════════════

const FAVOURITE_STORES = 'favourite-stores';
const VIEW_KEY = 'ah_tracker_store_view';

function readPreference(key) {
  try { return JSON.parse(localStorage.getItem(key)); }
  catch { return null; }
}

function writePreference(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { /* The preference still works until the page closes. */ }
}

function savedFavourites(key) {
  const saved = readPreference(key);
  const ids = new Set(Array.isArray(saved) ? saved.filter(Number.isSafeInteger) : []);
  return {
    has: id => ids.has(id),
    toggle(id) {
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      writePreference(key, [...ids]);
    },
    count: () => ids.size,
  };
}

const favourites = savedFavourites('ah_tracker_favourites');
const favouriteStores = savedFavourites('ah_tracker_favourite_stores');

// ═══════════════════════════════════ API ═════════════════════════════════════

const API = {
  async getStores() {
    const r = await fetch('/api/stores');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },

  async getBargains(storeId) {
    const r = await fetch(
      `/api/stores/${storeId}/bargains?in_stock=false&include_today_changes=true`,
      { cache: 'no-store' },
    );
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return {
      bargains: await r.json(),
      fetchedAt: Date.parse(r.headers.get('X-Snapshot-Fetched-At')) || null,
      interval: Number(r.headers.get('X-Collection-Interval-Minutes')) || 10,
      tracked: r.headers.get('X-Store-Tracked') !== '0',
      todayComparable: r.headers.get('X-Today-Comparable') === '1',
    };
  },

  async getHistory(productId, storeId) {
    const r = await fetch(`/api/products/${productId}/history?store_id=${storeId}&limit=200`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },
};

// ═══════════════════════════════════ HELPERS ═════════════════════════════════

function formatEuro(value) {
  if (value == null) return '–';
  return new Intl.NumberFormat('nl-NL', { style: 'currency', currency: 'EUR' }).format(value);
}

function formatDiscount(pct) {
  if (pct == null) return '–';
  return `−${Math.round(pct)}%`;
}

function discountTier(pct) {
  if (pct >= 70) return '70';
  if (pct >= 40) return '40';
  if (pct >= 25) return '25';
  return 'other';
}

function stockClass(n) {
  if (n <= 2) return 'stock-low';
  if (n <= 5) return 'stock-mid';
  return 'stock-ok';
}

function stockLabel(n) {
  if (n === 0) return '✕ uitverkocht';
  if (n === 1) return '1 over';
  return `${n}×`;
}

function timeAgo(date) {
  const secs = Math.max(0, Math.floor((Date.now() - date) / 1000));
  if (secs < 60) return 'minder dan 1 min geleden';
  if (secs < 3600) return `${Math.floor(secs / 60)}m geleden`;
  if (secs < 86_400) return `${Math.floor(secs / 3600)}u geleden`;
  return `${Math.floor(secs / 86_400)}d geleden`;
}

const HTML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => HTML_ENTITIES[char]);
}

function storeName(store) {
  const name = store.name?.trim();
  return name ? [name, store.city].filter(Boolean).join(' — ') : `Winkel #${store.id}`;
}

function visibleStores() {
  return state.view === FAVOURITE_STORES
    ? state.stores.filter(store => favouriteStores.has(store.id))
    : state.stores.filter(store => store.id === state.view);
}

function formatDateTime(isoStr) {
  const d = new Date(isoStr);
  return d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
}

function formatDateTimeFull(isoStr) {
  const d = new Date(isoStr);
  return d.toLocaleString('nl-NL', {
    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
  });
}

const storeDate = new Intl.DateTimeFormat('nl-NL', { timeZone: 'Europe/Amsterdam' });
const storeTime = new Intl.DateTimeFormat('nl-NL', {
  timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit',
});
const changePercentage = new Intl.NumberFormat('nl-NL', { maximumFractionDigits: 2 });

function isToday(value) {
  const timestamp = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(timestamp) && storeDate.format(timestamp) === state.activityDay;
}

// ═══════════════════════════════════ FILTER ══════════════════════════════════

function applyFilters() {
  const q = state.search.toLowerCase();
  state.filtered = state.bargains.filter(item => {
    const p = item.product;
    if (!p) return false;

    // Favourites-only mode
    if (state.favoritesOnly && !favourites.has(item.product_id)) return false;

    // Text search
    if (q) {
      const haystack = `${p.title} ${p.brand} ${p.category} ${p.sales_unit_size}`.toLowerCase();
      if (!haystack.includes(q)) return false;
    }

    // Min discount
    if (state.minDiscount > 0) {
      if ((item.markdown_percentage ?? 0) < state.minDiscount) return false;
    }

    // Category
    if (state.category && p.category !== state.category) {
      return false;
    }

    // Stock
    if (state.inStockOnly && item.stock === 0) return false;

    if (state.activity === 'new' && !isToday(item.first_seen_today_at)) return false;
    if (state.activity === 'increased' && !isToday(item.discount_increase_today?.observed_at)) {
      return false;
    }

    return true;
  });
}

// ═══════════════════════════════════ RENDER ══════════════════════════════════

function renderStoreSelect() {
  const sel = document.getElementById('store-select');
  const starred = state.stores.filter(store => favouriteStores.has(store.id));
  const other = state.stores.filter(store => !favouriteStores.has(store.id));
  const options = [];
  if (starred.length) {
    options.push(new Option(`Favoriete winkels (${starred.length})`, FAVOURITE_STORES));
  }
  for (const store of [...starred, ...other]) {
    const star = favouriteStores.has(store.id) ? '★ ' : '';
    options.push(new Option(star + storeName(store), store.id));
  }
  sel.replaceChildren(...(options.length ? options : [new Option('Geen winkels gevonden', '')]));
  sel.value = state.view ?? '';
  sel.disabled = !options.length;

  const button = document.getElementById('btn-favourite-store');
  const store = state.stores.find(store => store.id === state.view);
  const pressed = Boolean(store && favouriteStores.has(store.id));
  button.disabled = !store;
  button.setAttribute('aria-pressed', String(pressed));
  const action = pressed ? 'Verwijder favoriete winkel' : 'Voeg toe aan favoriete winkels';
  button.setAttribute('aria-label', store ? `${action}: ${storeName(store)}` : 'Favoriete winkel');
  button.title = button.getAttribute('aria-label');
}

function renderCategorySelect() {
  const categories = new Set(state.bargains.map(b => b.product?.category).filter(Boolean));
  if (state.category) categories.add(state.category);

  const sel = document.getElementById('category-select');
  sel.replaceChildren(new Option('Alle categorieën', ''), ...[...categories]
    .sort((a, b) => a.localeCompare(b, 'nl'))
    .map(category => new Option(category, category)));
  sel.value = state.category;
}

function renderStats() {
  const items = state.filtered;
  const current = items.filter(item => !item.historical);
  const older = items.length - current.length;
  const counts = { 25: 0, 40: 0, 70: 0 };
  for (const item of current) {
    const tier = discountTier(item.markdown_percentage);
    if (tier !== 'other') counts[tier] += 1;
  }
  const countLabel = `${current.length} actuele deal${current.length !== 1 ? 's' : ''}`;
  document.getElementById('stats-count').textContent = older
    ? `${countLabel} · ${older} verouderd`
    : countLabel;

  document.getElementById('stats-pills').innerHTML = [70, 40, 25]
    .filter(tier => counts[tier] > 0)
    .map(tier => `<span class="stat-pill stat-pill-${tier}">${tier}%: ${counts[tier]}</span>`)
    .join('');
}

function isStale(result) {
  return Boolean(result?.fetchedAt && Date.now() - result.fetchedAt > result.interval * 120_000);
}

function isHistorical(result) {
  return result?.tracked === false || isStale(result);
}

function statusForStore(store) {
  const result = state.results.get(store.id);
  const age = result?.fetchedAt ? timeAgo(result.fetchedAt) : '';
  if (state.errors.has(store.id)) {
    return age ? `Vernieuwen mislukt · laatst bijgewerkt ${age}` : 'Laden mislukt';
  }
  if (!result && state.pending.has(store.id)) return 'Laden…';
  if (result?.tracked === false) return age ? `Niet gevolgd · laatst bijgewerkt ${age}` : 'Niet gevolgd';
  if (!age) return 'Nog geen gegevens';
  return isStale(result) ? `Verouderd · bijgewerkt ${age}` : `Bijgewerkt ${age}`;
}

function renderRefresh() {
  const dot = document.getElementById('refresh-dot');
  const label = document.getElementById('refresh-label');
  const stores = visibleStores();
  const comparing = state.view === FAVOURITE_STORES;
  const needsAttention = store => state.errors.has(store.id) || isHistorical(state.results.get(store.id));
  const status = document.getElementById('store-status');
  status.hidden = !stores.length;
  status.classList.toggle('store-status-mobile', !comparing && !stores.some(needsAttention));
  const markup = stores.map(store => `
    <p class="store-status-item${needsAttention(store) ? ' store-status-error' : ''}">
      <strong>${escapeHtml(storeName(store))}</strong><span>${statusForStore(store)}</span>
    </p>`).join('');
  if (status.dataset.markup !== markup) {
    status.innerHTML = markup;
    status.dataset.markup = markup;
  }

  const store = stores[0];
  const ready = stores.some(store => state.results.get(store.id)?.fetchedAt);
  const marker = stores.some(needsAttention) ? ' stale' : ready ? ' active' : '';
  dot.className = 'refresh-dot' + marker;
  const result = store && state.results.get(store.id);
  label.textContent = comparing ? `${stores.length} winkels`
    : store && needsAttention(store) ? 'Controleer winkelgegevens'
    : result?.fetchedAt ? timeAgo(result.fetchedAt) : '–';
}

function buildCard(item) {
  const p = item.product;
  if (!p) return '';

  const title = escapeHtml(p.title);
  const store = state.view === FAVOURITE_STORES ? escapeHtml(storeName(item.store)) : '';
  const disc = item.markdown_percentage ?? 0;
  const tier = discountTier(disc);
  const saving = (item.price_was != null && item.price_now != null)
    ? item.price_was - item.price_now : null;
  const isFav = favourites.has(item.product_id);
  const firstSeen = item.first_seen_today_at;
  const increase = item.discount_increase_today;

  // Expiry days remaining
  let expiryStr = '';
  if (item.markdown_expiration_date) {
    const exp = new Date(item.markdown_expiration_date);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const days = Math.round((exp - today) / 86_400_000);
    if (days === 0) expiryStr = '⏰ Verloopt vandaag';
    else if (days === 1) expiryStr = '📅 Verloopt morgen';
    else if (days > 0) expiryStr = `📅 THT: ${days}d`;
  }

  // Product image — graceful fallback to a coloured tile
  const imgHtml = p.image_url
    ? `<img
        class="card-img"
        src="${escapeHtml(p.image_url)}"
        alt="${title}"
        loading="lazy"
        onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"
      />
      <div class="card-img-fallback" style="display:none"></div>`
    : `<div class="card-img-fallback"></div>`;

  return `
  <article
    class="card card-disc-${tier}"
    role="listitem"
    tabindex="0"
    data-product-id="${item.product_id}"
    data-product-title="${title}"
    data-store-id="${item.store.id}"
    aria-label="${title} – ${formatDiscount(disc)} korting${store ? ` – ${store}` : ''}"
  >
    <div class="card-img-wrap">
      ${imgHtml}
      <span class="card-badge badge-${tier}">${formatDiscount(disc)}</span>
      <button
        class="card-fav ${isFav ? 'active' : ''}"
        data-fav-id="${item.product_id}"
        aria-pressed="${isFav}"
        aria-label="${isFav ? 'Verwijder uit favorieten' : 'Voeg toe aan favorieten'}"
        title="${isFav ? 'Favoriet verwijderen' : 'Als favoriet markeren'}"
      >★</button>
    </div>

    <div class="card-body">
      <div class="card-category">${escapeHtml(p.category || '–')}</div>
      <h3 class="card-title">${title}</h3>
      <div class="card-brand">${escapeHtml(p.brand || '–')}</div>
      ${store ? `<p class="card-store">${store}${item.historical ? ' · Verouderd' : ''}</p>` : ''}

      <div class="card-prices">
        <span class="price-now">${formatEuro(item.price_now)}</span>
        ${item.price_was ? `<span class="price-was">${formatEuro(item.price_was)}</span>` : ''}
        ${saving ? `<span class="price-saving">−${formatEuro(saving)}</span>` : ''}
      </div>

      <div class="card-footer">
        <span class="card-unit">${escapeHtml(p.sales_unit_size || '')}</span>
        <span class="stock-badge ${stockClass(item.stock)}">
          ${stockLabel(item.stock)}
        </span>
      </div>

      ${expiryStr ? `<div class="expiry-tag">${expiryStr}</div>` : ''}
      ${isToday(firstSeen)
        ? `<p class="card-activity">Nieuw gezien om ${storeTime.format(Date.parse(firstSeen))}</p>`
        : ''}
      ${isToday(increase?.observed_at) ? `<p class="card-activity">
        Korting ${changePercentage.format(increase.from_percentage)}%
        → ${changePercentage.format(increase.to_percentage)}%
        om ${storeTime.format(Date.parse(increase.observed_at))}
      </p>` : ''}
    </div>
  </article>`;
}

function renderCards() {
  const grid = document.getElementById('card-grid');
  const msg = document.getElementById('state-message');

  if (state.loading) {
    msg.innerHTML = '<div class="spinner"></div><p>Deals laden…</p>';
    msg.classList.remove('hidden');
    grid.innerHTML = '';
    return;
  }

  if (state.stores.length === 0) {
    msg.textContent = state.storesError
      ? 'Winkels laden mislukt. Probeer opnieuw met Vernieuwen.'
      : 'Geen winkels gevonden. Voer eerst een collectie uit voor een ingestelde winkel.';
    msg.classList.remove('hidden');
    grid.innerHTML = '';
    return;
  }

  if (state.filtered.length === 0) {
    const stores = visibleStores();
    const available = stores.some(store => state.results.get(store.id)?.fetchedAt);
    if (!available) {
      msg.textContent = stores.some(store => state.errors.has(store.id))
        ? 'Geen deals geladen. Probeer opnieuw met Vernieuwen.'
        : 'Voor deze selectie zijn nog geen winkelgegevens beschikbaar.';
    } else if (state.activity) {
      const comparable = stores.some(store => {
        const result = state.results.get(store.id);
        return result?.todayComparable && isToday(result.fetchedAt);
      });
      msg.textContent = comparable
        ? 'Geen deals met deze wijziging voor deze filters.'
        : 'Nog niet genoeg metingen van vandaag om wijzigingen te vergelijken.';
    } else {
      const hasFilters = state.search || state.minDiscount || state.category || state.favoritesOnly
        || state.bargains.length;
      msg.textContent = hasFilters
        ? 'Geen deals gevonden voor deze filters.'
        : 'Geen Laatste Kans-deals in de laatst opgehaalde winkelgegevens.';
    }
    msg.classList.remove('hidden');
    grid.innerHTML = '';
    return;
  }

  msg.classList.add('hidden');
  grid.innerHTML = state.filtered.map(buildCard).join('');
}

// ═══════════════════════════════════ HISTORY PANEL ═══════════════════════════

function openHistoryPanel(productId, productTitle, storeId) {
  const panel = document.getElementById('history-panel');
  const overlay = document.getElementById('overlay');
  const store = state.stores.find(store => store.id === storeId);
  const label = store ? `${storeName(store)} · ` : '';
  const request = ++state.historyRequest;

  document.getElementById('history-title').textContent = productTitle;
  document.getElementById('history-subtitle').textContent = label + 'Laden…';
  document.getElementById('history-current').innerHTML = '';
  document.getElementById('history-table-body').innerHTML = '';

  if (state.historyChart) { state.historyChart.destroy(); state.historyChart = null; }
  const canvas = document.getElementById('history-chart');
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  panel.classList.add('open');
  panel.setAttribute('aria-hidden', 'false');
  overlay.classList.add('show');
  document.body.classList.add('panel-open');

  API.getHistory(productId, storeId)
    .then(data => {
      if (request === state.historyRequest) renderHistoryPanel(data, label);
    })
    .catch(err => {
      if (request === state.historyRequest) {
        document.getElementById('history-subtitle').textContent = `${label}Fout: ${err.message}`;
      }
    });
}

function closeHistoryPanel() {
  state.historyRequest += 1;
  const panel = document.getElementById('history-panel');
  panel.classList.remove('open');
  panel.setAttribute('aria-hidden', 'true');
  document.getElementById('overlay').classList.remove('show');
  document.body.classList.remove('panel-open');
}

function renderHistoryPanel(data, storeLabel) {
  const { product, entries } = data;

  // Subtitle
  document.getElementById('history-subtitle').textContent =
    `${storeLabel}${[product.brand, product.sales_unit_size].filter(Boolean).join(' · ')} · ${entries.length} meetpunt${entries.length !== 1 ? 'en' : ''}`;

  // Current stats (latest entry)
  const latest = entries[entries.length - 1];
  if (latest) {
    const discColor = (latest.markdown_percentage ?? 0) >= 70 ? 'red'
      : (latest.markdown_percentage ?? 0) >= 40 ? 'orange' : 'green';
    document.getElementById('history-current').innerHTML = `
      <div class="history-stat">
        <div class="history-stat-label">Laatste gemeten prijs</div>
        <div class="history-stat-value">${formatEuro(latest.price_now)}</div>
      </div>
      <div class="history-stat">
        <div class="history-stat-label">Korting</div>
        <div class="history-stat-value ${discColor}">${formatDiscount(latest.markdown_percentage)}</div>
      </div>
      <div class="history-stat">
        <div class="history-stat-label">Voorraad</div>
        <div class="history-stat-value">${latest.stock}</div>
      </div>`;
  }

  // Chart
  const labels = entries.map(e => formatDateTime(e.fetched_at));
  const prices = entries.map(e => e.price_now);
  const discounts = entries.map(e => e.markdown_percentage);

  const chartFont = { family: "'Inter', sans-serif", size: 11 };
  const gridColor = 'rgba(255,255,255,0.05)';
  const textColor = '#94a3b8';

  if (typeof Chart !== 'undefined') state.historyChart = new Chart(document.getElementById('history-chart'), {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'Prijs (€)',
          data: prices,
          borderColor: '#1a7bff',
          backgroundColor: 'rgba(26,123,255,0.08)',
          borderWidth: 2,
          pointRadius: entries.length < 20 ? 4 : 2,
          pointBackgroundColor: '#1a7bff',
          tension: 0.3,
          fill: true,
          yAxisID: 'y',
        },
        {
          label: 'Korting (%)',
          data: discounts,
          borderColor: '#f97316',
          backgroundColor: 'rgba(249,115,22,0.06)',
          borderWidth: 2,
          pointRadius: entries.length < 20 ? 4 : 2,
          pointBackgroundColor: '#f97316',
          tension: 0.3,
          fill: true,
          yAxisID: 'y2',
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: {
          labels: { color: textColor, font: chartFont, boxWidth: 12, padding: 12 },
        },
        tooltip: {
          backgroundColor: 'rgba(20,31,51,0.95)',
          borderColor: 'rgba(255,255,255,0.1)',
          borderWidth: 1,
          titleColor: '#f1f5f9',
          bodyColor: '#94a3b8',
          callbacks: {
            label(ctx) {
              return ctx.datasetIndex === 0
                ? ` ${formatEuro(ctx.raw)}`
                : ` ${ctx.raw != null ? Math.round(ctx.raw) + '%' : '–'}`;
            },
          },
        },
      },
      scales: {
        x: {
          ticks: { color: textColor, font: chartFont, maxRotation: 0, maxTicksLimit: 6 },
          grid: { color: gridColor },
        },
        y: {
          position: 'left',
          ticks: { color: '#1a7bff', font: chartFont, callback: v => formatEuro(v) },
          grid: { color: gridColor },
        },
        y2: {
          position: 'right',
          ticks: { color: '#f97316', font: chartFont, callback: v => `${v}%` },
          grid: { drawOnChartArea: false },
          min: 0, max: 100,
        },
      },
    },
  });

  // Table
  const tbody = document.getElementById('history-table-body');
  tbody.innerHTML = [...entries].reverse().map(e => {
    const disc = e.markdown_percentage != null ? Math.round(e.markdown_percentage) : null;
    const discColor = disc >= 70 ? 'var(--disc-70)' : disc >= 40 ? 'var(--disc-40)' : 'var(--disc-25)';
    return `
    <tr>
      <td>${formatDateTimeFull(e.fetched_at)}</td>
      <td class="mono" style="font-weight:600">${formatEuro(e.price_now)}</td>
      <td class="mono" style="color:${discColor};font-weight:600">${disc != null ? disc + '%' : '–'}</td>
      <td class="mono">${e.stock}</td>
    </tr>`;
  }).join('');
}

// ═══════════════════════════════════ DATA LOADING ════════════════════════════

async function loadStores() {
  try {
    state.stores = await API.getStores();
    state.storesError = false;
    const saved = state.view ?? readPreference(VIEW_KEY);
    if (saved === FAVOURITE_STORES && state.stores.some(store => favouriteStores.has(store.id))) {
      state.view = saved;
    } else {
      state.view = state.stores.find(store => store.id === saved)?.id ?? state.stores[0]?.id ?? null;
    }
  } catch (err) {
    state.storesError = true;
  }
  renderStoreSelect();
}

function renderDeals() {
  state.activityDay = storeDate.format(Date.now());
  applyFilters();
  renderCards();
  renderStats();
}

function renderView() {
  const stores = visibleStores();
  const pending = stores.some(store => state.pending.has(store.id));
  state.loading = pending && !stores.some(store => state.results.has(store.id));
  state.bargains = stores.flatMap(store => {
    const result = state.results.get(store.id);
    const historical = isHistorical(result);
    return (result?.bargains ?? []).map(item => ({ ...item, store, historical }));
  });
  if (state.view === FAVOURITE_STORES) {
    state.bargains.sort((a, b) => Number(a.historical) - Number(b.historical)
      || (b.markdown_percentage ?? -1) - (a.markdown_percentage ?? -1));
  }
  document.getElementById('btn-refresh').classList.toggle('spinning', pending);
  renderCategorySelect();
  renderDeals();
  renderRefresh();
}

function loadStoreBargains(storeId, supersede = false) {
  if (!supersede && state.pending.has(storeId)) return state.pending.get(storeId);
  // Every result belongs to one store. A request started before a snapshot
  // event must not overwrite the newer response.
  const request = API.getBargains(storeId).then(result => {
    if (state.pending.get(storeId) !== request) return false;
    state.results.set(storeId, result);
    state.errors.delete(storeId);
    return true;
  }).catch(() => {
    if (state.pending.get(storeId) === request) state.errors.add(storeId);
    return false;
  }).finally(() => {
    if (state.pending.get(storeId) !== request) return;
    state.pending.delete(storeId);
    if (visibleStores().some(store => store.id === storeId)) renderView();
  });
  state.pending.set(storeId, request);
  return request;
}

function loadBargains() {
  const requests = visibleStores().map(store => loadStoreBargains(store.id));
  renderView();
  return Promise.all(requests);
}

// ═══════════════════════════════════ AUTO REFRESH ════════════════════════════

/**
 * Polling fallback — only used when the SSE connection is down.
 * Once SSE reconnects, new snapshots arrive instantly and polling
 * is cancelled until the next disconnect.
 */
function scheduleAutoRefresh() {
  cancelAutoRefresh();
  if (state.sseConnected) return;
  state.autoRefreshTimer = setTimeout(async () => {
    if (!state.stores.length) await loadStores();
    await loadBargains();
    scheduleAutoRefresh();
  }, state.autoRefreshMs);
}

function cancelAutoRefresh() {
  if (state.autoRefreshTimer) {
    clearTimeout(state.autoRefreshTimer);
    state.autoRefreshTimer = null;
  }
}

setInterval(() => {
  if (state.bargains.some(item => item.historical !== isHistorical(state.results.get(item.store.id)))) {
    renderView();
  } else {
    if (state.activityDay !== storeDate.format(Date.now())) renderDeals();
    renderRefresh();
  }
}, 30_000);

// ═══════════════════════════════════ SSE ═════════════════════════════════════

/** Show a brief toast notification. */
function showToast(message) {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.innerHTML = '<span class="toast-dot"></span><span></span>';
  toast.lastElementChild.textContent = message;
  container.appendChild(toast);

  const remove = () => {
    toast.classList.add('leaving');
    toast.addEventListener('animationend', () => toast.remove(), { once: true });
  };
  setTimeout(remove, 3500);
}

/** Update the SSE indicator dot + label. */
function setSseStatus(status) {
  // status: 'connected' | 'reconnecting' | 'disconnected'
  const dot = document.getElementById('sse-dot');
  const label = document.getElementById('sse-label');
  if (!dot || !label) return;

  dot.className = `sse-dot ${status}`;
  const labels = {
    connected: 'Live',
    reconnecting: 'Verbinden…',
    disconnected: 'Offline',
  };
  label.textContent = labels[status] ?? status;
  state.sseConnected = (status === 'connected');
}

/** Open the SSE connection. Reconnects automatically on error. */
function startSSE() {
  if (!window.EventSource) {
    // Browser doesn't support SSE — fall back to polling only
    setSseStatus('disconnected');
    scheduleAutoRefresh();
    return;
  }

  // Don't open a second connection
  if (state.sseSource) {
    state.sseSource.close();
    state.sseSource = null;
  }

  setSseStatus('reconnecting');

  const es = new EventSource('/api/events');
  state.sseSource = es;

  let reconnecting = false;
  es.addEventListener('open', async () => {
    setSseStatus('connected');
    cancelAutoRefresh();
    if (reconnecting) {
      await loadStores();
      await loadBargains();
      reconnecting = false;
    }
  });

  es.addEventListener('snapshot_ready', async e => {
    let data;
    try {
      data = JSON.parse(e.data);
    } catch (err) {
      console.warn('SSE parse error:', err);
      return;
    }
    if (!state.stores.some(store => store.id === data.store_id)) await loadStores();
    const store = visibleStores().find(store => store.id === data.store_id);
    if (store) {
      if (await loadStoreBargains(store.id, true) && visibleStores().some(s => s.id === store.id)) {
        showToast(`${storeName(store)} bijgewerkt`);
      }
    } else {
      state.results.delete(data.store_id);
      state.pending.delete(data.store_id);
      state.errors.delete(data.store_id);
    }
  });

  es.addEventListener('error', () => {
    reconnecting = true;
    setSseStatus('reconnecting');
    // EventSource will attempt automatic reconnection;
    // start polling in the meantime so we're not stuck waiting
    scheduleAutoRefresh();
  });
}

// Update the favourites chip label and active state
function updateFavChip() {
  const btn = document.getElementById('chip-fav');
  if (!btn) return;
  const count = favourites.count();
  btn.textContent = count > 0 ? `★ Favoriete producten (${count})` : '★ Favoriete producten';
  btn.setAttribute('aria-pressed', String(state.favoritesOnly));
  btn.classList.toggle('active', state.favoritesOnly);
}

// ═══════════════════════════════════ EVENTS ══════════════════════════════════

function wireEvents() {
  document.getElementById('store-select').addEventListener('change', e => {
    const value = e.target.value;
    state.view = value === FAVOURITE_STORES ? value : Number(value);
    writePreference(VIEW_KEY, state.view);
    closeHistoryPanel();
    renderStoreSelect();
    loadBargains().then(scheduleAutoRefresh);
  });

  document.getElementById('btn-favourite-store').addEventListener('click', () => {
    if (!Number.isSafeInteger(state.view)) return;
    favouriteStores.toggle(state.view);
    renderStoreSelect();
  });

  document.getElementById('btn-refresh').addEventListener('click', async () => {
    await loadStores();
    await loadBargains();
    scheduleAutoRefresh();
  });

  // Search
  let searchTimer;
  document.getElementById('search-input').addEventListener('input', e => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = e.target.value.trim();
      renderDeals();
    }, 150);
  });

  const discountChips = document.querySelectorAll('.chip[data-discount]');
  discountChips.forEach(chip => {
    chip.addEventListener('click', () => {
      discountChips.forEach(button => button.classList.toggle('active', button === chip));
      state.minDiscount = Number(chip.dataset.discount);
      renderDeals();
    });
  });

  document.getElementById('chip-fav').addEventListener('click', () => {
    state.favoritesOnly = !state.favoritesOnly;
    updateFavChip();
    renderDeals();
  });
  updateFavChip();

  // Category
  document.getElementById('category-select').addEventListener('change', e => {
    state.category = e.target.value;
    renderDeals();
  });

  document.getElementById('activity-select').addEventListener('change', e => {
    state.activity = e.target.value;
    renderDeals();
  });

  // Stock toggle
  document.getElementById('in-stock-toggle').addEventListener('change', e => {
    state.inStockOnly = e.target.checked;
    renderDeals();
  });

  const grid = document.getElementById('card-grid');
  grid.addEventListener('click', e => {
    const favBtn = e.target.closest('.card-fav');
    if (favBtn) {
      const productId = Number(favBtn.dataset.favId);
      favourites.toggle(productId);
      updateFavChip();
      if (state.favoritesOnly) {
        renderDeals();
      } else {
        const pressed = favourites.has(productId);
        for (const button of grid.querySelectorAll(`[data-fav-id="${productId}"]`)) {
          button.classList.toggle('active', pressed);
          button.setAttribute('aria-pressed', String(pressed));
          button.setAttribute('aria-label', pressed ? 'Verwijder uit favorieten' : 'Voeg toe aan favorieten');
          button.title = pressed ? 'Favoriet verwijderen' : 'Als favoriet markeren';
        }
      }
      return;
    }

    const card = e.target.closest('.card');
    if (!card) return;
    openHistoryPanel(
      parseInt(card.dataset.productId, 10),
      card.dataset.productTitle,
      Number(card.dataset.storeId),
    );
  });

  grid.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.card')) {
      e.preventDefault();
      e.target.click();
    }
  });

  // Close history panel
  document.getElementById('btn-close-history').addEventListener('click', closeHistoryPanel);
  document.getElementById('overlay').addEventListener('click', closeHistoryPanel);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeHistoryPanel();
  });
}

// ═══════════════════════════════════ INIT ════════════════════════════════════

async function init() {
  wireEvents();
  await loadStores();
  await loadBargains();
  // Start SSE — it cancels polling when connected, falls back to polling on error
  startSSE();
}

document.addEventListener('DOMContentLoaded', init);
