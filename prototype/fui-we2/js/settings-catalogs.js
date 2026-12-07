/**
 * WE2 Settings Workbench Static Catalogs, Mic WAV Capture & Badge Helpers.
 *
 * Extracted from fui-we2/js/settings-tabs.js. Reuses fui-core/speech-utils.js encodePcmWav.
 */
import { encodePcmWav } from '../../fui-core/speech-utils.js';
import { getLocale } from './i18n-we2.js';

export const OLED_PRESETS = [
  { id: 'mono-white', code: 'MONO-W', labelZh: '黑白点阵', labelEn: 'MONO WHITE', swatch: 'mono' },
  { id: 'ssd-dual', code: 'SSD1306', labelZh: '黄蓝双色', labelEn: 'SSD DUAL', swatch: 'dual' },
  { id: 'ice-cyan', code: 'CYAN-03', labelZh: '冰蓝点阵', labelEn: 'ICE CYAN', swatch: 'cyan' },
  { id: 'amber', code: 'VFD-AMB', labelZh: '琥珀点阵', labelEn: 'AMBER VFD', swatch: 'amber' },
  { id: 'phosphor-green', code: 'PHOS-G', labelZh: '磷绿点阵', labelEn: 'PHOSPHOR', swatch: 'green' },
  { id: 'moss-red', code: '550W-R', labelZh: '550W红点阵', labelEn: '550W RED', swatch: 'red' },
];

export const PERSONALITY_CARDS = [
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

export const EMO_FAMILY_META = [
  { id: 'core', code: 'CORE', labelZh: '核心理性', labelEn: 'CORE', tone: 'ueg' },
  { id: 'warmth', code: 'WARM', labelZh: '温暖共情', labelEn: 'WARMTH', tone: 'signal' },
  { id: 'joy', code: 'JOY', labelZh: '愉悦机趣', labelEn: 'JOY', tone: 'ok' },
  { id: 'wonder', code: 'WNDR', labelZh: '好奇惊叹', labelEn: 'WONDER', tone: 'wonder' },
  { id: 'gravity', code: 'GRAV', labelZh: '凝重警觉', labelEn: 'GRAVITY', tone: 'alert' },
];

export const SIM_BEATS = [
  { id: 'nominal', code: 'BEAT-01', labelZh: '标称待机', labelEn: 'NOMINAL', desc: '全通道绿色标称运行', state: 'ok' },
  { id: 'listening', code: 'BEAT-02', labelZh: '语音收音', labelEn: 'LISTEN', desc: '麦克风采集与声波联动', state: 'live' },
  { id: 'thinking', code: 'BEAT-03', labelZh: '量子推演', labelEn: 'THINK', desc: '550W 高负载推理与轨迹', state: 'live' },
  { id: 'speaking', code: 'BEAT-04', labelZh: '声学播报', labelEn: 'SPEAK', desc: '双轨字幕与声学响应', state: 'ok' },
  { id: 'degraded', code: 'BEAT-05', labelZh: '高热降载', labelEn: 'DEGRADED', desc: '8GB 显存/热控阈值告警', state: 'warn' },
  { id: 'critical', code: 'BEAT-06', labelZh: '临界告警', labelEn: 'CRITICAL', desc: '链路中断与红色接管演练', state: 'crit' },
];

export const DEFAULT_BADGE = {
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

export async function captureMicWav(seconds = 2.8, preferredMicId = '') {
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
    return encodePcmWav(chunks, ctx.sampleRate);
  } finally {
    try { proc?.disconnect(); } catch { /* ignore */ }
    try { source?.disconnect(); } catch { /* ignore */ }
    try { silent?.disconnect(); } catch { /* ignore */ }
    if (proc) proc.onaudioprocess = null;
    for (const track of stream.getTracks()) track.stop();
    await ctx.close().catch(() => {});
  }
}

export function loadJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? { ...fallback, ...JSON.parse(raw) } : { ...fallback };
  } catch {
    return { ...fallback };
  }
}

export function normalizeTermForm(term) {
  return String(term || '').trim().replace(/[^\S\r\n]+/g, ' ').replace(/(?<=[0-9]) (?=[a-zA-Z])/g, '').toLowerCase();
}

export function buildBadgeGreeting(cfg) {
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

export function computeBarcodeCode(cfg) {
  const custom = String(cfg.customBarcode || '').trim();
  if (custom) return custom;
  const idClean = String(cfg.idCode || 'IQC-001').replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'IQC001';
  const serial = String(cfg.serial || '').trim();
  const latin = String(cfg.latin || '').trim().toUpperCase();
  return [`BSC-${idClean}`, serial, latin].filter(Boolean).join(' ');
}

export function fmtShortDate(iso) {
  if (!iso) return '';
  return String(iso).replace('T', ' ').slice(5, 16);
}
