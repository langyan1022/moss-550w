/**
 * WE2 MOSS 550W Right-Wing 4-Tab Operations Rail (OPS / BRAIN / CHATS / LOGS) — Full Parity.
 *
 * Exports:
 *   createOpsRail(rootEl, {
 *     api, themeStore, onOpenAuth, onOpenSettings, onOpenBrainHub, onDigitalTwin, onToast, onLog
 *   }) -> {
 *     updateState(state), updateModels(data), updateReadiness(data),
 *     updateAuth(auth), updateLink(link), appendLog(entry), setActiveTab(tab)
 *   }
 *
 * Strict RBAC invariants:
 * - Every CS-only section/button carries data-cs-only="true".
 * - C-role NEVER requests /api/notes, /api/sag/*, /api/select-model, /api/timer-dismiss,
 *   /api/proactive/*, /api/hardware/moss/command, or /api/runtime-log/stream (zero HTTP 403).
 */
import { copyText, escapeHtml } from './markdown.js';
import { buildMossSectorData, createRadialSectorMatrix } from './radial-matrix.js';
import {
  createInfinityCameraState,
  disposeGpuRenderer,
  getInfinityStyle,
  prewarmInfinityGpu,
  renderInfinityGpu,
  setInfinityStyle,
  stepInfinityCamera,
} from './infinity-neural.js';

const INF_THINK_STAGES = [
  { id: 'perceive',   label: '感知 PERCEIVE' },
  { id: 'memory',     label: '记忆 MEMORY' },
  { id: 'route',      label: '路由 ROUTE' },
  { id: 'tools',      label: '工具 TOOLS' },
  { id: 'synthesize', label: '综合 SYNTH' },
  { id: 'affect',     label: '情感 AFFECT' },
];

const DEFAULT_PERSONALITIES = [
  { id: 'partner',  code: 'PARTNER', short: '搭档', label: '熟人搭档' },
  { id: 'rational', code: '550W',    short: '550W', label: '550W 绝对理性' },
  { id: 'lively',   code: 'LIVELY',  short: '热络', label: '鲜活热络' },
  { id: 'sassy',    code: 'SASSY',   short: '傲娇', label: '傲娇嘴硬' },
];

const TACTICAL_MODES = [
  { id: 'companion', idx: '01', code: 'COMPANION', short: '伴侣', label: '日常伴侣' },
  { id: 'focus',     idx: '02', code: 'FOCUS',     short: '专注', label: '专注工作' },
  { id: 'night',     idx: '03', code: 'NIGHT',     short: '深夜', label: '深夜轻语' },
  { id: 'briefing',  idx: '04', code: 'BRIEFING',  short: '简报', label: '战情简报' },
];

const SUBSYSTEM_SHORT = {
  llm: 'LLM',
  voice: 'VOX',
  smart_turn: 'TRN',
  realtime_live: 'LIV',
  affect: 'EMO',
  memory_cognition: 'MEM',
  desktop_shell: 'SHL',
};

const RADAR_PHASE_CODE = {
  standby: 'LOCK',
  thinking: 'EXEC',
  speaking: 'VOX',
  listening: 'LIVE',
  takeover: 'ALRT',
  offline: 'SIM',
};

const TACTICAL_ALIASES = {
  brief: 'briefing',
  ops: 'focus',
};

const VALID_TACTICAL_IDS = new Set(TACTICAL_MODES.map((m) => m.id));

const MISSION_PRESETS = [
  { id: 'focus',    code: 'SCN-01', label: '深潜研发' },
  { id: 'cinema',   code: 'SCN-02', label: '影院沉浸' },
  { id: 'duplex',   code: 'SCN-03', label: '全双工战备' },
  { id: 'night',    code: 'SCN-04', label: '深夜守望' },
  { id: 'briefing', code: 'SCN-05', label: '晨间态势' },
];

const TWIN_GESTURES = [
  { id: 'nod',    sym: '↕', code: 'NOD',    short: '点头', label: '点头确认' },
  { id: 'shake',  sym: '↔', code: 'SHAKE',  short: '摇头', label: '摇头否决' },
  { id: 'patrol', sym: '◎', code: 'PATROL', short: '巡视', label: '巡视扫描' },
  { id: 'reset',  sym: '⌖', code: 'RESET',  short: '复位', label: '镜头复位' },
];

const BRAIN_HUB_TABS = [
  { id: 'soul',     label: 'SOUL',    title: 'SOUL 灵魂与记忆' },
  { id: 'sag',      label: 'SAG',     title: 'SAG 知识图谱' },
  { id: 'rsi',      label: 'RSI',     title: 'RSI 反思与情绪' },
  { id: 'autonomy', label: 'v11',     title: 'v11 自治调度' },
  { id: 'iot',      label: 'IoT/MCP', title: '硬件与 MCP/HA' },
];

const SUBSYSTEM_LABELS = {
  llm: '核心大模型',
  voice: '语音引擎',
  smart_turn: '端点判停',
  realtime_live: '全双工 LIVE',
  affect: '情感共鸣',
  memory_cognition: '认知记忆',
  desktop_shell: '桌面外壳',
};

const SIM_BEATS = [
  { id: 'nominal',   label: 'NOMINAL 待机' },
  { id: 'listening', label: 'LISTEN 收音' },
  { id: 'thinking',  label: 'THINK 推演' },
  { id: 'speaking',  label: 'SPEAK 播报' },
  { id: 'degraded',  label: 'DEGRADED 降载' },
  { id: 'critical',  label: 'CRITICAL 告警' },
];

const VALID_TABS = ['ops', 'bay', 'brain', 'chats', 'logs'];

function normalizeTacticalMode(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (VALID_TACTICAL_IDS.has(clean)) return clean;
  if (clean in TACTICAL_ALIASES) return TACTICAL_ALIASES[clean];
  return null;
}

