/**
 * WE2 MOSS 550W Bilingual i18n Dictionary & Locale Store (zh-CN / en).
 *
 * Persists user language choice to localStorage['moss.we2.locale'],
 * syncs document.documentElement.lang, and notifies subscribed components.
 */

const LOCALE_KEY = 'moss.we2.locale';
const FALLBACK_LOCALE_KEY = 'moss-fui-locale';
const SUPPORTED = new Set(['zh-CN', 'en']);

export const DICT = {
  'zh-CN': {
    'app.title': '550W MOSS 智能量子终端 · WE2 FUI Console',
    'brand.title_zh': '550W 智能量子终端',
    'brand.title_en': 'MOSS · QUANTUM CONSOLE',
    'brand.replay': '重播 550W 开机影像',
    'head.live': 'LIVE',
    'head.live_title': '云端全双工实时对话 · Cloud LIVE',
    'head.mute': '静音',
    'head.mute_title': '临时静音播报 (Ctrl+Shift+M)',
    'head.bay': '检视舱',
    'head.bay_title': '独立光学检视舱：媒体播放 · 影像复核 · 图文档案 · 3D 线框',
    'head.theme_we1': 'WE1',
    'head.theme_we1_title': '切回 WE1 经典驾驶舱 (/?theme=we1)',
    'head.layout_a': 'A 三翼',
    'head.layout_b': 'B 剧场',
    'bay.deck.media': '媒体',
    'bay.deck.image': '影像',
    'bay.deck.dossier': '图文',
    'bay.deck.wire': '线框',
    'bay.wire.replay': '重播生长',
    'bay.wire.operate': '机械运转',
    'bay.wire.spin': '旋转',
    'bay.wire.scan': '剖扫 SCAN',
    'bay.wire.explode': '爆炸分解 EXPLODE',
    'bay.wire.reset': '复位',
    'bay.wire.hint': '拖拽旋转 · 滚轮缩放 · 点选部件',
    'bay.wire.parts_title': '部件拆解',
    'bay.wire.cat_title': '工程线框目录',
    'bay.wire.fallback_title': '工程档案文字视图',
    'rail.ops': '核心',
    'rail.bay': '检视',
    'rail.brain': '大脑',
    'rail.chats': '会话',
    'rail.logs': '日志',
    'head.lang': '中/EN',
    'head.lang_title': '切换中英文 · Switch ZH/EN',
    'head.badge': '工牌',
    'head.badge_title': 'BSC · IQC 数字工牌与权限',
    'head.brain': '大脑',
    'head.brain_title': '550W 认知大脑中枢 · Brain Hub',
    'head.wall': '态势墙',
    'head.wall_title': '打开 16:9 态势大屏',
    'head.auth': 'AUTH',
    'head.auth_title': '身份授权与切换',
    'head.zen': 'ZEN',
    'head.zen_title': '沉浸专注模式 (Alt+Z)',
    'head.cmdk': '⌘K',
    'head.cmdk_title': '全局命令面板 (Ctrl+K)',
    'head.settings': '设置',
    'head.settings_title': '系统、语音与扩展设置',
    'head.utc': 'UTC · 协调世界时',
    'mob.dialogue': '对话 TERMINAL',
    'mob.stage': '视场 STAGE',
    'mob.ops': '运维 OPS',
    'plate.ready': '系统就绪 · 所有观测通道正常',
    'plate.offline': '本机服务暂不可达 · 正在后台重连或可切入 SIM 演练',
    'plate.alert': '检测到异常告警 · 请核查任务与链路状态',
    'plate.listening': '正在采集操作员语音输入 · 点击麦采结束并转写',
    'plate.speaking': '550W 语音通道播报中',
    'plate.thinking': '认知推演管线执行中',
    'plate.pending': '存在待审批草稿操作 · 请在对话终端确认执行或取消',
    'pulse.view': '查看',
    'pulse.ack': '确认',
    'dlg.close': '关闭',
    'dlg.done': '完成',
    'dlg.cancel': '取消',
    'auth.title': '550W 操作员身份授权 · OPERATOR AUTH',
    'auth.submit': '核验接入 AUTH',
    'auth.logout': '注销当前会话',
    'cmdk.title': '指令快速调度 · COMMAND PALETTE',
    'cmdk.placeholder': '筛选命令、场景、视图、战术模式、大脑模块或直接提问…',
    'cmdk.hint': '↑↓ 选择 · Enter 执行 · Esc 关闭',
    'settings.title': '系统与扩展控制台 · CONSOLE SETTINGS',
    'settings.c_note': '当前为 C 级操作员视图，管理员专用配置已按 RBAC 策略安全隐藏。',
    'settings.tab.display': '显示与皮肤',
    'settings.tab.voice': '语音与情感',
    'settings.tab.providers': '模型与性格',
    'settings.tab.media': '媒体与曲库',
    'settings.tab.geo': '城市与定位',
    'settings.tab.badge': '工牌与门禁',
    'settings.tab.system': '系统与演练',
    'settings.sub.display': '三套皮肤 · 场景 · H50',
    'settings.sub.voice': '声学引擎 · 18 维情感 · 词典',
    'settings.sub.providers': '推理核心 · 性格预设 · 服务商',
    'settings.sub.media': '本地目录 · Navidrome · 在线源',
    'settings.sub.geo': '点阵地图 · 34 省市 · 气象台',
    'settings.sub.badge': 'BSC 身份卡 · 证件照 · 授权码',
    'settings.sub.system': '主机自检 · 桌面桥接 · SIM',
    'viewer.title': '全幅检视器 · STAGE VIEWER',
    'viewer.copy': '复制内容',
    'viewer.ext': '外部打开',
    'brain.title': '550W 认知大脑中枢 · BRAIN HUB',
    'toast.autospeak_on': '自动语音播报已开启。',
    'toast.autospeak_off': '自动语音播报已关闭。',
    'toast.mute_on': '播报静音已开启。',
    'toast.mute_off': '播报静音已解除。',
    'toast.lang_switched': '界面语言已切换为简体中文。',
    'toast.screen_captured': '屏幕画面已截取并附着到输入框。',
    'toast.camera_captured': '摄像头帧已采集并附着到输入框。',
    'toast.saved': '配置已保存。',
    'common.save': '保存',
    'common.refresh': '刷新',
    'common.search': '搜索',
    'common.add': '新增',
    'common.delete': '删除',
    'common.edit': '编辑',
    'common.preview': '预览',
    'common.play': '播放',
    'common.test': '测试',
    'common.reset': '重置',
    'common.loading': '正在加载…',
    'common.empty': '暂无记录',
    'common.on': '开启 ON',
    'common.off': '关闭 OFF',
    'common.configured': '已配置',
    'common.unset': '未配置',
  },
  en: {
    'app.title': '550W MOSS Quantum Terminal · WE2 FUI Console',
    'brand.title_zh': '550W QUANTUM TERMINAL',
    'brand.title_en': 'MOSS · QUANTUM CONSOLE',
    'brand.replay': 'Replay 550W Opening Sequence',
    'head.live': 'LIVE',
    'head.live_title': 'Cloud Realtime Full-Duplex LIVE',
    'head.mute': 'MUTE',
    'head.mute_title': 'Mute Voice Broadcast (Ctrl+Shift+M)',
    'head.bay': 'BAY',
    'head.bay_title': 'Independent Optical Review Bay: Media · Images · Dossiers · 3D Wireframes',
    'head.theme_we1': 'WE1',
    'head.theme_we1_title': 'Switch back to WE1 Classic Cockpit (/?theme=we1)',
    'head.layout_a': 'A TRI',
    'head.layout_b': 'B STAGE',
    'bay.deck.media': 'MEDIA',
    'bay.deck.image': 'IMAGE',
    'bay.deck.dossier': 'DOC',
    'bay.deck.wire': 'WIRE',
    'bay.wire.replay': 'REPLAY BUILD',
    'bay.wire.operate': 'OPERATE',
    'bay.wire.spin': 'SPIN',
    'bay.wire.scan': 'SCAN',
    'bay.wire.explode': 'EXPLODE',
    'bay.wire.reset': 'RESET',
    'bay.wire.hint': 'Drag to orbit · Wheel to zoom · Click part',
    'bay.wire.parts_title': 'PARTS',
    'bay.wire.cat_title': 'CATALOGUE',
    'bay.wire.fallback_title': 'ENGINEERING DOSSIER FALLBACK',
    'rail.ops': 'CORE',
    'rail.bay': 'BAY',
    'rail.brain': 'BRAIN',
    'rail.chats': 'CHATS',
    'rail.logs': 'LOGS',
    'head.lang': 'EN/中',
    'head.lang_title': 'Switch Language · 切换中英文',
    'head.badge': 'BADGE',
    'head.badge_title': 'BSC · IQC Personnel Access Badge',
    'head.brain': 'BRAIN',
    'head.brain_title': '550W Cognitive Brain Hub',
    'head.wall': 'WALL',
    'head.wall_title': 'Open 16:9 Situation Wall',
    'head.auth': 'AUTH',
    'head.auth_title': 'Operator Authorization & Switch',
    'head.zen': 'ZEN',
    'head.zen_title': 'Focus Zen Mode (Alt+Z)',
    'head.cmdk': '⌘K',
    'head.cmdk_title': 'Command Palette (Ctrl+K)',
    'head.settings': 'SETTINGS',
    'head.settings_title': 'System, Voice & Module Settings',
    'head.utc': 'UTC · COORDINATED',
    'mob.dialogue': 'TERMINAL',
    'mob.stage': 'STAGE',
    'mob.ops': 'OPS',
    'plate.ready': 'SYSTEM NOMINAL · ALL TELEMETRY CHANNELS ONLINE',
    'plate.offline': 'LOCAL BACKEND UNREACHABLE · RECONNECTING OR SWITCH TO SIM',
    'plate.alert': 'ALERT DETECTED · CHECK TASK & LINK TELEMETRY',
    'plate.listening': 'CAPTURING OPERATOR VOICE · CLICK MIC TO TRANSCRIBE',
    'plate.speaking': '550W VOX CHANNEL BROADCASTING',
    'plate.thinking': 'COGNITIVE REASONING PIPELINE ACTIVE',
    'plate.pending': 'DRAFT ACTION PENDING APPROVAL · CONFIRM IN TERMINAL',
    'pulse.view': 'VIEW',
    'pulse.ack': 'ACK',
    'dlg.close': 'CLOSE',
    'dlg.done': 'DONE',
    'dlg.cancel': 'CANCEL',
    'auth.title': '550W OPERATOR AUTHORIZATION · AUTH GATE',
    'auth.submit': 'VERIFY ACCESS',
    'auth.logout': 'LOGOUT SESSION',
    'cmdk.title': 'COMMAND PALETTE · QUICK DISPATCH',
    'cmdk.placeholder': 'Filter commands, scenes, views, tactical modes, brain tabs, or ask MOSS…',
    'cmdk.hint': '↑↓ Select · Enter Run · Esc Close',
    'settings.title': 'CONSOLE SETTINGS · WORKBENCH',
    'settings.c_note': 'C-grade operator session: CS-only admin controls are hidden by RBAC policy.',
    'settings.tab.display': 'DISPLAY & SKINS',
    'settings.tab.voice': 'VOICE',
    'settings.tab.providers': 'PROVIDERS',
    'settings.tab.media': 'MEDIA',
    'settings.tab.geo': 'GEO',
    'settings.tab.badge': 'BADGE',
    'settings.tab.system': 'SYSTEM',
    'settings.sub.display': '3 Skins · Scenes · H50 OLED',
    'settings.sub.voice': 'Acoustic Engine · 18 Emotions · Lexicon',
    'settings.sub.providers': 'LLM Core · Personas · Gateways',
    'settings.sub.media': 'Local Library · Navidrome · Online',
    'settings.sub.geo': 'Vector Map · 34 Hubs · Meteo Station',
    'settings.sub.badge': 'BSC Access Card · Portrait · Codes',
    'settings.sub.system': 'Diagnostics · Desktop Bridge · SIM',
    'viewer.title': 'STAGE VIEWER · FULL PREVIEW',
    'viewer.copy': 'COPY',
    'viewer.ext': 'OPEN EXT',
    'brain.title': '550W COGNITIVE BRAIN HUB',
    'toast.autospeak_on': 'Auto voice playback enabled.',
    'toast.autospeak_off': 'Auto voice playback disabled.',
    'toast.mute_on': 'Audio output muted.',
    'toast.mute_off': 'Audio output restored.',
    'toast.lang_switched': 'Interface language switched to English.',
    'toast.screen_captured': 'Screen frame captured and attached to composer.',
    'toast.camera_captured': 'Camera snapshot captured and attached to composer.',
    'toast.saved': 'Settings saved.',
    'common.save': 'SAVE',
    'common.refresh': 'REFRESH',
    'common.search': 'SEARCH',
    'common.add': 'ADD',
    'common.delete': 'DELETE',
    'common.edit': 'EDIT',
    'common.preview': 'PREVIEW',
    'common.play': 'PLAY',
    'common.test': 'TEST',
    'common.reset': 'RESET',
    'common.loading': 'Loading…',
    'common.empty': 'No entries',
    'common.on': 'ON',
    'common.off': 'OFF',
    'common.configured': 'CONFIGURED',
    'common.unset': 'UNSET',
  },
};

