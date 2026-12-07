/**
 * WE2 Brain Hub Static Catalogs, Dialog Shell HTML, Simulation Store & Pure Helpers.
 *
 * Extracted from fui-we2/js/brain-hub.js.
 */
import { escapeHtml } from './markdown.js';

export const TABS = [
  { id: 'soul',     code: '01', label: '灵魂与记忆 SOUL' },
  { id: 'sag',      code: '02', label: '知识图谱 SAG' },
  { id: 'rsi',      code: '03', label: '反思与情绪 RSI' },
  { id: 'autonomy', code: '04', label: 'v11 自治调度' },
  { id: 'iot',      code: '05', label: '硬件与 MCP/HA' },
];

export const FAMILIES = ['core', 'warmth', 'joy', 'wonder', 'gravity'];
export const FAMILY_SHORT = { core: 'CORE', warmth: 'WARM', joy: 'JOY', wonder: 'WNDR', gravity: 'GRAV' };
export const FAMILY_VALENCE = { core: 0.05, warmth: 0.55, joy: 0.75, wonder: 0.35, gravity: -0.68 };
export const EMO_FAM = {
  calm: 'core', focused: 'core', analytical: 'core', whisper: 'core',
  warm: 'warmth', empathetic: 'warmth', encouraging: 'warmth', proud: 'warmth',
  happy: 'joy', amused: 'joy', playful: 'joy', sarcastic: 'joy',
  curious: 'wonder', surprised: 'wonder', awe: 'wonder',
  somber: 'gravity', alert: 'gravity', urgent: 'gravity',
};

export const HEARTBEAT_KINDS = [
  { id: 'morning_briefing', label: '晨间简报 · BRIEF' },
  { id: 'folder_digest', label: '目录摘要 · DIGEST' },
  { id: 'calendar_guard', label: '日程守卫 · CAL' },
  { id: 'hardware_guard', label: '硬件守卫 · HW' },
  { id: 'custom_skill', label: '自定义技能 · SKILL' },
];

export const PULSE_SHIELD_KINDS = [
  { id: 'thermal_gpu', label: 'GPU 过热' },
  { id: 'thermal_cpu', label: 'CPU 过热' },
  { id: 'battery_low', label: '低电量' },
  { id: 'ram_low', label: '内存吃紧' },
  { id: 'disk_low', label: '系统盘余量' },
  { id: 'calendar_soon', label: '临近日程' },
  { id: 'weather_severe', label: '恶劣天气' },
];

export const HW_MODES = [
  { id: 'standby', label: '待命青灯' },
  { id: 'listening', label: '聆听红眼' },
  { id: 'thinking', label: '运算琥珀' },
  { id: 'speaking', label: '播报律动' },
  { id: 'takeover', label: '告警频闪' },
];

export const HW_GESTURES = [
  { id: 'nod', label: '点头' },
  { id: 'shake', label: '摇头' },
  { id: 'patrol', label: '巡航' },
  { id: 'reset', label: '回中' },
];

export const READINESS_LABELS = {
  llm: '大模型推理核心',
  voice: '语音合成引擎',
  smart_turn: 'Smart-Turn 端点',
  realtime_live: '云端 LIVE 全双工',
  emotions: '18 维情感共鸣',
  affect: '18 维情感共鸣',
  soul_sag_rsi: '灵魂 · SAG · RSI',
  memory_cognition: '记忆与认知中枢',
  desktop: 'Tauri 原生桌面',
  desktop_shell: '桌面原生壳层',
};

let slugSeq = 1;
export function nextRuleSlug() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `rule-${crypto.randomUUID().slice(0, 8)}`;
  }
  slugSeq += 1;
  return `rule-${Date.now().toString(36)}-${slugSeq}`;
}

export function extractNeuralFragments(overview, soul) {
  const fragments = [];
  const add = (kind, id, label, detail) => {
    const clean = String(label || '').trim();
    if (clean) {
      fragments.push({
        id: String(id),
        kind,
        label: clean.slice(0, 42),
        detail: String(detail || clean).trim().slice(0, 140),
        hit: false,
      });
    }
  };
  for (const item of (soul?.memories || []).slice(0, 6)) {
    add('soul', `soul-memory:${item.id}`, item.topic || item.text?.slice(0, 30), item.text);
  }
  for (const item of (soul?.profile || []).slice(0, 4)) {
    add('soul', `soul-profile:${item.key}`, item.key, `${item.key}=${item.value}`);
  }
  for (const item of (soul?.beliefs || []).filter((b) => b.status === 'active').slice(0, 3)) {
    add('soul', `soul-belief:${item.id}`, item.key || item.statement?.slice(0, 30), item.statement);
  }
  for (const item of (overview?.sag?.top_entities || []).slice(0, 5)) {
    add('sag', `sag-entity:${item.name}`, item.name, `${item.kind || 'CONCEPT'} · ${item.degree || 0} edges`);
  }
  for (const item of (overview?.sag?.recent_events || []).slice(0, 3)) {
    add('sag', `sag-event:${item.id}`, item.title, item.source || 'KNOWLEDGE EVENT');
  }
  for (const item of (overview?.rsi?.lessons || []).slice(0, 7)) {
    add('rsi', `rsi:${item.id}`, item.trigger || item.scope || `RULE ${item.id}`, item.rule);
  }
  return fragments.slice(0, 28);
}

