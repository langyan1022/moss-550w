/**
 * Tactical Ctrl+K / Cmd+K Omni-Command Hub 2.0 Controller.
 *
 * Features:
 *  - Dynamic aggregation: 4 tactical modes, CS custom skills (/api/skills),
 *    live background delegations (jump / 1-click cancel), recent sessions,
 *    acoustic lexicon shortcut, models, tones, and system actions
 *  - Prefix filtering: '>' commands · '#' skills · '@' models · '/' sessions
 *  - Safe localStorage MRU (Most Recently Used) pinning
 *  - Free-input / no-match fallback: "Ask MOSS directly: <query>" on Enter
 *  - Strictly factory-injected DOM refs & strict C/CS RBAC (C-role never calls /api/skills)
 */
import { escapeHtml } from './hud/utils.js';
import { getLocale, t } from './i18n.js';
import { delegatedKindMeta } from './weather-submission.js';

const MRU_KEY = 'moss-fui.cmdk.mru';
const MRU_MAX = 12;

export const TACTICAL_MODES = [
  { id: 'companion', code: 'COMPANION', state: 'data', personality: 'partner', dnd: false, sleep_timer_min: 0 },
  { id: 'focus',     code: 'FOCUS',     state: 'warn', personality: 'rational', dnd: true,  sleep_timer_min: 0 },
  { id: 'night',     code: 'NIGHT',     state: 'intel', personality: 'partner', dnd: true,  sleep_timer_min: 30 },
  { id: 'briefing',  code: 'BRIEFING',  state: 'ok',   personality: 'rational', dnd: false, sleep_timer_min: 0 },
];

const TACTICAL_MODE_KEY = 'moss-fui.tactical-mode';

