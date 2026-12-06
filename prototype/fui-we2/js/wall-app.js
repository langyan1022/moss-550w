/**
 * MOSS 550W 16:9 Situation Wall Entrypoint (wall.html).
 *
 * Connects to api.js + theme-store.js for real-time dual-mode 550W Optical +
 * 3D Wireframe, 7-subsystem readiness matrix, 4-channel hardware telemetry,
 * recent conversation turns, and CS-guarded runtime logs.
 */
import { boot, clock, digits, frozen, setFrozen } from '../vendor/we2/we2.js';
import { Wire } from '../vendor/we2/we2-wire.js';
import { catalogue, models } from '../vendor/we2/we2-wire-models.js';
import { SCENES, initTheme, setScene, onSceneChange } from './theme-store.js';
import { escapeHtml } from './markdown.js';
import { createWe2Api } from './api.js';
import { buildOpticalEyeSvg } from './stage-controller.js';
import { createTelemetryVox } from './telemetry-vox.js';
import { buildMossSectorData, createBulletinStack, createRadialSectorMatrix } from './radial-matrix.js';

const THINK_STAGES = [
  { id: 'perceive',   code: '01', zh: '感知' },
  { id: 'memory',     code: '02', zh: '记忆' },
  { id: 'route',      code: '03', zh: '路由' },
  { id: 'tools',      code: '04', zh: '工具' },
  { id: 'synthesize', code: '05', zh: '综合' },
  { id: 'affect',     code: '06', zh: '情感' },
];

const PHASE_MAP = {
  standby:   { eye: 'standby',  tag: 'STANDBY',  state: 'idle', rate: '0.0',   fov: '114.2', targets: '0', plateState: '' },
  listening: { eye: 'observe',  tag: 'LISTEN',   state: 'live', rate: '24.0',  fov: '86.4',  targets: '1', plateState: 'ok' },
  thinking:  { eye: 'observe',  tag: 'THINK',    state: 'warn', rate: '48.0',  fov: '68.5',  targets: '2', plateState: 'warn' },
  speaking:  { eye: 'observe',  tag: 'SPEAK',    state: 'ok',   rate: '30.0',  fov: '86.4',  targets: '1', plateState: 'ok' },
  takeover:  { eye: 'takeover', tag: 'TAKEOVER', state: 'crit', rate: '120.0', fov: '42.0',  targets: '3', plateState: 'crit' },
};

function normPhase(raw) {
  const p = String(raw || '').trim().toLowerCase();
  if (p === 'error' || p === 'alert' || p === 'critical' || p === 'takeover') return 'takeover';
  if (p === 'listening' || p === 'listen') return 'listening';
  if (p === 'thinking' || p === 'think') return 'thinking';
  if (p === 'speaking' || p === 'speak') return 'speaking';
  return 'standby';
}

function mergeTools(thinkingTools, liveTools) {
  const map = new Map();
  const add = (item, prefer) => {
    if (!item) return;
    if (typeof item === 'string') {
      const k = item.trim();
      if (k && !map.has(k)) map.set(k, { name: k, label: k, status: '' });
      return;
    }
    if (typeof item === 'object') {
      const name = String(item.name || item.id || item.label || '').trim();
      const label = String(item.label || item.name || '').trim();
      const k = name || label;
      if (!k) return;
      const prev = map.get(k) || {};
      map.set(k, {
        name: name || prev.name || label,
        label: prefer || !prev.label ? (label || prev.label || name) : prev.label,
        status: String(item.status || prev.status || '').toLowerCase(),
      });
    }
  };
  if (Array.isArray(thinkingTools)) thinkingTools.forEach((x) => add(x, false));
  if (Array.isArray(liveTools)) liveTools.forEach((x) => add(x, true));
  return [...map.values()];
}

