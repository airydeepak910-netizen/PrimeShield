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

const tabCounts = new Map();

async function syncDnrRuleset(enabled) {
  try {
    await chrome.declarativeNetRequest.updateEnabledRulesets({
      enableRulesetIds: enabled ? ['prime_ad_rules'] : [],
      disableRulesetIds: enabled ? [] : ['prime_ad_rules']
    });
  } catch (_) {
    // Ignore if called before ruleset initialization
  }
}

async function updateBadge(tabId, enabled) {
  if (typeof tabId !== 'number') return;
  try {
    if (!enabled) {
      await chrome.action.setBadgeText({ tabId, text: 'OFF' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#64748b' });
      return;
    }
    const count = tabCounts.get(tabId) || 0;
    await chrome.action.setBadgeText({ tabId, text: count > 0 ? String(Math.min(count, 999)) : '' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#0ea5e9' });
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get({ config: null, stats: null });
  const cfg = { ...DEFAULT_CONFIG, ...(stored.config || {}) };
  const stats = { ...DEFAULT_STATS, ...(stored.stats || {}) };
  await chrome.storage.local.set({ config: cfg, stats });
  await syncDnrRuleset(cfg.enabled);
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.config?.newValue) return;
  const enabled = Boolean(changes.config.newValue.enabled);
  await syncDnrRuleset(enabled);
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (typeof tab.id === 'number') {
      await updateBadge(tab.id, enabled);
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabCounts.delete(tabId);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    tabCounts.set(tabId, 0);
    const { config } = await chrome.storage.local.get({ config: DEFAULT_CONFIG });
    await updateBadge(tabId, Boolean(config.enabled));
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'PRIMESHIELD_HIT') {
    const category = message.category || 'api';
    const count = Math.max(1, Number(message.count) || 1);
    const tabId = sender?.tab?.id;

    chrome.storage.local.get({ stats: DEFAULT_STATS, config: DEFAULT_CONFIG }, async (res) => {
      const stats = { ...DEFAULT_STATS, ...(res.stats || {}) };
      if (Object.prototype.hasOwnProperty.call(stats, category)) {
        stats[category] += count;
      } else {
        stats.api += count;
      }
      await chrome.storage.local.set({ stats });

      if (typeof tabId === 'number') {
        tabCounts.set(tabId, (tabCounts.get(tabId) || 0) + count);
        await updateBadge(tabId, Boolean(res.config?.enabled));
      }
    });
    return false;
  }

  if (message?.type === 'PRIMESHIELD_RESET_STATS') {
    tabCounts.clear();
    chrome.storage.local.set({ stats: { ...DEFAULT_STATS } }, async () => {
      const { config } = await chrome.storage.local.get({ config: DEFAULT_CONFIG });
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (typeof tab.id === 'number') {
          await updateBadge(tab.id, Boolean(config.enabled));
        }
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  return false;
});
