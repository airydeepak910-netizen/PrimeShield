(() => {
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

  let config = { ...DEFAULT_CONFIG };
  let isAdActive = false;
  let adEndedTimer = null;
  let savedVideoState = null;
  let lastSeekAttemptAt = 0;
  let seekLockedUntil = 0;
  let lastSkipClickAt = 0;
  let overlayEl = null;

  // Netflix-style Next Episode state
  const AUTO_NEXT_SECONDS = 5;
  let playbackMeta = {};
  let currentEpisodeKey = '';
  let nextOverlayEl = null;
  let nextCountdownTimer = null;
  let nextCountdownRemaining = 0;
  let nextDismissedForEpisode = false;
  let nextTriggeredForEpisode = false;
  let nextAdvancePollTimer = null;

  // ---------------------------------------------------------------------------
  // Config Sync between Extension Storage <-> MAIN World
  // ---------------------------------------------------------------------------

  function pushConfigToPage() {
    try {
      const serialized = JSON.stringify(config);
      document.documentElement?.setAttribute('data-primeshield-config', serialized);
      document.documentElement?.setAttribute(
        'data-primeshield-hide-pause-ads',
        config.enabled && config.hidePauseAds ? '1' : '0'
      );
      window.dispatchEvent(new CustomEvent('primeshield:config', { detail: { ...config } }));
    } catch (_) {}
  }

  function loadConfig() {
    if (!chrome?.storage?.local) {
      pushConfigToPage();
      return;
    }
    chrome.storage.local.get({ config: DEFAULT_CONFIG }, (res) => {
      config = { ...DEFAULT_CONFIG, ...(res?.config || {}) };
      pushConfigToPage();
      if (!config.enabled) {
        if (isAdActive) exitAdMode();
        hideNextEpisodeOverlay(true);
      } else if (!config.nextEpisodeButton && !config.autoNextEpisode) {
        hideNextEpisodeOverlay(true);
      }
    });
  }

  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.config?.newValue) {
        config = { ...DEFAULT_CONFIG, ...changes.config.newValue };
        pushConfigToPage();
        if (!config.enabled) {
          if (isAdActive) exitAdMode();
          hideNextEpisodeOverlay(true);
        } else if (!config.nextEpisodeButton && !config.autoNextEpisode) {
          hideNextEpisodeOverlay(true);
        }
      }
    });
  }

  // Relay MAIN-world hits to background service worker for badge + stats
  window.addEventListener('primeshield:hit', (event) => {
    const detail = event?.detail;
    if (!detail || !chrome?.runtime?.sendMessage) return;
    try {
      chrome.runtime.sendMessage({
        type: 'PRIMESHIELD_HIT',
        category: detail.category || 'api',
        count: detail.count || 1
      });
    } catch (_) {}
  });

  // Receive sniffed playback metadata (end-credits timestamp, episode info, nextTitleId)
  window.addEventListener('primeshield:playback-meta', (event) => {
    const detail = event?.detail;
    if (!detail || typeof detail !== 'object') return;
    if (detail.titleId && playbackMeta.titleId && detail.titleId !== playbackMeta.titleId) {
      // New episode loaded — reset stale metadata
      playbackMeta = { ...detail };
      resetEpisodeNextState();
    } else {
      playbackMeta = { ...playbackMeta, ...detail };
    }
  });

  function reportLocalHit(category, count = 1) {
    try {
      chrome.runtime?.sendMessage({
        type: 'PRIMESHIELD_HIT',
        category,
        count
      });
    } catch (_) {}
  }

  loadConfig();

  // ---------------------------------------------------------------------------
  // Smart DOM Ad Detector & Player Fallback Engine
  // ---------------------------------------------------------------------------

  const AD_INDICATOR_SELECTORS = [
    '.atvwebplayersdk-adtimeindicator-text',
    '.atvwebplayersdk-ad-timer',
    '[class*="adtimeindicator"]',
    '[class*="ad-timer"]',
    '[class*="adCountdown"]',
    '[data-testid*="ad-timer"]',
    '[data-testid*="ad-badge"]'
  ];

  const SKIP_BUTTON_SELECTORS = [
    '.atvwebplayersdk-skipelement-button',
    'button.fu4rd6c',
    '[data-testid="skip-button"]'
  ];

  const NEXT_UP_BUTTON_SELECTORS = [
    '.atvwebplayersdk-nextupcard-button',
    '.atvwebplayersdk-nextupcard-wrapper button',
    '[class*="nextupcard"] button',
    '[class*="nextupcard"] [role="button"]',
    '[data-testid*="next-up"] button',
    'button[aria-label*="Next Episode" i]',
    'button[aria-label*="Next Up" i]'
  ];

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function parseRemainingSeconds(text) {
    if (!text) return null;
    const mmss = text.match(/(\d{1,2}):(\d{2})/);
    if (mmss) {
      return parseInt(mmss[1], 10) * 60 + parseInt(mmss[2], 10);
    }
    const secs = text.match(/\b(\d{1,3})\s*(?:s|sec|secs|second|seconds)\b/i);
    if (secs) {
      return parseInt(secs[1], 10);
    }
    return null;
  }

  function findActiveAdIndicator() {
    for (const selector of AD_INDICATOR_SELECTORS) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        if (!isVisible(node)) continue;
        const text = (node.textContent || '').trim();
        if (text.length > 0) {
          return { el: node, text };
        }
      }
    }
    return null;
  }

  function findActiveVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) return null;
    let best = null;
    let bestScore = -1;
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const area = rect.width * rect.height;
      const playingBonus = !v.paused && v.readyState >= 2 ? 1e9 : 0;
      const score = playingBonus + area;
      if (score > bestScore && area > 1000) {
        bestScore = score;
        best = v;
      }
    }
    return best || videos[0];
  }

  function getPlayerHost(video) {
    if (document.fullscreenElement && document.fullscreenElement.contains(video)) {
      return document.fullscreenElement;
    }
    return (
      video?.closest('.atvwebplayersdk-player-container') ||
      video?.closest('[id*="dv-web-player"]') ||
      video?.parentElement ||
      document.body
    );
  }

  function ensureOverlay(video) {
    if (!video || !video.parentElement) return null;
    const host = getPlayerHost(video);
    if (!host) return null;
    if (overlayEl && overlayEl.isConnected && overlayEl.parentElement === host) {
      return overlayEl;
    }
    removeOverlay();
    const div = document.createElement('div');
    div.id = 'primeshield-ad-curtain';
    div.innerHTML =
      '<div class="ps-curtain-pill">' +
      '<span class="ps-curtain-dot"></span>' +
      '<span class="ps-curtain-title">PrimeShield</span>' +
      '<span class="ps-curtain-sub" id="ps-curtain-status">Ad muted &amp; fast-forwarding...</span>' +
      '</div>';
    host.appendChild(div);
    overlayEl = div;
    return div;
  }

  function updateOverlayStatus(text) {
    const statusEl = document.getElementById('ps-curtain-status');
    if (statusEl) {
      statusEl.textContent = text;
    }
  }

  function removeOverlay() {
    if (overlayEl && overlayEl.isConnected) {
      overlayEl.remove();
    }
    overlayEl = null;
  }

  function enterAdMode(video, adText) {
    if (adEndedTimer) {
      clearTimeout(adEndedTimer);
      adEndedTimer = null;
    }

    // Never show Next Episode button during an ad
    hideNextEpisodeOverlay(false);

    if (!isAdActive) {
      isAdActive = true;
      savedVideoState = {
        muted: video.muted,
        playbackRate: video.playbackRate || 1
      };
      reportLocalHit('skipped', 1);
    }

    if (config.muteAds && !video.muted) {
      video.muted = true;
    }

    const remainingSec = parseRemainingSeconds(adText);
    const now = Date.now();

    if (
      config.fallbackSkip &&
      remainingSec &&
      remainingSec > 1 &&
      remainingSec <= 180 &&
      now > seekLockedUntil &&
      now - lastSeekAttemptAt > 3500
    ) {
      lastSeekAttemptAt = now;
      const beforeTime = video.currentTime;
      try {
        video.currentTime = beforeTime + remainingSec + 0.5;
        setTimeout(() => {
          if (isAdActive && video.currentTime < beforeTime + Math.min(remainingSec * 0.5, 3)) {
            seekLockedUntil = Date.now() + 45000;
          }
        }, 600);
      } catch (_) {
        seekLockedUntil = now + 45000;
      }
    }

    if (config.fallbackSkip) {
      for (const rate of [16, 8, 4]) {
        try {
          if (video.playbackRate < rate) {
            video.playbackRate = rate;
          }
          break;
        } catch (_) {}
      }
    }

    if (config.muteAds) {
      ensureOverlay(video);
      const label = remainingSec !== null ? `Ad muted · ~${remainingSec}s left` : 'Ad muted & skipping...';
      updateOverlayStatus(label);
    }
  }

  function exitAdMode() {
    if (!isAdActive) return;
    isAdActive = false;
    removeOverlay();
    const video = findActiveVideo();
    if (video && savedVideoState) {
      try {
        video.muted = savedVideoState.muted;
        video.playbackRate = savedVideoState.playbackRate || 1;
      } catch (_) {}
    }
    savedVideoState = null;
  }

  function handleSkipButtons() {
    const now = Date.now();
    if (now - lastSkipClickAt < 1200) return;

    for (const selector of SKIP_BUTTON_SELECTORS) {
      const buttons = document.querySelectorAll(selector);
      for (const btn of buttons) {
        if (!isVisible(btn)) continue;
        const text = (btn.textContent || '').trim().toLowerCase();

        const isIntroOrRecap =
          text.includes('intro') ||
          text.includes('recap') ||
          text.includes('credits') ||
          text.includes('परिचय');

        const isPromoOrAd =
          text === 'skip' ||
          text.includes('skip ad') ||
          text.includes('skip trailer') ||
          text.includes('skip promo') ||
          text.includes('skip preview') ||
          text.includes('स्किप');

        if ((isPromoOrAd && config.skipPromos) || (isIntroOrRecap && config.skipIntro)) {
          lastSkipClickAt = now;
          btn.click();
          if (isPromoOrAd) {
            reportLocalHit('skipped', 1);
          }
          return;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Netflix-Style Next Episode Button & Auto-Next Engine
  // ---------------------------------------------------------------------------

  function resetEpisodeNextState() {
    nextDismissedForEpisode = false;
    nextTriggeredForEpisode = false;
    hideNextEpisodeOverlay(true);
    if (nextAdvancePollTimer) {
      clearInterval(nextAdvancePollTimer);
      nextAdvancePollTimer = null;
    }
  }

  function findNativeNextUpButton() {
    for (const selector of NEXT_UP_BUTTON_SELECTORS) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        if (!isVisible(node)) continue;
        const label = `${node.getAttribute('aria-label') || ''} ${node.textContent || ''}`.toLowerCase();
        if (
          label.includes('hide') ||
          label.includes('cancel') ||
          label.includes('close') ||
          label.includes('dismiss')
        ) {
          continue;
        }
        return node;
      }
    }
    return null;
  }

  function isLikelySeriesEpisode(video) {
    if (playbackMeta.isEpisode === true) return true;
    if (playbackMeta.isEpisode === false) return false;

    // Inspect player subtitle / header for "S1 E2", "Season", "Episode", "Ep."
    const headerNodes = document.querySelectorAll(
      '.atvwebplayersdk-subtitle-text, .atvwebplayersdk-title-text, [class*="subtitle-text"]'
    );
    for (const el of headerNodes) {
      const txt = (el.textContent || '').trim();
      if (/\b(?:S\d+\s*E\d+|Season\s+\d+|Episode\s+\d+|Ep\.?\s*\d+)\b/i.test(txt)) {
        return true;
      }
    }

    // Check if Prime's Episodes drawer button exists in player controls
    const episodesBtn = document.querySelector(
      '[aria-label*="Episodes" i], [data-testid*="episodes" i], .atvwebplayersdk-episodes-button'
    );
    if (episodesBtn) return true;

    // Conservative fallback: typical TV episode length (15–75 min) only if title header exists
    if (video && Number.isFinite(video.duration) && video.duration >= 900 && video.duration <= 4500) {
      return headerNodes.length > 0;
    }
    return false;
  }

  function getCreditTriggerSeconds(video) {
    if (!video || !Number.isFinite(video.duration) || video.duration < 120) {
      return null;
    }

    // 1. Best: exact credit timestamp from Prime's GetPlaybackResources transitionTimecodes
    if (
      playbackMeta.creditStartSec &&
      playbackMeta.creditStartSec > 60 &&
      playbackMeta.creditStartSec < video.duration - 3
    ) {
      // Trigger 1.5s right as credits start so user never waits for Prime's slow card
      return Math.max(60, playbackMeta.creditStartSec - 1.5);
    }

    // 2. Fallback for episodes without transitionTimecodes: last 45s (or 8% capped at 55s)
    if (isLikelySeriesEpisode(video) && video.duration >= 600) {
      const tailWindow = Math.min(55, Math.max(35, Math.round(video.duration * 0.045)));
      return video.duration - tailWindow;
    }

    return null;
  }

  function hideNextEpisodeOverlay(clearTimer = true) {
    if (clearTimer && nextCountdownTimer) {
      clearInterval(nextCountdownTimer);
      nextCountdownTimer = null;
    }
    if (nextOverlayEl && nextOverlayEl.isConnected) {
      nextOverlayEl.remove();
    }
    nextOverlayEl = null;
  }

  function triggerNextEpisode(video) {
    if (nextTriggeredForEpisode) return;
    nextTriggeredForEpisode = true;
    hideNextEpisodeOverlay(true);

    // Tier 1: Click Prime's native Next Up card button (instant, stays in fullscreen)
    const nativeBtn = findNativeNextUpButton();
    if (nativeBtn) {
      nativeBtn.click();
      return;
    }

    // Tier 2: Seek to the final 1.2s so Prime's player seamlessly spawns & runs Next Up in fullscreen
    const startKey = currentEpisodeKey;
    if (video && Number.isFinite(video.duration) && video.duration > 10) {
      try {
        const target = Math.max(video.currentTime, video.duration - 1.2);
        if (video.currentTime < target) {
          video.currentTime = target;
        }
        if (video.paused) {
          video.play().catch(() => {});
        }
      } catch (_) {}
    }

    // Poll briefly to click native Next Up card the millisecond Prime spawns it
    if (nextAdvancePollTimer) clearInterval(nextAdvancePollTimer);
    const startedAt = Date.now();
    nextAdvancePollTimer = setInterval(() => {
      const btn = findNativeNextUpButton();
      if (btn) {
        clearInterval(nextAdvancePollTimer);
        nextAdvancePollTimer = null;
        btn.click();
        return;
      }

      // Stop if episode already advanced
      if (currentEpisodeKey !== startKey) {
        clearInterval(nextAdvancePollTimer);
        nextAdvancePollTimer = null;
        return;
      }

      // Tier 3: Fallback direct navigation if Prime autoplay is off and we have nextTitleId
      if (Date.now() - startedAt > 3200) {
        clearInterval(nextAdvancePollTimer);
        nextAdvancePollTimer = null;
        if (playbackMeta.nextTitleId) {
          const nextUrl = `${window.location.origin}/detail/${encodeURIComponent(playbackMeta.nextTitleId)}/?autoplay=1`;
          window.location.assign(nextUrl);
        } else {
          // Allow manual retry if autoplay didn't fire (e.g., last episode of season)
          nextTriggeredForEpisode = false;
        }
      }
    }, 150);
  }

  function showNextEpisodeOverlay(video) {
    const host = getPlayerHost(video);
    if (!host) return;

    if (nextOverlayEl && nextOverlayEl.isConnected) {
      // Re-attach if user toggled fullscreen while button was visible
      if (nextOverlayEl.parentElement !== host) {
        host.appendChild(nextOverlayEl);
      }
      return;
    }

    const autoMode = Boolean(config.autoNextEpisode);
    nextCountdownRemaining = AUTO_NEXT_SECONDS;

    const wrap = document.createElement('div');
    wrap.id = 'primeshield-next-ep';
    wrap.className = autoMode ? 'ps-next-wrap ps-next-auto' : 'ps-next-wrap';

    const subtitleText = playbackMeta.nextEpisodeNumber
      ? `Episode ${playbackMeta.nextEpisodeNumber}`
      : playbackMeta.nextTitleName || '';

    wrap.innerHTML =
      `<button type="button" class="ps-next-cancel" id="ps-next-cancel" title="Keep watching credits">Watch Credits</button>` +
      `<button type="button" class="ps-next-btn" id="ps-next-go">` +
      `<span class="ps-next-progress" id="ps-next-progress"></span>` +
      `<span class="ps-next-content">` +
      `<span class="ps-next-icon">&#9654;</span>` +
      `<span class="ps-next-label">` +
      `<span class="ps-next-title" id="ps-next-title">${autoMode ? `Next Episode (${AUTO_NEXT_SECONDS}s)` : 'Next Episode'}</span>` +
      (subtitleText ? `<span class="ps-next-sub">${subtitleText.replace(/[<>&"]/g, '')}</span>` : '') +
      `</span>` +
      `</span>` +
      `</button>`;

    host.appendChild(wrap);
    nextOverlayEl = wrap;

    const cancelBtn = wrap.querySelector('#ps-next-cancel');
    const goBtn = wrap.querySelector('#ps-next-go');
    const titleEl = wrap.querySelector('#ps-next-title');
    const progressEl = wrap.querySelector('#ps-next-progress');

    cancelBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      nextDismissedForEpisode = true;
      hideNextEpisodeOverlay(true);
    });

    goBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerNextEpisode(video);
    });

    if (autoMode) {
      // Kick off smooth CSS progress sweep across AUTO_NEXT_SECONDS
      if (progressEl) {
        progressEl.style.transitionDuration = `${AUTO_NEXT_SECONDS}s`;
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            progressEl.style.width = '100%';
          });
        });
      }

      if (nextCountdownTimer) clearInterval(nextCountdownTimer);
      nextCountdownTimer = setInterval(() => {
        if (!nextOverlayEl || !nextOverlayEl.isConnected || nextDismissedForEpisode || nextTriggeredForEpisode) {
          clearInterval(nextCountdownTimer);
          nextCountdownTimer = null;
          return;
        }
        // Pause countdown if user pauses the video
        if (video.paused) return;

        nextCountdownRemaining -= 1;
        if (nextCountdownRemaining <= 0) {
          clearInterval(nextCountdownTimer);
          nextCountdownTimer = null;
          triggerNextEpisode(video);
        } else if (titleEl) {
          titleEl.textContent = `Next Episode (${nextCountdownRemaining}s)`;
        }
      }, 1000);
    }
  }

  function tickNextEpisodeWatcher(video) {
    if (!config.enabled || (!config.nextEpisodeButton && !config.autoNextEpisode)) {
      hideNextEpisodeOverlay(true);
      return;
    }
    if (isAdActive || !video || !Number.isFinite(video.duration) || video.duration < 60) {
      return;
    }

    const epKey = `${playbackMeta.titleId || ''}|${Math.round(video.duration / 10)}|${window.location.pathname}`;
    if (epKey !== currentEpisodeKey) {
      currentEpisodeKey = epKey;
      resetEpisodeNextState();
    }

    if (nextDismissedForEpisode || nextTriggeredForEpisode) {
      return;
    }

    const nativeNextBtn = findNativeNextUpButton();
    const triggerSec = getCreditTriggerSeconds(video);
    const pastCreditTrigger = triggerSec !== null && video.currentTime >= triggerSec;

    // If user scrubbed back well before credits, hide & re-arm
    if (nextOverlayEl && !nativeNextBtn && triggerSec !== null && video.currentTime < triggerSec - 10) {
      hideNextEpisodeOverlay(true);
      return;
    }

    if (nativeNextBtn || pastCreditTrigger) {
      showNextEpisodeOverlay(video);
    }
  }

  // Keyboard shortcut: Shift + N jumps immediately to Next Episode
  document.addEventListener('keydown', (event) => {
    if (!config.enabled || (!config.nextEpisodeButton && !config.autoNextEpisode)) return;
    if (event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && event.key?.toLowerCase() === 'n') {
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || document.activeElement?.isContentEditable) return;
      const video = findActiveVideo();
      if (video && !isAdActive) {
        event.preventDefault();
        nextDismissedForEpisode = false;
        nextTriggeredForEpisode = false;
        triggerNextEpisode(video);
      }
    }
  });

  // ---------------------------------------------------------------------------
  // Main Watcher Loop
  // ---------------------------------------------------------------------------

  function tickPlayerWatcher() {
    if (!config.enabled) return;

    const video = findActiveVideo();
    if (!video) {
      if (isAdActive) exitAdMode();
      hideNextEpisodeOverlay(true);
      return;
    }

    handleSkipButtons();

    const adIndicator = findActiveAdIndicator();
    if (adIndicator && (config.fallbackSkip || config.muteAds)) {
      enterAdMode(video, adIndicator.text);
    } else if (isAdActive && !adEndedTimer) {
      adEndedTimer = setTimeout(() => {
        adEndedTimer = null;
        if (!findActiveAdIndicator()) {
          exitAdMode();
        }
      }, 650);
    }

    tickNextEpisodeWatcher(video);
  }

  let watcherInterval = null;
  function startWatcher() {
    if (watcherInterval) return;
    watcherInterval = window.setInterval(tickPlayerWatcher, 350);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startWatcher, { once: true });
  } else {
    startWatcher();
  }
})();
