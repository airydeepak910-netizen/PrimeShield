(() => {
  'use strict';

  if (window.__PRIMESHIELD_MAIN_INSTALLED__) {
    return;
  }
  window.__PRIMESHIELD_MAIN_INSTALLED__ = true;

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

  function loadInitialConfig() {
    try {
      const raw = document.documentElement?.getAttribute('data-primeshield-config');
      if (raw) {
        config = { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
      }
    } catch (_) {
      // Keep defaults
    }
  }
  loadInitialConfig();

  window.addEventListener('primeshield:config', (event) => {
    try {
      if (event?.detail && typeof event.detail === 'object') {
        config = { ...DEFAULT_CONFIG, ...event.detail };
      }
    } catch (_) {}
  });

  function reportHit(category, count = 1, detail = '') {
    if (!count || count <= 0) return;
    try {
      window.dispatchEvent(
        new CustomEvent('primeshield:hit', {
          detail: { category, count, detail, ts: Date.now() }
        })
      );
    } catch (_) {}
  }

  function reportPlaybackMeta(meta) {
    if (!meta || typeof meta !== 'object') return;
    try {
      window.dispatchEvent(
        new CustomEvent('primeshield:playback-meta', {
          detail: { ...meta, ts: Date.now() }
        })
      );
    } catch (_) {}
  }

  function msToSec(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return null;
    // Prime Video timecodes are in milliseconds (e.g. 1425000); handle seconds defensively
    return num > 10000 ? num / 1000 : num;
  }

  function extractPlaybackMeta(obj) {
    if (!obj || typeof obj !== 'object') return null;

    const meta = {};
    let found = false;

    // 1. Episode / Title identity from catalogMetadata or returnedTitleRendition
    const catalog = obj.catalogMetadata?.catalog;
    const tvAncestors = obj.catalogMetadata?.family?.tvAncestors;
    if (catalog && typeof catalog === 'object') {
      if (catalog.id) {
        meta.titleId = String(catalog.id);
        found = true;
      }
      if (catalog.title) {
        meta.title = String(catalog.title);
        found = true;
      }
      if (catalog.type) {
        meta.isEpisode = String(catalog.type).toUpperCase() === 'EPISODE';
        found = true;
      }
      if (catalog.episodeNumber !== undefined && catalog.episodeNumber !== null) {
        meta.episodeNumber = Number(catalog.episodeNumber);
        meta.isEpisode = true;
        found = true;
      }
    }
    if (Array.isArray(tvAncestors) && tvAncestors.length > 0) {
      meta.isEpisode = true;
      found = true;
    }
    if (!meta.titleId && obj.returnedTitleRendition?.asin) {
      meta.titleId = String(obj.returnedTitleRendition.asin);
      found = true;
    }

    // 2. End-credits / Auto-play timestamps from transitionTimecodes
    const tt =
      obj.transitionTimecodes ||
      obj.playbackResources?.transitionTimecodes ||
      obj.vodPlaybackUrls?.result?.transitionTimecodes;

    if (tt && typeof tt === 'object') {
      const creditCandidates = [];

      for (const key of ['outroCreditsStart', 'endCreditsStart', 'endCredits', 'creditsStart', 'creditStart']) {
        const sec = msToSec(tt[key]);
        if (sec) creditCandidates.push(sec);
      }

      if (Array.isArray(tt.skipElements)) {
        for (const el of tt.skipElements) {
          if (!el || typeof el !== 'object') continue;
          const elType = String(el.elementType || el.type || '').toUpperCase();
          if (elType.includes('CREDIT') || elType.includes('OUTRO') || elType.includes('NEXT')) {
            const sec = msToSec(el.startTimecodeMs ?? el.startTimeMs ?? el.start);
            if (sec) creditCandidates.push(sec);
          }
        }
      }

      const autoPlaySec = msToSec(tt.autoPlayTimer);
      if (autoPlaySec) {
        meta.autoPlaySec = autoPlaySec;
        found = true;
      }

      if (creditCandidates.length > 0) {
        meta.creditStartSec = Math.min(...creditCandidates);
        found = true;
      } else if (autoPlaySec) {
        // Prime's autoPlayTimer often triggers slightly after credits roll; start button cleanly right there
        meta.creditStartSec = autoPlaySec;
        found = true;
      }
    }

    // 3. Next Episode / Up Next identity (if present in response)
    const nextSources = [
      obj.upNext,
      obj.nextTitle,
      obj.nextEpisode,
      obj.nextUp,
      obj.autoplay?.nextTitle,
      obj.autoplay?.upNext,
      obj.playbackResources?.upNext,
      obj.catalogMetadata?.nextTitle
    ];
    for (const nextObj of nextSources) {
      if (!nextObj || typeof nextObj !== 'object') continue;
      const nextId = nextObj.titleId || nextObj.asin || nextObj.gti || nextObj.catalogId || nextObj.id;
      if (nextId) {
        meta.nextTitleId = String(nextId);
        meta.isEpisode = true;
        found = true;
      }
      const nextName = nextObj.title || nextObj.displayTitle || nextObj.episodeTitle;
      if (nextName) {
        meta.nextTitleName = String(nextName);
        found = true;
      }
      if (nextObj.episodeNumber !== undefined && nextObj.episodeNumber !== null) {
        meta.nextEpisodeNumber = Number(nextObj.episodeNumber);
        found = true;
      }
      if (meta.nextTitleId) break;
    }

    return found ? meta : null;
  }

  // Prevent Amazon adblock check flag from triggering warnings
  try {
    Object.defineProperty(window, 'ue_adb_chk', {
      value: 1,
      writable: true,
      configurable: true
    });
  } catch (_) {
    try {
      window.ue_adb_chk = 1;
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // Pure sanitization & pruning helpers
  // ---------------------------------------------------------------------------

  const PLAYBACK_API_RE = /\/(?:GetPlaybackResources|GetVodPlaybackResources|GetLivePlaybackResources)(?:\?|$)/i;
  const MPD_URL_RE = /\.mpd(?:[?#]|$)/i;
  const M3U8_URL_RE = /\.m3u8(?:[?#]|$)/i;
  const AD_PLAYLIST_TYPES = new Set([
    'AD',
    'ADS',
    'PREROLL',
    'PRE_ROLL',
    'MIDROLL',
    'MID_ROLL',
    'POSTROLL',
    'POST_ROLL',
    'INTERSTITIAL',
    'PROMO',
    'PAUSE_AD',
    'DRAPER'
  ]);

  function sanitizePlaybackUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !PLAYBACK_API_RE.test(rawUrl)) {
      return { url: rawUrl, modified: false };
    }
    try {
      const isRelative = !/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(rawUrl);
      const parsed = new URL(rawUrl, window.location.origin);
      let modified = false;

      if (parsed.searchParams.has('deviceAdInsertionTypeOverride')) {
        parsed.searchParams.delete('deviceAdInsertionTypeOverride');
        modified = true;
      }

      if (parsed.searchParams.has('desiredResources')) {
        const resources = parsed.searchParams.get('desiredResources') || '';
        const parts = resources.split(',').filter(Boolean);
        const filtered = parts.filter((item) => {
          const lower = item.trim().toLowerCase();
          return lower !== 'cuepointplaylist' && lower !== 'adbreaks';
        });
        if (filtered.length !== parts.length) {
          parsed.searchParams.set('desiredResources', filtered.join(','));
          modified = true;
        }
      }

      let finalHref = isRelative
        ? `${parsed.pathname}${parsed.search}${parsed.hash}`
        : parsed.href;

      if (finalHref.includes('%2CCuepointPlaylist') || finalHref.includes(',CuepointPlaylist')) {
        finalHref = finalHref
          .replace(/%2CCuepointPlaylist/gi, '')
          .replace(/,CuepointPlaylist/gi, '')
          .replace(/CuepointPlaylist%2C/gi, '')
          .replace(/CuepointPlaylist,/gi, '');
        modified = true;
      }

      return { url: finalHref, modified };
    } catch (_) {
      return { url: rawUrl, modified: false };
    }
  }

  function prunePlaybackJsonObject(obj) {
    if (!obj || typeof obj !== 'object') {
      return { obj, pruned: 0 };
    }

    let pruned = 0;

    const looksLikePlaybackPayload = Boolean(
      obj.cuepointPlaylist ||
      obj.vodPlaybackUrls ||
      obj.vodPlaylistedPlaybackUrls ||
      obj.playbackUrls ||
      obj.audioVideoUrls ||
      obj.returnedTitleRendition ||
      obj.catalogMetadata
    );

    if (!looksLikePlaybackPayload) {
      return { obj, pruned: 0 };
    }

    if (Object.prototype.hasOwnProperty.call(obj, 'cuepointPlaylist')) {
      delete obj.cuepointPlaylist;
      pruned++;
    }

    if (Object.prototype.hasOwnProperty.call(obj, 'ads')) {
      delete obj.ads;
      pruned++;
    }

    if (Object.prototype.hasOwnProperty.call(obj, 'adBreaks')) {
      delete obj.adBreaks;
      pruned++;
    }

    const vodUrls = obj.vodPlaybackUrls?.result?.playbackUrls;
    if (vodUrls && typeof vodUrls === 'object') {
      if (Object.prototype.hasOwnProperty.call(vodUrls, 'cuepoints')) {
        delete vodUrls.cuepoints;
        pruned++;
      }
      if (Object.prototype.hasOwnProperty.call(vodUrls, 'adBreaks')) {
        delete vodUrls.adBreaks;
        pruned++;
      }
    }

    const directUrls = obj.playbackUrls;
    if (directUrls && typeof directUrls === 'object') {
      if (Object.prototype.hasOwnProperty.call(directUrls, 'cuepoints')) {
        delete directUrls.cuepoints;
        pruned++;
      }
      if (Object.prototype.hasOwnProperty.call(directUrls, 'adBreaks')) {
        delete directUrls.adBreaks;
        pruned++;
      }
    }

    const playlistedUrls = obj.vodPlaylistedPlaybackUrls?.result?.playbackUrls;
    if (playlistedUrls && typeof playlistedUrls === 'object') {
      if (Object.prototype.hasOwnProperty.call(playlistedUrls, 'cuepoints')) {
        delete playlistedUrls.cuepoints;
        pruned++;
      }
      if (Object.prototype.hasOwnProperty.call(playlistedUrls, 'pauseBehavior')) {
        delete playlistedUrls.pauseBehavior;
        pruned++;
      }
      if (Object.prototype.hasOwnProperty.call(playlistedUrls, 'pauseAdsResolution')) {
        delete playlistedUrls.pauseAdsResolution;
        pruned++;
      }
      if (Array.isArray(playlistedUrls.intraTitlePlaylist)) {
        const beforeLen = playlistedUrls.intraTitlePlaylist.length;
        const cleaned = [];
        for (const item of playlistedUrls.intraTitlePlaylist) {
          if (!item || typeof item !== 'object') {
            cleaned.push(item);
            continue;
          }
          const typeVal = String(item.type || item.segmentType || item.playlistType || '').toUpperCase();
          if (AD_PLAYLIST_TYPES.has(typeVal)) {
            pruned++;
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(item, 'shouldShowOnScrubBar')) {
            delete item.shouldShowOnScrubBar;
            pruned++;
          }
          cleaned.push(item);
        }
        // Safety: never wipe out the entire playlist
        if (cleaned.length > 0 || beforeLen === 0) {
          playlistedUrls.intraTitlePlaylist = cleaned;
        }
      }
    }

    return { obj, pruned };
  }

  function prunePlaybackJsonText(text) {
    if (typeof text !== 'string' || text.length < 2) {
      return { text, pruned: 0 };
    }
    const trimmed = text.trimStart();
    if (trimmed[0] !== '{') {
      return { text, pruned: 0 };
    }

    const hasAdFields =
      text.includes('cuepointPlaylist') ||
      text.includes('cuepoints') ||
      text.includes('pauseAdsResolution') ||
      text.includes('pauseBehavior') ||
      text.includes('shouldShowOnScrubBar') ||
      text.includes('"ads"') ||
      text.includes('"adBreaks"');

    const hasMetaFields =
      text.includes('transitionTimecodes') ||
      text.includes('catalogMetadata') ||
      text.includes('"upNext"') ||
      text.includes('"nextTitle"') ||
      text.includes('"nextEpisode"');

    if (!hasAdFields && !hasMetaFields) {
      return { text, pruned: 0 };
    }

    try {
      const parsed = JSON.parse(text);
      if (hasMetaFields) {
        const meta = extractPlaybackMeta(parsed);
        if (meta) reportPlaybackMeta(meta);
      }
      if (hasAdFields && config.apiPrune) {
        const { obj, pruned } = prunePlaybackJsonObject(parsed);
        if (pruned > 0) {
          return { text: JSON.stringify(obj), pruned };
        }
      }
    } catch (_) {}
    return { text, pruned: 0 };
  }

  function isAdPeriod(periodEl) {
    const descendants = periodEl.getElementsByTagName('*');
    for (let i = 0; i < descendants.length; i++) {
      const el = descendants[i];
      const valAttr = el.getAttribute('value');
      if (valAttr === 'Ad' || valAttr === 'Draper') {
        return true;
      }
      const localName = el.localName || el.nodeName;
      if (localName === 'BaseURL' && el.textContent && el.textContent.includes('/interstitial/')) {
        return true;
      }
    }
    const periodId = periodEl.getAttribute('id') || '';
    if (/^(?:ad|draper|interstitial)[_-]/i.test(periodId)) {
      return true;
    }
    return false;
  }

  function pruneDashMpdText(xmlText) {
    if (typeof xmlText !== 'string' || !xmlText.includes('<MPD')) {
      return { xml: xmlText, removed: 0 };
    }
    if (
      !xmlText.includes('value="Ad"') &&
      !xmlText.includes("value='Ad'") &&
      !xmlText.includes('value="Draper"') &&
      !xmlText.includes("value='Draper'") &&
      !xmlText.includes('/interstitial/')
    ) {
      return { xml: xmlText, removed: 0 };
    }

    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(xmlText, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length > 0) {
        return { xml: xmlText, removed: 0 };
      }

      const mpdRoot = doc.documentElement;
      if (!mpdRoot || (mpdRoot.localName || mpdRoot.nodeName) !== 'MPD') {
        return { xml: xmlText, removed: 0 };
      }

      const periods = [];
      for (let i = 0; i < mpdRoot.childNodes.length; i++) {
        const node = mpdRoot.childNodes[i];
        if (node.nodeType === 1 && (node.localName || node.nodeName) === 'Period') {
          periods.push(node);
        }
      }

      const adPeriods = periods.filter(isAdPeriod);
      // Safety: never strip all periods (would break playback)
      if (adPeriods.length === 0 || adPeriods.length >= periods.length) {
        return { xml: xmlText, removed: 0 };
      }

      for (const adPeriod of adPeriods) {
        adPeriod.parentNode?.removeChild(adPeriod);
      }

      // Mirror uBlock Origin & AdGuard xml-prune behavior so remaining periods stitch cleanly
      mpdRoot.removeAttribute('mediaPresentationDuration');
      for (const period of periods) {
        if (period.parentNode === mpdRoot) {
          period.removeAttribute('start');
        }
      }

      const serialized = new XMLSerializer().serializeToString(doc);
      return { xml: serialized, removed: adPeriods.length };
    } catch (_) {
      return { xml: xmlText, removed: 0 };
    }
  }

  function pruneHlsM3u8Text(m3u8Text) {
    if (typeof m3u8Text !== 'string' || !m3u8Text.startsWith('#EXTM3U')) {
      return { text: m3u8Text, removed: 0 };
    }
    if (!m3u8Text.includes('#EXT-X-CUE-OUT') && !m3u8Text.includes('/interstitial/')) {
      return { text: m3u8Text, removed: 0 };
    }

    try {
      const lines = m3u8Text.split(/\r?\n/);
      const out = [];
      let inCueOut = false;
      let removed = 0;
      let keptMediaSegments = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (line.startsWith('#EXT-X-CUE-OUT')) {
          inCueOut = true;
          removed++;
          continue;
        }

        if (inCueOut) {
          if (line.startsWith('#EXT-X-CUE-IN')) {
            inCueOut = false;
          }
          continue;
        }

        if (line.startsWith('#EXTINF:')) {
          let uriIdx = i + 1;
          while (uriIdx < lines.length && lines[uriIdx].startsWith('#')) {
            uriIdx++;
          }
          const uriLine = lines[uriIdx] || '';
          if (uriLine.includes('/interstitial/')) {
            removed++;
            i = uriIdx;
            continue;
          }
          keptMediaSegments++;
        }

        out.push(line);
      }

      if (removed === 0 || keptMediaSegments === 0) {
        return { text: m3u8Text, removed: 0 };
      }

      return { text: out.join('\n'), removed };
    } catch (_) {
      return { text: m3u8Text, removed: 0 };
    }
  }

  function shouldInspectJsonUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return (
      PLAYBACK_API_RE.test(url) ||
      url.includes('/cdp/catalog/') ||
      url.includes('/cdp/playback/') ||
      url.includes('PlaybackResources') ||
      url.includes('GetNextUp') ||
      url.includes('upNext') ||
      url.includes('AutoPlay')
    );
  }

  function shouldInspectMpdUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return MPD_URL_RE.test(url);
  }

  function shouldInspectM3u8Url(url) {
    if (!url || typeof url !== 'string') return false;
    return M3U8_URL_RE.test(url);
  }

  function processResponseText(url, rawText) {
    if (!config.enabled || typeof rawText !== 'string' || !rawText) {
      return { text: rawText, modified: false };
    }

    if ((config.apiPrune || config.nextEpisodeButton || config.autoNextEpisode) && shouldInspectJsonUrl(url)) {
      const { text, pruned } = prunePlaybackJsonText(rawText);
      if (pruned > 0) {
        reportHit('cuepoints', pruned, 'playback-json');
        return { text, modified: true };
      }
    }

    if (config.manifestPrune && (shouldInspectMpdUrl(url) || rawText.includes('<MPD'))) {
      const { xml, removed } = pruneDashMpdText(rawText);
      if (removed > 0) {
        reportHit('manifests', removed, 'dash-mpd');
        return { text: xml, modified: true };
      }
    }

    if (config.manifestPrune && (shouldInspectM3u8Url(url) || rawText.startsWith('#EXTM3U'))) {
      const { text, removed } = pruneHlsM3u8Text(rawText);
      if (removed > 0) {
        reportHit('manifests', removed, 'hls-m3u8');
        return { text, modified: true };
      }
    }

    return { text: rawText, modified: false };
  }

  // Expose read-only hook helpers for automated tests if explicitly requested by test runner
  if (window.__PRIMESHIELD_ENABLE_TEST_EXPORTS__) {
    window.__PRIMESHIELD_TEST_API__ = {
      sanitizePlaybackUrl,
      prunePlaybackJsonObject,
      prunePlaybackJsonText,
      pruneDashMpdText,
      pruneHlsM3u8Text,
      extractPlaybackMeta
    };
  }

  // ---------------------------------------------------------------------------
  // Hook 1: XMLHttpRequest (URL sanitization + lazy response pruning)
  // ---------------------------------------------------------------------------

  const origXhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function primeShieldXhrOpen(method, url, ...rest) {
    let targetUrl = url;
    try {
      const urlStr = url instanceof URL ? url.href : String(url || '');
      if (config.enabled && config.apiPrune) {
        const sanitized = sanitizePlaybackUrl(urlStr);
        if (sanitized.modified) {
          targetUrl = url instanceof URL ? new URL(sanitized.url) : sanitized.url;
          reportHit('api', 1, 'xhr-url');
        }
      }
      this.__psUrl = typeof targetUrl === 'string' ? targetUrl : String(targetUrl || '');
      this.__psCachedText = undefined;
      this.__psCachedRawText = undefined;
      this.__psCachedJson = undefined;
      this.__psCachedXml = undefined;
      this.__psCachedBuf = undefined;
    } catch (_) {
      this.__psUrl = typeof url === 'string' ? url : '';
    }
    return origXhrOpen.call(this, method, targetUrl, ...rest);
  };

  const xhrResponseTextDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText');
  const xhrResponseDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
  const xhrResponseXmlDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseXML');

  function isManifestContentType(ct) {
    if (!ct || typeof ct !== 'string') return false;
    const lower = ct.toLowerCase();
    return lower.includes('dash+xml') || lower.includes('mpegurl');
  }

  function shouldHookXhr(xhr) {
    if (!config.enabled || xhr.readyState !== 4) return false;
    const url = xhr.__psUrl || xhr.responseURL || '';
    if (shouldInspectJsonUrl(url) || shouldInspectMpdUrl(url) || shouldInspectM3u8Url(url)) {
      return true;
    }
    try {
      return isManifestContentType(xhr.getResponseHeader?.('content-type'));
    } catch (_) {
      return false;
    }
  }

  if (xhrResponseTextDesc?.get) {
    Object.defineProperty(XMLHttpRequest.prototype, 'responseText', {
      configurable: true,
      enumerable: xhrResponseTextDesc.enumerable,
      get() {
        const raw = xhrResponseTextDesc.get.call(this);
        if (!shouldHookXhr(this) || typeof raw !== 'string') {
          return raw;
        }
        if (this.__psCachedRawText === raw && this.__psCachedText !== undefined) {
          return this.__psCachedText;
        }
        const url = this.__psUrl || this.responseURL || '';
        const { text } = processResponseText(url, raw);
        this.__psCachedRawText = raw;
        this.__psCachedText = text;
        return text;
      }
    });
  }

  if (xhrResponseDesc?.get) {
    Object.defineProperty(XMLHttpRequest.prototype, 'response', {
      configurable: true,
      enumerable: xhrResponseDesc.enumerable,
      get() {
        const raw = xhrResponseDesc.get.call(this);
        if (!shouldHookXhr(this)) {
          return raw;
        }
        const url = this.__psUrl || this.responseURL || '';
        const respType = this.responseType || '';

        if ((respType === '' || respType === 'text') && typeof raw === 'string') {
          if (this.__psCachedRawText === raw && this.__psCachedText !== undefined) {
            return this.__psCachedText;
          }
          const { text } = processResponseText(url, raw);
          this.__psCachedRawText = raw;
          this.__psCachedText = text;
          return text;
        }

        if (respType === 'json' && raw && typeof raw === 'object' && shouldInspectJsonUrl(url)) {
          if (this.__psCachedJson !== undefined) {
            return this.__psCachedJson;
          }
          const meta = extractPlaybackMeta(raw);
          if (meta) reportPlaybackMeta(meta);
          if (config.apiPrune) {
            const { obj, pruned } = prunePlaybackJsonObject(raw);
            if (pruned > 0) {
              reportHit('cuepoints', pruned, 'xhr-json');
            }
            this.__psCachedJson = obj;
            return obj;
          }
          this.__psCachedJson = raw;
          return raw;
        }

        if (respType === 'document' && raw && config.manifestPrune && shouldInspectMpdUrl(url)) {
          if (this.__psCachedXml !== undefined) {
            return this.__psCachedXml;
          }
          try {
            const xmlStr = new XMLSerializer().serializeToString(raw);
            const { xml, removed } = pruneDashMpdText(xmlStr);
            if (removed > 0) {
              reportHit('manifests', removed, 'xhr-mpd-doc');
              this.__psCachedXml = new DOMParser().parseFromString(xml, 'application/xml');
              return this.__psCachedXml;
            }
          } catch (_) {}
          this.__psCachedXml = raw;
          return raw;
        }

        if (
          respType === 'arraybuffer' &&
          raw &&
          (raw instanceof ArrayBuffer || Object.prototype.toString.call(raw) === '[object ArrayBuffer]')
        ) {
          if (this.__psCachedBuf !== undefined) {
            return this.__psCachedBuf;
          }
          if (raw.byteLength > 0 && raw.byteLength < 8 * 1024 * 1024) {
            try {
              const decoded = new TextDecoder('utf-8').decode(raw);
              const { text, modified } = processResponseText(url, decoded);
              if (modified) {
                const encoded = new TextEncoder().encode(text).buffer;
                this.__psCachedBuf = encoded;
                return encoded;
              }
            } catch (_) {}
          }
          this.__psCachedBuf = raw;
          return raw;
        }

        return raw;
      }
    });
  }

  if (xhrResponseXmlDesc?.get) {
    Object.defineProperty(XMLHttpRequest.prototype, 'responseXML', {
      configurable: true,
      enumerable: xhrResponseXmlDesc.enumerable,
      get() {
        const raw = xhrResponseXmlDesc.get.call(this);
        if (!shouldHookXhr(this) || !raw || !config.manifestPrune) {
          return raw;
        }
        const url = this.__psUrl || this.responseURL || '';
        if (!shouldInspectMpdUrl(url)) {
          return raw;
        }
        if (this.__psCachedXml !== undefined) {
          return this.__psCachedXml;
        }
        try {
          const xmlStr = new XMLSerializer().serializeToString(raw);
          const { xml, removed } = pruneDashMpdText(xmlStr);
          if (removed > 0) {
            reportHit('manifests', removed, 'xhr-responseXML');
            this.__psCachedXml = new DOMParser().parseFromString(xml, 'application/xml');
            return this.__psCachedXml;
          }
        } catch (_) {}
        this.__psCachedXml = raw;
        return raw;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Hook 2: window.fetch (URL sanitization + Playback JSON / MPD / HLS pruning)
  // ---------------------------------------------------------------------------

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = async function primeShieldFetch(input, init) {
      let nextInput = input;
      let requestUrl = '';

      try {
        if (typeof input === 'string') {
          requestUrl = input;
          if (config.enabled && config.apiPrune) {
            const sanitized = sanitizePlaybackUrl(input);
            if (sanitized.modified) {
              nextInput = sanitized.url;
              requestUrl = sanitized.url;
              reportHit('api', 1, 'fetch-url');
            }
          }
        } else if (input instanceof URL) {
          requestUrl = input.href;
          if (config.enabled && config.apiPrune) {
            const sanitized = sanitizePlaybackUrl(input.href);
            if (sanitized.modified) {
              nextInput = new URL(sanitized.url);
              requestUrl = sanitized.url;
              reportHit('api', 1, 'fetch-url');
            }
          }
        } else if (input instanceof Request) {
          requestUrl = input.url;
          if (config.enabled && config.apiPrune) {
            const sanitized = sanitizePlaybackUrl(input.url);
            if (sanitized.modified) {
              nextInput = new Request(sanitized.url, input);
              requestUrl = sanitized.url;
              reportHit('api', 1, 'fetch-url');
            }
          }
        }
      } catch (_) {
        nextInput = input;
      }

      const response = await origFetch.call(this, nextInput, init);

      if (!config.enabled) {
        return response;
      }

      const finalUrl = response.url || requestUrl;
      const contentType = response.headers?.get?.('content-type') || '';
      const shouldInspect =
        ((config.apiPrune || config.nextEpisodeButton || config.autoNextEpisode) && shouldInspectJsonUrl(finalUrl)) ||
        (config.manifestPrune &&
          (shouldInspectMpdUrl(finalUrl) ||
            shouldInspectM3u8Url(finalUrl) ||
            isManifestContentType(contentType)));

      if (!shouldInspect || !response.ok) {
        return response;
      }

      try {
        const cloned = response.clone();
        const rawText = await cloned.text();
        const { text, modified } = processResponseText(finalUrl, rawText);
        if (!modified) {
          return response;
        }

        const headers = new Headers(response.headers);
        headers.delete('content-length');
        headers.delete('content-encoding');

        const rebuilt = new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers
        });

        try {
          Object.defineProperty(rebuilt, 'url', { value: response.url });
          Object.defineProperty(rebuilt, 'type', { value: response.type });
        } catch (_) {}

        return rebuilt;
      } catch (_) {
        return response;
      }
    };
  }
})();
