const els = {
  themeToggle: document.getElementById('themeToggle'),
  filters: document.getElementById('filters'),
  statusRow: document.getElementById('statusRow'),
  statusText: document.getElementById('statusText'),
  rescanBtn: document.getElementById('rescanBtn'),
  idleState: document.getElementById('idleState'),
  loadingState: document.getElementById('loadingState'),
  emptyState: document.getElementById('emptyState'),
  resultsState: document.getElementById('resultsState'),
  scanBtn: document.getElementById('scanBtn'),
  grid: document.getElementById('grid'),
};

let allAssets = [];
let activeFilter = 'all';

// ---------- Theme ----------
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
}

function initTheme() {
  chrome.storage.local.get(['theme'], (res) => {
    if (res.theme) {
      applyTheme(res.theme);
    } else {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      applyTheme(prefersDark ? 'dark' : 'light');
    }
  });
}

els.themeToggle.addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme') || 'light';
  const next = current === 'light' ? 'dark' : 'light';
  applyTheme(next);
  chrome.storage.local.set({ theme: next });
});

// ---------- State machine ----------
function showState(name) {
  els.idleState.hidden = name !== 'idle';
  els.loadingState.hidden = name !== 'loading';
  els.emptyState.hidden = name !== 'empty';
  els.resultsState.hidden = name !== 'results';
  els.filters.hidden = name !== 'results' && name !== 'empty' ? true : (name === 'empty');
  els.filters.hidden = name !== 'results';
  els.statusRow.hidden = name !== 'results';
}

// ---------- Scanning ----------
async function scanPage() {
  showState('loading');

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const urls = new Set();

        document.querySelectorAll('img[src]').forEach(img => urls.add(img.src));

        document.querySelectorAll('svg').forEach((svg) => {
          try {
            const serializer = new XMLSerializer();
            const svgStr = serializer.serializeToString(svg);
            urls.add('data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgStr))));
          } catch (e) {}
        });

        document.querySelectorAll('*').forEach(el => {
          const bg = getComputedStyle(el).backgroundImage;
          const match = bg.match(/url\(["']?(.*?)["']?\)/);
          if (match && match[1]) urls.add(match[1]);
        });


  var videos = new Map();
  var seen = new Set();
  // YouTube is left out: its terms don't allow downloading.
  if (!/(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/.test(location.hostname)) {
    var isVideo = function(u) { return /^https?:/i.test(u); };
    var usable = function(u) { return u && isVideo(u) && !/\.(m3u8|mpd)(\?|$)/i.test(u); };
    document.querySelectorAll('video').forEach(function(v) {
      var list = [v.currentSrc, v.src].concat(Array.from(v.querySelectorAll('source'), function(x) { return x.src; }));
      list = Array.from(new Set(list.filter(usable)));
      if (!list.length || list.some(function(u) { return seen.has(u); })) return;
      list.forEach(function(u) { seen.add(u); });
      videos.set(list[0], list);
    });
    document.querySelectorAll('a[href]').forEach(function(a) {
      if (isVideo(a.href) && /\.(mp4|webm|ogv|mov|m4v)(\?.*)?$/i.test(a.href) && !seen.has(a.href)) {
        seen.add(a.href);
        videos.set(a.href, [a.href]);
      }
    });
  }

  return Array.from(urls).filter(function(u) {
    return !seen.has(u) && (/\.(png|jpe?g|svg)(\?.*)?$/i.test(u) || u.indexOf('data:image') === 0);
  }).map(function(u) { return { url: u, video: false }; })
    .concat(Array.from(videos, function(e) { return { url: e[0], video: true, variants: e[1] }; }));
      }
    });
  } catch (e) {
    results = [{ result: [] }];
  }

  const rawUrls = results[0]?.result || [];
  allAssets = rawUrls.map(({ url, video, variants }) => ({ url, variants, type: video ? 'video' : detectType(url) }));

  if (allAssets.length === 0) {
    showState('empty');
    return;
  }

  activeFilter = 'all';
  updatePillStates();
  showState('results');
  renderGrid();
}

function detectType(url) {
  if (url.startsWith('data:image/svg+xml')) return 'svg';
  const clean = url.split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith('.svg')) return 'svg';
  if (clean.endsWith('.png')) return 'png';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'jpg';
  if (url.startsWith('data:image/png')) return 'png';
  if (url.startsWith('data:image/jpeg')) return 'jpg';
  return 'png';
}

function fileExtension(asset) {
  if (asset.type !== 'video') return asset.type;
  const match = asset.url.split(/[?#]/)[0].match(/\.(mp4|webm|ogv|mov|m4v)$/i);
  return match ? match[1].toLowerCase() : 'mp4';
}

// Pixabay names each size of a video the same way, so ask for all of them.
function expandPixabay(url) {
  const match = url.match(/^(https:\/\/cdn\.pixabay\.com\/video\/.+)_(tiny|small|medium|large)\.mp4/i);
  return match ? ['large', 'medium', 'small', 'tiny'].map(size => `${match[1]}_${size}.mp4`) : [url];
}

// Resolves with the video's size, or null if the file can't be loaded.
function probe(url) {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    const done = (result) => { clearTimeout(timer); video.removeAttribute('src'); video.load(); resolve(result); };
    const timer = setTimeout(() => done(null), 8000);
    video.onloadedmetadata = () => done({ url, width: video.videoWidth, height: video.videoHeight });
    video.onerror = () => done(null);
    video.preload = 'metadata';
    video.src = url;
  });
}

