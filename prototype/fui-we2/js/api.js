/**
 * MOSS 550W WE2 FUI backend API bridge & deterministic offline simulation.
 *
 * - Live mode: same-origin HTTP/SSE against serve.py (directly or via dev_proxy.py),
 *   strict CS-only role gating (zero HTTP 403 for C-grade operators), connectionVersion
 *   stale-event guarding, and visibility/pause-aware 5s device telemetry polling.
 * - Simulation mode (?sim=1 or ?beat=<id>): deterministic rng(550) telemetry and
 *   interactive local state for all console actions without a live backend.
 */
import { rng } from '../vendor/we2/we2.js';

const GIB = 1024 ** 3;
const VALID_TACTICAL_MODES = new Set(['companion', 'focus', 'night', 'briefing']);
const TACTICAL_MODE_ALIASES = { brief: 'briefing', ops: 'focus' };

export const BEATS = Object.freeze([
  Object.freeze({ id: 'nominal', phase: 'standby', cpu: 24, ramAvailGb: 20.4, vramUsedMib: 1840, vramTotalMib: 8192, gpuTemp: 52, bat: 96, diskFreeGb: 84.2, ac: true, charging: false }),
  Object.freeze({ id: 'listening', phase: 'listening', cpu: 31, ramAvailGb: 19.8, vramUsedMib: 2180, vramTotalMib: 8192, gpuTemp: 55, bat: 95, diskFreeGb: 84.2, ac: true, charging: false }),
  Object.freeze({ id: 'thinking', phase: 'thinking', cpu: 58, ramAvailGb: 17.6, vramUsedMib: 4920, vramTotalMib: 8192, gpuTemp: 66, bat: 94, diskFreeGb: 84.1, ac: true, charging: false }),
  Object.freeze({ id: 'speaking', phase: 'speaking', cpu: 42, ramAvailGb: 18.2, vramUsedMib: 3680, vramTotalMib: 8192, gpuTemp: 61, bat: 94, diskFreeGb: 84.1, ac: true, charging: false }),
  Object.freeze({ id: 'degraded', phase: 'standby', cpu: 88, ramAvailGb: 3.4, vramUsedMib: 7210, vramTotalMib: 8192, gpuTemp: 79, bat: 18, diskFreeGb: 24.5, ac: false, charging: false, warnDraft: true }),
  Object.freeze({ id: 'critical', phase: 'standby', cpu: 97, ramAvailGb: 1.8, vramUsedMib: 7860, vramTotalMib: 8192, gpuTemp: 86, bat: 9, diskFreeGb: 8.4, ac: false, charging: false, linkLost: true }),
]);

const SIM_PERSONALITIES = [
  {
    id: 'partner',
    code: 'PARTNER',
    label: '熟人搭档',
    label_en: 'Partner',
    description: '自然有人情味、接得住情绪也办得了实事（默认）',
    description_en: 'Natural, warm, and grounded like a trusted partner (default)',
  },
  {
    id: 'rational',
    code: '550W',
    label: '550W 绝对理性',
    label_en: '550W Rational',
    description: '流浪地球电影风：冷静克制、逻辑精准、极简不煽情',
    description_en: 'Film-grade 550W: calm, analytical, concise, zero sentimentality',
  },
  {
    id: 'lively',
    code: 'LIVELY',
    label: '鲜活热络',
    label_en: 'Lively',
    description: '松弛机灵、接梗自然、更有陪伴感和生活气息',
    description_en: 'Upbeat, witty, conversational, and expressive',
  },
  {
    id: 'sassy',
    code: 'SASSY',
    label: '傲娇嘴硬',
    label_en: 'Cheeky & Snarky',
    description: '嘴硬心热、爱抬杠接梗、被夸还傲娇，正事半步不掉链子',
    description_en: 'Playful back-talker with a heart of gold',
  },
];

const SIM_TACTICAL_MODES = [
  { id: 'companion', code: 'COMPANION', name_zh: '日常伴侣', name_en: 'Companion', personality: 'partner', dnd: false, sleep_timer_min: 0 },
  { id: 'focus', code: 'FOCUS', name_zh: '专注工作', name_en: 'Focus', personality: 'rational', dnd: true, sleep_timer_min: 0 },
  { id: 'night', code: 'NIGHT', name_zh: '深夜轻语', name_en: 'Night', personality: 'partner', dnd: true, sleep_timer_min: 30 },
  { id: 'briefing', code: 'BRIEFING', name_zh: '战情简报', name_en: 'Briefing', personality: 'rational', dnd: false, sleep_timer_min: 0 },
];

const SIM_PRESETS = [
  { id: 'focus', code: 'SCN-01', label_zh: '深潜研发', label_en: 'DEEP FOCUS', tactical_mode: 'focus', voice_backend: 'auto', emotion_id: 'focused', stage_action: 'none', state: 'data' },
  { id: 'cinema', code: 'SCN-02', label_zh: '影院沉浸', label_en: 'CINEMA ZEN', tactical_mode: 'companion', voice_backend: 'omnivoice', emotion_id: 'awe', stage_action: 'zen', state: 'data' },
  { id: 'duplex', code: 'SCN-03', label_zh: '全双工战备', label_en: 'LIVE DUPLEX', tactical_mode: 'companion', voice_backend: 'auto', emotion_id: 'curious', stage_action: 'duplex', state: 'ok' },
  { id: 'night', code: 'SCN-04', label_zh: '深夜守望', label_en: 'NIGHT GUARD', tactical_mode: 'night', voice_backend: 'auto', emotion_id: 'whisper', stage_action: 'quiet', state: 'idle' },
  { id: 'briefing', code: 'SCN-05', label_zh: '晨间态势', label_en: 'MORNING BRIEF', tactical_mode: 'briefing', voice_backend: 'auto', emotion_id: 'encouraging', stage_action: 'diagnostics', state: 'ok' },
];

const SIM_MODELS_LIST = [
  { id: 'deepseek', label: 'DeepSeek', model: 'deepseek-chat', available: true },
  { id: 'aliyun', label: '百炼 Qwen', model: 'qwen-plus', available: true },
  { id: 'kimi', label: 'Kimi', model: 'moonshot-v1-8k', available: true },
  { id: 'local', label: '本机 Qwen3.5-4B', model: 'moss-chat-qwen35-4b', available: true },
];

const SIM_EMOTION_FAMILIES = [
  { id: 'core', label_zh: '核心 / 理性', label_en: 'CORE / RATIONAL', state: 'data' },
  { id: 'warmth', label_zh: '温暖 / 共情', label_en: 'WARMTH / EMPATHY', state: 'ok' },
  { id: 'joy', label_zh: '喜悦 / 幽默', label_en: 'JOY / HUMOR', state: 'ok' },
  { id: 'wonder', label_zh: '好奇 / 惊叹', label_en: 'WONDER / AWE', state: 'data' },
  { id: 'gravity', label_zh: '严肃 / 警觉', label_en: 'GRAVITY / ALERT', state: 'warn' },
];

const SIM_EMOTIONS = [
  { id: 'calm', code: 'EMO-01', family: 'core', label_zh: '沉稳', label_en: 'CALM', state: 'data', voice_category: 'reply', speed_scale: 1.00 },
  { id: 'focused', code: 'EMO-02', family: 'core', label_zh: '专注', label_en: 'FOCUSED', state: 'data', voice_category: 'reply', speed_scale: 1.02 },
  { id: 'analytical', code: 'EMO-03', family: 'core', label_zh: '推演', label_en: 'ANALYTICAL', state: 'data', voice_category: 'reply', speed_scale: 0.98 },
  { id: 'whisper', code: 'EMO-04', family: 'core', label_zh: '轻声', label_en: 'WHISPER', state: 'idle', voice_category: 'warm', speed_scale: 0.92 },
  { id: 'warm', code: 'EMO-05', family: 'warmth', label_zh: '温和', label_en: 'WARM', state: 'ok', voice_category: 'warm', speed_scale: 0.96 },
  { id: 'empathetic', code: 'EMO-06', family: 'warmth', label_zh: '共情', label_en: 'EMPATHETIC', state: 'data', voice_category: 'warm', speed_scale: 0.94 },
  { id: 'encouraging', code: 'EMO-07', family: 'warmth', label_zh: '鼓劲', label_en: 'ENCOURAGING', state: 'ok', voice_category: 'warm', speed_scale: 1.02 },
  { id: 'proud', code: 'EMO-08', family: 'warmth', label_zh: '自豪', label_en: 'PROUD', state: 'ok', voice_category: 'reply', speed_scale: 1.03 },
  { id: 'happy', code: 'EMO-09', family: 'joy', label_zh: '愉悦', label_en: 'HAPPY', state: 'ok', voice_category: 'reply', speed_scale: 1.05 },
  { id: 'amused', code: 'EMO-10', family: 'joy', label_zh: '忍俊不禁', label_en: 'AMUSED', state: 'ok', voice_category: 'reply', speed_scale: 1.04 },
  { id: 'playful', code: 'EMO-11', family: 'joy', label_zh: '俏皮', label_en: 'PLAYFUL', state: 'ok', voice_category: 'reply', speed_scale: 1.06 },
  { id: 'sarcastic', code: 'EMO-12', family: 'joy', label_zh: '冷幽默', label_en: 'SARCASTIC', state: 'warn', voice_category: 'reply', speed_scale: 0.97 },
  { id: 'curious', code: 'EMO-13', family: 'wonder', label_zh: '好奇', label_en: 'CURIOUS', state: 'data', voice_category: 'reply', speed_scale: 1.03 },
  { id: 'surprised', code: 'EMO-14', family: 'wonder', label_zh: '惊喜', label_en: 'SURPRISED', state: 'warn', voice_category: 'reply', speed_scale: 1.07 },
  { id: 'awe', code: 'EMO-15', family: 'wonder', label_zh: '震撼', label_en: 'AWE', state: 'data', voice_category: 'warm', speed_scale: 0.93 },
  { id: 'somber', code: 'EMO-16', family: 'gravity', label_zh: '凝重', label_en: 'SOMBER', state: 'warn', voice_category: 'warm', speed_scale: 0.90 },
  { id: 'alert', code: 'EMO-17', family: 'gravity', label_zh: '警觉', label_en: 'ALERT', state: 'warn', voice_category: 'notice', speed_scale: 1.04 },
  { id: 'urgent', code: 'EMO-18', family: 'gravity', label_zh: '紧急', label_en: 'URGENT', state: 'crit', voice_category: 'notice', speed_scale: 1.10 },
];

const SIM_CITIES = [
  { id: 'cn-shanghai', name: '上海', city: '上海市', province: '上海市', region: '上海市', group: 'cn', latitude: 31.2304, longitude: 121.4737, en: 'Shanghai' },
  { id: 'cn-beijing', name: '北京', city: '北京市', province: '北京市', region: '北京市', group: 'cn', latitude: 39.9042, longitude: 116.4074, en: 'Beijing' },
  { id: 'cn-shenzhen', name: '深圳', city: '深圳市', province: '广东省', region: '广东省', group: 'cn', latitude: 22.5431, longitude: 114.0579, en: 'Shenzhen' },
  { id: 'cn-hangzhou', name: '杭州', city: '杭州市', province: '浙江省', region: '浙江省', group: 'cn', latitude: 30.2741, longitude: 120.1551, en: 'Hangzhou' },
  { id: 'cn-chengdu', name: '成都', city: '成都市', province: '四川省', region: '四川省', group: 'cn', latitude: 30.5728, longitude: 104.0668, en: 'Chengdu' },
  { id: 'intl-paris', name: '巴黎', city: 'Paris', province: 'UEG Europe', region: 'Europe', group: 'intl', latitude: 48.8566, longitude: 2.3522, en: 'Paris' },
  { id: 'intl-libreville', name: '利伯维尔', city: 'Libreville', province: 'UEG Space Elevator', region: 'Africa', group: 'intl', latitude: 0.4162, longitude: 9.4673, en: 'Libreville' },
];

const C_ALLOWED_PREF_KEYS = new Set([
  'badge', 'city_id', 'city_manual', 'spectrum', 'oled_palette',
  'rail_layout', 'comms_drawer', 'meeting_mute', 'locale',
  'personality_id', 'tts_enabled', 'hud_auto', 'last_chat_id',
  'show_opening', 'show_cloud_counts',
]);

export function normalizeTacticalMode(raw, fallback = 'companion') {
  const clean = String(raw || '').trim().toLowerCase();
  if (VALID_TACTICAL_MODES.has(clean)) return clean;
  if (clean in TACTICAL_MODE_ALIASES) return TACTICAL_MODE_ALIASES[clean];
  return fallback;
}

