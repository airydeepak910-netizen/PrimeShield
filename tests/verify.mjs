import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(__dirname, '../extension');

// 1. Validate manifest.json and referenced files
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
assert.equal(manifest.manifest_version, 3, 'manifest_version must be 3');
for (const iconPath of Object.values(manifest.icons)) {
  assert.ok(fs.existsSync(path.join(extDir, iconPath)), `Missing icon: ${iconPath}`);
}
for (const ruleRes of manifest.declarative_net_request.rule_resources) {
  assert.ok(fs.existsSync(path.join(extDir, ruleRes.path)), `Missing rules file: ${ruleRes.path}`);
}
assert.ok(fs.existsSync(path.join(extDir, manifest.background.service_worker)), 'Missing service worker');
assert.ok(fs.existsSync(path.join(extDir, manifest.action.default_popup)), 'Missing popup HTML');
for (const cs of manifest.content_scripts) {
  for (const js of cs.js || []) assert.ok(fs.existsSync(path.join(extDir, js)), `Missing content script: ${js}`);
  for (const css of cs.css || []) assert.ok(fs.existsSync(path.join(extDir, css)), `Missing CSS: ${css}`);
}

// 2. Validate rules.json
const rules = JSON.parse(fs.readFileSync(path.join(extDir, 'rules.json'), 'utf8'));
assert.ok(Array.isArray(rules) && rules.length >= 9, 'rules.json must contain DNR rules');
const seenIds = new Set();
for (const rule of rules) {
  assert.ok(Number.isInteger(rule.id) && rule.id > 0, `Invalid rule id: ${rule.id}`);
  assert.ok(!seenIds.has(rule.id), `Duplicate rule id: ${rule.id}`);
  seenIds.add(rule.id);
  assert.ok(['block', 'redirect'].includes(rule.action?.type), `Invalid action type on rule ${rule.id}`);
  if (rule.condition?.regexFilter) {
    // Verify regex compiles and matches expected CuepointPlaylist URL
    const re = new RegExp(rule.condition.regexFilter);
    const sample = 'https://atv-ps.primevideo.com/cdp/catalog/GetPlaybackResources?desiredResources=AudioVideoUrls%2CCuepointPlaylist%2CSubtitleUrls';
    assert.ok(re.test(sample), `Rule ${rule.id} regexFilter failed to match sample URL`);
    const replaced = sample.replace(re, '$1$2');
    assert.ok(!replaced.includes('CuepointPlaylist'), 'Rule 9 substitution failed to remove CuepointPlaylist');
    assert.ok(replaced.includes('AudioVideoUrls%2CSubtitleUrls'), 'Rule 9 corrupted remaining desiredResources');
  }
}

// 3. Minimal XML DOM shim for testing pruneDashMpdText in Node without external deps
class MiniElement {
  constructor(name, attrs = {}) {
    this.nodeType = 1;
    this.nodeName = name;
    this.localName = name.includes(':') ? name.split(':')[1] : name;
    this.attributes = { ...attrs };
    this.childNodes = [];
    this.parentNode = null;
    this._text = '';
  }
  get textContent() {
    if (this.childNodes.length === 0) return this._text;
    return this._text + this.childNodes.map((c) => c.textContent).join('');
  }
  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
  }
  getAttribute(k) {
    return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  getElementsByTagName(tag) {
    const out = [];
    const walk = (node) => {
      for (const c of node.childNodes) {
        if (tag === '*' || c.nodeName === tag || c.localName === tag) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  serialize() {
    const attrs = Object.entries(this.attributes)
      .map(([k, v]) => ` ${k}="${v}"`)
      .join('');
    if (this.childNodes.length === 0 && !this._text) {
      return `<${this.nodeName}${attrs}/>`;
    }
    const inner = this._text + this.childNodes.map((c) => c.serialize()).join('');
    return `<${this.nodeName}${attrs}>${inner}</${this.nodeName}>`;
  }
}

class MiniDOMParser {
  parseFromString(xml) {
    const root = new MiniElement('#document');
    const stack = [root];
    const tokenRe = /<(\/?)([\w:-]+)([^>]*?)(\/?)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(xml)) !== null) {
      if (m[5]) {
        const txt = m[5].trim();
        if (txt && stack.length > 1) stack[stack.length - 1]._text += txt;
        continue;
      }
      const [, closing, tag, attrStr, selfClose] = m;
      if (closing) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const attrs = {};
      const attrRe = /([\w:-]+)=["']([^"']*)["']/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        attrs[am[1]] = am[2];
      }
      const el = new MiniElement(tag, attrs);
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    }
    return {
      documentElement: root.childNodes[0] || null,
      getElementsByTagName: (t) => root.getElementsByTagName(t)
    };
  }
}