function normalizeLocale(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s.startsWith('en')) return 'en';
  if (s.startsWith('zh')) return 'zh-CN';
  return 'zh-CN';
}

function readInitialLocale() {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(LOCALE_KEY) || localStorage.getItem(FALLBACK_LOCALE_KEY);
      if (saved) return normalizeLocale(saved);
    }
  } catch { /* ignore */ }
  return 'zh-CN';
}

let currentLocale = readInitialLocale();
const listeners = new Set();

export function getLocale() {
  return currentLocale;
}

export function localized(zh, en) {
  return currentLocale === 'en' ? en : zh;
}

export function t(key, vars = null) {
  const table = DICT[currentLocale] || DICT['zh-CN'];
  let text = table[key] ?? DICT['zh-CN'][key] ?? String(key || '');
  if (vars && typeof vars === 'object') {
    text = text.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));
  }
  return text;
}

export function applyLocale(root = typeof document !== 'undefined' ? document : null) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = currentLocale;
  }
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key && 'placeholder' in el) el.placeholder = t(key);
  });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const key = el.getAttribute('data-i18n-title');
    if (key) el.title = t(key);
  });
  root.querySelectorAll('[data-i18n-aria]').forEach((el) => {
    const key = el.getAttribute('data-i18n-aria');
    if (key) el.setAttribute('aria-label', t(key));
  });
}

export function setLocale(lang, { silent = false } = {}) {
  const next = normalizeLocale(lang);
  if (!SUPPORTED.has(next)) return currentLocale;
  const changed = next !== currentLocale;
  currentLocale = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCALE_KEY, next);
      localStorage.setItem(FALLBACK_LOCALE_KEY, next);
    }
  } catch { /* ignore */ }
  if (typeof document !== 'undefined') {
    applyLocale(document);
  }
  if (changed && !silent) {
    for (const cb of [...listeners]) {
      try { cb(next); } catch { /* isolate */ }
    }
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('we2:locale-change', { detail: { locale: next } }));
    }
  }
  return currentLocale;
}

export function onLocaleChange(cb) {
  if (typeof cb !== 'function') return () => {};
  listeners.add(cb);
  return () => listeners.delete(cb);
}