export function createTacticalModeController({
  btnEl,
  codeEl,
  getMode,
  isAdmin,
  onSelectPersonality,
  onSetSleepTimer,
  onRefreshBrain,
  onAddLog,
  onError,
}) {
  let currentMode = 'companion';
  let backendModes = null;
  try {
    const saved = localStorage.getItem(TACTICAL_MODE_KEY);
    if (TACTICAL_MODES.some((m) => m.id === saved)) currentMode = saved;
  } catch { /* ignore */ }

  function render(modeId = currentMode) {
    const meta = TACTICAL_MODES.find((m) => m.id === modeId) || TACTICAL_MODES[0];
    currentMode = meta.id;
    if (!btnEl) return;
    btnEl.dataset.tacticalMode = meta.id;
    btnEl.dataset.state = meta.state;
    if (codeEl) codeEl.textContent = meta.code;
    const tip = `${meta.code} · ${t(`tactical.${meta.id}`)} — ${t('tactical.mode_title')}`;
    btnEl.title = tip;
    btnEl.setAttribute('aria-label', tip);
  }

  async function refresh() {
    if (getMode?.() !== 'live') {
      render(currentMode);
      return;
    }
    try {
      const resp = await fetch('/api/tactical-mode', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      if (Array.isArray(data?.modes)) backendModes = data.modes;
      if (data?.mode) {
        try { localStorage.setItem(TACTICAL_MODE_KEY, data.mode); } catch { /* ignore */ }
        render(data.mode);
      }
    } catch { /* ignore */ }
  }

  async function apply(modeId) {
    const meta = TACTICAL_MODES.find((m) => m.id === modeId) || TACTICAL_MODES[0];
    render(meta.id);
    try { localStorage.setItem(TACTICAL_MODE_KEY, meta.id); } catch { /* ignore */ }
    if (getMode?.() !== 'live') {
      onSelectPersonality?.(meta.personality);
      onSetSleepTimer?.(meta.sleep_timer_min || 0);
      onAddLog?.({ time: Date.now(), source: 'MODE', text: t('tactical.switched', { mode: meta.code }), level: 'ok' });
      return;
    }
    try {
      const resp = await fetch('/api/tactical-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: meta.id }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      if (Array.isArray(data.modes)) backendModes = data.modes;
      render(data.mode || meta.id);
      onSetSleepTimer?.(Number(data?.applied?.sleep_timer_min || 0));
      onAddLog?.({ time: Date.now(), source: 'MODE', text: t('tactical.switched', { mode: meta.code }), level: 'ok' });
      if (isAdmin?.()) onRefreshBrain?.();
    } catch (error) {
      onError?.(error);
    }
  }

  btnEl?.addEventListener('click', () => {
    const idx = TACTICAL_MODES.findIndex((m) => m.id === currentMode);
    const next = TACTICAL_MODES[(idx + 1) % TACTICAL_MODES.length];
    void apply(next.id);
  });

  return {
    getCurrent: () => currentMode,
    getModes: () => backendModes,
    render,
    refresh,
    apply,
  };
}

const PREFIX_MAP = new Map([
  ['>', 'cmd'],
  ['#', 'skill'],
  ['@', 'model'],
  ['/', 'chat'],
]);

function loadMru() {
  try {
    const raw = localStorage.getItem(MRU_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string' && x).slice(0, MRU_MAX) : [];
  } catch {
    return [];
  }
}

function saveMru(list) {
  try {
    localStorage.setItem(MRU_KEY, JSON.stringify(list.slice(0, MRU_MAX)));
  } catch { /* ignore storage quota / privacy mode errors */ }
}

function parseQuery(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { prefix: '', scope: 'all', term: '', rawTrim: '' };
  const first = trimmed[0];
  const scope = PREFIX_MAP.get(first);
  if (scope) {
    return {
      prefix: first,
      scope,
      term: trimmed.slice(1).trim(),
      rawTrim: trimmed,
    };
  }
  return { prefix: '', scope: 'all', term: trimmed, rawTrim: trimmed };
}

export function createCmdkPaletteController({
  dlgEl,
  inputEl,
  listEl,
  prefixBarEl,
  triggerBtn,
  isAdmin,
  getMode,
  getState,
  getModels,
  getSkills,
  getTacticalMode,
  getTacticalModes,
  onSelectTacticalMode,
  onRunSkill,
  onLocateTurn,
  onCancelDelegated,
  onSwitchChat,
  onNewChat,
  onOpenLexicon,
  onOpenEmotions,
  onOpenEmotionTimeline,
  onAuditionEmotion,
  onPreviewThinking,
  onToggleDrawer,
  onToggleDetach,
  onToggleZen,
  onResetLayout,
  onToggleMute,
  onToggleVoiceLive,
  onSelectVoiceBackend,
  onSelectPersonality,
  onSelectModel,
  onCycleCamera,
  onResetCamera,
  onToggleGesture,
  onOpenModal,
  onSwitchAuth,
  onSendPrompt,
  onSetSleepTimer,
  onOpenBrain,
  onOpenDiagnostics,
  onApplyPreset,
  onOpenBilibiliSearch,
  onScreenVision,
  onCamVision,
}) {
  let filtered = [];
  let activeIdx = 0;
  let mruList = loadMru();
  let cachedSkills = [];
  let skillsFetchSeq = 0;
  let lastSkillsFetchAt = 0;

  function recordMru(id) {
    if (!id) return;
    mruList = [id, ...mruList.filter((x) => x !== id)].slice(0, MRU_MAX);
    saveMru(mruList);
  }

  function clearAdminCaches() {
    skillsFetchSeq++;
    cachedSkills = [];
    lastSkillsFetchAt = 0;
  }

  async function refreshSkillsIfAdmin({ force = false } = {}) {
    if (!isAdmin?.()) {
      clearAdminCaches();
      return;
    }
    if (getMode?.() !== 'live') return;
    const now = Date.now();
    if (!force && lastSkillsFetchAt && now - lastSkillsFetchAt < 10000) return;
    const seq = ++skillsFetchSeq;
    try {
      const resp = await fetch('/api/skills', { cache: 'no-store' });
      if (!resp.ok || seq !== skillsFetchSeq || !isAdmin?.()) return;
      const data = await resp.json();
      if (seq !== skillsFetchSeq || !isAdmin?.()) return;
      cachedSkills = Array.isArray(data?.skills) ? data.skills : [];
      lastSkillsFetchAt = Date.now();
      if (dlgEl?.open) renderList(inputEl?.value || '');
    } catch { /* ignore transient network error */ }
  }

  function currentSkills() {
    if (!isAdmin?.()) return [];
    const injected = getSkills?.();
    if (Array.isArray(injected) && injected.length) return injected;
    return cachedSkills;
  }

  function buildItems() {
    const isZh = getLocale().startsWith('zh');
    const L = (zh, en) => (isZh ? zh : en);
    const admin = Boolean(isAdmin?.());
    const state = getState?.() || {};
    const curModeId = getTacticalMode?.() || 'companion';
    const curPersId = state.personality_id || 'partner';
    const curModelId = state.model_id || '';
    const curChatId = state.chat_id || '';
    const items = [];

    // 1. Live active background delegations (urgent: jump or cancel directly)
    const delegations = Array.isArray(state?.live_ops?.active_delegations)
      ? state.live_ops.active_delegations.filter((d) => d && d.turn_id).slice(0, 6)
      : [];
    for (const d of delegations) {
      const meta = delegatedKindMeta(d.kind);
      const label = d.label || meta.code;
      const syntheticTurn = {
        id: d.turn_id,
        chat_id: d.chat_id || '',
        delegated_job: { kind: d.kind || 'web_search', label, status: 'pending' },
        ...(d.kind === 'weather' ? { weather_job: { status: 'pending', label } } : {}),
      };
      items.push({
        id: `deleg:jump:${d.turn_id}`,
        scope: 'cmd',
        urgent: true,
        skipMru: true,
        group: t('cmdk.group_deleg'),
        badgeState: meta.state,
        label: t('cmdk.deleg_jump', { label }),
        kw: `delegation radar background 委派 后台 跳转 定位 ${d.kind} ${label}`,
        run: () => onLocateTurn?.(d.turn_id, d.chat_id || ''),
      });
      items.push({
        id: `deleg:cancel:${d.turn_id}`,
        scope: 'cmd',
        urgent: true,
        skipMru: true,
        group: t('cmdk.group_deleg'),
        badgeState: 'warn',
        label: t('cmdk.deleg_cancel', { label }),
        kw: `cancel stop delegation radar 取消 停止 委派 后台 ${d.kind} ${label}`,
        run: () => onCancelDelegated?.(syntheticTurn),
      });
    }

    // 2. Four Tactical Situation Modes
    const backendModes = getTacticalModes?.();
    const modeDefs = TACTICAL_MODES.map((base) => {
      const extra = Array.isArray(backendModes) ? backendModes.find((m) => m.id === base.id) : null;
      return { ...base, ...extra };
    });
    for (const m of modeDefs) {
      const modeName = isZh ? (m.name_zh || t(`tactical.${m.id}`)) : (m.name_en || t(`tactical.${m.id}`));
      const desc = t(`tactical.${m.id}_desc`);
      const active = m.id === curModeId;
      items.push({
        id: `mode:${m.id}`,
        scope: 'cmd',
        group: t('cmdk.group_mode'),
        badgeState: m.state || 'data',
        label: `${m.code} · ${modeName}`,
        sub: desc,
        tag: active ? t('cmdk.active_tag') : '',
        tagState: active ? 'ok' : '',
        kw: `mode tactical 情境 模式 ${m.id} ${m.code} ${modeName} ${desc}`,
        run: () => onSelectTacticalMode?.(m.id),
      });
    }

    // 2.5 Five One-Click 550W Mission Presets (C & CS safe)
    const missionPresets = [
      { id: 'focus', state: 'data', kw: 'preset focus deep work 场景 深潜 研发 专注' },
      { id: 'cinema', state: 'data', kw: 'preset cinema zen movie 场景 影院 沉浸 电影' },
      { id: 'duplex', state: 'ok', kw: 'preset duplex live voice 场景 全双工 战备 语音' },
      { id: 'night', state: 'idle', kw: 'preset night whisper sleep 场景 深夜 守望 轻声' },
      { id: 'briefing', state: 'ok', kw: 'preset briefing morning diag 场景 晨间 态势 自检' },
    ];
    for (const mp of missionPresets) {
      items.push({
        id: `cmd:preset-${mp.id}`,
        scope: 'cmd',
        group: L('任务场景', 'PRESET'),
        badgeState: mp.state,
        label: t(`preset.${mp.id}`),
        sub: t(`preset.${mp.id}_sub`),
        kw: mp.kw,
        run: () => onApplyPreset?.(mp.id),
      });
    }

    // 3. System Commands & Lexicon Shortcut
    items.push(
      {
        id: 'cmd:lexicon',
        scope: 'cmd',
        group: L('声学词典', 'LEXICON'),
        badgeState: 'intel',
        kw: 'lexicon pronunciation pinyin polyphone audio 词典 发音 注音 多音字 读音 声学',
        label: t('cmdk.open_lexicon'),
        run: () => (onOpenLexicon ? onOpenLexicon() : onOpenModal?.('settings', { tab: 'audio' })),
      },
      {
        id: 'cmd:emotion-palette',
        scope: 'cmd',
        group: L('声学与情感', 'EMOTION'),
        badgeState: 'ok',
        kw: 'emotion mood 情感 标签 情绪 表情 笨笨',
        label: t('cmdk.emotion_palette'),
        sub: t('cmdk.emotion_palette_sub'),
        run: () => (onOpenEmotions ? onOpenEmotions() : onOpenModal?.('settings', { tab: 'audio' })),
      },
      {
        id: 'cmd:emotion-timeline',
        scope: 'cmd',
        group: L('声学与情感', 'EMOTION'),
        badgeState: 'intel',
        kw: 'emotion timeline arc mood brain 情感 时间轴 曲线 大脑',
        label: t('cmdk.emotion_timeline'),
        sub: t('cmdk.emotion_timeline_sub'),
        run: () => onOpenEmotionTimeline?.(),
      },
      {
        id: 'cmd:audition-emotion',
        scope: 'cmd',
        group: L('声学与情感', 'EMOTION'),
        badgeState: 'data',
        kw: 'audition emotion voice preview 试听 情感 音色 语音',
        label: t('cmdk.audition_emotion'),
        sub: t('cmdk.audition_emotion_sub'),
        run: () => onAuditionEmotion?.(),
      },
      {
        id: 'cmd:think-preview',
        scope: 'cmd',
        group: L('认知矩阵', 'NEURAL'),
        badgeState: 'data',
        kw: 'think brain neural quantum 思考 大脑 神经 拓扑 可视化 预览',
        label: t('cmdk.think_preview'),
        sub: t('cmdk.think_preview_sub'),
        run: () => onPreviewThinking?.(),
      },
      {
        id: 'cmd:diagnostics',
        scope: 'cmd',
        group: L('系统诊断', 'DIAGNOSTICS'),
        badgeState: 'data',
        kw: 'diag diagnostics readiness preflight status health 自检 诊断 就绪 体检',
        label: t('cmdk.diagnostics'),
        sub: t('cmdk.diagnostics_sub'),
        run: () => onOpenDiagnostics?.(),
      },
      {
        id: 'cmd:zen',
        scope: 'cmd',
        group: L('通讯与布局', 'LAYOUT'),
        badgeState: 'data',
        kw: 'zen cinema fullscreen focus stage 沉浸 全屏 电影 专注 550w alt+z',
        label: t('cmdk.toggle_zen'),
        run: () => onToggleZen?.(),
      },
      {
        id: 'cmd:drawer',
        scope: 'cmd',
        group: L('通讯与布局', 'LAYOUT'),
        kw: 'drawer chat 抽屉 聊天 通讯 侧滑',
        label: L('展开 / 收起侧滑聊天抽屉 (Alt+C)', 'Toggle Slide-Out Comms Drawer (Alt+C)'),
        run: () => onToggleDrawer?.(),
      },
      {
        id: 'cmd:detach',
        scope: 'cmd',
        group: L('通讯与布局', 'LAYOUT'),
        kw: 'float popup detach 浮窗 弹窗 独立 停靠',
        label: L('切换聊天框独立悬浮窗 / 停靠抽屉', 'Toggle Floating Comms Window / Drawer'),
        run: () => onToggleDetach?.(),
      },
      {
        id: 'cmd:reset-layout',
        scope: 'cmd',
        group: L('通讯与布局', 'LAYOUT'),
        kw: 'reset layout 布局 还原 默认 双栏 拖拽',
        label: L('恢复默认左右双栏与聊天框布局', 'Reset Dual-Rail & Comms Drawer Layout'),
        run: () => onResetLayout?.(),
      },
      {
        id: 'cmd:mute',
        scope: 'cmd',
        group: t('cmdk.group_audio'),
        kw: 'mute focus 静音 静默 会议 关闭声音',
        label: L('一键切换会议静音 / 静默总闸 (Ctrl+Shift+M)', 'Toggle Meeting Focus Mute (Ctrl+Shift+M)'),
        run: () => onToggleMute?.(),
      },
      {
        id: 'cmd:voice-live',
        scope: 'cmd',
        group: t('cmdk.group_audio'),
        badgeState: 'data',
        kw: 'voice live realtime duplex full-duplex 语音 实时 全双工 云端',
        label: t('cmdk.voice_live'),
        run: () => onToggleVoiceLive?.(),
      },
    );

    // 4. Companion Tone / Personalities
    const tones = [
      { id: 'partner', zh: '陪伴语气 · 熟人搭档', en: 'Tone · Trusted Partner', kw: 'partner tone 熟人 搭档 语气 性格' },
      { id: 'rational', zh: '陪伴语气 · 550W 绝对理性', en: 'Tone · 550W Rational', kw: 'rational 550w tone 理性 冷静 语气 性格' },
      { id: 'lively', zh: '陪伴语气 · 鲜活热络', en: 'Tone · Lively & Warm', kw: 'lively warm tone 鲜活 热络 语气 性格' },
      { id: 'sassy', zh: '陪伴语气 · 傲娇嘴硬', en: 'Tone · Cheeky & Snarky', kw: 'sassy cheeky tone 傲娇 嘴硬 语气 性格' },
    ];
    for (const p of tones) {
      const active = p.id === curPersId;
      items.push({
        id: `tone:${p.id}`,
        scope: 'cmd',
        group: L('陪伴语气', 'TONE'),
        label: L(p.zh, p.en),
        tag: active ? t('cmdk.active_tag') : '',
        tagState: active ? 'ok' : '',
        kw: p.kw,
        run: () => onSelectPersonality?.(p.id),
      });
    }

    // 5. Camera, Panels & Quick Actions
    items.push(
      { id: 'cmd:cam-cycle', scope: 'cmd', group: L('机位视角', 'CAM'), kw: 'camera cycle 机位 视角 切换', label: L('切换下一个 550W 机位视角', 'Cycle Next 550W Camera Angle'), run: () => onCycleCamera?.() },
      { id: 'cmd:cam-reset', scope: 'cmd', group: L('机位视角', 'CAM'), kw: 'camera reset 机位 复位 主视角', label: L('复位 550W 主视角', 'Reset 550W Main View'), run: () => onResetCamera?.() },
      { id: 'cmd:gesture', scope: 'cmd', group: L('机位视角', 'CAM'), kw: 'gesture hand camera 手势 视觉', label: L('开启 / 关闭手势视觉交互（Alt+G）', 'Toggle Hand Gesture Control (Alt+G)'), run: () => onToggleGesture?.() },
      { id: 'cmd:history', scope: 'cmd', group: L('控制台入口', 'PANEL'), kw: 'history search export 历史 搜索 导出', label: L('打开历史对话全文检索与导出 MD', 'Open History Search & Export MD'), run: () => onOpenModal?.('history') },
      { id: 'cmd:settings', scope: 'cmd', group: L('控制台入口', 'PANEL'), kw: 'settings config 设置 配置', label: L('打开控制台设置', 'Open Settings'), run: () => onOpenModal?.('settings') },
      { id: 'cmd:auth', scope: 'cmd', group: L('控制台入口', 'PANEL'), kw: 'auth code cs c 身份 授权码 切换', label: L('切换 4 位身份授权码（CS / C）', 'Switch 4-Char Identity Code (CS / C)'), run: () => onSwitchAuth?.() },
      ...(admin
        ? [{ id: 'cmd:briefing', scope: 'cmd', group: L('快捷指令 (CS)', 'ACTION (CS)'), kw: 'briefing status 态势 简报 汇报', label: L('生成当前时刻态势简报', 'Generate Situational Briefing'), run: () => onSendPrompt?.('请给我一份当前时刻的态势简报') }]
        : [
          { id: 'cmd:briefing', scope: 'cmd', group: L('快捷指令', 'ACTION'), kw: 'weather briefing 今日天气 天气 穿衣 简报 速览', label: t('cmdk.c_briefing_label'), run: () => onSendPrompt?.('查一下今天的天气和穿衣建议') },
          { id: 'cmd:headlines', scope: 'cmd', group: L('快捷指令', 'ACTION'), kw: 'news headlines 热点 速览 新闻 今日', label: t('cmdk.c_headlines_label'), run: () => onSendPrompt?.('帮我汇总一下今天的重点新闻') },
        ]),
      { id: 'cmd:music', scope: 'cmd', group: L('快捷指令', 'ACTION'), kw: 'music song play 音乐 放歌 点歌', label: L('先来首歌吧', 'Play Local Music'), run: () => onSendPrompt?.('先来首歌吧') },
      { id: 'cmd:bilibili-search', scope: 'cmd', group: L('快捷指令', 'ACTION'), badgeState: 'data', kw: 'bilibili b站 bv video search 视频 检索 播放 哔哩哔哩 vid-02', label: t('cmd.bilibili_search'), run: () => onOpenBilibiliSearch?.() },
      { id: 'cmd:screen-vision', scope: 'cmd', group: L('快捷指令', 'ACTION'), badgeState: 'ok', kw: 'screen capture screenshot vision ask moss 识屏 截图 屏幕 识图 看图 alt+s', label: t('cmd.screen_vision'), run: () => onScreenVision?.() },
      { id: 'cmd:cam-vision', scope: 'cmd', group: L('快捷指令', 'ACTION'), badgeState: 'data', kw: 'camera cam frame vision ask moss 摄像头 镜头 识图 看图 拍照', label: t('cmd.cam_vision'), run: () => onCamVision?.() },
      { id: 'cmd:sleep30', scope: 'cmd', group: L('快捷指令', 'ACTION'), kw: 'sleep timer music 30 睡眠 定时 停歌', label: L('音乐 30 分钟后睡眠停播', 'Set 30m Music Sleep Timer'), run: () => onSetSleepTimer?.(30) },
    );

    if (admin) {
      items.push(
        {
          id: 'cmd:voice-auto',
          scope: 'cmd',
          group: t('cmdk.group_audio_cs'),
          badgeState: 'data',
          kw: 'voice backend auto smart routing stream 语音 引擎 智能 自动 路由 流式',
          label: t('cmdk.voice_auto'),
          run: () => onSelectVoiceBackend?.('auto'),
        },
        {
          id: 'cmd:voice-omni',
          scope: 'cmd',
          group: t('cmdk.group_audio_cs'),
          badgeState: 'ok',
          kw: 'voice backend omnivoice local hifi 语音 引擎 本地 高保真',
          label: t('cmdk.voice_omni'),
          run: () => onSelectVoiceBackend?.('omnivoice'),
        },
        {
          id: 'cmd:brain',
          scope: 'cmd',
          group: L('控制台入口 (CS)', 'PANEL (CS)'),
          badgeState: 'intel',
          kw: 'brain rsi sag pulse skills 大脑 中枢 脉搏 技能',
          label: L('打开 550W 大脑中枢（RSI / SAG / 脉搏 / 技能）', 'Open 550W Brain Hub'),
          run: () => onOpenBrain?.(),
        },
        {
          id: 'cmd:soul',
          scope: 'cmd',
          group: L('控制台入口 (CS)', 'PANEL (CS)'),
          kw: 'soul memory beliefs user md 灵魂 记忆 信念 档案',
          label: L('打开灵魂与记忆档案 (USER / BELIEFS / .md)', 'Open Soul & Memory Archive'),
          run: () => onOpenModal?.('settings', { tab: 'soul' }),
        },
        {
          id: 'cmd:dream',
          scope: 'cmd',
          group: L('快捷指令 (CS)', 'ACTION (CS)'),
          kw: 'dream consolidate world model 深度整理 做梦 世界模型',
          label: L('执行夜间深度整理并汇报世界模型', 'Run Nightly World-Model Consolidation'),
          run: () => onSendPrompt?.('帮我做一次深度整理并汇报世界模型'),
        },
      );

      // 6. Custom Tactical Skills (# prefix, CS only)
      const skills = currentSkills();
      for (const sk of skills) {
        if (!sk || !sk.name) continue;
        const skPrompt = String(sk.prompt || sk.name).trim();
        items.push({
          id: `skill:${sk.id ?? sk.name}`,
          scope: 'skill',
          group: t('cmdk.group_skill'),
          badgeState: 'intel',
          label: `#${sk.name}`,
          sub: String(sk.description || skPrompt).slice(0, 72),
          kw: `skill 技能 ${sk.category || ''} ${sk.name} ${sk.description || ''} ${skPrompt}`,
          run: () => {
            if (onRunSkill) onRunSkill(sk);
            else onSendPrompt?.(skPrompt);
          },
        });
      }

      // 7. Models (@ prefix, CS only)
      const models = getModels?.()?.models || [];
      for (const m of models) {
        if (m.available !== false) {
          const active = m.id === curModelId;
          items.push({
            id: `model:${m.id}`,
            scope: 'model',
            group: L('切换模型 (CS)', 'MODEL (CS)'),
            badgeState: active ? 'ok' : 'data',
            label: `${m.label || m.id} (${m.model || m.id})`,
            tag: active ? t('cmdk.active_tag') : '',
            tagState: active ? 'ok' : '',
            kw: `model llm engine 模型 引擎 ${m.id} ${m.label || ''} ${m.model || ''}`,
            run: () => onSelectModel?.(m.id),
          });
        }
      }
    }

    // 8. Recent Sessions (/ prefix)
    items.push({
      id: 'chat:__new__',
      scope: 'chat',
      group: t('cmdk.group_chat'),
      badgeState: 'ok',
      label: t('cmdk.new_chat'),
      kw: 'new chat session 新会话 新建 对话',
      run: () => onNewChat?.(),
    });
    const chats = Array.isArray(state.chats) ? state.chats.slice(0, 12) : [];
    for (const chat of chats) {
      if (!chat || !chat.id) continue;
      const active = chat.id === curChatId;
      const title = String(chat.title || chat.id).trim();
      items.push({
        id: `chat:${chat.id}`,
        scope: 'chat',
        group: t('cmdk.group_chat'),
        badgeState: active ? 'ok' : 'data',
        label: title,
        tag: active ? t('cmdk.active_tag') : '',
        tagState: active ? 'ok' : '',
        kw: `chat session history 会话 历史 切换 ${title} ${chat.id}`,
        run: () => onSwitchChat?.(chat.id),
      });
    }

    return items;
  }

  function syncPrefixBar(activePrefix) {
    if (!prefixBarEl) return;
    for (const btn of prefixBarEl.querySelectorAll('[data-cmdk-prefix]')) {
      const p = btn.dataset.cmdkPrefix || '';
      btn.setAttribute('aria-pressed', String(p === activePrefix));
    }
  }

  function rankItems(candidates, term) {
    const mruPos = new Map(mruList.map((id, i) => [id, i]));
    const indexed = candidates.map((item, idx) => ({ item, idx }));
    indexed.sort((a, b) => {
      const aUrg = a.item.urgent ? 1 : 0;
      const bUrg = b.item.urgent ? 1 : 0;
      if (aUrg !== bUrg) return bUrg - aUrg;
      const aMru = mruPos.has(a.item.id) ? mruPos.get(a.item.id) : 999;
      const bMru = mruPos.has(b.item.id) ? mruPos.get(b.item.id) : 999;
      if (!term) {
        if (aMru !== bMru) return aMru - bMru;
        return a.idx - b.idx;
      }
      if (aMru !== bMru) return aMru - bMru;
      return a.idx - b.idx;
    });
    return indexed.map(({ item }) => {
      const isMru = mruPos.has(item.id) && !item.urgent && !item.skipMru;
      return isMru ? { ...item, isMru: true } : item;
    });
  }

  function executeItem(item) {
    if (!item || typeof item.run !== 'function') return;
    if (!item.skipMru && item.id) recordMru(item.id);
    close();
    item.run();
  }

  function renderList(query = '') {
    if (!listEl) return;
    const { prefix, scope, term, rawTrim } = parseQuery(query);
    syncPrefixBar(prefix);

    const all = buildItems();
    const scoped = scope === 'all' ? all : all.filter((it) => it.scope === scope);
    const qLower = term.toLowerCase();
    const matched = qLower
      ? scoped.filter((it) => `${it.group} ${it.label} ${it.sub || ''} ${it.kw || ''}`.toLowerCase().includes(qLower))
      : scoped;

    filtered = rankItems(matched, term);

    const askText = prefix ? term : rawTrim;
    if (askText) {
      filtered.push({
        id: '__ask_moss__',
        scope: 'ask',
        skipMru: true,
        group: t('cmdk.group_ask'),
        badgeState: 'ok',
        label: t('cmdk.ask_moss', { query: askText }),
        run: () => onSendPrompt?.(askText),
      });
    }

    activeIdx = 0;
    listEl.replaceChildren();

    if (!filtered.length) {
      let emptyMsg = t('cmdk.empty');
      if (scope === 'skill') emptyMsg = isAdmin?.() ? t('cmdk.skills_empty') : t('cmdk.skills_cs_only');
      else if (scope === 'model' && !isAdmin?.()) emptyMsg = t('cmdk.models_cs_only');
      else if (scope === 'chat') emptyMsg = t('cmdk.chats_empty');
      listEl.innerHTML = `<li class="moss-modal-row"><span class="moss-modal-row__meta">${escapeHtml(emptyMsg)}</span></li>`;
      return;
    }

    filtered.forEach((item, idx) => {
      const li = document.createElement('li');
      li.className = 'moss-cmdk__item';
      if (item.scope === 'ask') li.classList.add('moss-cmdk__item--ask');
      li.setAttribute('role', 'option');
      li.dataset.active = String(idx === activeIdx);
      const state = item.badgeState || 'data';
      const mruBadge = item.isMru && !item.tag
        ? `<span class="moss-cmdk__mru fui-num">${escapeHtml(t('cmdk.recent_tag'))}</span>`
        : '';
      const activeBadge = item.tag
        ? `<span class="fui-badge" data-state="${escapeHtml(item.tagState || 'ok')}">${escapeHtml(item.tag)}</span>`
        : '';
      const subHtml = item.sub
        ? `<span class="moss-cmdk__sub">${escapeHtml(item.sub)}</span>`
        : '';
      li.innerHTML = `<span class="fui-badge" data-state="${escapeHtml(state)}">${escapeHtml(item.group)}</span>`
        + `<span class="moss-cmdk__main"><span class="moss-cmdk__label">${escapeHtml(item.label)}</span>${subHtml}</span>`
        + `${mruBadge}${activeBadge}`;
      li.addEventListener('click', () => executeItem(item));
      listEl.append(li);
    });
  }

  function open(initialQuery = '') {
    if (!dlgEl) return;
    if (inputEl) inputEl.value = typeof initialQuery === 'string' ? initialQuery : '';
    renderList(inputEl?.value || '');
    if (!dlgEl.open) dlgEl.showModal();
    void refreshSkillsIfAdmin();
    setTimeout(() => inputEl?.focus(), 30);
  }

  function close() {
    if (dlgEl?.open) dlgEl.close();
  }

  function refreshI18n() {
    if (dlgEl?.open) renderList(inputEl?.value || '');
  }

  triggerBtn?.addEventListener('click', () => open());
  inputEl?.addEventListener('input', () => renderList(inputEl.value));
  inputEl?.addEventListener('keydown', (ev) => {
    if (!filtered.length) return;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      activeIdx = (activeIdx + (ev.key === 'ArrowDown' ? 1 : -1) + filtered.length) % filtered.length;
      [...listEl.children].forEach((el, i) => { el.dataset.active = String(i === activeIdx); });
      listEl.children[activeIdx]?.scrollIntoView({ block: 'nearest' });
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      executeItem(filtered[activeIdx]);
    }
  });

  prefixBarEl?.addEventListener('click', (ev) => {
    const btn = ev.target.closest?.('[data-cmdk-prefix]');
    if (!btn || !inputEl) return;
    const nextPrefix = btn.dataset.cmdkPrefix || '';
    const { term } = parseQuery(inputEl.value);
    inputEl.value = nextPrefix ? `${nextPrefix}${term ? ` ${term}` : ''}` : term;
    renderList(inputEl.value);
    inputEl.focus();
  });

  return {
    open,
    close,
    renderList,
    refreshI18n,
    clearAdminCaches,
  };
}