class MiniXMLSerializer {
  serializeToString(doc) {
    return (doc.documentElement || doc).serialize();
  }
}

// 4. Load actual page-hook.js inside a simulated browser VM
const hits = [];
const metaEvents = [];
let lastXhrOpenedUrl = '';

class FakeXHR {
  constructor() {
    this.readyState = 4;
    this.responseType = '';
    this.responseURL = '';
    this._rawText = '';
    this._rawResponse = '';
  }
  open(method, url) {
    lastXhrOpenedUrl = String(url);
    this.responseURL = lastXhrOpenedUrl;
  }
  get responseText() {
    return this._rawText;
  }
  get response() {
    return this._rawResponse;
  }
  get responseXML() {
    return null;
  }
}

let fetchReceivedUrl = '';
const mockFetch = async (input) => {
  fetchReceivedUrl = typeof input === 'string' ? input : input.url || String(input);
  const body = JSON.stringify({
    cuepointPlaylist: { adBreaks: [{ start: 0 }] },
    vodPlaybackUrls: {
      result: {
        playbackUrls: {
          cuepoints: [{ id: 'ad1' }],
          urlSets: [{ url: 'https://cdn.example/video.mpd' }]
        }
      }
    }
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
};

const sandbox = {
  URL,
  Headers,
  Request,
  Response,
  TextDecoder,
  TextEncoder,
  CustomEvent: class CustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  },
  DOMParser: MiniDOMParser,
  XMLSerializer: MiniXMLSerializer,
  XMLHttpRequest: FakeXHR,
  fetch: mockFetch,
  document: {
    documentElement: {
      getAttribute: () => null
    }
  },
  location: { origin: 'https://www.primevideo.com' },
  addEventListener: () => {},
  dispatchEvent: (ev) => {
    if (ev.type === 'primeshield:hit') hits.push(ev.detail);
    if (ev.type === 'primeshield:playback-meta') metaEvents.push(ev.detail);
  },
  __PRIMESHIELD_ENABLE_TEST_EXPORTS__: true
};
sandbox.window = sandbox;

const pageHookCode = fs.readFileSync(path.join(extDir, 'page-hook.js'), 'utf8');
vm.runInNewContext(pageHookCode, sandbox);

const api = sandbox.__PRIMESHIELD_TEST_API__;
assert.ok(api, 'Test API should be exported');
assert.equal(sandbox.ue_adb_chk, 1, 'ue_adb_chk should be set to 1');

// 5. Test URL sanitization
{
  const url = 'https://atv-ps.primevideo.com/cdp/catalog/GetPlaybackResources?deviceAdInsertionTypeOverride=SSAI&desiredResources=AudioVideoUrls%2CCuepointPlaylist%2CSubtitleUrls&titleId=B0TEST';
  const res = api.sanitizePlaybackUrl(url);
  assert.equal(res.modified, true);
  assert.ok(!res.url.includes('deviceAdInsertionTypeOverride'));
  assert.ok(!res.url.includes('CuepointPlaylist'));
  assert.ok(res.url.includes('AudioVideoUrls'));
  assert.ok(res.url.includes('SubtitleUrls'));
}

// 6. Test Playback JSON pruning
{
  const sample = {
    cuepointPlaylist: [{ time: 300000 }],
    ads: [{ id: 'preroll' }],
    vodPlaybackUrls: {
      result: {
        playbackUrls: {
          cuepoints: [{ start: 0 }],
          urls: ['https://cdn/main.mpd']
        }
      }
    },
    vodPlaylistedPlaybackUrls: {
      result: {
        playbackUrls: {
          pauseBehavior: 'SHOW_AD',
          pauseAdsResolution: '1080p',
          intraTitlePlaylist: [
            { type: 'PREROLL', id: 'ad-0' },
            { type: 'FEATURE', id: 'main-1', shouldShowOnScrubBar: true }
          ]
        }
      }
    },
    subtitleUrls: [{ lang: 'en', url: 'https://cdn/en.ttml' }]
  };
  const { obj, pruned } = api.prunePlaybackJsonObject(sample);
  assert.ok(pruned >= 6, `Expected >=6 pruned fields, got ${pruned}`);
  assert.equal(obj.cuepointPlaylist, undefined);
  assert.equal(obj.ads, undefined);
  assert.equal(obj.vodPlaybackUrls.result.playbackUrls.cuepoints, undefined);
  assert.deepEqual(obj.vodPlaybackUrls.result.playbackUrls.urls, ['https://cdn/main.mpd']);
  assert.equal(obj.vodPlaylistedPlaybackUrls.result.playbackUrls.pauseBehavior, undefined);
  assert.equal(obj.vodPlaylistedPlaybackUrls.result.playbackUrls.pauseAdsResolution, undefined);
  assert.equal(obj.vodPlaylistedPlaybackUrls.result.playbackUrls.intraTitlePlaylist.length, 1);
  assert.equal(obj.vodPlaylistedPlaybackUrls.result.playbackUrls.intraTitlePlaylist[0].id, 'main-1');
  assert.equal(obj.vodPlaylistedPlaybackUrls.result.playbackUrls.intraTitlePlaylist[0].shouldShowOnScrubBar, undefined);
  assert.equal(obj.subtitleUrls.length, 1, 'Subtitles must remain untouched');
}

// 7. Test DASH MPD XML pruning (Ad + Draper + /interstitial/)
{
  const mpd = `<MPD mediaPresentationDuration="PT1H0M0S">
    <Period id="p-ad-1" start="PT0S"><EventStream value="Ad"><Event id="1"/></EventStream></Period>
    <Period id="p-main-1" start="PT30S"><BaseURL>https://cdn/main/part1/</BaseURL></Period>
    <Period id="p-draper" start="PT20M"><EventStream value="Draper"/></Period>
    <Period id="p-interstitial" start="PT21M"><BaseURL>https://cdn/interstitial/promo/</BaseURL></Period>
    <Period id="p-main-2" start="PT22M"><BaseURL>https://cdn/main/part2/</BaseURL></Period>
  </MPD>`;
  const { xml, removed } = api.pruneDashMpdText(mpd);
  assert.equal(removed, 3, 'Should remove Ad, Draper, and interstitial periods');
  assert.ok(!xml.includes('p-ad-1'));
  assert.ok(!xml.includes('p-draper'));
  assert.ok(!xml.includes('p-interstitial'));
  assert.ok(xml.includes('p-main-1'));
  assert.ok(xml.includes('p-main-2'));
  assert.ok(!xml.includes('mediaPresentationDuration'));
  assert.ok(!xml.includes('start="PT30S"'));
  assert.ok(!xml.includes('start="PT22M"'));
}

// 8. Test DASH MPD safety guard (never strip ALL periods)
{
  const onlyAdMpd = `<MPD mediaPresentationDuration="PT30S"><Period id="p-ad"><EventStream value="Ad"/></Period></MPD>`;
  const { xml, removed } = api.pruneDashMpdText(onlyAdMpd);
  assert.equal(removed, 0, 'Safety guard must not remove all periods');
  assert.equal(xml, onlyAdMpd);
}

// 9. Test HLS M3U8 pruning
{
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-CUE-OUT:DURATION=30',
    '#EXTINF:10.0,',
    'https://cdn/ad/seg1.ts',
    '#EXT-X-CUE-IN',
    '#EXTINF:6.0,',
    'https://cdn/interstitial/promo.ts',
    '#EXTINF:6.0,',
    'https://cdn/main/seg1.ts',
    '#EXT-X-ENDLIST'
  ].join('\n');
  const { text, removed } = api.pruneHlsM3u8Text(m3u8);
  assert.equal(removed, 2);
  assert.ok(!text.includes('ad/seg1.ts'));
  assert.ok(!text.includes('interstitial/promo.ts'));
  assert.ok(text.includes('main/seg1.ts'));
}