function fmtTime(ts) {
  const d = ts ? new Date(ts) : new Date();
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function parseExportedChatMarkdown(md) {
  const text = String(md || '');
  if (!text.trim()) return [];
  const sections = text.split(/^##\s+#\d+\s*·\s*/m).slice(1);
  const turns = [];
  for (const sec of sections) {
    const nl = sec.indexOf('\n');
    const createdAt = nl >= 0 ? sec.slice(0, nl).trim() : '';
    const body = nl >= 0 ? sec.slice(nl + 1) : sec;
    const uMatch = body.match(/\*\*[^*]+\*\*[：:]\s*([\s\S]*?)(?=\n\s*\*\*MOSS\*\*[：:]|$)/);
    const aMatch = body.match(/\*\*MOSS\*\*[：:]\s*([\s\S]*)$/);
    const user = uMatch ? uMatch[1].trim() : '';
    const reply = aMatch ? aMatch[1].trim() : '';
    if (user || reply) turns.push({ user, reply, created_at: createdAt, status: 'replied' });
  }
  return turns;
}

function buildSessionEssenceMarkdown({ title = '', chatId = '', turns = [] } = {}) {
  const safeTitle = String(title || chatId || '未命名会话').replace(/[\r\n]+/g, ' ').trim();
  const list = Array.isArray(turns) ? turns : [];
  const valid = list.filter((tr) => String(tr?.user || '').trim() || String(tr?.reply || '').trim());
  const picked = valid.length <= 12 ? valid : [...valid.slice(0, 2), ...valid.slice(-10)];
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const lines = [
    `# 会话精华摘要 · ${safeTitle}`,
    '',
    `- 会话编号：\`${chatId || 'local'}\` · 有效轮次：${valid.length}/${list.length} · 提炼时间：${stamp}`,
    '',
    '## 核心问答要点',
    '',
  ];
  if (!picked.length) {
    lines.push('- 暂无已完成的问答轮次。');
  } else {
    picked.forEach((tr, idx) => {
      const q = String(tr.user || '').replace(/\s+/g, ' ').trim().slice(0, 90) || '（无用户输入）';
      const a = String(tr.reply || tr.error || '').replace(/\s+/g, ' ').trim().slice(0, 220) || '（无回复正文）';
      lines.push(`${idx + 1}. **问**：${q}`);
      lines.push(`   - **答**：${a}`);
    });
  }
  const combined = lines.join('\n').trim();
  return combined.length > 3900 ? `${combined.slice(0, 3896).trimEnd()}\n…` : combined;
}

export function createOpsRail(rootEl, {
  api,
  themeStore,
  onOpenAuth,
  onOpenSettings,
  onOpenBrainHub,
  onDigitalTwin,
  onToast,
  onLog,
} = {}) {
  if (!rootEl) {
    return {
      updateState() {},
      updateModels() {},
      updateReadiness() {},
      updateAuth() {},
      updateLink() {},
      appendLog() {},
      setActiveTab() {},
    };
  }

  let activeTab = 'ops';
  let authState = { role: 'C', code: '', authorized: false, is_admin: false };
  let linkState = { mode: 'connecting', online: false };
  let latestState = null;
  let modelsData = { models: [], selected: '' };
  let readinessData = null;
  let currentTactical = 'companion';
  let currentPreset = '';
  let currentBeat = 'nominal';
  let pinnedChatIds = [];
  let chatSearchQuery = '';
  let chatSearchHits = null;
  let renamingChatId = null;
  let editingNote = null;
  let brainLoadedForRole = '';
  let logFilter = 'all';
  const logEntries = [];
  let opsMetaLoaded = false;
  let lastDistilledDigest = null; // { chatId, title, markdown }
  let currentPhase = 'standby';
  let infDestroyed = false;
  let infRaf = 0;
  let infLastTs = 0;
  let infTimeSec = 0;
  let infStyle = getInfinityStyle();
  const infCam = createInfinityCameraState({ yaw: 0.28, pitch: 0.24, zoom: 9.65 });
  let infDragging = false;
  let infHoveredId = null;
  let infHitTargets = [];
  let infThinkState = { active: false, phaseIdx: -1, label: '待命 · STANDBY', isError: false };
  let infMemories = [];
  let infPrewarmCancel = null;
  const reducedMotionQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  const isAdmin = () => authState?.role === 'CS' || Boolean(authState?.is_admin);

  rootEl.innerHTML = `
    <div class="we2-ops">
      <div class="we2-ops__resizer" data-ops-resizer role="separator" aria-orientation="vertical" aria-label="侧向拖拽调整右侧面板宽度（双击复位默认宽度）" title="向左拖拽拉宽 · 双击复位默认宽度"></div>
      <div class="we2-ops__tabs" role="tablist" aria-label="运维与光学检视页签">
        <button type="button" class="we2-ops__tab" role="tab" data-ops-tab="ops" aria-selected="true"><span class="we2-ops__tab-code">OPS</span><span class="we2-ops__tab-zh" data-i18n="rail.ops">核心</span></button>
        <button type="button" class="we2-ops__tab we2-ops__tab--bay" role="tab" data-ops-tab="bay" aria-selected="false" title="独立北弧光学检视舱：媒体 · 影像 · 图文 · 3D 线框">
          <span class="we2-ops__bay-dot" data-bay-dot hidden aria-hidden="true"></span>
          <span class="we2-ops__tab-code">BAY</span><span class="we2-ops__tab-zh" data-i18n="rail.bay">检视</span>
        </button>
        <button type="button" class="we2-ops__tab" role="tab" data-ops-tab="brain" aria-selected="false"><span class="we2-ops__tab-code">BRAIN</span><span class="we2-ops__tab-zh" data-i18n="rail.brain">大脑</span></button>
        <button type="button" class="we2-ops__tab" role="tab" data-ops-tab="chats" aria-selected="false"><span class="we2-ops__tab-code">CHATS</span><span class="we2-ops__tab-zh" data-i18n="rail.chats">会话</span></button>
        <button type="button" class="we2-ops__tab" role="tab" data-ops-tab="logs" aria-selected="false"><span class="we2-ops__tab-code">LOGS</span><span class="we2-ops__tab-zh" data-i18n="rail.logs">日志</span></button>
        <div class="we2-ops__rail-telem" data-rail-telem title="550W 7 通道子系统在线状态（点击展开核心诊断）">
          <span class="we2-ops__rail-stencil" aria-hidden="true">550W</span>
          <div class="we2-ops__rail-leds" data-rail-leds aria-label="7 通道子系统状态微灯"></div>
        </div>
        <button type="button" class="we2-ops__rail-toggle" data-ops-drawer-toggle title="展开 / 收起侧舱抽屉 (Esc)" aria-label="展开或收起侧舱抽屉" aria-expanded="false">◂</button>
      </div>

      <div class="we2-ops__panes we2-moss-scroll">
        <!-- TAB 1: OPS -->
        <section class="we2-ops__pane" data-ops-pane="ops">
          <!-- 01 Live 3D GPU ∞ NEURAL Quantum Brain (BEAM 光束 / AURA 灵气) + 7-Slot Bus -->
          <div class="we2-ops__block we2-ops-core-col">
            <div class="we2-section" data-tone="ueg">
              <span class="we2-section__idx">01</span>
              <span class="we2-section__title"><b>∞ 量子核心</b><span>INFINITY</span></span>
              <span class="we2-section__rule"></span>
              <div class="we2-keys we2-ops-inf-modes" data-joined role="group" aria-label="正无穷粒子风格">
                <button type="button" class="we2-key we2-moss-key-xs" data-inf-style="beam" aria-pressed="${String(infStyle === 'beam')}" title="光束粒子版 BEAM">光束</button>
                <button type="button" class="we2-key we2-moss-key-xs" data-inf-style="aura" aria-pressed="${String(infStyle === 'aura')}" title="灵气光晕版 AURA">灵气</button>
              </div>
              <button type="button" class="we2-key we2-moss-key-xs" data-inf-reset title="复位 ∞ 视角">复位</button>
            </div>
            <div class="we2-ops-hero we2-ops-hero--inf we2-corners">
              <div class="we2-ops-inf-stage" data-inf-stage>
                <canvas class="we2-ops-inf-canvas" data-inf-canvas aria-label="550W 正无穷量子神经脑实时粒子视景"></canvas>
                <div class="we2-ops-inf-hud-top">
                  <span class="we2-ops-hero__status" data-ops-sync-status>SYNC · INIT</span>
                  <button type="button" class="we2-ops-inf-model-chip" data-ops-model-chip title="推理模型可在「设置 → 模型」中热切">—</button>
                </div>
                <div class="we2-ops-inf-hud-bot">
                  <span class="we2-ops-inf-status" data-inf-status>${infStyle === 'aura' ? 'AURA 灵气 · 拖拽旋转' : 'BEAM 光束 · 拖拽旋转'}</span>
                  <span class="we2-ops-inf-profile" data-ops-profile-sig>PARTNER · COMPANION</span>
                </div>
              </div>
              <div class="we2-slot-bus" data-ops-slot-bus aria-label="7 通道子系统槽线总线"></div>
            </div>
          </div>

          <div class="we2-ops-controls-col">
          <!-- 01B Live 8-Sector Planetary Engine Radial Matrix (Directly visible on Paradigm A Main Screen!) -->
          <div class="we2-ops__block we2-ops-radial-block">
            <div class="we2-section" data-tone="ueg">
              <span class="we2-section__idx">02</span>
              <span class="we2-section__title"><b>算力与通道矩阵</b><span>8-SECTOR</span></span>
              <span class="we2-section__rule"></span>
              <span class="we2-section__meta" data-ops-radial-id>01 · LLM</span>
            </div>
            <div class="we2-radial-card">
              <canvas class="we2-radial-canvas we2-radial-canvas--compact" data-ops-radial aria-label="550W 主界面八扇区径向算力矩阵"></canvas>
              <div class="we2-radial-foot">
                <span class="we2-radial-foot__id" data-ops-radial-tag>01 · LLM</span>
                <span class="we2-radial-foot__detail" data-ops-radial-detail>核心大模型 · 点击扇区切换监测</span>
              </div>
            </div>
          </div>

          <!-- 03 Personality Segmented Bar -->
          <div class="we2-ops__block">
            <div class="we2-section">
              <span class="we2-section__idx">03</span>
              <span class="we2-section__title"><b>陪伴人格</b><span>PERSONA</span></span>
              <span class="we2-section__rule"></span>
              <span class="we2-section__meta" data-ops-persona-meta>PARTNER</span>
            </div>
            <div class="we2-ops-seg4" data-ops-personalities role="group" aria-label="陪伴人格切换"></div>
          </div>

          <!-- 04 Tactical Switch Bank -->
          <div class="we2-ops__block">
            <div class="we2-section">
              <span class="we2-section__idx">04</span>
              <span class="we2-section__title"><b>战术模式</b><span>TACTICAL</span></span>
              <span class="we2-section__rule"></span>
              <span class="we2-section__meta" data-ops-tactical-meta>COMPANION</span>
            </div>
            <div class="we2-ops-tactical4" data-ops-tactical role="group" aria-label="战术模式切换"></div>
          </div>

          <!-- 05 Digital Twin 4-Way Actuator Bar & Proactive Briefing -->
          <div class="we2-ops__block">
            <div class="we2-section" data-tone="heat">
              <span class="we2-section__idx">05</span>
              <span class="we2-section__title"><b>数字孪生</b><span>ACTUATOR</span></span>
              <span class="we2-section__rule"></span>
              <button type="button" class="we2-key we2-moss-key-xs" data-cs-only="true" data-tone="focus" data-ops-briefing>简报 BRIEF</button>
            </div>
            <div class="we2-ops-twin4" data-ops-twin-gestures></div>
            <div class="we2-tcard" data-ops-briefing-box data-tone="ueg" hidden>
              <div class="we2-tcard__head">
                <span class="we2-tcard__title" data-ops-briefing-title>主动态势简报</span>
                <button type="button" class="we2-key we2-moss-key-xs" data-ops-briefing-close>关闭</button>
              </div>
              <div class="we2-ops__item-text" data-ops-briefing-text></div>
            </div>
          </div>

          <!-- 06 Collapsible Diagnostics, Readiness Matrix & Live/Sim Beats -->
          <details class="we2-ops-fold" data-ops-readiness-section>
            <summary class="we2-ops-fold__sum">
              <span class="we2-ops-fold__left">
                <span class="we2-section__idx">06</span>
                <span class="we2-ops-fold__title">诊断与演练</span>
                <span class="we2-ops-fold__en">DIAG · SIM</span>
              </span>
              <span class="we2-ops-fold__right">
                <span class="we2-ops-fold__meta" data-ops-readiness-summary>7/7 READY</span>
                <span class="we2-ops-fold__meta" data-ops-auth-meta>CS</span>
                <span class="we2-ops-fold__chev" aria-hidden="true">▸</span>
              </span>
            </summary>
            <div class="we2-ops-fold__body">
              <div class="we2-readiness-head-row">
                <span class="we2-label">子系统就绪矩阵 · SUBSYSTEMS</span>
                <button type="button" class="we2-key we2-moss-key-xs" data-ops-readiness-refresh title="重新探测 7 项子系统就绪">刷新</button>
                <div class="we2-readiness-bar" data-ops-readiness-bar aria-hidden="true"></div>
              </div>
              <div class="we2-readiness-grid" data-ops-readiness-grid></div>
              <div class="we2-ops-fold__sep"></div>
              <div class="we2-keys">
                <button type="button" class="we2-key we2-moss-key-sm" data-ops-open-auth>授权切换</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-ops-open-settings>系统设置</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-ops-mode-live aria-pressed="false">LIVE 直连</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-ops-mode-sim aria-pressed="false">SIM 演练</button>
              </div>
              <div class="we2-ops__grid-2" data-ops-beats></div>
            </div>
          </details>
          </div>
        </section>

        <!-- TAB 2: BAY (Independent Media Player / Optical Image Inspector / Archival Dossier Bay) -->
        <section class="we2-ops__pane we2-ops__pane--bay" data-ops-pane="bay" hidden>
          <div class="we2-bay-mount" data-ops-bay-host></div>
        </section>

        <!-- TAB 2: BRAIN -->
        <section class="we2-ops__pane" data-ops-pane="brain" hidden>
          <!-- Full-Stage Brain Hub Launchpad (CS Only) -->
          <div class="we2-tcard" data-tone="ueg" data-cs-only="true">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">550W 全幅大脑中枢</span>
              <span class="we2-tag" data-state="live">5 TABS · CS</span>
            </div>
            <p class="we2-ops__item-meta">灵魂档案 / SAG 文件夹与 BGE-512D / RSI 情绪曲线 / v11 Hermes 与心跳 / HA 与 MCP 服务台</p>
            <button type="button" class="we2-key" data-tone="primary" data-cs-only="true" data-brain-open-hub>展开大脑中枢 BRAIN HUB</button>
            <div class="we2-brain-jump-bar" data-brain-hub-jumps></div>
          </div>

          <!-- Overview, 8-Sector Radial Matrix & Traces -->
          <div class="we2-ops__block">
            <div class="we2-section" data-tone="ueg">
              <span class="we2-section__idx">01</span>
              <span class="we2-section__title"><b>认知与子系统矩阵</b><span>BRAIN MATRIX</span></span>
              <span class="we2-section__rule"></span>
              <button type="button" class="we2-key we2-moss-key-sm" data-brain-refresh>刷新</button>
            </div>
            <div class="we2-radial-card">
              <canvas class="we2-radial-canvas" data-brain-radial aria-label="550W 八扇区子系统与算力径向矩阵"></canvas>
              <div class="we2-radial-foot">
                <span class="we2-radial-foot__id" data-brain-radial-id>01 · LLM</span>
                <span class="we2-radial-foot__detail" data-brain-radial-detail>核心大模型 · 点击或悬停扇区查看通道</span>
              </div>
            </div>
            <div class="we2-brain-kpi-grid" data-brain-kpi></div>
            <div class="we2-ops__list" data-brain-traces></div>
          </div>

          <!-- Long-term Memories -->
          <div class="we2-ops__block">
            <div class="we2-section">
              <span class="we2-section__idx">02</span>
              <span class="we2-section__title"><b>长期记忆</b><span>MEMORIES</span></span>
              <span class="we2-section__rule"></span>
              <span class="we2-section__meta" data-brain-mem-count>0</span>
            </div>
            <form class="we2-ops__form-row" data-brain-mem-form>
              <input class="we2-input" type="text" data-brain-mem-input placeholder="写入新的长期记忆…">
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">记忆</button>
            </form>
            <div class="we2-ops__list" data-brain-mem-list></div>
          </div>

          <!-- Timers -->
          <div class="we2-ops__block">
            <div class="we2-section">
              <span class="we2-section__idx">03</span>
              <span class="we2-section__title"><b>定时提醒</b><span>TIMERS</span></span>
              <span class="we2-section__rule"></span>
              <span class="we2-section__meta" data-brain-timer-count>0</span>
            </div>
            <div class="we2-ops__list" data-brain-timer-list></div>
          </div>

          <!-- CS-Only SAG Search & Ingest -->
          <div class="we2-ops__block" data-cs-only="true">
            <div class="we2-section" data-tone="ueg">
              <span class="we2-section__idx">04</span>
              <span class="we2-section__title"><b>SAG 知识图谱</b><span>CS ONLY</span></span>
              <span class="we2-section__rule"></span>
            </div>
            <form class="we2-ops__form-row" data-sag-query-form>
              <input class="we2-input" type="search" data-sag-query-input placeholder="检索知识图谱事件或实体…">
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="focus">检索</button>
            </form>
            <div class="we2-ops__list" data-sag-results></div>
            <form class="we2-ops__block" data-sag-ingest-form>
              <input class="we2-input" type="text" data-sag-title placeholder="知识标题 (必填)">
              <textarea class="we2-textarea" data-sag-content placeholder="输入待入库知识正文…"></textarea>
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">写入 SAG</button>
            </form>
          </div>

          <!-- CS-Only Notes CRUD -->
          <div class="we2-ops__block" data-cs-only="true">
            <div class="we2-section">
              <span class="we2-section__idx">05</span>
              <span class="we2-section__title"><b>操作员便签</b><span>NOTES · CS</span></span>
              <span class="we2-section__rule"></span>
              <button type="button" class="we2-key we2-moss-key-sm" data-notes-refresh>刷新</button>
            </div>
            <form class="we2-ops__block" data-notes-form>
              <textarea class="we2-textarea" data-notes-input placeholder="记录工作便签…"></textarea>
              <div class="we2-keys">
                <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary" data-notes-submit>保存便签</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-notes-cancel hidden>取消编辑</button>
              </div>
            </form>
            <div class="we2-ops__list" data-notes-list></div>
          </div>
        </section>

        <!-- TAB 3: CHATS -->
        <section class="we2-ops__pane" data-ops-pane="chats" hidden>
          <div class="we2-ops__block">
            <div class="we2-section" data-tone="ueg">
              <span class="we2-section__idx">01</span>
              <span class="we2-section__title"><b>会话档案</b><span>SESSIONS</span></span>
              <span class="we2-section__rule"></span>
              <button type="button" class="we2-key we2-moss-key-sm" data-tone="primary" data-chats-new>+ 新建</button>
            </div>
            <form class="we2-ops__form-row" data-chats-search-form>
              <input class="we2-input" type="search" data-chats-search-input placeholder="全文检索历史会话…">
              <button type="submit" class="we2-key we2-moss-key-sm">检索</button>
            </form>
            <!-- Session Essence Distillation Card -->
            <div class="we2-tcard" data-chats-digest-card data-tone="ueg" hidden>
              <div class="we2-tcard__head">
                <span class="we2-tcard__title" data-chats-digest-title>会话精华摘要</span>
                <div class="we2-ops__item-actions">
                  <button type="button" class="we2-key we2-moss-key-sm" data-chats-digest-copy>复制</button>
                  <button type="button" class="we2-key we2-moss-key-sm" data-cs-only="true" data-chats-digest-sag>存SAG</button>
                  <button type="button" class="we2-key we2-moss-key-sm" data-chats-digest-close>关</button>
                </div>
              </div>
              <pre class="we2-tcard__pre" data-chats-digest-pre style="max-height:160px;overflow:auto;"></pre>
            </div>
            <div class="we2-ops__item-meta" data-chats-search-meta hidden></div>
            <div class="we2-ops__list" data-chats-list></div>
          </div>
        </section>

        <!-- TAB 4: LOGS -->
        <section class="we2-ops__pane" data-ops-pane="logs" hidden>
          <div class="we2-ops__block">
            <div class="we2-section" data-tone="ueg">
              <span class="we2-section__idx">01</span>
              <span class="we2-section__title"><b>遥测日志</b><span>RUNTIME LOGS</span></span>
              <span class="we2-section__rule"></span>
              <div class="we2-ops__item-actions">
                <button type="button" class="we2-key we2-moss-key-sm" data-logs-copy>复制</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-logs-export>导出</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-logs-clear>清空</button>
              </div>
            </div>
            <div class="we2-ops__item-meta" data-logs-stream-status>LOCAL TELEMETRY</div>
            <div class="we2-seg-group we2-ops__log-filters" data-logs-filters role="group" aria-label="日志级别过滤">
              <button type="button" data-log-level="all" aria-pressed="true">ALL</button>
              <button type="button" data-log-level="info" aria-pressed="false">INFO</button>
              <button type="button" data-log-level="warn" aria-pressed="false">WARN</button>
              <button type="button" data-log-level="error" aria-pressed="false">ERR</button>
            </div>
            <div class="we2-ops__log-feed" data-logs-feed></div>
          </div>
        </section>
      </div>
    </div>
  `;

  // DOM References
  const tabBtns = [...rootEl.querySelectorAll('[data-ops-tab]')];
  const drawerToggleBtn = rootEl.querySelector('[data-ops-drawer-toggle]');
  const railTelemEl = rootEl.querySelector('[data-rail-telem]');
  const railLedsEl = rootEl.querySelector('[data-rail-leds]');
  const panes = [...rootEl.querySelectorAll('[data-ops-pane]')];

  // OPS & ∞ Neural elements
  const bayDotEl = rootEl.querySelector('[data-bay-dot]');
  const bayHostEl = rootEl.querySelector('[data-ops-bay-host]');
  const infCanvasEl = rootEl.querySelector('[data-inf-canvas]');
  const infStatusEl = rootEl.querySelector('[data-inf-status]');
  const infStyleBtns = [...rootEl.querySelectorAll('[data-inf-style]')];
  const infResetBtn = rootEl.querySelector('[data-inf-reset]');
  const modelChipEl = rootEl.querySelector('[data-ops-model-chip]');
  const syncStatusEl = rootEl.querySelector('[data-ops-sync-status]');
  const profileSigEl = rootEl.querySelector('[data-ops-profile-sig]');
  const slotBusEl = rootEl.querySelector('[data-ops-slot-bus]');
  const personaMetaEl = rootEl.querySelector('[data-ops-persona-meta]');
  const persWrap = rootEl.querySelector('[data-ops-personalities]');
  const tacticalMetaEl = rootEl.querySelector('[data-ops-tactical-meta]');
  const tacticalWrap = rootEl.querySelector('[data-ops-tactical]');
  const twinGesturesWrap = rootEl.querySelector('[data-ops-twin-gestures]');
  const briefingBtn = rootEl.querySelector('[data-ops-briefing]');
  const briefingBox = rootEl.querySelector('[data-ops-briefing-box]');
  const briefingTitleEl = rootEl.querySelector('[data-ops-briefing-title]');
  const briefingTextEl = rootEl.querySelector('[data-ops-briefing-text]');
  const briefingCloseBtn = rootEl.querySelector('[data-ops-briefing-close]');
  const readinessSectionEl = rootEl.querySelector('[data-ops-readiness-section]');
  const readinessRefreshBtn = rootEl.querySelector('[data-ops-readiness-refresh]');
  const readinessSummaryEl = rootEl.querySelector('[data-ops-readiness-summary]');
  const readinessBarEl = rootEl.querySelector('[data-ops-readiness-bar]');
  const readinessGridEl = rootEl.querySelector('[data-ops-readiness-grid]');
  const authMetaEl = rootEl.querySelector('[data-ops-auth-meta]');
  const openAuthBtn = rootEl.querySelector('[data-ops-open-auth]');
  const openSettingsBtn = rootEl.querySelector('[data-ops-open-settings]');
  const liveBtn = rootEl.querySelector('[data-ops-mode-live]');
  const simBtn = rootEl.querySelector('[data-ops-mode-sim]');
  const beatsWrap = rootEl.querySelector('[data-ops-beats]');

  // BRAIN elements
  const brainOpenHubBtn = rootEl.querySelector('[data-brain-open-hub]');
  const brainHubJumpsEl = rootEl.querySelector('[data-brain-hub-jumps]');
  const brainRefreshBtn = rootEl.querySelector('[data-brain-refresh]');
  const brainRadialCanvas = rootEl.querySelector('[data-brain-radial]');
  const brainRadialIdEl = rootEl.querySelector('[data-brain-radial-id]');
  const brainRadialDetailEl = rootEl.querySelector('[data-brain-radial-detail]');
  const opsRadialCanvas = rootEl.querySelector('[data-ops-radial]');
  const opsRadialIdEl = rootEl.querySelector('[data-ops-radial-id]');
  const opsRadialTagEl = rootEl.querySelector('[data-ops-radial-tag]');
  const opsRadialDetailEl = rootEl.querySelector('[data-ops-radial-detail]');
  const brainKpiEl = rootEl.querySelector('[data-brain-kpi]');
  let latestDeviceData = null;

  const updateRadialCaption = (sec, idx, meta = {}) => {
    if (!sec) return;
    const linked = Array.isArray(meta.linkedSectors) && meta.linkedSectors.length > 1 ? meta.linkedSectors : null;
    const idTxt = linked
      ? `LINK ×${linked.length} · ${linked.map((s) => s.code).join('+')}`
      : `${String(idx + 1).padStart(2, '0')} · ${sec.code}${meta.mode === 'PIN' ? ' [PIN]' : meta.mode === 'PATROL' ? ' · 巡检' : ''}`;
    const detTxt = linked
      ? `多联协同 · ${linked.map((s) => `${s.label}(${s.load}%)`).join(' + ')}`
      : `${sec.label} · ${sec.detail || 'READY'} (${sec.load}%)`;
    if (brainRadialIdEl) brainRadialIdEl.textContent = idTxt;
    if (brainRadialDetailEl) brainRadialDetailEl.textContent = detTxt;
    if (opsRadialIdEl) opsRadialIdEl.textContent = idTxt;
    if (opsRadialTagEl) opsRadialTagEl.textContent = idTxt;
    if (opsRadialDetailEl) opsRadialDetailEl.textContent = detTxt;
  };
  const brainRadial = createRadialSectorMatrix(brainRadialCanvas, {
    initialSelected: 0,
    autoPatrol: true,
    onSelect: (sec, idx, m) => updateRadialCaption(sec, idx, { mode: m?.pinned ? 'PIN' : 'PATROL' }),
    onFocusChange: (sec, idx, meta) => updateRadialCaption(sec, idx, meta),
  });
  const opsRadial = createRadialSectorMatrix(opsRadialCanvas, {
    initialSelected: 0,
    autoPatrol: true,
    onSelect: (sec, idx, m) => updateRadialCaption(sec, idx, { mode: m?.pinned ? 'PIN' : 'PATROL' }),
    onFocusChange: (sec, idx, meta) => updateRadialCaption(sec, idx, meta),
  });
  brainRadial.setFrozen(true);

  function syncBrainRadial() {
    const sectors = buildMossSectorData(readinessData, latestDeviceData, currentPhase);
    brainRadial.update(sectors);
    opsRadial.update(sectors);
    brainRadial.setPhase(currentPhase);
    opsRadial.setPhase(currentPhase);
    const st = opsRadial.getFocusState?.() || brainRadial.getFocusState?.();
    const selIdx = st?.primary ?? 0;
    updateRadialCaption(sectors[selIdx] || sectors[0], selIdx, {
      mode: st?.mode,
      linkedSectors: (st?.linked || []).map((i) => sectors[i]).filter(Boolean),
    });
  }
  const brainTracesEl = rootEl.querySelector('[data-brain-traces]');
  const memCountEl = rootEl.querySelector('[data-brain-mem-count]');
  const memFormEl = rootEl.querySelector('[data-brain-mem-form]');
  const memInputEl = rootEl.querySelector('[data-brain-mem-input]');
  const memListEl = rootEl.querySelector('[data-brain-mem-list]');
  const timerCountEl = rootEl.querySelector('[data-brain-timer-count]');
  const timerListEl = rootEl.querySelector('[data-brain-timer-list]');
  const sagQueryForm = rootEl.querySelector('[data-sag-query-form]');
  const sagQueryInput = rootEl.querySelector('[data-sag-query-input]');
  const sagResultsEl = rootEl.querySelector('[data-sag-results]');
  const sagIngestForm = rootEl.querySelector('[data-sag-ingest-form]');
  const sagTitleInput = rootEl.querySelector('[data-sag-title]');
  const sagContentInput = rootEl.querySelector('[data-sag-content]');
  const notesRefreshBtn = rootEl.querySelector('[data-notes-refresh]');
  const notesForm = rootEl.querySelector('[data-notes-form]');
  const notesInput = rootEl.querySelector('[data-notes-input]');
  const notesSubmitBtn = rootEl.querySelector('[data-notes-submit]');
  const notesCancelBtn = rootEl.querySelector('[data-notes-cancel]');
  const notesListEl = rootEl.querySelector('[data-notes-list]');

  // CHATS elements
  const chatsNewBtn = rootEl.querySelector('[data-chats-new]');
  const chatsSearchForm = rootEl.querySelector('[data-chats-search-form]');
  const chatsSearchInput = rootEl.querySelector('[data-chats-search-input]');
  const chatsSearchMeta = rootEl.querySelector('[data-chats-search-meta]');
  const chatsDigestCard = rootEl.querySelector('[data-chats-digest-card]');
  const chatsDigestTitleEl = rootEl.querySelector('[data-chats-digest-title]');
  const chatsDigestPreEl = rootEl.querySelector('[data-chats-digest-pre]');
  const chatsDigestCopyBtn = rootEl.querySelector('[data-chats-digest-copy]');
  const chatsDigestSagBtn = rootEl.querySelector('[data-chats-digest-sag]');
  const chatsDigestCloseBtn = rootEl.querySelector('[data-chats-digest-close]');
  const chatsListEl = rootEl.querySelector('[data-chats-list]');

  // LOGS elements
  const logsCopyBtn = rootEl.querySelector('[data-logs-copy]');
  const logsExportBtn = rootEl.querySelector('[data-logs-export]');
  const logsClearBtn = rootEl.querySelector('[data-logs-clear]');
  const logsStatusEl = rootEl.querySelector('[data-logs-stream-status]');
  const logsFilterBtns = [...rootEl.querySelectorAll('[data-log-level]')];
  const logsFeedEl = rootEl.querySelector('[data-logs-feed]');

  // ── Live 3D GPU ∞ NEURAL Quantum Core (BEAM 光束 & AURA 灵气) ──
  function syncHeroProfileSig() {
    if (!profileSigEl) return;
    const pId = String(latestState?.personality_id || 'partner').toUpperCase();
    const tId = String(currentTactical || 'companion').toUpperCase();
    profileSigEl.textContent = `${pId} · ${tId}`;
    if (personaMetaEl) personaMetaEl.textContent = pId;
  }

  function syncInfStyleButtons() {
    infStyleBtns.forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.infStyle === infStyle));
    });
    const isCognizing = infThinkState.active || currentPhase === 'thinking' || currentPhase === 'takeover';
    if (infStatusEl && !infHoveredId) {
      if (infThinkState.active) {
        infStatusEl.textContent = `${infThinkState.label} · 加速`;
      } else if (isCognizing) {
        infStatusEl.textContent = currentPhase === 'takeover' ? '接管警报 · 正视超频' : '推演中 · 正视加速';
      } else {
        const memTag = infMemories.length ? ` · MEM ${infMemories.length}` : '';
        const orbitTag = infCam.orbitActive ? ' · 720° 巡航' : '';
        infStatusEl.textContent = `${infStyle === 'aura' ? 'AURA 灵气' : 'BEAM 光束'}${orbitTag}${memTag}`;
      }
    }
  }

  function drawInfinityFrame(ts = performance.now()) {
    infRaf = 0;
    if (infDestroyed || !infCanvasEl) return;
    const rect = infCanvasEl.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (w < 8 || h < 8) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.min(1600, Math.round(w * dpr));
    const ph = Math.min(1200, Math.round(h * dpr));
    if (infCanvasEl.width !== pw || infCanvasEl.height !== ph) {
      infCanvasEl.width = pw;
      infCanvasEl.height = ph;
    }
    const dt = infLastTs ? Math.min(0.08, Math.max(0, (ts - infLastTs) / 1000)) : 0.016;
    infLastTs = ts;
    const frozenOrReduced = document.documentElement?.dataset?.frozen === 'true' || reducedMotionQuery.matches;
    const prevOrbit = infCam.orbitActive;
    const camStep = stepInfinityCamera(infCam, {
      dt,
      phase: currentPhase,
      thinkingActive: infThinkState.active,
      dragging: infDragging,
      nowMs: ts,
      frozen: frozenOrReduced,
    });
    if (prevOrbit !== camStep.orbitActive && !infHoveredId) {
      syncInfStyleButtons();
    }
    if (!frozenOrReduced) infTimeSec += dt * camStep.speedMult;

    const ctx = infCanvasEl.getContext('2d');
    if (ctx) {
      ctx.save();
      ctx.setTransform(pw / w, 0, 0, ph / h, 0, 0);
      const res = renderInfinityGpu(ctx, w, h, {
        key: 'we2-ops-infinity',
        style: infStyle,
        timeSec: infTimeSec,
        dtSec: dt * camStep.speedMult,
        yaw: infCam.yaw,
        pitch: infCam.pitch,
        zoom: infCam.zoom,
        stages: INF_THINK_STAGES,
        activeStageIdx: infThinkState.phaseIdx >= 0 ? infThinkState.phaseIdx : (camStep.cognizing ? Math.floor(infTimeSec * 0.8) % 6 : -1),
        ambient: !camStep.cognizing,
        isError: infThinkState.isError || currentPhase === 'takeover',
        memoryFragments: infMemories,
        hoveredId: infHoveredId,
        reducedMotion: frozenOrReduced,
        transparentBg: false,
      });
      infHitTargets = Array.isArray(res?.hitTargets) ? res.hitTargets : [];
      ctx.restore();
    }

    if (!frozenOrReduced && !document.hidden && activeTab === 'ops') {
      infRaf = requestAnimationFrame(drawInfinityFrame);
    }
  }

  function startInfinityLoop() {
    if (infDestroyed || infRaf || !infCanvasEl) return;
    const frozenOrReduced = document.documentElement?.dataset?.frozen === 'true' || reducedMotionQuery.matches;
    if (frozenOrReduced || document.hidden || activeTab !== 'ops') {
      drawInfinityFrame(performance.now());
      return;
    }
    infLastTs = 0;
    infRaf = requestAnimationFrame(drawInfinityFrame);
  }

  const onOpsFreeze = () => {
    if (document.documentElement?.dataset?.frozen === 'true') {
      if (infRaf) { cancelAnimationFrame(infRaf); infRaf = 0; }
      drawInfinityFrame(performance.now());
    } else {
      startInfinityLoop();
    }
  };
  const onExternalInfStyle = (ev) => {
    const next = ev?.detail?.style;
    if (next === 'beam' || next === 'aura') {
      infStyle = next;
      syncInfStyleButtons();
      if (!infRaf) drawInfinityFrame(performance.now());
    }
  };
  document.documentElement.addEventListener('we2:freeze', onOpsFreeze);
  window.addEventListener('moss-infinity-style', onExternalInfStyle);

  infStyleBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      infStyle = setInfinityStyle(btn.dataset.infStyle);
      syncInfStyleButtons();
      if (!infRaf) startInfinityLoop();
    });
  });

  infResetBtn?.addEventListener('click', () => {
    infCam.yaw = infCam.homeYaw;
    infCam.pitch = infCam.homePitch;
    infCam.zoom = infCam.orbitZoom;
    infCam.manualHoldUntil = 0;
    infCam.userZoomOverride = false;
    infHoveredId = null;
    syncInfStyleButtons();
    if (!infRaf) startInfinityLoop();
  });

  if (infCanvasEl) {
    let infDrag = null;
    infCanvasEl.addEventListener('pointerdown', (ev) => {
      infDragging = true;
      infDrag = { x: ev.clientX, y: ev.clientY, yaw: infCam.yaw, pitch: infCam.pitch };
      infCanvasEl.setPointerCapture?.(ev.pointerId);
    });
    infCanvasEl.addEventListener('pointermove', (ev) => {
      if (infDrag) {
        infCam.yaw = infDrag.yaw + (ev.clientX - infDrag.x) * 0.008;
        infCam.pitch = infDrag.pitch + (ev.clientY - infDrag.y) * 0.006;
        if (!infRaf) drawInfinityFrame(performance.now());
        return;
      }
      const rect = infCanvasEl.getBoundingClientRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      let best = null;
      let bestDist = Infinity;
      for (const t of infHitTargets) {
        const d = Math.hypot(px - t.sx, py - t.sy);
        if (d <= (t.r || 10) + 6 && d < bestDist) { best = t; bestDist = d; }
      }
      infHoveredId = best?.id || null;
      if (infStatusEl) {
        if (best) {
          infStatusEl.textContent = `${best.label}${best.detail ? ` · ${best.detail.slice(0, 20)}` : ''}`;
        } else {
          syncInfStyleButtons();
        }
      }
    });
    const stopInfDrag = () => {
      if (infDrag) {
        infCam.manualHoldUntil = performance.now() + 4500;
      }
      infDrag = null;
      infDragging = false;
    };
    infCanvasEl.addEventListener('pointerup', stopInfDrag);
    infCanvasEl.addEventListener('pointercancel', stopInfDrag);
    infCanvasEl.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      infCam.userZoomOverride = true;
      infCam.zoom = Math.max(5.8, Math.min(13.5, infCam.zoom + ev.deltaY * 0.006));
      if (!infRaf) drawInfinityFrame(performance.now());
    }, { passive: false });
    infPrewarmCancel = prewarmInfinityGpu('we2-ops-infinity', { style: infStyle });
  }

  modelChipEl?.addEventListener('click', () => {
    if (isAdmin()) onOpenSettings?.('providers');
    else onToast?.('推理模型切换位于「设置 → 模型」，需 CS 管理员权限。', 'signal');
  });

  // ── Renderers ──
  function renderModels() {
    const selected = modelsData?.selected || latestState?.model_id || '';
    const list = Array.isArray(modelsData?.models) ? modelsData.models : [];
    const curObj = list.find((m) => String(m.id || m.model_id) === String(selected));
    const displayName = String(curObj?.label || curObj?.name || latestState?.model || selected || '550W').toUpperCase();
    if (modelChipEl) {
      modelChipEl.textContent = isAdmin() ? `${displayName} ⚙` : displayName;
    }
  }

  function renderPersonalities() {
    if (!persWrap) return;
    const list = Array.isArray(latestState?.personalities) && latestState.personalities.length
      ? latestState.personalities
      : DEFAULT_PERSONALITIES;
    const currentId = String(latestState?.personality_id || 'partner');
    syncHeroProfileSig();
    persWrap.replaceChildren();
    list.forEach((p) => {
      const fallbackMeta = DEFAULT_PERSONALITIES.find((d) => d.id === p.id);
      const shortLbl = p.short || fallbackMeta?.short || String(p.label || p.id).slice(0, 4);
      const codeLbl = p.code || fallbackMeta?.code || String(p.id).toUpperCase();
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'we2-ops-seg4__btn';
      btn.setAttribute('aria-pressed', String(p.id === currentId));
      btn.title = `${p.label || p.id} (${codeLbl})`;
      btn.innerHTML = `<strong>${escapeHtml(shortLbl)}</strong><small>${escapeHtml(codeLbl)}</small>`;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api?.postAction?.('select-personality', { id: p.id });
          onToast?.(`人格已切换：${p.label || p.id}`, 'ok');
        } catch (err) {
          onToast?.(err?.message || '切换人格失败', 'alert');
        } finally {
          btn.disabled = false;
        }
      });
      persWrap.append(btn);
    });
  }

  function syncTacticalMode(rawMode) {
    const norm = normalizeTacticalMode(rawMode);
    if (norm) currentTactical = norm;
    if (tacticalMetaEl) tacticalMetaEl.textContent = currentTactical.toUpperCase();
    syncHeroProfileSig();
    if (!tacticalWrap) return;
    tacticalWrap.replaceChildren();
    TACTICAL_MODES.forEach((m) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'we2-ops-tac__btn';
      btn.setAttribute('aria-pressed', String(m.id === currentTactical));
      btn.title = `${m.label} · ${m.code}`;
      btn.innerHTML = `<span class="we2-ops-tac__led" aria-hidden="true"></span><span class="we2-ops-tac__idx">${escapeHtml(m.idx)}</span><strong>${escapeHtml(m.short)}</strong>`;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const res = await api?.setTacticalMode?.(m.id);
          const resolved = normalizeTacticalMode(res?.mode || res?.applied?.mode || m.id) || m.id;
          syncTacticalMode(resolved);
          onToast?.(`战术模式：${m.label} (${resolved.toUpperCase()})`, 'ok');
          onLog?.({ source: 'MODE', text: `战术模式切换至 ${resolved.toUpperCase()}`, level: 'ok' });
        } catch (err) {
          onToast?.(err?.message || '切换战术模式失败', 'alert');
        } finally {
          btn.disabled = false;
        }
      });
      tacticalWrap.append(btn);
    });
  }

  function renderPresets() {
    if (!presetsWrap) return;
    const activeObj = MISSION_PRESETS.find((p) => p.id === currentPreset);
    if (presetMetaEl) presetMetaEl.textContent = activeObj ? activeObj.code : 'MANUAL';
    presetsWrap.replaceChildren();
    MISSION_PRESETS.forEach((p) => {
      const active = p.id === currentPreset;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'we2-ops-preset-row';
      btn.setAttribute('aria-pressed', String(active));
      btn.innerHTML = `<span class="we2-ops-preset-row__code">${escapeHtml(p.code)}</span>`
        + `<span class="we2-ops-preset-row__lbl">${escapeHtml(p.label)}</span>`
        + `<span class="we2-ops-preset-row__rule" aria-hidden="true"></span>`
        + `<span class="we2-ops-preset-row__mark" aria-hidden="true">${active ? '◆' : '◇'}</span>`;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const res = await api?.applyPreset?.(p.id);
          currentPreset = String(res?.active || res?.active_preset || res?.preset_id || res?.preset?.id || p.id);
          const resolvedMode = normalizeTacticalMode(res?.mode || res?.applied?.tactical_mode || res?.tactical_mode || res?.preset?.tactical_mode);
          if (resolvedMode) syncTacticalMode(resolvedMode);
          renderPresets();
          onToast?.(`已应用预设：${p.code} ${p.label}`, 'ok');
          onLog?.({ source: 'PRESET', text: `已激活任务预设 ${p.code} (${p.label})`, level: 'ok' });
        } catch (err) {
          onToast?.(err?.message || '应用预设失败', 'alert');
        } finally {
          btn.disabled = false;
        }
      });
      presetsWrap.append(btn);
    });
  }

  function renderDigitalTwinGestures() {
    if (!twinGesturesWrap) return;
    twinGesturesWrap.replaceChildren();
    TWIN_GESTURES.forEach((g) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'we2-ops-twin__btn';
      btn.dataset.twinGesture = g.id;
      btn.title = `${g.label} (${g.code})`;
      btn.innerHTML = `<span class="we2-ops-twin__sym" aria-hidden="true">${escapeHtml(g.sym)}</span><strong>${escapeHtml(g.short)}</strong><small>${escapeHtml(g.code)}</small>`;
      btn.addEventListener('click', () => {
        btn.dataset.fired = 'true';
        setTimeout(() => { delete btn.dataset.fired; }, 280);
        onDigitalTwin?.(g.id);
        onLog?.({ source: 'TWIN', text: `数字孪生动作触发：${g.code}`, level: 'info' });
        if (isAdmin() && linkState.mode === 'live' && typeof api?.sendMossHardwareCommand === 'function') {
          void api.sendMossHardwareCommand({ gesture: g.id }).catch(() => {});
        }
      });
      twinGesturesWrap.append(btn);
    });
  }

  function renderBrainHubJumps() {
    if (!brainHubJumpsEl) return;
    brainHubJumpsEl.replaceChildren();
    BRAIN_HUB_TABS.forEach((tb) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'we2-key we2-moss-key-sm';
      btn.dataset.csOnly = 'true';
      btn.textContent = tb.label;
      if (tb.title) btn.title = tb.title;
      btn.addEventListener('click', () => {
        if (!isAdmin()) {
          onToast?.('大脑中枢仅限 CS 管理员访问。', 'signal');
          return;
        }
        onOpenBrainHub?.(tb.id);
      });
      brainHubJumpsEl.append(btn);
    });
  }

  function renderReadiness() {
    if (!readinessGridEl || !readinessSummaryEl) return;
    const subs = Array.isArray(readinessData?.subsystems) ? readinessData.subsystems : [];
    if (!subs.length) {
      readinessSummaryEl.textContent = '暂无就绪遥测 · 点击刷新探测';
      readinessGridEl.replaceChildren();
      if (syncStatusEl) {
        syncStatusEl.textContent = 'SYNC · STANDBY';
        syncStatusEl.dataset.state = 'idle';
      }
      if (slotBusEl) {
        slotBusEl.innerHTML = Object.keys(SUBSYSTEM_LABELS).map((id) => (
          `<button type="button" class="we2-slot-bus__ch" data-state="idle" title="${escapeHtml(SUBSYSTEM_LABELS[id])}">`
          + `<span class="we2-slot-bus__name">${escapeHtml(SUBSYSTEM_SHORT[id] || id.slice(0, 3).toUpperCase())}</span>`
          + `<span class="we2-slot-bus__groove"><i></i></span>`
          + `</button>`
        )).join('');
      }
      if (railLedsEl) {
        railLedsEl.innerHTML = Object.keys(SUBSYSTEM_LABELS).map((id) => (
          `<span class="we2-rail-led" data-state="idle" title="${escapeHtml(SUBSYSTEM_LABELS[id])}"><i aria-hidden="true"></i><b>${escapeHtml(SUBSYSTEM_SHORT[id] || id.slice(0, 3).toUpperCase())}</b></span>`
        )).join('');
      }
      return;
    }
    const status = readinessData.status === 'nominal' ? 'NOMINAL' : 'DEGRADED';
    const score = Number.isFinite(Number(readinessData.score)) ? Math.round(Number(readinessData.score)) : 0;
    const ready = Number.isFinite(Number(readinessData.ready_count))
      ? Number(readinessData.ready_count)
      : subs.filter((s) => s?.state === 'ok' || s?.state === 'data').length;
    const total = Number.isFinite(Number(readinessData.total_count)) ? Number(readinessData.total_count) : subs.length;
    readinessSummaryEl.textContent = `${ready}/${total} ${status === 'NOMINAL' ? 'READY' : 'WARN'}`;
    if (syncStatusEl) {
      syncStatusEl.textContent = `SYNC ${ready}/${total} · ${status}`;
      syncStatusEl.dataset.state = status === 'NOMINAL' ? 'ok' : 'warn';
    }
    if (slotBusEl) {
      slotBusEl.innerHTML = subs.slice(0, 7).map((item, idx) => {
        const id = String(item.id || '');
        const st = ['ok', 'data', 'warn', 'crit', 'live'].includes(String(item.state)) ? String(item.state) : 'idle';
        const title = SUBSYSTEM_LABELS[id] || id.toUpperCase();
        const shortName = SUBSYSTEM_SHORT[id] || id.slice(0, 3).toUpperCase();
        const detail = String(item.detail || item.badge || st.toUpperCase());
        return `<button type="button" class="we2-slot-bus__ch" data-state="${escapeHtml(st)}" style="--ch-idx:${idx}" title="${escapeHtml(`${title}: ${detail}`)}">`
          + `<span class="we2-slot-bus__name">${escapeHtml(shortName)}</span>`
          + `<span class="we2-slot-bus__groove"><i></i></span>`
          + `</button>`;
      }).join('');
      slotBusEl.querySelectorAll('.we2-slot-bus__ch').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (readinessSectionEl && readinessSectionEl.tagName === 'DETAILS') {
            readinessSectionEl.open = true;
          }
          readinessSectionEl?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        });
      });
    }
    if (railLedsEl) {
      railLedsEl.innerHTML = subs.slice(0, 7).map((item) => {
        const id = String(item.id || '');
        const st = ['ok', 'data', 'warn', 'crit', 'live'].includes(String(item.state)) ? String(item.state) : 'idle';
        const shortName = SUBSYSTEM_SHORT[id] || id.slice(0, 3).toUpperCase();
        const title = SUBSYSTEM_LABELS[id] || id.toUpperCase();
        return `<span class="we2-rail-led" data-state="${escapeHtml(st)}" title="${escapeHtml(`${title}: ${st.toUpperCase()}`)}"><i aria-hidden="true"></i><b>${escapeHtml(shortName)}</b></span>`;
      }).join('');
    }
    if (readinessBarEl) {
      readinessBarEl.innerHTML = subs.map((item) => {
        const st = ['ok', 'data', 'warn', 'crit', 'live'].includes(String(item.state)) ? String(item.state) : 'idle';
        const id = String(item.id || '');
        const title = SUBSYSTEM_LABELS[id] || id.toUpperCase();
        return `<i class="we2-readiness-bar__cell" data-state="${escapeHtml(st)}" title="${escapeHtml(title)}"></i>`;
      }).join('');
    }

    readinessGridEl.innerHTML = subs.map((item) => {
      const id = String(item.id || '');
      const st = ['ok', 'data', 'warn', 'crit', 'live'].includes(String(item.state)) ? String(item.state) : 'idle';
      const tagState = st === 'data' ? 'live' : st;
      const title = SUBSYSTEM_LABELS[id] || id.toUpperCase();
      const badge = String(item.badge || st.toUpperCase());
      const detail = String(item.detail || '—');
      return `<div class="we2-readiness-tile" data-state="${escapeHtml(st)}">`
        + `<div class="we2-readiness-tile__head">`
        + `<span class="we2-readiness-tile__name">${escapeHtml(title)}</span>`
        + `<span class="we2-tag" data-state="${escapeHtml(tagState)}">${escapeHtml(badge)}</span>`
        + `</div>`
        + `<span class="we2-readiness-tile__detail" title="${escapeHtml(detail)}">${escapeHtml(detail)}</span>`
        + `</div>`;
    }).join('');
  }

  function renderBeats() {
    if (!beatsWrap) return;
    const isSim = linkState.mode === 'simulated';
    if (liveBtn) liveBtn.setAttribute('aria-pressed', String(!isSim));
    if (simBtn) simBtn.setAttribute('aria-pressed', String(isSim));
    beatsWrap.replaceChildren();
    SIM_BEATS.forEach((b) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'we2-key we2-moss-key-sm';
      btn.setAttribute('aria-pressed', String(isSim && currentBeat === b.id));
      btn.textContent = b.label;
      btn.addEventListener('click', () => {
        if (api?.getMode?.() !== 'simulated') api?.forceSimulated?.(true);
        currentBeat = b.id;
        api?.goBeat?.(b.id);
        renderBeats();
      });
      beatsWrap.append(btn);
    });
  }

  function renderMemoriesAndTimers() {
    const mems = Array.isArray(latestState?.memories) ? latestState.memories : [];
    if (memCountEl) memCountEl.textContent = String(mems.length);
    if (memListEl) {
      memListEl.replaceChildren();
      if (!mems.length) {
        memListEl.innerHTML = '<div class="we2-ops__item-meta">暂无长期记忆。</div>';
      } else {
        mems.forEach((m) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          const main = document.createElement('div');
          main.className = 'we2-ops__item-main';
          const textP = document.createElement('div');
          textP.className = 'we2-ops__item-text';
          textP.textContent = String(m.text || '');
          const meta = document.createElement('span');
          meta.className = 'we2-ops__item-meta';
          meta.textContent = `${String(m.source || 'MEM').toUpperCase()}${m.created_at ? ` · ${String(m.created_at).slice(0, 10)}` : ''}`;
          main.append(textP, meta);

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'we2-key we2-moss-key-sm';
          delBtn.dataset.tone = 'alert';
          delBtn.textContent = '遗忘';
          delBtn.addEventListener('click', async () => {
            delBtn.disabled = true;
            try {
              await api?.postAction?.('forget', { id: m.id });
              onToast?.('已删除该条记忆。', 'focus');
            } catch (err) {
              delBtn.disabled = false;
              onToast?.(err?.message || '删除记忆失败', 'alert');
            }
          });
          row.append(main, delBtn);
          memListEl.append(row);
        });
      }
    }

    const timers = Array.isArray(latestState?.timers) ? latestState.timers : [];
    if (timerCountEl) timerCountEl.textContent = String(timers.length);
    if (timerListEl) {
      timerListEl.replaceChildren();
      if (!timers.length) {
        timerListEl.innerHTML = '<div class="we2-ops__item-meta">暂无活动定时提醒。</div>';
      } else {
        timers.forEach((tm) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          const dueMs = Number(tm.due_at) > 1e11 ? Number(tm.due_at) : Number(tm.due_at) * 1000;
          const dueStr = Number.isFinite(dueMs) && dueMs > 0 ? fmtTime(dueMs) : '--:--:--';
          const main = document.createElement('div');
          main.className = 'we2-ops__item-main';
          main.innerHTML = `<span class="we2-ops__item-text">${escapeHtml(tm.label || tm.text || '定时任务')}</span>`
            + `<span class="we2-ops__item-meta">DUE ${escapeHtml(dueStr)} · #${escapeHtml(String(tm.id))}</span>`;
          row.append(main);

          const dismissBtn = document.createElement('button');
          dismissBtn.type = 'button';
          dismissBtn.className = 'we2-key we2-moss-key-sm';
          dismissBtn.dataset.csOnly = 'true';
          dismissBtn.textContent = '消音';
          dismissBtn.addEventListener('click', async () => {
            if (!isAdmin()) {
              onToast?.('定时消音仅限 CS 管理员操作。', 'signal');
              return;
            }
            dismissBtn.disabled = true;
            try {
              await api?.dismissTimer?.(tm.id);
              onToast?.('已消音该提醒。', 'ok');
            } catch (err) {
              dismissBtn.disabled = false;
              onToast?.(err?.message || '消音失败', 'alert');
            }
          });
          row.append(dismissBtn);
          timerListEl.append(row);
        });
      }
    }
  }

  async function refreshBrainData() {
    if (!api) return;
    try {
      const [overview, traces] = await Promise.all([
        api.fetchBrainOverview?.().catch(() => null),
        api.fetchBrainTraces?.(8).catch(() => null),
      ]);
      if (brainKpiEl) {
        const rsiCnt = overview?.rsi?.active_count ?? overview?.rsi?.lessons?.length ?? '—';
        const sagCnt = overview?.sag?.event_count ?? overview?.sag?.events ?? '—';
        const entCnt = overview?.sag?.entity_count ?? overview?.sag?.entities ?? '—';
        const backend = (latestState?.memory_backend || 'sqlite').toUpperCase();
        brainKpiEl.innerHTML = `
          <div class="we2-brain-kpi"><span class="we2-label">存储 BACKEND</span><strong class="we2-num">${escapeHtml(backend)}</strong></div>
          <div class="we2-brain-kpi"><span class="we2-label">RSI 规则</span><strong class="we2-num">${escapeHtml(String(rsiCnt))}</strong></div>
          <div class="we2-brain-kpi"><span class="we2-label">SAG 事件</span><strong class="we2-num">${escapeHtml(String(sagCnt))}</strong></div>
          <div class="we2-brain-kpi"><span class="we2-label">SAG 实体</span><strong class="we2-num">${escapeHtml(String(entCnt))}</strong></div>
        `;
      }
      if (brainTracesEl) {
        const list = Array.isArray(traces?.traces) ? traces.traces : (Array.isArray(traces) ? traces : []);
        if (!list.length) {
          brainTracesEl.innerHTML = '<div class="we2-ops__item-meta">暂无近期推理轨迹。</div>';
        } else {
          brainTracesEl.innerHTML = list.slice(0, 6).map((tr) => {
            const route = String(tr.route || 'local').toUpperCase();
            const ms = tr.reply_ms != null ? `${Math.round(Number(tr.reply_ms))}ms` : '--';
            const preview = String(tr.user_preview || tr.user || tr.turn_id || 'TRACE').slice(0, 48);
            return `<div class="we2-ops__item">`
              + `<div class="we2-ops__item-main">`
              + `<span class="we2-ops__item-title">${escapeHtml(preview)}</span>`
              + `<span class="we2-ops__item-meta">${escapeHtml(route)} · ${escapeHtml(ms)}</span>`
              + `</div>`
              + `<span class="we2-tag" data-state="live">${escapeHtml(route.slice(0, 6))}</span>`
              + `</div>`;
          }).join('');
        }
      }
      if (isAdmin()) {
        await refreshNotes();
      }
      brainLoadedForRole = authState.role;
    } catch (err) {
      onLog?.({ source: 'BRAIN', text: `概览刷新失败：${err?.message || err}`, level: 'warn' });
    }
  }

  function setEditingNote(note) {
    editingNote = note || null;
    if (notesInput) notesInput.value = note?.text || '';
    if (notesSubmitBtn) notesSubmitBtn.textContent = note ? `更新 #${note.id}` : '保存便签';
    if (notesCancelBtn) notesCancelBtn.hidden = !note;
  }

  async function refreshNotes() {
    if (!notesListEl || !isAdmin()) return;
    try {
      const page = await api?.fetchNotes?.({});
      const items = Array.isArray(page?.items) ? page.items : [];
      notesListEl.replaceChildren();
      if (!items.length) {
        notesListEl.innerHTML = '<div class="we2-ops__item-meta">暂无操作员便签。</div>';
        return;
      }
      items.slice(0, 12).forEach((note) => {
        const row = document.createElement('div');
        row.className = 'we2-ops__item';
        const main = document.createElement('div');
        main.className = 'we2-ops__item-main';
        const txt = document.createElement('span');
        txt.className = 'we2-ops__item-text';
        txt.textContent = String(note.text || '');
        const meta = document.createElement('span');
        meta.className = 'we2-ops__item-meta';
        meta.textContent = `NOTE #${note.id}`;
        main.append(txt, meta);

        const acts = document.createElement('div');
        acts.className = 'we2-ops__item-actions';
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'we2-key we2-moss-key-sm';
        editBtn.textContent = '改';
        editBtn.addEventListener('click', () => {
          setEditingNote(note);
          notesInput?.focus();
        });
        const archBtn = document.createElement('button');
        archBtn.type = 'button';
        archBtn.className = 'we2-key we2-moss-key-sm';
        archBtn.textContent = note.archived ? '恢复' : '归档';
        archBtn.addEventListener('click', async () => {
          archBtn.disabled = true;
          try {
            await api?.saveNote?.({ note, action: note.archived ? 'restore' : 'archive' });
            await refreshNotes();
            onToast?.(note.archived ? '便签已恢复。' : '便签已归档。', 'ok');
          } catch (err) {
            onToast?.(err?.message || '操作便签失败', 'alert');
          } finally {
            archBtn.disabled = false;
          }
        });
        acts.append(editBtn, archBtn);
        row.append(main, acts);
        notesListEl.append(row);
      });
    } catch (err) {
      notesListEl.innerHTML = `<div class="we2-ops__item-meta">${escapeHtml(err?.message || '便签加载失败')}</div>`;
    }
  }

  async function distillSessionEssence(chat) {
    const cid = chat?.id || latestState?.chat_id || '';
    const title = chat?.title || cid || '会话';
    if (!cid) return;
    let markdown = '';
    try {
      if (cid === latestState?.chat_id && Array.isArray(latestState?.turns)) {
        markdown = buildSessionEssenceMarkdown({ title, chatId: cid, turns: latestState.turns });
      } else if (api?.getMode?.() === 'live') {
        const expUrl = api?.exportChatUrl?.(cid) || `/api/chats/${encodeURIComponent(cid)}/export`;
        const resp = await fetch(expUrl, { cache: 'no-store' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const rawMd = await resp.text();
        const turns = parseExportedChatMarkdown(rawMd);
        markdown = buildSessionEssenceMarkdown({ title, chatId: cid, turns });
      } else {
        markdown = buildSessionEssenceMarkdown({ title, chatId: cid, turns: [] });
      }
      lastDistilledDigest = { chatId: cid, title, markdown };
      if (chatsDigestTitleEl) chatsDigestTitleEl.textContent = `会话精华 · ${title}`;
      if (chatsDigestPreEl) chatsDigestPreEl.textContent = markdown;
      if (chatsDigestCard) chatsDigestCard.hidden = false;
      const copied = await copyText(markdown);
      onToast?.(copied ? `已提炼并复制《${title}》精华摘要。` : `已提炼《${title}》精华摘要。`, 'ok');
    } catch (err) {
      onToast?.(err?.message || '提炼会话摘要失败', 'alert');
    }
  }

  function renderChats() {
    if (!chatsListEl) return;
    chatsListEl.replaceChildren();

    if (chatSearchHits) {
      if (chatsSearchMeta) {
        chatsSearchMeta.hidden = false;
        chatsSearchMeta.textContent = `搜索 "${chatSearchQuery}" 命中 ${chatSearchHits.length} 条 · 清空输入框返回全部会话`;
      }
      if (!chatSearchHits.length) {
        chatsListEl.innerHTML = '<div class="we2-ops__item-meta">未检索到匹配的历史会话内容。</div>';
        return;
      }
      chatSearchHits.forEach((hit) => {
        const row = document.createElement('div');
        row.className = 'we2-ops__item';
        const main = document.createElement('div');
        main.className = 'we2-ops__item-main';
        main.innerHTML = `<span class="we2-ops__item-title">${escapeHtml(hit.chat_title || hit.chat_id)}</span>`
          + `<span class="we2-ops__item-text">${escapeHtml(hit.snippet || hit.user || '')}</span>`;
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'we2-key we2-moss-key-sm';
        openBtn.textContent = '切换';
        openBtn.addEventListener('click', async () => {
          await api?.postAction?.('switch-chat', { id: hit.chat_id });
          onToast?.(`已切换至会话：${hit.chat_title || hit.chat_id}`, 'focus');
        });
        row.append(main, openBtn);
        chatsListEl.append(row);
      });
      return;
    }

    if (chatsSearchMeta) chatsSearchMeta.hidden = true;
    const chats = Array.isArray(latestState?.chats) ? [...latestState.chats] : [];
    const pinSet = new Set(pinnedChatIds);
    chats.sort((a, b) => {
      const pa = pinSet.has(a.id) ? 0 : 1;
      const pb = pinSet.has(b.id) ? 0 : 1;
      return pa - pb;
    });

    if (!chats.length) {
      chatsListEl.innerHTML = '<div class="we2-ops__item-meta">暂无会话记录。</div>';
      return;
    }

    chats.forEach((chat) => {
      const isCurrent = chat.id === latestState?.chat_id;
      const isPinned = pinSet.has(chat.id);
      const row = document.createElement('div');
      row.className = 'we2-ops__item';
      row.setAttribute('aria-selected', String(isCurrent));

      if (renamingChatId === chat.id) {
        const form = document.createElement('form');
        form.className = 'we2-ops__form-row';
        form.style.gridColumn = '1 / -1';
        const input = document.createElement('input');
        input.className = 'we2-input';
        input.type = 'text';
        input.maxLength = 60;
        input.value = String(chat.title || '');
        input.setAttribute('aria-label', '重命名会话标题');
        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'we2-key we2-moss-key-sm';
        saveBtn.dataset.tone = 'primary';
        saveBtn.textContent = '保存';

        input.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            renamingChatId = null;
            renderChats();
          }
        });
        form.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const nextTitle = input.value.trim();
          if (!nextTitle) return;
          saveBtn.disabled = true;
          try {
            await api?.renameChat?.(chat.id, nextTitle);
            renamingChatId = null;
            onToast?.('会话名称已更新。', 'ok');
            renderChats();
          } catch (err) {
            saveBtn.disabled = false;
            onToast?.(err?.message || '重命名失败', 'alert');
          }
        });
        form.append(input, saveBtn);
        row.append(form);
        chatsListEl.append(row);
        setTimeout(() => { input.focus(); input.select(); }, 20);
        return;
      }

      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'we2-ops__item-main';
      main.style.border = '0';
      main.style.background = 'transparent';
      main.style.padding = '0';
      main.style.textAlign = 'left';
      main.style.cursor = 'pointer';
      main.innerHTML = `<span class="we2-ops__item-title">${isPinned ? '[PIN] ' : ''}${escapeHtml(chat.title || chat.id)}</span>`
        + `<span class="we2-ops__item-meta">${isCurrent ? 'ACTIVE' : escapeHtml(String(chat.id).slice(0, 12))}</span>`;
      main.addEventListener('click', async () => {
        if (isCurrent) return;
        try {
          await api?.postAction?.('switch-chat', { id: chat.id });
          onToast?.(`已切换会话：${chat.title || chat.id}`, 'focus');
        } catch (err) {
          onToast?.(err?.message || '切换会话失败', 'alert');
        }
      });

      const acts = document.createElement('div');
      acts.className = 'we2-ops__item-actions';

      const distillBtn = document.createElement('button');
      distillBtn.type = 'button';
      distillBtn.className = 'we2-key we2-moss-key-sm';
      distillBtn.dataset.tone = 'focus';
      distillBtn.textContent = '精华';
      distillBtn.title = '提炼本会话 Markdown 精华摘要并复制';
      distillBtn.addEventListener('click', () => { void distillSessionEssence(chat); });

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'we2-key we2-moss-key-sm';
      pinBtn.setAttribute('aria-pressed', String(isPinned));
      pinBtn.textContent = isPinned ? '取消顶' : '置顶';
      pinBtn.addEventListener('click', async () => {
        pinBtn.disabled = true;
        try {
          const res = await api?.toggleChatPin?.(chat.id);
          if (Array.isArray(res?.pinned_ids)) pinnedChatIds = res.pinned_ids;
          else if (Array.isArray(res?.pinned)) pinnedChatIds = res.pinned;
          else if (Array.isArray(res?.pins)) pinnedChatIds = res.pins;
          else {
            if (isPinned) pinnedChatIds = pinnedChatIds.filter((id) => id !== chat.id);
            else pinnedChatIds = [chat.id, ...pinnedChatIds];
          }
          renderChats();
        } catch (err) {
          onToast?.(err?.message || '置顶操作失败', 'alert');
        } finally {
          pinBtn.disabled = false;
        }
      });

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'we2-key we2-moss-key-sm';
      renameBtn.textContent = '改名';
      renameBtn.addEventListener('click', () => {
        renamingChatId = chat.id;
        renderChats();
      });

      const expLink = document.createElement('a');
      expLink.className = 'we2-key we2-moss-key-sm';
      expLink.textContent = 'MD';
      expLink.title = '导出 Markdown 档案';
      expLink.href = api?.exportChatUrl?.(chat.id) || `/api/chats/${encodeURIComponent(chat.id)}/export`;
      expLink.setAttribute('download', '');

      acts.append(distillBtn, pinBtn, renameBtn, expLink);
      row.append(main, acts);
      chatsListEl.append(row);
    });
  }

  function getFilteredLogs() {
    return logFilter === 'all'
      ? logEntries
      : logEntries.filter((e) => {
          const lv = String(e.level || 'info').toLowerCase();
          if (logFilter === 'error') return lv === 'error' || lv === 'crit';
          return lv === logFilter;
        });
  }

  function renderLogs() {
    if (!logsFeedEl) return;
    if (logsStatusEl) {
      if (isAdmin() && linkState.mode === 'live' && linkState.online) {
        logsStatusEl.textContent = 'SSE /api/runtime-log/stream LIVE · CS';
      } else if (!isAdmin()) {
        logsStatusEl.textContent = 'LOCAL TELEMETRY ONLY · C-MODE (ZERO 403)';
      } else {
        logsStatusEl.textContent = `LOCAL TELEMETRY · ${String(linkState.mode || 'SIM').toUpperCase()}`;
      }
    }
    const filtered = getFilteredLogs();
    if (!filtered.length) {
      logsFeedEl.innerHTML = '<div class="we2-ops__item-meta">暂无匹配的遥测日志。</div>';
      return;
    }

    logsFeedEl.innerHTML = filtered.slice(-120).reverse().map((e) => {
      const lv = String(e.level || 'info').toLowerCase();
      const src = String(e.source || 'SYS').toUpperCase().slice(0, 8);
      const tagState = lv === 'error' || lv === 'crit' ? 'crit'
        : lv === 'warn' ? 'warn'
          : lv === 'ok' || src === 'HTTP' ? 'ok'
            : src === 'CORE' || src === 'BRAIN' ? 'live'
              : 'idle';
      return `<div class="we2-ops__log-row" data-level="${escapeHtml(lv)}">`
        + `<span class="we2-ops__item-meta">${escapeHtml(fmtTime(e.time))}</span>`
        + `<span class="we2-tag" data-state="${tagState}">${escapeHtml(src)}</span>`
        + `<span class="we2-ops__log-msg">${escapeHtml(String(e.text || ''))}</span>`
        + `</div>`;
    }).join('');
  }

  function syncLogSubscription() {
    if (isAdmin() && linkState.mode === 'live' && linkState.online) {
      api?.subscribeLogs?.();
    } else {
      api?.unsubscribeLogs?.();
    }
    renderLogs();
  }

  async function refreshOpsMeta() {
    if (opsMetaLoaded || !api) return;
    opsMetaLoaded = true;
    try {
      const [tmRes, pinsRes] = await Promise.all([
        api.fetchTacticalMode?.().catch(() => null),
        api.fetchChatPins?.().catch(() => null),
      ]);
      if (tmRes?.mode) syncTacticalMode(tmRes.mode);
      if (Array.isArray(pinsRes?.pinned_ids)) pinnedChatIds = pinsRes.pinned_ids;
      else if (Array.isArray(pinsRes?.pinned)) pinnedChatIds = pinsRes.pinned;
      else if (Array.isArray(pinsRes?.pins)) pinnedChatIds = pinsRes.pins;
      renderChats();
    } catch {
      opsMetaLoaded = false;
    }
  }

  function isCinemaStage() {
    return document.documentElement.dataset.layout === 'cinema-stage';
  }

  function setDrawerOpen(open) {
    const next = Boolean(open);
    document.body.dataset.drawerOpen = String(next);
    if (drawerToggleBtn) {
      drawerToggleBtn.textContent = next ? '▴' : '▾';
      drawerToggleBtn.setAttribute('aria-expanded', String(next));
    }
    if (activeTab === 'ops' || isCinemaStage()) startInfinityLoop();
    brainRadial.setFrozen(!(activeTab === 'brain' && (!isCinemaStage() || next)));
    requestAnimationFrame(() => {
      brainRadial.resize?.();
      window.dispatchEvent(new Event('resize'));
    });
  }

  function setActiveTab(tab, { openDrawer = true } = {}) {
    const next = VALID_TABS.includes(tab) ? tab : 'ops';
    activeTab = next;
    document.body.dataset.bayOpen = String(next === 'bay');
    if (isCinemaStage() && openDrawer && next !== 'ops') setDrawerOpen(true);
    tabBtns.forEach((btn) => {
      btn.setAttribute('aria-selected', String(btn.dataset.opsTab === next));
    });
    panes.forEach((pane) => {
      pane.hidden = pane.dataset.opsPane !== next;
    });
    if (next === 'ops') startInfinityLoop();
    else if (infRaf) { cancelAnimationFrame(infRaf); infRaf = 0; }
    const brainVisible = next === 'brain' && (!isCinemaStage() || document.body.dataset.drawerOpen === 'true');
    brainRadial.setFrozen(!brainVisible);
    if (brainVisible) {
      syncBrainRadial();
      requestAnimationFrame(() => brainRadial.resize?.());
    }
    if (next === 'brain' && brainLoadedForRole !== authState.role) {
      void refreshBrainData();
    }
    if (next === 'chats') {
      void api?.fetchChatPins?.().then((res) => {
        if (Array.isArray(res?.pinned_ids)) pinnedChatIds = res.pinned_ids;
        else if (Array.isArray(res?.pinned)) pinnedChatIds = res.pinned;
        else if (Array.isArray(res?.pins)) pinnedChatIds = res.pins;
        renderChats();
      }).catch(() => {});
    }
    if (next === 'logs') renderLogs();
    window.dispatchEvent(new CustomEvent('moss-ops-tab-change', { detail: { tab: next } }));
  }

  // ── Event Bindings ──
  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.opsTab;
      if (isCinemaStage()) {
        const isOpen = document.body.dataset.drawerOpen === 'true';
        if (isOpen && activeTab === targetTab) {
          setDrawerOpen(false);
          if (targetTab !== 'ops') setActiveTab('ops', { openDrawer: false });
          return;
        }
        setDrawerOpen(true);
        setActiveTab(targetTab, { openDrawer: true });
        return;
      }
      setActiveTab(targetTab);
    });
  });

  drawerToggleBtn?.addEventListener('click', () => {
    const nextOpen = document.body.dataset.drawerOpen !== 'true';
    setDrawerOpen(nextOpen);
    if (!nextOpen && isCinemaStage() && activeTab !== 'ops') {
      setActiveTab('ops', { openDrawer: false });
    }
  });

  railTelemEl?.addEventListener('click', () => {
    setActiveTab('ops', { openDrawer: true });
    if (readinessSectionEl && readinessSectionEl.tagName === 'DETAILS') readinessSectionEl.open = true;
  });

  briefingBtn?.addEventListener('click', async () => {
    if (!isAdmin()) {
      onToast?.('生成主动态势简报仅限 CS 管理员。', 'signal');
      return;
    }
    briefingBtn.disabled = true;
    try {
      let res = null;
      if (typeof api?.runProactiveBriefing === 'function') {
        res = await api.runProactiveBriefing();
      } else if (linkState.mode === 'live') {
        const resp = await fetch('/api/proactive/briefing', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          cache: 'no-store',
        });
        res = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(res.error || `HTTP ${resp.status}`);
      } else {
        res = { title: '550W 态势简报 (SIM)', text: '主视场、硬件遥测与语音通道标称，离线演练模式运行正常。' };
      }
      if (briefingTitleEl) briefingTitleEl.textContent = res?.title || '主动态势简报';
      if (briefingTextEl) briefingTextEl.textContent = res?.text || '暂无简报正文。';
      if (briefingBox) briefingBox.hidden = false;
      onToast?.('已生成最新态势简报。', 'ok');
      onLog?.({ source: 'PULSE', text: `${res?.title || '简报'}：${String(res?.text || '').slice(0, 72)}`, level: 'ok' });
    } catch (err) {
      onToast?.(err?.message || '生成简报失败', 'alert');
    } finally {
      briefingBtn.disabled = false;
    }
  });
  briefingCloseBtn?.addEventListener('click', () => {
    if (briefingBox) briefingBox.hidden = true;
  });

  brainOpenHubBtn?.addEventListener('click', () => {
    if (!isAdmin()) {
      onToast?.('550W 大脑中枢仅限 CS 管理员访问。', 'signal');
      return;
    }
    onOpenBrainHub?.('soul');
  });

  readinessRefreshBtn?.addEventListener('click', async () => {
    readinessRefreshBtn.disabled = true;
    try {
      const data = await api?.fetchReadiness?.();
      if (data) {
        readinessData = data;
        renderReadiness();
      }
    } catch (err) {
      onToast?.(err?.message || '就绪矩阵刷新失败', 'alert');
    } finally {
      readinessRefreshBtn.disabled = false;
    }
  });

  openAuthBtn?.addEventListener('click', () => onOpenAuth?.({ switchMode: true }));
  openSettingsBtn?.addEventListener('click', () => onOpenSettings?.());
  liveBtn?.addEventListener('click', () => {
    api?.forceSimulated?.(false);
    api?.reconnect?.();
  });
  simBtn?.addEventListener('click', () => {
    api?.forceSimulated?.(true);
  });

  brainRefreshBtn?.addEventListener('click', () => { void refreshBrainData(); });

  memFormEl?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const text = memInputEl?.value?.trim();
    if (!text) return;
    try {
      await api?.postAction?.('remember', { text });
      memInputEl.value = '';
      onToast?.('已写入长期记忆。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '写入记忆失败', 'alert');
    }
  });

  sagQueryForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const q = sagQueryInput?.value?.trim();
    if (!q) return;
    try {
      const res = await api?.sagQuery?.(q);
      const events = Array.isArray(res?.events) ? res.events : (Array.isArray(res?.hits) ? res.hits : []);
      if (!events.length) {
        sagResultsEl.innerHTML = '<div class="we2-ops__item-meta">未命中相关 SAG 知识事件。</div>';
        return;
      }
      sagResultsEl.innerHTML = events.slice(0, 6).map((evItem) => (
        `<div class="we2-ops__item"><div class="we2-ops__item-main">`
        + `<span class="we2-ops__item-title">${escapeHtml(evItem.title || `E#${evItem.id || ''}`)}</span>`
        + `<span class="we2-ops__item-text">${escapeHtml(String(evItem.content || evItem.summary || '').slice(0, 120))}</span>`
        + `</div></div>`
      )).join('');
    } catch (err) {
      onToast?.(err?.message || 'SAG 检索失败', 'alert');
    }
  });

  sagIngestForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const title = sagTitleInput?.value?.trim();
    const content = sagContentInput?.value?.trim();
    if (!content) {
      onToast?.('请填写待入库知识正文。', 'signal');
      return;
    }
    try {
      await api?.sagIngest?.({ title: title || '控制台知识录入', content, source: 'console' });
      if (sagTitleInput) sagTitleInput.value = '';
      if (sagContentInput) sagContentInput.value = '';
      onToast?.('知识已写入 SAG 图谱。', 'ok');
      void refreshBrainData();
    } catch (err) {
      onToast?.(err?.message || 'SAG 入库失败', 'alert');
    }
  });

  notesRefreshBtn?.addEventListener('click', () => { void refreshNotes(); });
  notesCancelBtn?.addEventListener('click', () => setEditingNote(null));
  notesForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const text = notesInput?.value?.trim();
    if (!text) return;
    try {
      await api?.saveNote?.({ note: editingNote, action: 'edit', text });
      setEditingNote(null);
      await refreshNotes();
      onToast?.('便签已保存。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '便签保存失败', 'alert');
    }
  });

  chatsNewBtn?.addEventListener('click', async () => {
    try {
      await api?.postAction?.('new-chat', {});
      chatSearchHits = null;
      chatSearchQuery = '';
      if (chatsSearchInput) chatsSearchInput.value = '';
      onToast?.('已新建会话。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '新建会话失败', 'alert');
    }
  });

  chatsSearchForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const q = chatsSearchInput?.value?.trim() || '';
    chatSearchQuery = q;
    if (!q) {
      chatSearchHits = null;
      renderChats();
      return;
    }
    try {
      const res = await api?.searchChats?.(q);
      chatSearchHits = Array.isArray(res?.hits) ? res.hits : (Array.isArray(res?.items) ? res.items : []);
      renderChats();
    } catch (err) {
      onToast?.(err?.message || '检索会话失败', 'alert');
    }
  });
  chatsSearchInput?.addEventListener('input', () => {
    if (!chatsSearchInput.value.trim() && chatSearchHits) {
      chatSearchHits = null;
      chatSearchQuery = '';
      renderChats();
    }
  });

  chatsDigestCopyBtn?.addEventListener('click', async () => {
    if (!lastDistilledDigest?.markdown) return;
    const ok = await copyText(lastDistilledDigest.markdown);
    onToast?.(ok ? '已复制会话精华。' : '复制失败', ok ? 'ok' : 'alert');
  });
  chatsDigestSagBtn?.addEventListener('click', async () => {
    if (!isAdmin() || !lastDistilledDigest?.markdown) return;
    chatsDigestSagBtn.disabled = true;
    try {
      await api?.sagIngest?.({
        title: `会话摘要：${lastDistilledDigest.title}`.slice(0, 60),
        content: lastDistilledDigest.markdown.slice(0, 4000),
        source: 'chat_digest',
        source_ref: `chat:${lastDistilledDigest.chatId}`,
      });
      onToast?.('会话精华已入库 SAG 知识图谱。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '存入 SAG 失败', 'alert');
    } finally {
      chatsDigestSagBtn.disabled = false;
    }
  });
  chatsDigestCloseBtn?.addEventListener('click', () => {
    if (chatsDigestCard) chatsDigestCard.hidden = true;
  });

  logsCopyBtn?.addEventListener('click', async () => {
    const lines = getFilteredLogs().map((e) => `[${fmtTime(e.time)}] [${String(e.level || 'info').toUpperCase()}] [${e.source || 'SYS'}] ${e.text || ''}`);
    if (!lines.length) {
      onToast?.('暂无日志可复制。', 'signal');
      return;
    }
    const ok = await copyText(lines.join('\n'));
    onToast?.(ok ? `已复制 ${lines.length} 条日志。` : '复制失败', ok ? 'ok' : 'alert');
  });
  logsExportBtn?.addEventListener('click', () => {
    const lines = getFilteredLogs().map((e) => `[${fmtTime(e.time)}] [${String(e.level || 'info').toUpperCase()}] [${e.source || 'SYS'}] ${e.text || ''}`);
    if (!lines.length) {
      onToast?.('暂无日志可导出。', 'signal');
      return;
    }
    const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `moss-550w-logs-${new Date().toISOString().slice(0, 10)}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    onToast?.(`已导出 ${lines.length} 条日志。`, 'ok');
  });
  logsClearBtn?.addEventListener('click', () => {
    logEntries.length = 0;
    renderLogs();
  });
  logsFilterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      logFilter = btn.dataset.logLevel || 'all';
      logsFilterBtns.forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      renderLogs();
    });
  });

  // Initial static render
  renderModels();
  renderPersonalities();
  syncTacticalMode(currentTactical);
  renderDigitalTwinGestures();
  renderBrainHubJumps();
  renderReadiness();
  renderBeats();
  renderLogs();
  startInfinityLoop();

  return {
    getBayHostEl: () => bayHostEl,
    getActiveTab: () => activeTab,
    setBayBadge(active, tone = 'live') {
      if (!bayDotEl) return;
      bayDotEl.hidden = !active;
      bayDotEl.dataset.state = tone;
    },
    setPhase(phase) {
      currentPhase = String(phase || 'standby').toLowerCase();
      syncInfStyleButtons();
      if (!infRaf && activeTab === 'ops') startInfinityLoop();
      syncBrainRadial();
    },
    setThinking(thinkPayload) {
      if (!thinkPayload) {
        infThinkState = { active: false, phaseIdx: -1, label: '待命 · STANDBY', isError: false };
      } else {
        const p = String(thinkPayload.phase || 'perceive').toLowerCase();
        const idx = INF_THINK_STAGES.findIndex((s) => s.id === (p === 'synth' ? 'synthesize' : p));
        infThinkState = {
          active: true,
          phaseIdx: idx >= 0 ? idx : 0,
          label: `推演 · ${INF_THINK_STAGES[idx >= 0 ? idx : 0].label}`,
          isError: Boolean(thinkPayload.error),
        };
      }
      if (infStatusEl && infThinkState.active) infStatusEl.textContent = infThinkState.label;
      else syncInfStyleButtons();
    },
    setMemoryFragments(list) {
      infMemories = Array.isArray(list) ? list.slice(0, 12) : [];
      syncInfStyleButtons();
    },
    destroy() {
      infDestroyed = true;
      if (infRaf) { cancelAnimationFrame(infRaf); infRaf = 0; }
      infPrewarmCancel?.();
      disposeGpuRenderer('we2-ops-infinity');
      brainRadial.destroy();
      opsRadial.destroy();
      document.documentElement.removeEventListener('we2:freeze', onOpsFreeze);
      window.removeEventListener('moss-infinity-style', onExternalInfStyle);
    },
    updateDevice(dev) {
      latestDeviceData = dev || latestDeviceData;
      if (activeTab === 'brain' || activeTab === 'ops') syncBrainRadial();
    },
    updateState(state) {
      latestState = state || latestState;
      renderModels();
      renderPersonalities();
      renderMemoriesAndTimers();
      renderChats();
      void refreshOpsMeta();
    },
    updateModels(data) {
      if (data && typeof data === 'object') modelsData = data;
      renderModels();
    },
    updateReadiness(data) {
      readinessData = data || null;
      renderReadiness();
      syncBrainRadial();
    },
    updateAuth(auth) {
      const prevRole = authState?.role;
      authState = {
        role: auth?.role === 'CS' || auth?.is_admin ? 'CS' : 'C',
        code: String(auth?.code || ''),
        authorized: Boolean(auth?.authorized),
        is_admin: Boolean(auth?.role === 'CS' || auth?.is_admin),
      };
      if (authMetaEl) {
        authMetaEl.textContent = authState.code ? `${authState.role} · ${authState.code}` : authState.role;
      }
      if (!isAdmin() && briefingBox) briefingBox.hidden = true;
      renderModels();
      syncLogSubscription();
      if (prevRole !== authState.role) {
        opsMetaLoaded = false;
        brainLoadedForRole = '';
        void refreshOpsMeta();
        if (activeTab === 'brain') void refreshBrainData();
      }
    },
    updateLink(link) {
      linkState = { ...(linkState || {}), ...(link || {}) };
      if (link?.beat) currentBeat = String(link.beat);
      renderBeats();
      syncLogSubscription();
    },
    appendLog(entry) {
      if (!entry) return;
      logEntries.push({
        time: entry.time || Date.now(),
        source: entry.source || 'SYS',
        text: entry.text || String(entry),
        level: entry.level || 'info',
      });
      if (logEntries.length > 200) logEntries.splice(0, logEntries.length - 200);
      if (activeTab === 'logs') renderLogs();
    },
    setActiveTab,
  };
}
