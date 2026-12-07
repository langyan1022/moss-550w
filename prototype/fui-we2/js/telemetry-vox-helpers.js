/**
 * WE2 Telemetry & VOX Pure Sentence Splitting, Clock Formatting & Scoped Stylesheet Injection.
 *
 * Extracted from fui-we2/js/telemetry-vox.js.
 */
import { stripEmoTags } from '../../fui-core/speech-utils.js';

export function fmtClock(isoOrMs) {
  if (!isoOrMs) return '--:--:--';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function makePlayId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `we2-${Date.now().toString(36)}-${Math.floor(performance.now() * 1000).toString(36)}`;
}

export function splitLongPiece(piece, maxLen = 120) {
  const clean = String(piece || '').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const clauses = clean.split(/(?<=[，,、：:])/u).map((s) => s.trim()).filter(Boolean);
  const out = [];
  let buf = '';
  const flushHard = (text) => {
    let rem = text.trim();
    while (rem.length > maxLen) {
      let cut = maxLen;
      const spaceAt = rem.lastIndexOf(' ', maxLen);
      if (spaceAt >= Math.floor(maxLen * 0.6)) cut = spaceAt;
      out.push(rem.slice(0, cut).trim());
      rem = rem.slice(cut).trim();
    }
    if (rem) out.push(rem);
  };
  for (const cl of clauses) {
    if (cl.length > maxLen) {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      flushHard(cl);
    } else if (buf && buf.length + cl.length > maxLen) {
      out.push(buf);
      buf = cl;
    } else {
      buf = buf ? `${buf}${cl}` : cl;
    }
  }
  if (buf) out.push(buf);
  return out.filter(Boolean);
}