// 10. Test hooked window.fetch + XMLHttpRequest ArrayBuffer MPD end-to-end
{
  const resp = await sandbox.fetch(
    'https://atv-ps.primevideo.com/cdp/catalog/GetPlaybackResources?deviceAdInsertionTypeOverride=SSAI&desiredResources=AudioVideoUrls,CuepointPlaylist'
  );
  assert.ok(!fetchReceivedUrl.includes('CuepointPlaylist'));
  assert.ok(!fetchReceivedUrl.includes('deviceAdInsertionTypeOverride'));
  const json = await resp.json();
  assert.equal(json.cuepointPlaylist, undefined);
  assert.equal(json.vodPlaybackUrls.result.playbackUrls.cuepoints, undefined);
  assert.equal(json.vodPlaybackUrls.result.playbackUrls.urlSets.length, 1);

  const xhr = new sandbox.XMLHttpRequest();
  xhr.responseType = 'arraybuffer';
  xhr.open('GET', 'https://cdn.aiv-cdn.net/stream/master.mpd');
  const mpdSample = '<MPD mediaPresentationDuration="PT10M"><Period id="ad1"><EventStream value="Ad"/></Period><Period id="main" start="PT15S"><BaseURL>https://cdn/main/</BaseURL></Period></MPD>';
  xhr._rawResponse = new TextEncoder().encode(mpdSample).buffer;
  const prunedBuf = xhr.response;
  const decoded = new TextDecoder().decode(prunedBuf);
  assert.ok(!decoded.includes('value="Ad"'));
  assert.ok(decoded.includes('https://cdn/main/'));
  assert.ok(hits.length >= 3, 'Should have emitted hit events for UI counter');
}