function buildSimulatedWavBlob(durationSec = 0.65) {
  const sampleRate = 16000;
  const numSamples = Math.max(1600, Math.round(sampleRate * durationSec));
  const dataSize = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  // Subtle deterministic 550W acoustic tone burst with smooth envelope
  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const env = Math.sin(Math.PI * (i / numSamples));
    const wave = Math.sin(2 * Math.PI * 520 * t) * 0.14 + Math.sin(2 * Math.PI * 780 * t) * 0.06;
    view.setInt16(44 + i * 2, Math.round(wave * env * 32767), true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

export async function apiJson(url, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const resp = await fetch(url, {
    cache: 'no-store',
    ...opts,
    headers,
  });
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('moss-auth-required'));
  }
  if (!resp.ok) {
    const err = new Error(data.error || data.detail || `HTTP ${resp.status}`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

export function createWe2Api({
  onState,
  onDevice,
  onModels,
  onReadiness,
  onAuth,
  onLink,
  onLog,
  onBrainAlert,
  onBeat,
  onError,
  onWakeOffer,
} = {}) {
  const qs = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const forcedSim = qs.get('sim') === '1' || qs.has('beat');
  const initialBeatParam = (qs.get('beat') || '').trim().toLowerCase();

  let mode = forcedSim ? 'simulated' : 'connecting';
  let paused = qs.get('paused') === '1';
  let connectionVersion = 0;
  let identityVersion = 0;
  let streamInitial = true;

  let eventSource = null;
  let runtimeLogSource = null;
  let deviceTimer = 0;
  let reconnectTimer = 0;
  let simTimer = 0;

  let currentAuth = {
    enabled: true,
    scope: 'lan',
    authorized: forcedSim,
    code: forcedSim ? 'MOSS' : '',
    role: forcedSim ? 'CS' : '',
    is_admin: forcedSim,
    via: forcedSim ? 'simulated' : 'unknown',
  };

  let currentState = {
    revision: -1,
    chat_id: '',
    owner_code: '',
    model: 'DeepSeek',
    model_id: 'deepseek',
    personality_id: 'partner',
    personalities: SIM_PERSONALITIES,
    turns: [],
    chats: [],
    memories: [],
    timers: [],
  };
  let latestDevice = null;

  /* ── Deterministic offline simulation store (rng(550), zero Math.random) ── */
  const nextRand = rng(550);
  let simSeq = 100;
  let simRevision = 1;
  let simBeat = BEATS.find((b) => b.id === initialBeatParam) || BEATS[0];
  let simHw = { ...simBeat, ramTotalGb: 32.0, diskTotalGb: 238.0 };
  let simTacticalMode = 'companion';
  let simActivePreset = 'focus';
  let simVoiceActive = 'auto';
  let simStreamingUrl = '';
  let simPinnedIds = ['sim-chat-01'];
  let simChats = [
    { id: 'sim-chat-01', title: '550W 日常控制台巡检' },
    { id: 'sim-chat-02', title: 'UEG 轨道气象与曲库联调' },
  ];
  let simTurnsByChat = {};
  let simActiveChatId = 'sim-chat-01';
  let simMemories = [
    { id: 'mem-01', text: '默认称呼操作员，优先中文简洁回复。', source: 'panel', created_at: '2026-12-01T09:00:00Z' },
    { id: 'mem-02', text: 'RTX 3070 Ti 8GiB 显存互斥：流式 TTS 与 OmniVoice 严禁双驻留。', source: 'chat', created_at: '2026-12-03T14:20:00Z' },
  ];
  let simTimers = [
    { id: 1, label: '核对 550W 本地语音待机显存余量', due_at: Math.floor(Date.now() / 1000) + 1800, chat_id: 'sim-chat-01' },
  ];
  let simNotes = [
    { id: 1, text: '核对 550W 光学单眼与 3D 工程线框切屏延迟', archived: false, version: 1, updated_at: '2026-12-05T10:15:00Z' },
    { id: 2, text: '完成 WE2 5 场景预设与双角色门禁验收', archived: false, version: 1, updated_at: '2026-12-06T08:30:00Z' },
  ];
  let simSagEvents = [
    { id: 101, title: '550W 光学传感器规格', content: 'Optical-TOF 72 刻度环形阵列，支持 standby / observe / takeover 三态联动。', source: 'doc', created_at: '2026-12-04T11:00:00Z' },
    { id: 102, title: '显存互斥调度策略', content: '8GiB 显存单卡运行，日常短回复优先流式引擎，长文朗诵切换 OmniVoice。', source: 'note', created_at: '2026-12-05T16:40:00Z' },
  ];
  let simVoiceprint = {
    enabled: false,
    strictness: 'standard',
    model_available: true,
    active: false,
    sample_count: 0,
    max_samples: 5,
    samples: [],
  };
  let simPronunciations = [
    { term: '550W', spoken: '五五零达不溜', model: 'omnivoice' },
    { term: 'MOSS', spoken: '莫斯', model: 'omnivoice' },
    { term: 'UEG', spoken: '联合政府', model: 'omnivoice' },
  ];
  let simMusicPrefs = { favorite_ids: ['sim-media-01'], disliked_ids: [] };
  let simOnlineMusicCfg = {
    enabled: true, lrclib_enabled: true, audius_enabled: true, archive_enabled: true,
    radio_enabled: true, jamendo_enabled: false, has_jamendo_client_id: false,
    navidrome_enabled: false, navidrome_url: '', navidrome_user: '', has_navidrome_password: false,
  };
  let simSoul = {
    profile: [
      { key: 'operator_title', value: '操作员', category: 'identity', confidence: 0.96 },
      { key: 'work_city', value: '上海', category: 'location', confidence: 0.92 },
    ],
    beliefs: [
      { id: 1, key: 'vram_mutex', scope: 'hardware', statement: '8GiB 显存单卡严禁同时常驻两个重型语音模型。', confidence: 0.98, status: 'active' },
      { id: 2, key: 'concise_reply', scope: 'style', statement: '汇报优先简洁工程数据，不堆砌客套。', confidence: 0.91, status: 'active' },
    ],
  };
  let simRsiLessons = [
    { id: 1, scope: 'media', rule: '收到浏览器 playback started 回执后才标记播放中', confidence: 0.95, applied_count: 4, helped_count: 4, failed_count: 0 },
    { id: 2, scope: 'voice', rule: '长文朗诵路由至 OmniVoice，短句交互优先流式引擎', confidence: 0.92, applied_count: 8, helped_count: 8, failed_count: 0 },
  ];
  let simSagFolders = [
    { id: 1, path: 'F:\\moss\\docs', label: 'MOSS Docs', recursive: true, file_count: 14, last_synced_at: '2026-12-06T08:00:00Z' },
  ];
  let simHermesBridge = {
    enabled: false, base_url: 'http://127.0.0.1:8642', model: 'hermes-agent', has_api_key: false,
    pending_proposals: [
      { id: 1, name: 'daily_gpu_audit', description: '每日检查 8GiB 显存温度与负载阈值', status: 'pending' },
    ],
  };
  let simScreenCompanion = { enabled: false, interval_s: 30, blocked_apps: ['KeePass', '1Password'], max_chars: 680, allow_remote_capture: false };
  let simHeartbeatRules = [
    { id: 1, slug: 'morning-briefing-0830', name: '晨间态势简报', kind: 'morning_briefing', schedule_expr: 'daily:08:30', enabled: true },
  ];
  let simProactiveCfg = { enabled: true, quiet_start: '23:00', quiet_end: '07:30', crit_bypass: true, muted_kinds: [] };
  let simProactiveAlerts = [];
  let simJobs = [];
  let simWatchers = [];
  let simRoutines = [
    { id: 'rt-01', name: '显存健康巡检', schedule: 'interval:60m', action_kind: 'hardware_guard', enabled: true },
  ];
  let simSkills = [
    { id: 1, name: '550W 状态快检', description: '汇总 CPU/VRAM/电池与语音引擎状态', prompt: '汇报当前 550W 主机状态与语音通道就绪度', category: 'system' },
  ];
  let simUserPrefs = { locale: 'zh-CN', tts_enabled: true };
  let simAuthUsers = [
    { code: 'MOSS', role: 'CS', is_admin: true, label: '最高管理员', disabled: false, pref_count: 4 },
    { code: 'TEST', role: 'C', is_admin: false, label: '访客操作员', disabled: false, pref_count: 1 },
  ];
  let simAuthCfg = { enabled: true, scope: 'lan', lan_cs_local_only: false, has_admin_pass: false };
  let simIotCfg = { ha_enabled: false, ha_url: '', ha_mode: 'dry_run', ha_token_configured: false };
  let simHaEntities = [
    { entity_id: 'light.study_desk', friendly_name: '书桌控制台灯带', state: 'on' },
    { entity_id: 'switch.550w_cooling_fan', friendly_name: '550W 辅助散热风扇', state: 'off' },
  ];
  let simMcpServers = [
    { name: 'local-clock', transport: 'stdio', enabled: true, status: 'ready' },
  ];
  let simConsoleProviders = [
    { id: 'deepseek', label: 'DeepSeek', base_url: 'https://api.deepseek.com', model: 'deepseek-chat', available: true, has_key: true },
    { id: 'aliyun', label: '百炼 Qwen', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', available: true, has_key: true },
    { id: 'kimi', label: 'Kimi', base_url: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', available: true, has_key: false },
  ];
  let simLibrarySources = [
    { id: 'library-sim01', label: '550W 示例曲库', kind: 'local', path: 'E:\\Music', state: 'ready', count: 3 },
  ];

  function buildQuerySuffix(params = {}) {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && String(v) !== '') sp.set(k, String(v));
    }
    const qsText = sp.toString();
    return qsText ? `?${qsText}` : '';
  }

  function isCsRole() {
    if (mode === 'simulated') return currentAuth.role === 'CS';
    const role = currentAuth.role || (typeof document !== 'undefined' ? document.body?.dataset?.authRole : '') || '';
    return role === 'CS';
  }

  function requireCsGuard(featureName) {
    if (!isCsRole()) {
      const err = new Error(`当前为 C 级普通权限，${featureName}需 CS 管理员授权。`);
      err.status = 403;
      err.localGuard = true;
      throw err;
    }
  }

  function syncAuthDom(auth) {
    currentAuth = {
      enabled: Boolean(auth?.enabled ?? true),
      scope: auth?.scope || 'lan',
      authorized: Boolean(auth?.authorized),
      code: String(auth?.code || ''),
      role: String(auth?.role || ''),
      is_admin: auth?.role === 'CS' || Boolean(auth?.is_admin),
      via: auth?.via || '',
      last_chat_id: auth?.last_chat_id || '',
      prefs: auth?.prefs || {},
      registered_users: Number(auth?.registered_users || 0),
    };
    if (typeof document !== 'undefined' && document.body) {
      if (currentAuth.role) document.body.dataset.authRole = currentAuth.role;
      else delete document.body.dataset.authRole;
      if (currentAuth.code) document.body.dataset.authCode = currentAuth.code;
      else delete document.body.dataset.authCode;
    }
    if (currentAuth.role !== 'CS') {
      unsubscribeLogs();
    }
    onAuth?.(currentAuth);
  }

  function wanderValue(val, min, max, step) {
    const delta = (nextRand() * 2 - 1) * step;
    return Math.max(min, Math.min(max, val + delta));
  }

  function buildSimDevice(time = new Date()) {
    const usedRatio = simHw.vramUsedMib / simHw.vramTotalMib;
    return {
      cpu_percent: Math.round(simHw.cpu),
      memory: {
        available: Math.round(simHw.ramAvailGb * GIB),
        total: Math.round(simHw.ramTotalGb * GIB),
      },
      gpu: {
        name: 'RTX 3070 Ti Laptop',
        percent: Math.round(Math.min(99, Math.max(8, usedRatio * 92))),
        vram_used_mib: Math.round(simHw.vramUsedMib),
        vram_total_mib: simHw.vramTotalMib,
        memory_used_mb: Math.round(simHw.vramUsedMib),
        memory_total_mb: simHw.vramTotalMib,
        temperature_c: Math.round(simHw.gpuTemp),
      },
      battery: {
        present: true,
        percent: Math.round(simHw.bat),
        ac: Boolean(simHw.ac),
        charging: Boolean(simHw.charging),
      },
      disk: {
        drive: 'C:',
        free: Math.round(simHw.diskFreeGb * GIB),
        total: Math.round(simHw.diskTotalGb * GIB),
      },
      sampled_at: time.toISOString(),
    };
  }

  function buildSimReadiness() {
    const isDegraded = simBeat.id === 'degraded' || simBeat.id === 'critical';
    const isCrit = simBeat.id === 'critical';
    const subsystems = [
      { id: 'llm', state: isCrit ? 'crit' : 'ok', badge: (currentState.model_id || 'deepseek').toUpperCase(), detail: `${currentState.model || 'DeepSeek-V3'} · 2 failover` },
      { id: 'voice', state: 'ok', badge: simVoiceActive.toUpperCase(), detail: 'gpu:idle · 144K lexicon ready' },
      { id: 'smart_turn', state: 'ok', badge: '0 MiB VRAM', detail: 'smart-turn-v3.2-cpu · onnx · 0 MiB VRAM' },
      { id: 'realtime_live', state: isDegraded ? 'warn' : 'ok', badge: isDegraded ? 'LOCAL ONLY' : 'LIVE READY', detail: 'qwen-audio-3.0-realtime-plus' },
      { id: 'affect', state: 'ok', badge: '18 TAGS · 5 FAM', detail: '18-tag affect engine · 5-family resonance ready' },
      { id: 'memory_cognition', state: 'ok', badge: isCsRole() ? '3/3 ACTIVE' : 'READY', detail: isCsRole() ? `Soul 6B/4P · SAG ${simSagEvents.length}E · RSI 3L` : 'Soul · SAG · RSI initialized (redacted)' },
      { id: 'desktop_shell', state: 'ok', badge: 'TAURI V2', detail: 'Win/macOS/Linux · Tauri v2 & icons ready' },
    ];
    const readyCount = subsystems.filter((s) => s.state === 'ok' || s.state === 'data').length;
    const score = Math.round((readyCount / subsystems.length) * 100);
    return {
      status: isDegraded ? 'degraded' : 'nominal',
      score,
      ready_count: readyCount,
      total_count: subsystems.length,
      subsystems,
      checked_at: new Date().toISOString().slice(0, 19) + 'Z',
    };
  }

  function buildSimTurnsForBeat(beat) {
    const now = Date.now();
    const base = [
      {
        id: 'sim-turn-1',
        chat_id: 'sim-chat-01',
        created_at: new Date(now - 95000).toISOString(),
        replied_at: new Date(now - 93000).toISOString(),
        user: '汇报当前 550W 主机状态、电量与可用内存。',
        status: 'replied',
        source: 'context',
        reply: '本机 550W 核心在线。处理器负载 **24%**，可用内存 **20.4 GiB / 32 GiB**，电池 **96%**（外接供电）。\n\n```json\n{\n  "node": "550W-CN-01",\n  "vram_budget_mib": 8192,\n  "status": "NOMINAL"\n}\n```',
        local_overview: [
          { kind: 'clock', reply: '2026年12月06日 · 标称时钟同步' },
          { kind: 'battery', reply: '电量 96%（外接供电）' },
          { kind: 'volume', reply: '系统音量 64%' },
        ],
        trace: {
          route: 'local',
          provider: 'local',
          model: 'direct-telemetry',
          reply_ms: 42,
          tools: [{ name: 'host_status', label: '本机硬件遥测', ms: 18 }],
          soul_hits: [{ key: 'tone', value: '550W 简洁回报' }],
          sag_hits: [{ id: 101, title: '550W 光学传感器规格' }],
          rsi_applied: [],
          rsi_suppressed: [],
        },
        suggestions: [
          { label: '查询上海明日天气', prompt: '明天上海天气怎么样？', kind: 'weather' },
          { label: '点播流浪地球原声', prompt: '播放带你去流浪', kind: 'media' },
          { label: '创建巡检草稿', prompt: '保存一份草稿：550W 冷却与显存巡检清单', kind: 'system' },
        ],
        cloud_requests: { total: 0, by_provider: {} },
      },
      {
        id: 'sim-turn-2',
        chat_id: 'sim-chat-01',
        created_at: new Date(now - 42000).toISOString(),
        replied_at: new Date(now - 40000).toISOString(),
        user: '明天上海天气怎么样？',
        status: 'replied',
        source: 'weather',
        reply: '上海明天局部多云，最低 **11 °C**，最高 **18 °C**，降水概率 **20%**，东北风 14.2 km/h。',
        weather: {
          source: '中国气象局 NMC',
          city: '上海',
          location_kind: 'city',
          latitude: 31.2304,
          longitude: 121.4737,
          date: '2026-12-07',
          condition: '局部多云',
          temperature_min: 11,
          temperature_max: 18,
          precipitation_probability: 20,
          wind_speed: 14.2,
          days: [
            { date: '2026-12-06', code: 1, condition: '大致晴朗', temperature_min: 10, temperature_max: 19, precipitation_probability: 10 },
            { date: '2026-12-07', code: 2, condition: '局部多云', temperature_min: 11, temperature_max: 18, precipitation_probability: 20 },
            { date: '2026-12-08', code: 61, condition: '小雨', temperature_min: 9, temperature_max: 15, precipitation_probability: 65 },
          ],
        },
        trace: {
          route: 'direct_rule',
          provider: 'nmc',
          model: 'weather-forecast',
          reply_ms: 116,
          tools: [{ name: 'weather_forecast', label: '气象局预报查询', ms: 102 }],
          soul_hits: [],
          sag_hits: [],
          rsi_applied: [],
          rsi_suppressed: [],
        },
        cloud_requests: { total: 0, by_provider: {} },
      },
    ];

    if (beat.id === 'thinking') {
      base.push({
        id: 'sim-turn-3',
        chat_id: 'sim-chat-01',
        created_at: new Date(now - 2500).toISOString(),
        user: '交叉比对 SAG 知识图谱与本机语音显存策略。',
        status: 'thinking',
        partial_reply: '正在检索 SAG 知识图谱并核对 8GiB 显存互斥槽位…',
        tool_trace: [
          { name: 'sag_search', label: 'SAG 知识图谱检索', status: 'ok', ms: 34 },
          { name: 'vram_probe', label: '显存占用探测', status: 'running', ms: 0 },
        ],
      });
    } else if (beat.id === 'speaking') {
      base.push({
        id: 'sim-turn-3',
        chat_id: 'sim-chat-01',
        created_at: new Date(now - 4500).toISOString(),
        replied_at: new Date(now - 1000).toISOString(),
        user: '简短播报 550W 值守状态。',
        status: 'replied',
        reply: '550W 光学单眼与语音引擎全链路标称，随时待命执行操作员指令。',
        trace: { route: 'cloud', provider: 'deepseek', model: 'deepseek-chat', reply_ms: 380, tools: [] },
        cloud_requests: { total: 1, by_provider: { deepseek: 1 } },
      });
    } else if (beat.warnDraft) {
      base.push({
        id: 'sim-turn-3',
        chat_id: 'sim-chat-01',
        created_at: new Date(now - 5000).toISOString(),
        user: '保存一份本地草稿：高负载散热与显存互斥核对清单',
        status: 'pending',
        preview: '高负载散热与显存互斥核对清单',
      });
    } else if (beat.linkLost) {
      base.push({
        id: 'sim-turn-3',
        chat_id: 'sim-chat-01',
        created_at: new Date(now - 3000).toISOString(),
        user: '同步长期记忆并刷新后端遥测链路。',
        status: 'error',
        error: '本机服务 127.0.0.1:18221 暂不可达，已切入离线演练保护。',
      });
    }
    return base;
  }

  function buildSimLiveOps() {
    const isThinking = simBeat.id === 'thinking';
    const activeTools = isThinking
      ? [
          { name: 'sag_search', label: 'SAG 知识图谱检索', status: 'ok', ms: 34 },
          { name: 'vram_probe', label: '显存占用探测', status: 'running', ms: 0 },
        ]
      : [];
    return {
      phase: simBeat.phase,
      active_tools: activeTools,
      thinking: isThinking
        ? {
            active: true,
            stage: 'tools',
            stages: ['perceive', 'memory', 'route', 'tools', 'synthesize', 'affect'],
            active_tools: ['sag_search', 'vram_probe'],
          }
        : { active: false, stage: 'idle', stages: [], active_tools: [] },
    };
  }

  function emitSimSnapshot(time = new Date(), { initial = false } = {}) {
    simRevision += 1;
    const activeTurns = simTurnsByChat[simActiveChatId] || [];
    const state = {
      revision: simRevision,
      chat_id: simActiveChatId,
      owner_code: currentAuth.code || 'MOSS',
      agent_mode: 'holojarvis',
      model_id: currentState.model_id || 'deepseek',
      model: currentState.model || 'DeepSeek-V3',
      personality_id: currentState.personality_id || 'partner',
      personalities: SIM_PERSONALITIES,
      tactical_mode: simTacticalMode,
      mission_preset: simActivePreset,
      memory_backend: 'sqlite',
      live_ops: buildSimLiveOps(),
      chats: simChats.map((c) => ({ ...c })),
      memories: simMemories.map((m) => ({ ...m })),
      timers: simTimers.map((t) => ({ ...t })),
      turns: activeTurns.map((tr) => ({ ...tr })),
    };
    currentState = state;
    onState?.(state, { simulated: true, initial });

    const dev = buildSimDevice(time);
    latestDevice = dev;
    onDevice?.(dev, { simulated: true, stale: Boolean(simBeat.linkLost) });
  }

  function stopSimFeed() {
    if (simTimer) {
      clearInterval(simTimer);
      simTimer = 0;
    }
  }

  function startSimFeed() {
    stopSimFeed();
    if (paused || mode !== 'simulated') return;
    simTimer = setInterval(() => {
      if (paused || mode !== 'simulated') return;
      if (simBeat.id === 'nominal' || simBeat.id === 'listening' || simBeat.id === 'speaking') {
        simHw.cpu = wanderValue(simHw.cpu, Math.max(8, simBeat.cpu - 6), Math.min(72, simBeat.cpu + 6), 2.4);
        simHw.ramAvailGb = wanderValue(simHw.ramAvailGb, 15.0, 23.0, 0.25);
        simHw.vramUsedMib = wanderValue(simHw.vramUsedMib, Math.max(900, simBeat.vramUsedMib - 180), Math.min(7600, simBeat.vramUsedMib + 180), 48);
      }
      const dev = buildSimDevice(new Date());
      latestDevice = dev;
      onDevice?.(dev, { simulated: true, stale: Boolean(simBeat.linkLost) });
    }, 1000);
  }

  function enterSimulated(targetBeat = simBeat) {
    stopLiveStreams();
    identityVersion += 1;
    mode = 'simulated';
    const resolved = typeof targetBeat === 'string'
      ? (BEATS.find((b) => b.id === targetBeat) || BEATS[0])
      : (targetBeat || BEATS[0]);
    simBeat = resolved;
    simHw = { ...resolved, ramTotalGb: 32.0, diskTotalGb: 238.0 };
    if (!simTurnsByChat['sim-chat-01'] || targetBeat !== undefined) {
      simTurnsByChat['sim-chat-01'] = buildSimTurnsForBeat(resolved);
    }
    if (!simTurnsByChat['sim-chat-02']) {
      simTurnsByChat['sim-chat-02'] = [
        {
          id: 'sim-turn-c2-1',
          chat_id: 'sim-chat-02',
          created_at: new Date(Date.now() - 180000).toISOString(),
          replied_at: new Date(Date.now() - 178000).toISOString(),
          user: '确认太空电梯曲库与气象接口映射。',
          status: 'replied',
          reply: '本地媒体与气象代理路由均已映射完毕。',
          cloud_requests: { total: 0, by_provider: {} },
        },
      ];
    }
    if (!currentAuth.authorized) {
      syncAuthDom({ enabled: true, scope: 'lan', authorized: true, code: 'MOSS', role: 'CS', is_admin: true, via: 'simulated' });
    } else {
      onAuth?.(currentAuth);
    }
    onModels?.({ selected: currentState.model_id || 'deepseek', models: SIM_MODELS_LIST.map((m) => ({ ...m })) });
    onReadiness?.(buildSimReadiness());
    emitSimSnapshot(new Date(), { initial: true });
    onBeat?.(resolved);
    onLink?.({ mode: 'simulated', online: !resolved.linkLost, beatId: resolved.id });
    const lvl = resolved.id === 'critical' ? 'crit' : resolved.id === 'degraded' ? 'warn' : resolved.id === 'nominal' ? 'ok' : 'info';
    onLog?.({ time: Date.now(), source: 'SIM', text: `Simulation active · beat=${resolved.id.toUpperCase()}`, level: lvl });
    startSimFeed();
  }

  function unsubscribeLogs() {
    if (runtimeLogSource) {
      try { runtimeLogSource.close(); } catch {}
      runtimeLogSource = null;
    }
  }

  function subscribeLogs() {
    if (mode !== 'live' || !isCsRole()) return false;
    if (runtimeLogSource) return true;
    const connection = connectionVersion;
    const es = new EventSource('/api/runtime-log/stream');
    runtimeLogSource = es;
    es.onmessage = (ev) => {
      if (connection !== connectionVersion || runtimeLogSource !== es) return;
      try {
        const entry = JSON.parse(ev.data);
        if (typeof entry.text === 'string') {
          onLog?.({
            time: entry.time || Date.now(),
            source: entry.source || 'CORE',
            text: entry.text,
            level: entry.level || (entry.error ? 'warn' : 'info'),
            file: entry.file || null,
          });
        }
      } catch {
        // Ignore malformed log frames
      }
    };
    es.onerror = () => {
      if (connection !== connectionVersion || runtimeLogSource !== es) return;
      unsubscribeLogs();
    };
    return true;
  }

  function stopLiveStreams() {
    connectionVersion += 1;
    stopSimFeed();
    if (eventSource) {
      try { eventSource.close(); } catch {}
      eventSource = null;
    }
    unsubscribeLogs();
    if (deviceTimer) {
      clearInterval(deviceTimer);
      deviceTimer = 0;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = 0;
    }
  }

  async function pollDeviceStatus() {
    if (paused || (typeof document !== 'undefined' && document.hidden) || mode !== 'live' || !currentAuth.authorized) return;
    const connection = connectionVersion;
    try {
      const resp = await fetch('/api/device-status', { cache: 'no-store' });
      if (connection !== connectionVersion) return;
      if (resp.status === 401) {
        if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('moss-auth-required'));
        return;
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (connection !== connectionVersion) return;
      latestDevice = data;
      onDevice?.(data, { simulated: false, stale: false });
    } catch {
      if (connection === connectionVersion) {
        onDevice?.(latestDevice, { simulated: false, stale: true });
      }
    }
  }

  async function fetchModels() {
    if (mode === 'simulated') {
      const data = { selected: currentState.model_id || 'deepseek', models: SIM_MODELS_LIST.map((m) => ({ ...m })) };
      onModels?.(data);
      return data;
    }
    if (mode !== 'live') return { selected: currentState.model_id || '', models: [] };
    const data = await apiJson('/api/models');
    onModels?.(data);
    return data;
  }

  async function fetchReadiness() {
    if (mode === 'simulated') {
      const data = buildSimReadiness();
      onReadiness?.(data);
      return data;
    }
    if (mode !== 'live') return null;
    const data = await apiJson('/api/system/readiness');
    onReadiness?.(data);
    return data;
  }

  async function refreshAuth() {
    if (mode === 'simulated') {
      onAuth?.(currentAuth);
      return currentAuth;
    }
    const data = await apiJson('/api/auth/status');
    syncAuthDom(data);
    return currentAuth;
  }

  async function connectLive({ reset = false } = {}) {
    stopLiveStreams();
    const connection = connectionVersion;
    const leavingSim = mode === 'simulated';
    if (reset || leavingSim) identityVersion += 1;
    if (reset || leavingSim) {
      currentState = {
        revision: -1,
        chat_id: '',
        owner_code: '',
        model: '',
        model_id: '',
        personality_id: 'partner',
        personalities: SIM_PERSONALITIES,
        turns: [],
        chats: [],
        memories: [],
        timers: [],
      };
      latestDevice = null;
      streamInitial = true;
      onState?.(currentState, { simulated: false, initial: true });
      if (leavingSim) onDevice?.(null, { simulated: false, stale: true });
    } else {
      currentState = { ...currentState, revision: -1 };
    }

    mode = 'connecting';
    onLink?.({ mode: 'connecting', online: false, beatId: 'live' });

    try {
      const healthResp = await fetch('/api/health', { cache: 'no-store' });
      if (!healthResp.ok) throw new Error('Backend offline');
      const health = await healthResp.json();
      if (connection !== connectionVersion) return;
      if (health.ok !== true || health.status !== 'ok') throw new Error('Backend offline');
    } catch {
      if (connection !== connectionVersion) return;
      mode = 'offline';
      onLink?.({ mode: 'offline', online: false, beatId: 'live' });
      onLog?.({ time: Date.now(), source: 'LINK', text: 'MOSS backend unavailable · retry scheduled', level: 'warn' });
      reconnectTimer = setTimeout(tryProbeLive, 10000);
      return;
    }

    // Check auth status BEFORE opening protected streams so C-role never hits 403 and unauthorized never spams 401.
    mode = 'live';
    try {
      const authResp = await fetch('/api/auth/status', { cache: 'no-store' });
      if (connection !== connectionVersion) return;
      if (authResp.ok) {
        const authData = await authResp.json();
        if (connection !== connectionVersion) return;
        syncAuthDom(authData);
        if (authData.enabled && !authData.authorized) {
          onLink?.({ mode: 'live', online: true, beatId: 'live', authRequired: true });
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('moss-auth-required'));
          }
          return;
        }
      }
    } catch {
      // Continue if auth status fails unexpectedly; SSE will report auth-required if needed.
    }

    streamInitial = true;
    const hostLabel = typeof location !== 'undefined' ? location.host : '127.0.0.1';
    onLink?.({ mode: 'live', online: true, beatId: 'live' });
    onLog?.({ time: Date.now(), source: 'LINK', text: `Connected to MOSS backend (${hostLabel})`, level: 'ok' });

    fetch('/api/state', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((s) => {
        if (connection === connectionVersion && mode === 'live' && streamInitial && Number.isFinite(s.revision)) {
          currentState = s;
          streamInitial = false;
          onState?.(s, { simulated: false, initial: true });
        }
      })
      .catch(() => {});

    void fetchModels().catch(() => {});
    void fetchReadiness().catch(() => {});
    void pollDeviceStatus();
    deviceTimer = setInterval(pollDeviceStatus, 5000);

    eventSource = new EventSource('/api/events?wake=1');
    eventSource.addEventListener('open', () => {
      if (connection !== connectionVersion) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = 0;
      }
      if (mode === 'offline') streamInitial = true;
      mode = 'live';
      onLink?.({ mode: 'live', online: true, beatId: 'live' });
      void pollDeviceStatus();
    });

    eventSource.addEventListener('state', (ev) => {
      if (connection !== connectionVersion) return;
      try {
        const next = JSON.parse(ev.data);
        const ownerChanged = Boolean(next.owner_code && currentState.owner_code && next.owner_code !== currentState.owner_code);
        if (streamInitial || ownerChanged || next.revision > currentState.revision) {
          currentState = next;
          const initial = streamInitial || ownerChanged;
          streamInitial = false;
          onState?.(next, { simulated: false, initial });
        }
      } catch (err) {
        onError?.(err.message);
      }
    });

    eventSource.addEventListener('auth-required', () => {
      if (connection !== connectionVersion) return;
      stopLiveStreams();
      syncAuthDom({ ...currentAuth, authorized: false, code: '', role: '', is_admin: false });
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('moss-auth-required'));
      }
    });

    eventSource.addEventListener('wake-offer', (ev) => {
      if (connection !== connectionVersion) return;
      onWakeOffer?.(ev.data);
    });

    eventSource.addEventListener('brain-alert', (ev) => {
      if (connection !== connectionVersion) return;
      try {
        const alert = JSON.parse(ev.data);
        onBrainAlert?.({ type: 'alert', alert });
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('moss-brain-alert', { detail: alert }));
        }
      } catch {
        // Ignore malformed alert payload
      }
    });

    eventSource.addEventListener('brain-alert-sync', (ev) => {
      if (connection !== connectionVersion) return;
      try {
        const sync = JSON.parse(ev.data);
        onBrainAlert?.({ type: 'sync', sync });
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('moss-brain-alert-sync', { detail: sync }));
        }
      } catch {
        // Ignore malformed alert sync payload
      }
    });

    eventSource.addEventListener('error', () => {
      if (connection !== connectionVersion) return;
      mode = 'offline';
      if (eventSource) {
        try { eventSource.close(); } catch {}
        eventSource = null;
      }
      unsubscribeLogs();
      onDevice?.(latestDevice, { simulated: false, stale: true });
      onLink?.({ mode: 'offline', online: false, beatId: 'live' });
      onLog?.({ time: Date.now(), source: 'SSE', text: 'Connection interrupted · retrying', level: 'warn' });
      void fetch('/api/auth/status', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((auth) => {
          if (connection !== connectionVersion) return;
          if (auth && auth.enabled && !auth.authorized) {
            stopLiveStreams();
            syncAuthDom(auth);
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('moss-auth-required'));
            }
          } else if (mode === 'offline' && !reconnectTimer) {
            reconnectTimer = setTimeout(tryProbeLive, 4000);
          }
        })
        .catch(() => {
          if (connection === connectionVersion && mode === 'offline' && !reconnectTimer) {
            reconnectTimer = setTimeout(tryProbeLive, 4000);
          }
        });
    });

    // Subscribe to backend runtime log stream strictly for CS admins (zero C-role 403).
    if (isCsRole()) {
      subscribeLogs();
    }
  }

  async function tryProbeLive() {
    if (mode !== 'offline') return;
    const connection = connectionVersion;
    let reachable = false;
    try {
      const r = await fetch('/api/health', { cache: 'no-store' });
      if (r.ok) {
        const h = await r.json();
        reachable = h.ok === true && h.status === 'ok';
      }
    } catch {
      reachable = false;
    }
    if (connection !== connectionVersion || mode !== 'offline') return;
    if (reachable) void connectLive();
    else reconnectTimer = setTimeout(tryProbeLive, 12000);
  }

  function acceptState(data) {
    if (
      mode === 'live'
      && Array.isArray(data?.turns)
      && Number.isFinite(data.revision)
      && !(data.owner_code && currentState.owner_code && data.owner_code !== currentState.owner_code)
      && data.revision >= currentState.revision
    ) {
      currentState = data;
      onState?.(data, { simulated: false, initial: false });
    }
  }

  function handleSimulatedAction(verb, body = {}) {
    const nowIso = new Date().toISOString();
    const turns = simTurnsByChat[simActiveChatId] || [];

    if (verb === 'message' && body.text) {
      simSeq += 1;
      const id = `sim-turn-${simSeq}`;
      const txt = String(body.text).trim();
      const isDraft = /草稿|draft/i.test(txt);
      const isWeather = /天气|气象|预报|weather/i.test(txt);
      const isMedia = /播放|听歌|点歌|音乐|歌曲|曲库|媒体|music|play\s/i.test(txt);
      const isHost = /几点|电量|音量|硬件|本机状态|cpu|内存|显存|status|battery/i.test(txt);

      const simMediaItems = [
        { media_id: 'sim-media-01', title: '带你去流浪', artist: '刘欢 · 流浪地球原声', kind: 'audio', duration_sec: 264, simulated: true },
        { media_id: 'sim-media-02', title: '冰雨', artist: '刘德华', kind: 'audio', duration_sec: 279, simulated: true },
        { media_id: 'sim-media-03', title: '星辰大海', artist: 'UEG 巡检播控样本', kind: 'audio', duration_sec: 218, simulated: true },
      ];

      const turn = {
        id,
        chat_id: simActiveChatId,
        created_at: nowIso,
        replied_at: nowIso,
        user: txt,
        status: 'replied',
        cloud_requests: { total: 0, by_provider: {} },
        trace: { route: 'simulated', provider: currentState.model_id || 'deepseek', model: currentState.model || 'DeepSeek-V3', reply_ms: 88, tools: [] },
      };

      if (isDraft) {
        turn.status = 'pending';
        turn.preview = txt.replace(/^.*[：:]/, '').trim() || txt;
      } else if (isMedia) {
        const picked = /冰雨|刘德华/.test(txt) ? simMediaItems[1] : simMediaItems[0];
        turn.reply = `已检索到 3 项本地媒体记录：《${picked.title}》— ${picked.artist}。`;
        turn.media = { title: '本机媒体库检索', items: simMediaItems, selected: picked, autoplay: false };
      } else if (isWeather) {
        const city = /北京/.test(txt) ? '北京' : /深圳/.test(txt) ? '深圳' : '上海';
        turn.reply = `${city}当前气象监测：局部多云，气温 11–18 °C，降水概率 20%，风速 14.2 km/h。`;
        turn.weather = {
          source: '中国气象局 NMC',
          city,
          condition: '局部多云',
          temperature_min: 11,
          temperature_max: 18,
          precipitation_probability: 20,
          wind_speed: 14.2,
          days: [
            { date: '2026-12-06', code: 1, condition: '大致晴朗', temperature_min: 10, temperature_max: 19, precipitation_probability: 10 },
            { date: '2026-12-07', code: 2, condition: '局部多云', temperature_min: 11, temperature_max: 18, precipitation_probability: 20 },
          ],
        };
      } else if (isHost) {
        turn.reply = `本机处理器负载 **${Math.round(simHw.cpu)}%**，可用内存 **${simHw.ramAvailGb.toFixed(1)} GiB**，显存 **${Math.round(simHw.vramUsedMib)} / ${simHw.vramTotalMib} MiB**，电池 **${Math.round(simHw.bat)}%**。`;
        turn.local_overview = [
          { kind: 'cpu', reply: `CPU ${Math.round(simHw.cpu)}%` },
          { kind: 'battery', reply: `电量 ${Math.round(simHw.bat)}%` },
        ];
      } else {
        turn.reply = `指令已接收（WE2 离线演练）：“${txt}”。接入本机后端 \`127.0.0.1:18221\` 后将自动切回真实 HoloJarvis 核心与语音通道。`;
      }

      simTurnsByChat[simActiveChatId] = [...turns, turn];
      emitSimSnapshot(new Date());
      onLog?.({ time: Date.now(), source: 'SIM', text: `Directive processed (${id})`, level: 'ok' });
      return currentState;
    }

    if (verb === 'media-select' && body.turn_id) {
      simTurnsByChat[simActiveChatId] = turns.map((tr) => {
        if (tr.id !== body.turn_id || !tr.media?.items?.length) return tr;
        const picked = tr.media.items.find((x) => x.media_id === body.media_id) || tr.media.items[(body.index || 1) - 1];
        return picked ? { ...tr, media: { ...tr.media, selected: picked, autoplay: true } } : tr;
      });
      emitSimSnapshot(new Date());
      return { ...currentState, selected_turn_id: body.turn_id };
    }

    if (verb === 'media-event') {
      return { ok: true };
    }

    if (verb === 'approve') {
      requireCsGuard('确认审批');
      simTurnsByChat[simActiveChatId] = turns.map((tr) => (
        tr.id === body.turn_id
          ? { ...tr, status: 'saved', receipt: { filename: `${tr.id}.txt`, text: tr.preview || 'Verified content' }, reply: '草稿已在离线演练中核验保存。' }
          : tr
      ));
      emitSimSnapshot(new Date());
      return currentState;
    }

    if (verb === 'cancel') {
      simTurnsByChat[simActiveChatId] = turns.map((tr) => (tr.id === body.turn_id ? { ...tr, status: 'cancelled' } : tr));
      emitSimSnapshot(new Date());
      return currentState;
    }

    if (verb === 'cancel-delegated' || verb === 'cancel-weather') {
      simTurnsByChat[simActiveChatId] = turns.map((tr) => {
        if (tr.id !== body.turn_id) return tr;
        const job = tr.delegated_job || (tr.weather_job ? { kind: 'weather', ...tr.weather_job } : null);
        return {
          ...tr,
          status: 'cancelled',
          ...(job ? { delegated_job: { ...job, status: 'cancelled' } } : {}),
          ...(tr.weather_job ? { weather_job: { ...tr.weather_job, status: 'cancelled' } } : {}),
        };
      });
      emitSimSnapshot(new Date());
      return currentState;
    }

    if (verb === 'new-chat') {
      simSeq += 1;
      const newId = `sim-chat-${simSeq}`;
      simChats = [{ id: newId, title: `新会话 #${simSeq}` }, ...simChats];
      simTurnsByChat[newId] = [];
      simActiveChatId = newId;
      emitSimSnapshot(new Date());
      return currentState;
    }

    if (verb === 'switch-chat' && body.id) {
      if (simChats.some((c) => c.id === body.id)) {
        simActiveChatId = body.id;
        if (!simTurnsByChat[simActiveChatId]) simTurnsByChat[simActiveChatId] = [];
        emitSimSnapshot(new Date());
      }
      return currentState;
    }

    if (verb === 'remember' && body.text) {
      simSeq += 1;
      simMemories = [{ id: `mem-${simSeq}`, text: String(body.text).trim(), source: 'panel', created_at: nowIso }, ...simMemories];
      emitSimSnapshot(new Date());
      return currentState;
    }

    if (verb === 'forget' && body.id) {
      simMemories = simMemories.filter((m) => m.id !== body.id);
      emitSimSnapshot(new Date());
      return currentState;
    }

    if (verb === 'select-model' && body.id) {
      requireCsGuard('切换推理模型');
      const found = SIM_MODELS_LIST.find((m) => m.id === body.id);
      currentState.model_id = body.id;
      currentState.model = found ? found.label : body.id;
      onModels?.({ selected: currentState.model_id, models: SIM_MODELS_LIST.map((m) => ({ ...m })) });
      onReadiness?.(buildSimReadiness());
      emitSimSnapshot(new Date());
      return currentState;
    }

    if (verb === 'select-personality' && body.id) {
      const valid = SIM_PERSONALITIES.find((p) => p.id === body.id);
      if (valid) currentState.personality_id = valid.id;
      emitSimSnapshot(new Date());
      return currentState;
    }

    return currentState;
  }

  async function postAction(verb, body = {}, { signal } = {}) {
    if (mode === 'simulated') {
      return handleSimulatedAction(verb, body);
    }
    if (mode !== 'live') throw new Error('MOSS 后端未连接。');
    if (verb === 'select-model' || verb === 'approve') {
      requireCsGuard(verb === 'select-model' ? '切换推理模型' : '审批草稿');
    }

    const origin = currentState;
    const identity = identityVersion;
    const scoped = ['message', 'cancel-weather', 'cancel-delegated', 'media-select'].includes(verb);
    const endpoint = `/api/${verb}`;
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const data = await resp.json().catch(() => ({}));
    if (
      identity !== identityVersion
      || origin.owner_code !== currentState.owner_code
      || (scoped && origin.chat_id !== currentState.chat_id)
    ) {
      return currentState;
    }
    if (resp.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('moss-auth-required'));
    }
    if (!resp.ok) {
      throw Object.assign(new Error(data.error || data.detail || `HTTP ${resp.status}`), {
        status: resp.status,
        deliveryUnknown: resp.status >= 500,
      });
    }
    if (scoped && !Array.isArray(data.turns)) {
      throw Object.assign(new Error('未收到完整的对话回执。'), { deliveryUnknown: true });
    }
    if (
      scoped
      && ((origin.chat_id && data.chat_id !== origin.chat_id)
        || (data.owner_code && origin.owner_code && data.owner_code !== origin.owner_code))
    ) {
      return currentState;
    }
    acceptState(data);
    if (verb === 'media-select') {
      return { ...data, selected_turn_id: resp.headers.get('X-Moss-Media-Turn') };
    }
    return data;
  }

  async function verifyAuth(codeOrPayload, passwordArg = '') {
    const payload = typeof codeOrPayload === 'object' && codeOrPayload !== null
      ? {
          code: String(codeOrPayload.code || '').trim().toUpperCase(),
          ...(codeOrPayload.password ? { password: String(codeOrPayload.password) } : {}),
        }
      : {
          code: String(codeOrPayload || '').trim().toUpperCase(),
          ...(passwordArg ? { password: String(passwordArg) } : {}),
        };

    if (!/^[A-Z0-9]{4}$/.test(payload.code)) {
      throw new Error('授权码须为 4 位字母或数字（不区分大小写）。');
    }

    if (mode === 'simulated') {
      const role = payload.code === 'MOSS' ? 'CS' : 'C';
      syncAuthDom({
        ok: true,
        authorized: true,
        enabled: true,
        scope: 'lan',
        code: payload.code,
        role,
        is_admin: role === 'CS',
        via: 'simulated',
      });
      onReadiness?.(buildSimReadiness());
      emitSimSnapshot(new Date());
      return currentAuth;
    }

    const data = await apiJson('/api/auth/verify', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    syncAuthDom(data);
    await connectLive({ reset: true });
    return currentAuth;
  }

  async function logoutAuth() {
    if (mode === 'simulated') {
      syncAuthDom({ enabled: true, scope: 'lan', authorized: false, code: '', role: '', is_admin: false, via: 'simulated' });
      return { ok: true, authorized: false };
    }
    const data = await apiJson('/api/auth/logout', { method: 'POST', body: JSON.stringify({}) });
    stopLiveStreams();
    syncAuthDom({ ...currentAuth, authorized: false, code: '', role: '', is_admin: false });
    try {
      await refreshAuth();
    } catch {
      // Keep logged-out state
    }
    return data;
  }

  async function selectModel(id) {
    requireCsGuard('切换推理模型');
    const res = await postAction('select-model', { id });
    void fetchModels().catch(() => {});
    void fetchReadiness().catch(() => {});
    return res;
  }

  async function attachFile({ name = 'attachment.bin', mime = '', prompt = '', chat_id = '', data_b64 = '' } = {}) {
    if (mode === 'simulated') {
      simSeq += 1;
      const nowIso = new Date().toISOString();
      const turns = simTurnsByChat[simActiveChatId] || [];
      const turn = {
        id: `sim-turn-${simSeq}`,
        chat_id: simActiveChatId,
        created_at: nowIso,
        replied_at: nowIso,
        user: prompt ? `${prompt} [附件: ${name}]` : `解析附件：${name}`,
        status: 'replied',
        reply: `已在离线演练中接收附件 **${name}**（\`${mime || 'application/octet-stream'}\`），接入真实后端后将自动走视觉/文档抽取与 SAG 入库。`,
        cloud_requests: { total: 0, by_provider: {} },
      };
      simTurnsByChat[simActiveChatId] = [...turns, turn];
      emitSimSnapshot(new Date());
      return currentState;
    }
    if (mode !== 'live') throw new Error('MOSS 后端未连接。');
    const data = await apiJson('/api/chat/attach', {
      method: 'POST',
      body: JSON.stringify({
        name,
        mime,
        prompt,
        chat_id: chat_id || currentState.chat_id,
        data_b64,
      }),
    });
    acceptState(data);
    return data;
  }

  async function fetchTacticalMode() {
    if (mode === 'simulated') {
      return {
        mode: simTacticalMode,
        modes: SIM_TACTICAL_MODES.map((m) => ({ ...m })),
        is_admin: isCsRole(),
      };
    }
    const data = await apiJson('/api/tactical-mode');
    return {
      ...data,
      mode: normalizeTacticalMode(data?.mode, 'companion'),
    };
  }

  async function setTacticalMode(nextMode) {
    const canonical = normalizeTacticalMode(nextMode);
    if (mode === 'simulated') {
      simTacticalMode = canonical;
      const spec = SIM_TACTICAL_MODES.find((m) => m.id === canonical) || SIM_TACTICAL_MODES[0];
      currentState.personality_id = spec.personality;
      emitSimSnapshot(new Date());
      return {
        mode: canonical,
        applied: {
          personality: spec.personality,
          dnd_changed: isCsRole(),
          sleep_timer_min: isCsRole() ? spec.sleep_timer_min : 0,
        },
        modes: SIM_TACTICAL_MODES.map((m) => ({ ...m })),
        is_admin: isCsRole(),
      };
    }
    const data = await apiJson('/api/tactical-mode', {
      method: 'POST',
      body: JSON.stringify({ mode: canonical }),
    });
    return {
      ...data,
      mode: normalizeTacticalMode(data?.mode, canonical),
      applied: data?.applied && typeof data.applied === 'object' ? data.applied : {},
    };
  }

  async function fetchPresets() {
    if (mode === 'simulated') {
      return {
        active: simActivePreset,
        count: SIM_PRESETS.length,
        presets: SIM_PRESETS.map((p) => ({ ...p })),
      };
    }
    return apiJson('/api/system/presets');
  }

  async function applyPreset(presetId) {
    const pid = String(presetId || '').trim().toLowerCase();
    if (mode === 'simulated') {
      const preset = SIM_PRESETS.find((p) => p.id === pid || p.code.toLowerCase() === pid) || SIM_PRESETS[0];
      simActivePreset = preset.id;
      const resolvedMode = normalizeTacticalMode(preset.tactical_mode, 'companion');
      simTacticalMode = resolvedMode;
      const modeSpec = SIM_TACTICAL_MODES.find((m) => m.id === resolvedMode) || SIM_TACTICAL_MODES[0];
      currentState.personality_id = modeSpec.personality;
      if (isCsRole() && preset.voice_backend) simVoiceActive = preset.voice_backend;
      emitSimSnapshot(new Date());
      return {
        ok: true,
        active: preset.id,
        mode: resolvedMode,
        applied: { personality: modeSpec.personality, dnd_changed: isCsRole(), sleep_timer_min: modeSpec.sleep_timer_min },
        preset: { ...preset },
        tactical_mode_applied: true,
        voice_backend_applied: isCsRole(),
      };
    }
    const data = await apiJson('/api/system/presets', {
      method: 'POST',
      body: JSON.stringify({ preset_id: pid }),
    });
    return {
      ...data,
      mode: normalizeTacticalMode(data?.mode || data?.preset?.tactical_mode, 'companion'),
      applied: data?.applied && typeof data.applied === 'object' ? data.applied : {},
    };
  }

  async function fetchBrainOverview() {
    if (mode === 'simulated') {
      return {
        owner_code: currentAuth.code || 'MOSS',
        is_admin: isCsRole(),
        soul: { stats: { beliefs: 6, profile: 4 } },
        sag: { event_count: simSagEvents.length, entity_count: 14 },
        rsi: { active_count: 3, cycle_count: 12 },
        memory_count: simMemories.length,
        timer_count: simTimers.length,
      };
    }
    return apiJson('/api/brain/overview');
  }

  async function fetchBrainTraces(limit = 16) {
    const n = Math.max(1, Math.min(16, Number(limit) || 16));
    if (mode === 'simulated') {
      const turns = simTurnsByChat[simActiveChatId] || [];
      const traces = turns
        .filter((tr) => tr.trace)
        .slice(-n)
        .map((tr) => ({ turn_id: tr.id, user: tr.user, created_at: tr.created_at, ...tr.trace }));
      return { owner_code: currentAuth.code || 'MOSS', traces, recent_traces: traces };
    }
    const qsTrace = `?limit=${encodeURIComponent(String(n))}`;
    return apiJson(`/api/brain/traces${qsTrace}`);
  }

  async function fetchNotes({ q = '', archived = false, before = 0 } = {}) {
    if (!isCsRole()) {
      return { items: [], before: 0, restricted: true };
    }
    if (mode === 'simulated') {
      const needle = String(q || '').trim().toLowerCase();
      const items = simNotes.filter((n) => Boolean(n.archived) === Boolean(archived) && (!needle || n.text.toLowerCase().includes(needle)));
      return { items: items.map((n) => ({ ...n })), before: 0 };
    }
    const params = new URLSearchParams({
      q: String(q || ''),
      archived: archived ? '1' : '0',
      before: String(before || 0),
    });
    const suffix = `?${params.toString()}`;
    return apiJson(`/api/notes${suffix}`);
  }

  async function saveNote({ note = null, action = 'edit', text = null } = {}) {
    requireCsGuard('编辑便签');
    if (mode === 'simulated') {
      const nowIso = new Date().toISOString();
      if (note && note.id != null) {
        let updated = null;
        simNotes = simNotes.map((item) => {
          if (item.id !== note.id) return item;
          updated = {
            ...item,
            text: text !== null ? String(text) : item.text,
            archived: action === 'archive' ? true : action === 'restore' ? false : item.archived,
            version: (item.version || 1) + 1,
            updated_at: nowIso,
          };
          return updated;
        });
        return { item: updated || { id: note.id, text: text || note.text, version: 2 } };
      }
      simSeq += 1;
      const created = { id: simSeq, text: String(text || '').trim(), archived: false, version: 1, updated_at: nowIso };
      simNotes = [created, ...simNotes];
      return { item: created };
    }
    const payload = note
      ? { version: note.version, action, ...(text === null ? {} : { text }) }
      : { text };
    const url = note ? `/api/notes/${encodeURIComponent(String(note.id))}` : '/api/notes';
    return apiJson(url, { method: 'POST', body: JSON.stringify(payload) });
  }

  async function dismissTimer(id) {
    requireCsGuard('消音或清除定时器');
    if (mode === 'simulated') {
      simTimers = simTimers.filter((tm) => String(tm.id) !== String(id));
      emitSimSnapshot(new Date());
      return { ok: true };
    }
    return apiJson('/api/timer-dismiss', {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
  }

  async function sagQuery(queryOrOpts, opts = {}) {
    requireCsGuard('检索 SAG 知识图谱');
    const payload = typeof queryOrOpts === 'object' && queryOrOpts !== null
      ? { query: String(queryOrOpts.query || ''), limit: queryOrOpts.limit ?? 6, hops: queryOrOpts.hops ?? 1, ...queryOrOpts }
      : { query: String(queryOrOpts || ''), limit: opts.limit ?? 6, hops: opts.hops ?? 1, ...opts };

    if (mode === 'simulated') {
      const needle = payload.query.trim().toLowerCase();
      const events = simSagEvents.filter((e) => !needle || e.title.toLowerCase().includes(needle) || e.content.toLowerCase().includes(needle));
      return { query: payload.query, events, items: events, count: events.length };
    }
    return apiJson('/api/sag/query', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async function sagIngest(payload = {}) {
    requireCsGuard('写入 SAG 知识图谱');
    if (mode === 'simulated') {
      simSeq += 1;
      const ev = {
        id: simSeq,
        title: String(payload.title || '手动入库条目'),
        content: String(payload.content || payload.file_path || ''),
        source: String(payload.source || 'doc'),
        created_at: new Date().toISOString(),
      };
      simSagEvents = [ev, ...simSagEvents];
      onReadiness?.(buildSimReadiness());
      return { event: ev, status: { event_count: simSagEvents.length } };
    }
    return apiJson('/api/sag/ingest', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async function fetchVoiceBackends() {
    if (mode === 'simulated') {
      return {
        active: simVoiceActive,
        can_edit: isCsRole(),
        streaming_url: simStreamingUrl,
        resident_gpu_backend: 'idle',
        backends: [
          { id: 'auto', label: 'Auto 智能路由', available: true, streaming: true },
          { id: 'omnivoice', label: 'OmniVoice 本地高保真', available: true, streaming: false },
          { id: 'cpu_onnx', label: 'Matcha CPU-ONNX', available: true, streaming: true },
          { id: 'cloud_tts', label: '百炼云端 TTS', available: true, streaming: true },
        ],
        realtime_live: { available: true, model: 'qwen-audio-3.0-realtime-plus' },
      };
    }
    return apiJson('/api/voice/backends');
  }

  async function updateVoiceBackends(payload = {}) {
    requireCsGuard('修改语音引擎配置');
    if (mode === 'simulated') {
      if (typeof payload.active === 'string' && payload.active.trim()) {
        simVoiceActive = payload.active.trim();
      }
      if ('streaming_url' in payload) {
        simStreamingUrl = String(payload.streaming_url || '');
      }
      onReadiness?.(buildSimReadiness());
      return fetchVoiceBackends();
    }
    return apiJson('/api/voice/backends', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async function probeVoiceBackend(backendOrPayload) {
    requireCsGuard('探测语音引擎');
    const payload = typeof backendOrPayload === 'string'
      ? { backend: backendOrPayload }
      : (backendOrPayload || {});
    if (mode === 'simulated') {
      const target = String(payload.backend || simVoiceActive || 'omnivoice');
      return {
        ok: true,
        backend: target,
        latency_ms: Math.round(18 + nextRand() * 24),
        detail: `${target} 模拟探针响应正常 · RTX 3070 Ti 8GiB 就绪`,
      };
    }
    return apiJson('/api/voice/backends/probe', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async function searchChats(q = '') {
    const clean = String(q || '').trim();
    if (mode === 'simulated') {
      const needle = clean.toLowerCase();
      const hits = [];
      if (needle) {
        for (const c of simChats) {
          const list = simTurnsByChat[c.id] || [];
          for (const tr of list) {
            const hay = `${tr.user || ''} ${tr.reply || ''}`;
            if (hay.toLowerCase().includes(needle)) {
              hits.push({
                chat_id: c.id,
                chat_title: c.title,
                turn_id: tr.id,
                created_at: tr.created_at || '',
                role: (tr.user || '').toLowerCase().includes(needle) ? 'user' : 'assistant',
                snippet: hay.slice(0, 96),
                user: (tr.user || '').slice(0, 80),
              });
            }
          }
        }
      }
      return { query: clean, hits, pinned_ids: [...simPinnedIds] };
    }
    const suffix = clean ? `?q=${encodeURIComponent(clean)}` : '';
    return apiJson(`/api/chats/search${suffix}`);
  }

  async function fetchChatPins() {
    if (mode === 'simulated') {
      return { pinned_ids: [...simPinnedIds] };
    }
    return apiJson('/api/chats/pins');
  }

  async function toggleChatPin(chatId, pinned = null) {
    const cid = String(chatId || '').trim();
    if (mode === 'simulated') {
      const next = pinned === null ? !simPinnedIds.includes(cid) : Boolean(pinned);
      simPinnedIds = next ? [cid, ...simPinnedIds.filter((x) => x !== cid)] : simPinnedIds.filter((x) => x !== cid);
      return { chat_id: cid, pinned: next, pinned_ids: [...simPinnedIds] };
    }
    const payload = pinned === null ? {} : { pinned: Boolean(pinned) };
    const url = `/api/chats/${encodeURIComponent(cid)}/pin`;
    return apiJson(url, { method: 'POST', body: JSON.stringify(payload) });
  }

  async function renameChat(chatId, title) {
    const cid = String(chatId || '').trim();
    const cleanTitle = String(title || '').trim();
    if (mode === 'simulated') {
      simChats = simChats.map((c) => (c.id === cid ? { ...c, title: cleanTitle || c.title } : c));
      emitSimSnapshot(new Date());
      return { chat_id: cid, title: cleanTitle, ok: true };
    }
    const url = `/api/chats/${encodeURIComponent(cid)}/rename`;
    return apiJson(url, { method: 'POST', body: JSON.stringify({ title: cleanTitle }) });
  }

  function exportChatUrl(chatId) {
    const cid = String(chatId || currentState.chat_id || '').trim();
    return `/api/chats/${encodeURIComponent(cid)}/export`;
  }

  async function fetchLocalCity() {
    if (mode === 'simulated') {
      return { city: '上海', province: '上海市', latitude: 31.2304, longitude: 121.4737, source: 'simulated' };
    }
    if (mode !== 'live') return null;
    try {
      const resp = await fetch('/fui/local-city', { cache: 'no-store' });
      return resp.ok ? await resp.json() : null;
    } catch {
      return null;
    }
  }

  async function fetchLocalWeather(lat, lon, city = '') {
    const latOk = lat !== null && lat !== undefined && String(lat).trim() !== '' && Number.isFinite(Number(lat));
    const lonOk = lon !== null && lon !== undefined && String(lon).trim() !== '' && Number.isFinite(Number(lon));
    if (!latOk || !lonOk) {
      return null;
    }
    const latNum = Number(lat);
    const lonNum = Number(lon);
    if (mode === 'simulated') {
      return {
        source: '中国气象局 NMC (SIM)',
        latitude: latNum,
        longitude: lonNum,
        current: { temperature: 16, condition: '局部多云', wind_speed: 14.2, precipitation_probability: 20 },
        days: [
          { date: '2026-12-06', condition: '大致晴朗', temperature_min: 10, temperature_max: 19, precipitation_probability: 10 },
          { date: '2026-12-07', condition: '局部多云', temperature_min: 11, temperature_max: 18, precipitation_probability: 20 },
        ],
      };
    }
    if (mode !== 'live') return null;
    const cityPart = typeof city === 'string' && city.trim() ? `&city=${encodeURIComponent(city.trim())}` : '';
    const suffix = `?lat=${encodeURIComponent(String(latNum))}&lon=${encodeURIComponent(String(lonNum))}${cityPart}`;
    return apiJson(`/fui/local-weather${suffix}`);
  }

  function normalizeSpeakArgs(textOrOpts, opts = {}) {
    const parseSpeed = (raw) => {
      if (raw === null || raw === undefined || raw === '') return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? Math.max(0.75, Math.min(1.35, Math.round(n * 100) / 100)) : undefined;
    };
    const readStoredRoom = () => {
      try {
        const raw = localStorage.getItem('moss.speech.space.percent') ?? localStorage.getItem('moss-fui.voice-spatial');
        if (raw === null || raw === '') return 100;
        const n = Number(raw);
        return Number.isFinite(n) ? Math.max(0, Math.min(150, Math.round(n / 5) * 5)) : 100;
      } catch {
        return 100;
      }
    };
    const parseRoom = (raw) => {
      if (raw === null || raw === undefined || raw === '') return readStoredRoom();
      const n = Number(raw);
      return Number.isFinite(n) ? Math.max(0, Math.min(150, Math.round(n))) : readStoredRoom();
    };
    if (textOrOpts && typeof textOrOpts === 'object') {
      return {
        clean: String(textOrOpts.text ?? textOrOpts.spoken ?? '').trim(),
        category: textOrOpts.category || opts.category || 'reply',
        room_amount: parseRoom(textOrOpts.room_amount ?? opts.room_amount),
        emotion: String(textOrOpts.emotion ?? opts.emotion ?? '').trim(),
        speed: parseSpeed(textOrOpts.speed ?? opts.speed),
        signal: textOrOpts.signal || opts.signal,
      };
    }
    return {
      clean: String(textOrOpts || '').trim(),
      category: opts.category || 'reply',
      room_amount: parseRoom(opts.room_amount),
      emotion: String(opts.emotion || '').trim(),
      speed: parseSpeed(opts.speed),
      signal: opts.signal,
    };
  }

  async function speakText(textOrOpts, opts = {}) {
    const { clean, category, room_amount, emotion, speed, signal } = normalizeSpeakArgs(textOrOpts, opts);
    if (!clean) throw new Error('播报文本不能为空。');
    if (mode === 'simulated') {
      return buildSimulatedWavBlob(0.7);
    }
    if (mode !== 'live') throw new Error('MOSS 后端未连接，无法合成语音。');
    const body = {
      text: clean,
      category,
      room_amount,
      ...(emotion ? { emotion } : {}),
      ...(speed !== undefined ? { speed } : {}),
    };
    const resp = await fetch('/api/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (resp.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('moss-auth-required'));
    }
    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${resp.status}`);
    }
    return resp.blob();
  }

  async function speakStream(textOrOpts, opts = {}) {
    const { clean, category, room_amount, emotion, speed, signal } = normalizeSpeakArgs(textOrOpts, opts);
    if (!clean || mode !== 'live') return null;
    const body = {
      text: clean,
      category,
      room_amount,
      ...(emotion ? { emotion } : {}),
      ...(speed !== undefined ? { speed } : {}),
    };
    const resp = await fetch('/api/speak-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (resp.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('moss-auth-required'));
    }
    if (resp.status === 409 || resp.status === 404 || resp.status === 405 || resp.status === 204) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${resp.status}`);
    }
    if (resp.headers.get('X-MOSS-Stream-Format') !== 'pcm_s16le' || !resp.body) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    return resp;
  }

  async function speakBatch(segments, opts = {}) {
    const rawList = Array.isArray(segments) ? segments : [segments];
    const texts = rawList
      .map((s) => (typeof s === 'string' ? s : (s?.spoken || s?.text || '')))
      .map((s) => String(s || '').trim())
      .filter(Boolean);
    if (!texts.length) return [];
    if (mode === 'simulated') {
      return texts.map(() => buildSimulatedWavBlob(0.55));
    }
    if (mode !== 'live') throw new Error('MOSS 后端未连接，无法批量合成语音。');
    const category = opts.category || 'reply';
    const roomAmount = Number.isFinite(Number(opts.room_amount))
      ? Math.max(0, Math.min(150, Math.round(Number(opts.room_amount))))
      : 100;
    const canBatch = texts.length === 2
      && ['reply', 'warm', 'verse', 'verse-warm'].includes(category)
      && texts.every((t) => t.length <= 160)
      && (texts[0].length + texts[1].length) <= 240;
    if (canBatch) {
      const payload = {
        texts,
        category,
        room_amount: roomAmount,
        ...(opts.emotion ? { emotion: opts.emotion } : {}),
        ...(Number.isFinite(Number(opts.speed)) ? { speed: Math.max(0.75, Math.min(1.35, Math.round(Number(opts.speed) * 100) / 100)) } : {}),
      };
      try {
        const resp = await fetch('/api/speak-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: opts.signal,
        });
        if (resp.status === 401 && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('moss-auth-required'));
        }
        if (resp.ok) {
          const form = await resp.formData();
          const blobs = texts.map((_, idx) => form.get(String(idx)));
          if (blobs.every((b) => b instanceof Blob && b.size > 0)) {
            return blobs;
          }
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err;
      }
    }
    const fallback = [];
    for (const txt of texts) {
      fallback.push(await speakText(txt, opts));
    }
    return fallback;
  }

  async function prepareSpeech(payload = {}) {
    if (!isCsRole()) return { ok: false, restricted: true };
    if (mode === 'simulated') return { ok: true, simulated: true };
    if (mode !== 'live') return { ok: false };
    const resp = await fetch('/api/prepare-speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    return {
      ok: resp.ok,
      micPrepared: resp.headers.get('X-MOSS-Mic-Prepared') === '1',
      sessionPrepared: resp.headers.get('X-MOSS-Session-Prepared') === '1',
    };
  }

  async function prepareVoice(payload = {}) {
    if (mode === 'simulated') return { ok: true, simulated: true };
    if (mode !== 'live') return { ok: false };
    const resp = await fetch('/api/prepare-voice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    return { ok: resp.ok };
  }

  async function getVoiceEmotions() {
    if (mode === 'simulated') {
      return { families: SIM_EMOTION_FAMILIES, emotions: SIM_EMOTIONS };
    }
    return apiJson('/api/voice/emotions');
  }

  async function getVoiceVramRouting(probe = false) {
    requireCsGuard('查看语音显存路由');
    if (mode === 'simulated') {
      return {
        ok: true,
        gpu_name: 'RTX 3070 Ti Laptop',
        total_vram_mib: 8192,
        free_vram_mib: Math.max(0, 8192 - Math.round(simHw.vramUsedMib)),
        recommended_backend: simVoiceActive,
        resident_gpu_backend: 'idle',
        cpu_onnx_ready: true,
      };
    }
    const suffix = probe ? '?probe=1' : '';
    return apiJson(`/api/voice/vram-routing${suffix}`);
  }

  async function getVoiceprint() {
    requireCsGuard('查看声纹门禁状态');
    if (mode === 'simulated') return { ...simVoiceprint, samples: simVoiceprint.samples.map((s) => ({ ...s })) };
    return apiJson('/api/voice/voiceprint');
  }

  async function enrollVoiceprint(wavBlob, name = '') {
    requireCsGuard('录入声纹样本');
    if (mode === 'simulated') {
      simSeq += 1;
      const sample = { id: simSeq, label: String(name || `声纹样本 #${simVoiceprint.samples.length + 1}`), duration_sec: 2.8 };
      simVoiceprint = {
        ...simVoiceprint,
        samples: [...simVoiceprint.samples, sample].slice(0, simVoiceprint.max_samples),
      };
      simVoiceprint.sample_count = simVoiceprint.samples.length;
      simVoiceprint.active = simVoiceprint.enabled && simVoiceprint.sample_count > 0;
      return { ok: true, status: { ...simVoiceprint }, sample };
    }
    const suffix = buildQuerySuffix({ label: String(name || '').trim() });
    const url = `/api/voice/voiceprint/enroll${suffix}`;
    const resp = await fetch(url, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'audio/wav' },
      body: wavBlob,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  async function verifyVoiceprint(wavBlob) {
    requireCsGuard('验证声纹样本');
    if (mode === 'simulated') {
      return { ok: true, gated: simVoiceprint.active, allowed: true, score: 0.84, threshold: 0.54, status: { ...simVoiceprint } };
    }
    const resp = await fetch('/api/voice/voiceprint/verify', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'audio/wav' },
      body: wavBlob,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  async function updateVoiceprintConfig(cfg = {}) {
    requireCsGuard('修改声纹门禁配置');
    if (mode === 'simulated') {
      if (typeof cfg.enabled === 'boolean') simVoiceprint.enabled = cfg.enabled;
      if (typeof cfg.strictness === 'string' && cfg.strictness) simVoiceprint.strictness = cfg.strictness;
      simVoiceprint.active = simVoiceprint.enabled && simVoiceprint.sample_count > 0;
      return { ...simVoiceprint };
    }
    return apiJson('/api/voice/voiceprint/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function resetVoiceprint(sampleId = null) {
    requireCsGuard('重置声纹样本');
    if (mode === 'simulated') {
      simVoiceprint.samples = sampleId == null
        ? []
        : simVoiceprint.samples.filter((s) => String(s.id) !== String(sampleId));
      simVoiceprint.sample_count = simVoiceprint.samples.length;
      simVoiceprint.active = simVoiceprint.enabled && simVoiceprint.sample_count > 0;
      return { ...simVoiceprint };
    }
    if (sampleId != null) {
      const sid = encodeURIComponent(String(sampleId));
      return apiJson(`/api/voice/voiceprint/samples/${sid}`, { method: 'DELETE' });
    }
    return apiJson('/api/voice/voiceprint/samples', { method: 'DELETE' });
  }

  async function getPronunciations(q = '') {
    requireCsGuard('查看发音词典');
    const needle = String(q || '').trim().toLowerCase();
    if (mode === 'simulated') {
      const entries = simPronunciations.filter((e) => !needle || e.term.toLowerCase().includes(needle) || e.spoken.toLowerCase().includes(needle));
      return { entries, stats: { total: simPronunciations.length, omnivoice: simPronunciations.length }, can_edit: true };
    }
    const data = await apiJson('/api/voice/pronunciations');
    if (!needle || !Array.isArray(data?.entries)) return data;
    return {
      ...data,
      entries: data.entries.filter((e) => String(e.term || '').toLowerCase().includes(needle) || String(e.spoken || '').toLowerCase().includes(needle)),
    };
  }

  async function savePronunciation(entry = {}) {
    requireCsGuard('保存发音词典词条');
    const term = String(entry.term || '').trim();
    const spoken = String(entry.spoken || '').trim();
    const model = entry.model === undefined ? 'omnivoice' : String(entry.model || '').trim();
    if (mode === 'simulated') {
      const idx = simPronunciations.findIndex((e) => e.term === term && (e.model || '') === model);
      const next = { term, spoken, ...(model ? { model } : {}) };
      if (idx >= 0) simPronunciations[idx] = next;
      else simPronunciations = [next, ...simPronunciations];
      return { entries: [...simPronunciations], stats: { total: simPronunciations.length }, can_edit: true };
    }
    const payload = { action: 'upsert', term, spoken, ...(model ? { model } : {}) };
    return apiJson('/api/voice/pronunciations', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function deletePronunciation(idOrEntry) {
    requireCsGuard('删除发音词典词条');
    const term = typeof idOrEntry === 'object' && idOrEntry !== null ? String(idOrEntry.term || '').trim() : String(idOrEntry || '').trim();
    const model = typeof idOrEntry === 'object' && idOrEntry !== null ? String(idOrEntry.model || '').trim() : '';
    if (mode === 'simulated') {
      simPronunciations = simPronunciations.filter((e) => !(e.term === term && (!model || (e.model || '') === model)));
      return { entries: [...simPronunciations], stats: { total: simPronunciations.length }, can_edit: true };
    }
    const payload = { action: 'delete', term, ...(model ? { model } : {}) };
    return apiJson('/api/voice/pronunciations', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function previewPronunciation(entryOrText) {
    requireCsGuard('预览发音词典改写');
    const payload = typeof entryOrText === 'string'
      ? { text: entryOrText, category: 'reply' }
      : { text: String(entryOrText?.text || entryOrText?.term || ''), category: entryOrText?.category || 'reply' };
    if (mode === 'simulated') {
      let spoken = payload.text;
      for (const e of simPronunciations) {
        if (e.term && e.spoken) spoken = spoken.split(e.term).join(e.spoken);
      }
      return { original: payload.text, spoken, tokens: [], stats: { total: simPronunciations.length } };
    }
    return apiJson('/api/voice/pronunciations/preview', { method: 'POST', body: JSON.stringify(payload) });
  }

  /* ── Media / Bilibili / Online Music ── */
  async function postMediaEvent(payload = {}) {
    return postAction('media-event', payload);
  }

  async function getMusicPrefs() {
    if (!isCsRole()) return { favorite_ids: [], disliked_ids: [], restricted: true };
    if (mode === 'simulated') return { ...simMusicPrefs };
    return apiJson('/api/music/prefs');
  }

  async function saveMusicPrefs(prefs = {}) {
    requireCsGuard('保存音乐偏好');
    if (mode === 'simulated') {
      const mid = String(prefs.media_id || '');
      if (mid) {
        simMusicPrefs.favorite_ids = prefs.status === 'favorite'
          ? [...new Set([mid, ...simMusicPrefs.favorite_ids])]
          : simMusicPrefs.favorite_ids.filter((x) => x !== mid);
      }
      return { ok: true, prefs: { ...simMusicPrefs } };
    }
    return apiJson('/api/music/prefs', { method: 'POST', body: JSON.stringify(prefs) });
  }

  async function getMediaLyrics(mediaId, { title = '', artist = '', signal } = {}) {
    const mid = String(mediaId || '').trim();
    if (!mid) return { media_id: '', has_lrc: false, lines: [] };
    if (mode === 'simulated') {
      return {
        media_id: mid,
        has_lrc: true,
        synced: true,
        source: 'simulated',
        lines: [
          { time: 0, text: `${title || '550W 原声轨道'} · 正在接入轨道频谱` },
          { time: 4, text: '无论最终结果如何，人类选择了希望' },
          { time: 10, text: 'MOSS 550W · 持续值守太阳系航道' },
        ],
      };
    }
    const suffix = buildQuerySuffix({ title, artist });
    const enc = encodeURIComponent(mid);
    return apiJson(`/api/media/${enc}/lyrics${suffix}`, { signal });
  }

  async function getBilibiliPages(bvid) {
    const clean = String(bvid || '').trim();
    if (mode === 'simulated') {
      return {
        ok: true,
        bvid: clean,
        pages: [
          { page: 1, part: '550W 架构演进实录 P1' },
          { page: 2, part: '全双工与声纹门禁演示 P2' },
        ],
      };
    }
    const suffix = buildQuerySuffix({ bvid: clean });
    return apiJson(`/api/video/bilibili/pages${suffix}`);
  }

  async function searchBilibili(q, limit = 6) {
    const query = String(q || '').trim();
    if (mode === 'simulated') {
      return {
        ok: true,
        query,
        items: [
          { bvid: 'BV1GJ411x7h7', title: `${query || '流浪地球'} · 550W 影像归档`, artist: 'BILIBILI', embed_kind: 'bilibili', provider: 'bilibili', duration_text: '04:12' },
        ],
      };
    }
    const suffix = buildQuerySuffix({ q: query, limit });
    return apiJson(`/api/video/bilibili/search${suffix}`);
  }

  async function getOnlineMusicConfig() {
    requireCsGuard('查看在线曲库配置');
    if (mode === 'simulated') return { ...simOnlineMusicCfg, is_admin: true };
    return apiJson('/api/online-music/config');
  }

  async function saveOnlineMusicConfig(cfg = {}) {
    requireCsGuard('保存在线曲库配置');
    if (mode === 'simulated') {
      const next = { ...simOnlineMusicCfg };
      for (const k of ['enabled', 'lrclib_enabled', 'audius_enabled', 'archive_enabled', 'radio_enabled', 'jamendo_enabled', 'navidrome_enabled', 'navidrome_url', 'navidrome_user']) {
        if (k in cfg) next[k] = cfg[k];
      }
      if (cfg.jamendo_client_id) next.has_jamendo_client_id = true;
      if (cfg.navidrome_password) next.has_navidrome_password = true;
      simOnlineMusicCfg = next;
      return { ...simOnlineMusicCfg, is_admin: true };
    }
    return apiJson('/api/online-music/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function pingOnlineMusic(payload = { target: 'navidrome' }) {
    requireCsGuard('探测在线曲库服务');
    if (mode === 'simulated') return { ok: true, count: 3, detail: '模拟在线曲库连通正常' };
    return apiJson('/api/online-music/ping', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function browseOnlineMusic(params = {}) {
    requireCsGuard('浏览在线曲库');
    if (mode === 'simulated') {
      return {
        items: [
          { id: 'pl-sim-01', name: 'UEG 巡航精选', artist: '550W Archive', song_count: 3 },
        ],
      };
    }
    const suffix = buildQuerySuffix(params);
    return apiJson(`/api/online-music/browse${suffix}`);
  }

  async function scrobbleOnlineMusic(payload = {}) {
    if (!isCsRole()) return { ok: false, restricted: true };
    if (mode === 'simulated') return { ok: true };
    return apiJson('/api/online-music/scrobble', { method: 'POST', body: JSON.stringify(payload) });
  }

  /* ── Vision / Desktop / Jev / Actions ── */
  async function visionToSag(payload = {}) {
    requireCsGuard('视觉入库 SAG');
    if (mode === 'simulated') {
      simSeq += 1;
      const ev = { id: simSeq, title: payload.title || '镜头识图记录', content: '离线演练：已完成画面要素抽取并写入 SAG。', source: 'vision', created_at: new Date().toISOString() };
      simSagEvents = [ev, ...simSagEvents];
      return { method: 'simulated', summary: ev.content, event: ev, sag: { event_count: simSagEvents.length } };
    }
    return apiJson('/api/context/vision-to-sag', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function askContextImage(payload = {}) {
    if (mode === 'simulated') {
      return handleSimulatedAction('message', { text: payload.text || '解析当前画面内容' });
    }
    const data = await apiJson('/api/context/image-question', { method: 'POST', body: JSON.stringify(payload) });
    acceptState(data);
    return data;
  }

  async function jevHandoff(payload = {}) {
    requireCsGuard('Jev 草稿交接');
    if (mode === 'simulated') return { status: 'filled', simulated: true };
    return apiJson('/api/context/jev-handoff', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function ocrImage(pngBlob) {
    requireCsGuard('OCR 图像识别');
    if (mode === 'simulated') return { text: '550W 光学识别示例文本' };
    const resp = await fetch('/api/context/ocr', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'image/png' },
      body: pngBlob,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  async function readDesktopWindow(payload = {}) {
    requireCsGuard('读取桌面窗口');
    const turnId = typeof payload === 'string' ? payload : String(payload?.turn_id || '').trim();
    if (mode === 'simulated') {
      return {
        ok: true,
        window_title: 'VS Code · agent-lab/prototype',
        text: 'MOSS 550W WE2 控制台演练窗口正文摘录：所有子系统遥测正常。',
        elements: [{ name: 'Save', control_type: 'Button' }],
      };
    }
    if (turnId) {
      const tid = encodeURIComponent(turnId);
      return apiJson(`/api/desktop/window-read/${tid}`);
    }
    const limit = Number(payload?.limit || 30);
    const suffix = buildQuerySuffix({ limit });
    const res = await apiJson(`/api/desktop/uia${suffix}`);
    const elements = Array.isArray(res?.elements) ? res.elements : [];
    const extracted = res?.text || elements.map((el) => [el.control_type, el.name, el.value].filter(Boolean).join(': ')).filter(Boolean).join('\n');
    return { ...res, text: extracted };
  }

  async function postTransportResult(payload = {}) {
    return postAction('transport-result', payload);
  }

  async function distillChatEssence(chatId) {
    const cid = String(chatId || currentState.chat_id || '').trim();
    if (!cid) throw new Error('缺少会话 ID');
    if (mode === 'simulated') {
      const turns = simTurnsByChat[cid] || [];
      const lines = turns.map((tr, i) => `${i + 1}. ${tr.user || ''} -> ${(tr.reply || '').slice(0, 80)}`);
      const summary = lines.length ? lines.join('\n') : '当前会话暂无有效对话轮次。';
      return { ok: true, chat_id: cid, summary, turns_count: turns.length };
    }
    let turns = cid === currentState.chat_id && Array.isArray(currentState.turns) ? currentState.turns : null;
    let exportText = '';
    if (!turns) {
      const url = exportChatUrl(cid);
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      exportText = await resp.text();
    } else {
      exportText = turns.map((tr, i) => `## #${i + 1}\n**OP**：${tr.user || ''}\n**MOSS**：${tr.reply || tr.error || ''}`).join('\n\n');
    }
    const chatMeta = (currentState.chats || []).find((c) => c.id === cid);
    const title = `会话精华 · ${chatMeta?.title || cid}`.slice(0, 60);
    if (isCsRole()) {
      const sagRes = await sagIngest({ title, content: exportText.slice(0, 4000), source: 'chat_digest', source_ref: `chat:${cid}` });
      return { ok: true, chat_id: cid, summary: exportText, ingested: true, event: sagRes?.event };
    }
    return { ok: true, chat_id: cid, summary: exportText, ingested: false };
  }

  /* ── Brain / Soul / RSI / SAG Sources / v11 Autonomy / Proactive ── */
  async function getSoul() {
    requireCsGuard('查看 Soul 人格与信念');
    if (mode === 'simulated') return { profile: [...simSoul.profile], beliefs: [...simSoul.beliefs] };
    return apiJson('/api/soul');
  }

  async function saveSoulProfile(profile = {}) {
    requireCsGuard('保存 Soul 用户画像');
    if (mode === 'simulated') {
      const key = String(profile.key || '').trim();
      const idx = simSoul.profile.findIndex((p) => p.key === key);
      const next = { key, value: String(profile.value || ''), category: profile.category || 'preference', confidence: 0.92 };
      if (idx >= 0) simSoul.profile[idx] = next;
      else if (key) simSoul.profile.push(next);
      return { trait: next, soul: { ...simSoul } };
    }
    return apiJson('/api/soul/profile', { method: 'POST', body: JSON.stringify(profile) });
  }

  async function deleteSoulProfile(key) {
    requireCsGuard('删除 Soul 用户画像');
    const k = String(key || '').trim();
    if (mode === 'simulated') {
      simSoul.profile = simSoul.profile.filter((p) => p.key !== k);
      return { removed: true, soul: { ...simSoul } };
    }
    const enc = encodeURIComponent(k);
    return apiJson(`/api/soul/profile/${enc}`, { method: 'DELETE' });
  }

  async function addSoulBelief(belief = {}) {
    requireCsGuard('写入 Soul 信念规则');
    if (mode === 'simulated') {
      simSeq += 1;
      const item = { id: simSeq, key: belief.key || `belief-${simSeq}`, scope: belief.scope || 'habit', statement: String(belief.statement || ''), confidence: 0.88, status: 'active' };
      simSoul.beliefs = [item, ...simSoul.beliefs];
      return { belief: item, soul: { ...simSoul } };
    }
    return apiJson('/api/soul/beliefs', { method: 'POST', body: JSON.stringify(belief) });
  }

  async function deleteSoulBelief(id) {
    requireCsGuard('删除 Soul 信念规则');
    if (mode === 'simulated') {
      simSoul.beliefs = simSoul.beliefs.filter((b) => String(b.id) !== String(id));
      return { removed: true, soul: { ...simSoul } };
    }
    const bid = encodeURIComponent(String(id));
    return apiJson(`/api/soul/beliefs/${bid}`, { method: 'DELETE' });
  }

  async function distillSoul() {
    requireCsGuard('蒸馏 Soul 记忆');
    if (mode === 'simulated') return { consolidation: { ok: true, profile_added: 0, episodes_added: 1 }, soul: { ...simSoul } };
    return apiJson('/api/soul/distill', { method: 'POST', body: '{}' });
  }

  async function exportSoul() {
    requireCsGuard('导出 Soul Markdown');
    if (mode === 'simulated') {
      const md = `# SOUL.md\n\n- 550W Quantum Console (SIM)\n\n# BELIEFS.md\n\n${simSoul.beliefs.map((b) => `- ${b.statement}`).join('\n')}`;
      return { files: { 'SOUL.md': md }, combined_markdown: md };
    }
    return apiJson('/api/soul/export');
  }

  async function getRsiLessons() {
    requireCsGuard('查看 RSI 经验规则');
    if (mode === 'simulated') {
      return { active_count: simRsiLessons.length, retired_count: 0, dpo_export_count: 6, lessons: [...simRsiLessons], recent_cycles: [{ id: 12, trigger: 'manual', eval_pass_rate: 1.0, lessons_added: 1, lessons_merged: 0, lessons_retired: 0, summary: '演练基线全绿' }] };
    }
    return apiJson('/api/rsi');
  }

  async function deleteRsiLesson(id) {
    requireCsGuard('退役 RSI 经验规则');
    if (mode === 'simulated') {
      simRsiLessons = simRsiLessons.filter((l) => String(l.id) !== String(id));
      return { retired: id, status: { active_count: simRsiLessons.length, lessons: [...simRsiLessons] } };
    }
    const lid = encodeURIComponent(String(id));
    return apiJson(`/api/rsi/lessons/${lid}`, { method: 'DELETE' });
  }

  async function runRsiIterate() {
    requireCsGuard('执行 RSI 反思迭代');
    if (mode === 'simulated') return { cycle: { id: 13, summary: '模拟 RSI 复盘完成 · 0 冲突' }, status: { active_count: simRsiLessons.length } };
    return apiJson('/api/rsi/iterate', { method: 'POST', body: '{}' });
  }

  async function runRsiEval() {
    requireCsGuard('执行 RSI 离线评测');
    if (mode === 'simulated') return { eval: { pass_rate: 1.0, total: 12, passed: 12 }, status: { active_count: simRsiLessons.length } };
    return apiJson('/api/rsi/eval', { method: 'POST', body: '{}' });
  }

  async function getEmotionTimeline(daysOrLimit = 24) {
    requireCsGuard('查看情感共鸣时间轴');
    const limit = Math.max(1, Math.min(60, Number(daysOrLimit) || 24));
    if (mode === 'simulated') {
      return {
        owner_code: currentAuth.code || 'MOSS',
        events: [
          { id: 1, emotion_id: 'calm', family: 'core', intensity: 0.55, created_at: new Date(Date.now() - 180000).toISOString() },
          { id: 2, emotion_id: 'focused', family: 'core', intensity: 0.78, created_at: new Date(Date.now() - 60000).toISOString() },
        ],
      };
    }
    const suffix = buildQuerySuffix({ limit });
    return apiJson(`/api/brain/emotions/timeline${suffix}`);
  }

  async function consolidateBrain(opts = {}) {
    requireCsGuard('执行大脑记忆固化');
    if (mode === 'simulated') return { consolidation: { ok: true, summary: '离线演练固化完成' } };
    return apiJson('/api/brain/consolidate', { method: 'POST', body: JSON.stringify({ llm_distill: Boolean(opts?.llm_distill) }) });
  }

  async function sleepDistillBrain(opts = {}) {
    requireCsGuard('配置或执行休眠蒸馏');
    if (mode === 'simulated') {
      return { ok: true, enabled: opts?.enabled ?? false, consolidation: { sleep_llm: { ok: true, facts_added: 1, lessons_added: 0, conflicts_found: 0 } } };
    }
    if (opts && typeof opts.enabled === 'boolean') {
      return apiJson('/api/brain/sleep-distill/config', { method: 'POST', body: JSON.stringify({ enabled: opts.enabled }) });
    }
    if (opts?.get) {
      return apiJson('/api/brain/sleep-distill');
    }
    return apiJson('/api/brain/consolidate', { method: 'POST', body: JSON.stringify({ llm_distill: true }) });
  }

  async function getSagSources() {
    requireCsGuard('查看 SAG 知识源');
    if (mode === 'simulated') {
      return { folders: [...simSagFolders], event_count: simSagEvents.length, watcher: { active: false, watched_count: simSagFolders.length } };
    }
    return apiJson('/api/brain/sag/sources');
  }

  async function getSagFolders() {
    const data = await getSagSources();
    return { folders: data?.folders || [], ...data };
  }

  async function addSagFolder(pathOrPayload, label = '', recursive = true) {
    requireCsGuard('挂载 SAG 知识目录');
    const payload = typeof pathOrPayload === 'object' && pathOrPayload !== null
      ? { path: String(pathOrPayload.path || ''), label: String(pathOrPayload.label || ''), recursive: pathOrPayload.recursive !== false }
      : { path: String(pathOrPayload || ''), label: String(label || ''), recursive: Boolean(recursive) };
    if (mode === 'simulated') {
      simSeq += 1;
      const folder = { id: simSeq, ...payload, file_count: 0, last_synced_at: new Date().toISOString() };
      simSagFolders = [...simSagFolders, folder];
      return { ok: true, folder, folders: [...simSagFolders] };
    }
    return apiJson('/api/brain/sag/folders', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function deleteSagFolder(id) {
    requireCsGuard('移除 SAG 知识目录');
    if (mode === 'simulated') {
      simSagFolders = simSagFolders.filter((f) => String(f.id) !== String(id));
      return { removed: true, folders: [...simSagFolders] };
    }
    const fid = encodeURIComponent(String(id));
    return apiJson(`/api/brain/sag/folders/${fid}`, { method: 'DELETE' });
  }

  async function syncSagFolder(id) {
    requireCsGuard('同步 SAG 知识目录');
    if (mode === 'simulated') return { ok: true, folder_id: id, synced_files: 4 };
    const fid = encodeURIComponent(String(id));
    return apiJson(`/api/brain/sag/folders/${fid}/sync`, { method: 'POST', body: '{}' });
  }

  async function syncAllSagFolders() {
    requireCsGuard('全量同步 SAG 知识目录');
    if (mode === 'simulated') return { ok: true, folders_synced: simSagFolders.length };
    return apiJson('/api/brain/sag/folders/sync-all', { method: 'POST', body: '{}' });
  }

  async function clipSagUrl(urlOrPayload, title = '') {
    requireCsGuard('剪藏网页至 SAG');
    const payload = typeof urlOrPayload === 'object' && urlOrPayload !== null
      ? { url: String(urlOrPayload.url || ''), title: String(urlOrPayload.title || '') }
      : { url: String(urlOrPayload || ''), title: String(title || '') };
    if (mode === 'simulated') {
      simSeq += 1;
      const ev = { id: simSeq, title: payload.title || payload.url, content: `模拟剪藏网页：${payload.url}`, source: 'web', created_at: new Date().toISOString() };
      simSagEvents = [ev, ...simSagEvents];
      return { ok: true, event: ev };
    }
    return apiJson('/api/brain/sag/clip-url', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function reindexSag(limit = 500) {
    requireCsGuard('重建 SAG 神经向量索引');
    if (mode === 'simulated') return { ok: true, reindexed: simSagEvents.length, dim: 512 };
    return apiJson('/api/brain/sag/reindex', { method: 'POST', body: JSON.stringify({ limit: Number(limit) || 500 }) });
  }

  async function invalidateSag(eventIdOrPayload) {
    requireCsGuard('废止 SAG 知识条目');
    const payload = typeof eventIdOrPayload === 'object' && eventIdOrPayload !== null
      ? eventIdOrPayload
      : { event_id: Number(eventIdOrPayload) };
    if (mode === 'simulated') {
      simSagEvents = simSagEvents.filter((e) => String(e.id) !== String(payload.event_id));
      return { invalidated: true, sag: { event_count: simSagEvents.length } };
    }
    return apiJson('/api/sag/invalidate', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function getHermesBridge() {
    requireCsGuard('查看 Hermes Bridge');
    if (mode === 'simulated') return { ...simHermesBridge };
    return apiJson('/api/brain/hermes-bridge');
  }

  async function saveHermesBridge(cfg = {}) {
    requireCsGuard('保存 Hermes Bridge 配置');
    if (mode === 'simulated') {
      simHermesBridge = { ...simHermesBridge, ...cfg, has_api_key: Boolean(cfg.api_key || simHermesBridge.has_api_key) };
      delete simHermesBridge.api_key;
      return { ...simHermesBridge };
    }
    return apiJson('/api/brain/hermes-bridge/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function testHermesBridge() {
    requireCsGuard('探测 Hermes Bridge');
    if (mode === 'simulated') return { ok: true, latency_ms: 24, detail: 'Hermes Bridge 演练探针正常' };
    return apiJson('/api/brain/hermes-bridge/probe', { method: 'POST', body: '{}' });
  }

  async function getHermesProposals() {
    const data = await getHermesBridge();
    return { proposals: data?.pending_proposals || [], ...data };
  }

  async function decideHermesProposal(id, action = 'approve') {
    requireCsGuard('审批 Hermes 技能提案');
    const act = action === 'reject' ? 'reject' : 'approve';
    if (mode === 'simulated') {
      simHermesBridge.pending_proposals = simHermesBridge.pending_proposals.filter((p) => String(p.id) !== String(id));
      return { ok: true, pending_proposals: [...simHermesBridge.pending_proposals] };
    }
    const pid = encodeURIComponent(String(id));
    return apiJson(`/api/brain/hermes-bridge/proposals/${pid}/${act}`, { method: 'POST', body: '{}' });
  }

  async function getScreenCompanion() {
    requireCsGuard('查看屏幕伴随配置');
    if (mode === 'simulated') return { ok: true, ...simScreenCompanion };
    return apiJson('/api/brain/screen-companion');
  }

  async function saveScreenCompanion(cfg = {}) {
    requireCsGuard('保存屏幕伴随配置');
    if (mode === 'simulated') {
      simScreenCompanion = { ...simScreenCompanion, ...cfg };
      return { ok: true, ...simScreenCompanion };
    }
    return apiJson('/api/brain/screen-companion/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function tickScreenCompanion(payload = null) {
    requireCsGuard('触发屏幕伴随采样');
    if (payload?.image) return visionToSag(payload);
    if (mode === 'simulated') return { ok: true, ticked_at: new Date().toISOString(), ...simScreenCompanion };
    return apiJson('/api/brain/screen-companion');
  }

  async function getHeartbeat() {
    requireCsGuard('查看心跳规则');
    if (mode === 'simulated') return { ok: true, rules: [...simHeartbeatRules] };
    return apiJson('/api/brain/heartbeat');
  }

  async function saveHeartbeat(cfg = {}) {
    requireCsGuard('保存心跳规则');
    if (cfg?.delete_id != null) {
      if (mode === 'simulated') {
        simHeartbeatRules = simHeartbeatRules.filter((r) => String(r.id) !== String(cfg.delete_id));
        return { ok: true, rules: [...simHeartbeatRules] };
      }
      const rid = encodeURIComponent(String(cfg.delete_id));
      return apiJson(`/api/brain/heartbeat/rules/${rid}`, { method: 'DELETE' });
    }
    if (mode === 'simulated') {
      if (cfg.id != null) {
        simHeartbeatRules = simHeartbeatRules.map((r) => (String(r.id) === String(cfg.id) ? { ...r, ...cfg } : r));
        const rule = simHeartbeatRules.find((r) => String(r.id) === String(cfg.id));
        return { ok: true, rule, rules: [...simHeartbeatRules] };
      }
      simSeq += 1;
      const rule = { id: simSeq, slug: cfg.slug || `rule-${simSeq}`, name: cfg.name || '新规则', kind: cfg.kind || 'morning_briefing', schedule_expr: cfg.schedule_expr || 'daily:08:30', enabled: true };
      simHeartbeatRules = [...simHeartbeatRules, rule];
      return { ok: true, rule, rules: [...simHeartbeatRules] };
    }
    return apiJson('/api/brain/heartbeat/rules', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function runHeartbeat(ruleId = null, opts = { dry_run: true }) {
    requireCsGuard('执行心跳规则');
    if (mode === 'simulated') return { ok: true, triggered: true, simulated: true };
    let targetId = ruleId;
    if (targetId == null) {
      const hb = await getHeartbeat();
      targetId = hb?.rules?.[0]?.id;
    }
    if (targetId == null) return { ok: false, error: '暂无可执行的心跳规则' };
    const rid = encodeURIComponent(String(targetId));
    return apiJson(`/api/brain/heartbeat/rules/${rid}/run`, { method: 'POST', body: JSON.stringify(opts || {}) });
  }

  async function getProactiveAlerts() {
    requireCsGuard('查看主动脉冲告警');
    if (mode === 'simulated') return { alerts: [...simProactiveAlerts], config: { ...simProactiveCfg } };
    const ov = await fetchBrainOverview();
    return { alerts: ov?.pulse?.alerts || [], pulse: ov?.pulse || {} };
  }

  async function ackProactiveAlert(id, accepted = true) {
    requireCsGuard('确认主动脉冲告警');
    if (mode === 'simulated') {
      simProactiveAlerts = simProactiveAlerts.filter((a) => String(a.id) !== String(id));
      return { dismissed: true, accepted: Boolean(accepted) };
    }
    const aid = encodeURIComponent(String(id));
    return apiJson(`/api/proactive/alerts/${aid}/dismiss`, { method: 'POST', body: JSON.stringify({ accepted: Boolean(accepted) }) });
  }

  async function getProactiveConfig() {
    requireCsGuard('查看主动脉冲配置');
    if (mode === 'simulated') return { config: { ...simProactiveCfg } };
    const ov = await fetchBrainOverview();
    return { config: ov?.pulse?.config || {}, pulse: ov?.pulse || {} };
  }

  async function saveProactiveConfig(cfg = {}) {
    requireCsGuard('保存主动脉冲配置');
    if (mode === 'simulated') {
      simProactiveCfg = { ...simProactiveCfg, ...cfg };
      return { config: { ...simProactiveCfg } };
    }
    return apiJson('/api/proactive/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function runProactiveBriefing() {
    requireCsGuard('生成主动态势简报');
    if (mode === 'simulated') {
      return { title: '550W 态势简报 (SIM)', summary: `CPU ${Math.round(simHw.cpu)}% · 显存 ${Math.round(simHw.vramUsedMib)}/${simHw.vramTotalMib} MiB · SAG ${simSagEvents.length} 条`, simulated: true };
    }
    return apiJson('/api/proactive/briefing', { method: 'POST', body: '{}' });
  }

  async function resetProactiveBandit(kind = null) {
    requireCsGuard('重置脉冲 Bandit 策略');
    if (mode === 'simulated') return { reset_count: 1, kind };
    return apiJson('/api/proactive/bandit/reset', { method: 'POST', body: JSON.stringify(kind ? { kind } : {}) });
  }

  async function flushProactiveDigest(deliver = true) {
    requireCsGuard('立即投递静默期摘要');
    if (mode === 'simulated') return { flushed_count: 0, alert: null };
    return apiJson('/api/proactive/digest/flush', { method: 'POST', body: JSON.stringify({ deliver: Boolean(deliver) }) });
  }

  async function getJobs() {
    requireCsGuard('查看后台作业');
    if (mode === 'simulated') return { jobs: [...simJobs] };
    return apiJson('/api/jobs');
  }

  async function getWatchers() {
    requireCsGuard('查看文件守望');
    if (mode === 'simulated') return { watchers: [...simWatchers] };
    return apiJson('/api/watchers');
  }

  async function getRoutines() {
    requireCsGuard('查看例行任务');
    if (mode === 'simulated') return { routines: [...simRoutines] };
    return apiJson('/api/routines');
  }

  async function getSkills() {
    requireCsGuard('查看技能库');
    if (mode === 'simulated') return { skills: [...simSkills] };
    return apiJson('/api/skills');
  }

  /* ── Settings / IoT / HA / Hardware / MCP / Auth Users / Geo / Push ── */
  async function getConsoleSettings() {
    requireCsGuard('读取系统服务商与曲库设置');
    if (mode === 'simulated') {
      return {
        providers: simConsoleProviders.map((p) => ({ ...p })),
        selected: currentState.model_id || 'deepseek',
        local_cloud_cascade: false,
        library: { sources: simLibrarySources.map((s) => ({ ...s })), scan: { state: 'done' } },
      };
    }
    const [prov, lib] = await Promise.all([
      apiJson('/api/console-settings/providers'),
      apiJson('/api/console-settings/library'),
    ]);
    return { ...prov, library: lib };
  }

  async function saveConsoleSettings(payload = {}) {
    requireCsGuard('保存系统服务商与曲库设置');
    const isLibrary = payload?.resource === 'library' || payload?.action === 'add' || payload?.action === 'scan';
    if (mode === 'simulated') {
      if (isLibrary) {
        if (payload.action === 'add' && payload.path) {
          simSeq += 1;
          simLibrarySources = [...simLibrarySources, { id: `library-${simSeq}`, label: payload.label || '目录', kind: payload.kind || 'local', path: payload.path, state: 'new', count: 0 }];
        }
        return { sources: [...simLibrarySources], scan: { state: payload.action === 'scan' ? 'done' : 'idle' } };
      }
      if (payload.id) {
        simConsoleProviders = simConsoleProviders.map((p) => (
          p.id === payload.id
            ? { ...p, base_url: payload.base_url || p.base_url, model: payload.model || p.model, has_key: Boolean(payload.api_key || p.has_key) }
            : p
        ));
      }
      return { providers: [...simConsoleProviders], selected: currentState.model_id };
    }
    if (isLibrary) {
      return apiJson('/api/console-settings/library', { method: 'POST', body: JSON.stringify(payload) });
    }
    return apiJson('/api/console-settings/providers', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function getUserPrefs() {
    if (mode === 'simulated') {
      return { code: currentAuth.code || 'MOSS', role: currentAuth.role || 'CS', is_admin: isCsRole(), prefs: { ...simUserPrefs } };
    }
    if (!currentAuth.authorized) return { prefs: {} };
    return apiJson('/api/console-settings/prefs');
  }

  async function saveUserPrefs(prefs = {}) {
    const raw = prefs?.prefs && typeof prefs.prefs === 'object' ? prefs.prefs : prefs;
    const patch = {};
    for (const [k, v] of Object.entries(raw || {})) {
      if (isCsRole() || C_ALLOWED_PREF_KEYS.has(k)) patch[k] = v;
    }
    if (!Object.keys(patch).length) return { prefs: { ...simUserPrefs }, skipped: true };
    if (mode === 'simulated') {
      simUserPrefs = { ...simUserPrefs, ...patch };
      return { code: currentAuth.code || 'MOSS', role: currentAuth.role || 'CS', is_admin: isCsRole(), prefs: { ...simUserPrefs } };
    }
    return apiJson('/api/console-settings/prefs', { method: 'POST', body: JSON.stringify(patch) });
  }

  async function getAuthUsers() {
    requireCsGuard('查看操作员授权名单');
    if (mode === 'simulated') return { users: simAuthUsers.map((u) => ({ ...u })), gate: { ...simAuthCfg } };
    return apiJson('/api/auth/users');
  }

  async function addAuthUser(payload = {}) {
    requireCsGuard('添加或更新操作员授权码');
    const code = String(payload.code || '').trim().toUpperCase();
    if (mode === 'simulated') {
      const idx = simAuthUsers.findIndex((u) => u.code === code);
      const entry = { code, role: code === 'MOSS' ? 'CS' : 'C', is_admin: code === 'MOSS', label: String(payload.label || ''), disabled: Boolean(payload.disabled), pref_count: 0 };
      if (idx >= 0) simAuthUsers[idx] = { ...simAuthUsers[idx], ...entry };
      else simAuthUsers = [...simAuthUsers, entry];
      return { users: [...simAuthUsers] };
    }
    return apiJson('/api/auth/users', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function deleteAuthUser(code) {
    requireCsGuard('删除操作员授权码');
    const norm = String(code || '').trim().toUpperCase();
    if (mode === 'simulated') {
      simAuthUsers = simAuthUsers.filter((u) => u.code !== norm || u.code === 'MOSS');
      return { deleted: norm, users: [...simAuthUsers] };
    }
    const enc = encodeURIComponent(norm);
    return apiJson(`/api/auth/users/${enc}`, { method: 'DELETE' });
  }

  async function getAuthConfig() {
    requireCsGuard('查看访问控制策略');
    if (mode === 'simulated') return { ...simAuthCfg };
    const data = await apiJson('/api/auth/users');
    return data?.gate || { enabled: true, scope: 'lan' };
  }

  async function saveAuthConfig(cfg = {}) {
    requireCsGuard('修改访问控制策略');
    if (mode === 'simulated') {
      simAuthCfg = { ...simAuthCfg, ...cfg, has_admin_pass: Boolean(cfg.admin_pass || simAuthCfg.has_admin_pass) };
      delete simAuthCfg.admin_pass;
      return { ...simAuthCfg };
    }
    return apiJson('/api/auth/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function getIotConfig() {
    requireCsGuard('查看 IoT 与硬件配置');
    if (mode === 'simulated') {
      return {
        config: { ...simIotCfg },
        hardware_frame: { seq: 1, mode: 'standby', servo: { yaw_deg: 0, pitch_deg: 0 } },
        hardware_sensors: { connected: false, person_present: true },
        recent_actions: [],
      };
    }
    return apiJson('/api/iot/config');
  }

  async function saveIotConfig(cfg = {}) {
    requireCsGuard('保存 IoT 配置');
    if (mode === 'simulated') {
      simIotCfg = { ...simIotCfg, ...cfg, ha_token_configured: Boolean(cfg.ha_token || simIotCfg.ha_token_configured) };
      delete simIotCfg.ha_token;
      return { config: { ...simIotCfg } };
    }
    return apiJson('/api/iot/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function discoverHaMcp(mcpUrl = '') {
    requireCsGuard('自动发现 Home Assistant MCP');
    if (mode === 'simulated') return { ok: true, discovered: [], detail: '演练模式暂无局域网 HA 设备' };
    return apiJson('/api/iot/ha-mcp-discover', { method: 'POST', body: JSON.stringify(mcpUrl ? { mcp_url: mcpUrl } : {}) });
  }

  async function getHaEntities(domain = '') {
    requireCsGuard('查看 Home Assistant 实体');
    if (mode === 'simulated') {
      const list = domain ? simHaEntities.filter((e) => e.entity_id.startsWith(`${domain}.`)) : simHaEntities;
      return { mode: simIotCfg.ha_mode || 'dry_run', entities: [...list] };
    }
    const suffix = buildQuerySuffix({ domain });
    return apiJson(`/api/ha/entities${suffix}`);
  }

  async function callHaService(payload = {}) {
    requireCsGuard('调用 Home Assistant 服务');
    if (mode === 'simulated') {
      simHaEntities = simHaEntities.map((e) => (
        e.entity_id === payload.entity_id
          ? { ...e, state: e.state === 'on' ? 'off' : 'on' }
          : e
      ));
      return { ok: true, simulated: true };
    }
    return apiJson('/api/ha/service', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function sendMossHardwareCommand(cmd = {}) {
    requireCsGuard('发送 550W 实体舵机指令');
    if (mode === 'simulated') return { frame: { seq: ++simSeq, ...cmd } };
    return apiJson('/api/hardware/moss/command', { method: 'POST', body: JSON.stringify(cmd) });
  }

  async function getMcpServers() {
    requireCsGuard('查看 MCP 服务列表');
    if (mode === 'simulated') return { servers: [...simMcpServers] };
    return apiJson('/api/mcp/servers');
  }

  async function saveMcpServer(payload = {}) {
    requireCsGuard('保存 MCP 服务配置');
    if (mode === 'simulated') {
      const name = String(payload.name || '').trim();
      const idx = simMcpServers.findIndex((s) => s.name === name);
      if (idx >= 0) simMcpServers[idx] = { ...simMcpServers[idx], ...payload };
      else if (name) simMcpServers = [...simMcpServers, { name, transport: 'stdio', enabled: true, ...payload }];
      return { servers: [...simMcpServers] };
    }
    return apiJson('/api/mcp/servers', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function deleteMcpServer(idOrName) {
    requireCsGuard('删除 MCP 服务');
    const name = String(idOrName || '').trim();
    if (mode === 'simulated') {
      simMcpServers = simMcpServers.filter((s) => s.name !== name);
      return { deleted: true, servers: [...simMcpServers] };
    }
    const enc = encodeURIComponent(name);
    return apiJson(`/api/mcp/servers/${enc}`, { method: 'DELETE' });
  }

  async function testMcpServer(idOrName) {
    requireCsGuard('探测 MCP 服务连通性');
    const name = String(idOrName || '').trim();
    if (mode === 'simulated') return { ok: true, tools: 4, latency_ms: 19 };
    return apiJson('/api/mcp/test', { method: 'POST', body: JSON.stringify({ name }) });
  }

  async function respondMcpElicitation(id, payload = {}) {
    requireCsGuard('响应 MCP 交互确认');
    if (mode === 'simulated') return { resolved: true, items: [] };
    const eid = encodeURIComponent(String(id));
    return apiJson(`/api/mcp/elicitations/${eid}`, { method: 'POST', body: JSON.stringify(payload) });
  }

  async function getCities(q = '') {
    const needle = String(q || '').trim().toLowerCase();
    if (mode === 'simulated') {
      const items = SIM_CITIES.filter((c) => !needle || c.name.toLowerCase().includes(needle) || c.en.toLowerCase().includes(needle) || c.province.toLowerCase().includes(needle));
      return { cities: items };
    }
    const data = await apiJson('/api/cities');
    const rawList = Array.isArray(data) ? data : (Array.isArray(data?.cities) ? data.cities : []);
    if (!needle) return Array.isArray(data) ? { cities: data } : data;
    const filtered = rawList.filter((c) => (
      String(c.name || '').toLowerCase().includes(needle)
      || String(c.city || '').toLowerCase().includes(needle)
      || String(c.province || '').toLowerCase().includes(needle)
      || String(c.en || '').toLowerCase().includes(needle)
    ));
    return { cities: filtered };
  }

  async function getPushVapidKey() {
    if (mode === 'simulated') return { enabled: true, publicKey: 'SIM-VAPID-PUBLIC-KEY', subscriptions: 0 };
    return apiJson('/api/push/vapid-key');
  }

  async function subscribePush(sub) {
    if (mode === 'simulated') return { ok: true, subscriptions: 1 };
    return apiJson('/api/push/subscribe', { method: 'POST', body: JSON.stringify(sub) });
  }

  async function unsubscribePush(endpoint) {
    if (mode === 'simulated') return { unsubscribed: true, count: 0 };
    return apiJson('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint }) });
  }

  async function transcribeWav(wavData, { preview = false, signal } = {}) {
    if (mode === 'simulated') {
      return { text: '汇报当前 550W 终端状态与硬件遥测。', simulated: true };
    }
    if (mode !== 'live') throw new Error('MOSS 后端未连接，无法执行语音识别。');
    const headers = { 'Content-Type': 'audio/wav' };
    if (preview) headers['X-MOSS-ASR-Preview'] = '1';
    const resp = await fetch('/api/transcribe', {
      method: 'POST',
      headers,
      body: wavData,
      signal,
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('moss-auth-required'));
    }
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  function goBeat(id) {
    const next = typeof id === 'number'
      ? BEATS[((id % BEATS.length) + BEATS.length) % BEATS.length]
      : (BEATS.find((b) => b.id === String(id || '').toLowerCase()) || BEATS[0]);
    enterSimulated(next);
    return next;
  }

  function setPaused(next) {
    paused = Boolean(next);
    if (paused) {
      stopSimFeed();
    } else if (mode === 'simulated') {
      startSimFeed();
    } else if (mode === 'live') {
      void pollDeviceStatus();
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && mode === 'live' && !paused) {
        void pollDeviceStatus();
      }
    });
  }

  return {
    start() {
      if (forcedSim) enterSimulated(simBeat);
      else void connectLive();
    },
    reconnect: connectLive,
    forceSimulated(enabled) {
      if (enabled) enterSimulated(simBeat);
      else void connectLive({ reset: true });
    },
    getMode: () => mode,
    getState: () => currentState,
    getDevice: () => latestDevice,
    getAuth: () => currentAuth,
    isAdmin: isCsRole,
    requireAdmin: requireCsGuard,
    verifyAuth,
    logoutAuth,
    refreshAuth,
    goBeat,
    setPaused,
    isPaused: () => paused,
    postAction,
    attachFile,
    fetchModels,
    selectModel,
    fetchReadiness,
    fetchTacticalMode,
    setTacticalMode,
    fetchPresets,
    applyPreset,
    fetchBrainOverview,
    fetchBrainTraces,
    fetchNotes,
    saveNote,
    dismissTimer,
    sagQuery,
    sagIngest,
    fetchVoiceBackends,
    updateVoiceBackends,
    probeVoiceBackend,
    searchChats,
    fetchChatPins,
    toggleChatPin,
    renameChat,
    exportChatUrl,
    fetchLocalCity,
    fetchLocalWeather,
    getLocalCity: fetchLocalCity,
    getLocalWeather: fetchLocalWeather,
    speakText,
    speakStream,
    speakBatch,
    prepareSpeech,
    prepareVoice,
    getVoiceEmotions,
    getVoiceVramRouting,
    getVoiceprint,
    enrollVoiceprint,
    verifyVoiceprint,
    updateVoiceprintConfig,
    resetVoiceprint,
    getPronunciations,
    savePronunciation,
    deletePronunciation,
    previewPronunciation,
    postMediaEvent,
    getMusicPrefs,
    saveMusicPrefs,
    getMediaLyrics,
    getBilibiliPages,
    searchBilibili,
    getOnlineMusicConfig,
    saveOnlineMusicConfig,
    pingOnlineMusic,
    browseOnlineMusic,
    scrobbleOnlineMusic,
    visionToSag,
    askContextImage,
    jevHandoff,
    ocrImage,
    readDesktopWindow,
    postTransportResult,
    distillChatEssence,
    getSoul,
    saveSoulProfile,
    deleteSoulProfile,
    addSoulBelief,
    deleteSoulBelief,
    distillSoul,
    exportSoul,
    getRsiLessons,
    deleteRsiLesson,
    runRsiIterate,
    runRsiEval,
    getEmotionTimeline,
    consolidateBrain,
    sleepDistillBrain,
    getSagSources,
    getSagFolders,
    addSagFolder,
    deleteSagFolder,
    syncSagFolder,
    syncAllSagFolders,
    clipSagUrl,
    reindexSag,
    invalidateSag,
    getHermesBridge,
    saveHermesBridge,
    testHermesBridge,
    getHermesProposals,
    decideHermesProposal,
    getScreenCompanion,
    saveScreenCompanion,
    tickScreenCompanion,
    getHeartbeat,
    saveHeartbeat,
    runHeartbeat,
    getProactiveAlerts,
    ackProactiveAlert,
    getProactiveConfig,
    saveProactiveConfig,
    runProactiveBriefing,
    resetProactiveBandit,
    flushProactiveDigest,
    getJobs,
    getWatchers,
    getRoutines,
    getSkills,
    getConsoleSettings,
    saveConsoleSettings,
    getUserPrefs,
    saveUserPrefs,
    getAuthUsers,
    addAuthUser,
    deleteAuthUser,
    getAuthConfig,
    saveAuthConfig,
    getIotConfig,
    saveIotConfig,
    discoverHaMcp,
    getHaEntities,
    callHaService,
    sendMossHardwareCommand,
    getMcpServers,
    saveMcpServer,
    deleteMcpServer,
    testMcpServer,
    respondMcpElicitation,
    getCities,
    getPushVapidKey,
    subscribePush,
    unsubscribePush,
    transcribeWav,
    subscribeLogs,
    unsubscribeLogs,
  };
}
