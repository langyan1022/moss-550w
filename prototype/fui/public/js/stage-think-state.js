/** Payload normalization and visible-state selection for the thinking matrix. */
import { t } from './i18n.js';
import { THINK_STAGES } from './stage-think-canvas.js';

const STAGE_IDX = Object.fromEntries(THINK_STAGES.map((stage, index) => [stage.id, index]));
const AMBIENT_STATE = { turnId: '__ambient__', phase: 'perceive', phaseIdx: 0, startedAtMs: 0,
  route: '', model: '', toolCount: 0, activeToolLabel: '', memoryHits: 0, detail: '', isError: false, isAmbient: true };

function normalizePhase(raw) {
  const phase = String(raw || '').trim().toLowerCase();
  return phase === 'synth' ? 'synthesize' : (phase in STAGE_IDX ? phase : 'perceive');
}

function parseStartMs(payload, nowWall) {
  if (Number.isFinite(Number(payload.elapsed_ms)) && Number(payload.elapsed_ms) >= 0) return nowWall - Number(payload.elapsed_ms);
  const raw = payload.started_at;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e11 ? raw : raw * 1000;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return nowWall;
}

function extractActiveTool(rawTools) {
  if (!Array.isArray(rawTools)) {
    const count = Number(rawTools);
    return { toolCount: Number.isFinite(count) ? Math.max(0, Math.round(count)) : 0, activeToolLabel: '' };
  }
  const items = rawTools.map((item) => (typeof item === 'string'
    ? { label: item.trim(), status: '' }
    : { label: String(item?.label || item?.name || '').trim(), status: String(item?.status || '').toLowerCase() }
  )).filter((item) => item.label);
  const running = items.find((item) => item.status === 'running');
  return { toolCount: items.length, activeToolLabel: running ? running.label : (items.at(-1)?.label || '') };
}

export function normalizeThinkPayload(raw, nowWall) {
  if (!raw || typeof raw !== 'object') return null;
  const phase = normalizePhase(raw.phase);
  const { toolCount, activeToolLabel } = extractActiveTool(raw.active_tools);
  return {
    turnId: String(raw.turn_id || raw.id || '__live__'), phase, phaseIdx: STAGE_IDX[phase] ?? 0,
    startedAtMs: parseStartMs(raw, nowWall), route: String(raw.route || '').trim(),
    model: String(raw.model || '').trim(), toolCount, activeToolLabel,
    memoryHits: Math.max(0, Math.round(Number(raw.memory_hits) || 0)),
    detail: String(raw.detail || '').trim(),
    isError: Boolean(raw.error || String(raw.route || '').toLowerCase().includes('error')),
  };
}

export function resolveThinkState({ liveState, closedTurnId, previewUntil, ambientDismissed, previewStartedAt, nowWall }) {
  if (liveState && liveState.turnId !== closedTurnId) return { ...liveState, isPreview: false };
  if (previewUntil <= nowWall) return ambientDismissed ? null : AMBIENT_STATE;
  const idx = Math.min(THINK_STAGES.length - 1, Math.floor((Math.max(0, nowWall - previewStartedAt) / 750) % THINK_STAGES.length));
  const stage = THINK_STAGES[idx];
  const hint = t('think.active_hint');
  return {
    turnId: '__preview__', phase: stage.id, phaseIdx: idx, startedAtMs: previewStartedAt,
    route: '550W-CORE', model: 'QUANTUM-SYNAPSE', toolCount: idx >= 3 ? 1 : 0,
    activeToolLabel: idx >= 3 ? 'SAG 知识图谱检索' : '', memoryHits: idx >= 1 ? 3 : 0,
    detail: hint === 'think.active_hint' ? '6-stage cognitive telemetry' : hint,
    isError: false, isPreview: true,
  };
}