export function splitSpeechSentences(text, maxLen = 120, category = 'reply', segmenter = null) {
  const clean = stripEmoTags(text).trim();
  if (!clean) return [];
  if (typeof segmenter === 'function') {
    try {
      const delivered = segmenter(clean, category)
        .map((item) => String(item?.spoken || item?.caption || '').trim())
        .filter(Boolean);
      if (delivered.length) {
        return delivered.flatMap((part) => splitLongPiece(part, maxLen));
      }
    } catch { /* fallback to regex split */ }
  }
  const normalized = clean.replace(/\s+/g, ' ').trim();
  const raw = normalized.split(/(?<=[。！？!?；;\n])/u).map((s) => s.trim()).filter(Boolean);
  const bounded = (raw.length ? raw : [normalized]).flatMap((part) => splitLongPiece(part, maxLen));
  const merged = [];
  for (const part of bounded) {
    if (merged.length && merged[merged.length - 1].length + part.length <= 80) {
      merged[merged.length - 1] += part;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

export function injectTvoxStyles(doc) {
  if (!doc?.head || doc.getElementById('we2-telemetry-vox-css')) return;
  const style = doc.createElement('style');
  style.id = 'we2-telemetry-vox-css';
  style.textContent = `
    .we2-tvox-dev {
      display: flex; flex-direction: column; gap: 4px;
      padding: var(--we2-s2) var(--we2-s3);
      background: var(--we2-base);
      min-width: 0;
    }
    .we2-tvox-dev .we2-section { margin-bottom: 4px; min-height: 22px; gap: 6px; flex-wrap: wrap; row-gap: 5px; }
    .we2-tvox-geo-pill {
      min-height: 22px; padding: 0 7px; font-family: var(--we2-font-code);
      font-size: var(--we2-t-micro); color: var(--we2-ueg); background: var(--we2-void);
      border: 1px solid var(--we2-line-2); border-radius: var(--we2-r-ctl);
      cursor: pointer; white-space: nowrap; max-width: 170px; overflow: hidden; text-overflow: ellipsis;
    }
    .we2-tvox-geo-pill.we2-wx-mini {
      order: 10; flex: 1 0 100%; width: 100%; max-width: none;
      display: flex; flex-direction: column; gap: 3px;
      padding: 6px 8px; white-space: normal; text-align: left;
      border-left: 2px solid var(--we2-ueg);
      background: color-mix(in srgb, var(--we2-base) 80%, transparent);
    }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__top {
      display: flex; align-items: center; justify-content: space-between; gap: 6px; width: 100%;
    }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__loc {
      display: inline-flex; align-items: center; gap: 5px; min-width: 0;
    }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__loc strong { font-size: 12px; color: var(--we2-ink); flex: none; }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__cond { font-size: 11px; color: var(--we2-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__vals { display: inline-flex; align-items: center; gap: 5px; flex: none; }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__temp { font-family: var(--we2-font-num); font-size: 15px; color: var(--we2-ink); font-variant-numeric: tabular-nums; }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__aqi {
      font-style: normal; font-family: var(--we2-font-code); font-size: 9.5px;
      padding: 1px 4px; border: 1px solid var(--we2-ok); color: var(--we2-ok);
    }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__aqi[data-state="warn"] { border-color: var(--we2-signal); color: var(--we2-signal); }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__sub {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      font-family: var(--we2-font-code); font-size: 9.5px; color: var(--we2-dim); width: 100%;
    }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__sub > span:first-child { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .we2-tvox-geo-pill.we2-wx-mini .we2-wx-mini__cue { color: var(--we2-ueg); flex: none; }
    .we2-tvox-geo-pill:hover { border-color: var(--we2-focus); color: var(--we2-ink); }
    .we2-tvox-dev__grid {
      display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; min-width: 0;
    }
    .we2-tvox-spark-wrap {
      position: relative;
      border: 1px solid var(--we2-line-1);
      background: var(--we2-void);
      height: 30px;
      margin-bottom: 2px;
      overflow: hidden;
    }
    .we2-tvox-spark {
      display: block;
      width: 100%;
      height: 100%;
    }
    .we2-tvox-spark__legend {
      position: absolute;
      top: 2px;
      left: 5px;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      pointer-events: none;
      font-family: var(--we2-font-code);
      font-size: 9px;
      letter-spacing: 0.08em;
    }
    .we2-tvox-spark__cpu { color: var(--we2-ueg); }
    .we2-tvox-spark__gpu { color: var(--we2-signal); }
    .we2-tvox-spark__cap {
      position: absolute;
      top: 2px;
      right: 5px;
      pointer-events: none;
      font-family: var(--we2-font-code);
      font-size: 9px;
      color: var(--we2-faint);
      letter-spacing: 0.06em;
    }
    .we2-tvox-chan {
      padding: 4px 0; border-bottom: 1px solid var(--we2-line-1); min-width: 0;
    }
    .we2-tvox-chan:last-child { border-bottom: 0; }
    .we2-tvox-chan__right {
      display: inline-flex; align-items: center; gap: 8px; min-width: 0;
    }
    .we2-tvox-chan__val {
      font-family: var(--we2-font-code); font-size: var(--we2-t-micro);
      color: var(--we2-ink); white-space: nowrap; font-variant-numeric: tabular-nums;
    }
    .we2-tvox-chan[data-missing="true"] .we2-tvox-chan__val { color: var(--we2-faint); }
    .we2-tvox-chan[data-stale="true"] .we2-tvox-chan__val { color: var(--we2-signal); }
    .we2-tvox-slot {
      display: flex; flex-direction: column; gap: 5px;
      padding: var(--we2-s2) var(--we2-s3);
      background: var(--we2-void);
      min-width: 0;
    }
    .we2-tvox-slot__bar {
      display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 6px;
      min-width: 0;
    }
    .we2-tvox-slot__text {
      min-width: 0; font-size: var(--we2-t-label); color: var(--we2-text);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .we2-tvox-slot__read { color: var(--we2-ink); font-weight: 600; }
    .we2-tvox-slot__unread { color: var(--we2-dim); }
    .we2-tvox-slot__actions {
      display: inline-flex; align-items: center; gap: 4px; flex: none; min-width: 0; flex-wrap: wrap; justify-content: flex-end;
    }
    .we2-tvox-slot__actions .we2-key {
      min-height: 24px; padding: 0 7px; font-size: var(--we2-t-micro); letter-spacing: 0.05em;
    }
    .we2-tvox-slot__actions .we2-key:hover:not([aria-pressed="true"]):not(:disabled) {
      background: var(--we2-raise); border-color: var(--we2-line-hi);
    }
    .we2-tvox-spectrum {
      display: block; width: 100%; height: 24px; background: var(--we2-void);
      border-top: 1px solid var(--we2-line-1); border-bottom: 1px solid var(--we2-line-1);
    }
    .we2-tvox-lrc {
      display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-width: 0;
      font-size: var(--we2-t-micro); line-height: 1.3; padding: 2px 0;
    }
    .we2-tvox-lrc__cur {
      color: var(--we2-ok); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;
    }
    .we2-tvox-lrc__nxt {
      color: var(--we2-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; max-width: 44%;
    }
    .we2-tvox-rail {
      position: relative; height: 4px; background: var(--we2-line-1); overflow: hidden; cursor: pointer;
    }
    .we2-tvox-rail__fill {
      height: 100%; width: 0%; background: var(--we2-focus);
    }
    .we2-tvox-slot[data-slot-mode="vox"] .we2-tvox-rail__fill { background: var(--we2-eye); }
    .we2-tvox-slot[data-slot-mode="media"] .we2-tvox-rail__fill { background: var(--we2-ok); }
    .we2-tvox-mic-row {
      display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; min-width: 0;
    }
    .we2-tvox-bili-pages {
      display: flex; flex-wrap: wrap; gap: 4px; padding: 2px 0;
    }
    .we2-tvox-embed {
      width: 100%; aspect-ratio: 16 / 9; border: 1px solid var(--we2-line-2); background: var(--we2-void);
    }
    .we2-tvox-embed iframe { width: 100%; height: 100%; border: 0; display: block; }
  `;
  doc.head.append(style);
}

