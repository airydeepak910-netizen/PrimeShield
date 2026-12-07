'use strict';

const DEFAULT_CONFIG = {
  enabled: true,
  apiPrune: true,
  manifestPrune: true,
  skipPromos: true,
  fallbackSkip: true,
  muteAds: true,
  skipIntro: false,
  hidePauseAds: true,
  nextEpisodeButton: true,
  autoNextEpisode: true
};

const DEFAULT_STATS = {
  api: 0,
  cuepoints: 0,
  manifests: 0,
  skipped: 0
};

const SETTING_KEYS = [
  'enabled',
  'apiPrune',
  'manifestPrune',
  'skipPromos',
  'fallbackSkip',
  'muteAds',
  'hidePauseAds',
  'skipIntro',
  'nextEpisodeButton',
  'autoNextEpisode'
];

let currentConfig = { ...DEFAULT_CONFIG };

function formatNum(n) {
  const v = Number(n) || 0;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

function renderConfig(cfg) {
  currentConfig = { ...DEFAULT_CONFIG, ...cfg };
  for (const key of SETTING_KEYS) {
    const el = document.getElementById(`toggle-${key}`);
    if (el) el.checked = Boolean(currentConfig[key]);
  }

  const pill = document.getElementById('status-pill');
  const label = document.getElementById('status-label');
  const panel = document.getElementById('controls-panel');

  if (currentConfig.enabled) {
    pill?.classList.remove('disabled');
    if (label) label.textContent = 'Shield Active';
    panel?.classList.remove('disabled');
  } else {
    pill?.classList.add('disabled');
    if (label) label.textContent = 'Paused';
    panel?.classList.add('disabled');
  }
}

function renderStats(stats) {
  const s = { ...DEFAULT_STATS, ...(stats || {}) };
  const total = s.api + s.cuepoints + s.manifests + s.skipped;
  document.getElementById('stat-total').textContent = formatNum(total);
  document.getElementById('stat-cuepoints').textContent = formatNum(s.cuepoints + s.api);
  document.getElementById('stat-manifests').textContent = formatNum(s.manifests);
  document.getElementById('stat-skipped').textContent = formatNum(s.skipped);
}

function init() {
  chrome.storage.local.get({ config: DEFAULT_CONFIG, stats: DEFAULT_STATS }, (res) => {
    renderConfig(res.config || DEFAULT_CONFIG);
    renderStats(res.stats || DEFAULT_STATS);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.config?.newValue) renderConfig(changes.config.newValue);
    if (changes.stats?.newValue) renderStats(changes.stats.newValue);
  });

  for (const key of SETTING_KEYS) {
    const el = document.getElementById(`toggle-${key}`);
    if (!el) continue;
    el.addEventListener('change', () => {
      const next = { ...currentConfig, [key]: el.checked };
      renderConfig(next);
      chrome.storage.local.set({ config: next });
    });
  }

  document.getElementById('btn-open-prime')?.addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://www.primevideo.com/' });
  });

  document.getElementById('btn-reset')?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'PRIMESHIELD_RESET_STATS' }, () => {
      renderStats(DEFAULT_STATS);
    });
  });
}

document.addEventListener('DOMContentLoaded', init);
