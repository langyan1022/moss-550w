/**
 * WE2 Offline Simulation Seed Catalogs & Deterministic WAV Tone Fixture.
 *
 * Extracted from fui-we2/js/api.js to keep the live HTTP/SSE client lean and readable.
 * Pure data & Web Audio buffer synthesis — zero DOM queries.
 */
import { encodePcmWav } from '../../fui-core/speech-utils.js';

export const BEATS = Object.freeze([
  Object.freeze({ id: 'nominal', phase: 'standby', cpu: 24, ramAvailGb: 20.4, vramUsedMib: 1840, vramTotalMib: 8192, gpuTemp: 52, bat: 96, diskFreeGb: 84.2, ac: true, charging: false }),
  Object.freeze({ id: 'listening', phase: 'listening', cpu: 31, ramAvailGb: 19.8, vramUsedMib: 2180, vramTotalMib: 8192, gpuTemp: 55, bat: 95, diskFreeGb: 84.2, ac: true, charging: false }),
  Object.freeze({ id: 'thinking', phase: 'thinking', cpu: 58, ramAvailGb: 17.6, vramUsedMib: 4920, vramTotalMib: 8192, gpuTemp: 66, bat: 94, diskFreeGb: 84.1, ac: true, charging: false }),
  Object.freeze({ id: 'speaking', phase: 'speaking', cpu: 42, ramAvailGb: 18.2, vramUsedMib: 3680, vramTotalMib: 8192, gpuTemp: 61, bat: 94, diskFreeGb: 84.1, ac: true, charging: false }),
  Object.freeze({ id: 'degraded', phase: 'standby', cpu: 88, ramAvailGb: 3.4, vramUsedMib: 7210, vramTotalMib: 8192, gpuTemp: 79, bat: 18, diskFreeGb: 24.5, ac: false, charging: false, warnDraft: true }),
  Object.freeze({ id: 'critical', phase: 'standby', cpu: 97, ramAvailGb: 1.8, vramUsedMib: 7860, vramTotalMib: 8192, gpuTemp: 86, bat: 9, diskFreeGb: 8.4, ac: false, charging: false, linkLost: true }),
]);