// 11. Test episode & end-credits metadata extraction for Netflix-style Next Episode
{
  const epMeta = api.extractPlaybackMeta({
    catalogMetadata: {
      catalog: { id: 'B0EP01', title: 'Episode 1', type: 'EPISODE', episodeNumber: 1 },
      family: { tvAncestors: [{ type: 'SEASON', id: 'S1' }] }
    },
    transitionTimecodes: {
      autoPlayTimer: 1455000,
      skipElements: [
        { elementType: 'INTRO', startTimecodeMs: 12000, endTimecodeMs: 75000 },
        { elementType: 'END_CREDITS', startTimecodeMs: 1420000, endTimecodeMs: 1480000 }
      ]
    },
    upNext: {
      titleId: 'B0EP02',
      title: 'The Terror of TalDorei',
      episodeNumber: 2
    }
  });
  assert.equal(epMeta.titleId, 'B0EP01');
  assert.equal(epMeta.isEpisode, true);
  assert.equal(epMeta.creditStartSec, 1420, 'Should pick earliest end-credits start before autoPlayTimer');
  assert.equal(epMeta.autoPlaySec, 1455);
  assert.equal(epMeta.nextTitleId, 'B0EP02');
  assert.equal(epMeta.nextEpisodeNumber, 2);

  const movieMeta = api.extractPlaybackMeta({
    catalogMetadata: {
      catalog: { id: 'B0MOV1', title: 'Jailer', type: 'MOVIE' }
    }
  });
  assert.equal(movieMeta.isEpisode, false, 'Movies should be detected as non-episodes');

  // Verify prunePlaybackJsonText emits primeshield:playback-meta event without stripping transitionTimecodes
  const rawWithMeta = JSON.stringify({
    cuepointPlaylist: [{ ad: 1 }],
    catalogMetadata: { catalog: { id: 'B0EP03', type: 'EPISODE', episodeNumber: 3 } },
    transitionTimecodes: { outroCreditsStart: 1380000 }
  });
  const { text: cleaned, pruned } = api.prunePlaybackJsonText(rawWithMeta);
  assert.equal(pruned, 1);
  assert.ok(cleaned.includes('outroCreditsStart'), 'Must preserve transitionTimecodes intact');
  assert.ok(metaEvents.some((m) => m.titleId === 'B0EP03' && m.creditStartSec === 1380));
}

console.log('ALL PRIMESHIELD VERIFICATION TESTS PASSED!', {
  rulesChecked: rules.length,
  hitEventsEmitted: hits.length,
  metaEventsEmitted: metaEvents.length
});