export function readThemePalette() {
  const cs = typeof getComputedStyle === 'function' && document.documentElement
    ? getComputedStyle(document.documentElement)
    : null;
  const tok = (name, fb) => cs?.getPropertyValue(name)?.trim() || fb;
  return {
    bg: tok('--we2-void', '#030507'),
    rail: tok('--we2-line-2', '#283340'),
    dimLine: tok('--we2-line-1', '#182029'),
    dimText: tok('--we2-dim', '#8c9ba8'),
    text: tok('--we2-text', '#cad3db'),
    hi: tok('--we2-ink', '#f5f8fa'),
    core: tok('--we2-ueg', '#64c8e8'),
    warmth: tok('--we2-signal', '#f5b938'),
    joy: tok('--we2-ok', '#46d99a'),
    wonder: '#96a8ff',
    gravity: tok('--we2-alert', '#ff473e'),
  };
}

export function createBrainSimStore() {
  return {
  sleep: { enabled: true, target: { kind: 'cloud', model: 'deepseek-chat', endpoint: 'api.deepseek.com' } },
  soul: {
    beliefs: [
      { id: 1, scope: 'constitution', pinned: 1, status: 'active', evidence_count: 99, confidence: 1.0, statement: '事实与工具回执最高优先，绝不编造执行结果。' },
      { id: 2, scope: 'habit', pinned: 0, status: 'active', evidence_count: 4, confidence: 0.91, statement: 'RTX 3070 Ti 8GiB 显存互斥调度，避免双模型常驻。' },
    ],
    profile: [
      { key: 'work_city', value: '上海', category: 'location', source: 'distill', salience: 1.15, access_count: 6 },
      { key: 'reply_style', value: '550W 简洁精确', category: 'preference', source: 'user_edit', salience: 1.25, access_count: 12 },
    ],
    stats: { profile_count: 2, active_beliefs: 2, constitution_count: 1, memory_count: 2 },
  },
  sagSources: {
    neural_available: true,
    vec_indexed_count: 14,
    total_events: 14,
    folders: [{ id: 1, label: '550W 规范库', path: 'F:\\moss\\.agents\\wiki', file_count: 6, chunk_count: 14 }],
  },
  rsi: {
    active_count: 2,
    retired_count: 1,
    dpo_export_count: 8,
    lessons: [
      { id: 101, scope: 'routing', trigger: 'media_intent', rule: '点歌或电台指令优先直达媒体通道，避免被通用搜索劫持。', confidence: 0.94, applied_count: 7, helped_count: 7, failed_count: 0 },
      { id: 102, scope: 'voice', trigger: 'omnivoice_scope', rule: '发音词典默认绑定当前引擎 omnivoice 作用域。', confidence: 0.89, applied_count: 5, helped_count: 5, failed_count: 0 },
    ],
    recent_cycles: [
      { id: 12, trigger: 'nightly', summary: '优化多工具并行装配准确率', eval_pass_rate: 0.95, lessons_added: 1, lessons_merged: 0, lessons_retired: 0 },
    ],
  },
  timeline: {
    count: 6,
    mood_shift: 'calming',
    stress_streak: 0,
    dominant_emotion: { id: 'focused', label_zh: '专注', state: 'data' },
    points: [
      { turn_id: 'sim-1', id: 'curious', family: 'wonder', intensity: 0.72, valence: 0.4, label_zh: '好奇' },
      { turn_id: 'sim-2', id: 'focused', family: 'core', intensity: 0.80, valence: 0.1, label_zh: '专注' },
      { turn_id: 'sim-3', id: 'warm', family: 'warmth', intensity: 0.68, valence: 0.6, label_zh: '温暖' },
      { turn_id: 'sim-4', id: 'happy', family: 'joy', intensity: 0.78, valence: 0.8, label_zh: '喜悦' },
      { turn_id: 'sim-5', id: 'focused', family: 'core', intensity: 0.84, valence: 0.12, label_zh: '专注' },
    ],
  },
  hermes: {
    enabled: false,
    base_url: 'http://127.0.0.1:8642',
    model: 'hermes-agent',
    has_api_key: false,
    write_approval_required: true,
    pending_proposals: [],
  },
  mirror: { files: ['SOUL.md', 'USER.md', 'BELIEFS.md'], skill_count: 2 },
  screen: { enabled: false, max_chars: 680, blocked_apps: ['1password', 'keepass'], allow_remote_capture: false, target: { kind: 'cloud', model: 'deepseek-chat', endpoint: 'api.deepseek.com' } },
  heartbeat: {
    rules: [
      { id: 1, slug: 'morning-briefing-0830', name: '08:30 晨间战情简报', kind: 'morning_briefing', schedule_expr: 'daily:08:30', enabled: true },
    ],
  },
  pulse: {
    config: { enabled: true, dnd: false, auto_quiet_night: true, quiet_hours_start: 23, quiet_hours_end: 7, critical_bypass_dnd: true },
    alerts: [{ id: 1, kind: 'system', level: 'info', title: '550W 显存互斥标称', body: '当前单卡显存占用处于安全阈值。', dismissed: false }],
    bandit_stats: [{ kind: 'briefing', accept_rate: 0.85, accepts: 6, dismisses: 1 }],
  },
  jobs: [{ id: 1, title: 'SAG 知识文件夹同步', status: 'done', progress: 100, step_text: '14 chunks indexed' }],
  watchers: [{ id: 1, name: '日志异常监听', file_path: 'F:\\moss\\agent-lab\\data\\runtime.log', pattern: 'ERROR|CRITICAL', hit_count: 0 }],
  routines: [{ id: 'rt-1', name: '夜间世界模型整编', action_kind: 'consolidate', schedule_label: 'daily:02:00', enabled: true }],
  skills: [{ id: 1, name: '巡检 550W 健康度', description: '检查 CPU/GPU/VRAM 与服务状态', prompt: '汇报当前 550W 主机状态、显存与子系统就绪情况。' }],
  iot: {
    config: { ha_url: 'http://homeassistant.local:8123', ha_mode: 'dry_run', ha_enabled: false, ha_token_configured: false, ha_token_hint: '' },
    hardware_frame: { seq: 12, mode: 'standby', servo: { yaw_deg: 0, pitch_deg: 0 } },
    hardware_sensors: { connected: false, person_present: true, distance_cm: 62, ambient_lux: 240, chassis_temp_c: 41 },
    recent_actions: [],
  },
  haEntities: [
    { entity_id: 'light.study_desk', friendly_name: '书房台灯 (SIM)', state: 'on' },
    { entity_id: 'switch.550w_fan', friendly_name: '散热辅扇 (SIM)', state: 'off' },
  ],
  mcpServers: [
    { name: 'local-clock', transport: 'stdio', command: 'python', args: ['mcp_local_clock.py'], tools: { get_time: '查询时间' } },
  ],
};
}