export const SIM_PERSONALITIES = [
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

export const SIM_TACTICAL_MODES = [
  { id: 'companion', code: 'COMPANION', name_zh: '日常伴侣', name_en: 'Companion', personality: 'partner', dnd: false, sleep_timer_min: 0 },
  { id: 'focus', code: 'FOCUS', name_zh: '专注工作', name_en: 'Focus', personality: 'rational', dnd: true, sleep_timer_min: 0 },
  { id: 'night', code: 'NIGHT', name_zh: '深夜轻语', name_en: 'Night', personality: 'partner', dnd: true, sleep_timer_min: 30 },
  { id: 'briefing', code: 'BRIEFING', name_zh: '战情简报', name_en: 'Briefing', personality: 'rational', dnd: false, sleep_timer_min: 0 },
];

export const SIM_PRESETS = [
  { id: 'focus', code: 'SCN-01', label_zh: '深潜研发', label_en: 'DEEP FOCUS', tactical_mode: 'focus', voice_backend: 'auto', emotion_id: 'focused', stage_action: 'none', state: 'data' },
  { id: 'cinema', code: 'SCN-02', label_zh: '影院沉浸', label_en: 'CINEMA ZEN', tactical_mode: 'companion', voice_backend: 'omnivoice', emotion_id: 'awe', stage_action: 'zen', state: 'data' },
  { id: 'duplex', code: 'SCN-03', label_zh: '全双工战备', label_en: 'LIVE DUPLEX', tactical_mode: 'companion', voice_backend: 'auto', emotion_id: 'curious', stage_action: 'duplex', state: 'ok' },
  { id: 'night', code: 'SCN-04', label_zh: '深夜守望', label_en: 'NIGHT GUARD', tactical_mode: 'night', voice_backend: 'auto', emotion_id: 'whisper', stage_action: 'quiet', state: 'idle' },
  { id: 'briefing', code: 'SCN-05', label_zh: '晨间态势', label_en: 'MORNING BRIEF', tactical_mode: 'briefing', voice_backend: 'auto', emotion_id: 'encouraging', stage_action: 'diagnostics', state: 'ok' },
];

export const SIM_MODELS_LIST = [
  { id: 'deepseek', label: 'DeepSeek', model: 'deepseek-chat', available: true },
  { id: 'aliyun', label: '百炼 Qwen', model: 'qwen-plus', available: true },
  { id: 'kimi', label: 'Kimi', model: 'moonshot-v1-8k', available: true },
  { id: 'local', label: '本机 Qwen3.5-4B', model: 'moss-chat-qwen35-4b', available: true },
];

export const SIM_EMOTION_FAMILIES = [
  { id: 'core', label_zh: '核心 / 理性', label_en: 'CORE / RATIONAL', state: 'data' },
  { id: 'warmth', label_zh: '温暖 / 共情', label_en: 'WARMTH / EMPATHY', state: 'ok' },
  { id: 'joy', label_zh: '喜悦 / 幽默', label_en: 'JOY / HUMOR', state: 'ok' },
  { id: 'wonder', label_zh: '好奇 / 惊叹', label_en: 'WONDER / AWE', state: 'data' },
  { id: 'gravity', label_zh: '严肃 / 警觉', label_en: 'GRAVITY / ALERT', state: 'warn' },
];

export const SIM_EMOTIONS = [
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

export const SIM_CITIES = [
  { id: 'cn-shanghai', name: '上海', city: '上海市', province: '上海市', region: '上海市', group: 'cn', latitude: 31.2304, longitude: 121.4737, en: 'Shanghai' },
  { id: 'cn-beijing', name: '北京', city: '北京市', province: '北京市', region: '北京市', group: 'cn', latitude: 39.9042, longitude: 116.4074, en: 'Beijing' },
  { id: 'cn-shenzhen', name: '深圳', city: '深圳市', province: '广东省', region: '广东省', group: 'cn', latitude: 22.5431, longitude: 114.0579, en: 'Shenzhen' },
  { id: 'cn-hangzhou', name: '杭州', city: '杭州市', province: '浙江省', region: '浙江省', group: 'cn', latitude: 30.2741, longitude: 120.1551, en: 'Hangzhou' },
  { id: 'cn-chengdu', name: '成都', city: '成都市', province: '四川省', region: '四川省', group: 'cn', latitude: 30.5728, longitude: 104.0668, en: 'Chengdu' },
  { id: 'intl-paris', name: '巴黎', city: 'Paris', province: 'UEG Europe', region: 'Europe', group: 'intl', latitude: 48.8566, longitude: 2.3522, en: 'Paris' },
  { id: 'intl-libreville', name: '利伯维尔', city: 'Libreville', province: 'UEG Space Elevator', region: 'Africa', group: 'intl', latitude: 0.4162, longitude: 9.4673, en: 'Libreville' },
];

export function buildSimulatedWavBlob(durationSec = 0.65) {
  const sampleRate = 16000;
  const sec = Number.isFinite(Number(durationSec)) ? Number(durationSec) : 0.65;
  const numSamples = Math.max(1600, Math.round(sampleRate * sec));
  const samples = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const env = Math.sin(Math.PI * (i / numSamples));
    const wave = Math.sin(2 * Math.PI * 520 * t) * 0.14 + Math.sin(2 * Math.PI * 780 * t) * 0.06;
    samples[i] = wave * env;
  }
  return encodePcmWav([samples], sampleRate);
}

const GIB = 1024 ** 3;

export function buildSimDevice(simHw, time = new Date()) {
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

export function buildSimTurnsForBeat(beat) {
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

export function buildSimLiveOps(simBeat) {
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
