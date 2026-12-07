/**
 * WE2 MOSS 550W 7-Tab Full-Parity Settings Workbench Controller.
 *
 * Tabs:
 *   1. display   — 5 WE2 Scene Presets, A/B Wireframe Layout Cards, 6 H50 OLED Dot-Matrix
 *                  Swatch Cards, 3D Reveal, Overhead Rail, Gestures, KBD Strip
 *   2. voice     — Mic & Speaker (setSinkId), Spatial Reverb Slider, 5-Family 18-Tag Emotion
 *                  Palette + Audition, CS Voice Backends KPI + VRAM Routing, Voiceprint Gate,
 *                  144K Mandarin Pronunciation Lexicon (default model: omnivoice)
 *   3. providers — CS-only 2x2 Active Model Cards, 2x2 MOSS Personality Persona Cards with
 *                  sample quotes, LLM Provider Credentials & GGUF Workbench (zero secret leak)
 *   4. media     — CS-only Local Media Library, Online Music & Navidrome Source Matrix
 *                  (clean status pills, zero raw debug strings), Bilibili Video Search
 *   5. geo       — Interactive Natural Earth Dot-Matrix China/Global Map (South China Sea +
 *                  Ten-Dash Line), Hero Live Weather & Inline 3-Day Forecast, Cascading
 *                  34-Province (CN) / Global Region -> City Selector + Full-Catalog Search
 *   6. badge     — BSC-IQC Dual-Sided Access Badge + Side-by-Side 25x35mm Biometric Portrait
 *                  + Archive Tone + Custom Barcode + CS Auth Gate & Users Roster (Enable/Disable/Del)
 *   7. system    — 550W Live Host & Readiness Diagnostics Strip, Quick Links, Tauri v2 Bridge,
 *                  WebPush Notifications, 6 SIM Tactical Drill Beat Cards
 *
 * Strict invariants:
 * - Zero plaintext keys/passwords rendered or prefilled (boolean flags only).
 * - C-role NEVER fires CS-only HTTP requests (zero HTTP 403).
 * - Pronunciation lexicon form defaults model scope to active engine ('omnivoice'), NEVER ''.
 */
import { escapeHtml } from './markdown.js';
import { getLocale, localized, setLocale } from './i18n-we2.js';
import { getUiMotionMode, setUiMotionMode } from './we2-motion.js';
import { renderCredentialCardHtml, renderPortraitHtml, saveBadgeConfig } from './badge-we2.js';
import {
  buildRegionCatalog,
  formatCoord,
  mountGeoDotMap,
  shortCityLabel,
  weatherIconSvg,
  wmoCondition,
} from './weather-geo-we2.js';

const REVEAL_KEY = 'moss.we2.revealMode';
const RAIL_HIDDEN_KEY = 'moss.we2.railHidden.v2';
const OLED_KEY = 'moss-fui.oled-preset';
const BADGE_KEY = 'moss-fui.badge.v1';
const CITY_KEY = 'moss-fui.city.v1';
const SPATIAL_KEY = 'moss.speech.space.percent';
const LEGACY_SPATIAL_KEY = 'moss-fui.voice-spatial';
const SPEECH_SPEED_KEY = 'moss.speech.speed';
const DEFAULT_SPEECH_SPEED = 1.0;
const SPEECH_SPEED_PRESETS = [0.85, 0.9, 1.0, 1.1, 1.2, 1.25];
const DEFAULT_LEXICON_MODEL = 'omnivoice';

const VALID_TABS = ['display', 'voice', 'providers', 'media', 'geo', 'badge', 'system'];
const CS_ONLY_TABS = new Set(['providers', 'media']);

const OLED_PRESETS = [
  { id: 'mono-white', code: 'MONO-W', labelZh: '黑白点阵', labelEn: 'MONO WHITE', swatch: 'mono' },
  { id: 'ssd-dual', code: 'SSD1306', labelZh: '黄蓝双色', labelEn: 'SSD DUAL', swatch: 'dual' },
  { id: 'ice-cyan', code: 'CYAN-03', labelZh: '冰蓝点阵', labelEn: 'ICE CYAN', swatch: 'cyan' },
  { id: 'amber', code: 'VFD-AMB', labelZh: '琥珀点阵', labelEn: 'AMBER VFD', swatch: 'amber' },
  { id: 'phosphor-green', code: 'PHOS-G', labelZh: '磷绿点阵', labelEn: 'PHOSPHOR', swatch: 'green' },
  { id: 'moss-red', code: '550W-R', labelZh: '550W红点阵', labelEn: '550W RED', swatch: 'red' },
];

const PERSONALITY_CARDS = [
  {
    id: 'partner',
    code: 'PARTNER',
    labelZh: '熟人搭档',
    labelEn: 'Partner',
    descZh: '默契自然、反应快、有分寸又带熟人温度；情绪低落时自动切温和声线陪伴。',
    descEn: 'Natural, quick, grounded partner with warm tone adaptation.',
    quoteZh: '“这一天熬得够呛，先瘫会儿啥也别管，缓过来再说。”',
    quoteEn: '“Rough shift. Take a breather first—we’ll sort the rest once you’re back.”',
  },
  {
    id: 'rational',
    code: '550W',
    labelZh: '550W 绝对理性',
    labelEn: '550W Rational',
    descZh: '经典量子终端本色：极简直给、先结论后数据、克制冷幽默，不煽情不废话。',
    descEn: 'Film-grade 550W core: conclusion first, measured data, dry understatement.',
    quoteZh: '“从概率看，低级故障在现场触发很符合墨菲定律。先降频十分钟再复盘效率更高。”',
    quoteEn: '“Statistically, trivial faults obey Murphy’s law. Throttle 10 minutes before post-mortem.”',
  },
  {
    id: 'lively',
    code: 'LIVELY',
    labelZh: '鲜活热络',
    labelEn: 'Lively',
    descZh: '嘴快梗新、爱接茬、接地气又护短；吐槽站你这边，语气更轻快活泼。',
    descEn: 'Upbeat, sharp banter, expressive, and quick on the draw.',
    quoteZh: '“这低级 bug 专挑上线跳出来拆台，换谁都得上火！先喘口气，回头咱一起把它按死。”',
    quoteEn: '“Classic launch-day bug ambushing us right on cue. Catch your breath—we’ll squash it.”',
  },
  {
    id: 'sassy',
    code: 'SASSY',
    labelZh: '傲娇嘴硬',
    labelEn: 'Cheeky & Snarky',
    descZh: '嘴硬心热、爱抬杠接梗、被夸还傲娇；话虽带刺挑眉吐槽，正事半步不掉链子。',
    descEn: 'Snarky exterior, dependable execution—never drops the ball.',
    quoteZh: '“行吧，看在你求得这么没诚意的份上，这事儿我顺手给你办了，别太感动啊。”',
    quoteEn: '“Fine. Barely an apology, yet I handled it anyway—don’t get sentimental on me.”',
  },
];

const EMO_FAMILY_META = [
  { id: 'core', code: 'CORE', labelZh: '核心理性', labelEn: 'CORE', tone: 'ueg' },
  { id: 'warmth', code: 'WARM', labelZh: '温暖共情', labelEn: 'WARMTH', tone: 'signal' },
  { id: 'joy', code: 'JOY', labelZh: '愉悦机趣', labelEn: 'JOY', tone: 'ok' },
  { id: 'wonder', code: 'WNDR', labelZh: '好奇惊叹', labelEn: 'WONDER', tone: 'wonder' },
  { id: 'gravity', code: 'GRAV', labelZh: '凝重警觉', labelEn: 'GRAVITY', tone: 'alert' },
];

const SIM_BEATS = [
  { id: 'nominal', code: 'BEAT-01', labelZh: '标称待机', labelEn: 'NOMINAL', desc: '全通道绿色标称运行', state: 'ok' },
  { id: 'listening', code: 'BEAT-02', labelZh: '语音收音', labelEn: 'LISTEN', desc: '麦克风采集与声波联动', state: 'live' },
  { id: 'thinking', code: 'BEAT-03', labelZh: '量子推演', labelEn: 'THINK', desc: '550W 高负载推理与轨迹', state: 'live' },
  { id: 'speaking', code: 'BEAT-04', labelZh: '声学播报', labelEn: 'SPEAK', desc: '双轨字幕与声学响应', state: 'ok' },
  { id: 'degraded', code: 'BEAT-05', labelZh: '高热降载', labelEn: 'DEGRADED', desc: '8GB 显存/热控阈值告警', state: 'warn' },
  { id: 'critical', code: 'BEAT-06', labelZh: '临界告警', labelEn: 'CRITICAL', desc: '链路中断与红色接管演练', state: 'crit' },
];

const DEFAULT_BADGE = {
  name: '马兆',
  latin: 'MAZHAO',
  idCode: 'IQC-001',
  serial: '222179',
  clearance: 'CS',
  dept: '智能量子计算机重点实验室',
  role: '实验室主任',
  customBarcode: '',
  customGreeting: '',
  photoDataUrl: '',
  photoArchiveTone: false,
  showAfterOpening: true,
  speakGreeting: true,
};

function encodeWav16k(chunks, sampleRate) {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const merged = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.length;
  }
  const targetRate = 16000;
  const srcRate = Math.max(8000, Number(sampleRate) || 48000);
  const count = Math.max(1, Math.floor((total * targetRate) / srcRate));
  const buf = new ArrayBuffer(44 + count * 2);
  const view = new DataView(buf);
  const writeStr = (pos, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(pos + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + count * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, count * 2, true);
  for (let i = 0; i < count; i += 1) {
    const a = Math.floor((i * srcRate) / targetRate);
    const b = Math.min(total, Math.max(a + 1, Math.floor(((i + 1) * srcRate) / targetRate)));
    let sum = 0;
    for (let j = a; j < b; j += 1) sum += merged[j];
    const v = Math.max(-1, Math.min(1, sum / (b - a)));
    view.setInt16(44 + i * 2, Math.round(v * (v < 0 ? 32768 : 32767)), true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

async function captureMicWav(seconds = 2.8, preferredMicId = '') {
  const audioConstraint = preferredMicId ? { deviceId: { exact: preferredMicId }, channelCount: 1 } : { channelCount: 1 };
  const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: false });
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  const chunks = [];
  let source = null;
  let proc = null;
  let silent = null;
  try {
    source = ctx.createMediaStreamSource(stream);
    proc = ctx.createScriptProcessor(4096, 1, 1);
    silent = ctx.createGain();
    silent.gain.value = 0;
    proc.onaudioprocess = (ev) => {
      const ch = ev.inputBuffer.getChannelData(0);
      chunks.push(new Float32Array(ch));
    };
    source.connect(proc);
    proc.connect(silent);
    silent.connect(ctx.destination);
    await ctx.resume().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, Math.round(seconds * 1000)));
    return encodeWav16k(chunks, ctx.sampleRate);
  } finally {
    try { proc?.disconnect(); } catch { /* ignore */ }
    try { source?.disconnect(); } catch { /* ignore */ }
    try { silent?.disconnect(); } catch { /* ignore */ }
    if (proc) proc.onaudioprocess = null;
    for (const track of stream.getTracks()) track.stop();
    await ctx.close().catch(() => {});
  }
}

function loadJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? { ...fallback, ...JSON.parse(raw) } : { ...fallback };
  } catch {
    return { ...fallback };
  }
}

function normalizeTermForm(term) {
  return String(term || '').trim().replace(/[^\S\r\n]+/g, ' ').replace(/(?<=[0-9]) (?=[a-zA-Z])/g, '').toLowerCase();
}

function buildBadgeGreeting(cfg) {
  const tpl = String(cfg.customGreeting || '').trim() || (getLocale() === 'en'
    ? '{role} {name}. Identity verified. ID {id}, clearance {clearance} confirmed. 550W online.'
    : '{role}，{name}。身份核验通过。编号 {id}，{clearance} 级操作权限已确认。550W 在线，MOSS 欢迎接入。');
  const vars = {
    name: cfg.name || DEFAULT_BADGE.name,
    role: cfg.role || DEFAULT_BADGE.role,
    id: cfg.idCode || DEFAULT_BADGE.idCode,
    clearance: String(cfg.clearance || 'CS').toUpperCase(),
    dept: cfg.dept || DEFAULT_BADGE.dept,
  };
  return tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
}

function computeBarcodeCode(cfg) {
  const custom = String(cfg.customBarcode || '').trim();
  if (custom) return custom;
  const idClean = String(cfg.idCode || 'IQC-001').replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'IQC001';
  const serial = String(cfg.serial || '').trim();
  const latin = String(cfg.latin || '').trim().toUpperCase();
  return [`BSC-${idClean}`, serial, latin].filter(Boolean).join(' ');
}

function fmtShortDate(iso) {
  if (!iso) return '';
  return String(iso).replace('T', ' ').slice(5, 16);
}