// Every size that loads, largest first.
async function findQualities(asset) {
  const urls = [...new Set((asset.variants || [asset.url]).flatMap(expandPixabay))];
  const found = (await Promise.all(urls.map(probe))).filter(Boolean);
  return found.sort((a, b) => b.width * b.height - a.width * a.height);
}

// The list of sizes that covers one video card.
async function openQualityPanel(card, asset, download) {
  if (card.querySelector('.quality-panel')) return;

  const panel = document.createElement('div');
  panel.className = 'quality-panel';

  const close = document.createElement('button');
  close.className = 'quality-close';
  close.setAttribute('aria-label', 'Close');
  close.textContent = '×';
  close.addEventListener('click', () => panel.remove());

  const title = document.createElement('div');
  title.className = 'quality-title';
  title.textContent = 'Checking sizes…';
  title.append(close);
  panel.append(title);
  card.append(panel);

  asset.qualities = asset.qualities || findQualities(asset);
  const found = await asset.qualities;
  title.firstChild.textContent = found.length ? 'Choose a size' : 'Size unknown';

  const list = found.length ? found : [{ url: asset.url }];
  list.forEach((q) => {
    const format = fileExtension({ type: 'video', url: q.url }).toUpperCase();
    const row = document.createElement('button');
    row.className = 'quality-row';
    const label = document.createElement('span');
    label.textContent = q.width ? `${q.width}×${q.height} ${format}` : `${format} file`;
    row.append(label, createDownloadIcon());
    row.addEventListener('click', () => {
      download(q.url);
      panel.remove();
    });
    panel.append(row);
  });
}

// ---------- Rendering ----------
function renderGrid() {
  const filtered = activeFilter === 'all'
    ? allAssets
    : allAssets.filter(a => a.type === activeFilter);

  els.statusText.textContent = `${filtered.length} asset${filtered.length === 1 ? '' : 's'}`;

  els.grid.replaceChildren();

  if (filtered.length === 0) {
    const msg = document.createElement('div');
    msg.style.cssText = 'grid-column: 1 / -1; text-align:center; color:var(--text-dim); font-size:12px; padding:24px 0;';
    msg.textContent = 'No assets match this filter.';
    els.grid.appendChild(msg);
    return;
  }

  filtered.forEach((asset, idx) => {
    const card = document.createElement('div');
    card.className = 'card';

    const shortName = shortenUrl(asset.url);

    const thumb = document.createElement('div');
    thumb.className = 'card-thumb';

    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = asset.type;

    const isVideo = asset.type === 'video';
    const preview = document.createElement(isVideo ? 'video' : 'img');
    if (isVideo) {
      preview.muted = true;
      preview.controls = true;
      preview.preload = 'metadata';
    } else {
      preview.loading = 'lazy';
      preview.alt = '';
      preview.addEventListener('error', () => {
        preview.style.opacity = '0';
      });
    }
    preview.src = asset.url;

    const button = document.createElement('button');
    button.className = 'download-btn';
    button.setAttribute('aria-label', 'Download');
    button.appendChild(createDownloadIcon());
    const download = (url) => {
      chrome.downloads.download({
        url: url,
        filename: `puller_asset_${idx}.${fileExtension({ type: asset.type, url })}`
      });
    };
    button.addEventListener('click', () => {
      if (isVideo) openQualityPanel(card, asset, download);
      else download(asset.url);
    });

    const info = document.createElement('div');
    info.className = 'card-info';
    info.title = asset.url;
    info.textContent = shortName;

    thumb.append(badge, preview, button);
    card.append(thumb, info);

    els.grid.appendChild(card);
  });
}

function createDownloadIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  const set = (el, attrs) => Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
  set(svg, { width: '14', height: '14', viewBox: '0 0 24 24', fill: 'none' });
  set(path, {
    d: 'M12 3v12m0 0l-4-4m4 4l4-4M5 17v2a2 2 0 002 2h10a2 2 0 002-2v-2',
    stroke: 'currentColor', 'stroke-width': '2',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  svg.appendChild(path);
  return svg;
}

function shortenUrl(url) {
  if (url.startsWith('data:')) return 'Inline asset';
  try {
    const u = new URL(url);
    const name = u.pathname.split('/').pop() || u.hostname;
    return decodeURIComponent(name);
  } catch (e) {
    return url.length > 30 ? url.slice(0, 27) + '...' : url;
  }
}

// ---------- Filters ----------
function updatePillStates() {
  document.querySelectorAll('.pill').forEach(pill => {
    pill.classList.toggle('active', pill.dataset.filter === activeFilter);
  });
}

els.filters.addEventListener('click', (e) => {
  const pill = e.target.closest('.pill');
  if (!pill) return;
  activeFilter = pill.dataset.filter;
  updatePillStates();
  renderGrid();
});

// ---------- Buttons ----------
els.scanBtn.addEventListener('click', scanPage);
els.rescanBtn.addEventListener('click', scanPage);

// ---------- Init ----------
initTheme();
showState('idle');
