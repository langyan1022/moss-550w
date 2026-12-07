/**
 * WE2 Admin Workbench & Extended Domain API Operations.
 *
 * Extracted from fui-we2/js/api.js: Soul, RSI, Emotion Timeline, Consolidation,
 * SAG Sources/Folders, Hermes Bridge, Screen Companion, Heartbeat, Proactive Pulse,
 * Jobs/Watchers/Routines/Skills, Console Settings, User Prefs, Auth Users/Config,
 * IoT/Home Assistant/Hardware, MCP Servers, Cities, and Web Push.
 */
import { SIM_CITIES } from './api-sim-fixtures.js';

export const C_ALLOWED_PREF_KEYS = new Set([
  'badge', 'city_id', 'city_manual', 'spectrum', 'oled_palette',
  'rail_layout', 'comms_drawer', 'meeting_mute', 'locale',
  'personality_id', 'tts_enabled', 'hud_auto', 'last_chat_id',
  'show_opening', 'show_cloud_counts',
]);

export function createWe2AdminOps({
  apiJson,
  buildQuerySuffix,
  isCsRole,
  requireCsGuard,
  isSimulated,
  getAuth,
  getState,
  getSimHw,
  nextSimSeq,
  getSimSagEvents,
  setSimSagEvents,
  fetchBrainOverview,
  visionToSag,
}) {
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

  /* ── Brain / Soul / RSI / SAG Sources / v11 Autonomy / Proactive ── */
  async function getSoul() {
    requireCsGuard('查看 Soul 人格与信念');
    if (isSimulated()) return { profile: [...simSoul.profile], beliefs: [...simSoul.beliefs] };
    return apiJson('/api/soul');
  }

  async function saveSoulProfile(profile = {}) {
    requireCsGuard('保存 Soul 用户画像');
    if (isSimulated()) {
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
    if (isSimulated()) {
      simSoul.profile = simSoul.profile.filter((p) => p.key !== k);
      return { removed: true, soul: { ...simSoul } };
    }
    const enc = encodeURIComponent(k);
    return apiJson(`/api/soul/profile/${enc}`, { method: 'DELETE' });
  }

  async function addSoulBelief(belief = {}) {
    requireCsGuard('写入 Soul 信念规则');
    if (isSimulated()) {
      const id = nextSimSeq();
      const item = { id, key: belief.key || `belief-${id}`, scope: belief.scope || 'habit', statement: String(belief.statement || ''), confidence: 0.88, status: 'active' };
      simSoul.beliefs = [item, ...simSoul.beliefs];
      return { belief: item, soul: { ...simSoul } };
    }
    return apiJson('/api/soul/beliefs', { method: 'POST', body: JSON.stringify(belief) });
  }

  async function deleteSoulBelief(id) {
    requireCsGuard('删除 Soul 信念规则');
    if (isSimulated()) {
      simSoul.beliefs = simSoul.beliefs.filter((b) => String(b.id) !== String(id));
      return { removed: true, soul: { ...simSoul } };
    }
    const bid = encodeURIComponent(String(id));
    return apiJson(`/api/soul/beliefs/${bid}`, { method: 'DELETE' });
  }

  async function distillSoul() {
    requireCsGuard('蒸馏 Soul 记忆');
    if (isSimulated()) return { consolidation: { ok: true, profile_added: 0, episodes_added: 1 }, soul: { ...simSoul } };
    return apiJson('/api/soul/distill', { method: 'POST', body: '{}' });
  }

  async function exportSoul() {
    requireCsGuard('导出 Soul Markdown');
    if (isSimulated()) {
      const md = `# SOUL.md\n\n- 550W Quantum Console (SIM)\n\n# BELIEFS.md\n\n${simSoul.beliefs.map((b) => `- ${b.statement}`).join('\n')}`;
      return { files: { 'SOUL.md': md }, combined_markdown: md };
    }
    return apiJson('/api/soul/export');
  }

  async function getRsiLessons() {
    requireCsGuard('查看 RSI 经验规则');
    if (isSimulated()) {
      return { active_count: simRsiLessons.length, retired_count: 0, dpo_export_count: 6, lessons: [...simRsiLessons], recent_cycles: [{ id: 12, trigger: 'manual', eval_pass_rate: 1.0, lessons_added: 1, lessons_merged: 0, lessons_retired: 0, summary: '演练基线全绿' }] };
    }
    return apiJson('/api/rsi');
  }

  async function deleteRsiLesson(id) {
    requireCsGuard('退役 RSI 经验规则');
    if (isSimulated()) {
      simRsiLessons = simRsiLessons.filter((l) => String(l.id) !== String(id));
      return { retired: id, status: { active_count: simRsiLessons.length, lessons: [...simRsiLessons] } };
    }
    const lid = encodeURIComponent(String(id));
    return apiJson(`/api/rsi/lessons/${lid}`, { method: 'DELETE' });
  }

  async function runRsiIterate() {
    requireCsGuard('执行 RSI 反思迭代');
    if (isSimulated()) return { cycle: { id: 13, summary: '模拟 RSI 复盘完成 · 0 冲突' }, status: { active_count: simRsiLessons.length } };
    return apiJson('/api/rsi/iterate', { method: 'POST', body: '{}' });
  }

  async function runRsiEval() {
    requireCsGuard('执行 RSI 离线评测');
    if (isSimulated()) return { eval: { pass_rate: 1.0, total: 12, passed: 12 }, status: { active_count: simRsiLessons.length } };
    return apiJson('/api/rsi/eval', { method: 'POST', body: '{}' });
  }

  async function getEmotionTimeline(daysOrLimit = 24) {
    requireCsGuard('查看情感共鸣时间轴');
    const limit = Math.max(1, Math.min(60, Number(daysOrLimit) || 24));
    if (isSimulated()) {
      return {
        owner_code: getAuth().code || 'MOSS',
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
    if (isSimulated()) return { consolidation: { ok: true, summary: '离线演练固化完成' } };
    return apiJson('/api/brain/consolidate', { method: 'POST', body: JSON.stringify({ llm_distill: Boolean(opts?.llm_distill) }) });
  }

  async function sleepDistillBrain(opts = {}) {
    requireCsGuard('配置或执行休眠蒸馏');
    if (isSimulated()) {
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
    if (isSimulated()) {
      return { folders: [...simSagFolders], event_count: getSimSagEvents().length, watcher: { active: false, watched_count: simSagFolders.length } };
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
    if (isSimulated()) {
      const folder = { id: nextSimSeq(), ...payload, file_count: 0, last_synced_at: new Date().toISOString() };
      simSagFolders = [...simSagFolders, folder];
      return { ok: true, folder, folders: [...simSagFolders] };
    }
    return apiJson('/api/brain/sag/folders', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function deleteSagFolder(id) {
    requireCsGuard('移除 SAG 知识目录');
    if (isSimulated()) {
      simSagFolders = simSagFolders.filter((f) => String(f.id) !== String(id));
      return { removed: true, folders: [...simSagFolders] };
    }
    const fid = encodeURIComponent(String(id));
    return apiJson(`/api/brain/sag/folders/${fid}`, { method: 'DELETE' });
  }

  async function syncSagFolder(id) {
    requireCsGuard('同步 SAG 知识目录');
    if (isSimulated()) return { ok: true, folder_id: id, synced_files: 4 };
    const fid = encodeURIComponent(String(id));
    return apiJson(`/api/brain/sag/folders/${fid}/sync`, { method: 'POST', body: '{}' });
  }

  async function syncAllSagFolders() {
    requireCsGuard('全量同步 SAG 知识目录');
    if (isSimulated()) return { ok: true, folders_synced: simSagFolders.length };
    return apiJson('/api/brain/sag/folders/sync-all', { method: 'POST', body: '{}' });
  }

  async function clipSagUrl(urlOrPayload, title = '') {
    requireCsGuard('剪藏网页至 SAG');
    const payload = typeof urlOrPayload === 'object' && urlOrPayload !== null
      ? { url: String(urlOrPayload.url || ''), title: String(urlOrPayload.title || '') }
      : { url: String(urlOrPayload || ''), title: String(title || '') };
    if (isSimulated()) {
      const ev = { id: nextSimSeq(), title: payload.title || payload.url, content: `模拟剪藏网页：${payload.url}`, source: 'web', created_at: new Date().toISOString() };
      setSimSagEvents([ev, ...getSimSagEvents()]);
      return { ok: true, event: ev };
    }
    return apiJson('/api/brain/sag/clip-url', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function reindexSag(limit = 500) {
    requireCsGuard('重建 SAG 神经向量索引');
    if (isSimulated()) return { ok: true, reindexed: getSimSagEvents().length, dim: 512 };
    return apiJson('/api/brain/sag/reindex', { method: 'POST', body: JSON.stringify({ limit: Number(limit) || 500 }) });
  }

  async function invalidateSag(eventIdOrPayload) {
    requireCsGuard('废止 SAG 知识条目');
    const payload = typeof eventIdOrPayload === 'object' && eventIdOrPayload !== null
      ? eventIdOrPayload
      : { event_id: Number(eventIdOrPayload) };
    if (isSimulated()) {
      const remaining = getSimSagEvents().filter((e) => String(e.id) !== String(payload.event_id));
      setSimSagEvents(remaining);
      return { invalidated: true, sag: { event_count: remaining.length } };
    }
    return apiJson('/api/sag/invalidate', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function getHermesBridge() {
    requireCsGuard('查看 Hermes Bridge');
    if (isSimulated()) return { ...simHermesBridge };
    return apiJson('/api/brain/hermes-bridge');
  }

  async function saveHermesBridge(cfg = {}) {
    requireCsGuard('保存 Hermes Bridge 配置');
    if (isSimulated()) {
      simHermesBridge = { ...simHermesBridge, ...cfg, has_api_key: Boolean(cfg.api_key || simHermesBridge.has_api_key) };
      delete simHermesBridge.api_key;
      return { ...simHermesBridge };
    }
    return apiJson('/api/brain/hermes-bridge/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function testHermesBridge() {
    requireCsGuard('探测 Hermes Bridge');
    if (isSimulated()) return { ok: true, latency_ms: 24, detail: 'Hermes Bridge 演练探针正常' };
    return apiJson('/api/brain/hermes-bridge/probe', { method: 'POST', body: '{}' });
  }

  async function getHermesProposals() {
    const data = await getHermesBridge();
    return { proposals: data?.pending_proposals || [], ...data };
  }

  async function decideHermesProposal(id, action = 'approve') {
    requireCsGuard('审批 Hermes 技能提案');
    const act = action === 'reject' ? 'reject' : 'approve';
    if (isSimulated()) {
      simHermesBridge.pending_proposals = simHermesBridge.pending_proposals.filter((p) => String(p.id) !== String(id));
      return { ok: true, pending_proposals: [...simHermesBridge.pending_proposals] };
    }
    const pid = encodeURIComponent(String(id));
    return apiJson(`/api/brain/hermes-bridge/proposals/${pid}/${act}`, { method: 'POST', body: '{}' });
  }

  async function getScreenCompanion() {
    requireCsGuard('查看屏幕伴随配置');
    if (isSimulated()) return { ok: true, ...simScreenCompanion };
    return apiJson('/api/brain/screen-companion');
  }

  async function saveScreenCompanion(cfg = {}) {
    requireCsGuard('保存屏幕伴随配置');
    if (isSimulated()) {
      simScreenCompanion = { ...simScreenCompanion, ...cfg };
      return { ok: true, ...simScreenCompanion };
    }
    return apiJson('/api/brain/screen-companion/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function tickScreenCompanion(payload = null) {
    requireCsGuard('触发屏幕伴随采样');
    if (payload?.image) return visionToSag(payload);
    if (isSimulated()) return { ok: true, ticked_at: new Date().toISOString(), ...simScreenCompanion };
    return apiJson('/api/brain/screen-companion');
  }

  async function getHeartbeat() {
    requireCsGuard('查看心跳规则');
    if (isSimulated()) return { ok: true, rules: [...simHeartbeatRules] };
    return apiJson('/api/brain/heartbeat');
  }

  async function saveHeartbeat(cfg = {}) {
    requireCsGuard('保存心跳规则');
    if (cfg?.delete_id != null) {
      if (isSimulated()) {
        simHeartbeatRules = simHeartbeatRules.filter((r) => String(r.id) !== String(cfg.delete_id));
        return { ok: true, rules: [...simHeartbeatRules] };
      }
      const rid = encodeURIComponent(String(cfg.delete_id));
      return apiJson(`/api/brain/heartbeat/rules/${rid}`, { method: 'DELETE' });
    }
    if (isSimulated()) {
      if (cfg.id != null) {
        simHeartbeatRules = simHeartbeatRules.map((r) => (String(r.id) === String(cfg.id) ? { ...r, ...cfg } : r));
        const rule = simHeartbeatRules.find((r) => String(r.id) === String(cfg.id));
        return { ok: true, rule, rules: [...simHeartbeatRules] };
      }
      const id = nextSimSeq();
      const rule = { id, slug: cfg.slug || `rule-${id}`, name: cfg.name || '新规则', kind: cfg.kind || 'morning_briefing', schedule_expr: cfg.schedule_expr || 'daily:08:30', enabled: true };
      simHeartbeatRules = [...simHeartbeatRules, rule];
      return { ok: true, rule, rules: [...simHeartbeatRules] };
    }
    return apiJson('/api/brain/heartbeat/rules', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function runHeartbeat(ruleId = null, opts = { dry_run: true }) {
    requireCsGuard('执行心跳规则');
    if (isSimulated()) return { ok: true, triggered: true, simulated: true };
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
    if (isSimulated()) return { alerts: [...simProactiveAlerts], config: { ...simProactiveCfg } };
    const ov = await fetchBrainOverview();
    return { alerts: ov?.pulse?.alerts || [], pulse: ov?.pulse || {} };
  }

  async function ackProactiveAlert(id, accepted = true) {
    requireCsGuard('确认主动脉冲告警');
    if (isSimulated()) {
      simProactiveAlerts = simProactiveAlerts.filter((a) => String(a.id) !== String(id));
      return { dismissed: true, accepted: Boolean(accepted) };
    }
    const aid = encodeURIComponent(String(id));
    return apiJson(`/api/proactive/alerts/${aid}/dismiss`, { method: 'POST', body: JSON.stringify({ accepted: Boolean(accepted) }) });
  }

  async function getProactiveConfig() {
    requireCsGuard('查看主动脉冲配置');
    if (isSimulated()) return { config: { ...simProactiveCfg } };
    const ov = await fetchBrainOverview();
    return { config: ov?.pulse?.config || {}, pulse: ov?.pulse || {} };
  }

  async function saveProactiveConfig(cfg = {}) {
    requireCsGuard('保存主动脉冲配置');
    if (isSimulated()) {
      simProactiveCfg = { ...simProactiveCfg, ...cfg };
      return { config: { ...simProactiveCfg } };
    }
    return apiJson('/api/proactive/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function runProactiveBriefing() {
    requireCsGuard('生成主动态势简报');
    if (isSimulated()) {
      const hw = getSimHw();
      return { title: '550W 态势简报 (SIM)', summary: `CPU ${Math.round(hw.cpu)}% · 显存 ${Math.round(hw.vramUsedMib)}/${hw.vramTotalMib} MiB · SAG ${getSimSagEvents().length} 条`, simulated: true };
    }
    return apiJson('/api/proactive/briefing', { method: 'POST', body: '{}' });
  }

  async function resetProactiveBandit(kind = null) {
    requireCsGuard('重置脉冲 Bandit 策略');
    if (isSimulated()) return { reset_count: 1, kind };
    return apiJson('/api/proactive/bandit/reset', { method: 'POST', body: JSON.stringify(kind ? { kind } : {}) });
  }

  async function flushProactiveDigest(deliver = true) {
    requireCsGuard('立即投递静默期摘要');
    if (isSimulated()) return { flushed_count: 0, alert: null };
    return apiJson('/api/proactive/digest/flush', { method: 'POST', body: JSON.stringify({ deliver: Boolean(deliver) }) });
  }

  async function getJobs() {
    requireCsGuard('查看后台作业');
    if (isSimulated()) return { jobs: [...simJobs] };
    return apiJson('/api/jobs');
  }

  async function getWatchers() {
    requireCsGuard('查看文件守望');
    if (isSimulated()) return { watchers: [...simWatchers] };
    return apiJson('/api/watchers');
  }

  async function getRoutines() {
    requireCsGuard('查看例行任务');
    if (isSimulated()) return { routines: [...simRoutines] };
    return apiJson('/api/routines');
  }

  async function getSkills() {
    requireCsGuard('查看技能库');
    if (isSimulated()) return { skills: [...simSkills] };
    return apiJson('/api/skills');
  }

  /* ── Settings / IoT / HA / Hardware / MCP / Auth Users / Geo / Push ── */
  async function getConsoleSettings() {
    requireCsGuard('读取系统服务商与曲库设置');
    if (isSimulated()) {
      return {
        providers: simConsoleProviders.map((p) => ({ ...p })),
        selected: getState().model_id || 'deepseek',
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
    if (isSimulated()) {
      if (isLibrary) {
        if (payload.action === 'add' && payload.path) {
          simLibrarySources = [...simLibrarySources, { id: `library-${nextSimSeq()}`, label: payload.label || '目录', kind: payload.kind || 'local', path: payload.path, state: 'new', count: 0 }];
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
      return { providers: [...simConsoleProviders], selected: getState().model_id };
    }
    if (isLibrary) {
      return apiJson('/api/console-settings/library', { method: 'POST', body: JSON.stringify(payload) });
    }
    return apiJson('/api/console-settings/providers', { method: 'POST', body: JSON.stringify(payload) });
  }

  async function getUserPrefs() {
    const auth = getAuth();
    if (isSimulated()) {
      return { code: auth.code || 'MOSS', role: auth.role || 'CS', is_admin: isCsRole(), prefs: { ...simUserPrefs } };
    }
    if (!auth.authorized) return { prefs: {} };
    return apiJson('/api/console-settings/prefs');
  }

  async function saveUserPrefs(prefs = {}) {
    const auth = getAuth();
    const raw = prefs?.prefs && typeof prefs.prefs === 'object' ? prefs.prefs : prefs;
    const patch = {};
    for (const [k, v] of Object.entries(raw || {})) {
      if (isCsRole() || C_ALLOWED_PREF_KEYS.has(k)) patch[k] = v;
    }
    if (!Object.keys(patch).length) return { prefs: { ...simUserPrefs }, skipped: true };
    if (isSimulated()) {
      simUserPrefs = { ...simUserPrefs, ...patch };
      return { code: auth.code || 'MOSS', role: auth.role || 'CS', is_admin: isCsRole(), prefs: { ...simUserPrefs } };
    }
    return apiJson('/api/console-settings/prefs', { method: 'POST', body: JSON.stringify(patch) });
  }

  async function getAuthUsers() {
    requireCsGuard('查看操作员授权名单');
    if (isSimulated()) return { users: simAuthUsers.map((u) => ({ ...u })), gate: { ...simAuthCfg } };
    return apiJson('/api/auth/users');
  }

  async function addAuthUser(payload = {}) {
    requireCsGuard('添加或更新操作员授权码');
    const code = String(payload.code || '').trim().toUpperCase();
    if (isSimulated()) {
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
    if (isSimulated()) {
      simAuthUsers = simAuthUsers.filter((u) => u.code !== norm || u.code === 'MOSS');
      return { deleted: norm, users: [...simAuthUsers] };
    }
    const enc = encodeURIComponent(norm);
    return apiJson(`/api/auth/users/${enc}`, { method: 'DELETE' });
  }

  async function getAuthConfig() {
    requireCsGuard('查看访问控制策略');
    if (isSimulated()) return { ...simAuthCfg };
    const data = await apiJson('/api/auth/users');
    return data?.gate || { enabled: true, scope: 'lan' };
  }

  async function saveAuthConfig(cfg = {}) {
    requireCsGuard('修改访问控制策略');
    if (isSimulated()) {
      simAuthCfg = { ...simAuthCfg, ...cfg, has_admin_pass: Boolean(cfg.admin_pass || simAuthCfg.has_admin_pass) };
      delete simAuthCfg.admin_pass;
      return { ...simAuthCfg };
    }
    return apiJson('/api/auth/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function getIotConfig() {
    requireCsGuard('查看 IoT 与硬件配置');
    if (isSimulated()) {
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
    if (isSimulated()) {
      simIotCfg = { ...simIotCfg, ...cfg, ha_token_configured: Boolean(cfg.ha_token || simIotCfg.ha_token_configured) };
      delete simIotCfg.ha_token;
      return { config: { ...simIotCfg } };
    }
    return apiJson('/api/iot/config', { method: 'POST', body: JSON.stringify(cfg) });
  }

  async function discoverHaMcp(mcpUrl = '') {
    requireCsGuard('自动发现 Home Assistant MCP');
    if (isSimulated()) return { ok: true, discovered: [], detail: '演练模式暂无局域网 HA 设备' };
    return apiJson('/api/iot/ha-mcp-discover', { method: 'POST', body: JSON.stringify(mcpUrl ? { mcp_url: mcpUrl } : {}) });
  }

  async function getHaEntities(domain = '') {
    requireCsGuard('查看 Home Assistant 实体');
    if (isSimulated()) {
      const list = domain ? simHaEntities.filter((e) => e.entity_id.startsWith(`${domain}.`)) : simHaEntities;
      return { mode: simIotCfg.ha_mode || 'dry_run', entities: [...list] };
    }
    const suffix = buildQuerySuffix({ domain });
    return apiJson(`/api/ha/entities${suffix}`);
  }

  async function callHaService(payload = {}) {
    requireCsGuard('调用 Home Assistant 服务');
    if (isSimulated()) {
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
    if (isSimulated()) return { frame: { seq: nextSimSeq(), ...cmd } };
    return apiJson('/api/hardware/moss/command', { method: 'POST', body: JSON.stringify(cmd) });
  }

  async function getMcpServers() {
    requireCsGuard('查看 MCP 服务列表');
    if (isSimulated()) return { servers: [...simMcpServers] };
    return apiJson('/api/mcp/servers');
  }

  async function saveMcpServer(payload = {}) {
    requireCsGuard('保存 MCP 服务配置');
    if (isSimulated()) {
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
    if (isSimulated()) {
      simMcpServers = simMcpServers.filter((s) => s.name !== name);
      return { deleted: true, servers: [...simMcpServers] };
    }
    const enc = encodeURIComponent(name);
    return apiJson(`/api/mcp/servers/${enc}`, { method: 'DELETE' });
  }

  async function testMcpServer(idOrName) {
    requireCsGuard('探测 MCP 服务连通性');
    const name = String(idOrName || '').trim();
    if (isSimulated()) return { ok: true, tools: 4, latency_ms: 19 };
    return apiJson('/api/mcp/test', { method: 'POST', body: JSON.stringify({ name }) });
  }

  async function respondMcpElicitation(id, payload = {}) {
    requireCsGuard('响应 MCP 交互确认');
    if (isSimulated()) return { resolved: true, items: [] };
    const eid = encodeURIComponent(String(id));
    return apiJson(`/api/mcp/elicitations/${eid}`, { method: 'POST', body: JSON.stringify(payload) });
  }

  async function getCities(q = '') {
    const needle = String(q || '').trim().toLowerCase();
    if (isSimulated()) {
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
    if (isSimulated()) return { enabled: true, publicKey: 'SIM-VAPID-PUBLIC-KEY', subscriptions: 0 };
    return apiJson('/api/push/vapid-key');
  }

  async function subscribePush(sub) {
    if (isSimulated()) return { ok: true, subscriptions: 1 };
    return apiJson('/api/push/subscribe', { method: 'POST', body: JSON.stringify(sub) });
  }

  async function unsubscribePush(endpoint) {
    if (isSimulated()) return { unsubscribed: true, count: 0 };
    return apiJson('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint }) });
  }

  return {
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
  };
}