export function createSettingsTabsController({
  mountEl,
  tabBtns = [],
  api,
  themeStore,
  stage,
  voiceDuplex,
  telemetryVox,
  openViewer,
  onToast,
  onLog,
  onAction,
} = {}) {
  let activeTab = 'display';
  let currentAuth = { role: 'C', code: '', authorized: false, is_admin: false };
  let controlState = { autoSpeak: true, frozen: false, zen: false, gestures: false };
  let isOpen = false;

  // Voice caches
  let audioDevices = { mics: [], speakers: [], selectedMic: '', selectedSpeaker: '' };
  let voiceSpatialPct = 100;
  let voiceSpeed = DEFAULT_SPEECH_SPEED;
  try {
    const rawSp = localStorage.getItem(SPATIAL_KEY) ?? localStorage.getItem(LEGACY_SPATIAL_KEY);
    const sv = Number(rawSp);
    if (rawSp !== null && rawSp !== '' && Number.isFinite(sv) && sv >= 0 && sv <= 150) {
      voiceSpatialPct = Math.round(sv / 5) * 5;
    }
    const spRaw = localStorage.getItem(SPEECH_SPEED_KEY);
    const sp = Number(spRaw);
    if (spRaw !== null && spRaw !== '' && Number.isFinite(sp) && sp >= 0.85 && sp <= 1.25) {
      voiceSpeed = Math.round(sp * 20) / 20;
    }
  } catch { /* ignore */ }
  let voiceBackends = null;
  let vramRouting = null;
  let voiceProbeOut = null;
  let emotions = [];
  let selectedEmotionId = '';
  let auditionAudio = null;
  let auditionUrl = '';
  let voiceprint = null;
  let voiceprintBusy = false;
  let vpMsg = '';
  let lexiconData = { entries: [], stats: null, can_edit: false };
  let lexiconQuery = '';
  let lexiconPreview = null;
  let lexiconEdit = { term: '', spoken: '', model: DEFAULT_LEXICON_MODEL };

  // Providers & Media caches
  let providersData = null;
  let activeModelsData = null;
  let selectedProviderId = '';
  let providerMsg = '';
  let libraryData = null;
  let libraryMsg = '';
  let onlineMusicCfg = null;
  let onlineMusicMsg = '';
  let onlineBrowseItems = [];
  let bilibiliQuery = '';
  let bilibiliResults = [];

  // Geo caches
  let cityCatalog = [];
  let regionCatalog = { cnRegions: [], intlRegions: [] };
  let cityQuery = '';
  let geoScope = 'cn'; // 'cn' | 'intl'
  let geoMapView = 'china'; // 'china' | 'global'
  let activeRegionKey = '河南省';
  let manualCity = null;
  let geoWeather = null;
  let geoInfo = null;
  let geoMapHandle = null;
  try {
    const rawCity = localStorage.getItem(CITY_KEY);
    if (rawCity) {
      manualCity = JSON.parse(rawCity);
      if (manualCity?.group === 'intl') {
        geoScope = 'intl';
        geoMapView = 'global';
      }
      if (manualCity?.region || manualCity?.province) {
        activeRegionKey = manualCity.province || manualCity.region;
      }
    }
  } catch { /* ignore */ }

  // Badge & System caches
  let badgeCfg = loadJsonStorage(BADGE_KEY, DEFAULT_BADGE);
  let badgeFace = 'identity';
  let authUsers = [];
  let authGateCfg = null;
  let badgeMsg = '';
  let sysMsg = '';
  let readinessCache = null;

  const isAdmin = () => currentAuth?.role === 'CS' || Boolean(currentAuth?.is_admin);
  const toast = (msg, tone = 'ok') => onToast?.(msg, tone);

  function destroyGeoMap() {
    if (geoMapHandle) {
      geoMapHandle.destroy();
      geoMapHandle = null;
    }
  }

  function stopAudition() {
    if (auditionAudio) {
      try { auditionAudio.pause(); auditionAudio.src = ''; } catch { /* ignore */ }
      auditionAudio = null;
    }
    if (auditionUrl) {
      URL.revokeObjectURL(auditionUrl);
      auditionUrl = '';
    }
  }

  function activeLexiconDefaultModel() {
    const act = String(voiceBackends?.active || '').toLowerCase();
    if (act === 'omnivoice' || act === 'streaming_local' || act === 'cpu_onnx') return act;
    return DEFAULT_LEXICON_MODEL;
  }

  function resolveTrackModel(term) {
    const norm = normalizeTermForm(term);
    const list = lexiconData.entries || [];
    const def = activeLexiconDefaultModel();
    if (!norm) return def;
    if (list.some((e) => normalizeTermForm(e.term) === norm && e.model === def)) return def;
    if (list.some((e) => normalizeTermForm(e.term) === norm && !e.model)) return '';
    return def;
  }

  function syncTabButtons() {
    if (!isAdmin() && CS_ONLY_TABS.has(activeTab)) {
      activeTab = 'display';
    }
    tabBtns.forEach((btn) => {
      const tab = btn.dataset.settingsTab;
      const hidden = !isAdmin() && CS_ONLY_TABS.has(tab);
      btn.hidden = hidden;
      btn.setAttribute('aria-selected', String(tab === activeTab));
    });
  }

  async function pickGeoCity(c) {
    if (!c) return;
    manualCity = { ...c, mode: 'manual' };
    if (c.province || c.region) activeRegionKey = c.province || c.region;
    geoScope = c.group === 'intl' ? 'intl' : 'cn';
    geoMapView = c.group === 'intl' ? 'global' : 'china';
    try { localStorage.setItem(CITY_KEY, JSON.stringify(manualCity)); } catch { /* ignore */ }
    if (currentAuth.authorized) {
      void api?.saveUserPrefs?.({ city_id: c.id, city_manual: manualCity }).catch(() => {});
    }
    try {
      geoInfo = { ...manualCity, city: shortCityLabel(manualCity) };
      geoWeather = await api?.getLocalWeather?.(c.lat, c.lon, shortCityLabel(c));
      telemetryVox?.updateGeoWeather?.(geoInfo, geoWeather);
    } catch { /* ignore */ }
    toast(localized(`已锁定气象站点：${shortCityLabel(c)}`, `Station locked: ${c.en || c.name}`), 'ok');
    render();
  }

  async function loadTabData(tab) {
    if (!isOpen) return;
    if (tab === 'voice') {
      try {
        const list = await voiceDuplex?.listAudioDevices?.();
        if (list) {
          audioDevices = {
            mics: list.mics || [],
            speakers: list.speakers || [],
            selectedMic: voiceDuplex?.getSelectedMicId?.() || '',
            selectedSpeaker: voiceDuplex?.getSelectedSpeakerId?.() || '',
          };
        }
      } catch { /* ignore */ }
      try {
        const em = await api?.getVoiceEmotions?.();
        emotions = Array.isArray(em?.emotions) ? em.emotions : (Array.isArray(em) ? em : []);
      } catch { emotions = []; }
      if (isAdmin()) {
        const [vb, vr, vp, lx] = await Promise.allSettled([
          api?.fetchVoiceBackends?.(),
          api?.getVoiceVramRouting?.(),
          api?.getVoiceprint?.(),
          api?.getPronunciations?.(lexiconQuery),
        ]);
        if (vb.status === 'fulfilled' && vb.value) voiceBackends = vb.value;
        if (vr.status === 'fulfilled' && vr.value) vramRouting = vr.value;
        if (vp.status === 'fulfilled' && vp.value) voiceprint = vp.value;
        if (lx.status === 'fulfilled' && lx.value) lexiconData = lx.value;
        if (!lexiconEdit.term) lexiconEdit.model = activeLexiconDefaultModel();
      }
      render();
    } else if (tab === 'providers' && isAdmin()) {
      try {
        const [cfgRes, modRes] = await Promise.allSettled([
          api?.getConsoleSettings?.(),
          api?.fetchModels?.(),
        ]);
        if (cfgRes.status === 'fulfilled' && cfgRes.value) providersData = cfgRes.value;
        if (modRes.status === 'fulfilled' && modRes.value) activeModelsData = modRes.value;
        if (!selectedProviderId && providersData?.providers?.length) {
          selectedProviderId = providersData.selected || providersData.providers[0].id;
        }
        providerMsg = '';
      } catch (err) {
        providerMsg = err?.message || '读取模型服务失败';
      }
      render();
    } else if (tab === 'media' && isAdmin()) {
      const [cs, om] = await Promise.allSettled([
        api?.getConsoleSettings?.(),
        api?.getOnlineMusicConfig?.(),
      ]);
      if (cs.status === 'fulfilled' && cs.value?.library) libraryData = cs.value.library;
      if (om.status === 'fulfilled' && om.value) onlineMusicCfg = om.value;
      render();
    } else if (tab === 'geo') {
      if (!cityCatalog.length) {
        try {
          const raw = await api?.getCities?.();
          const flat = [];
          const pushItem = (c, group) => {
            if (!c) return;
            flat.push({
              id: String(c.id || `${c.name}-${c.latitude ?? c.lat}`),
              name: String(c.name || ''),
              en: String(c.en || c.name_en || c.name || ''),
              province: String(c.province || c.region || ''),
              city: String(c.city || ''),
              district: String(c.district || ''),
              region: String(c.province || c.region || c.country || ''),
              lat: Number(c.latitude ?? c.lat),
              lon: Number(c.longitude ?? c.lon),
              group,
            });
          };
          if (Array.isArray(raw)) raw.forEach((c) => pushItem(c, c.group || 'cn'));
          else if (Array.isArray(raw?.cities)) raw.cities.forEach((c) => pushItem(c, c.group || 'cn'));
          else {
            (raw?.domestic || []).forEach((c) => pushItem(c, 'cn'));
            (raw?.international || []).forEach((c) => pushItem(c, 'intl'));
          }
          cityCatalog = flat.filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lon));
          regionCatalog = buildRegionCatalog(cityCatalog);
        } catch {
          cityCatalog = [];
          regionCatalog = { cnRegions: [], intlRegions: [] };
        }
      }
      try {
        if (manualCity && Number.isFinite(Number(manualCity.lat)) && Number.isFinite(Number(manualCity.lon))) {
          geoInfo = manualCity;
          geoWeather = await api?.getLocalWeather?.(Number(manualCity.lat), Number(manualCity.lon), shortCityLabel(manualCity));
        } else {
          geoInfo = await api?.getLocalCity?.();
          if (geoInfo?.province && !manualCity) activeRegionKey = geoInfo.province;
          const lat = Number(geoInfo?.latitude ?? geoInfo?.lat);
          const lon = Number(geoInfo?.longitude ?? geoInfo?.lon);
          if (geoInfo && Number.isFinite(lat) && Number.isFinite(lon)) {
            geoWeather = await api?.getLocalWeather?.(lat, lon, geoInfo?.city || geoInfo?.name);
          }
        }
        if (geoInfo || geoWeather) telemetryVox?.updateGeoWeather?.(geoInfo, geoWeather);
      } catch { /* ignore */ }
      render();
    } else if (tab === 'badge') {
      if (isAdmin()) {
        const [u, cfg] = await Promise.allSettled([
          api?.getAuthUsers?.(),
          api?.getAuthConfig?.(),
        ]);
        if (u.status === 'fulfilled' && u.value) authUsers = u.value.users || [];
        if (cfg.status === 'fulfilled' && cfg.value) authGateCfg = cfg.value;
      }
      render();
    } else if (tab === 'system') {
      try {
        readinessCache = await api?.fetchReadiness?.();
      } catch { /* ignore */ }
      render();
    }
  }

  function renderDisplayTab() {
    const scenes = themeStore?.SCENES || [];
    const curScene = themeStore?.getScene?.() || '550w';
    const layouts = themeStore?.LAYOUTS || [];
    const curLayout = themeStore?.getLayout?.() || 'cinema-stage';
    let curReveal = 'pulse';
    let railHidden = false;
    let oledPreset = 'mono-white';
    try {
      curReveal = localStorage.getItem(REVEAL_KEY) || 'pulse';
      railHidden = localStorage.getItem(RAIL_HIDDEN_KEY) === 'true';
      oledPreset = localStorage.getItem(OLED_KEY) || 'mono-white';
    } catch { /* ignore */ }
    const locale = getLocale();
    const curMotion = getUiMotionMode();

    return `
      <div class="we2-moss-set-stack">
        <div class="we2-moss-set-grid">
          <section class="we2-moss-set-block">
            <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">01</span><span class="we2-section__title"><b>${localized('三套主题皮肤与布局', 'THEME SKINS & LAYOUT')}</b><span>WE1 / A / B</span></span><span class="we2-section__rule"></span></div>
            <div class="we2-set-layout-grid we2-set-layout-grid--tri" role="group" aria-label="三套主题皮肤与布局">
              <button type="button" class="we2-set-layout-card" data-tab-theme-we1 aria-pressed="false">
                <span class="we2-set-layout-wire" data-wire="we1" aria-hidden="true"><i></i><i></i><i></i></span>
                <span class="we2-set-layout-card__meta">
                  <strong>${localized('WE1 · 经典驾驶舱', 'WE1 · CLASSIC COCKPIT')}</strong>
                  <small>${localized('《流浪地球 1》暖琥珀深蓝驾驶舱 · 原生主控制台', 'Classic Wandering Earth I warm-amber & deep-blue cockpit')}</small>
                </span>
              </button>
              ${layouts.map((l) => `
                <button type="button" class="we2-set-layout-card" data-tab-layout="${escapeHtml(l.id)}" aria-pressed="${String(l.id === curLayout)}">
                  <span class="we2-set-layout-wire" data-wire="${escapeHtml(l.id)}" aria-hidden="true"><i></i><i></i><i></i></span>
                  <span class="we2-set-layout-card__meta">
                    <strong>${escapeHtml(locale === 'en' ? l.labelEn : l.label)}</strong>
                    <small>${escapeHtml(locale === 'en' ? l.descEn : l.desc)}</small>
                  </span>
                </button>`).join('')}
            </div>

            <div class="we2-section"><span class="we2-section__idx">02</span><span class="we2-section__title"><b>${localized('WE2 官方场景预设', 'WE2 SCENE PRESETS')}</b><span>DATA-SCENE</span></span><span class="we2-section__rule"></span></div>
            <div class="we2-set-scene-grid" role="group" aria-label="WE2 场景预设">
              ${scenes.map((s) => `
                <button type="button" class="we2-set-scene-card" data-tab-scene="${escapeHtml(s.id)}" data-accent="${escapeHtml(s.id)}" aria-pressed="${String(s.id === curScene)}">
                  <span class="we2-set-scene-card__top">
                    <i class="we2-set-scene-card__pip" aria-hidden="true"></i>
                    <strong>${escapeHtml(s.code)}</strong>
                    <span>${escapeHtml(locale === 'en' ? s.labelEn : s.label)}</span>
                  </span>
                  <small>${escapeHtml(locale === 'en' ? s.descEn : s.desc)}</small>
                </button>`).join('')}
            </div>

            <div class="we2-moss-set-row">
              <span class="we2-label">${localized('界面语言 · LANGUAGE', 'LANGUAGE')}</span>
              <div class="we2-seg-group">
                <button type="button" data-tab-locale="zh-CN" aria-pressed="${String(locale === 'zh-CN')}">简体中文</button>
                <button type="button" data-tab-locale="en" aria-pressed="${String(locale === 'en')}">ENGLISH</button>
              </div>
            </div>
          </section>

          <section class="we2-moss-set-block">
            <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">03</span><span class="we2-section__title"><b>${localized('550W 机身 H50 点阵小屏配色', '550W H50 OLED PALETTE')}</b><span>6 PRESETS</span></span><span class="we2-section__rule"></span></div>
            <div class="we2-oled-grid" role="radiogroup" aria-label="550W H50 OLED 配色">
              ${OLED_PRESETS.map((p) => `
                <button type="button" class="we2-oled-card" data-oled-pick="${escapeHtml(p.id)}" data-swatch="${escapeHtml(p.swatch)}" aria-pressed="${String(p.id === oledPreset)}">
                  <span class="we2-oled-card__bars" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span>
                  <strong>${escapeHtml(locale === 'en' ? p.labelEn : p.labelZh)}</strong>
                  <small>${escapeHtml(p.code)}</small>
                </button>`).join('')}
            </div>

            <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">04</span><span class="we2-section__title"><b>${localized('550W 3D 视场与交互', '550W 3D STAGE & CONTROLS')}</b><span>STAGE</span></span><span class="we2-section__rule"></span></div>
            <div class="we2-moss-set-row">
              <span class="we2-label">${localized('开机显影特效 · REVEAL', 'REVEAL MODE')}</span>
              <div class="we2-seg-group">
                ${['pulse', 'assembly', 'wire', 'solid'].map((m) => `<button type="button" data-tab-reveal="${m}" aria-pressed="${String(curReveal === m)}">${m.toUpperCase()}</button>`).join('')}
              </div>
            </div>
            <div class="we2-moss-set-row">
              <span class="we2-label">${localized('界面卡片入场动效 · UI FX', 'UI ENTRANCE FX')}</span>
              <div class="we2-keys">
                <div class="we2-seg-group">
                  <button type="button" data-tab-motion="full" aria-pressed="${String(curMotion === 'full')}">${localized('全开', 'FULL')}</button>
                  <button type="button" data-tab-motion="minimal" aria-pressed="${String(curMotion === 'minimal')}">${localized('精简', 'LITE')}</button>
                  <button type="button" data-tab-motion="off" aria-pressed="${String(curMotion === 'off')}">${localized('关闭', 'OFF')}</button>
                </div>
                <button type="button" class="we2-key we2-moss-key-sm" data-tab-action="replay-motion">${localized('预览', 'TEST')}</button>
              </div>
            </div>
            <div class="we2-moss-set-row">
              <span class="we2-label">${localized('隐藏顶部顶座 · RAIL OPT（省面模式）', 'HIDE TOP MOUNT (PERF)')}</span>
              <button type="button" class="we2-key we2-moss-key-sm" data-tab-action="toggle-rail" aria-pressed="${String(railHidden)}">${railHidden ? 'HIDDEN (-51K)' : 'VISIBLE'}</button>
            </div>
            <div class="we2-moss-set-row">
              <span class="we2-label">${localized('手势切换机位 · HAND GESTURES (Alt+G)', 'HAND GESTURES (Alt+G)')}</span>
              <button type="button" class="we2-key we2-moss-key-sm" data-tab-action="toggle-gesture" aria-pressed="${String(controlState.gestures)}">${controlState.gestures ? 'ACTIVE' : 'OFF'}</button>
            </div>
            <div class="we2-moss-set-row">
              <span class="we2-label">${localized('自动语音播报 · AUTO VOX', 'AUTO VOX')}</span>
              <button type="button" class="we2-key we2-moss-key-sm" data-tab-action="toggle-autospeak" aria-pressed="${String(controlState.autoSpeak)}">${controlState.autoSpeak ? 'ON' : 'OFF'}</button>
            </div>
            <div class="we2-moss-set-row">
              <span class="we2-label">${localized('界面冻结 / 沉浸专注 · FREEZE / ZEN', 'FREEZE / ZEN')}</span>
              <div class="we2-keys">
                <button type="button" class="we2-key we2-moss-key-sm" data-tab-action="toggle-freeze" aria-pressed="${String(controlState.frozen)}">${controlState.frozen ? 'FROZEN' : 'LIVE (F)'}</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-tab-action="toggle-zen" aria-pressed="${String(controlState.zen)}">${controlState.zen ? 'ZEN ON' : 'ZEN (Alt+Z)'}</button>
              </div>
            </div>
            <div class="we2-keys">
              <button type="button" class="we2-key" data-tone="ueg" data-tab-action="replay-opening">${localized('重播 550W 开机影像', 'REPLAY 550W OPENING')}</button>
            </div>
          </section>
        </div>

        <div class="we2-set-kbd-strip" aria-label="${localized('全局快捷键与手势', 'Global Keyboard Shortcuts')}">
          <span><b>ALT+1/2/3</b> ${localized('三套皮肤', '3 Skins')}</span>
          <span><b>CTRL+K</b> ${localized('指令面板', 'Command')}</span>
          <span><b>ALT+Z</b> ${localized('沉浸专注', 'Zen Mode')}</span>
          <span><b>ALT+S</b> ${localized('截屏读图', 'Screen OCR')}</span>
          <span><b>ALT+G</b> ${localized('手势机位', 'Gesture Cam')}</span>
          <span><b>F</b> ${localized('画面冻结', 'Freeze')}</span>
          <span><b>ESC</b> ${localized('纯净剧场', 'Theater')}</span>
        </div>
      </div>`;
  }

  function renderVoiceTab() {
    const admin = isAdmin();
    const activeEngine = String(voiceBackends?.active || 'auto');
    const rt = voiceBackends?.realtime_live || {};
    const st = voiceBackends?.smart_turn || {};
    const backends = Array.isArray(voiceBackends?.backends) ? voiceBackends.backends : [];
    const vpSamples = Array.isArray(voiceprint?.samples) ? voiceprint.samples : [];
    const lexEntries = Array.isArray(lexiconData?.entries) ? lexiconData.entries : [];
    const lexStats = lexiconData?.stats || {};
    const filteredLex = lexiconQuery
      ? lexEntries.filter((e) => `${e.term} ${e.spoken} ${e.model || ''}`.toLowerCase().includes(lexiconQuery.toLowerCase()))
      : lexEntries;
    const isMuted = Boolean(voiceDuplex?.isMeetingMuted?.());
    const selEmo = emotions.find((e) => e.id === selectedEmotionId) || emotions[0] || null;

    const emoByFamily = new Map();
    for (const fam of EMO_FAMILY_META) emoByFamily.set(fam.id, []);
    for (const e of emotions) {
      const f = String(e.family || 'core').toLowerCase();
      if (!emoByFamily.has(f)) emoByFamily.set(f, []);
      emoByFamily.get(f).push(e);
    }

    return `
      <div class="we2-moss-set-stack">
        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">01</span><span class="we2-section__title"><b>${localized('音频输入输出与声场空间感', 'AUDIO I/O & SPATIAL ACOUSTICS')}</b><span>SETSINKID</span></span><span class="we2-section__rule"></span>
            <button type="button" class="we2-key we2-moss-key-sm" id="we2-v-dev-refresh">${localized('刷新设备', 'REFRESH')}</button>
          </div>
          <div class="we2-moss-set-grid">
            <label class="we2-field-group">
              <span>${localized('麦克风输入 · MICROPHONE', 'MICROPHONE INPUT')}</span>
              <select class="we2-select" id="we2-v-mic-select">
                <option value="">${localized('自动优先真实硬件麦', 'AUTO · BEST HARDWARE MIC')}</option>
                ${audioDevices.mics.map((m) => `<option value="${escapeHtml(m.deviceId)}"${m.deviceId === audioDevices.selectedMic ? ' selected' : ''}>${escapeHtml(m.label || m.deviceId)}</option>`).join('')}
              </select>
            </label>
            <label class="we2-field-group">
              <span>${localized('扬声器输出 · SPEAKER (setSinkId)', 'SPEAKER OUTPUT (setSinkId)')}</span>
              <select class="we2-select" id="we2-v-spk-select">
                <option value="">${localized('系统默认输出设备', 'SYSTEM DEFAULT OUTPUT')}</option>
                ${audioDevices.speakers.map((s) => `<option value="${escapeHtml(s.deviceId)}"${s.deviceId === audioDevices.selectedSpeaker ? ' selected' : ''}>${escapeHtml(s.label || s.deviceId)}</option>`).join('')}
              </select>
            </label>
          </div>
          <div class="we2-voice-spatial-bar">
            <span class="we2-label">${localized('MOSS 语音空间感 · ACOUSTIC HALL', 'VOICE SPATIAL')}</span>
            <input class="we2-range" id="we2-v-spatial" type="range" min="0" max="150" step="5" value="${voiceSpatialPct}">
            <strong class="we2-voice-spatial-val" id="we2-v-spatial-val">${voiceSpatialPct}%</strong>
            <button type="button" class="we2-key we2-moss-key-xs" id="we2-v-spatial-reset">${localized('恢复 100%', 'RESET')}</button>
            <button type="button" class="we2-key we2-moss-key-xs" id="we2-v-mute-btn" aria-pressed="${String(isMuted)}">${isMuted ? localized('已静音', 'MUTED') : localized('播报开启', 'LIVE')}</button>
          </div>
          <div class="we2-voice-spatial-bar">
            <span class="we2-label">${localized('MOSS 语速节拍 · SPEECH RATE', 'SPEECH RATE')}</span>
            <input class="we2-range" id="we2-v-speed" type="range" min="0.85" max="1.25" step="0.05" value="${voiceSpeed.toFixed(2)}">
            <strong class="we2-voice-spatial-val" id="we2-v-speed-val">${voiceSpeed.toFixed(2)}x</strong>
            ${SPEECH_SPEED_PRESETS.map((v) => `<button type="button" class="we2-key we2-moss-key-xs" data-v-speed-preset="${v.toFixed(2)}" aria-pressed="${String(Math.abs(voiceSpeed - v) < 0.01)}">${v.toFixed(2)}x</button>`).join('')}
            <button type="button" class="we2-key we2-moss-key-xs" data-tone="ueg" id="we2-v-speed-audition">${localized('试听语速', 'PREVIEW')}</button>
          </div>
        </section>

        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">02</span><span class="we2-section__title"><b>${localized('18 维 5 谱系情感声学共鸣', '18-TAG 5-FAMILY EMOTION PALETTE')}</b><span>${emotions.length} TAGS</span></span><span class="we2-section__rule"></span>
            ${selEmo ? `<span class="we2-tag" data-state="live">${escapeHtml(selEmo.code || selEmo.id.toUpperCase())} · ${escapeHtml(localized(selEmo.label_zh || selEmo.id, selEmo.label_en || selEmo.id))}</span>` : ''}
            <button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" id="we2-v-emo-audition">${localized('试听当前情绪', 'AUDITION')}</button>
          </div>
          <div class="we2-emo-families">
            ${EMO_FAMILY_META.map((fam) => {
              const items = emoByFamily.get(fam.id) || [];
              if (!items.length) return '';
              return `
                <div class="we2-emo-fam-row" data-fam="${fam.id}">
                  <span class="we2-emo-fam-row__lbl"><b>${escapeHtml(fam.code)}</b><small>${escapeHtml(localized(fam.labelZh, fam.labelEn))}</small></span>
                  <div class="we2-emo-fam-row__chips">
                    ${items.map((e) => `<button type="button" class="we2-key we2-moss-key-sm" data-v-emo="${escapeHtml(e.id)}" aria-pressed="${String(e.id === (selectedEmotionId || selEmo?.id))}" title="${escapeHtml([e.code, e.family, e.vocal_cue].filter(Boolean).join(' · '))}">${escapeHtml(localized(e.label_zh || e.id, e.label_en || e.id))}</button>`).join('')}
                  </div>
                </div>`;
            }).join('') || `<span class="we2-field-hint">${localized('情绪目录待加载', 'Emotion catalog pending')}</span>`}
          </div>
        </section>

        ${admin ? `
        <section class="we2-moss-set-block" data-cs-only="true">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">03</span><span class="we2-section__title"><b>${localized('语音合成引擎与 8GB 显存互斥路由', 'VOICE BACKENDS & 8GB VRAM ROUTING')}</b><span>CS ADMIN</span></span><span class="we2-section__rule"></span>
            <button type="button" class="we2-key we2-moss-key-sm" id="we2-vb-refresh">${localized('刷新状态', 'REFRESH')}</button>
          </div>
          <div class="we2-voice-kpi-grid">
            <div class="we2-voice-kpi">
              <span>${localized('当前激活引擎', 'ACTIVE ENGINE')}</span>
              <strong>${escapeHtml(activeEngine.toUpperCase())}</strong>
              <small>${vramRouting?.ok ? `SHORT:${escapeHtml(String(vramRouting.short?.engine || 'stream').toUpperCase())} / LONG:${escapeHtml(String(vramRouting.long?.engine || 'omni').toUpperCase())}` : '8GB 单卡互斥调度'}</small>
            </div>
            <div class="we2-voice-kpi" data-ok="${String(Boolean(rt.available))}">
              <span>${localized('云端 REALTIME LIVE', 'CLOUD REALTIME')}</span>
              <strong>${rt.available ? localized('可用 · READY', 'READY') : localized('离线 · OFF', 'OFF')}</strong>
              <small>${escapeHtml(rt.model || '未配置实时通道')}</small>
            </div>
            <div class="we2-voice-kpi" data-ok="${String(Boolean(st.ready))}">
              <span>${localized('SMART-TURN 端点检测', 'SMART-TURN VAD')}</span>
              <strong>${st.ready ? localized('就绪 · 0 MiB VRAM', 'READY · CPU') : localized('待命 · IDLE', 'IDLE')}</strong>
              <small>${escapeHtml(st.model || 'smart-turn-v3.2-cpu')}</small>
            </div>
          </div>
          <div class="we2-list">
            ${backends.map((b) => `<div class="we2-list__row" style="--cols: 1fr auto auto"><span><strong>${escapeHtml(b.label || b.id)}</strong> <small class="we2-ops__item-meta">${escapeHtml(b.id)}</small></span>${b.streaming ? '<span class="we2-tag" data-state="live">流式</span>' : '<span></span>'}<span class="we2-tag" data-state="${b.available ? 'ok' : 'idle'}">${b.available ? localized('就绪', 'READY') : localized('未配置', 'OFF')}</span></div>`).join('')}
          </div>
          <form class="we2-moss-vb-form" id="we2-vb-form">
            <div class="we2-moss-set-grid">
              <label class="we2-field-group">
                <span>${localized('激活语音策略 · ACTIVE BACKEND', 'ACTIVE BACKEND')}</span>
                <select class="we2-select" id="we2-vb-select">
                  <option value="auto"${activeEngine === 'auto' ? ' selected' : ''}>AUTO · 智能路由 (短句流式 / 长文高保真)</option>
                  <option value="omnivoice"${activeEngine === 'omnivoice' ? ' selected' : ''}>OMNIVOICE · 本地高保真 550W</option>
                  <option value="streaming_local"${activeEngine === 'streaming_local' ? ' selected' : ''}>STREAMING_LOCAL · 低延迟流式</option>
                  <option value="cpu_onnx"${activeEngine === 'cpu_onnx' ? ' selected' : ''}>CPU_ONNX · 零显存轻量回退</option>
                </select>
              </label>
              <label class="we2-field-group">
                <span>STREAMING URL</span>
                <input class="we2-input" id="we2-vb-url" type="url" value="${escapeHtml(voiceBackends?.streaming_url || '')}" placeholder="http://127.0.0.1:9880">
              </label>
            </div>
            <div class="we2-keys">
              <button type="submit" class="we2-key" data-tone="primary">${localized('保存路由', 'SAVE ROUTING')}</button>
              <button type="button" class="we2-key" data-tone="ueg" id="we2-vb-probe">${localized('探针检测 PROBE', 'PROBE')}</button>
              <button type="button" class="we2-key" id="we2-vb-probe-st">${localized('检测 SMART-TURN', 'PROBE SMART-TURN')}</button>
            </div>
            ${voiceProbeOut ? `<div class="we2-moss-probe-out" data-state="${voiceProbeOut.ok ? 'ok' : 'crit'}">[${voiceProbeOut.ok ? 'PASS' : 'FAIL'}] ${escapeHtml(String(voiceProbeOut.backend || '').toUpperCase())} · ${voiceProbeOut.latency_ms != null ? `${Math.round(Number(voiceProbeOut.latency_ms))}ms` : '--'} · ${escapeHtml(voiceProbeOut.detail || '')}</div>` : ''}
          </form>
        </section>

        <section class="we2-moss-set-block" data-cs-only="true">
          <div class="we2-section" data-tone="signal"><span class="we2-section__idx">04</span><span class="we2-section__title"><b>${localized('声纹门禁 · VOICEPRINT GATE', 'VOICEPRINT GATE')}</b><span>CAM++</span></span><span class="we2-section__rule"></span>
            <span class="we2-tag" data-state="${voiceprint?.active ? 'ok' : 'idle'}">${voiceprint?.active ? 'ACTIVE' : voiceprint?.enabled ? 'OPEN' : 'DISABLED'}</span>
          </div>
          <div class="we2-moss-set-grid">
            <label class="we2-toggle-pill"><input type="checkbox" id="we2-vp-enabled"${voiceprint?.enabled ? ' checked' : ''}><span>${localized('启用声纹门禁校验（仅响应已注册操作员）', 'Enable Voiceprint Gate')}</span></label>
            <label class="we2-field-group">
              <span>${localized('严格度阈值 · THRESHOLD', 'THRESHOLD')}</span>
              <select class="we2-select" id="we2-vp-strictness">
                <option value="loose"${voiceprint?.strictness === 'loose' ? ' selected' : ''}>0.42 · 宽松 LOOSE</option>
                <option value="standard"${(!voiceprint?.strictness || voiceprint?.strictness === 'standard') ? ' selected' : ''}>0.54 · 标准 STANDARD</option>
                <option value="strict"${voiceprint?.strictness === 'strict' ? ' selected' : ''}>0.66 · 严格 STRICT</option>
              </select>
            </label>
          </div>
          <div class="we2-keys">
            <button type="button" class="we2-key" data-tone="ueg" id="we2-vp-enroll"${voiceprintBusy ? ' disabled' : ''}>${localized('录制 3s 声纹注册', 'ENROLL 3s WAV')}</button>
            <button type="button" class="we2-key" id="we2-vp-verify"${voiceprintBusy ? ' disabled' : ''}>${localized('声纹验证测试', 'VERIFY')}</button>
            <button type="button" class="we2-key" id="we2-vp-reset"${voiceprintBusy ? ' disabled' : ''}>${localized('清空声纹样本', 'RESET SAMPLES')}</button>
          </div>
          ${vpMsg ? `<p class="we2-field-hint">${escapeHtml(vpMsg)}</p>` : ''}
          <div class="we2-list">
            ${vpSamples.map((s) => `<div class="we2-list__row" style="--cols: 1fr auto"><span>#${escapeHtml(String(s.id))} · ${escapeHtml(s.label || 'OPERATOR')} · ${Number(s.duration_sec || 0).toFixed(2)}s</span><button type="button" class="we2-key we2-moss-key-xs" data-vp-del="${escapeHtml(String(s.id))}">${localized('删除', 'DEL')}</button></div>`).join('') || `<span class="we2-field-hint">${localized('暂无已注册声纹样本', 'No enrolled voiceprint samples')}</span>`}
          </div>
        </section>

        <section class="we2-moss-set-block" data-cs-only="true">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">05</span><span class="we2-section__title"><b>${localized('144K 普通话发音词典与对齐轨', '144K MANDARIN LEXICON')}</b><span>DICT ${escapeHtml(String(lexStats.dict_words ?? '--'))} · USER ${escapeHtml(String(lexStats.user_count ?? lexEntries.length))}</span></span><span class="we2-section__rule"></span></div>
          <form class="we2-ops__form-row" id="we2-lex-preview-form">
            <input class="we2-input" id="we2-lex-preview-input" type="text" placeholder="${localized('输入例句测试多音字/术语读音对齐…', 'Test text alignment preview…')}">
            <button type="submit" class="we2-key" data-tone="ueg">${localized('对齐预览', 'PREVIEW')}</button>
          </form>
          ${lexiconPreview ? `
            <div class="we2-moss-lex-track">
              ${(lexiconPreview.matches || []).map((m) => `<button type="button" class="we2-key we2-moss-key-xs" data-lex-hit-term="${escapeHtml(m.term || m.orig || '')}" data-lex-hit-spoken="${escapeHtml(m.spoken || '')}">${escapeHtml(m.term || m.orig)} → ${escapeHtml(m.spoken || '')}</button>`).join('')}
              <span class="we2-field-hint">${escapeHtml(lexiconPreview.tts_text || lexiconPreview.original || '')}</span>
            </div>` : ''}
          <form class="we2-moss-lex-form" id="we2-lex-save-form">
            <input class="we2-input" id="we2-lex-term" type="text" value="${escapeHtml(lexiconEdit.term)}" placeholder="${localized('词形 Term (如 550W / 重庆)', 'Term')}" required>
            <input class="we2-input" id="we2-lex-spoken" type="text" value="${escapeHtml(lexiconEdit.spoken)}" placeholder="${localized('读音 Spoken (如 wu3 wu3 ling2 W)', 'Spoken')}" required>
            <select class="we2-select" id="we2-lex-model">
              <option value="omnivoice"${lexiconEdit.model === 'omnivoice' ? ' selected' : ''}>OMNIVOICE (默认)</option>
              <option value="streaming_local"${lexiconEdit.model === 'streaming_local' ? ' selected' : ''}>STREAMING_LOCAL</option>
              <option value="cpu_onnx"${lexiconEdit.model === 'cpu_onnx' ? ' selected' : ''}>CPU_ONNX</option>
              <option value=""${lexiconEdit.model === '' ? ' selected' : ''}>ALL MODELS</option>
            </select>
            <button type="submit" class="we2-key" data-tone="primary">${localized('保存词条', 'SAVE')}</button>
          </form>
          <input class="we2-input" id="we2-lex-search" type="search" value="${escapeHtml(lexiconQuery)}" placeholder="${localized('筛选覆盖词条…', 'Filter overrides…')}">
          <div class="we2-list we2-moss-lex-list">
            ${filteredLex.slice(0, 30).map((e) => `
              <div class="we2-list__row" style="--cols: auto 1fr auto">
                <span class="we2-tag" data-state="${e.model ? 'live' : 'idle'}">${escapeHtml((e.model || 'ALL').toUpperCase())}</span>
                <span><strong>${escapeHtml(e.term)}</strong> <span class="we2-ops__item-meta">→</span> ${escapeHtml(e.spoken)}</span>
                <span class="we2-ops__item-actions">
                  <button type="button" class="we2-key we2-moss-key-xs" data-lex-edit-term="${escapeHtml(e.term)}" data-lex-edit-spoken="${escapeHtml(e.spoken)}" data-lex-edit-model="${escapeHtml(e.model || '')}">${localized('编辑', 'EDIT')}</button>
                  <button type="button" class="we2-key we2-moss-key-xs we2-key--ghost-danger" data-lex-del-term="${escapeHtml(e.term)}" data-lex-del-model="${escapeHtml(e.model || '')}">${localized('删除', 'DEL')}</button>
                </span>
              </div>`).join('') || `<span class="we2-field-hint">${localized('暂无自定义词条', 'No custom overrides')}</span>`}
          </div>
        </section>` : ''}
      </div>`;
  }

  function renderProvidersTab() {
    if (!isAdmin()) return `<p class="we2-field-hint">${localized('需要 CS 管理员权限。', 'CS admin required.')}</p>`;
    const list = Array.isArray(providersData?.providers) ? providersData.providers : [];
    const cur = list.find((p) => p.id === selectedProviderId) || list[0] || null;
    const hasKey = Boolean(cur?.has_key ?? cur?.has_api_key);
    const isHermes = cur?.id === 'hermes';
    const localModels = Array.isArray(providersData?.local_models) ? providersData.local_models : [];
    const modelList = Array.isArray(activeModelsData?.models) ? activeModelsData.models : [];
    const activeModelId = activeModelsData?.selected || api?.getState?.()?.model_id || '';
    const activePersonaId = String(api?.getState?.()?.personality_id || 'partner');
    const isEn = getLocale() === 'en';

    return `
      <div class="we2-moss-set-stack">
        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">01</span><span class="we2-section__title"><b>${localized('当前活跃推理核心 · HOT-SWAP', 'ACTIVE INFERENCE CORE')}</b><span>${escapeHtml(String(activeModelId || 'AUTO').toUpperCase())}</span></span><span class="we2-section__rule"></span>
            <button type="button" class="we2-key we2-moss-key-sm" id="we2-prov-refresh">${localized('刷新状态', 'REFRESH')}</button>
          </div>
          <div class="we2-model-card-grid" role="radiogroup" aria-label="选择推理核心">
            ${modelList.map((m) => {
              const id = String(m.id || m.model_id || '');
              const isLocal = id === 'local';
              const active = id === activeModelId;
              const avail = m.available !== false;
              return `
                <button type="button" class="we2-model-card" data-active-model-pick="${escapeHtml(id)}" aria-pressed="${String(active)}"${avail ? '' : ' disabled'}>
                  <span class="we2-model-card__head">
                    <span class="we2-model-card__name"><i class="we2-dot" data-state="${avail ? (active ? 'live' : 'ok') : 'idle'}"></i><strong>${escapeHtml(m.label || m.name || id)}</strong></span>
                    <span class="we2-tag" data-state="${isLocal ? 'ok' : 'live'}">${isLocal ? 'LOCAL' : 'CLOUD'}</span>
                  </span>
                  <small class="we2-model-card__id">${escapeHtml(m.model || id)}${!avail && m.reason ? ` · ${escapeHtml(m.reason)}` : ''}</small>
                </button>`;
            }).join('') || `<p class="we2-field-hint">${localized('正在读取推理核心列表…', 'Loading inference cores…')}</p>`}
          </div>
        </section>

        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">02</span><span class="we2-section__title"><b>${localized('MOSS 性格与语气预设', 'MOSS PERSONALITY & TONE')}</b><span>LIVE SYNC</span></span><span class="we2-section__rule"></span>
            <span class="we2-tag" data-state="live">${escapeHtml(activePersonaId.toUpperCase())}</span>
          </div>
          <div class="we2-persona-grid" role="radiogroup" aria-label="MOSS 性格预设">
            ${PERSONALITY_CARDS.map((p) => {
              const active = p.id === activePersonaId;
              return `
                <button type="button" class="we2-persona-card" data-persona-pick="${escapeHtml(p.id)}" aria-pressed="${String(active)}">
                  <span class="we2-persona-card__head">
                    <span class="we2-code-badge" data-tone="${active ? 'ueg' : 'idle'}">${escapeHtml(p.code)}</span>
                    <strong>${escapeHtml(isEn ? p.labelEn : p.labelZh)}</strong>
                  </span>
                  <p class="we2-persona-card__desc">${escapeHtml(isEn ? p.descEn : p.descZh)}</p>
                  <blockquote class="we2-persona-card__quote">${escapeHtml(isEn ? p.quoteEn : p.quoteZh)}</blockquote>
                </button>`;
            }).join('')}
          </div>
        </section>

        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">03</span><span class="we2-section__title"><b>${localized('云端服务商凭证与本地 GGUF', 'CLOUD PROVIDERS & LOCAL GGUF')}</b><span>ZERO SECRET LEAK</span></span><span class="we2-section__rule"></span></div>
          <div class="we2-seg-group we2-set-prov-bar" role="group" aria-label="模型服务商">
            ${list.map((p) => `<button type="button" data-prov-id="${escapeHtml(p.id)}" aria-pressed="${String(p.id === cur?.id)}"><span class="we2-dot" data-state="${p.available ? 'ok' : 'idle'}" aria-hidden="true"></span><span>${escapeHtml(p.label || p.id)}</span></button>`).join('')}
          </div>
          <label class="we2-toggle-pill">
            <input type="checkbox" id="we2-prov-cascade"${providersData?.local_cloud_cascade ? ' checked' : ''}>
            <span>${localized('本地小模型置信度不足或工具失败时自动级联云端核心 (local_cloud_cascade)', 'Enable local-cloud cascade fallback')}</span>
          </label>
          ${cur ? `
            <form class="we2-moss-set-stack" id="we2-prov-form">
              <div class="we2-moss-set-row">
                <span class="we2-label">${escapeHtml(cur.label || cur.id)} · ${localized('密钥凭证状态', 'CREDENTIAL STATUS')}</span>
                <span class="we2-tag" data-state="${hasKey ? 'ok' : cur.available ? 'live' : 'idle'}">${hasKey ? localized('密钥已保存', 'KEY SAVED') : cur.available ? localized('ENV 令牌已就绪', 'ENV ACTIVE') : localized('未配置密钥', 'NO KEY')}</span>
              </div>
              <div class="we2-moss-set-grid">
                <label class="we2-field-group">
                  <span>BASE URL</span>
                  <input class="we2-input" id="we2-prov-url" type="url" value="${escapeHtml(cur.base_url || '')}" placeholder="https://api.example.com/v1">
                </label>
                <label class="we2-field-group">
                  <span>MODEL ID</span>
                  <input class="we2-input" id="we2-prov-model" type="text" value="${escapeHtml(cur.model || '')}" placeholder="deepseek-chat">
                </label>
              </div>
              <label class="we2-field-group">
                <span>${localized('更新 API KEY（只写不回显 · 留空保持原密钥）', 'NEW API KEY (WRITE-ONLY · LEAVE BLANK TO KEEP)')}</span>
                <input class="we2-input" id="we2-prov-key" type="password" autocomplete="off" value="" placeholder="${hasKey ? localized('已保存密钥 · 仅更换时输入', 'Saved · enter only to replace') : localized('尚未设置 · 输入新密钥', 'Not set · enter key')}">
              </label>
              ${isHermes ? `<label class="we2-toggle-pill"><input type="checkbox" id="we2-prov-enabled"${cur.enabled ? ' checked' : ''}><span>${localized('启用 Hermes Agent 自治副脑桥接', 'Enable Hermes Bridge')}</span></label>` : ''}
              <div class="we2-keys">
                <button type="submit" class="we2-key" data-tone="primary">${localized('保存服务商配置', 'SAVE PROVIDER')}</button>
              </div>
            </form>` : `<p class="we2-field-hint">${localized('暂无可用服务商配置', 'No providers returned')}</p>`}
          ${localModels.length ? `<div class="we2-list">${localModels.map((m) => `<div class="we2-list__row" style="--cols: 1fr auto"><span>${escapeHtml(m.name || m.id || String(m))}</span><span class="we2-tag" data-state="ok">GGUF</span></div>`).join('')}</div>` : ''}
          ${providerMsg ? `<p class="we2-field-hint">${escapeHtml(providerMsg)}</p>` : ''}
        </section>
      </div>`;
  }

  function renderMediaTab() {
    if (!isAdmin()) return `<p class="we2-field-hint">${localized('需要 CS 管理员权限。', 'CS admin required.')}</p>`;
    const sources = Array.isArray(libraryData?.sources) ? libraryData.sources : [];
    const nav = onlineMusicCfg?.navidrome || {};
    const jam = onlineMusicCfg?.jamendo || {};
    const hasNavPw = Boolean(nav.has_password);
    const hasJamId = Boolean(jam.has_client_id);

    return `
      <div class="we2-moss-set-stack">
        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">01</span><span class="we2-section__title"><b>${localized('本地媒体库与索引扫描', 'LOCAL MEDIA LIBRARY')}</b><span>${sources.length} SOURCES</span></span><span class="we2-section__rule"></span>
            <button type="button" class="we2-key we2-moss-key-sm" id="we2-lib-scan-all">${localized('扫描全部目录', 'SCAN ALL')}</button>
          </div>
          <div class="we2-list">
            ${sources.map((s) => `
              <div class="we2-list__row" style="--cols: 1fr auto auto">
                <span><strong>${escapeHtml(s.label)}</strong> · <code class="we2-ops__item-meta">${escapeHtml(s.path)}</code>${s.checked ? ` <small class="we2-ops__item-meta">· ${escapeHtml(fmtShortDate(s.checked))}</small>` : ''}</span>
                <span class="we2-tag" data-state="${s.state === 'ready' ? 'ok' : 'idle'}">${escapeHtml(String(s.count ?? 0))} ${localized('首', 'TRACKS')}</span>
                <button type="button" class="we2-key we2-moss-key-xs" data-lib-scan="${escapeHtml(s.id)}">${localized('扫描', 'SCAN')}</button>
              </div>`).join('') || `<span class="we2-field-hint">${localized('暂无本地媒体目录', 'No local media folders')}</span>`}
          </div>
          <form class="we2-moss-lex-form" id="we2-lib-add-form">
            <select class="we2-select" id="we2-lib-kind"><option value="local">${localized('本机磁盘 LOCAL', 'LOCAL')}</option><option value="nas">${localized('NAS 共享', 'NAS')}</option></select>
            <input class="we2-input" id="we2-lib-label" type="text" placeholder="${localized('目录名称', 'Label')}" required>
            <input class="we2-input" id="we2-lib-path" type="text" placeholder="E:\\Music" required>
            <button type="submit" class="we2-key" data-tone="primary">${localized('添加目录', 'ADD')}</button>
          </form>
          ${libraryMsg ? `<p class="we2-field-hint">${escapeHtml(libraryMsg)}</p>` : ''}
        </section>

        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">02</span><span class="we2-section__title"><b>${localized('在线开源曲库与 Navidrome 私服', 'ONLINE MUSIC & NAVIDROME')}</b><span>FUSION</span></span><span class="we2-section__rule"></span>
            <span class="we2-tag" data-state="${hasNavPw ? 'ok' : 'idle'}">${hasNavPw ? localized('私服凭证已存', 'NAV KEY SAVED') : localized('私服未设密', 'NAV NO KEY')}</span>
            <button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" id="we2-om-browse">${localized('浏览曲库', 'BROWSE')}</button>
          </div>
          <form class="we2-moss-set-stack" id="we2-om-form">
            <div class="we2-toggle-grid-4">
              <label class="we2-toggle-pill"><input type="checkbox" id="we2-om-enabled"${onlineMusicCfg?.enabled !== false ? ' checked' : ''}><span>${localized('在线曲库总开关', 'Online Music')}</span></label>
              <label class="we2-toggle-pill"><input type="checkbox" id="we2-om-lrclib"${onlineMusicCfg?.lyrics_lrclib !== false ? ' checked' : ''}><span>${localized('LRCLIB 歌词同步', 'LRCLIB Lyrics')}</span></label>
              <label class="we2-toggle-pill"><input type="checkbox" id="we2-om-nav-en"${nav.enabled ? ' checked' : ''}><span>${localized('Navidrome 私服', 'Navidrome')}</span></label>
              <label class="we2-toggle-pill"><input type="checkbox" id="we2-om-audius"${onlineMusicCfg?.audius_enabled !== false ? ' checked' : ''}><span>Audius</span></label>
              <label class="we2-toggle-pill"><input type="checkbox" id="we2-om-archive"${onlineMusicCfg?.archive_enabled !== false ? ' checked' : ''}><span>Internet Archive</span></label>
              <label class="we2-toggle-pill"><input type="checkbox" id="we2-om-radio"${onlineMusicCfg?.radiobrowser_enabled !== false ? ' checked' : ''}><span>RadioBrowser</span></label>
              <label class="we2-toggle-pill"><input type="checkbox" id="we2-om-jam-en"${jam.enabled ? ' checked' : ''}><span>Jamendo</span></label>
              <label class="we2-toggle-pill"><input type="checkbox" id="we2-om-fallback"${onlineMusicCfg?.fallback_when_empty !== false ? ' checked' : ''}><span>${localized('本地无果自动兜底', 'Empty Fallback')}</span></label>
            </div>
            <div class="we2-moss-set-grid">
              <label class="we2-field-group"><span>NAVIDROME URL</span><input class="we2-input" id="we2-om-nav-url" type="text" value="${escapeHtml(nav.url || '')}" placeholder="http://127.0.0.1:4533"></label>
              <label class="we2-field-group"><span>${localized('私服账号 · USERNAME', 'USERNAME')}</span><input class="we2-input" id="we2-om-nav-user" type="text" value="${escapeHtml(nav.username || '')}"></label>
              <label class="we2-field-group">
                <span class="we2-field-group__row"><em>${localized('私服密码 · PASSWORD', 'PASSWORD')}</em><b class="we2-tag" data-state="${hasNavPw ? 'ok' : 'idle'}">${hasNavPw ? localized('已保存', 'SAVED') : localized('未配置', 'UNSET')}</b></span>
                <input class="we2-input" id="we2-om-nav-pass" type="password" value="" placeholder="${hasNavPw ? localized('留空保持原密码', 'Leave blank to keep') : localized('输入私服密码', 'Enter password')}">
              </label>
              <label class="we2-field-group">
                <span class="we2-field-group__row"><em>JAMENDO CLIENT ID</em><b class="we2-tag" data-state="${hasJamId ? 'ok' : 'idle'}">${hasJamId ? localized('已保存', 'SAVED') : localized('未配置', 'UNSET')}</b></span>
                <input class="we2-input" id="we2-om-jam-id" type="password" value="" placeholder="${hasJamId ? localized('留空保持原 ID', 'Leave blank to keep') : localized('可选 client_id', 'Optional client_id')}">
              </label>
            </div>
            <div class="we2-keys">
              <button type="submit" class="we2-key" data-tone="primary">${localized('保存曲库配置', 'SAVE')}</button>
              <button type="button" class="we2-key" data-tone="ueg" id="we2-om-ping-nav">${localized('探测 Navidrome', 'PING NAVIDROME')}</button>
              <button type="button" class="we2-key" id="we2-om-ping-pub">${localized('探测公共开源源', 'PING PUBLIC')}</button>
            </div>
          </form>
          ${onlineMusicMsg ? `<p class="we2-field-hint">${escapeHtml(onlineMusicMsg)}</p>` : ''}
          ${onlineBrowseItems.length ? `<div class="we2-list">${onlineBrowseItems.slice(0, 12).map((item, idx) => `<div class="we2-list__row" style="--cols: 1fr auto"><span>${escapeHtml(item.title || item.name || 'Track')}</span><button type="button" class="we2-key we2-moss-key-xs" data-om-play="${idx}">${localized('播放', 'PLAY')}</button></div>`).join('')}</div>` : ''}
        </section>

        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="signal"><span class="we2-section__idx">03</span><span class="we2-section__title"><b>${localized('Bilibili 视频直投检视舱', 'BILIBILI OPTICAL CAST')}</b><span>VIDEO</span></span><span class="we2-section__rule"></span></div>
          <form class="we2-ops__form-row" id="we2-bili-form">
            <input class="we2-input" id="we2-bili-q" type="search" value="${escapeHtml(bilibiliQuery)}" placeholder="${localized('搜索 B 站视频标题或 BV 号，一键投入光学检视舱播放…', 'Search Bilibili title or BVID…')}">
            <button type="submit" class="we2-key" data-tone="ueg">${localized('检索', 'SEARCH')}</button>
          </form>
          <div class="we2-list">
            ${bilibiliResults.map((v, idx) => `
              <div class="we2-list__row" style="--cols: 1fr auto">
                <span><strong>${escapeHtml(v.title || v.bvid)}</strong> · <small class="we2-ops__item-meta">${escapeHtml(v.author || '')} · ${escapeHtml(v.bvid || '')}</small></span>
                <button type="button" class="we2-key we2-moss-key-xs" data-tone="ueg" data-bili-play="${idx}">${localized('播入检视舱', 'PLAY')}</button>
              </div>`).join('') || `<span class="we2-field-hint">${localized('输入关键词检索可直投视频（自动校验受信任 BV 地址）', 'Enter query to search Bilibili videos')}</span>`}
          </div>
        </section>
      </div>`;
  }

  function renderGeoTab() {
    const isEn = getLocale() === 'en';
    const cur = geoWeather?.current || {};
    const activeCityName = manualCity
      ? (isEn ? (manualCity.en || manualCity.name) : shortCityLabel(manualCity))
      : (geoInfo?.city || geoWeather?.city || localized('自动定位', 'Auto IP'));
    const curTempVal = cur.temperature ?? geoWeather?.temperature_c ?? geoWeather?.temperature;
    const curCond = wmoCondition(cur.code ?? geoWeather?.code, cur.condition ?? geoWeather?.condition, isEn);
    const curFeels = cur.apparent_temperature;
    const curHum = cur.humidity ?? geoWeather?.humidity;
    const curWind = [cur.wind_dir, cur.wind_power].filter(Boolean).join(' ') || (Number.isFinite(Number(cur.wind_speed)) ? `${Math.round(Number(cur.wind_speed))} km/h` : '');
    const curAqi = cur.aqi ?? geoWeather?.aqi;
    const curAqiText = cur.aqi_text ?? geoWeather?.aqi_text ?? '';
    const lat = manualCity?.lat ?? geoInfo?.latitude ?? geoWeather?.latitude;
    const lon = manualCity?.lon ?? geoInfo?.longitude ?? geoWeather?.longitude;
    const days = Array.isArray(geoWeather?.days) ? geoWeather.days.slice(0, 3) : [];

    const q = cityQuery.trim().toLowerCase();
    const searchHits = q
      ? cityCatalog.filter((c) => `${c.name} ${c.en} ${c.province} ${c.city} ${c.district} ${c.region}`.toLowerCase().includes(q)).slice(0, 36)
      : [];

    const regions = geoScope === 'intl' ? regionCatalog.intlRegions : regionCatalog.cnRegions;
    let activeRegionObj = regions.find((r) => r.key === activeRegionKey) || regions[0] || null;
    if (activeRegionObj) activeRegionKey = activeRegionObj.key;

    return `
      <div class="we2-moss-set-stack">
        <!-- Hero Meteorological & Coordinate Lock Card -->
        <section class="we2-geo-hero">
          <div class="we2-geo-hero__left">
            <div class="we2-geo-hero__icon">${weatherIconSvg(cur.code ?? geoWeather?.code, curCond, 36)}</div>
            <div class="we2-geo-hero__info">
              <div class="we2-geo-hero__title">
                <strong>${escapeHtml(activeCityName)}</strong>
                <span class="we2-tag" data-state="${manualCity ? 'ok' : 'live'}">${manualCity ? localized('手动锁定 · MANUAL', 'MANUAL LOCK') : localized('自动定位 · AUTO IP', 'AUTO IP')}</span>
                ${curAqi != null ? `<span class="we2-tag" data-state="${Number(curAqi) <= 100 ? 'ok' : 'warn'}">AQI ${escapeHtml(String(curAqi))}${curAqiText ? ` ${escapeHtml(curAqiText)}` : ''}</span>` : ''}
              </div>
              <div class="we2-geo-hero__sub">
                <span>${escapeHtml(formatCoord(lat, lon))}</span>
                <span>·</span>
                <span>${escapeHtml(curCond)}</span>
                ${Number.isFinite(Number(curFeels)) ? `<span>· ${localized('体感', 'FL')} ${Number(curFeels).toFixed(1)}°C</span>` : ''}
                ${Number.isFinite(Number(curHum)) ? `<span>· ${localized('湿度', 'RH')} ${Math.round(Number(curHum))}%</span>` : ''}
                ${curWind ? `<span>· ${escapeHtml(curWind)}</span>` : ''}
              </div>
            </div>
          </div>
          <div class="we2-geo-hero__right">
            <strong class="we2-geo-hero__temp">${curTempVal != null && Number.isFinite(Number(curTempVal)) ? `${Number(curTempVal).toFixed(1)}<small>°C</small>` : '--'}</strong>
            <div class="we2-keys">
              <button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" id="we2-geo-forecast">${localized('完整气象详报', 'FULL FORECAST')}</button>
              <button type="button" class="we2-key we2-moss-key-sm" id="we2-geo-auto">${localized('恢复自动定位', 'AUTO IP')}</button>
            </div>
          </div>
        </section>

        <!-- Interactive Natural Earth Vector+Dot-Matrix Map + Right 3-Day Forecast Column -->
        <section class="we2-geo-map-block">
          <div class="we2-geo-map-head">
            <div class="we2-seg-group" role="group" aria-label="点阵地图视角">
              <button type="button" data-geo-mapview="china" aria-pressed="${String(geoMapView === 'china')}">${localized('中国全境', 'CHINA')}</button>
              <button type="button" data-geo-mapview="global" aria-pressed="${String(geoMapView === 'global')}">${localized('全球视野', 'GLOBAL')}</button>
            </div>
            <span class="we2-geo-map-hover" id="we2-geo-map-hover">${localized('悬停读取经纬度与测距 · 点击地图直接锁定最近站点', 'Hover for coords & range · Click map to lock nearest station')}</span>
          </div>
          <div class="we2-geo-map-stage">
            <canvas class="we2-geo-canvas" id="we2-geo-canvas" height="242"></canvas>
            <div class="we2-geo-side-days">
              <div class="we2-geo-side-days__head">
                <span class="we2-label">${localized('多日气象速览', '3-DAY OUTLOOK')}</span>
                <span class="we2-ops__item-meta">${escapeHtml(geoWeather?.authority || 'NMC')}</span>
              </div>
              ${days.length ? days.map((d, idx) => {
                const dCond = wmoCondition(d.code, d.condition || d.text, isEn);
                const lo = Number(d.temperature_min);
                const hi = Number(d.temperature_max);
                const pop = Number(d.precipitation_probability);
                return `
                  <div class="we2-geo-mini-day">
                    ${weatherIconSvg(d.code, dCond, 18)}
                    <div class="we2-geo-mini-day__mid">
                      <span class="we2-geo-mini-day__date">${idx === 0 ? localized('今天', 'TODAY') : idx === 1 ? localized('明天', 'TMRW') : escapeHtml(String(d.date || '').slice(5))} · ${escapeHtml(dCond)}</span>
                      <small>${Number.isFinite(pop) ? `${localized('降水', 'POP')} ${Math.round(pop)}%` : localized('趋势平稳', 'STEADY')}</small>
                    </div>
                    <strong class="we2-geo-mini-day__temp">${Number.isFinite(lo) ? `${Math.round(lo)}°` : '--'}~${Number.isFinite(hi) ? `${Math.round(hi)}°` : '--'}</strong>
                  </div>`;
              }).join('') : `<span class="we2-field-hint">${localized('暂无多日预报数据', 'No daily forecast')}</span>`}
            </div>
          </div>
        </section>

        <!-- Full-Catalog Instant Search + Cascading 34-Province -> City Selector -->
        <section class="we2-moss-set-block">
          <div class="we2-ops__form-row">
            <input class="we2-input" id="we2-geo-search" type="search" value="${escapeHtml(cityQuery)}" placeholder="${localized('快速检索全国 3000+ 省/市/区县或国际城市（如 郑州、海淀、Tokyo、Paris）…', 'Search 3,000+ cities, districts, or global stations…')}">
            <div class="we2-seg-group" role="tablist">
              <button type="button" data-geo-scope="cn" aria-pressed="${String(geoScope === 'cn')}">${localized('中国 34 省级行政区', 'CHINA 34')}</button>
              <button type="button" data-geo-scope="intl" aria-pressed="${String(geoScope === 'intl')}">${localized('国际主要城市', 'GLOBAL')}</button>
            </div>
          </div>

          ${q ? `
            <div class="we2-geo-search-list">
              ${searchHits.map((c) => `
                <button type="button" class="we2-geo-station-row" data-geo-pick="${escapeHtml(c.id)}" aria-pressed="${String(manualCity?.id === c.id)}">
                  <strong>${escapeHtml(isEn ? (c.en || c.name) : c.name)}</strong>
                  <small>${escapeHtml([c.province, c.city].filter(Boolean).join(' · ') || c.region)}</small>
                  <span>${escapeHtml(formatCoord(c.lat, c.lon))}</span>
                </button>`).join('') || `<span class="we2-field-hint">${localized('未匹配到相关站点，请尝试更换关键词', 'No station matched your search')}</span>`}
            </div>
          ` : `
            <div class="we2-geo-cascade">
              <div class="we2-geo-cascade__head">
                <span class="we2-label">${geoScope === 'cn' ? localized('01 · 选择省 / 直辖市 / 自治区', '01 · SELECT PROVINCE / REGION') : localized('01 · 选择国际区域', '01 · SELECT GLOBAL REGION')}</span>
                <span class="we2-ops__item-meta">${regions.length} ${localized('个分区', 'REGIONS')}</span>
              </div>
              <div class="we2-geo-prov-grid" role="radiogroup">
                ${regions.map((r) => `
                  <button type="button" class="we2-geo-cell" data-geo-region="${escapeHtml(r.key)}" aria-pressed="${String(r.key === activeRegionKey)}">${escapeHtml(r.short)}</button>`).join('')}
              </div>

              ${activeRegionObj ? `
                <div class="we2-geo-cascade__head">
                  <span class="we2-label">02 · ${escapeHtml(activeRegionObj.key)}</span>
                  <span class="we2-ops__item-meta">${activeRegionObj.count} ${localized('个主要站点（区县可直接在上方搜索）', 'STATIONS')}</span>
                </div>
                <div class="we2-geo-city-grid" role="radiogroup">
                  ${activeRegionObj.cities.map((c) => `
                    <button type="button" class="we2-geo-city-btn" data-geo-pick="${escapeHtml(c.id)}" aria-pressed="${String(manualCity?.id === c.id)}" title="${escapeHtml(`${c.name} · ${formatCoord(c.lat, c.lon)}`)}">
                      <span>${escapeHtml(isEn ? (c.en || c.name) : shortCityLabel(c))}</span>
                    </button>`).join('')}
                </div>` : ''}
            </div>
          `}
        </section>
      </div>`;
  }

  function renderBadgeTab() {
    const admin = isAdmin();
    const barcodeStr = computeBarcodeCode(badgeCfg);
    const greeting = buildBadgeGreeting(badgeCfg);
    const hasAdminPass = Boolean(authGateCfg?.has_admin_pass);

    return `
      <div class="we2-moss-set-stack">
        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">01</span><span class="we2-section__title"><b>${localized('BSC · IQC 人员通行工牌与一寸照工作室', 'BSC · IQC ACCESS BADGE STUDIO')}</b><span>DUAL CARD</span></span><span class="we2-section__rule"></span>
            <button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" id="we2-badge-open-full">${localized('双面实体弹窗', 'FULL DUAL CARD')}</button>
            <button type="button" class="we2-key we2-moss-key-sm" id="we2-badge-flip">${badgeFace === 'identity' ? localized('切换背面', 'FLIP BACK') : localized('切换正面', 'FLIP FRONT')}</button>
          </div>

          <div class="we2-badge-preview-bar">
            <div class="we2-id-frame we2-id-frame--studio">${renderCredentialCardHtml(badgeCfg, badgeFace)}</div>
            <div class="we2-badge-portrait-box">
              ${renderPortraitHtml(badgeCfg, { compact: false, scanReveal: false })}
              <div class="we2-badge-portrait-tools">
                <label class="we2-key we2-moss-key-sm" data-tone="ueg">${localized('上传一寸照', 'UPLOAD PHOTO')}<input type="file" id="we2-bg-photo-file" accept="image/*" hidden></label>
                <button type="button" class="we2-key we2-moss-key-sm" id="we2-bg-photo-clear">${localized('清除', 'CLEAR')}</button>
              </div>
              <label class="we2-toggle-pill we2-toggle-pill--sm">
                <input type="checkbox" id="we2-bg-archive-tone"${badgeCfg.photoArchiveTone ? ' checked' : ''}>
                <span>${localized('档案冷调滤镜', 'Archive Tone')}</span>
              </label>
              <span class="we2-ops__item-meta">${escapeHtml(barcodeStr)}</span>
            </div>
          </div>

          <div class="we2-moss-set-grid">
            <label class="we2-field-group"><span>${localized('姓名 · NAME', 'NAME')}</span><input class="we2-input" id="we2-bg-name" type="text" value="${escapeHtml(badgeCfg.name)}"></label>
            <label class="we2-field-group"><span>${localized('拼音 / 拉丁码 · LATIN', 'LATIN')}</span><input class="we2-input" id="we2-bg-latin" type="text" value="${escapeHtml(badgeCfg.latin)}"></label>
            <label class="we2-field-group"><span>${localized('人员编号 · ID CODE', 'ID CODE')}</span><input class="we2-input" id="we2-bg-id" type="text" value="${escapeHtml(badgeCfg.idCode)}"></label>
            <label class="we2-field-group"><span>${localized('流水序列号 · SERIAL', 'SERIAL')}</span><input class="we2-input" id="we2-bg-serial" type="text" value="${escapeHtml(badgeCfg.serial)}"></label>
            <label class="we2-field-group"><span>${localized('密级权限 · CLEARANCE', 'CLEARANCE')}</span><select class="we2-select" id="we2-bg-clearance"><option value="CS"${badgeCfg.clearance === 'CS' ? ' selected' : ''}>CS · SUPREME ADMIN</option><option value="C"${badgeCfg.clearance === 'C' ? ' selected' : ''}>C · OPERATOR</option></select></label>
            <label class="we2-field-group"><span>${localized('职务 / 职称 · ROLE', 'ROLE')}</span><input class="we2-input" id="we2-bg-role" type="text" value="${escapeHtml(badgeCfg.role)}"></label>
          </div>
          <div class="we2-moss-set-grid">
            <label class="we2-field-group"><span>${localized('所属实验室 / 部门', 'DEPARTMENT')}</span><input class="we2-input" id="we2-bg-dept" type="text" value="${escapeHtml(badgeCfg.dept)}"></label>
            <label class="we2-field-group"><span>${localized('自定义条形码内容（留空按编号自动生成）', 'CUSTOM BARCODE (OPTIONAL)')}</span><input class="we2-input" id="we2-bg-barcode" type="text" value="${escapeHtml(badgeCfg.customBarcode || '')}" placeholder="${escapeHtml(barcodeStr)}"></label>
          </div>
          <label class="we2-field-group"><span>${localized('自定义播报问候语（支持 {name} / {role} / {id} / {clearance}）', 'CUSTOM GREETING')}</span><input class="we2-input" id="we2-bg-greeting" type="text" value="${escapeHtml(badgeCfg.customGreeting || '')}" placeholder="${escapeHtml(greeting)}"></label>
          <div class="we2-keys">
            <button type="button" class="we2-key" data-tone="primary" id="we2-bg-save">${localized('保存工牌档案', 'SAVE BADGE')}</button>
            <button type="button" class="we2-key" data-tone="ueg" id="we2-bg-speak">${localized('试听核验问候语', 'SPEAK GREETING')}</button>
          </div>
        </section>

        ${admin ? `
        <section class="we2-moss-set-block" data-cs-only="true">
          <div class="we2-section" data-tone="alert"><span class="we2-section__idx">02</span><span class="we2-section__title"><b>${localized('授权码名册与门禁策略', 'AUTH USERS & GATE POLICY')}</b><span>CS ADMIN</span></span><span class="we2-section__rule"></span>
            <button type="button" class="we2-key we2-moss-key-sm" id="we2-auth-switch-now">${localized('切换当前授权码', 'SWITCH CODE')}</button>
          </div>
          <form class="we2-moss-set-stack" id="we2-auth-cfg-form">
            <div class="we2-moss-set-grid">
              <label class="we2-toggle-pill"><input type="checkbox" id="we2-ac-enabled"${authGateCfg?.enabled !== false ? ' checked' : ''}><span>${localized('开启 4 位授权码身份门禁', 'Enable 4-Char Auth Gate')}</span></label>
              <label class="we2-toggle-pill"><input type="checkbox" id="we2-ac-lan"${authGateCfg?.lan_cs_local_only ? ' checked' : ''}><span>${localized('局域网下 CS 仅限本机登录', 'LAN CS local-only')}</span></label>
              <label class="we2-field-group">
                <span>${localized('门禁生效范围 · SCOPE', 'SCOPE')}</span>
                <select class="we2-select" id="we2-ac-scope">
                  <option value="lan"${authGateCfg?.scope !== 'all' ? ' selected' : ''}>${localized('仅局域网访问验证（本机自动 CS）', 'LAN ONLY (LOCAL AUTO CS)')}</option>
                  <option value="all"${authGateCfg?.scope === 'all' ? ' selected' : ''}>${localized('全部接入均需验证（含本机）', 'ALL ACCESS')}</option>
                </select>
              </label>
              <label class="we2-field-group">
                <span class="we2-field-group__row"><em>${localized('CS 管理员口令', 'ADMIN PASSWORD')}</em><b class="we2-tag" data-state="${hasAdminPass ? 'ok' : 'idle'}">${hasAdminPass ? localized('已设置', 'SET') : localized('未设置', 'UNSET')}</b></span>
                <input class="we2-input" id="we2-ac-pass" type="password" value="" placeholder="${localized('留空保持原口令不变', 'Leave blank to keep')}">
              </label>
            </div>
            <div class="we2-keys"><button type="submit" class="we2-key" data-tone="primary">${localized('保存门禁策略', 'SAVE GATE CONFIG')}</button></div>
          </form>
          <form class="we2-moss-lex-form" id="we2-auth-add-form">
            <input class="we2-input" id="we2-au-code" type="text" maxlength="4" minlength="4" placeholder="${localized('4位授权码 (如 OP01)', '4-char code')}" required>
            <input class="we2-input" id="we2-au-label" type="text" placeholder="${localized('操作员备注名称（选填）', 'Operator Label')}">
            <button type="submit" class="we2-key" data-tone="ueg">${localized('登记 / 更新授权码', 'ADD / UPDATE')}</button>
          </form>
          <div class="we2-list">
            ${authUsers.map((u) => {
              const isRoot = u.code === 'MOSS' || u.role === 'CS';
              const lastSeen = fmtShortDate(u.last_seen_at);
              return `
              <div class="we2-list__row" style="--cols: auto 1fr auto">
                <span class="we2-code-badge" data-tone="${isRoot ? 'alert' : 'ueg'}">${escapeHtml(u.code)}</span>
                <span>
                  <strong>${escapeHtml(u.label || (isRoot ? '最高管理员' : 'C 级操作员'))}</strong>
                  <span class="we2-tag" data-state="${isRoot ? 'crit' : 'live'}">${escapeHtml(u.role || 'C')}</span>
                  ${u.disabled ? `<span class="we2-tag" data-state="warn">${localized('已停用', 'DISABLED')}</span>` : ''}
                  <small class="we2-ops__item-meta"> · ${localized('配置', 'PREFS')} ${escapeHtml(String(u.pref_count ?? 0))}${lastSeen ? ` · ${localized('最近活跃', 'SEEN')} ${escapeHtml(lastSeen)}` : ''}</small>
                </span>
                ${u.code !== 'MOSS' ? `
                  <span class="we2-ops__item-actions">
                    <button type="button" class="we2-key we2-moss-key-xs" data-au-toggle="${escapeHtml(u.code)}" data-au-label="${escapeHtml(u.label || '')}" data-au-disabled="${String(Boolean(u.disabled))}">${u.disabled ? localized('启用', 'ENABLE') : localized('停用', 'DISABLE')}</button>
                    <button type="button" class="we2-key we2-moss-key-xs we2-key--ghost-danger" data-au-del="${escapeHtml(u.code)}">${localized('删除', 'DEL')}</button>
                  </span>` : '<span class="we2-tag" data-state="ok">ROOT</span>'}
              </div>`;
            }).join('')}
          </div>
          ${badgeMsg ? `<p class="we2-field-hint">${escapeHtml(badgeMsg)}</p>` : ''}
        </section>` : ''}
      </div>`;
  }

  function renderSystemTab() {
    const isTauri = Boolean(typeof window !== 'undefined' && window.__TAURI_INTERNALS__?.invoke);
    const notifPerm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
    const isSim = api?.getMode?.() === 'simulated';
    const dev = api?.getDevice?.() || {};
    const cpu = Number.isFinite(Number(dev.cpu_percent)) ? `${Math.round(Number(dev.cpu_percent))}%` : '--';
    const gpuObj = dev.gpu || {};
    const gpu = Number.isFinite(Number(gpuObj.percent)) ? `${Math.round(Number(gpuObj.percent))}%` : '--';
    const vramUsedMib = Number.isFinite(gpuObj.vram_used_mib) ? gpuObj.vram_used_mib : (Number.isFinite(gpuObj.memory_used_mb) ? gpuObj.memory_used_mb : null);
    const vramTotalMib = Number.isFinite(gpuObj.vram_total_mib) ? gpuObj.vram_total_mib : (Number.isFinite(gpuObj.memory_total_mb) ? gpuObj.memory_total_mb : null);
    const vramFreeMib = Number.isFinite(gpuObj.free_vram_mib)
      ? gpuObj.free_vram_mib
      : (Number.isFinite(gpuObj.vram_free_mb) ? gpuObj.vram_free_mb
        : (Number.isFinite(vramTotalMib) && Number.isFinite(vramUsedMib) ? Math.max(0, vramTotalMib - vramUsedMib) : null));
    const vramFree = Number.isFinite(vramFreeMib) ? `${(vramFreeMib / 1024).toFixed(1)}G` : '--';
    const ramFree = Number.isFinite(Number(dev.memory?.available)) ? `${(Number(dev.memory.available) / (1024 ** 3)).toFixed(1)}G` : '--';
    const rScore = readinessCache?.score != null ? `${readinessCache.ready_count}/${readinessCache.total_count} · ${readinessCache.score}%` : '7/7 · READY';

    return `
      <div class="we2-moss-set-stack">
        <!-- 00 Live Host & Subsystem Diagnostics -->
        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">01</span><span class="we2-section__title"><b>${localized('550W 主机遥测与全系统就绪诊断', '550W HOST & READINESS DIAGNOSTICS')}</b><span>${isSim ? 'SIMULATED' : 'LIVE LINK'}</span></span><span class="we2-section__rule"></span>
            <span class="we2-tag" data-state="ok">${escapeHtml(rScore)}</span>
          </div>
          <div class="we2-sys-kpi-grid">
            <div class="we2-sys-kpi"><span>CPU LOAD</span><strong>${escapeHtml(cpu)}</strong><small>${dev.cpu?.temperature_c != null ? `${Math.round(Number(dev.cpu.temperature_c))}°C` : 'NOMINAL'}</small></div>
            <div class="we2-sys-kpi"><span>GPU LOAD</span><strong>${escapeHtml(gpu)}</strong><small>${dev.gpu?.temperature_c != null ? `${Math.round(Number(dev.gpu.temperature_c))}°C` : 'RTX 3070 Ti'}</small></div>
            <div class="we2-sys-kpi"><span>VRAM FREE</span><strong>${escapeHtml(vramFree)}</strong><small>8 GiB 互斥上限</small></div>
            <div class="we2-sys-kpi"><span>RAM FREE</span><strong>${escapeHtml(ramFree)}</strong><small>${isSim ? 'SIM MODE' : 'LIVE BACKEND'}</small></div>
          </div>
          <div class="we2-keys">
            <a class="we2-key we2-moss-key-sm" data-tone="ueg" href="${escapeHtml(themeStore?.getWallHref?.() || './wall.html')}">${localized('打开 16:9 态势大屏', 'OPEN 16:9 WALL')}</a>
            ${isAdmin() ? `<button type="button" class="we2-key we2-moss-key-sm" id="we2-sys-open-brain">${localized('打开 550W 大脑中枢', 'OPEN BRAIN HUB')}</button>` : ''}
            <button type="button" class="we2-key we2-moss-key-sm" id="we2-sys-replay-open">${localized('重播 550W 开机影像', 'REPLAY OPENING')}</button>
            <a class="we2-key we2-moss-key-sm" href="/?theme=we1">${localized('切回 WE1 经典版', 'SWITCH TO WE1')}</a>
          </div>
        </section>

        <!-- 02 & 03 Side-by-Side: Tauri Desktop Bridge + WebPush -->
        <div class="we2-moss-set-grid">
          <section class="we2-moss-set-block">
            <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">02</span><span class="we2-section__title"><b>${localized('Tauri v2 原生桌面桥接', 'TAURI V2 DESKTOP')}</b><span>${isTauri ? 'NATIVE' : 'BROWSER'}</span></span><span class="we2-section__rule"></span></div>
            <p class="we2-field-hint">${isTauri ? localized('已挂载 Tauri v2 原生窗口与系统托盘通道。', 'Tauri v2 IPC active.') : localized('当前运行于浏览器模式；桌面端打包运行后自动激活窗口控制与系统托盘。', 'Running in browser mode; desktop controls activate automatically in Tauri shell.')}</p>
            <div class="we2-keys">
              <button type="button" class="we2-key we2-moss-key-sm" data-tauri-act="toggle_maximize"${isTauri ? '' : ' disabled'}>${localized('最大化/还原', 'MAXIMIZE')}</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-tauri-act="minimize"${isTauri ? '' : ' disabled'}>${localized('最小化', 'MINIMIZE')}</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-tauri-act="hide_to_tray"${isTauri ? '' : ' disabled'}>${localized('托盘隐藏', 'TRAY')}</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-tauri-act="reload"${isTauri ? '' : ' disabled'}>${localized('重载', 'RELOAD')}</button>
            </div>
          </section>

          <section class="we2-moss-set-block">
            <div class="we2-section" data-tone="ueg"><span class="we2-section__idx">03</span><span class="we2-section__title"><b>${localized('WebPush 后台主动推送', 'WEBPUSH ALERTS')}</b><span>${escapeHtml(String(notifPerm).toUpperCase())}</span></span><span class="we2-section__rule"></span></div>
            <p class="we2-field-hint">${localized('订阅后，550W 脉搏巡检、日程提醒与高热告警可在浏览器后台直达系统通知栏。', 'Receive 550W proactive alerts and reminders even when tab is backgrounded.')}</p>
            <div class="we2-keys">
              <button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" id="we2-push-sub">${localized('订阅后台推送', 'SUBSCRIBE')}</button>
              <button type="button" class="we2-key we2-moss-key-sm" id="we2-push-unsub">${localized('取消订阅', 'UNSUBSCRIBE')}</button>
            </div>
            ${sysMsg ? `<p class="we2-field-hint">${escapeHtml(sysMsg)}</p>` : ''}
          </section>
        </div>

        <!-- 04 SIM Drill Beat Matrix -->
        <section class="we2-moss-set-block">
          <div class="we2-section" data-tone="signal"><span class="we2-section__idx">04</span><span class="we2-section__title"><b>${localized('SIM 离线演练与 6 工况节拍矩阵', 'SIMULATION DRILL MATRIX')}</b><span>${isSim ? 'SIMULATED' : 'LIVE'}</span></span><span class="we2-section__rule"></span>
            <button type="button" class="we2-key we2-moss-key-sm" id="we2-sys-sim-toggle" aria-pressed="${String(isSim)}">${isSim ? localized('切回 LIVE 后端', 'SWITCH TO LIVE') : localized('切入 SIM 演练', 'ENTER SIM DRILL')}</button>
          </div>
          <div class="we2-sim-beat-grid">
            ${SIM_BEATS.map((b) => `
              <button type="button" class="we2-sim-beat-card" data-sys-beat="${b.id}">
                <span class="we2-sim-beat-card__top">
                  <strong>${escapeHtml(localized(b.labelZh, b.labelEn))}</strong>
                  <span class="we2-tag" data-state="${b.state}">${escapeHtml(b.labelEn)}</span>
                </span>
                <small>${escapeHtml(b.desc)}</small>
              </button>`).join('')}
          </div>
        </section>
      </div>`;
  }

  function bindTabEvents() {
    if (!mountEl) return;

    // Display tab
    mountEl.querySelectorAll('[data-tab-scene]').forEach((btn) => {
      btn.addEventListener('click', () => {
        themeStore?.setScene?.(btn.dataset.tabScene);
        render();
      });
    });
    mountEl.querySelectorAll('[data-tab-theme-we1]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (typeof themeStore?.switchToWe1 === 'function') themeStore.switchToWe1({ preserveSettings: true });
        else window.location.href = '/?theme=we1';
      });
    });
    mountEl.querySelectorAll('[data-tab-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextId = themeStore?.setLayout?.(btn.dataset.tabLayout);
        const meta = (themeStore?.LAYOUTS || []).find((l) => l.id === nextId);
        if (meta) toast(`已切换皮肤：${meta.label}（刷新后默认保持）`, 'focus');
        render();
      });
    });
    mountEl.querySelectorAll('[data-tab-locale]').forEach((btn) => {
      btn.addEventListener('click', () => {
        setLocale(btn.dataset.tabLocale);
        onAction?.({ type: 'locale-changed', locale: getLocale() });
        render();
      });
    });
    mountEl.querySelectorAll('[data-tab-reveal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.tabReveal;
        try { localStorage.setItem(REVEAL_KEY, mode); } catch { /* ignore */ }
        stage?.setRevealMode?.(mode);
        toast(`3D 显影模式已切换：${mode.toUpperCase()}`, 'focus');
        render();
      });
    });
    mountEl.querySelectorAll('[data-tab-motion]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = setUiMotionMode(btn.dataset.tabMotion);
        const label = next === 'full' ? localized('全开（五层电影动效）', 'FULL (5-Layer FUI FX)') : next === 'minimal' ? localized('精简', 'LITE') : localized('关闭', 'OFF');
        toast(`${localized('界面入场动效', 'UI Motion')}: ${label}`, 'focus');
        if (next !== 'off') onAction?.({ type: 'replay-motion' });
        render();
      });
    });
    mountEl.querySelectorAll('[data-oled-pick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.oledPick;
        try { localStorage.setItem(OLED_KEY, preset); } catch { /* ignore */ }
        stage?.setOledPreset?.(preset);
        toast(`550W H50 点阵配色已切换：${preset.toUpperCase()}`, 'ok');
        render();
      });
    });
    mountEl.querySelectorAll('[data-tab-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.dataset.tabAction;
        if (act === 'toggle-rail') {
          let next = true;
          try { next = localStorage.getItem(RAIL_HIDDEN_KEY) !== 'true'; localStorage.setItem(RAIL_HIDDEN_KEY, String(next)); } catch { /* ignore */ }
          stage?.setRailHidden?.(next);
          render();
          return;
        }
        if (act === 'toggle-gesture') {
          controlState.gestures = !controlState.gestures;
          stage?.setGestureEnabled?.(controlState.gestures);
          render();
          return;
        }
        onAction?.({ type: act });
      });
    });

    // Voice tab
    mountEl.querySelector('#we2-v-dev-refresh')?.addEventListener('click', () => { void loadTabData('voice'); });
    mountEl.querySelector('#we2-v-mic-select')?.addEventListener('change', (ev) => {
      voiceDuplex?.setSelectedMicId?.(ev.target.value);
      audioDevices.selectedMic = ev.target.value;
      toast(localized('已更新麦克风输入设备', 'Microphone updated'), 'ok');
    });
    mountEl.querySelector('#we2-v-spk-select')?.addEventListener('change', (ev) => {
      voiceDuplex?.setSelectedSpeakerId?.(ev.target.value);
      audioDevices.selectedSpeaker = ev.target.value;
      toast(localized('已切换音频输出设备 (setSinkId)', 'Speaker sink updated'), 'ok');
    });
    const spatialInput = mountEl.querySelector('#we2-v-spatial');
    const spatialValEl = mountEl.querySelector('#we2-v-spatial-val');
    const applyVoiceSpatial = (nextRaw, rerender = false) => {
      const n = Number(nextRaw);
      voiceSpatialPct = Number.isFinite(n) ? Math.max(0, Math.min(150, Math.round(n / 5) * 5)) : 100;
      if (spatialValEl) spatialValEl.textContent = `${voiceSpatialPct}%`;
      if (spatialInput) spatialInput.value = String(voiceSpatialPct);
      try {
        localStorage.setItem(SPATIAL_KEY, String(voiceSpatialPct));
        localStorage.setItem(LEGACY_SPATIAL_KEY, String(voiceSpatialPct));
      } catch { /* ignore */ }
      window.dispatchEvent(new CustomEvent('moss-speech-space-changed', { detail: { room_amount: voiceSpatialPct } }));
      if (rerender) render();
    };
    spatialInput?.addEventListener('input', (ev) => applyVoiceSpatial(ev.target.value, false));
    mountEl.querySelector('#we2-v-spatial-reset')?.addEventListener('click', () => applyVoiceSpatial(100, true));
    const speedInput = mountEl.querySelector('#we2-v-speed');
    const speedValEl = mountEl.querySelector('#we2-v-speed-val');
    const applyVoiceSpeed = (nextRaw, rerender = false) => {
      const n = Number(nextRaw);
      voiceSpeed = Number.isFinite(n) ? Math.max(0.85, Math.min(1.25, Math.round(n * 20) / 20)) : DEFAULT_SPEECH_SPEED;
      if (speedValEl) speedValEl.textContent = `${voiceSpeed.toFixed(2)}x`;
      if (speedInput) speedInput.value = voiceSpeed.toFixed(2);
      try { localStorage.setItem(SPEECH_SPEED_KEY, String(voiceSpeed)); } catch { /* ignore */ }
      window.dispatchEvent(new CustomEvent('moss-speech-speed-changed', { detail: { speed: voiceSpeed } }));
      if (rerender) render();
    };
    speedInput?.addEventListener('input', (ev) => applyVoiceSpeed(ev.target.value, false));
    mountEl.querySelectorAll('[data-v-speed-preset]').forEach((btn) => {
      btn.addEventListener('click', () => applyVoiceSpeed(btn.dataset.vSpeedPreset, true));
    });
    mountEl.querySelector('#we2-v-speed-audition')?.addEventListener('click', async () => {
      stopAudition();
      const phrase = localized(
        '550W 语音通道已校准，当前语速与韵律断句测试正常，随时待命。',
        '550W voice channel calibrated. Speech cadence and phrasing nominal.',
      );
      if (typeof telemetryVox?.speak === 'function') {
        telemetryVox.prepareOutput?.();
        void telemetryVox.speak(phrase, { category: 'reply', speed: voiceSpeed, room_amount: voiceSpatialPct, explicit: true });
        toast(localized(`正在以 ${voiceSpeed.toFixed(2)}x · 空间感 ${voiceSpatialPct}% 试听`, `Previewing ${voiceSpeed.toFixed(2)}x · room ${voiceSpatialPct}%`), 'ok');
      }
    });
    mountEl.querySelector('#we2-v-mute-btn')?.addEventListener('click', () => {
      onAction?.({ type: 'toggle-mute' });
      render();
    });
    mountEl.querySelectorAll('[data-v-emo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedEmotionId = btn.dataset.vEmo;
        const item = emotions.find((e) => e.id === selectedEmotionId);
        if (item) stage?.setEmotionResonance?.(item);
        render();
      });
    });
    mountEl.querySelector('#we2-v-emo-audition')?.addEventListener('click', async () => {
      stopAudition();
      const item = emotions.find((e) => e.id === selectedEmotionId) || emotions[0] || { id: 'calm', voice_category: 'reply' };
      selectedEmotionId = item.id;
      stage?.setEmotionResonance?.(item);
      try {
        const phrase = localized('550W 在线，当前情感声学共鸣测试正常。', '550W online. Emotion resonance nominal.');
        const blob = await api?.speakText?.(phrase, { category: item.voice_category || 'reply', emotion: item.id, speed: voiceSpeed, room_amount: voiceSpatialPct });
        if (blob instanceof Blob && blob.size > 0) {
          auditionUrl = URL.createObjectURL(blob);
          auditionAudio = new Audio(auditionUrl);
          if (audioDevices.selectedSpeaker && typeof auditionAudio.setSinkId === 'function') {
            await auditionAudio.setSinkId(audioDevices.selectedSpeaker).catch(() => {});
          }
          await auditionAudio.play().catch(() => {});
          toast(localized(`正在试听情感：${item.label_zh || item.id}`, `Auditioning: ${item.label_en || item.id}`), 'ok');
        }
      } catch (err) {
        toast(err?.message || '情感试听失败', 'alert');
      }
    });
    mountEl.querySelector('#we2-vb-refresh')?.addEventListener('click', () => { void loadTabData('voice'); });
    mountEl.querySelector('#we2-vb-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!isAdmin()) return;
      const active = mountEl.querySelector('#we2-vb-select')?.value || 'auto';
      const streaming_url = String(mountEl.querySelector('#we2-vb-url')?.value || '').trim();
      try {
        voiceBackends = await api?.updateVoiceBackends?.({ active, streaming_url });
        toast(localized('语音引擎路由已保存', 'Voice routing saved'), 'ok');
        render();
      } catch (err) {
        toast(err?.message || '保存路由失败', 'alert');
      }
    });
    mountEl.querySelector('#we2-vb-probe')?.addEventListener('click', async () => {
      if (!isAdmin()) return;
      const backend = mountEl.querySelector('#we2-vb-select')?.value || 'auto';
      const streaming_url = String(mountEl.querySelector('#we2-vb-url')?.value || '').trim();
      try {
        voiceProbeOut = await api?.probeVoiceBackend?.({ backend, streaming_url });
      } catch (err) {
        voiceProbeOut = { ok: false, backend, detail: err?.message || 'probe error' };
      }
      render();
    });
    mountEl.querySelector('#we2-vb-probe-st')?.addEventListener('click', async () => {
      if (!isAdmin()) return;
      try {
        voiceProbeOut = await api?.probeVoiceBackend?.({ backend: 'smart_turn' });
      } catch (err) {
        voiceProbeOut = { ok: false, backend: 'smart_turn', detail: err?.message || 'smart_turn probe failed' };
      }
      render();
    });
    mountEl.querySelector('#we2-vp-enabled')?.addEventListener('change', async (ev) => {
      if (!isAdmin()) return;
      try {
        voiceprint = await api?.updateVoiceprintConfig?.({ enabled: Boolean(ev.target.checked) });
        vpMsg = localized('声纹门禁开关已更新', 'Voiceprint gate updated');
      } catch (err) { vpMsg = err?.message || '更新失败'; }
      render();
    });
    mountEl.querySelector('#we2-vp-strictness')?.addEventListener('change', async (ev) => {
      if (!isAdmin()) return;
      try {
        voiceprint = await api?.updateVoiceprintConfig?.({ strictness: ev.target.value });
        vpMsg = localized('声纹严格度阈值已保存', 'Voiceprint strictness updated');
      } catch (err) { vpMsg = err?.message || '更新失败'; }
      render();
    });
    mountEl.querySelector('#we2-vp-enroll')?.addEventListener('click', async () => {
      if (!isAdmin() || voiceprintBusy) return;
      voiceprintBusy = true;
      vpMsg = localized('正在采集 3 秒声纹样本，请自然说话…', 'Recording 3s voiceprint sample…');
      render();
      try {
        const wav = await captureMicWav(2.8, audioDevices.selectedMic);
        voiceprint = await api?.enrollVoiceprint?.(wav, currentAuth.code || 'OPERATOR');
        vpMsg = localized('声纹样本注册成功', 'Voiceprint sample enrolled');
      } catch (err) { vpMsg = err?.message || '声纹录制失败'; }
      voiceprintBusy = false;
      render();
    });
    mountEl.querySelector('#we2-vp-verify')?.addEventListener('click', async () => {
      if (!isAdmin() || voiceprintBusy) return;
      voiceprintBusy = true;
      vpMsg = localized('正在采集 2.5 秒声纹进行验证…', 'Recording 2.5s sample for verification…');
      render();
      try {
        const wav = await captureMicWav(2.5, audioDevices.selectedMic);
        const res = await api?.verifyVoiceprint?.(wav);
        vpMsg = res?.matched
          ? localized(`验证通过 · 相似度 ${(Number(res.score || 0) * 100).toFixed(1)}%`, `Matched · ${(Number(res.score || 0) * 100).toFixed(1)}%`)
          : localized(`未通过 · 相似度 ${(Number(res?.score || 0) * 100).toFixed(1)}%`, `Rejected · ${(Number(res?.score || 0) * 100).toFixed(1)}%`);
      } catch (err) { vpMsg = err?.message || '声纹验证失败'; }
      voiceprintBusy = false;
      render();
    });
    mountEl.querySelector('#we2-vp-reset')?.addEventListener('click', async () => {
      if (!isAdmin() || voiceprintBusy) return;
      try {
        voiceprint = await api?.resetVoiceprint?.();
        vpMsg = localized('已清空所有声纹样本', 'Voiceprint samples cleared');
      } catch (err) { vpMsg = err?.message || '清空失败'; }
      render();
    });
    mountEl.querySelectorAll('[data-vp-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!isAdmin()) return;
        try {
          voiceprint = await api?.resetVoiceprint?.(btn.dataset.vpDel);
          vpMsg = localized('声纹样本已删除', 'Sample removed');
        } catch (err) { vpMsg = err?.message || '删除失败'; }
        render();
      });
    });
    mountEl.querySelector('#we2-lex-preview-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!isAdmin()) return;
      const text = String(mountEl.querySelector('#we2-lex-preview-input')?.value || '').trim();
      if (!text) return;
      try {
        lexiconPreview = await api?.previewPronunciation?.(text, activeLexiconDefaultModel());
      } catch (err) { toast(err?.message || '对齐预览失败', 'alert'); }
      render();
    });
    mountEl.querySelectorAll('[data-lex-hit-term]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const term = btn.dataset.lexHitTerm || '';
        lexiconEdit = { term, spoken: btn.dataset.lexHitSpoken || '', model: resolveTrackModel(term) };
        render();
      });
    });
    mountEl.querySelector('#we2-lex-save-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!isAdmin()) return;
      const term = String(mountEl.querySelector('#we2-lex-term')?.value || '').trim();
      const spoken = String(mountEl.querySelector('#we2-lex-spoken')?.value || '').trim();
      const model = mountEl.querySelector('#we2-lex-model')?.value ?? DEFAULT_LEXICON_MODEL;
      if (!term || !spoken) return;
      try {
        lexiconData = await api?.savePronunciation?.({ action: 'upsert', term, spoken, model });
        lexiconEdit = { term: '', spoken: '', model: activeLexiconDefaultModel() };
        toast(localized('发音词条已保存并热更新', 'Pronunciation override saved'), 'ok');
        render();
      } catch (err) { toast(err?.message || '词条保存失败', 'alert'); }
    });
    mountEl.querySelector('#we2-lex-search')?.addEventListener('input', (ev) => {
      lexiconQuery = String(ev.target.value || '');
      render();
      const inp = mountEl.querySelector('#we2-lex-search');
      if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
    });
    mountEl.querySelectorAll('[data-lex-edit-term]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const term = btn.dataset.lexEditTerm || '';
        lexiconEdit = {
          term,
          spoken: btn.dataset.lexEditSpoken || '',
          model: btn.dataset.lexEditModel || resolveTrackModel(term),
        };
        render();
      });
    });
    mountEl.querySelectorAll('[data-lex-del-term]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!isAdmin()) return;
        try {
          const payload = { term: btn.dataset.lexDelTerm, model: btn.dataset.lexDelModel || null };
          lexiconData = await api?.deletePronunciation?.(payload);
          toast(localized('词条已删除', 'Entry deleted'), 'ok');
          render();
        } catch (err) { toast(err?.message || '删除失败', 'alert'); }
      });
    });

    // Providers & Personality tab
    mountEl.querySelectorAll('[data-active-model-pick]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!isAdmin()) return;
        const nextId = btn.dataset.activeModelPick;
        if (!nextId) return;
        try {
          await api?.selectModel?.(nextId);
          activeModelsData = { ...(activeModelsData || {}), selected: nextId };
          toast(localized(`推理核心已热切：${nextId.toUpperCase()}`, `Active core: ${nextId}`), 'ok');
          render();
        } catch (err) { toast(err?.message || '切换推理核心失败', 'alert'); }
      });
    });
    mountEl.querySelectorAll('[data-persona-pick]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const pid = btn.dataset.personaPick;
        if (!pid) return;
        try {
          await api?.postAction?.('select-personality', { id: pid });
          if (currentAuth.authorized) void api?.saveUserPrefs?.({ personality_id: pid }).catch(() => {});
          const st = api?.getState?.();
          if (st) st.personality_id = pid;
          toast(localized(`MOSS 性格已切换：${pid.toUpperCase()}`, `Personality: ${pid.toUpperCase()}`), 'ok');
          render();
        } catch (err) { toast(err?.message || '切换性格失败', 'alert'); }
      });
    });
    mountEl.querySelector('#we2-prov-refresh')?.addEventListener('click', async () => {
      await api?.fetchModels?.().catch(() => {});
      void loadTabData('providers');
    });
    mountEl.querySelectorAll('[data-prov-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedProviderId = btn.dataset.provId;
        render();
      });
    });
    mountEl.querySelector('#we2-prov-cascade')?.addEventListener('change', async (ev) => {
      if (!isAdmin()) return;
      try {
        providersData = await api?.saveConsoleSettings?.({ local_cloud_cascade: Boolean(ev.target.checked) });
        toast(localized('级联路由开关已保存', 'Cascade routing updated'), 'ok');
      } catch (err) { toast(err?.message || '保存失败', 'alert'); }
      render();
    });
    mountEl.querySelector('#we2-prov-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!isAdmin() || !selectedProviderId) return;
      const body = {
        id: selectedProviderId,
        base_url: String(mountEl.querySelector('#we2-prov-url')?.value || '').trim(),
        model: String(mountEl.querySelector('#we2-prov-model')?.value || '').trim(),
      };
      const keyInput = mountEl.querySelector('#we2-prov-key');
      if (keyInput?.value?.trim()) body.api_key = keyInput.value.trim();
      if (selectedProviderId === 'hermes') {
        body.enabled = Boolean(mountEl.querySelector('#we2-prov-enabled')?.checked);
      }
      try {
        providersData = await api?.saveConsoleSettings?.(body);
        if (keyInput) keyInput.value = '';
        providerMsg = localized('服务商配置已保存', 'Provider saved');
        toast(providerMsg, 'ok');
      } catch (err) { providerMsg = err?.message || '保存失败'; }
      render();
    });

    // Media tab
    mountEl.querySelector('#we2-lib-scan-all')?.addEventListener('click', async () => {
      if (!isAdmin()) return;
      try {
        libraryData = await api?.saveConsoleSettings?.({ resource: 'library', action: 'scan' });
        libraryMsg = localized('媒体库扫描已触发', 'Library scan triggered');
      } catch (err) { libraryMsg = err?.message || '扫描失败'; }
      render();
    });
    mountEl.querySelectorAll('[data-lib-scan]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!isAdmin()) return;
        try {
          libraryData = await api?.saveConsoleSettings?.({ resource: 'library', action: 'scan', id: btn.dataset.libScan });
          libraryMsg = localized('目录扫描已启动', 'Source scan triggered');
        } catch (err) { libraryMsg = err?.message || '扫描失败'; }
        render();
      });
    });
    mountEl.querySelector('#we2-lib-add-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!isAdmin()) return;
      const kind = mountEl.querySelector('#we2-lib-kind')?.value || 'local';
      const label = String(mountEl.querySelector('#we2-lib-label')?.value || '').trim();
      const path = String(mountEl.querySelector('#we2-lib-path')?.value || '').trim();
      if (!label || !path) return;
      try {
        libraryData = await api?.saveConsoleSettings?.({ resource: 'library', action: 'add', kind, label, path });
        libraryMsg = localized('媒体目录已添加', 'Folder added');
      } catch (err) { libraryMsg = err?.message || '添加失败'; }
      render();
    });
    mountEl.querySelector('#we2-om-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!isAdmin()) return;
      const navPass = mountEl.querySelector('#we2-om-nav-pass');
      const jamId = mountEl.querySelector('#we2-om-jam-id');
      const payload = {
        enabled: Boolean(mountEl.querySelector('#we2-om-enabled')?.checked),
        lyrics_lrclib: Boolean(mountEl.querySelector('#we2-om-lrclib')?.checked),
        audius_enabled: Boolean(mountEl.querySelector('#we2-om-audius')?.checked),
        archive_enabled: Boolean(mountEl.querySelector('#we2-om-archive')?.checked),
        radiobrowser_enabled: Boolean(mountEl.querySelector('#we2-om-radio')?.checked),
        fallback_when_empty: Boolean(mountEl.querySelector('#we2-om-fallback')?.checked),
        navidrome: {
          enabled: Boolean(mountEl.querySelector('#we2-om-nav-en')?.checked),
          url: String(mountEl.querySelector('#we2-om-nav-url')?.value || '').trim(),
          username: String(mountEl.querySelector('#we2-om-nav-user')?.value || '').trim(),
          ...(navPass?.value ? { password: navPass.value } : {}),
        },
        jamendo: {
          enabled: Boolean(mountEl.querySelector('#we2-om-jam-en')?.checked),
          ...(jamId?.value?.trim() ? { client_id: jamId.value.trim() } : {}),
        },
      };
      try {
        onlineMusicCfg = await api?.saveOnlineMusicConfig?.(payload);
        if (navPass) navPass.value = '';
        if (jamId) jamId.value = '';
        onlineMusicMsg = localized('在线曲库配置已保存', 'Online music config saved');
      } catch (err) { onlineMusicMsg = err?.message || '保存失败'; }
      render();
    });
    mountEl.querySelector('#we2-om-ping-nav')?.addEventListener('click', async () => {
      if (!isAdmin()) return;
      try {
        const res = await api?.pingOnlineMusic?.({
          target: 'navidrome',
          url: String(mountEl.querySelector('#we2-om-nav-url')?.value || '').trim(),
          username: String(mountEl.querySelector('#we2-om-nav-user')?.value || '').trim(),
          password: mountEl.querySelector('#we2-om-nav-pass')?.value || '',
        });
        onlineMusicMsg = `NAVIDROME OK · ${res?.type || 'subsonic'} ${res?.version || ''}`;
      } catch (err) { onlineMusicMsg = err?.message || '探测失败'; }
      render();
    });
    mountEl.querySelector('#we2-om-ping-pub')?.addEventListener('click', async () => {
      if (!isAdmin()) return;
      try {
        const res = await api?.pingOnlineMusic?.({ target: 'public', query: 'piano' });
        onlineMusicMsg = `PUBLIC ${res?.ok ? 'OK' : 'WARN'} · ${(res?.providers || []).join(', ')} (${res?.count ?? 0})`;
      } catch (err) { onlineMusicMsg = err?.message || '探测失败'; }
      render();
    });
    mountEl.querySelector('#we2-om-browse')?.addEventListener('click', async () => {
      if (!isAdmin()) return;
      try {
        const res = await api?.browseOnlineMusic?.({ kind: 'playlists', limit: 12 });
        onlineBrowseItems = Array.isArray(res?.items) ? res.items : (Array.isArray(res?.songs) ? res.songs : []);
        onlineMusicMsg = localized(`已加载 ${onlineBrowseItems.length} 条曲库条目`, `Loaded ${onlineBrowseItems.length} items`);
      } catch (err) { onlineMusicMsg = err?.message || '浏览失败'; }
      render();
    });
    mountEl.querySelectorAll('[data-om-play]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = onlineBrowseItems[Number(btn.dataset.omPlay)];
        if (item) telemetryVox?.showMedia?.({ selected: item, autoplay: true });
      });
    });
    mountEl.querySelector('#we2-bili-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!isAdmin()) return;
      bilibiliQuery = String(mountEl.querySelector('#we2-bili-q')?.value || '').trim();
      if (!bilibiliQuery) return;
      try {
        const res = await api?.searchBilibili?.(bilibiliQuery);
        bilibiliResults = Array.isArray(res?.items) ? res.items : [];
      } catch (err) { toast(err?.message || 'B 站检索失败', 'alert'); }
      render();
    });
    mountEl.querySelectorAll('[data-bili-play]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = bilibiliResults[Number(btn.dataset.biliPlay)];
        if (!v) return;
        telemetryVox?.showMedia?.({
          selected: {
            media_id: v.bvid, bvid: v.bvid, title: v.title, artist: v.author,
            source: 'bilibili', media_type: 'video', url: v.url, embed_url: v.embed_url,
          },
          autoplay: true,
        });
        toast(`正在播放：${v.title || v.bvid}`, 'ok');
      });
    });

    // Geo tab
    if (activeTab === 'geo') {
      const geoCvs = mountEl.querySelector('#we2-geo-canvas');
      const hoverEl = mountEl.querySelector('#we2-geo-map-hover');
      if (geoCvs) {
        const activeCoord = geoInfo && Number.isFinite(Number(geoInfo.latitude ?? geoInfo.lat))
          ? { lat: Number(geoInfo.latitude ?? geoInfo.lat), lon: Number(geoInfo.longitude ?? geoInfo.lon), city: geoInfo.city || geoInfo.name || '' }
          : (geoWeather && Number.isFinite(Number(geoWeather.latitude))
            ? { lat: Number(geoWeather.latitude), lon: Number(geoWeather.longitude), city: geoWeather.city || '' }
            : null);
        geoMapHandle = mountGeoDotMap(geoCvs, {
          cities: cityCatalog,
          lockedCity: manualCity,
          activeCoord,
          viewMode: geoMapView,
          isEn: getLocale() === 'en',
          onPickCity: (c) => { void pickGeoCity(c); },
          onHover: (info) => {
            if (!hoverEl) return;
            if (!info) {
              hoverEl.textContent = localized('悬停读取经纬度与测距 · 点击地图直接锁定最近站点', 'Hover for coords & range · Click map to lock nearest station');
              return;
            }
            const coordTxt = formatCoord(info.coord.lat, info.coord.lon);
            const distTxt = Number.isFinite(info.distKm) && info.distKm > 0 ? ` · ${localized(`距当前 ${info.distKm} km`, `${info.distKm} km`)}` : '';
            hoverEl.textContent = info.city
              ? `${shortCityLabel(info.city)} (${info.city.province || info.city.region || ''}) · ${coordTxt}${distTxt} · ${localized('点击锁定', 'CLICK')}`
              : `${coordTxt}${distTxt}`;
          },
        });
      }
    }
    mountEl.querySelector('#we2-geo-search')?.addEventListener('input', (ev) => {
      cityQuery = String(ev.target.value || '');
      render();
      const inp = mountEl.querySelector('#we2-geo-search');
      if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
    });
    mountEl.querySelectorAll('[data-geo-mapview]').forEach((btn) => {
      btn.addEventListener('click', () => {
        geoMapView = btn.dataset.geoMapview === 'global' ? 'global' : 'china';
        render();
      });
    });
    mountEl.querySelectorAll('[data-geo-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        geoScope = btn.dataset.geoScope === 'intl' ? 'intl' : 'cn';
        geoMapView = geoScope === 'intl' ? 'global' : 'china';
        render();
      });
    });
    mountEl.querySelectorAll('[data-geo-region]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeRegionKey = btn.dataset.geoRegion || activeRegionKey;
        render();
      });
    });
    mountEl.querySelectorAll('[data-geo-pick]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = cityCatalog.find((x) => x.id === btn.dataset.geoPick);
        if (c) void pickGeoCity(c);
      });
    });
    mountEl.querySelector('#we2-geo-auto')?.addEventListener('click', async () => {
      manualCity = null;
      try { localStorage.removeItem(CITY_KEY); } catch { /* ignore */ }
      if (currentAuth.authorized) {
        void api?.saveUserPrefs?.({ city_id: '', city_manual: null }).catch(() => {});
      }
      await loadTabData('geo');
      toast(localized('已恢复自动 IP 定位', 'Restored automatic IP geolocation'), 'focus');
    });
    mountEl.querySelector('#we2-geo-forecast')?.addEventListener('click', () => {
      openViewer?.({
        kind: 'forecast',
        title: localized(`${geoWeather?.city || geoInfo?.city || '当前站点'} · 气象遥测与多日预报`, `${geoWeather?.city || 'Station'} · Meteorological Forecast`),
        weather: geoWeather,
        geo: geoInfo,
      });
    });

    // Badge tab
    mountEl.querySelector('#we2-badge-open-full')?.addEventListener('click', () => {
      document.getElementById('we2-dlg-settings')?.close?.();
      document.getElementById('we2-badge-btn')?.click?.();
    });
    mountEl.querySelector('#we2-badge-flip')?.addEventListener('click', () => {
      badgeFace = badgeFace === 'identity' ? 'lab' : 'identity';
      render();
    });
    mountEl.querySelector('#we2-bg-archive-tone')?.addEventListener('change', (ev) => {
      badgeCfg = saveBadgeConfig({ ...badgeCfg, photoArchiveTone: Boolean(ev.target.checked) });
      render();
    });
    mountEl.querySelector('#we2-bg-photo-file')?.addEventListener('change', (ev) => {
      const file = ev.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const cvs = document.createElement('canvas');
          cvs.width = 250;
          cvs.height = 350;
          const ctx = cvs.getContext('2d');
          const scale = Math.max(250 / img.width, 350 / img.height);
          const w = img.width * scale;
          const h = img.height * scale;
          ctx.drawImage(img, (250 - w) / 2, (350 - h) / 2, w, h);
          badgeCfg = saveBadgeConfig({ ...badgeCfg, photoDataUrl: cvs.toDataURL('image/jpeg', 0.88) });
          render();
        };
        img.src = String(reader.result || '');
      };
      reader.readAsDataURL(file);
    });
    mountEl.querySelector('#we2-bg-photo-clear')?.addEventListener('click', () => {
      badgeCfg = saveBadgeConfig({ ...badgeCfg, photoDataUrl: '' });
      render();
    });
    mountEl.querySelector('#we2-bg-speak')?.addEventListener('click', () => {
      void telemetryVox?.speak?.(buildBadgeGreeting(badgeCfg), { emotion: 'calm' });
    });
    mountEl.querySelector('#we2-bg-save')?.addEventListener('click', async () => {
      badgeCfg = saveBadgeConfig({
        ...badgeCfg,
        name: String(mountEl.querySelector('#we2-bg-name')?.value || '').trim() || DEFAULT_BADGE.name,
        latin: String(mountEl.querySelector('#we2-bg-latin')?.value || '').trim().toUpperCase(),
        idCode: String(mountEl.querySelector('#we2-bg-id')?.value || '').trim() || DEFAULT_BADGE.idCode,
        serial: String(mountEl.querySelector('#we2-bg-serial')?.value || '').trim(),
        clearance: mountEl.querySelector('#we2-bg-clearance')?.value || 'C',
        role: String(mountEl.querySelector('#we2-bg-role')?.value || '').trim() || DEFAULT_BADGE.role,
        dept: String(mountEl.querySelector('#we2-bg-dept')?.value || '').trim() || DEFAULT_BADGE.dept,
        customBarcode: String(mountEl.querySelector('#we2-bg-barcode')?.value || '').trim(),
        customGreeting: String(mountEl.querySelector('#we2-bg-greeting')?.value || '').trim(),
      });
      if (currentAuth.authorized) {
        void api?.saveUserPrefs?.({ badge: badgeCfg }).catch(() => {});
      }
      toast(localized('工牌档案已保存', 'Badge profile saved'), 'ok');
      render();
    });
    mountEl.querySelector('#we2-auth-switch-now')?.addEventListener('click', () => {
      document.getElementById('we2-dlg-settings')?.close?.();
      document.getElementById('we2-auth-chip')?.click?.();
    });
    mountEl.querySelector('#we2-auth-cfg-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!isAdmin()) return;
      const passEl = mountEl.querySelector('#we2-ac-pass');
      const cfg = {
        enabled: Boolean(mountEl.querySelector('#we2-ac-enabled')?.checked),
        lan_cs_local_only: Boolean(mountEl.querySelector('#we2-ac-lan')?.checked),
        scope: mountEl.querySelector('#we2-ac-scope')?.value || 'lan',
        ...(passEl?.value ? { admin_pass: passEl.value } : {}),
      };
      try {
        authGateCfg = await api?.saveAuthConfig?.(cfg);
        if (passEl) passEl.value = '';
        badgeMsg = localized('门禁策略已更新', 'Auth gate policy updated');
      } catch (err) { badgeMsg = err?.message || '更新失败'; }
      render();
    });
    mountEl.querySelector('#we2-auth-add-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!isAdmin()) return;
      const code = String(mountEl.querySelector('#we2-au-code')?.value || '').trim().toUpperCase();
      const label = String(mountEl.querySelector('#we2-au-label')?.value || '').trim();
      try {
        const res = await api?.addAuthUser?.({ code, label });
        authUsers = res?.users || authUsers;
        badgeMsg = localized(`已登记授权码 ${code}`, `Saved user ${code}`);
      } catch (err) { badgeMsg = err?.message || '登记失败'; }
      render();
    });
    mountEl.querySelectorAll('[data-au-toggle]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!isAdmin()) return;
        const code = btn.dataset.auToggle;
        const label = btn.dataset.auLabel || '';
        const nextDisabled = btn.dataset.auDisabled !== 'true';
        try {
          const res = await api?.addAuthUser?.({ code, label, disabled: nextDisabled });
          authUsers = res?.users || authUsers;
          badgeMsg = localized(`授权码 ${code} 已${nextDisabled ? '停用' : '启用'}`, `${code} ${nextDisabled ? 'disabled' : 'enabled'}`);
        } catch (err) { badgeMsg = err?.message || '状态切换失败'; }
        render();
      });
    });
    mountEl.querySelectorAll('[data-au-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!isAdmin()) return;
        try {
          const res = await api?.deleteAuthUser?.(btn.dataset.auDel);
          authUsers = res?.users || authUsers;
        } catch (err) { badgeMsg = err?.message || '删除失败'; }
        render();
      });
    });

    // System tab
    mountEl.querySelector('#we2-sys-open-brain')?.addEventListener('click', () => {
      document.getElementById('we2-dlg-settings')?.close?.();
      onAction?.({ type: 'open-brain', tab: 'soul' });
    });
    mountEl.querySelector('#we2-sys-replay-open')?.addEventListener('click', () => {
      onAction?.({ type: 'replay-opening' });
    });
    mountEl.querySelectorAll('[data-tauri-act]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const inv = window.__TAURI_INTERNALS__?.invoke;
        if (typeof inv === 'function') void inv('moss_window_action', { action: btn.dataset.tauriAct }).catch(() => {});
      });
    });
    mountEl.querySelector('#we2-push-sub')?.addEventListener('click', async () => {
      try {
        const vapid = await api?.getPushVapidKey?.();
        const reg = await navigator.serviceWorker?.ready;
        const appKey = vapid?.publicKey || vapid?.public_key;
        if (!reg?.pushManager || !appKey) {
          sysMsg = localized('浏览器 ServiceWorker Push 不可用或未配置 VAPID', 'WebPush unavailable');
          render();
          return;
        }
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
        await api?.subscribePush?.(sub.toJSON());
        sysMsg = localized('WebPush 订阅成功', 'WebPush subscribed');
      } catch (err) { sysMsg = err?.message || 'WebPush 订阅失败'; }
      render();
    });
    mountEl.querySelector('#we2-push-unsub')?.addEventListener('click', async () => {
      try {
        const reg = await navigator.serviceWorker?.ready;
        const sub = await reg?.pushManager?.getSubscription?.();
        if (sub) {
          await api?.unsubscribePush?.(sub.endpoint);
          await sub.unsubscribe();
        }
        sysMsg = localized('已退订 WebPush', 'Unsubscribed');
      } catch (err) { sysMsg = err?.message || '退订失败'; }
      render();
    });
    mountEl.querySelector('#we2-sys-sim-toggle')?.addEventListener('click', () => {
      api?.forceSimulated?.(api?.getMode?.() !== 'simulated');
      render();
    });
    mountEl.querySelectorAll('[data-sys-beat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        api?.forceSimulated?.(true);
        api?.goBeat?.(btn.dataset.sysBeat);
        toast(`SIM 节拍：${btn.dataset.sysBeat.toUpperCase()}`, 'focus');
        render();
      });
    });
  }

  function render() {
    if (!mountEl) return;
    destroyGeoMap();
    syncTabButtons();
    if (activeTab === 'display') mountEl.innerHTML = renderDisplayTab();
    else if (activeTab === 'voice') mountEl.innerHTML = renderVoiceTab();
    else if (activeTab === 'providers') mountEl.innerHTML = renderProvidersTab();
    else if (activeTab === 'media') mountEl.innerHTML = renderMediaTab();
    else if (activeTab === 'geo') mountEl.innerHTML = renderGeoTab();
    else if (activeTab === 'badge') mountEl.innerHTML = renderBadgeTab();
    else if (activeTab === 'system') mountEl.innerHTML = renderSystemTab();
    bindTabEvents();
  }

  function setActiveTab(tabId) {
    const next = VALID_TABS.includes(tabId) ? tabId : 'display';
    activeTab = (!isAdmin() && CS_ONLY_TABS.has(next)) ? 'display' : next;
    render();
    if (isOpen) void loadTabData(activeTab);
  }

  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.settingsTab));
  });

  return {
    setActiveTab,
    getActiveTab: () => activeTab,
    render,
    setOpen(open) {
      isOpen = Boolean(open);
      if (!isOpen) {
        stopAudition();
        destroyGeoMap();
      } else {
        render();
        void loadTabData(activeTab);
      }
    },
    syncAuth(auth) {
      currentAuth = {
        role: auth?.role === 'CS' || auth?.is_admin ? 'CS' : 'C',
        code: String(auth?.code || ''),
        authorized: Boolean(auth?.authorized),
        is_admin: Boolean(auth?.role === 'CS' || auth?.is_admin),
      };
      syncTabButtons();
      if (isOpen) render();
    },
    syncControls(next = {}) {
      controlState = { ...controlState, ...next };
      if (isOpen && activeTab === 'display') render();
    },
    refresh() {
      if (isOpen) void loadTabData(activeTab);
    },
    destroy() {
      stopAudition();
      destroyGeoMap();
    },
  };
}