function fmtTime(msOrIso) {
  const d = msOrIso ? new Date(msOrIso) : new Date();
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function resolveTurnPhase(state, beat) {
  if (beat?.id === 'critical' || beat?.linkLost) return 'takeover';
  if (beat?.phase) return normPhase(beat.phase);
  const turns = Array.isArray(state?.turns) ? state.turns : [];
  const last = turns.at(-1);
  if (!last) return 'standby';
  if (last.status === 'error') return 'takeover';
  if (last.status === 'thinking' || last.status === 'saving') return 'thinking';
  return 'standby';
}

const SUBSYSTEM_LABELS = {
  llm: '推理引擎 · LLM',
  voice: '语音通道 · VOICE',
  smart_turn: '端点判停 · SMART-TURN',
  realtime_live: '全双工 · REALTIME',
  affect: '情感共鸣 · AFFECT',
  memory_cognition: '认知记忆 · COGNITION',
  desktop_shell: '桌面壳层 · TAURI',
};

function initWall() {
  const doc = document;
  initTheme('earth-wall');

  boot();
  const wallDateEl = doc.getElementById('wall-chrono-date');
  const wallHmsEl = doc.getElementById('wall-chrono-hms');
  const wallUtcEl = doc.getElementById('wall-utc-clock');
  const paintWallChrono = () => {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    if (wallDateEl) wallDateEl.textContent = `${d.getFullYear()} 年 ${pad(d.getMonth() + 1)} 月 ${pad(d.getDate())} 日`;
    if (wallHmsEl) wallHmsEl.innerHTML = `${pad(d.getHours())}<span class="wall-chrono__col">:</span>${pad(d.getMinutes())}<span class="wall-chrono__col">:</span>${pad(d.getSeconds())}`;
    if (wallUtcEl) wallUtcEl.textContent = `CST +08 / UTC ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  };
  paintWallChrono();
  const clockTimer = setInterval(() => { if (!frozen()) paintWallChrono(); }, 1000);

  const reducedQuery = matchMedia('(prefers-reduced-motion: reduce)');
  const sceneSwitchEl = doc.getElementById('wall-scene-switch');
  const freezeBtn = doc.getElementById('wall-freeze-btn');
  const linkKickerEl = doc.getElementById('wall-link-kicker');

  const eyeHostEl = doc.getElementById('wall-eye-host');
  const eyeTagEl = doc.getElementById('wall-eye-tag');
  const tofRateEl = doc.getElementById('wall-tof-rate');
  const tofFovEl = doc.getElementById('wall-tof-fov');
  const tofTargetsEl = doc.getElementById('wall-tof-targets');

  const wireCanvas = doc.getElementById('wall-wire-canvas');
  const wirePartEl = doc.getElementById('wall-wire-part');
  const wireScanBtn = doc.getElementById('wall-wire-scan');
  const wireResetBtn = doc.getElementById('wall-wire-reset');

  const thinkMetaEl = doc.getElementById('wall-think-meta');
  const thinkToolEl = doc.getElementById('wall-think-tool');
  const thinkStepsEl = doc.getElementById('wall-think-steps');

  const readyMetaEl = doc.getElementById('wall-ready-meta');
  const readyGridEl = doc.getElementById('wall-readiness-grid');
  const deviceRootEl = doc.getElementById('wall-device-root');
  const turnsMetaEl = doc.getElementById('wall-turns-meta');
  const turnsListEl = doc.getElementById('wall-turns-list');

  const authTagEl = doc.getElementById('wall-auth-tag');
  const kvModelEl = doc.getElementById('wall-kv-model');
  const kvPersonaEl = doc.getElementById('wall-kv-persona');
  const kvTacticalEl = doc.getElementById('wall-kv-tactical');
  const kvAuthEl = doc.getElementById('wall-kv-auth');
  const kvChatEl = doc.getElementById('wall-kv-chat');
  const kvTimersEl = doc.getElementById('wall-kv-timers');

  const logMetaEl = doc.getElementById('wall-log-meta');
  const logListEl = doc.getElementById('wall-log-list');
  const plateEl = doc.getElementById('wall-plate');
  const plateTagEl = doc.getElementById('wall-plate-tag');
  const plateTextEl = doc.getElementById('wall-plate-text');
  const plateStateEl = doc.getElementById('wall-plate-state');

  // 1. Scene switcher buttons
  const sceneMeta = Array.isArray(SCENES) && SCENES.length
    ? SCENES
    : [
        { id: '550w', label: '550W' },
        { id: 'paris', label: 'PARIS' },
        { id: 'earth-wall', label: 'EARTH' },
        { id: 'elevator', label: 'ELEV' },
        { id: 'optical', label: 'OPTICAL' },
      ];
  const syncSceneButtons = (activeId) => {
    const cur = activeId || doc.documentElement.dataset.scene || 'earth-wall';
    sceneSwitchEl?.querySelectorAll('[data-scene-btn]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.sceneBtn === cur));
    });
  };
  if (sceneSwitchEl) {
    sceneSwitchEl.replaceChildren(...sceneMeta.map((s) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.dataset.sceneBtn = s.id;
      btn.textContent = (s.short || s.code || s.id).toUpperCase();
      btn.title = s.zh || s.label || s.id;
      btn.addEventListener('click', () => setScene(s.id));
      return btn;
    }));
    syncSceneButtons();
  }

  // 2. Optical-TOF Eye SVG
  const eyeSvg = buildOpticalEyeSvg(doc, { idPrefix: 'wall-eye' });
  eyeHostEl?.insertBefore(eyeSvg, eyeHostEl.querySelector('.wall-eye-tof'));

  // 3. 3D Wireframe (quantum550w)
  const entry = catalogue.find((row) => row.id === 'quantum550w');
  const baseView = entry?.view || { yaw: -25, pitch: -8 };
  const wireModel = models.quantum550w();
  const wireViewer = wireCanvas
    ? new Wire(wireCanvas, {
        model: wireModel,
        yaw: baseView.yaw,
        pitch: baseView.pitch,
        zoom: baseView.zoom || 1.05,
        build: !frozen() && !reducedQuery.matches,
        spin: !frozen() && !reducedQuery.matches,
        spinSpeed: 6,
        interactive: true,
        onSelect(partId) {
          wireViewer.select(partId);
          if (!wirePartEl) return;
          if (!partId) {
            wirePartEl.textContent = 'MOSS 悬挂终端';
            return;
          }
          const part = wireModel.parts.find((p) => p.id === partId);
          wirePartEl.textContent = part ? `${part.zh} · ${part.en}` : partId;
        },
      })
    : null;

  let scanOn = false;
  wireScanBtn?.addEventListener('click', () => {
    if (!wireViewer) return;
    scanOn = !scanOn;
    wireScanBtn.setAttribute('aria-pressed', String(scanOn));
    if (scanOn) {
      if (frozen() || reducedQuery.matches) wireViewer.setInspection('scan', 0.5);
      else wireViewer.playInspection('scan', { from: 0.05, to: 0.95, duration: 2800 });
    } else {
      wireViewer.setInspection('off', 0);
    }
  });
  wireResetBtn?.addEventListener('click', () => {
    if (!wireViewer) return;
    scanOn = false;
    wireScanBtn?.setAttribute('aria-pressed', 'false');
    wireViewer.select(null);
    wireViewer.setInspection('off', 0);
    wireViewer.setView({ yaw: baseView.yaw, pitch: baseView.pitch, zoom: baseView.zoom || 1.05 });
    if (wirePartEl) wirePartEl.textContent = 'MOSS 悬挂终端';
  });

  // 4. Thinking 6-stage strip
  const thinkStepMap = new Map();
  if (thinkStepsEl) {
    thinkStepsEl.replaceChildren(...THINK_STAGES.map((st) => {
      const li = doc.createElement('li');
      li.className = 'wall-think-seg';
      li.dataset.state = 'idle';
      li.innerHTML = `<span>${st.code}</span><span>${st.zh}</span>`;
      thinkStepMap.set(st.id, li);
      return li;
    }));
  }

  // 5. Log buffer
  const logRows = [];
  function pushLog(entryObj) {
    if (!entryObj || !logListEl) return;
    const line = {
      time: fmtTime(entryObj.time || entryObj.ts || Date.now()),
      source: String(entryObj.source || 'SYS').toUpperCase(),
      text: String(entryObj.text || entryObj.message || '').trim(),
      level: String(entryObj.level || 'info').toLowerCase(),
    };
    if (!line.text) return;
    logRows.push(line);
    if (logRows.length > 60) logRows.shift();

    const rowEl = doc.createElement('div');
    rowEl.className = 'we2-log__line wall-log-line';
    if (line.level === 'warn') rowEl.dataset.state = 'warn';
    else if (line.level === 'crit' || line.level === 'error') rowEl.dataset.state = 'crit';
    rowEl.innerHTML = `<span class="we2-log__t">${escapeHtml(line.time)}</span>`
      + `<span class="wall-log-src">${escapeHtml(line.source)}</span>`
      + `<span class="we2-log__m wall-log-m">${escapeHtml(line.text)}</span>`;
    logListEl.append(rowEl);
    while (logListEl.children.length > 60) logListEl.firstElementChild.remove();
    logListEl.scrollTop = logListEl.scrollHeight;
    if (logMetaEl) logMetaEl.textContent = `BUFFER ${logRows.length}`;
  }

  // 6. Subsystem 8-Sector Radial Turbine Matrix + Quick Selector Pills
  const wallRadialCanvas = doc.getElementById('wall-radial-canvas');
  const wallRadialIdEl = doc.getElementById('wall-radial-id');
  const wallRadialDetailEl = doc.getElementById('wall-radial-detail');
  const wallBulletinsRoot = doc.getElementById('wall-bulletins-root');
  let latestReadiness = null;
  let latestDevice = null;
  let selectedSectorIdx = 0;

  const updateWallRadialCaption = (sec, idx, meta = {}) => {
    if (!sec) return;
    selectedSectorIdx = idx;
    const linked = Array.isArray(meta.linkedSectors) && meta.linkedSectors.length > 1 ? meta.linkedSectors : null;
    const linkedIds = new Set(Array.isArray(meta.linkedIndices) ? meta.linkedIndices : [idx]);
    if (wallRadialIdEl) {
      wallRadialIdEl.textContent = linked
        ? `LINK ×${linked.length} · ${linked.map((s) => s.code).join('+')}`
        : `${String(idx + 1).padStart(2, '0')} · ${sec.code}${meta.mode === 'PIN' ? ' [PIN]' : meta.mode === 'PATROL' ? ' · 巡检' : ''}`;
    }
    if (wallRadialDetailEl) {
      wallRadialDetailEl.textContent = linked
        ? `多联协同 · ${linked.map((s) => `${s.label}(${s.load}%)`).join(' + ')}`
        : `${sec.label} · ${sec.detail || 'READY'} (${sec.load}%)`;
    }
    readyGridEl?.querySelectorAll('[data-sec-idx]').forEach((b) => {
      b.setAttribute('aria-pressed', String(linkedIds.has(Number(b.dataset.secIdx))));
    });
  };

  const wallRadial = createRadialSectorMatrix(wallRadialCanvas, {
    initialSelected: 0,
    autoPatrol: true,
    onSelect: (sec, idx, m) => updateWallRadialCaption(sec, idx, { mode: m?.pinned ? 'PIN' : 'PATROL' }),
    onFocusChange: (sec, idx, meta) => updateWallRadialCaption(sec, idx, meta),
  });

  const wallBulletins = createBulletinStack(wallBulletinsRoot, {
    onReviewTurn() {
      if (turnsListEl) turnsListEl.scrollTop = 0;
    },
    onInspectReadiness() {
      const next = (selectedSectorIdx + 1) % 8;
      wallRadial.setSelected(next);
      const s = wallRadial.getSelected?.();
      if (s) updateWallRadialCaption(s, next, { mode: 'PIN' });
    },
  });

  function syncWallRadial() {
    const phase = resolveTurnPhase(latestState, currentBeat);
    const sectors = buildMossSectorData(latestReadiness, latestDevice, phase);
    wallRadial.update(sectors);
    wallRadial.setPhase(phase);
    const st = wallRadial.getFocusState?.();
    const curIdx = st?.primary ?? selectedSectorIdx;
    updateWallRadialCaption(sectors[curIdx] || sectors[0], curIdx, {
      mode: st?.mode,
      linkedIndices: st?.linked,
      linkedSectors: (st?.linked || []).map((i) => sectors[i]).filter(Boolean),
    });
    if (readyGridEl) {
      readyGridEl.replaceChildren(...sectors.map((sec, idx) => {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'wall-sub-pill';
        btn.dataset.secIdx = String(idx);
        btn.setAttribute('aria-pressed', String(idx === selectedSectorIdx));
        const dotSt = sec.state === 'crit' ? 'crit' : sec.state === 'warn' ? 'warn' : 'ok';
        btn.innerHTML = `<span class="wall-sub-pill__lbl"><span class="we2-dot" data-state="${dotSt}"></span><strong>${String(idx + 1).padStart(2, '0')} ${escapeHtml(sec.code)}</strong></span><span class="we2-num">${sec.load}%</span>`;
        btn.addEventListener('click', () => {
          wallRadial.setSelected(idx);
          updateWallRadialCaption(sec, idx);
        });
        return btn;
      }));
    }
  }

  function renderReadiness(data) {
    latestReadiness = data || latestReadiness;
    const list = Array.isArray(data?.subsystems) ? data.subsystems : [];
    const readyCnt = list.filter((sub) => {
      const stRaw = String(sub.state || sub.status || (sub.ready ? 'ok' : 'crit')).toLowerCase();
      return stRaw === 'ok' || stRaw === 'data' || stRaw === 'ready' || sub.ready === true;
    }).length;
    if (readyMetaEl) readyMetaEl.textContent = list.length ? `${readyCnt} / ${list.length} READY` : '-- / 7 READY';
    wallBulletins.updateReadiness(data);
    syncWallRadial();
  }

  // 7. Recent Turns Renderer
  function renderTurns(state) {
    if (!turnsListEl) return;
    const turns = Array.isArray(state?.turns) ? state.turns : [];
    if (turnsMetaEl) turnsMetaEl.textContent = `${turns.length} TURNS`;
    if (!turns.length) {
      turnsListEl.innerHTML = `<div class="wall-turn-card"><span class="wall-turn-reply">当前会话尚无对话记录 · STANDBY</span></div>`;
      return;
    }
    const recent = turns.slice(-4).reverse();
    turnsListEl.replaceChildren(...recent.map((turn, idx) => {
      const card = doc.createElement('article');
      card.className = 'wall-turn-card';
      card.dataset.status = turn.status || 'replied';
      const stamp = fmtTime(turn.replied_at || turn.created_at);
      const stLabel = turn.status === 'thinking' ? 'THINKING' : turn.status === 'error' ? 'ERROR' : turn.status === 'pending' ? 'APPROVAL' : 'REPLIED';
      const replyTxt = turn.error || turn.reply || turn.partial_reply || turn.preview || '处理中…';
      card.innerHTML = `
        <div class="wall-turn-head">
          <span>TURN #${String(turns.length - idx).padStart(2, '0')} · ${escapeHtml(stamp)}</span>
          <span class="we2-tag" data-state="${turn.status === 'error' ? 'crit' : turn.status === 'thinking' ? 'warn' : 'ok'}">${stLabel}</span>
        </div>
        <div class="wall-turn-user">OP&gt; ${escapeHtml(turn.user || '')}</div>
        <div class="wall-turn-reply">${escapeHtml(replyTxt)}</div>`;
      return card;
    }));
  }

  function applyPhaseUi(phaseName, state) {
    const p = PHASE_MAP[phaseName] || PHASE_MAP.standby;
    eyeSvg.dataset.state = p.eye;
    if (eyeTagEl) {
      eyeTagEl.dataset.state = p.state;
      eyeTagEl.textContent = p.tag;
    }
    if (tofRateEl) digits(tofRateEl, p.rate);
    if (tofFovEl) digits(tofFovEl, p.fov);
    if (tofTargetsEl) digits(tofTargetsEl, p.targets);

    const liveOps = state?.live_ops || {};
    const tObj = liveOps.thinking && typeof liveOps.thinking === 'object' ? liveOps.thinking : null;
    const tools = mergeTools(tObj?.active_tools, liveOps.active_tools);
    const activeTool = tools.find((x) => x.status === 'running') || tools.at(-1) || null;
    const thinkPhase = tObj?.phase ? String(tObj.phase).toLowerCase() : (phaseName === 'thinking' ? 'route' : '');
    const activeIdx = THINK_STAGES.findIndex((s) => s.id === (thinkPhase === 'synth' ? 'synthesize' : thinkPhase));

    if (thinkMetaEl) {
      thinkMetaEl.textContent = tObj?.route
        ? `路由 · ${String(tObj.route).toUpperCase()}`
        : activeIdx >= 0 ? `认知阶段 · ${THINK_STAGES[activeIdx].zh}` : '认知链路 · 待命 IDLE';
    }
    if (thinkToolEl) {
      thinkToolEl.textContent = activeTool ? `${activeTool.status === 'running' ? 'RUN' : 'TOOL'}: ${activeTool.label}` : 'NO ACTIVE TOOLS';
    }
    THINK_STAGES.forEach((st, i) => {
      const seg = thinkStepMap.get(st.id);
      if (!seg) return;
      if (activeIdx < 0) seg.dataset.state = 'idle';
      else if (i < activeIdx) seg.dataset.state = 'done';
      else if (i === activeIdx) seg.dataset.state = phaseName === 'takeover' ? 'crit' : 'active';
      else seg.dataset.state = 'idle';
    });

    if (plateEl) {
      if (p.plateState) plateEl.dataset.state = p.plateState;
      else plateEl.removeAttribute('data-state');
    }
    if (plateTagEl) plateTagEl.textContent = `550W · ${p.tag}`;
    if (plateTextEl) {
      const summary = activeTool
        ? `当前调度工具：${activeTool.label}`
        : phaseName === 'takeover'
          ? '检测到链路告警或错误态 · 请操作员核查'
          : phaseName === 'thinking'
            ? '550W 认知矩阵正在执行推理路由'
            : `系统态势平稳 · 模型 ${state?.model || 'DeepSeek'}`;
      plateTextEl.textContent = summary;
    }
    if (plateStateEl) plateStateEl.textContent = `${(doc.documentElement.dataset.scene || 'earth-wall').toUpperCase()} · ${p.tag}`;
  }

  let latestState = null;
  let currentBeat = null;
  let authRole = 'C';
  let logsSubscribed = false;
  let tacticalLabel = 'NIGHT';
  const PERSONA_ZH = { partner: '搭档', rational: '550W', lively: '热络', sassy: '傲娇' };

  const syncProfileKv = () => {
    if (!kvPersonaEl) return;
    const pid = String(latestState?.personality_id || 'sassy').toLowerCase();
    const pZh = PERSONA_ZH[pid] || pid.toUpperCase();
    kvPersonaEl.textContent = `${pZh} · ${tacticalLabel}`;
  };

  // Reuse telemetry-vox 4-channel hardware telemetry without duplicating logic
  const telemetry = createTelemetryVox({
    deviceRoot: deviceRootEl,
    voxRoot: null,
    onLog: pushLog,
  });

  let wallGeoLoaded = false;
  async function loadWallGeoWeather() {
    if (wallGeoLoaded) return;
    try {
      let manual = null;
      try {
        const raw = localStorage.getItem('moss-fui.city.v1');
        if (raw) manual = JSON.parse(raw);
      } catch { /* ignore */ }
      if (manual && Number.isFinite(Number(manual.lat)) && Number.isFinite(Number(manual.lon))) {
        const w = await api.getLocalWeather?.(Number(manual.lat), Number(manual.lon), manual.name);
        if (w) { telemetry.updateGeoWeather(manual, w); wallGeoLoaded = true; return; }
      }
      const geo = await api.getLocalCity?.();
      const lat = Number(geo?.latitude ?? geo?.lat);
      const lon = Number(geo?.longitude ?? geo?.lon);
      if (geo && Number.isFinite(lat) && Number.isFinite(lon)) {
        const w = await api.getLocalWeather?.(lat, lon, geo?.city || geo?.name);
        if (w) { telemetry.updateGeoWeather(geo, w); wallGeoLoaded = true; }
      }
    } catch { /* ignore offline weather */ }
  }

  const api = createWe2Api({
    onState(state) {
      latestState = state;
      if (kvModelEl) kvModelEl.textContent = state?.model || state?.model_id || '--';
      if (state?.tactical_mode) tacticalLabel = String(state.tactical_mode).toUpperCase();
      syncProfileKv();
      if (kvChatEl) {
        const chats = Array.isArray(state?.chats) ? state.chats : [];
        const activeChat = chats.find((c) => c.id === state?.chat_id);
        const title = String(activeChat?.title || '').trim();
        const cid = String(state?.chat_id || '--');
        kvChatEl.textContent = title ? title.slice(0, 22) : (cid.length > 14 ? `#${cid.slice(0, 8)}` : cid);
      }
      renderTurns(state);
      wallBulletins.updateState(state);
      applyPhaseUi(resolveTurnPhase(state, currentBeat), state);
      syncWallRadial();
    },
    onDevice(dev, meta) {
      latestDevice = dev || latestDevice;
      telemetry.updateDevice(dev, meta);
      wallBulletins.updateDevice(dev);
      syncWallRadial();
    },
    onReadiness(data) {
      renderReadiness(data);
    },
    onAuth(auth) {
      authRole = auth?.role === 'CS' ? 'CS' : 'C';
      if (authTagEl) authTagEl.textContent = `ROLE: ${authRole}`;
      if (kvAuthEl) {
        kvAuthEl.textContent = authRole === 'CS' ? 'CS 管理员 · UNLOCKED' : 'C 级访客 · READONLY';
        kvAuthEl.dataset.state = authRole === 'CS' ? 'ok' : 'warn';
      }
      if (auth?.authorized) {
        void loadWallGeoWeather();
        api.fetchTacticalMode?.().then((res) => {
          const m = res?.mode || res?.applied;
          if (m) { tacticalLabel = String(m).toUpperCase(); syncProfileKv(); }
        }).catch(() => {});
      }
      if (authRole === 'CS' && !logsSubscribed) {
        logsSubscribed = true;
        api.subscribeLogs?.();
      } else if (authRole !== 'CS' && logsSubscribed) {
        logsSubscribed = false;
        api.unsubscribeLogs?.();
      }
      if (authRole !== 'CS' && logRows.length === 0) {
        pushLog({ source: 'AUTH', level: 'info', text: '当前为 C 级只读态势视图，跳过受限日志流订阅' });
      }
    },
    onLink(link) {
      if (link?.online) {
        api.fetchTacticalMode?.().then((res) => {
          const m = res?.mode || res?.applied;
          if (m) { tacticalLabel = String(m).toUpperCase(); syncProfileKv(); }
        }).catch(() => {});
      }
      if (!linkKickerEl) return;
      if (link?.mode === 'simulated') {
        linkKickerEl.dataset.tone = link.online === false ? 'alert' : 'focus';
        linkKickerEl.textContent = link.online === false ? 'SIM · LINK LOST' : 'SIMULATION';
      } else if (link?.online) {
        linkKickerEl.dataset.tone = 'ueg';
        linkKickerEl.textContent = 'LIVE';
      } else {
        linkKickerEl.dataset.tone = 'alert';
        linkKickerEl.textContent = 'OFFLINE';
      }
    },
    onLog(entryObj) {
      pushLog(entryObj);
    },
    onBeat(beat) {
      currentBeat = beat;
      applyPhaseUi(resolveTurnPhase(latestState, currentBeat), latestState);
    },
    onError(err) {
      pushLog({ source: 'API', level: 'warn', text: err?.message || '连接异常' });
    },
  });

  // Sync freeze state (F key & button)
  const syncFreezeUi = (isOn) => {
    freezeBtn?.setAttribute('aria-pressed', String(isOn));
    api.setPaused?.(isOn);
    telemetry.setFrozen(isOn);
    if (wireViewer) {
      wireViewer.setSpin(!isOn && !reducedQuery.matches);
      wireViewer.render();
    }
  };
  freezeBtn?.addEventListener('click', () => setFrozen(!frozen()));
  doc.documentElement.addEventListener('we2:freeze', (ev) => syncFreezeUi(Boolean(ev.detail)));
  syncFreezeUi(frozen());

  const unsubScene = onSceneChange?.((sceneId) => {
    syncSceneButtons(sceneId);
    if (wireViewer) {
      requestAnimationFrame(() => {
        wireViewer._colors?.();
        wireViewer.render();
      });
    }
    applyPhaseUi(resolveTurnPhase(latestState, currentBeat), latestState);
  });

  window.addEventListener('pagehide', () => {
    clearInterval(clockTimer);
    unsubScene?.();
    wireViewer?.destroy();
    telemetry.destroy();
    api.unsubscribeLogs?.();
  });

  api.start();
}

initWall();