export function buildBrainHubShellHtml() {
  return `
    <header class="we2-dialog__head">
      <div class="we2-moss-viewer-head">
        <span class="we2-code-badge" data-tone="focus">550W · HUB</span>
        <h2>550W 全幅大脑中枢 · FULL-STAGE BRAIN HUB</h2>
      </div>
      <div class="we2-keys">
        <button type="button" class="we2-key we2-moss-key-sm" data-brain-refresh-all>刷新全部</button>
        <button type="button" class="we2-key we2-moss-key-sm" data-dialog-close>关闭</button>
      </div>
    </header>
    <div class="we2-dialog__body we2-moss-scroll" style="display:flex;flex-direction:column;gap:12px;overflow-y:auto;background:var(--we2-void);" data-brain-body>
      <!-- C-Role Restricted Notice -->
      <div class="we2-tcard" data-tone="signal" data-brain-restricted hidden>
        <div class="we2-tcard__head">
          <span class="we2-tcard__title">访问受限 · CS AUTHORIZATION REQUIRED</span>
          <span class="we2-tag" data-state="warn">C-ROLE</span>
        </div>
        <p class="we2-ops__item-text">当前为 C 级普通访客视图。550W 大脑中枢涉及灵魂档案、SAG 知识库挂载、v11 自治调度与硬件控制，仅对 CS 管理员开放（零越权请求）。</p>
      </div>

      <!-- Persistent Top 4-KPI Executive Telemetry Bar -->
      <div class="we2-brain-kpi-bar" data-brain-kpi-bar>
        <div class="we2-brain-kpi"><span>RSI 规则 / DPO</span><strong data-kpi-rsi>--</strong></div>
        <div class="we2-brain-kpi"><span>SAG 节点 · 实体 · 超边</span><strong data-kpi-sag>--</strong></div>
        <div class="we2-brain-kpi"><span>自主脉搏 · 就绪度</span><strong data-kpi-pulse>--</strong></div>
        <div class="we2-brain-kpi"><span>世界模型世代</span><strong data-kpi-wm>--</strong></div>
      </div>

      <!-- 5-Tab Bar -->
      <div class="we2-work-tabs" role="tablist" aria-label="550W 大脑中枢页签" data-brain-tablist>
        ${TABS.map((tb, idx) => (
          `<button type="button" class="we2-work-tab" role="tab" data-brain-tab="${tb.id}" aria-selected="${idx === 0 ? 'true' : 'false'}">`
          + `<small>${tb.code}</small><span>${tb.label}</span>`
          + `</button>`
        )).join('')}
      </div>

      <!-- TAB 1: SOUL -->
      <section class="we2-ops__block" data-brain-pane="soul">
        <div class="we2-ops__grid-2">
          <div class="we2-tcard" data-tone="ueg">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">灵魂档案与休眠整编 · SOUL &amp; SLEEP</span>
              <span class="we2-tag" data-state="live" data-soul-stats-badge>INIT</span>
            </div>
            <div class="we2-keys">
              <button type="button" class="we2-key we2-moss-key-sm" data-soul-sleep-toggle aria-pressed="false">休眠归纳 OFF</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-tone="primary" data-soul-consolidate>立即整编 CONSOLIDATE</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-tone="focus" data-soul-distill>灵魂蒸馏 DISTILL</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-soul-export>导出 MD</button>
            </div>
            <div class="we2-ops__item-meta we2-ops__empty-hide" data-soul-status></div>
            <div data-soul-export-box hidden class="we2-ops__block">
              <div class="we2-keys">
                <button type="button" class="we2-key we2-moss-key-sm" data-soul-export-copy>复制 Markdown</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-soul-export-dl>下载 .MD</button>
              </div>
              <pre class="we2-tcard__pre" data-soul-export-pre style="max-height:180px;overflow:auto;"></pre>
            </div>
          </div>

          <div class="we2-tcard" data-tone="ok">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">世界模型快照 · WORLD MODEL</span>
              <span class="we2-tag" data-state="ok" data-wm-gen>STANDBY</span>
            </div>
            <div class="we2-ops__item-text" data-wm-summary>等待加载世界模型快照…</div>
            <dl class="we2-kv" data-wm-kv></dl>
          </div>
        </div>

        <div class="we2-ops__grid-2">
          <div class="we2-tcard">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">用户画像特征 · USER.MD PROFILE</span>
            </div>
            <form class="we2-ops__form-row" data-soul-profile-form>
              <div style="display:grid;grid-template-columns:126px 1fr 1.2fr;gap:6px;">
                <select class="we2-select" data-soul-prof-cat>
                  <option value="preference">偏好 · PREF</option>
                  <option value="location">位置 · LOC</option>
                  <option value="project">项目 · PROJ</option>
                  <option value="identity">身份 · ID</option>
                </select>
                <input class="we2-input" type="text" data-soul-prof-key placeholder="字段键名 (如 city)" required>
                <input class="we2-input" type="text" data-soul-prof-val placeholder="特征值 (如 上海)" required>
              </div>
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">保存特征</button>
            </form>
            <div class="we2-ops__list" data-soul-profile-list></div>
          </div>

          <div class="we2-tcard">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">核心信念规则 · BELIEFS.MD</span>
            </div>
            <form class="we2-ops__form-row" data-soul-belief-form>
              <div style="display:grid;grid-template-columns:138px 1fr;gap:6px;">
                <select class="we2-select" data-soul-belief-scope>
                  <option value="habit">习惯 · HABIT</option>
                  <option value="style">风格 · STYLE</option>
                  <option value="boundary">边界 · GUARD</option>
                </select>
                <input class="we2-input" type="text" data-soul-belief-input placeholder="添加新的行为信念规则…" required>
              </div>
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">新增信念</button>
            </form>
            <div class="we2-ops__list" data-soul-beliefs-list></div>
          </div>
        </div>

        <div class="we2-tcard">
          <div class="we2-tcard__head">
            <span class="we2-tcard__title">长期记忆直管 · LONG-TERM MEMORIES</span>
          </div>
          <form class="we2-ops__form-row" data-soul-mem-form>
            <input class="we2-input" type="text" data-soul-mem-input placeholder="直接写入一条长期记忆…">
            <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">写入记忆</button>
          </form>
          <div class="we2-ops__list" data-soul-mem-list></div>
        </div>
      </section>

      <!-- TAB 2: SAG -->
      <section class="we2-ops__block" data-brain-pane="sag" hidden>
        <div class="we2-tcard" data-tone="ueg">
          <div class="we2-tcard__head">
            <span class="we2-tcard__title">SAG 混合向量图谱与本地知识源 · BGE-512D</span>
            <span class="we2-tag" data-state="live" data-sag-bge-badge>INIT</span>
          </div>
          <div class="we2-ops__item-meta" data-sag-meta>—</div>
          <div class="we2-keys" data-sag-entities></div>
        </div>

        <div class="we2-ops__grid-2">
          <!-- Folder Mounts & SHA-256 Sync -->
          <div class="we2-tcard">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">知识文件夹挂载 · FOLDER MOUNTS</span>
              <div class="we2-ops__item-actions">
                <button type="button" class="we2-key we2-moss-key-sm" data-sag-sync-all>全部同步</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-tone="focus" data-sag-reindex>BGE 重建索引</button>
              </div>
            </div>
            <form class="we2-ops__form-row" data-sag-folder-form>
              <input class="we2-input" type="text" data-sag-folder-input placeholder="输入本地目录路径 (如 F:\\moss\\.agents\\wiki)" required>
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">挂载同步</button>
            </form>
            <form class="we2-ops__form-row" data-sag-url-form>
              <input class="we2-input" type="url" data-sag-url-input placeholder="抓取网页 URL 入库 SAG (https://...)" required>
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="focus">网页剪藏</button>
            </form>
            <div class="we2-ops__item-meta we2-ops__empty-hide" data-sag-sources-status></div>
            <div class="we2-ops__list" data-sag-folders-list></div>
            <div class="we2-section" style="margin-top:6px;"><span class="we2-section__title"><b>高频实体权重分布</b><span>TOP ENTITY DEGREE</span></span><span class="we2-section__rule"></span></div>
            <canvas class="we2-sag-chart" data-sag-chart height="136"></canvas>
          </div>

          <!-- Search / Ingest / Invalidate -->
          <div class="we2-tcard">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">混合超边检索与事件管理 · QUERY / INGEST</span>
            </div>
            <form class="we2-ops__form-row" data-sag-search-form>
              <input class="we2-input" type="search" data-sag-search-input placeholder="输入检索关键词或实体名…" required>
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="focus">检索</button>
            </form>
            <label class="we2-ops__item-meta" style="display:inline-flex;align-items:center;gap:6px;">
              <input type="checkbox" data-sag-include-stale> 包含已废止历史事件
            </label>
            <pre class="we2-tcard__pre" data-sag-search-result style="max-height:140px;overflow:auto;">暂无检索结果</pre>

            <form class="we2-ops__block" data-sag-ingest-form>
              <input class="we2-input" type="text" data-sag-title placeholder="事件标题 (或下方填本地文件路径)">
              <textarea class="we2-textarea" rows="2" data-sag-content placeholder="知识正文内容…"></textarea>
              <div class="we2-ops__form-row">
                <input class="we2-input" type="text" data-sag-file placeholder="或直接导入单文件绝对路径…">
                <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">入库 SAG</button>
              </div>
              <div class="we2-ops__item-meta" data-sag-ingest-msg></div>
            </form>

            <form class="we2-ops__form-row" data-sag-inv-form>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
                <input class="we2-input" type="number" min="1" data-sag-inv-id placeholder="废止事件 ID">
                <input class="we2-input" type="number" min="1" data-sag-inv-by placeholder="替代事件 ID (可选)">
              </div>
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="alert">标记废止</button>
            </form>
            <div class="we2-ops__item-meta" data-sag-inv-msg></div>
          </div>
        </div>
      </section>

      <!-- TAB 3: RSI & EMOTION -->
      <section class="we2-ops__block" data-brain-pane="rsi" hidden>
        <div class="we2-tcard" data-tone="ueg">
          <div class="we2-tcard__head">
            <span class="we2-tcard__title">情感共鸣波形与 5 谱系分布 · AFFECTIVE TIMELINE</span>
            <div class="we2-ops__item-actions">
              <span class="we2-ops__item-meta" data-emo-hover>悬停波形查看单轮情绪</span>
              <span class="we2-tag" data-state="live" data-emo-meta>INIT</span>
            </div>
          </div>
          <canvas data-emo-canvas height="122" style="width:100%;height:122px;display:block;border:1px solid var(--we2-line-2);"></canvas>
          <div class="we2-keys" data-emo-summary></div>
        </div>

        <div class="we2-ops__grid-2">
          <div class="we2-ops__block">
            <div class="we2-tcard">
              <div class="we2-tcard__head">
                <span class="we2-tcard__title">RSI 经验规则库 · LESSONS</span>
                <div class="we2-ops__item-actions">
                  <button type="button" class="we2-key we2-moss-key-sm" data-tone="primary" data-rsi-iterate>运行迭代 ITERATE</button>
                  <button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" data-rsi-eval>DPO 评测 EVAL</button>
                </div>
              </div>
              <div class="we2-ops__item-meta" data-rsi-status>—</div>
              <div class="we2-ops__list" data-rsi-list></div>
            </div>

            <div class="we2-tcard" data-tone="ok">
              <div class="we2-tcard__head">
                <span class="we2-tcard__title">550W 起飞前就绪矩阵 · PRE-FLIGHT READINESS</span>
                <div class="we2-ops__item-actions">
                  <span class="we2-tag" data-state="ok" data-readiness-badge>7/7 READY</span>
                  <button type="button" class="we2-key we2-moss-key-xs" data-readiness-refresh>刷新自检</button>
                </div>
              </div>
              <div class="we2-readiness-grid" data-readiness-grid></div>
            </div>
          </div>

          <div class="we2-tcard">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">反思周期与模型健康度 · CYCLES &amp; HEALTH</span>
            </div>
            <div class="we2-ops__list" data-rsi-cycles></div>
            <div class="we2-section" style="margin-top:6px;"><span class="we2-section__title"><b>模型链路健康</b><span>PROVIDER HEALTH</span></span><span class="we2-section__rule"></span></div>
            <div class="we2-ops__list" data-rsi-providers></div>
          </div>
        </div>
      </section>

      <!-- TAB 4: V11 AUTONOMY -->
      <section class="we2-ops__block" data-brain-pane="autonomy" hidden>
        <div class="we2-ops__grid-2">
          <!-- Hermes Bridge & Proposals -->
          <div class="we2-tcard" data-tone="ueg">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">Hermes 桥接与技能提案 · HERMES BRIDGE</span>
              <div class="we2-ops__item-actions">
                <button type="button" class="we2-key we2-moss-key-sm" data-hermes-probe>探测 PROBE</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-hermes-sync>镜像同步 SYNC</button>
              </div>
            </div>
            <form class="we2-ops__block" data-hermes-form>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
                <input class="we2-input" type="url" data-hermes-url placeholder="http://127.0.0.1:8642">
                <input class="we2-input" type="text" data-hermes-model placeholder="hermes-agent">
              </div>
              <div style="display:grid;grid-template-columns:1fr auto;gap:6px;align-items:center;">
                <input class="we2-input" type="password" data-hermes-key autocomplete="new-password" placeholder="写入新 API Key（留空保持不变）">
                <span class="we2-tag" data-state="idle" data-hermes-key-flag>KEY UNSET</span>
              </div>
              <div class="we2-keys">
                <label class="we2-toggle-pill we2-toggle-pill--sm"><input type="checkbox" data-hermes-enabled><span>启用 Hermes Bridge</span></label>
                <label class="we2-toggle-pill we2-toggle-pill--sm"><input type="checkbox" data-hermes-approval checked><span>写入需人工审批</span></label>
                <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">保存 Hermes</button>
              </div>
            </form>
            <div class="we2-ops__item-meta we2-ops__empty-hide" data-hermes-status></div>
            <div class="we2-ops__list" data-hermes-proposals></div>
          </div>

          <!-- Screen Companion & Heartbeat Rules -->
          <div class="we2-ops__block">
            <div class="we2-tcard">
              <div class="we2-tcard__head">
                <span class="we2-tcard__title">屏幕伴侣 · SCREEN COMPANION</span>
                <span class="we2-tag" data-state="idle" data-screen-badge>OFF</span>
              </div>
              <form class="we2-ops__block" data-screen-form>
                <textarea class="we2-textarea" rows="2" data-screen-blocked placeholder="隐私屏蔽应用/窗口关键词（每行一个）"></textarea>
                <div class="we2-keys" style="align-items:center;">
                  <input class="we2-input" type="number" min="200" max="1200" data-screen-maxchars value="680" title="最大提取字符数" style="width:92px;">
                  <label class="we2-toggle-pill we2-toggle-pill--sm"><input type="checkbox" data-screen-enabled><span>启用看屏伴侣</span></label>
                  <label class="we2-toggle-pill we2-toggle-pill--sm"><input type="checkbox" data-screen-remote><span>允许远程捕获</span></label>
                  <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">保存</button>
                </div>
              </form>
              <div class="we2-ops__item-meta we2-ops__empty-hide" data-screen-status></div>
            </div>

            <div class="we2-tcard">
              <div class="we2-tcard__head">
                <span class="we2-tcard__title">心跳调度规则 · HEARTBEAT RULES</span>
              </div>
              <form class="we2-ops__form-row" data-hb-form>
                <div style="display:grid;grid-template-columns:1fr 164px 112px;gap:6px;">
                  <input class="we2-input" type="text" data-hb-name placeholder="规则名称" required>
                  <select class="we2-select" data-hb-kind>
                    ${HEARTBEAT_KINDS.map((k) => `<option value="${k.id}">${k.label}</option>`).join('')}
                  </select>
                  <input class="we2-input" type="text" data-hb-sched value="daily:08:30" placeholder="daily:08:30" required>
                </div>
                <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">添加规则</button>
              </form>
              <div class="we2-ops__list" data-hb-list></div>
            </div>
          </div>
        </div>

        <!-- Proactive Pulse & Digest -->
        <div class="we2-tcard" data-tone="signal">
          <div class="we2-tcard__head">
            <span class="we2-tcard__title">主动感知脉冲与按类屏蔽 · PROACTIVE PULSE &amp; BANDIT</span>
            <div class="we2-ops__item-actions">
              <button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" data-pulse-brief>生成态势简报</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-pulse-digest-deliver>投递摘要</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-pulse-digest-clear>清空摘要</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-pulse-bandit-reset>重置 Bandit</button>
            </div>
          </div>
          <form class="we2-ops__block" data-pulse-cfg-form>
            <div class="we2-keys" style="align-items:center;">
              <label class="we2-toggle-pill we2-toggle-pill--sm"><input type="checkbox" data-pulse-enabled><span>启用主动脉搏</span></label>
              <label class="we2-toggle-pill we2-toggle-pill--sm"><input type="checkbox" data-pulse-dnd><span>静默护航 DND</span></label>
              <label class="we2-toggle-pill we2-toggle-pill--sm"><input type="checkbox" data-pulse-autoquiet><span>夜间自动静默</span></label>
              <label class="we2-toggle-pill we2-toggle-pill--sm"><input type="checkbox" data-pulse-bypass><span>严重告警穿透静默</span></label>
              <span class="we2-ops__item-meta">安静时段</span>
              <input class="we2-input" type="number" min="0" max="23" data-pulse-qstart value="23" style="width:58px;">
              <span class="we2-ops__item-meta">~</span>
              <input class="we2-input" type="number" min="0" max="23" data-pulse-qend value="7" style="width:58px;">
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">保存 Pulse</button>
            </div>
            <div class="we2-pulse-shields">
              <span class="we2-ops__item-meta">按类别屏蔽告警：</span>
              ${PULSE_SHIELD_KINDS.map((sk) => `<label class="we2-toggle-pill we2-toggle-pill--xs"><input type="checkbox" data-pulse-mute="${sk.id}"><span>${sk.label}</span></label>`).join('')}
            </div>
          </form>
          <div class="we2-ops__item-meta" data-pulse-bandit>BANDIT: —</div>
          <div class="we2-ops__item-text" data-pulse-brief-box hidden></div>
          <div class="we2-ops__list we2-brain-scroll-list" data-pulse-alerts></div>
        </div>

        <!-- Jobs / Watchers / Routines / Skills -->
        <div class="we2-ops__grid-2">
          <div class="we2-tcard">
            <div class="we2-tcard__head"><span class="we2-tcard__title">后台任务 &amp; 文件监听 · JOBS / WATCHERS</span></div>
            <form class="we2-ops__form-row" data-job-form>
              <div style="display:grid;grid-template-columns:154px 1fr;gap:6px;">
                <select class="we2-select" data-job-kind>
                  <option value="web_research">联网深研 · WEB</option>
                  <option value="folder_digest">目录摘要 · DIR</option>
                </select>
                <input class="we2-input" type="text" data-job-target placeholder="研究主题或目录路径…" required>
              </div>
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">派发</button>
            </form>
            <div class="we2-ops__list" data-jobs-list></div>
            <form class="we2-ops__form-row" data-watcher-form>
              <div style="display:grid;grid-template-columns:96px 1fr 96px;gap:6px;">
                <input class="we2-input" type="text" data-watcher-name placeholder="守望名称" required>
                <input class="we2-input" type="text" data-watcher-path placeholder="监听文件或目录路径" required>
                <input class="we2-input" type="text" data-watcher-pat placeholder="匹配正则" required>
              </div>
              <button type="submit" class="we2-key we2-moss-key-sm">加监听</button>
            </form>
            <div class="we2-ops__list" data-watchers-list></div>
          </div>

          <div class="we2-tcard">
            <div class="we2-tcard__head"><span class="we2-tcard__title">例行任务 &amp; 技能库 · ROUTINES / SKILLS</span></div>
            <form class="we2-ops__form-row" data-routine-form>
              <div style="display:grid;grid-template-columns:1fr 104px 1fr;gap:6px;">
                <input class="we2-input" type="text" data-routine-name placeholder="例行名" required>
                <input class="we2-input" type="text" data-routine-sched placeholder="daily:09:00" required>
                <input class="we2-input" type="text" data-routine-payload placeholder="指令内容" required>
              </div>
              <button type="submit" class="we2-key we2-moss-key-sm">建例行</button>
            </form>
            <div class="we2-ops__list" data-routines-list></div>
            <form class="we2-ops__form-row" data-skill-form>
              <div style="display:grid;grid-template-columns:124px 1fr;gap:6px;">
                <input class="we2-input" type="text" data-skill-name placeholder="新技能名称" required>
                <input class="we2-input" type="text" data-skill-prompt placeholder="点击技能时执行的一句话指令…" required>
              </div>
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">存技能</button>
            </form>
            <div class="we2-ops__list" data-skills-list></div>
          </div>
        </div>
      </section>

      <!-- TAB 5: IOT & MCP -->
      <section class="we2-ops__block" data-brain-pane="iot" hidden>
        <div class="we2-ops__grid-2">
          <!-- Home Assistant Config & Entities -->
          <div class="we2-tcard" data-tone="ueg">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">Home Assistant 智能家居 · HA BRIDGE</span>
              <div class="we2-ops__item-actions">
                <button type="button" class="we2-key we2-moss-key-sm" data-ha-refresh>刷新设备</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" data-ha-discover>发现 HA MCP</button>
              </div>
            </div>
            <form class="we2-ops__block" data-ha-form>
              <div style="display:grid;grid-template-columns:1fr 182px;gap:6px;">
                <input class="we2-input" type="url" data-ha-url placeholder="http://homeassistant.local:8123">
                <select class="we2-select" data-ha-mode>
                  <option value="dry_run">演练 · dry_run</option>
                  <option value="live">实机 · live</option>
                </select>
              </div>
              <div style="display:grid;grid-template-columns:1fr auto;gap:6px;align-items:center;">
                <input class="we2-input" type="password" data-ha-token autocomplete="new-password" placeholder="写入 HA Long-Lived Token（留空保持不变）">
                <span class="we2-tag" data-state="idle" data-ha-token-flag>TOKEN UNSET</span>
              </div>
              <div class="we2-keys">
                <label class="we2-toggle-pill we2-toggle-pill--sm"><input type="checkbox" data-ha-enabled><span>启用 Home Assistant 实机联动</span></label>
                <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">保存 HA 配置</button>
              </div>
            </form>
            <div class="we2-ops__item-meta we2-ops__empty-hide" data-ha-msg></div>
            <div class="we2-ha-grid" data-ha-entities></div>
          </div>

          <!-- Physical 550W Hardware Control & 2-Axis Gimbal Radar -->
          <div class="we2-tcard" data-tone="ok">
            <div class="we2-tcard__head">
              <span class="we2-tcard__title">实体 550W 硬件与双轴云台 · PHYSICAL HARDWARE</span>
              <span class="we2-tag" data-state="live" data-hw-stream-tag>SSE READY</span>
            </div>
            <div class="we2-ops__item-meta" data-hw-status>等待硬件帧…</div>
            <div class="we2-hw-sensor-grid" data-hw-sensor-grid>
              <div class="we2-hw-sensor"><span>人员感知</span><strong data-hw-sen-pres>未知</strong></div>
              <div class="we2-hw-sensor"><span>TOF 测距</span><strong data-hw-sen-dist>-- cm</strong></div>
              <div class="we2-hw-sensor"><span>环境照度</span><strong data-hw-sen-lux>-- lux</strong></div>
              <div class="we2-hw-sensor"><span>机身温度</span><strong data-hw-sen-temp>-- °C</strong></div>
            </div>
            <div class="we2-hw-btn-row">
              <span class="we2-label">灯态 LED</span>
              <div class="we2-keys">
                ${HW_MODES.map((m) => `<button type="button" class="we2-key we2-moss-key-xs" data-hw-mode="${m.id}">${m.label}</button>`).join('')}
              </div>
            </div>
            <div class="we2-hw-btn-row">
              <span class="we2-label">动作 GESTURE</span>
              <div class="we2-keys">
                ${HW_GESTURES.map((g) => `<button type="button" class="we2-key we2-moss-key-xs" data-tone="ueg" data-hw-gesture="${g.id}">${g.label}</button>`).join('')}
              </div>
            </div>
            <div class="we2-hw-gimbal-wrap">
              <canvas class="we2-hw-gimbal" data-hw-gimbal height="156" title="拖拽或点击靶盘直接控制 550W 云台方位角与俯仰角"></canvas>
              <form class="we2-hw-servo-sliders" data-hw-servo-form>
                <label class="we2-hw-slider-row">
                  <span>YAW 方位角</span>
                  <input class="we2-range" type="range" min="-90" max="90" step="1" value="0" data-hw-yaw>
                  <strong data-hw-yaw-val>0°</strong>
                </label>
                <label class="we2-hw-slider-row">
                  <span>PITCH 俯仰角</span>
                  <input class="we2-range" type="range" min="-45" max="45" step="1" value="0" data-hw-pitch>
                  <strong data-hw-pitch-val>0°</strong>
                </label>
                <div class="we2-keys">
                  <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">下发云台目标</button>
                  <button type="button" class="we2-key we2-moss-key-sm" data-hw-center>归零 (0°, 0°)</button>
                </div>
              </form>
            </div>
          </div>
        </div>

        <!-- MCP Servers CRUD + Test -->
        <div class="we2-tcard">
          <div class="we2-tcard__head">
            <span class="we2-tcard__title">MCP 工具服务器管理 · MCP SERVERS CRUD</span>
            <button type="button" class="we2-key we2-moss-key-sm" data-mcp-refresh>刷新列表</button>
          </div>
          <form class="we2-ops__block" data-mcp-form>
            <div style="display:grid;grid-template-columns:140px 160px 1fr;gap:6px;">
              <input class="we2-input" type="text" data-mcp-name placeholder="服务别名 (如 clock)" required>
              <select class="we2-select" data-mcp-transport>
                <option value="stdio">STDIO · 本地进程</option>
                <option value="streamable_http">HTTP · 远程流式</option>
              </select>
              <input class="we2-input" type="text" data-mcp-endpoint placeholder="命令 (python) 或 URL (https://...)" required>
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr auto;gap:6px;">
              <input class="we2-input" type="text" data-mcp-args placeholder='参数 JSON 数组 (可选, 如 ["script.py"])'>
              <input class="we2-input" type="text" data-mcp-tools placeholder='工具白名单 JSON (如 {"get_time":"查时间"})' required>
              <button type="submit" class="we2-key we2-moss-key-sm" data-tone="primary">保存 MCP</button>
            </div>
          </form>
          <div class="we2-ops__item-meta we2-ops__empty-hide" data-mcp-msg></div>
          <div class="we2-ops__list" data-mcp-list></div>
        </div>
      </section>
    </div>
  `;
}
