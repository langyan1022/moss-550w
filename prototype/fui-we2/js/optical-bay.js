/**
 * WE2 North-Arc Optical Review Bay — Independent Media Player, Optical Image Inspector,
 * and Dual-Surface (Archival Paper / Dark Terminal) Rich Image-Text Dossier Viewer.
 *
 * Completely decoupled from the center chat stream so conversation turns stay crisp and clean.
 * Docks seamlessly in the Right Wing (`BAY` tab) AND expands 1-click into a full-stage cinema bay
 * (`⤢ 全幅复核`) without reloading audio, video, or zoom state.
 */
import { copyText, escapeHtml, renderMarkdown } from './markdown.js';
import { formatCoord, weatherIconSvg, wmoCondition } from './weather-geo-we2.js';
import { applyLocale, getLocale, localized, onLocaleChange } from './i18n-we2.js';
import { Wire } from '../vendor/we2/we2-wire.js';
import { catalogue, models } from '../vendor/we2/we2-wire-models.js';

const FMT_TIME = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
};

function safeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('/') || s.startsWith('./') || s.startsWith('../') || s.startsWith('blob:') || s.startsWith('data:image/')) return s;
  try {
    const u = new URL(s, location.href);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch { /* ignore */ }
  return '';
}

function isTrustedBilibiliUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return u.protocol === 'https:' && u.hostname === 'player.bilibili.com' && u.pathname.startsWith('/player.html');
  } catch {
    return false;
  }
}

export function createOpticalBay(hostEl, {
  api,
  telemetryVox,
  onActivateBay,
  onCloseBay,
  onAssetsReady,
  onSendPrompt,
  onToast,
  onLog,
} = {}) {
  if (!hostEl) {
    const noop = () => {};
    return {
      openMedia: noop,
      openImage: noop,
      openDossier: noop,
      openWireframe: noop,
      openPayload: noop,
      syncConversationAssets: noop,
      setVisible: noop,
      setExpanded: noop,
      getActiveDeck: () => 'media',
      destroy: noop,
    };
  }

  let activeDeck = 'media'; // 'media' | 'image' | 'dossier' | 'wire'
  let isVisible = false;
  let isExpanded = false;
  let destroyed = false;

  // Media visualizer state (WE2 aerospace acoustic telemetry: needle / envelope / phase)
  let vizMode = 'needle'; // 'needle' | 'envelope' | 'phase'
  let vizRaf = 0;
  let vizPhase = 0;
  const NEEDLE_COUNT = 96;
  const peakHold = new Float32Array(NEEDLE_COUNT);
  const envHistory = new Float32Array(128);
  let envSampleAccum = 0;
  let lastBiliKey = '';
  const failedCoverUrls = new Set();
  const loadedCoverUrls = new Set();
  let mediaSnap = telemetryVox?.getMediaSnapshot?.() || { active: false, items: [], lrcLines: [] };
  let mediaQuickLoading = false;
  let hydratedMedia = null; // { media, items, selected, turnContext } auto-synced from conversation history
  let hydratedMediaSig = '';
  let cuedIdx = 0;

  // Optical Image Inspector state
  let imageGallery = []; // [{ id, url, title, caption, source }]
  let imageIdx = 0;
  let imgZoom = 1;
  let imgRotate = 0;
  let imgFlipH = false;
  let imgPanX = 0;
  let imgPanY = 0;
  let imgReticle = true;
  let imgFilter = 'raw'; // 'raw' | 'contrast' | 'cyan'
  let imgNatural = { w: 0, h: 0 };
  let returnToDossierAfterImage = false;

  // Rich Image-Text / Document Dossier state
  let dossierShelf = []; // [{ id, kind, title, subtitle, format, content, blocks, url, weather, items, slides, slideIdx, createdAt }]
  let dossierIdx = 0;
  let dossierSurface = 'paper'; // 'paper' | 'dark'
  let dossierFontScale = 1;

  // 3D Engineering Wireframe state (Deck 04)
  let wireInstance = null;
  let wireModelObj = null;
  let wireCurrentEntry = null;
  let wireTurnHits = [];
  let wireSelectedPart = null;
  let wireUserOperate = true;
  let wireUserSpin = true;
  let wireScanOn = false;
  let wireExplodeVal = 0;
  let wirePendingSpin = false;
  let wireErrorMsg = '';

  const reducedQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  // Build Bay Root Shell (can teleport cleanly into fullscreen cinema wrapper without destroying state)
  const bayEl = document.createElement('div');
  bayEl.className = 'we2-bay';
  bayEl.dataset.deck = activeDeck;
  bayEl.innerHTML = `
    <header class="we2-bay__head">
      <div class="we2-bay__decks" role="tablist" aria-label="光学检视舱分区">
        <button type="button" class="we2-bay__deck-btn" role="tab" data-bay-deck="media" aria-selected="true">
          <span class="we2-bay__deck-idx">01</span><span data-i18n="bay.deck.media">媒体</span>
        </button>
        <button type="button" class="we2-bay__deck-btn" role="tab" data-bay-deck="image" aria-selected="false">
          <span class="we2-bay__deck-idx">02</span><span data-i18n="bay.deck.image">影像</span>
          <em class="we2-bay__count" data-bay-img-count hidden>0</em>
        </button>
        <button type="button" class="we2-bay__deck-btn" role="tab" data-bay-deck="dossier" aria-selected="false">
          <span class="we2-bay__deck-idx">03</span><span data-i18n="bay.deck.dossier">图文</span>
          <em class="we2-bay__count" data-bay-doc-count hidden>0</em>
        </button>
        <button type="button" class="we2-bay__deck-btn" role="tab" data-bay-deck="wire" aria-selected="false">
          <span class="we2-bay__deck-idx">04</span><span data-i18n="bay.deck.wire">线框</span>
          <em class="we2-bay__count" data-bay-wire-count hidden>0</em>
        </button>
      </div>
      <div class="we2-bay__head-acts">
        <input type="file" data-bay-local-file hidden accept="image/*,.md,.txt,.json,.csv,.pdf,.log,.html,.py,.js,.ts">
        <button type="button" class="we2-key we2-moss-key-xs" data-bay-load-local title="载入本地图片、Markdown、文本或 PDF">+ 载入</button>
        <button type="button" class="we2-key we2-moss-key-xs" data-bay-expand aria-pressed="false" title="切换全幅影院光学复核台">⤢ 全幅</button>
        <button type="button" class="we2-key we2-moss-key-xs" data-bay-close title="返回运维面板 OPS">✕</button>
      </div>
    </header>

    <div class="we2-bay__body">
      <!-- ═══ DECK 01: MEDIA PLAYER ═══ -->
      <section class="we2-bay__pane we2-bay-media we2-moss-scroll" data-bay-pane="media">
        <div class="we2-bm-main-col">
        <div class="we2-bm-hero we2-corners">
          <div class="we2-bm-cover" data-bm-cover>
            <div class="we2-bm-cover__emblem" aria-hidden="true">
              <i class="we2-bm-cover__cross" aria-hidden="true"></i>
              <span>550W</span>
              <small>ACOUSTIC</small>
            </div>
            <img class="we2-bm-cover__img" data-bm-cover-img alt="" referrerpolicy="no-referrer" hidden>
          </div>
          <div class="we2-bm-meta">
            <div class="we2-bm-meta__top">
              <span class="we2-tag" data-bm-source data-state="idle">STANDBY</span>
              <span class="we2-bm-state" data-bm-state>未挂载音轨</span>
            </div>
            <h3 class="we2-bm-title" data-bm-title>550W 独立声学播放舱</h3>
            <p class="we2-bm-artist" data-bm-artist>与对话流解耦 · 支持无损曲库、LRC 同步歌词与 Bilibili 剧场</p>
          </div>
        </div>

        <!-- Live Acoustic Visualizer OR 16:9 Bilibili Stage -->
        <div class="we2-bm-visual-box we2-field" data-bm-visual-box>
          <div class="we2-bm-viz-bar">
            <span class="we2-label">ACOUSTIC TELEMETRY · 550W-AUD</span>
            <div class="we2-keys" data-joined role="group" aria-label="声学测绘仪器模式">
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-viz="needle" aria-pressed="true">针谱</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-viz="envelope" aria-pressed="false">包络</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-viz="phase" aria-pressed="false">相位</button>
            </div>
          </div>
          <canvas class="we2-bm-canvas" data-bm-canvas aria-label="550W 声学测绘示波器"></canvas>
        </div>

        <div class="we2-bm-bili-box" data-bm-bili-box hidden>
          <div class="we2-bm-bili-stage" data-bm-bili-stage></div>
          <div class="we2-bm-bili-bar">
            <div class="we2-bm-bili-pages" data-bm-bili-pages></div>
            <div class="we2-keys" data-joined>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-bili-reset>00:00</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-bili-fwd>+30s</button>
            </div>
          </div>
        </div>

        <!-- Scrub Timeline + Transport Console -->
        <div class="we2-bm-transport" data-bm-transport>
          <div class="we2-bm-scrub-row">
            <span class="we2-bm-tc we2-num" data-bm-cur>00:00</span>
            <div class="we2-bm-scrub" data-bm-scrub role="slider" tabindex="0" aria-label="播放进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
              <span class="we2-bm-scrub__ticks" aria-hidden="true"></span>
              <i class="we2-bm-scrub__fill" data-bm-scrub-fill></i>
              <b class="we2-bm-scrub__head" data-bm-scrub-head></b>
            </div>
            <span class="we2-bm-tc we2-num" data-bm-dur>00:00</span>
          </div>
          <div class="we2-bm-controls">
            <div class="we2-keys" data-joined>
              <button type="button" class="we2-key we2-moss-key-sm" data-bm-prev title="上一首">‹</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-tone="primary" data-bm-play title="播放 / 暂停">▶ 播放</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-bm-next title="下一首">›</button>
            </div>
            <div class="we2-keys" data-joined>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-speed title="切换倍速">1x</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-sleep title="睡眠定时淡出">定时</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-stop title="停止并清空播放舱">停播</button>
            </div>
            <label class="we2-bm-vol" title="音量调节">
              <span class="we2-label">VOL</span>
              <input type="range" min="0" max="100" value="100" data-bm-vol aria-label="媒体音量">
            </label>
          </div>
        </div>
        </div>

        <div class="we2-bm-side-col">
          <!-- Synchronized LRC Lyrics Stage -->
          <div class="we2-bm-lrc" data-bm-lrc hidden>
            <div class="we2-bm-lrc__head">
              <span class="we2-label">SYNC LYRICS · LRC 时码字幕</span>
              <span class="we2-tag" data-state="live" data-bm-lrc-count>0 LINES</span>
            </div>
            <div class="we2-bm-lrc__list we2-moss-scroll" data-bm-lrc-list></div>
          </div>

          <!-- Track Queue OR Empty Quick-Launch -->
          <div class="we2-bm-queue-wrap">
            <div class="we2-section" data-tone="ueg">
              <span class="we2-section__idx">Q</span>
              <span class="we2-section__title"><b>播放队列</b><span>TRACK QUEUE</span></span>
              <span class="we2-section__rule"></span>
              <span class="we2-section__meta" data-bm-q-count>0 TRACKS</span>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-random>随机点播</button>
            </div>
            <div class="we2-bm-queue" data-bm-queue></div>
          </div>
        </div>
      </section>

      <!-- ═══ DECK 02: NORTH-ARC OPTICAL IMAGE INSPECTOR ═══ -->
      <section class="we2-bay__pane we2-bay-img" data-bay-pane="image" hidden>
        <div class="we2-bi-toolbar">
          <div class="we2-keys" data-joined role="group" aria-label="光学倍率">
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-lens="fit" aria-pressed="true">FIT</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-lens="1" aria-pressed="false">1:1</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-lens="2" aria-pressed="false">2× 局部</button>
          </div>
          <div class="we2-keys" data-joined>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-zoom="-0.25" title="缩小">−</button>
            <span class="we2-bi-pct we2-num" data-bi-pct>100%</span>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-zoom="0.25" title="放大">+</button>
          </div>
          <div class="we2-keys" data-joined>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-rot title="顺时针旋转 90°">↻ 90°</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-flip aria-pressed="false" title="水平镜像">⇄</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-reticle aria-pressed="true" title="十字标尺叠层">标尺</button>
          </div>
          <div class="we2-keys" data-joined role="group" aria-label="光学滤镜">
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-filter="raw" aria-pressed="true">原片</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-filter="contrast" aria-pressed="false">增强</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-filter="cyan" aria-pressed="false">蓝图</button>
          </div>
        </div>

        <div class="we2-bi-stage we2-field we2-corners" data-bi-stage data-reticle="true" data-filter="raw">
          <div class="we2-ruler we2-bi-ruler-x" aria-hidden="true"></div>
          <div class="we2-ruler we2-bi-ruler-y" data-axis="y" aria-hidden="true"></div>
          <div class="we2-bi-crosshair" aria-hidden="true"></div>
          <div class="we2-bi-canvas-wrap" data-bi-pan-wrap>
            <img class="we2-bi-img" data-bi-img alt="" hidden draggable="false">
            <div class="we2-bi-empty" data-bi-empty>
              <span class="we2-code-badge" data-tone="ueg">OPTICAL BAY · NO FRAME</span>
              <p>点击对话中任意影像、截图或拖入本地图片，在此进入北弧光学倍率与标尺复核。</p>
              <div class="we2-keys">
                <button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" data-bi-pick>选择本地影像</button>
                <button type="button" class="we2-key we2-moss-key-sm" data-bi-capture>截屏入舱 ALT+S</button>
              </div>
            </div>
          </div>
          <div class="we2-bi-hud-top">
            <span class="we2-bi-hud-id" data-bi-hud-id>OPTIC · STANDBY</span>
            <span class="we2-bi-hud-xy we2-num" data-bi-hud-xy>X:--- Y:---</span>
          </div>
          <button type="button" class="we2-key we2-moss-key-xs we2-bi-back-doc" data-bi-back-doc hidden>← 返回图文档案</button>
        </div>

        <div class="we2-bi-foot">
          <div class="we2-bi-caption" data-bi-caption>未载入影像帧</div>
          <div class="we2-keys">
            <a class="we2-key we2-moss-key-xs" data-bi-raw href="#" target="_blank" rel="noopener noreferrer" hidden>原图</a>
          </div>
        </div>

        <div class="we2-bi-strip we2-moss-scroll" data-bi-strip aria-label="影像帧胶片索引"></div>
      </section>

      <!-- ═══ DECK 03: RICH IMAGE-TEXT / ARCHIVAL PAPER DOSSIER VIEWER ═══ -->
      <section class="we2-bay__pane we2-bay-doc" data-bay-pane="dossier" hidden>
        <div class="we2-bd-toolbar">
          <div class="we2-keys" data-joined role="group" aria-label="档案纸面切换">
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-surface="paper" aria-pressed="true" title="北弧实体档案纸样式">档案纸</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-surface="dark" aria-pressed="false" title="冷黑终端暗底">暗底</button>
          </div>
          <div class="we2-keys" data-joined>
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-font="-1" title="缩小字号">A−</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-font="1" title="放大字号">A+</button>
          </div>
          <div class="we2-keys" data-joined>
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-copy>复制</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-export>导出 .md</button>
            <a class="we2-key we2-moss-key-xs" data-bd-ext href="#" target="_blank" rel="noopener noreferrer" hidden>外部</a>
          </div>
        </div>

        <div class="we2-bd-shelf we2-moss-scroll" data-bd-shelf hidden aria-label="已打开档案切换"></div>

        <div class="we2-bd-viewport we2-moss-scroll" data-bd-viewport data-surface="paper">
          <article class="we2-bd-sheet" data-bd-sheet>
            <div class="we2-bd-empty">
              <span class="we2-code-badge" data-tone="ueg">NORTH ARC · DOSSIER ARCHIVE</span>
              <h3>图文档案阅览舱就绪</h3>
              <p>点击任意文档附件、气象预报、长图文回复的「档案阅览」，或直接拖入本地 <code>.md / .txt / .pdf</code> 文件，即可脱离聊天框独立精读。</p>
            </div>
          </article>
        </div>
      </section>

      <!-- ═══ DECK 04: 3D ENGINEERING WIREFRAME STAGE ═══ -->
      <section class="we2-bay__pane we2-bay-wire we2-moss-scroll" data-bay-pane="wire" hidden>
        <div class="we2-bw-main-col">
          <div class="we2-bw-toolbar">
            <div class="we2-keys" data-joined role="group" aria-label="Wireframe motion controls">
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-replay data-i18n="bay.wire.replay" title="Replay 1.8s CAD build">重播生长</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-operate data-i18n="bay.wire.operate" aria-pressed="true" title="Toggle mechanism drive">机械运转</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-spin data-i18n="bay.wire.spin" aria-pressed="true" title="Toggle turntable spin">旋转</button>
            </div>
            <div class="we2-keys" data-joined role="group" aria-label="Wireframe inspection tools">
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-scan data-i18n="bay.wire.scan" aria-pressed="false" title="Section scan">剖扫 SCAN</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-explode data-i18n="bay.wire.explode" aria-pressed="false" title="Exploded view">爆炸分解 EXPLODE</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-reset data-i18n="bay.wire.reset" title="Reset view, scan & explode">复位</button>
            </div>
          </div>

          <div class="we2-bw-sliders">
            <label class="we2-bw-slider-row">
              <span class="we2-label">SCAN</span>
              <input type="range" min="0" max="100" value="0" data-bw-scan-range aria-label="Scan cut position">
              <span class="we2-num" data-bw-scan-pct>0%</span>
            </label>
            <label class="we2-bw-slider-row">
              <span class="we2-label">EXPLODE</span>
              <input type="range" min="0" max="100" value="0" data-bw-explode-range aria-label="Explode factor">
              <span class="we2-num" data-bw-explode-pct>0%</span>
            </label>
          </div>

          <div class="we2-bw-stage we2-field we2-corners" data-bw-stage>
            <div class="we2-bw-hud-top">
              <span class="we2-tag" data-bw-status data-state="idle">STANDBY</span>
              <span class="we2-bw-drive-tag" data-bw-drive-tag>WE2 · 3D WIRE</span>
            </div>
            <canvas class="we2-bw-canvas" data-bw-canvas aria-label="3D Engineering Wireframe Stage"></canvas>
            <div class="we2-bw-build-bar" data-bw-build-bar hidden>
              <i class="we2-bw-build-bar__fill" data-bw-build-fill></i>
            </div>
            <div class="we2-bw-fallback" data-bw-fallback hidden>
              <span class="we2-code-badge" data-tone="signal">WIREFRAME · ARCHIVE FALLBACK</span>
              <h3 data-bw-fallback-title data-i18n="bay.wire.fallback_title">工程档案文字视图</h3>
              <p class="we2-bw-fallback__msg" data-bw-fallback-msg></p>
              <p class="we2-bw-fallback__note" data-bw-fallback-note></p>
            </div>
            <div class="we2-bw-hud-bot">
              <span data-i18n="bay.wire.hint">拖拽旋转 · 滚轮缩放 · 点选部件</span>
              <span class="we2-bw-part-hud" data-bw-part-hud>—</span>
            </div>
          </div>
        </div>

        <div class="we2-bw-side-col">
          <div class="we2-bw-info we2-corners" data-bw-info>
            <div class="we2-bw-info__meta">
              <span class="we2-tag" data-bw-badge data-state="idle">CATALOGUE</span>
              <span class="we2-bw-film" data-bw-film>WE2</span>
              <span class="we2-code-badge" data-tone="ueg" data-bw-score hidden>SAG</span>
            </div>
            <h3 class="we2-bw-info__title" data-bw-title>3D 工程线框检视舱</h3>
            <p class="we2-bw-info__en" data-bw-en>Select a wireframe model from SAG hits or catalogue</p>
            <p class="we2-bw-info__note" data-bw-note>未命中回合线框时，可直接从下方 12 套工程线框档案目录一键切换预览。</p>
            <div class="we2-bw-part-detail" data-bw-part-detail hidden></div>
          </div>

          <div class="we2-bw-parts-wrap">
            <div class="we2-section" data-tone="ueg">
              <span class="we2-section__idx">P</span>
              <span class="we2-section__title"><b data-i18n="bay.wire.parts_title">部件拆解</b><span>PARTS</span></span>
              <span class="we2-section__rule"></span>
              <span class="we2-section__meta" data-bw-parts-count>0 PARTS</span>
            </div>
            <div class="we2-bw-parts" data-bw-parts></div>
          </div>

          <div class="we2-bw-cat-wrap">
            <div class="we2-section" data-tone="ueg">
              <span class="we2-section__idx">C</span>
              <span class="we2-section__title"><b data-i18n="bay.wire.cat_title">工程线框目录</b><span>12 MODELS</span></span>
              <span class="we2-section__rule"></span>
              <span class="we2-section__meta" data-bw-cat-count>12 MODELS</span>
            </div>
            <div class="we2-bw-catalogue" data-bw-catalogue></div>
          </div>
        </div>
      </section>
    </div>
  `;

  // Full-stage cinema modal host (teleports bayEl inside without recreating iframes/canvases!)
  const cinemaWrap = document.createElement('div');
  cinemaWrap.className = 'we2-bay-cinema';
  cinemaWrap.hidden = true;
  cinemaWrap.innerHTML = '<div class="we2-bay-cinema__backdrop" data-cinema-backdrop></div><div class="we2-bay-cinema__frame" data-cinema-frame></div>';
  document.body.append(cinemaWrap);
  const cinemaFrame = cinemaWrap.querySelector('[data-cinema-frame]');
  cinemaWrap.querySelector('[data-cinema-backdrop]')?.addEventListener('click', () => setExpanded(false));

  hostEl.replaceChildren(bayEl);
  applyLocale(bayEl);

  // DOM References
  const deckBtns = [...bayEl.querySelectorAll('[data-bay-deck]')];
  const deckPanes = [...bayEl.querySelectorAll('[data-bay-pane]')];
  const imgCountEl = bayEl.querySelector('[data-bay-img-count]');
  const docCountEl = bayEl.querySelector('[data-bay-doc-count]');
  const wireCountEl = bayEl.querySelector('[data-bay-wire-count]');
  const localFileInput = bayEl.querySelector('[data-bay-local-file]');
  const loadLocalBtn = bayEl.querySelector('[data-bay-load-local]');
  const expandBtn = bayEl.querySelector('[data-bay-expand]');
  const closeBtn = bayEl.querySelector('[data-bay-close]');

  // Media DOM
  const bmCoverImg = bayEl.querySelector('[data-bm-cover-img]');
  const bmCoverBox = bayEl.querySelector('[data-bm-cover]');
  const bmSourceEl = bayEl.querySelector('[data-bm-source]');
  const bmStateEl = bayEl.querySelector('[data-bm-state]');
  const bmTitleEl = bayEl.querySelector('[data-bm-title]');
  const bmArtistEl = bayEl.querySelector('[data-bm-artist]');
  const bmVisualBox = bayEl.querySelector('[data-bm-visual-box]');
  const bmCanvas = bayEl.querySelector('[data-bm-canvas]');
  const bmVizBtns = [...bayEl.querySelectorAll('[data-bm-viz]')];
  const bmBiliBox = bayEl.querySelector('[data-bm-bili-box]');
  const bmBiliStage = bayEl.querySelector('[data-bm-bili-stage]');
  const bmBiliPages = bayEl.querySelector('[data-bm-bili-pages]');
  const bmBiliReset = bayEl.querySelector('[data-bm-bili-reset]');
  const bmBiliFwd = bayEl.querySelector('[data-bm-bili-fwd]');
  const bmTransport = bayEl.querySelector('[data-bm-transport]');
  const bmCurEl = bayEl.querySelector('[data-bm-cur]');
  const bmDurEl = bayEl.querySelector('[data-bm-dur]');
  const bmScrubEl = bayEl.querySelector('[data-bm-scrub]');
  const bmScrubFill = bayEl.querySelector('[data-bm-scrub-fill]');
  const bmScrubHead = bayEl.querySelector('[data-bm-scrub-head]');
  const bmPrevBtn = bayEl.querySelector('[data-bm-prev]');
  const bmPlayBtn = bayEl.querySelector('[data-bm-play]');
  const bmNextBtn = bayEl.querySelector('[data-bm-next]');
  const bmSpeedBtn = bayEl.querySelector('[data-bm-speed]');
  const bmSleepBtn = bayEl.querySelector('[data-bm-sleep]');
  const bmStopBtn = bayEl.querySelector('[data-bm-stop]');
  const bmVolInput = bayEl.querySelector('[data-bm-vol]');
  const bmLrcBox = bayEl.querySelector('[data-bm-lrc]');
  const bmLrcCount = bayEl.querySelector('[data-bm-lrc-count]');
  const bmLrcList = bayEl.querySelector('[data-bm-lrc-list]');
  const bmQCount = bayEl.querySelector('[data-bm-q-count]');
  const bmQueueEl = bayEl.querySelector('[data-bm-queue]');
  const bmRandomBtn = bayEl.querySelector('[data-bm-random]');

  // Image DOM
  const biStage = bayEl.querySelector('[data-bi-stage]');
  const biPanWrap = bayEl.querySelector('[data-bi-pan-wrap]');
  const biImg = bayEl.querySelector('[data-bi-img]');
  const biEmpty = bayEl.querySelector('[data-bi-empty]');
  const biPickBtn = bayEl.querySelector('[data-bi-pick]');
  const biPctEl = bayEl.querySelector('[data-bi-pct]');
  const biHudId = bayEl.querySelector('[data-bi-hud-id]');
  const biHudXy = bayEl.querySelector('[data-bi-hud-xy]');
  const biCaption = bayEl.querySelector('[data-bi-caption]');
  const biRawLink = bayEl.querySelector('[data-bi-raw]');
  const biStrip = bayEl.querySelector('[data-bi-strip]');
  const biBackDocBtn = bayEl.querySelector('[data-bi-back-doc]');
  const biLensBtns = [...bayEl.querySelectorAll('[data-bi-lens]')];
  const biZoomBtns = [...bayEl.querySelectorAll('[data-bi-zoom]')];
  const biRotBtn = bayEl.querySelector('[data-bi-rot]');
  const biFlipBtn = bayEl.querySelector('[data-bi-flip]');
  const biReticleBtn = bayEl.querySelector('[data-bi-reticle]');
  const biFilterBtns = [...bayEl.querySelectorAll('[data-bi-filter]')];

  // Dossier DOM
  const bdSurfaceBtns = [...bayEl.querySelectorAll('[data-bd-surface]')];
  const bdFontBtns = [...bayEl.querySelectorAll('[data-bd-font]')];
  const bdCopyBtn = bayEl.querySelector('[data-bd-copy]');
  const bdExportBtn = bayEl.querySelector('[data-bd-export]');
  const bdExtLink = bayEl.querySelector('[data-bd-ext]');
  const bdShelfEl = bayEl.querySelector('[data-bd-shelf]');
  const bdViewport = bayEl.querySelector('[data-bd-viewport]');
  const bdSheet = bayEl.querySelector('[data-bd-sheet]');

  // Wireframe DOM (Deck 04)
  const bwReplayBtn = bayEl.querySelector('[data-bw-replay]');
  const bwOperateBtn = bayEl.querySelector('[data-bw-operate]');
  const bwSpinBtn = bayEl.querySelector('[data-bw-spin]');
  const bwScanBtn = bayEl.querySelector('[data-bw-scan]');
  const bwExplodeBtn = bayEl.querySelector('[data-bw-explode]');
  const bwResetBtn = bayEl.querySelector('[data-bw-reset]');
  const bwScanRange = bayEl.querySelector('[data-bw-scan-range]');
  const bwScanPctEl = bayEl.querySelector('[data-bw-scan-pct]');
  const bwExplodeRange = bayEl.querySelector('[data-bw-explode-range]');
  const bwExplodePctEl = bayEl.querySelector('[data-bw-explode-pct]');
  const bwStageEl = bayEl.querySelector('[data-bw-stage]');
  const bwStatusEl = bayEl.querySelector('[data-bw-status]');
  const bwDriveTagEl = bayEl.querySelector('[data-bw-drive-tag]');
  const bwCanvas = bayEl.querySelector('[data-bw-canvas]');
  const bwBuildBar = bayEl.querySelector('[data-bw-build-bar]');
  const bwBuildFill = bayEl.querySelector('[data-bw-build-fill]');
  const bwFallbackEl = bayEl.querySelector('[data-bw-fallback]');
  const bwFallbackTitleEl = bayEl.querySelector('[data-bw-fallback-title]');
  const bwFallbackMsgEl = bayEl.querySelector('[data-bw-fallback-msg]');
  const bwFallbackNoteEl = bayEl.querySelector('[data-bw-fallback-note]');
  const bwPartHudEl = bayEl.querySelector('[data-bw-part-hud]');
  const bwBadgeEl = bayEl.querySelector('[data-bw-badge]');
  const bwFilmEl = bayEl.querySelector('[data-bw-film]');
  const bwScoreEl = bayEl.querySelector('[data-bw-score]');
  const bwTitleEl = bayEl.querySelector('[data-bw-title]');
  const bwEnEl = bayEl.querySelector('[data-bw-en]');
  const bwNoteEl = bayEl.querySelector('[data-bw-note]');
  const bwPartDetailEl = bayEl.querySelector('[data-bw-part-detail]');
  const bwPartsCountEl = bayEl.querySelector('[data-bw-parts-count]');
  const bwPartsEl = bayEl.querySelector('[data-bw-parts]');
  const bwCatCountEl = bayEl.querySelector('[data-bw-cat-count]');
  const bwCatalogueEl = bayEl.querySelector('[data-bw-catalogue]');

  /* ── Deck Switch & Cinema Expand ── */
  function syncCounts() {
    if (imgCountEl) {
      imgCountEl.hidden = imageGallery.length === 0;
      imgCountEl.textContent = String(imageGallery.length);
    }
    if (docCountEl) {
      docCountEl.hidden = dossierShelf.length === 0;
      docCountEl.textContent = String(dossierShelf.length);
    }
    if (wireCountEl) {
      wireCountEl.hidden = wireTurnHits.length === 0;
      wireCountEl.textContent = String(wireTurnHits.length);
    }
  }

  function setDeck(next) {
    const valid = ['media', 'image', 'dossier', 'wire'].includes(next) ? next : 'media';
    activeDeck = valid;
    bayEl.dataset.deck = valid;
    deckBtns.forEach((b) => b.setAttribute('aria-selected', String(b.dataset.bayDeck === valid)));
    deckPanes.forEach((p) => { p.hidden = p.dataset.bayPane !== valid; });
    if (valid === 'image') renderImageDeck();
    if (valid === 'dossier') renderDossierDeck();
    if (valid === 'wire') {
      if (!wireCurrentEntry && !wireErrorMsg) {
        const seed = wireTurnHits[0] || catalogue.find((c) => c.id === 'quantum550w') || catalogue[0];
        if (seed) loadWireModel(seed, { autoAnimate: true });
      } else {
        renderWireCatalogue();
      }
      if (isVisible) resumeWireMotion();
    } else {
      pauseWireMotion();
    }
    telemetryVox?.setBayMediaVisible?.(isVisible && activeDeck === 'media');
    if (isVisible && valid === 'media') startVizLoop();
    else stopVizLoop();
  }

  function setVisible(vis) {
    isVisible = Boolean(vis);
    telemetryVox?.setBayMediaVisible?.(isVisible && activeDeck === 'media');
    if (isVisible && activeDeck === 'media') startVizLoop();
    else stopVizLoop();
    if (isVisible && activeDeck === 'wire') resumeWireMotion();
    else pauseWireMotion();
  }

  function setExpanded(next) {
    const want = Boolean(next);
    if (isExpanded === want) return;
    isExpanded = want;
    bayEl.dataset.expanded = String(isExpanded);
    if (expandBtn) {
      expandBtn.setAttribute('aria-pressed', String(isExpanded));
      expandBtn.textContent = isExpanded ? '⤡ 停靠' : '⤢ 全幅';
    }
    if (isExpanded) {
      cinemaFrame?.replaceChildren(bayEl);
      cinemaWrap.hidden = false;
      setVisible(true);
    } else {
      cinemaWrap.hidden = true;
      hostEl.replaceChildren(bayEl);
  applyLocale(bayEl);
    }
    if (activeDeck === 'media') {
      drawVizFrame();
      requestAnimationFrame(() => drawVizFrame());
    } else if (activeDeck === 'wire' && wireInstance) {
      requestAnimationFrame(() => {
        if (!destroyed && wireInstance) {
          wireInstance._size?.();
          wireInstance.render();
        }
      });
    }
  }

  /* ── DECK 01: MEDIA VISUALIZER & RENDERER ── */
  function stopVizLoop() {
    if (vizRaf) { cancelAnimationFrame(vizRaf); vizRaf = 0; }
  }

  function drawVizFrame() {
    if (!bmCanvas || destroyed) return;
    const rect = bmCanvas.getBoundingClientRect();
    const w = Math.max(220, Math.round(rect.width || 380));
    const h = Math.max(96, Math.round(rect.height || 112));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (bmCanvas.width !== pw || bmCanvas.height !== ph) {
      bmCanvas.width = pw;
      bmCanvas.height = ph;
    }
    const ctx = bmCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cs = getComputedStyle(bmCanvas);
    const tok = (n, fb) => cs.getPropertyValue(n).trim() || fb;
    const cVoid = tok('--we2-void', '#030507');
    const cLine1 = tok('--we2-line-1', '#182029');
    const cLine2 = tok('--we2-line-2', '#283340');
    const cLine3 = tok('--we2-line-3', '#506173');
    const cUeg = tok('--we2-ueg', '#7bc9e8');
    const cEye = tok('--we2-eye', '#e5281b');
    const cInk = tok('--we2-ink', '#f5f8fa');
    const cDim = tok('--we2-dim', '#8c9ba8');
    const cFaint = tok('--we2-faint', '#52606d');

    ctx.fillStyle = cVoid;
    ctx.fillRect(0, 0, w, h);

    const playing = Boolean(mediaSnap?.playing);
    const raw = mediaSnap?.spectrum;
    const vals = new Float32Array(NEEDLE_COUNT);
    let hasSignal = false;
    if (raw && raw.length) {
      for (let i = 0; i < NEEDLE_COUNT; i += 1) {
        const pos = (i / (NEEDLE_COUNT - 1)) * (raw.length - 1);
        const i0 = Math.floor(pos);
        const i1 = Math.min(raw.length - 1, i0 + 1);
        const f = pos - i0;
        const v = (Number(raw[i0]) || 0) * (1 - f) + (Number(raw[i1]) || 0) * f;
        if (v > 0.015) hasSignal = true;
        vals[i] = Math.min(1, Math.max(0, v));
      }
    }
    if (!hasSignal) {
      for (let i = 0; i < NEEDLE_COUNT; i += 1) {
        const u = i / (NEEDLE_COUNT - 1);
        const centerBell = Math.exp(-Math.pow((u - 0.5) * 2.15, 2));
        if (playing) {
          const h1 = 0.45 + 0.55 * Math.abs(Math.sin(vizPhase * 2.1 + i * 0.23));
          const h2 = 0.5 + 0.5 * Math.cos(vizPhase * 1.35 - i * 0.41);
          const spike = Math.exp(-Math.pow((u - (0.34 + 0.32 * Math.sin(vizPhase * 0.55))) * 9, 2)) * 0.42;
          vals[i] = Math.min(1, 0.06 + centerBell * h1 * h2 * 0.72 + spike);
        } else {
          vals[i] = 0.03 + centerBell * (0.09 + 0.05 * Math.abs(Math.sin(vizPhase * 0.7 + i * 0.19)));
        }
      }
    }

    // Compute acoustic metrics (RMS, Peak band, dBFS, Hz)
    let sumSq = 0;
    let peakVal = 0;
    let peakIdx = Math.floor(NEEDLE_COUNT * 0.45);
    for (let i = 0; i < NEEDLE_COUNT; i += 1) {
      const v = vals[i];
      sumSq += v * v;
      if (v > peakVal) { peakVal = v; peakIdx = i; }
      peakHold[i] = v >= peakHold[i] ? v : Math.max(0, peakHold[i] - (playing ? 0.014 : 0.02));
    }
    const rms = Math.sqrt(sumSq / NEEDLE_COUNT);
    const dbVal = rms > 0.004 ? Math.max(-48, Math.round((20 * Math.log10(rms) - 2) * 10) / 10) : -48.0;
    const peakHz = Math.round(60 * Math.pow(260, peakIdx / (NEEDLE_COUNT - 1)));
    const peakHzLabel = peakHz >= 1000 ? `${(peakHz / 1000).toFixed(2)}kHz` : `${peakHz}Hz`;

    // Advance rolling envelope tape
    envSampleAccum += playing ? 1 : 0.35;
    if (envSampleAccum >= 1) {
      envSampleAccum = 0;
      for (let i = 0; i < envHistory.length - 1; i += 1) envHistory[i] = envHistory[i + 1];
      envHistory[envHistory.length - 1] = Math.min(1, rms * 1.35 + peakVal * 0.25);
    }

    const curSec = Number(mediaSnap?.currentTime || 0);
    const durSec = Number(mediaSnap?.duration || 0);
    const prog = durSec > 0 ? Math.min(1, Math.max(0, curSec / durSec)) : 0;

    if (vizMode === 'needle') {
      /* ── 1. WE2 FINE-BAND HAIRLINE NEEDLE COMB (instrument-motion 00:44-00:45.5) ── */
      const padL = 8;
      const padR = 8;
      const topY = 16;
      const botY = h - 16;
      const midY = Math.round((topY + botY) * 0.5) + 0.5;
      const halfSpan = Math.max(12, (botY - topY) * 0.5 - 3);
      const plotW = w - padL - padR;

      // Calibrated coordinate hairlines + dashed -6dB reference guides
      ctx.strokeStyle = cLine1;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, midY);
      ctx.lineTo(w - padR, midY);
      for (let g = 1; g < 6; g += 1) {
        const gx = Math.round(padL + (plotW * g) / 6) + 0.5;
        ctx.moveTo(gx, topY);
        ctx.lineTo(gx, botY);
      }
      ctx.stroke();

      ctx.save();
      ctx.strokeStyle = cLine2;
      ctx.setLineDash([2, 4]);
      const limOff = Math.round(halfSpan * 0.72);
      ctx.beginPath();
      ctx.moveTo(padL, midY - limOff);
      ctx.lineTo(w - padR, midY - limOff);
      ctx.moveTo(padL, midY + limOff);
      ctx.lineTo(w - padR, midY + limOff);
      ctx.stroke();
      ctx.restore();

      // 96 ultra-crisp 1px symmetrical needles + mechanical peak-hold caps
      for (let i = 0; i < NEEDLE_COUNT; i += 1) {
        const u = i / (NEEDLE_COUNT - 1);
        const x = Math.round(padL + u * plotW);
        const v = vals[i];
        const amp = Math.max(1, Math.round(v * halfSpan));
        const isPeak = i === peakIdx && playing && peakVal > 0.12;
        const centerDist = Math.abs(u - 0.5) * 2;
        ctx.fillStyle = isPeak ? cInk : v > 0.45 || centerDist < 0.24 ? cInk : v > 0.18 ? cUeg : cLine3;
        ctx.globalAlpha = isPeak ? 1 : 0.35 + v * 0.65;
        ctx.fillRect(x, Math.round(midY - amp), 1, amp * 2 + 1);

        // Stepped mechanical peak-hold cap above & below
        const pk = Math.round(peakHold[i] * halfSpan);
        if (pk > amp + 2) {
          ctx.fillStyle = cUeg;
          ctx.globalAlpha = 0.75;
          ctx.fillRect(x, Math.round(midY - pk), 1, 1);
          ctx.fillRect(x, Math.round(midY + pk), 1, 1);
        }
      }
      ctx.globalAlpha = 1;

      // Single surgical crimson resonance-lock crosshair on dominant frequency peak
      const px = Math.round(padL + (peakIdx / (NEEDLE_COUNT - 1)) * plotW) + 0.5;
      const py = Math.round(midY - peakVal * halfSpan) + 0.5;
      ctx.save();
      ctx.strokeStyle = cEye;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(px, topY);
      ctx.lineTo(px, botY);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeRect(Math.round(px) - 3, Math.round(py) - 3, 6, 6);
      ctx.restore();

      // Frequency scale ticks along bottom & live telemetry header
      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillStyle = cFaint;
      ctx.textBaseline = 'bottom';
      const freqMarks = ['60Hz', '250Hz', '1kHz', '4kHz', '16kHz'];
      freqMarks.forEach((lbl, idx) => {
        const fx = padL + (plotW * idx) / (freqMarks.length - 1);
        ctx.textAlign = idx === 0 ? 'left' : idx === freqMarks.length - 1 ? 'right' : 'center';
        ctx.fillText(lbl, fx, h - 2);
      });
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillStyle = cDim;
      ctx.fillText(`COMB 96-PT · RMS ${dbVal.toFixed(1)}dB`, padL, 3);
      ctx.textAlign = 'right';
      ctx.fillStyle = playing ? cEye : cUeg;
      ctx.fillText(`PK ${peakHzLabel}`, w - padR, 3);
    } else if (vizMode === 'envelope') {
      /* ── 2. NORTH-ARC DUAL-ENVELOPE FLIGHT RECORDER + RED INTERSECTION LOCK (00:20) ── */
      const padL = 8;
      const padR = 8;
      const topY = 16;
      const botY = h - 14;
      const midY = Math.round((topY + botY) * 0.5) + 0.5;
      const halfSpan = Math.max(12, (botY - topY) * 0.5 - 3);
      const plotW = w - padL - padR;
      const count = envHistory.length;

      // Subtle vertical time-grid & center zero-datum
      ctx.strokeStyle = cLine1;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, midY);
      ctx.lineTo(w - padR, midY);
      for (let gx = padL + 40; gx < w - padR; gx += 40) {
        const x = Math.round(gx) + 0.5;
        ctx.moveTo(x, topY);
        ctx.lineTo(x, botY);
      }
      ctx.stroke();

      // Symmetrical filled cyan-tinted envelope + crisp 1px white upper/lower contours
      const yAt = (i) => Math.max(1.5, envHistory[i] * halfSpan);
      ctx.beginPath();
      for (let i = 0; i < count; i += 1) {
        const x = padL + (i / (count - 1)) * plotW;
        const y = midY - yAt(i);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      for (let i = count - 1; i >= 0; i -= 1) {
        const x = padL + (i / (count - 1)) * plotW;
        ctx.lineTo(x, midY + yAt(i));
      }
      ctx.closePath();
      ctx.fillStyle = cUeg;
      ctx.globalAlpha = 0.14;
      ctx.fill();
      ctx.globalAlpha = 1;

      // Internal 1px vertical sampling comb every 5px
      ctx.fillStyle = cUeg;
      ctx.globalAlpha = 0.34;
      for (let sx = padL + 2; sx < w - padR; sx += 5) {
        const idx = Math.min(count - 1, Math.round(((sx - padL) / plotW) * (count - 1)));
        const a = yAt(idx);
        ctx.fillRect(Math.round(sx), Math.round(midY - a), 1, Math.max(2, Math.round(a * 2)));
      }
      ctx.globalAlpha = 1;

      // Crisp 1px white upper & lower flight-recorder trace lines
      ctx.strokeStyle = cInk;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < count; i += 1) {
        const x = padL + (i / (count - 1)) * plotW;
        const y = midY - yAt(i);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      for (let i = 0; i < count; i += 1) {
        const x = padL + (i / (count - 1)) * plotW;
        const y = midY + yAt(i);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Track playhead cursor (if track has duration) + crimson intersection crosshair on live crest
      let crestIdx = count - 1;
      let crestVal = 0;
      for (let i = Math.floor(count * 0.6); i < count; i += 1) {
        if (envHistory[i] >= crestVal) { crestVal = envHistory[i]; crestIdx = i; }
      }
      const cx = Math.round(padL + (crestIdx / (count - 1)) * plotW) + 0.5;
      const cy = Math.round(midY - yAt(crestIdx)) + 0.5;
      ctx.save();
      ctx.strokeStyle = cEye;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, topY);
      ctx.lineTo(cx, botY);
      ctx.moveTo(padL, cy);
      ctx.lineTo(w - padR, cy);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = cEye;
      ctx.fillRect(Math.round(cx) - 2, Math.round(cy) - 2, 5, 5);
      ctx.restore();

      if (prog > 0) {
        const px = Math.round(padL + prog * plotW) + 0.5;
        ctx.strokeStyle = cUeg;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px, topY);
        ctx.lineTo(px, botY);
        ctx.stroke();
        ctx.fillStyle = cInk;
        ctx.fillRect(Math.round(px) - 2, topY, 4, 2);
        ctx.fillRect(Math.round(px) - 2, botY - 2, 4, 2);
      }

      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillStyle = cDim;
      ctx.fillText(`ENVELOPE TAPE · ${FMT_TIME(curSec)}/${durSec > 0 ? FMT_TIME(durSec) : '--:--'}`, padL, 3);
      ctx.textAlign = 'right';
      ctx.fillStyle = cEye;
      ctx.fillText(`CREST ${dbVal.toFixed(1)} dB`, w - padR, 3);
      ctx.textBaseline = 'bottom';
      ctx.textAlign = 'left';
      ctx.fillStyle = cFaint;
      ctx.fillText('0.0 dBFS REF', padL, h - 2);
      ctx.textAlign = 'right';
      ctx.fillText('CLICK WAVE TO SEEK', w - padR, h - 2);
    } else {
      /* ── 3. WIDESCREEN 3-ZONE OPTICAL PHASE-LOCK RETICLE (00:25.5-00:27 + 550W IRIS) ── */
      const cx = Math.round(w * 0.5) + 0.5;
      const cy = Math.round(h * 0.5) + 0.5;
      const maxR = Math.max(30, Math.min(h * 0.44, w * 0.24));
      const innerR = maxR * 0.46;
      const midR = maxR * 0.68;

      // Outer 36-tick aerospace azimuth bezel + inner dashed sync orbit
      ctx.strokeStyle = cLine2;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, maxR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      for (let i = 0; i < 36; i += 1) {
        const a = (i / 36) * Math.PI * 2 - Math.PI * 0.5;
        const major = i % 9 === 0;
        const r0 = maxR - (major ? 5 : 2.5);
        ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
        ctx.lineTo(cx + Math.cos(a) * maxR, cy + Math.sin(a) * maxR);
      }
      ctx.strokeStyle = cLine3;
      ctx.stroke();

      ctx.save();
      ctx.strokeStyle = cLine2;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.arc(cx, cy, midR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      // 72 radial 1px hairline acoustic spokes radiating from inner iris ring
      const spokes = 72;
      for (let i = 0; i < spokes; i += 1) {
        const a = (i / spokes) * Math.PI * 2 - Math.PI * 0.5 + vizPhase * 0.08;
        const bin = Math.floor((i / spokes) * NEEDLE_COUNT);
        const v = vals[bin];
        const r1 = innerR + 2;
        const r2 = r1 + Math.max(2, v * (maxR - innerR - 5));
        ctx.strokeStyle = v > 0.72 ? cEye : v > 0.35 ? cInk : cUeg;
        ctx.globalAlpha = 0.32 + v * 0.68;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // Inner counter-rotating vernier arc + orbiting white tracking square
      const sweepA = vizPhase * (playing ? 1.15 : 0.45);
      ctx.strokeStyle = cUeg;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(cx, cy, innerR, sweepA - 1.1, sweepA);
      ctx.stroke();
      const ox = cx + Math.cos(sweepA) * innerR;
      const oy = cy + Math.sin(sweepA) * innerR;
      ctx.fillStyle = cInk;
      ctx.fillRect(Math.round(ox) - 2, Math.round(oy) - 2, 4, 4);

      // Center optical dot
      ctx.fillStyle = playing ? cEye : cLine3;
      ctx.fillRect(Math.round(cx) - 2, Math.round(cy) - 2, 4, 4);

      // Left Flank: Calibrated L/R Segmented VU Meters (fills widescreen left cleanly!)
      const flankW = Math.max(68, Math.floor(cx - maxR - 18));
      if (flankW >= 58) {
        const lx = 10;
        const segs = 12;
        const segW = Math.max(3, Math.floor((flankW - 18) / segs) - 2);
        const lv = Math.min(1, rms * 1.45);
        const rv = Math.min(1, rms * 1.32 + Math.abs(Math.sin(vizPhase * 1.9)) * (playing ? 0.14 : 0.02));
        ctx.font = '600 9px "JetBrains Mono", monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillStyle = cDim;
        ctx.fillText('CH-L / CH-R', lx, 12);
        [
          ['L', lv, 30],
          ['R', rv, 46],
        ].forEach(([tag, level, y]) => {
          ctx.fillStyle = cFaint;
          ctx.fillText(tag, lx, y);
          const lit = Math.round(level * segs);
          for (let s = 0; s < segs; s += 1) {
            const sx = lx + 12 + s * (segW + 2);
            ctx.fillStyle = s < lit ? (s >= segs - 2 ? cEye : s >= segs - 4 ? cInk : cUeg) : cLine1;
            ctx.fillRect(sx, y + 1, segW, 7);
          }
        });
        ctx.fillStyle = cFaint;
        ctx.fillText('48.0 kHz · PCM', lx, h - 18);

        // Right Flank: Tabular Phase & Acoustic Telemetry
        const rx = w - 10;
        const phi = (0.3 + Math.abs(Math.sin(sweepA * 1.3)) * (playing ? 1.8 : 0.3)).toFixed(1);
        ctx.textAlign = 'right';
        ctx.fillStyle = cDim;
        ctx.fillText('PHASE LOCK', rx, 12);
        ctx.fillStyle = cInk;
        ctx.fillText(`Δφ ${phi}°`, rx, 28);
        ctx.fillStyle = cUeg;
        ctx.fillText(`PK ${peakHzLabel}`, rx, 44);
        ctx.fillStyle = playing ? cEye : cFaint;
        ctx.fillText(`${dbVal.toFixed(1)} dBFS`, rx, h - 18);
      }
    }
  }

  function tickViz() {
    vizRaf = 0;
    if (destroyed || !isVisible || activeDeck !== 'media') return;
    const frozen = document.documentElement?.dataset?.frozen === 'true' || reducedQuery.matches;
    if (!frozen && !document.hidden) {
      vizPhase += mediaSnap?.playing ? 0.08 : 0.03;
      drawVizFrame();
      vizRaf = requestAnimationFrame(tickViz);
    } else {
      drawVizFrame();
    }
  }

  function startVizLoop() {
    if (destroyed || vizRaf || !isVisible || activeDeck !== 'media') return;
    vizRaf = requestAnimationFrame(tickViz);
  }

  function renderMediaDeck(snap) {
    mediaSnap = snap || mediaSnap;
    const active = Boolean(mediaSnap.active);
    const isBili = Boolean(mediaSnap.isBili && mediaSnap.biliSrc);
    const hydratedList = Array.isArray(hydratedMedia?.items) ? hydratedMedia.items : [];
    if (cuedIdx >= hydratedList.length) cuedIdx = 0;
    const cuedTrack = !active ? (hydratedList[cuedIdx] || hydratedMedia?.selected || hydratedList[0] || null) : null;
    const cuedCount = hydratedList.length;

    if (bmSourceEl) {
      bmSourceEl.textContent = active
        ? String(mediaSnap.sourceLabel || 'MEDIA').toUpperCase()
        : (cuedTrack ? 'CUED' : 'STANDBY');
      bmSourceEl.dataset.state = !active ? (cuedTrack ? 'live' : 'idle') : isBili ? 'live' : mediaSnap.playing ? 'ok' : 'warn';
    }
    if (bmStateEl) {
      bmStateEl.textContent = !active
        ? (cuedTrack ? `已预装 ${cuedCount} 轨 · 点击播放启动` : '未挂载音轨')
        : isBili ? 'BILIBILI 视频剧场' : mediaSnap.playing ? 'PLAYING · 正在播放' : 'PAUSED · 已暂停';
    }
    if (bmTitleEl) {
      bmTitleEl.textContent = active
        ? (mediaSnap.title || '未命名音轨')
        : (cuedTrack ? (cuedTrack.title || cuedTrack.name || '待播音轨') : '550W 独立声学播放舱');
    }
    if (bmArtistEl) {
      bmArtistEl.textContent = active
        ? (mediaSnap.artist || 'MOSS 声学通道')
        : (cuedTrack
          ? `${cuedTrack.artist || 'MOSS 声学队列'} · 独立播放舱已就绪`
          : '与对话流解耦 · 支持无损曲库、LRC 同步歌词与 Bilibili 剧场');
    }

    const rawCover = safeUrl(active ? mediaSnap.coverUrl : (cuedTrack?.cover_url || cuedTrack?.album_art || cuedTrack?.cover || cuedTrack?.thumbnail));
    const cover = rawCover && !failedCoverUrls.has(rawCover) ? rawCover : '';
    if (bmCoverImg && bmCoverBox) {
      if (cover) {
        const curSrc = bmCoverImg.getAttribute('src') || '';
        const alreadyReady = loadedCoverUrls.has(cover) || (curSrc === cover && bmCoverImg.complete && bmCoverImg.naturalWidth > 0);
        if (curSrc !== cover) {
          bmCoverImg.hidden = true;
          bmCoverBox.dataset.hasCover = 'false';
          bmCoverImg.src = cover;
        }
        if (alreadyReady) {
          loadedCoverUrls.add(cover);
          bmCoverImg.hidden = false;
          bmCoverBox.dataset.hasCover = 'true';
        }
      } else {
        bmCoverImg.hidden = true;
        bmCoverBox.dataset.hasCover = 'false';
      }
      bmCoverBox.dataset.playing = String(Boolean(mediaSnap.playing));
    }

    // Toggle Acoustic Canvas vs Bilibili 16:9 Stage
    if (bmVisualBox) bmVisualBox.hidden = isBili;
    if (bmBiliBox) bmBiliBox.hidden = !isBili;
    if (bmTransport) bmTransport.hidden = isBili;

    if (isBili && bmBiliStage) {
      const biliKey = `${mediaSnap.bvid}:${mediaSnap.biliPage}:${mediaSnap.biliStartS}:${mediaSnap.biliSrc}`;
      if (biliKey !== lastBiliKey) {
        lastBiliKey = biliKey;
        if (isTrustedBilibiliUrl(mediaSnap.biliSrc)) {
          bmBiliStage.innerHTML = `<iframe class="we2-bm-bili-iframe" src="${escapeHtml(mediaSnap.biliSrc)}" title="${escapeHtml(mediaSnap.title || 'Bilibili')}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"></iframe>`;
        } else {
          bmBiliStage.innerHTML = '<p class="we2-field-error"><span>视频地址未通过安全校验。</span></p>';
        }
      }
      if (bmBiliPages) {
        const pages = Array.isArray(mediaSnap.biliPages) ? mediaSnap.biliPages : [];
        bmBiliPages.innerHTML = pages.length > 1
          ? pages.map((pg, idx) => {
              const pNum = Math.max(1, Math.floor(Number(pg?.page || idx + 1)));
              return `<button type="button" class="we2-key we2-moss-key-xs" data-bili-page="${pNum}" aria-pressed="${String(pNum === mediaSnap.biliPage)}" title="${escapeHtml(pg?.part || `P${pNum}`)}">P${pNum}</button>`;
            }).join('')
          : '';
        bmBiliPages.querySelectorAll('[data-bili-page]').forEach((b) => {
          b.addEventListener('click', () => telemetryVox?.setBiliOptions?.({ page: Number(b.dataset.biliPage), startS: 0 }));
        });
      }
    } else if (lastBiliKey) {
      lastBiliKey = '';
      if (bmBiliStage) bmBiliStage.replaceChildren();
    }

    // Timeline & Controls
    const cur = Number(mediaSnap.currentTime || 0);
    const dur = Number(mediaSnap.duration || 0);
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    if (bmCurEl) bmCurEl.textContent = FMT_TIME(cur);
    if (bmDurEl) bmDurEl.textContent = dur > 0 ? FMT_TIME(dur) : '--:--';
    if (bmScrubFill) bmScrubFill.style.width = `${pct.toFixed(1)}%`;
    if (bmScrubHead) bmScrubHead.style.left = `${pct.toFixed(1)}%`;
    if (bmScrubEl) bmScrubEl.setAttribute('aria-valuenow', String(Math.round(pct)));

    const items = Array.isArray(mediaSnap.items) ? mediaSnap.items : [];
    const selIdx = Number(mediaSnap.selIdx ?? -1);
    const navCount = active ? items.length : cuedCount;
    const navIdx = active ? selIdx : (cuedCount > 0 ? cuedIdx : -1);
    if (bmPrevBtn) bmPrevBtn.disabled = navCount <= 1 || navIdx <= 0;
    if (bmNextBtn) bmNextBtn.disabled = navCount <= 1 || navIdx < 0 || navIdx >= navCount - 1;
    if (bmPlayBtn) {
      bmPlayBtn.disabled = !active && !cuedTrack;
      bmPlayBtn.textContent = mediaSnap.playing ? '⏸ 暂停' : '▶ 播放';
    }
    if (bmSpeedBtn) bmSpeedBtn.textContent = `${mediaSnap.playbackRate || 1}x`;
    if (bmSleepBtn) {
      const m = Number(mediaSnap.sleepRemainingMin || 0);
      bmSleepBtn.textContent = m > 0 ? `${m}m` : '定时';
      bmSleepBtn.setAttribute('aria-pressed', String(m > 0));
    }
    if (bmStopBtn) bmStopBtn.disabled = !active;
    if (bmVolInput && document.activeElement !== bmVolInput) {
      bmVolInput.value = String(Math.round((mediaSnap.volume ?? 1) * 100));
    }

    // Synchronized Multi-Line LRC Stage
    const lrcLines = Array.isArray(mediaSnap.lrcLines) ? mediaSnap.lrcLines : [];
    if (bmLrcBox && bmLrcList) {
      bmLrcBox.hidden = isBili || !lrcLines.length;
      if (!bmLrcBox.hidden) {
        if (bmLrcCount) bmLrcCount.textContent = `${lrcLines.length} LINES`;
        const curLrcIdx = Number(mediaSnap.lrcIndex ?? -1);
        if (bmLrcList.dataset.lrcSig !== `${mediaSnap.title}:${lrcLines.length}`) {
          bmLrcList.dataset.lrcSig = `${mediaSnap.title}:${lrcLines.length}`;
          bmLrcList.innerHTML = lrcLines.map((ln, idx) => {
            const ts = Number(ln.time ?? ln.t) || 0;
            return `<button type="button" class="we2-bm-lrc__row" data-lrc-idx="${idx}" data-lrc-t="${ts}">`
              + `<span class="we2-bm-lrc__ts">${FMT_TIME(ts)}</span>`
              + `<span class="we2-bm-lrc__txt">${escapeHtml(ln.text)}</span>`
              + `</button>`;
          }).join('');
          bmLrcList.querySelectorAll('[data-lrc-t]').forEach((row) => {
            row.addEventListener('click', () => telemetryVox?.seekMedia?.(Number(row.dataset.lrcT)));
          });
        }
        const prevActive = bmLrcList.querySelector('.we2-bm-lrc__row[data-active="true"]');
        const nextActive = curLrcIdx >= 0 ? bmLrcList.querySelector(`.we2-bm-lrc__row[data-lrc-idx="${curLrcIdx}"]`) : null;
        if (prevActive !== nextActive) {
          if (prevActive) delete prevActive.dataset.active;
          if (nextActive) {
            nextActive.dataset.active = 'true';
            nextActive.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        }
      }
    }

    // Track Queue List (live playback items OR auto-hydrated conversation queue so BAY is never an empty 0-TRACKS desert)
    const queueItems = items.length ? items : (hydratedMedia?.items || []);
    const isHydratedPreview = !items.length && queueItems.length > 0;
    if (bmQCount) bmQCount.textContent = `${queueItems.length} TRACKS`;
    if (bmQueueEl) {
      if (!queueItems.length) {
        bmQueueEl.innerHTML = '<div class="we2-bm-empty">播放队列空闲 · 点击上方「随机点播」或在对话中输入「来首歌」，音轨将自动装载到此独立播放舱。</div>';
      } else {
        bmQueueEl.innerHTML = queueItems.map((it, idx) => {
          const isCur = isHydratedPreview ? idx === cuedIdx : idx === selIdx;
          const durTxt = Number(it.duration_s || it.duration_sec) > 0 ? FMT_TIME(it.duration_s || it.duration_sec) : '';
          return `<button type="button" class="we2-bm-qrow" data-q-idx="${idx}" aria-pressed="${String(isCur)}">`
            + `<span class="we2-bm-qrow__num">${String(idx + 1).padStart(2, '0')}</span>`
            + `<span class="we2-bm-qrow__main"><strong>${escapeHtml(it.title || it.name || it.media_id || '未命名音轨')}</strong>`
            + `${it.artist ? `<small>${escapeHtml(it.artist)}</small>` : ''}</span>`
            + `<span class="we2-bm-qrow__dur">${isCur && !isHydratedPreview && mediaSnap.playing ? '▶ LIVE' : escapeHtml(durTxt || (it.bvid ? 'BILI' : (isHydratedPreview ? (isCur ? 'CUED' : 'READY') : '')))}</span>`
            + `</button>`;
        }).join('');
        bmQueueEl.querySelectorAll('[data-q-idx]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const idx = Number(btn.dataset.qIdx);
            if (isHydratedPreview && hydratedMedia?.media) {
              const target = queueItems[idx] || hydratedMedia.selected;
              const nextMedia = { ...hydratedMedia.media, selected: target, items: queueItems };
              telemetryVox?.showMedia?.(nextMedia, hydratedMedia.turnContext);
              renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || mediaSnap);
            } else {
              telemetryVox?.selectMediaIndex?.(idx);
            }
          });
        });
      }
    }
  }

  /* ── DECK 02: NORTH-ARC OPTICAL IMAGE INSPECTOR ── */
  function applyImageTransform() {
    if (!biImg) return;
    const scaleX = imgFlipH ? -imgZoom : imgZoom;
    biImg.style.transform = `translate(${imgPanX}px, ${imgPanY}px) scale(${scaleX}, ${imgZoom}) rotate(${imgRotate}deg)`;
    const pct = Math.round(imgZoom * 100);
    if (biPctEl) biPctEl.textContent = `${pct}%`;
    biLensBtns.forEach((b) => {
      const m = b.dataset.biLens;
      const on = (m === 'fit' && imgZoom === 1 && imgPanX === 0 && imgPanY === 0)
        || (m === '1' && Math.abs(imgZoom - 1.25) < 0.05)
        || (m === '2' && Math.abs(imgZoom - 2) < 0.05);
      b.setAttribute('aria-pressed', String(on));
    });
    const cur = imageGallery[imageIdx];
    if (biHudId) {
      const dims = imgNatural.w && imgNatural.h ? `${imgNatural.w}×${imgNatural.h}` : 'FRAME';
      biHudId.textContent = cur
        ? `FRM-${String(imageIdx + 1).padStart(2, '0')}/${String(imageGallery.length).padStart(2, '0')} · ${dims} · ${pct}% · ${imgRotate}°`
        : 'OPTIC · STANDBY';
    }
  }

  function renderImageDeck() {
    syncCounts();
    const cur = imageGallery[imageIdx] || null;
    if (biBackDocBtn) biBackDocBtn.hidden = !returnToDossierAfterImage;
    if (!cur) {
      if (biImg) { biImg.hidden = true; biImg.removeAttribute('src'); }
      if (biEmpty) biEmpty.hidden = false;
      if (biCaption) biCaption.textContent = '未载入影像帧';
      if (biRawLink) biRawLink.hidden = true;
      if (biStrip) biStrip.replaceChildren();
      applyImageTransform();
      return;
    }
    if (biEmpty) biEmpty.hidden = true;
    if (biImg) {
      if (biImg.getAttribute('src') !== cur.url) {
        imgNatural = { w: 0, h: 0 };
        biImg.src = cur.url;
      }
      biImg.alt = cur.title || 'Optical Frame';
      biImg.hidden = false;
    }
    if (biCaption) {
      biCaption.textContent = [cur.title, cur.caption].filter(Boolean).join(' — ') || '550W 光学影像帧';
    }
    if (biRawLink) {
      biRawLink.href = cur.url;
      biRawLink.hidden = false;
    }
    if (biStrip) {
      biStrip.innerHTML = imageGallery.map((im, i) => (
        `<button type="button" class="we2-bi-thumb" data-bi-idx="${i}" aria-current="${i === imageIdx ? 'true' : 'false'}" title="${escapeHtml(im.title || `FRM-${i + 1}`)}">`
        + `<img src="${escapeHtml(im.url)}" alt="" loading="lazy">`
        + `<span>${String(i + 1).padStart(2, '0')}</span>`
        + `</button>`
      )).join('');
      biStrip.querySelectorAll('[data-bi-idx]').forEach((b) => {
        b.addEventListener('click', () => {
          imageIdx = Number(b.dataset.biIdx);
          imgZoom = 1; imgRotate = 0; imgFlipH = false; imgPanX = 0; imgPanY = 0;
          renderImageDeck();
        });
      });
    }
    applyImageTransform();
  }

  function upsertImage(item, { activate = true, fromDossier = false } = {}) {
    const url = safeUrl(item?.url || item?.src);
    if (!url) return false;
    let idx = imageGallery.findIndex((x) => x.url === url);
    if (idx < 0) {
      imageGallery.push({
        id: item.id || `img-${imageGallery.length + 1}`,
        url,
        title: String(item.title || item.alt || `影像帧 #${imageGallery.length + 1}`),
        caption: String(item.caption || ''),
        source: String(item.source || 'ARCHIVE'),
      });
      idx = imageGallery.length - 1;
    }
    if (activate) {
      imageIdx = idx;
      imgZoom = 1; imgRotate = 0; imgFlipH = false; imgPanX = 0; imgPanY = 0;
      returnToDossierAfterImage = Boolean(fromDossier);
      renderImageDeck();
      setDeck('image');
      onActivateBay?.('image');
    } else {
      syncCounts();
      if (activeDeck === 'image') renderImageDeck();
    }
    return true;
  }

  /* ── DECK 03: RICH IMAGE-TEXT / ARCHIVAL PAPER DOSSIER VIEWER ── */
  function renderDossierDeck() {
    syncCounts();
    if (bdViewport) bdViewport.dataset.surface = dossierSurface;
    bdSurfaceBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.bdSurface === dossierSurface)));
    if (bdSheet) bdSheet.style.setProperty('--bd-scale', String(dossierFontScale));

    if (bdShelfEl) {
      bdShelfEl.hidden = dossierShelf.length <= 1;
      if (!bdShelfEl.hidden) {
        bdShelfEl.innerHTML = dossierShelf.map((doc, i) => (
          `<button type="button" class="we2-bd-shelf__tab" data-bd-idx="${i}" aria-selected="${String(i === dossierIdx)}">`
          + `<span>${String(i + 1).padStart(2, '0')}</span>`
          + `<strong>${escapeHtml(doc.title || '图文档案')}</strong>`
          + `</button>`
        )).join('');
        bdShelfEl.querySelectorAll('[data-bd-idx]').forEach((b) => {
          b.addEventListener('click', () => {
            dossierIdx = Number(b.dataset.bdIdx);
            renderDossierDeck();
          });
        });
      }
    }

    const doc = dossierShelf[dossierIdx] || null;
    if (!doc) {
      if (bdExtLink) bdExtLink.hidden = true;
      return;
    }
    const extUrl = safeUrl(doc.url);
    if (bdExtLink) {
      bdExtLink.hidden = !extUrl;
      if (extUrl) bdExtLink.href = extUrl;
    }

    const fmt = String(doc.format || doc.kind || 'ARCHIVE').toUpperCase();
    const stamp = `UEG · BSC-IQC · ${fmt}`;
    let bodyHtml = '';

    if (fmt === 'PDF' && extUrl) {
      bodyHtml = `<iframe class="we2-bd-pdf" src="${escapeHtml(extUrl)}" title="${escapeHtml(doc.title)}"></iframe>`;
    } else if (doc.kind === 'forecast' || doc.kind === 'weather') {
      const w = doc.weather || {};
      const cur = w.current || {};
      const days = Array.isArray(w.days) ? w.days : (Array.isArray(w.forecast) ? w.forecast : (Array.isArray(w.daily) ? w.daily : []));
      const city = cur.station_name || w.city || doc.title || '气象遥测';
      const rawTemp = cur.temperature ?? w.temperature_c ?? w.temperature;
      const fallbackLo = w.temperature_min ?? w.temp_low ?? days[0]?.temperature_min ?? days[0]?.temp_low;
      const fallbackHi = w.temperature_max ?? w.temp_high ?? days[0]?.temperature_max ?? days[0]?.temp_high;
      const subRangeMatch = String(doc.subtitle || '').match(/(-?\d+(?:\.\d+)?°C?\s*[~–-]\s*-?\d+(?:\.\d+)?°C)/);
      const curTemp = rawTemp != null && Number.isFinite(Number(rawTemp))
        ? `${Number(rawTemp).toFixed(1)}°C`
        : (fallbackLo != null && fallbackHi != null
          ? `${Number(fallbackLo).toFixed(1)}° ~ ${Number(fallbackHi).toFixed(1)}°C`
          : (subRangeMatch ? subRangeMatch[1] : '--'));
      const curCond = wmoCondition(cur.code ?? w.code, cur.condition ?? w.condition, false);
      const curPop = cur.precipitation_probability ?? w.precipitation_probability;
      const curWind = [cur.wind_dir, cur.wind_power].filter(Boolean).join(' ') || (Number.isFinite(Number(cur.wind_speed ?? w.wind_speed)) ? `${Number(cur.wind_speed ?? w.wind_speed).toFixed(1)} km/h` : '--');
      const coords = formatCoord(w.latitude, w.longitude);
      bodyHtml = `
        <div class="we2-bd-kpi-strip">
          <div><small>观测站 SITE</small><strong>${escapeHtml(city)}</strong></div>
          <div><small>实况 TEMP</small><strong>${escapeHtml(curTemp)}</strong></div>
          <div><small>天气 COND</small><strong>${weatherIconSvg(cur.code ?? w.code, curCond, 16)} ${escapeHtml(curCond)}</strong></div>
          <div><small>风场 / 降水</small><strong>${escapeHtml(curWind)}${curPop != null ? ` · ${Math.round(Number(curPop))}%` : ''}</strong></div>
        </div>
        ${coords !== '--' ? `<p class="we2-bd-note">坐标 ${escapeHtml(coords)} · 气象源 ${escapeHtml(w.authority || w.source || 'Open-Meteo')}</p>` : ''}
        <div class="we2-bd-weather-grid">
          ${days.map((d) => {
            const lo = d.temperature_min ?? d.temp_low;
            const hi = d.temperature_max ?? d.temp_high;
            const dCond = wmoCondition(d.code, d.condition || d.text, false);
            const dPop = d.precipitation_probability;
            const range = lo != null && hi != null ? `${Math.round(Number(lo))}° ~ ${Math.round(Number(hi))}°C` : (d.temp || '--');
            return `<div class="we2-bd-wday"><strong>${escapeHtml(d.date || d.day || '--')}</strong><em>${escapeHtml(range)}</em><span>${weatherIconSvg(d.code, dCond, 15)} ${escapeHtml(dCond)}${dPop != null ? ` · ${Math.round(Number(dPop))}%` : ''}</span></div>`;
          }).join('') || `<p class="we2-bd-note">${escapeHtml(doc.content || '暂无多日预报明细。')}</p>`}
        </div>`;
    } else if (doc.kind === 'status' || doc.kind === 'local_overview') {
      const rows = Array.isArray(doc.items) ? doc.items : [];
      bodyHtml = rows.length
        ? `<table class="we2-bd-table"><thead><tr><th>测项 ITEM</th><th>遥测读数 VALUE</th></tr></thead><tbody>${rows.map((r) => {
            const [k, v] = Array.isArray(r) ? r : [r.label || r.kind || r.name || 'SYS', r.reply ?? r.value ?? r.detail ?? ''];
            return `<tr><td>${escapeHtml(String(k))}</td><td>${escapeHtml(typeof v === 'object' ? JSON.stringify(v) : String(v))}</td></tr>`;
          }).join('')}</tbody></table>`
        : `<pre class="we2-bd-pre">${escapeHtml(doc.content || '')}</pre>`;
    } else if (Array.isArray(doc.slides) && doc.slides.length) {
      const sIdx = Math.min(Math.max(0, doc.slideIdx || 0), doc.slides.length - 1);
      const slide = doc.slides[sIdx];
      const slideImg = safeUrl(slide?.src || slide?.url);
      bodyHtml = `
        ${slideImg ? `<figure class="we2-bd-figure"><img src="${escapeHtml(slideImg)}" data-bd-open-img alt="${escapeHtml(slide.caption || doc.title)}">${slide.caption ? `<figcaption>${escapeHtml(slide.caption)}</figcaption>` : ''}</figure>` : ''}
        ${doc.slides.length > 1 ? `<div class="we2-bd-pager"><button type="button" class="we2-key we2-moss-key-xs" data-bd-slide="-1" ${sIdx <= 0 ? 'disabled' : ''}>‹ 上一页</button><span class="we2-num">${String(sIdx + 1).padStart(2, '0')} / ${String(doc.slides.length).padStart(2, '0')}</span><button type="button" class="we2-key we2-moss-key-xs" data-bd-slide="1" ${sIdx >= doc.slides.length - 1 ? 'disabled' : ''}>下一页 ›</button></div>` : ''}
        ${doc.content ? `<div class="we2-bd-prose">${renderMarkdown(doc.content)}</div>` : ''}`;
    } else if (Array.isArray(doc.blocks) && doc.blocks.length) {
      bodyHtml = `<div class="we2-bd-prose">${doc.blocks.map((b) => {
        if (b.kind === 'heading') return `<h3>${escapeHtml(b.text || '')}</h3>`;
        if (b.kind === 'image' && safeUrl(b.url || b.src)) {
          return `<figure class="we2-bd-figure"><img src="${escapeHtml(safeUrl(b.url || b.src))}" data-bd-open-img alt="${escapeHtml(b.caption || '')}">${b.caption ? `<figcaption>${escapeHtml(b.caption)}</figcaption>` : ''}</figure>`;
        }
        if (b.kind === 'table' && Array.isArray(b.rows)) {
          return `<table class="we2-bd-table"><tbody>${b.rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(String(c))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
        }
        return `<p>${escapeHtml(b.text || '')}</p>`;
      }).join('')}</div>`;
    } else {
      const figs = Array.isArray(doc.images) && doc.images.length
        ? `<div class="we2-bd-fig-row">${doc.images.map((im) => {
            const u = safeUrl(typeof im === 'string' ? im : (im?.url || im?.src));
            if (!u) return '';
            const cap = typeof im === 'object' ? (im.title || im.caption || '') : '';
            return `<figure class="we2-bd-figure"><img src="${escapeHtml(u)}" data-bd-open-img alt="${escapeHtml(cap)}">${cap ? `<figcaption>${escapeHtml(cap)}</figcaption>` : ''}</figure>`;
          }).join('')}</div>`
        : '';
      bodyHtml = `${figs}<div class="we2-bd-prose">${renderMarkdown(String(doc.content || '（空文档）'))}</div>`;
    }

    bdSheet.innerHTML = `
      <header class="we2-bd-sheet__head">
        <div class="we2-bd-sheet__meta">
          <span class="we2-bd-stamp">${escapeHtml(stamp)}</span>
          <span class="we2-bd-ts">${escapeHtml(doc.createdAt || '')}</span>
        </div>
        <h2 class="we2-bd-sheet__title">${escapeHtml(doc.title || '图文档案')}</h2>
        ${doc.subtitle ? `<p class="we2-bd-sheet__sub">${escapeHtml(doc.subtitle)}</p>` : ''}
      </header>
      <div class="we2-bd-sheet__body">${bodyHtml}</div>
    `;

    // Wire slide navigation & clickable inline figures -> Optical Image Bay!
    bdSheet.querySelectorAll('[data-bd-slide]').forEach((btn) => {
      btn.addEventListener('click', () => {
        doc.slideIdx = Math.min(doc.slides.length - 1, Math.max(0, (doc.slideIdx || 0) + Number(btn.dataset.bdSlide)));
        renderDossierDeck();
      });
    });
    bdSheet.querySelectorAll('img').forEach((imgEl) => {
      imgEl.classList.add('we2-bd-clickable-img');
      imgEl.title = '点击进入北弧光学影像台放大复核';
      imgEl.addEventListener('click', () => {
        upsertImage({ url: imgEl.getAttribute('src'), title: imgEl.alt || doc.title, caption: `摘自图文档案：${doc.title}` }, { activate: true, fromDossier: true });
      });
    });
  }

  function upsertDossier(payload, { activate = true } = {}) {
    const title = String(payload?.title || payload?.filename || payload?.name || '图文档案');
    const content = String(payload?.content || payload?.text || payload?.excerpt || '');
    const id = String(payload?.id || `${payload?.kind || 'doc'}:${title}:${content.slice(0, 32)}`);
    const entry = {
      id,
      kind: String(payload?.kind || 'document'),
      format: String(payload?.format || (String(payload?.url || '').toLowerCase().endsWith('.pdf') ? 'PDF' : payload?.kind === 'forecast' ? 'METEO' : 'MARKDOWN')),
      title,
      subtitle: String(payload?.subtitle || ''),
      content,
      blocks: Array.isArray(payload?.blocks) ? payload.blocks : null,
      images: Array.isArray(payload?.images) ? payload.images : null,
      slides: Array.isArray(payload?.slides) ? payload.slides : null,
      slideIdx: 0,
      weather: payload?.weather || payload?.data || null,
      items: Array.isArray(payload?.items) ? payload.items : null,
      url: payload?.url || '',
      createdAt: payload?.createdAt || new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    };
    const existing = dossierShelf.findIndex((d) => d.id === id);
    if (existing >= 0) {
      dossierShelf[existing] = entry;
      dossierIdx = existing;
    } else {
      dossierShelf.unshift(entry);
      if (dossierShelf.length > 10) dossierShelf.pop();
      dossierIdx = 0;
    }
    if (activate) {
      renderDossierDeck();
      setDeck('dossier');
      onActivateBay?.('dossier');
    } else {
      syncCounts();
    }
  }

  /* ── Local File Drop & Picker (Image / Markdown / Text / PDF) ── */
  async function ingestLocalFile(file) {
    if (!file) return;
    const name = file.name || 'local-file';
    const type = String(file.type || '').toLowerCase();
    if (type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg|bmp)$/i.test(name)) {
      const url = URL.createObjectURL(file);
      upsertImage({ url, title: name, caption: `本地导入 · ${Math.round(file.size / 1024)} KB` }, { activate: true });
      onToast?.(`已载入光学影像：${name}`, 'ok');
      return;
    }
    if (type === 'application/pdf' || /\.pdf$/i.test(name)) {
      const url = URL.createObjectURL(file);
      upsertDossier({ kind: 'document', format: 'PDF', title: name, url, subtitle: `本地 PDF · ${Math.round(file.size / 1024)} KB` }, { activate: true });
      onToast?.(`已载入 PDF 档案：${name}`, 'ok');
      return;
    }
    const text = await file.text().catch(() => '');
    upsertDossier({ kind: 'document', format: name.split('.').pop()?.toUpperCase() || 'TEXT', title: name, content: text, subtitle: `本地文件 · ${text.length} 字符` }, { activate: true });
    onToast?.(`已载入图文档案：${name}`, 'ok');
  }

  /* ── Event Wiring ── */
  deckBtns.forEach((b) => b.addEventListener('click', () => setDeck(b.dataset.bayDeck)));
  expandBtn?.addEventListener('click', () => setExpanded(!isExpanded));
  closeBtn?.addEventListener('click', () => {
    if (isExpanded) setExpanded(false);
    onCloseBay?.();
  });
  loadLocalBtn?.addEventListener('click', () => localFileInput?.click());
  biPickBtn?.addEventListener('click', () => localFileInput?.click());
  localFileInput?.addEventListener('change', () => {
    const f = localFileInput.files?.[0];
    if (f) void ingestLocalFile(f);
    localFileInput.value = '';
  });

  // Drag & drop files directly onto Optical Bay
  bayEl.addEventListener('dragover', (ev) => { ev.preventDefault(); bayEl.dataset.dragOver = 'true'; });
  bayEl.addEventListener('dragleave', () => { delete bayEl.dataset.dragOver; });
  bayEl.addEventListener('drop', (ev) => {
    ev.preventDefault();
    delete bayEl.dataset.dragOver;
    const f = ev.dataTransfer?.files?.[0];
    if (f) void ingestLocalFile(f);
  });

  // Escape key collapses full-stage cinema back to docked bay
  const onKeyDown = (ev) => {
    if (ev.key === 'Escape' && isExpanded) {
      ev.preventDefault();
      setExpanded(false);
    }
  };
  window.addEventListener('keydown', onKeyDown);

  // Media events
  bmCoverImg?.addEventListener('load', () => {
    const src = bmCoverImg.getAttribute('src');
    if (src && bmCoverImg.naturalWidth > 0) {
      loadedCoverUrls.add(src);
      bmCoverImg.hidden = false;
      if (bmCoverBox) bmCoverBox.dataset.hasCover = 'true';
    }
  });
  bmCoverImg?.addEventListener('error', () => {
    const failedSrc = bmCoverImg.getAttribute('src');
    if (failedSrc) failedCoverUrls.add(failedSrc);
    bmCoverImg.hidden = true;
    if (bmCoverBox) bmCoverBox.dataset.hasCover = 'false';
  });
  bmVizBtns.forEach((b) => {
    b.addEventListener('click', () => {
      vizMode = b.dataset.bmViz || 'needle';
      bmVizBtns.forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.bmViz === vizMode)));
      drawVizFrame();
    });
  });
  bmCanvas?.addEventListener('click', (ev) => {
    if (vizMode !== 'envelope') return;
    const dur = Number(mediaSnap?.duration || 0);
    if (dur <= 0) return;
    const rect = bmCanvas.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / Math.max(1, rect.width)));
    telemetryVox?.seekMedia?.(ratio * dur);
  });
  bmPlayBtn?.addEventListener('click', () => {
    if (!mediaSnap?.active && hydratedMedia?.media && hydratedMedia?.items?.length) {
      const target = hydratedMedia.items[cuedIdx] || hydratedMedia.selected || hydratedMedia.items[0];
      telemetryVox?.showMedia?.(
        { ...hydratedMedia.media, selected: target, items: hydratedMedia.items, autoplay: true },
        hydratedMedia.turnContext,
      );
      renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || mediaSnap);
      return;
    }
    telemetryVox?.toggleMediaPlay?.();
  });
  bmPrevBtn?.addEventListener('click', () => {
    if (!mediaSnap?.active && hydratedMedia?.items?.length) {
      cuedIdx = Math.max(0, cuedIdx - 1);
      renderMediaDeck(mediaSnap);
      return;
    }
    telemetryVox?.stepMedia?.(-1);
  });
  bmNextBtn?.addEventListener('click', () => {
    if (!mediaSnap?.active && hydratedMedia?.items?.length) {
      cuedIdx = Math.min(hydratedMedia.items.length - 1, cuedIdx + 1);
      renderMediaDeck(mediaSnap);
      return;
    }
    telemetryVox?.stepMedia?.(1);
  });
  bmSpeedBtn?.addEventListener('click', () => telemetryVox?.cycleMediaSpeed?.());
  bmSleepBtn?.addEventListener('click', () => telemetryVox?.cycleSleepTimer?.());
  bmStopBtn?.addEventListener('click', () => telemetryVox?.clearMedia?.());
  bmVolInput?.addEventListener('input', () => telemetryVox?.setMediaVolume?.(Number(bmVolInput.value) / 100));
  bmBiliReset?.addEventListener('click', () => telemetryVox?.setBiliOptions?.({ startS: 0 }));
  bmBiliFwd?.addEventListener('click', () => telemetryVox?.setBiliOptions?.({ startS: (mediaSnap.biliStartS || 0) + 30 }));
  bmRandomBtn?.addEventListener('click', () => {
    if (mediaQuickLoading) return;
    mediaQuickLoading = true;
    bmRandomBtn.disabled = true;
    onSendPrompt?.('先来首歌吧');
    onToast?.('已向 MOSS 发起随机点播，音轨将自动接入播放舱。', 'ok');
    setTimeout(() => { mediaQuickLoading = false; bmRandomBtn.disabled = false; }, 2000);
  });

  // Interactive scrub bar (click + drag)
  if (bmScrubEl) {
    let scrubbing = false;
    const seekFromClientX = (clientX) => {
      const rect = bmScrubEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const dur = Number(mediaSnap?.duration || 0);
      if (dur > 0) telemetryVox?.seekMedia?.(ratio * dur);
    };
    bmScrubEl.addEventListener('pointerdown', (ev) => {
      scrubbing = true;
      bmScrubEl.setPointerCapture?.(ev.pointerId);
      seekFromClientX(ev.clientX);
    });
    bmScrubEl.addEventListener('pointermove', (ev) => { if (scrubbing) seekFromClientX(ev.clientX); });
    const endScrub = () => { scrubbing = false; };
    bmScrubEl.addEventListener('pointerup', endScrub);
    bmScrubEl.addEventListener('pointercancel', endScrub);
  }

  // Image events (lens presets, zoom, wheel, drag pan, rotate, flip, reticle, filters)
  biImg?.addEventListener('load', () => {
    imgNatural = { w: biImg.naturalWidth || 0, h: biImg.naturalHeight || 0 };
    applyImageTransform();
  });
  biLensBtns.forEach((b) => {
    b.addEventListener('click', () => {
      const m = b.dataset.biLens;
      imgPanX = 0; imgPanY = 0;
      imgZoom = m === '2' ? 2 : m === '1' ? 1.25 : 1;
      applyImageTransform();
    });
  });
  biZoomBtns.forEach((b) => {
    b.addEventListener('click', () => {
      imgZoom = Math.min(4, Math.max(0.5, +(imgZoom + Number(b.dataset.biZoom)).toFixed(2)));
      applyImageTransform();
    });
  });
  biRotBtn?.addEventListener('click', () => { imgRotate = (imgRotate + 90) % 360; applyImageTransform(); });
  biFlipBtn?.addEventListener('click', () => {
    imgFlipH = !imgFlipH;
    biFlipBtn.setAttribute('aria-pressed', String(imgFlipH));
    applyImageTransform();
  });
  biReticleBtn?.addEventListener('click', () => {
    imgReticle = !imgReticle;
    biReticleBtn.setAttribute('aria-pressed', String(imgReticle));
    if (biStage) biStage.dataset.reticle = String(imgReticle);
  });
  biFilterBtns.forEach((b) => {
    b.addEventListener('click', () => {
      imgFilter = b.dataset.biFilter || 'raw';
      biFilterBtns.forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.biFilter === imgFilter)));
      if (biStage) biStage.dataset.filter = imgFilter;
    });
  });
  biBackDocBtn?.addEventListener('click', () => {
    returnToDossierAfterImage = false;
    setDeck('dossier');
  });

  if (biPanWrap) {
    let panDrag = null;
    biPanWrap.addEventListener('pointerdown', (ev) => {
      if (!imageGallery.length) return;
      panDrag = { x: ev.clientX, y: ev.clientY, px: imgPanX, py: imgPanY };
      biPanWrap.setPointerCapture?.(ev.pointerId);
    });
    biPanWrap.addEventListener('pointermove', (ev) => {
      const rect = biPanWrap.getBoundingClientRect();
      if (biHudXy && rect.width > 0 && rect.height > 0) {
        const nx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        const ny = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
        const px = imgNatural.w ? Math.round(nx * imgNatural.w) : Math.round(nx * 1000);
        const py = imgNatural.h ? Math.round(ny * imgNatural.h) : Math.round(ny * 1000);
        biHudXy.textContent = `X:${String(px).padStart(4, '0')} Y:${String(py).padStart(4, '0')}`;
      }
      if (!panDrag) return;
      imgPanX = panDrag.px + (ev.clientX - panDrag.x);
      imgPanY = panDrag.py + (ev.clientY - panDrag.y);
      applyImageTransform();
    });
    const endPan = () => { panDrag = null; };
    biPanWrap.addEventListener('pointerup', endPan);
    biPanWrap.addEventListener('pointercancel', endPan);
    biPanWrap.addEventListener('wheel', (ev) => {
      if (!imageGallery.length) return;
      ev.preventDefault();
      const delta = ev.deltaY < 0 ? 0.18 : -0.18;
      imgZoom = Math.min(4, Math.max(0.5, +(imgZoom + delta).toFixed(2)));
      applyImageTransform();
    }, { passive: false });
  }

  // Dossier events
  bdSurfaceBtns.forEach((b) => {
    b.addEventListener('click', () => {
      dossierSurface = b.dataset.bdSurface === 'dark' ? 'dark' : 'paper';
      renderDossierDeck();
    });
  });
  bdFontBtns.forEach((b) => {
    b.addEventListener('click', () => {
      dossierFontScale = Math.min(1.3, Math.max(0.85, +(dossierFontScale + Number(b.dataset.bdFont) * 0.08).toFixed(2)));
      renderDossierDeck();
    });
  });
  bdCopyBtn?.addEventListener('click', async () => {
    const doc = dossierShelf[dossierIdx];
    const txt = doc?.content || bdSheet?.innerText || '';
    if (!txt) return;
    const ok = await copyText(txt);
    onToast?.(ok ? '已复制图文档案全文。' : '复制失败', ok ? 'ok' : 'alert');
  });
  bdExportBtn?.addEventListener('click', () => {
    const doc = dossierShelf[dossierIdx];
    if (!doc) return;
    const md = `# ${doc.title || '图文档案'}\n\n${doc.content || bdSheet?.innerText || ''}`;
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${String(doc.title || 'moss-dossier').replace(/[\\/:*?"<>|]+/g, '_')}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    onToast?.('已导出 Markdown 档案。', 'ok');
  });

  /* ── DECK 04: 3D ENGINEERING WIREFRAME ENGINE ── */
  const isMotionRestricted = () => (
    document.documentElement?.dataset?.frozen === 'true' || Boolean(reducedQuery.matches)
  );

  function syncWireControls() {
    const hasModel = Boolean(wireInstance && !wireErrorMsg);
    const restricted = isMotionRestricted();
    const prog = wireInstance ? wireInstance.progress : 1;
    const building = hasModel && prog < 1 && !restricted;

    if (bwOperateBtn) {
      bwOperateBtn.disabled = !hasModel || !wireInstance?._hasDrive;
      bwOperateBtn.setAttribute('aria-pressed', String(wireUserOperate && Boolean(wireInstance?._hasDrive)));
    }
    if (bwSpinBtn) {
      bwSpinBtn.disabled = !hasModel;
      bwSpinBtn.setAttribute('aria-pressed', String(wireUserSpin));
    }
    if (bwScanBtn) {
      bwScanBtn.disabled = !hasModel;
      bwScanBtn.setAttribute('aria-pressed', String(wireScanOn));
    }
    if (bwExplodeBtn) {
      bwExplodeBtn.disabled = !hasModel;
      bwExplodeBtn.setAttribute('aria-pressed', String(wireExplodeVal > 0));
    }
    if (bwReplayBtn) bwReplayBtn.disabled = !hasModel;
    if (bwResetBtn) bwResetBtn.disabled = !hasModel;

    const expPct = Math.round(wireExplodeVal * 100);
    if (bwExplodeRange) {
      bwExplodeRange.disabled = !hasModel;
      if (document.activeElement !== bwExplodeRange) bwExplodeRange.value = String(expPct);
    }
    if (bwExplodePctEl) bwExplodePctEl.textContent = `${expPct}%`;

    const scanPct = Math.round((wireInstance?.inspection?.mode === 'scan' ? (wireInstance.inspection.progress || 0) : 0) * 100);
    if (bwScanRange) {
      bwScanRange.disabled = !hasModel;
      if (document.activeElement !== bwScanRange) bwScanRange.value = String(scanPct);
    }
    if (bwScanPctEl) bwScanPctEl.textContent = `${scanPct}%`;

    if (bwBuildBar && bwBuildFill) {
      bwBuildBar.hidden = !building;
      bwBuildFill.style.width = `${Math.round(prog * 100)}%`;
    }

    if (bwStatusEl) {
      if (wireErrorMsg) {
        bwStatusEl.textContent = 'DEGRADED';
        bwStatusEl.dataset.state = 'warn';
      } else if (!hasModel) {
        bwStatusEl.textContent = 'STANDBY';
        bwStatusEl.dataset.state = 'idle';
      } else if (restricted) {
        bwStatusEl.textContent = document.documentElement?.dataset?.frozen === 'true' ? 'FROZEN' : 'REDUCED';
        bwStatusEl.dataset.state = 'warn';
      } else if (building) {
        bwStatusEl.textContent = `BUILD ${Math.round(prog * 100)}%`;
        bwStatusEl.dataset.state = 'live';
      } else if (wireScanOn) {
        bwStatusEl.textContent = 'SCAN';
        bwStatusEl.dataset.state = 'live';
      } else if (wireExplodeVal > 0) {
        bwStatusEl.textContent = 'EXPLODE';
        bwStatusEl.dataset.state = 'live';
      } else if (wireUserOperate && wireInstance?.operating) {
        bwStatusEl.textContent = 'OPERATING';
        bwStatusEl.dataset.state = 'ok';
      } else {
        bwStatusEl.textContent = 'READY';
        bwStatusEl.dataset.state = 'ok';
      }
    }
  }

  function onWireRenderFrame() {
    if (!wireInstance || destroyed) return;
    if (wirePendingSpin && wireInstance.progress >= 1) {
      wirePendingSpin = false;
      if (!isMotionRestricted() && isVisible && activeDeck === 'wire') {
        wireInstance.setOperating(wireUserOperate);
        wireInstance.setSpin(wireUserSpin);
      }
    }
    syncWireControls();
  }

  function pauseWireMotion() {
    if (!wireInstance) return;
    wireInstance.setSpin(false);
    wireInstance.setOperating(false);
    wireInstance.pauseInspection?.();
  }

  function resumeWireMotion() {
    if (!wireInstance || wireErrorMsg) {
      syncWireControls();
      return;
    }
    if (isMotionRestricted()) {
      wirePendingSpin = false;
      wireInstance.skipBuild?.();
      wireInstance.setSpin(false);
      wireInstance.setOperating(false);
    } else {
      wireInstance.setOperating(wireUserOperate);
      wireInstance.setSpin(!wirePendingSpin && wireUserSpin && wireInstance.progress >= 1);
    }
    requestAnimationFrame(() => {
      if (!destroyed && wireInstance && isVisible && activeDeck === 'wire') {
        wireInstance._size?.();
        wireInstance.render();
      }
    });
    syncWireControls();
  }

  function getWirePartsList() {
    if (Array.isArray(wireModelObj?.parts) && wireModelObj.parts.length) return wireModelObj.parts;
    if (Array.isArray(wireCurrentEntry?.parts)) return wireCurrentEntry.parts;
    return [];
  }

  function renderWirePartSelection() {
    const parts = getWirePartsList();
    const sel = wireSelectedPart ? parts.find((p) => p.id === wireSelectedPart) : null;
    if (bwPartHudEl) {
      bwPartHudEl.textContent = sel
        ? `${sel.zh || sel.id}${sel.en ? ` · ${sel.en}` : ''}`
        : (getLocale() === 'en' ? (wireCurrentEntry?.en || wireCurrentEntry?.zh || 'No part selected') : (wireCurrentEntry?.zh || '未选中部件'));
    }
    if (bwPartDetailEl) {
      if (sel) {
        const edgeInfo = Number.isFinite(Number(sel.edges)) ? ` · ${sel.edges} EDGES` : '';
        bwPartDetailEl.hidden = false;
        bwPartDetailEl.innerHTML = `<span class="we2-code-badge" data-tone="focus">PART</span>`
          + `<strong>${escapeHtml(sel.zh || sel.id)}</strong>`
          + `<span>${escapeHtml((sel.en || sel.id) + edgeInfo)}</span>`;
      } else {
        bwPartDetailEl.hidden = true;
        bwPartDetailEl.replaceChildren();
      }
    }
    if (bwPartsEl) {
      bwPartsEl.querySelectorAll('[data-bw-part]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.bwPart === wireSelectedPart));
      });
    }
  }

  function handleWirePartSelect(partId) {
    const next = partId || null;
    wireSelectedPart = next;
    wireInstance?.select?.(next);
    renderWirePartSelection();
  }

  function renderWireParts() {
    const parts = getWirePartsList();
    if (bwPartsCountEl) bwPartsCountEl.textContent = `${parts.length} PARTS`;
    if (!bwPartsEl) return;
    if (!parts.length) {
      bwPartsEl.innerHTML = '<div class="we2-bw-empty-note">当前模型暂无可拆解部件清单。</div>';
      return;
    }
    bwPartsEl.innerHTML = parts.map((p) => {
      const pid = String(p.id || '');
      const edgesTxt = Number.isFinite(Number(p.edges)) ? `${p.edges}E` : '';
      return `<button type="button" class="we2-bw-part-btn" data-bw-part="${escapeHtml(pid)}" aria-pressed="${String(pid === wireSelectedPart)}">`
        + `<span class="we2-bw-part-btn__zh">${escapeHtml(p.zh || pid)}</span>`
        + `<span class="we2-bw-part-btn__en">${escapeHtml(p.en || '')}${edgesTxt ? ` · ${edgesTxt}` : ''}</span>`
        + `</button>`;
    }).join('');
    bwPartsEl.querySelectorAll('[data-bw-part]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = btn.dataset.bwPart;
        handleWirePartSelect(wireSelectedPart === pid ? null : pid);
      });
    });
    renderWirePartSelection();
  }

  function renderWireCatalogue() {
    if (!bwCatalogueEl) return;
    const hitMap = new Map(wireTurnHits.map((w) => [String(w?.id || ''), w]));
    if (bwCatCountEl) {
      bwCatCountEl.textContent = hitMap.size ? `${hitMap.size} HIT / ${catalogue.length}` : `${catalogue.length} MODELS`;
    }
    const curId = wireCurrentEntry?.id || '';
    bwCatalogueEl.innerHTML = catalogue.map((item, idx) => {
      const hit = hitMap.get(item.id);
      const isCur = item.id === curId;
      return `<button type="button" class="we2-bw-cat-row" data-bw-cat-id="${escapeHtml(item.id)}" aria-pressed="${String(isCur)}">`
        + `<span class="we2-bw-cat-row__idx">${String(idx + 1).padStart(2, '0')}</span>`
        + `<span class="we2-bw-cat-row__main"><strong>${escapeHtml(item.zh)}</strong><small>${escapeHtml(item.en)} · ${escapeHtml(item.film || 'WE2')}</small></span>`
        + (hit ? '<span class="we2-tag" data-state="live">HIT</span>' : `<span class="we2-bw-cat-row__order">${escapeHtml(String(item.buildOrder || 'y').toUpperCase())}</span>`)
        + `</button>`;
    }).join('');
    bwCatalogueEl.querySelectorAll('[data-bw-cat-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.dataset.bwCatId;
        const hit = hitMap.get(cid);
        const cat = catalogue.find((c) => c.id === cid);
        if (cat || hit) {
          openWireframe(hit ? { ...cat, ...hit } : cat, { list: wireTurnHits, autoAnimate: true, activate: false });
        }
      });
    });
  }

  function renderWireMeta() {
    const entry = wireCurrentEntry || {};
    const hitMap = new Map(wireTurnHits.map((w) => [String(w?.id || ''), w]));
    const isHit = Boolean(entry.id && (hitMap.has(entry.id) || entry.score != null || entry.hit_title));

    if (bwBadgeEl) {
      bwBadgeEl.textContent = wireErrorMsg ? 'ARCHIVE FALLBACK' : isHit ? 'SAG HIT' : 'CATALOGUE';
      bwBadgeEl.dataset.state = wireErrorMsg ? 'warn' : isHit ? 'live' : 'idle';
    }
    if (bwFilmEl) bwFilmEl.textContent = entry.film || 'WE2 · WIRE';
    if (bwScoreEl) {
      const sc = Number(entry.score);
      if (Number.isFinite(sc) && sc > 0) {
        bwScoreEl.hidden = false;
        bwScoreEl.textContent = `SAG ${sc <= 1 ? `${Math.round(sc * 100)}%` : sc.toFixed(2)}`;
      } else {
        bwScoreEl.hidden = true;
      }
    }
    if (bwTitleEl) {
      bwTitleEl.textContent = getLocale() === 'en'
        ? (entry.en || entry.zh || entry.id || '3D Engineering Wireframe Bay')
        : (entry.zh || entry.id || '3D 工程线框检视舱');
    }
    if (bwEnEl) {
      bwEnEl.textContent = getLocale() === 'en'
        ? (entry.zh || entry.hit_title || 'Engineering CAD Wireframe')
        : (entry.en || (entry.hit_title ? `SAG: ${entry.hit_title}` : 'Engineering CAD Wireframe'));
    }
    if (bwNoteEl) {
      const notes = [entry.note, wireModelObj?.study?.note].filter((s, i, a) => s && a.indexOf(s) === i);
      bwNoteEl.textContent = notes.join(' ') || localized('支持拖拽旋转、滚轮缩放、剖扫截面与爆炸分解检视。', 'Drag to orbit, wheel to zoom, scan cross-section or explode parts.');
    }
    if (bwDriveTagEl) {
      bwDriveTagEl.textContent = wireModelObj?.study?.drive || entry.film || 'WE2 · 3D WIRE';
    }
    if (bwFallbackEl && bwCanvas) {
      if (wireErrorMsg) {
        bwCanvas.hidden = true;
        bwFallbackEl.hidden = false;
        if (bwFallbackTitleEl) bwFallbackTitleEl.textContent = entry.zh || entry.id || '工程档案文字卡片';
        if (bwFallbackMsgEl) bwFallbackMsgEl.textContent = wireErrorMsg;
        if (bwFallbackNoteEl) bwFallbackNoteEl.textContent = entry.note || '可从右侧或下方 12 套工程线框目录切换其他模型。';
      } else {
        bwCanvas.hidden = false;
        bwFallbackEl.hidden = true;
      }
    }
  }

  function loadWireModel(entryOrId, { autoAnimate = true } = {}) {
    const raw = typeof entryOrId === 'string' ? { id: entryOrId } : (entryOrId && typeof entryOrId === 'object' ? entryOrId : {});
    const id = String(raw.id || '').trim();
    const cat = catalogue.find((c) => c.id === id) || null;
    wireCurrentEntry = { ...(cat || {}), ...raw, id };
    wireSelectedPart = null;
    wireScanOn = false;
    wireExplodeVal = 0;
    wireErrorMsg = '';

    const factory = id && Object.prototype.hasOwnProperty.call(models, id) ? models[id] : null;
    if (!factory || !bwCanvas) {
      wireInstance?.destroy?.();
      wireInstance = null;
      wireModelObj = null;
      wirePendingSpin = false;
      wireErrorMsg = id ? `未找到模型 "${id}" 的 3D 几何体，已降级显示工程档案。` : '未指定线框模型标识，已降级显示工程档案。';
      renderWireMeta();
      renderWireParts();
      renderWireCatalogue();
      syncWireControls();
      return;
    }

    try {
      const built = factory();
      wireModelObj = built;
      const view = wireCurrentEntry.view || cat?.view || { yaw: -30, pitch: 18, zoom: 1 };
      const buildOrder = wireCurrentEntry.buildOrder || cat?.buildOrder || 'y';
      const restricted = isMotionRestricted();
      const wantBuild = Boolean(autoAnimate) && !restricted;
      wireUserOperate = true;
      wireUserSpin = true;
      wirePendingSpin = wantBuild;

      if (!wireInstance) {
        wireInstance = new Wire(bwCanvas, {
          model: built,
          yaw: view.yaw ?? -30,
          pitch: view.pitch ?? 18,
          zoom: view.zoom ?? 1,
          build: wantBuild,
          buildMs: 1800,
          buildOrder,
          spin: !wantBuild && wireUserSpin && !restricted,
          spinSpeed: 8,
          operating: wireUserOperate && !restricted,
          interactive: true,
          onSelect: handleWirePartSelect,
        });
        bwCanvas.addEventListener('we2wire:render', onWireRenderFrame);
      } else {
        wireInstance.o.buildOrder = buildOrder;
        wireInstance.setExplode(0);
        wireInstance.setInspection('off', 0);
        wireInstance.select(null);
        wireInstance.setSpin(false);
        wireInstance.setModel(built, { build: wantBuild });
        wireInstance.setView({ yaw: view.yaw ?? -30, pitch: view.pitch ?? 18, zoom: view.zoom ?? 1 });
        wireInstance.setOperating(wireUserOperate && !restricted);
        if (!wantBuild) wireInstance.setSpin(wireUserSpin && !restricted);
      }
      requestAnimationFrame(() => {
        if (!destroyed && wireInstance && isVisible && activeDeck === 'wire') {
          wireInstance._size?.();
          wireInstance.render();
        }
      });
    } catch (err) {
      wireInstance?.destroy?.();
      wireInstance = null;
      wireModelObj = null;
      wirePendingSpin = false;
      wireErrorMsg = `3D 线框画布初始化异常（${err?.message || 'Canvas unavailable'}），已降级显示工程档案。`;
    }

    renderWireMeta();
    renderWireParts();
    renderWireCatalogue();
    syncWireControls();
  }

  bwReplayBtn?.addEventListener('click', () => {
    if (!wireInstance || wireErrorMsg) return;
    wireScanOn = false;
    wireExplodeVal = 0;
    wireInstance.setExplode(0);
    if (isMotionRestricted()) {
      wireInstance.skipBuild();
      syncWireControls();
      return;
    }
    wirePendingSpin = true;
    wireInstance.setSpin(false);
    wireInstance.replayBuild();
    wireInstance.setOperating(wireUserOperate);
    syncWireControls();
  });

  bwOperateBtn?.addEventListener('click', () => {
    if (!wireInstance || wireErrorMsg || !wireInstance._hasDrive) return;
    wireUserOperate = !wireUserOperate;
    if (!isMotionRestricted()) wireInstance.setOperating(wireUserOperate);
    syncWireControls();
  });

  bwSpinBtn?.addEventListener('click', () => {
    if (!wireInstance || wireErrorMsg) return;
    wireUserSpin = !wireUserSpin;
    if (!isMotionRestricted() && wireInstance.progress >= 1) {
      wireInstance.setSpin(wireUserSpin);
    }
    syncWireControls();
  });

  bwScanBtn?.addEventListener('click', () => {
    if (!wireInstance || wireErrorMsg) return;
    wireScanOn = !wireScanOn;
    if (wireScanOn) {
      if (isMotionRestricted()) wireInstance.setInspection('scan', 0.5);
      else wireInstance.playInspection('scan', { from: 0.05, to: 0.95, duration: 3000 });
    } else {
      wireInstance.setInspection('off', 0);
    }
    syncWireControls();
  });

  bwScanRange?.addEventListener('input', () => {
    if (!wireInstance || wireErrorMsg) return;
    const val = Math.min(100, Math.max(0, Number(bwScanRange.value) || 0)) / 100;
    wireScanOn = val > 0;
    if (wireScanOn) wireInstance.setInspection('scan', val);
    else wireInstance.setInspection('off', 0);
    syncWireControls();
  });

  bwExplodeBtn?.addEventListener('click', () => {
    if (!wireInstance || wireErrorMsg) return;
    wireExplodeVal = wireExplodeVal > 0 ? 0 : 0.65;
    wireInstance.setExplode(wireExplodeVal);
    syncWireControls();
  });

  bwExplodeRange?.addEventListener('input', () => {
    if (!wireInstance || wireErrorMsg) return;
    wireExplodeVal = Math.min(100, Math.max(0, Number(bwExplodeRange.value) || 0)) / 100;
    wireInstance.setExplode(wireExplodeVal);
    syncWireControls();
  });

  bwResetBtn?.addEventListener('click', () => {
    if (!wireInstance || wireErrorMsg) return;
    const cat = catalogue.find((c) => c.id === wireCurrentEntry?.id);
    const view = wireCurrentEntry?.view || cat?.view || { yaw: -30, pitch: 18, zoom: 1 };
    wireScanOn = false;
    wireExplodeVal = 0;
    wireSelectedPart = null;
    wireInstance.setExplode(0);
    wireInstance.setInspection('off', 0);
    wireInstance.select(null);
    wireInstance.setView({ yaw: view.yaw ?? -30, pitch: view.pitch ?? 18, zoom: view.zoom ?? 1 });
    renderWirePartSelection();
    syncWireControls();
  });

  const onWireSceneChange = () => {
    if (wireInstance) {
      requestAnimationFrame(() => {
        if (!destroyed && wireInstance) {
          wireInstance._colors?.();
          wireInstance.render();
        }
      });
    }
  };
  window.addEventListener('we2:scene-change', onWireSceneChange);

  const onWireMotionChange = () => {
    if (activeDeck === 'wire' && isVisible) resumeWireMotion();
    else syncWireControls();
  };
  reducedQuery.addEventListener?.('change', onWireMotionChange);

  const unsubLocaleWire = onLocaleChange(() => {
    applyLocale(bayEl);
    if (wireCurrentEntry) {
      renderWireMeta();
      renderWirePartSelection();
      renderWireCatalogue();
    }
  });

  // Subscribe to shared single audio engine
  const unsubMedia = telemetryVox?.subscribeMedia?.((snap) => {
    renderMediaDeck(snap);
  }) || (() => {});
  renderMediaDeck(mediaSnap);

  const onBayFreeze = () => {
    if (document.documentElement?.dataset?.frozen === 'true') {
      stopVizLoop();
      pauseWireMotion();
      wireInstance?.skipBuild?.();
      wirePendingSpin = false;
      syncWireControls();
    } else {
      if (isVisible && activeDeck === 'media') startVizLoop();
      if (isVisible && activeDeck === 'wire') resumeWireMotion();
    }
  };
  document.documentElement.addEventListener('we2:freeze', onBayFreeze);

  function openMedia(media, turnContext) {
    if (media) telemetryVox?.showMedia?.(media, turnContext);
    renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || mediaSnap);
    setDeck('media');
    onActivateBay?.('media');
  }

  function openImage(payload) {
    const list = Array.isArray(payload?.images) ? payload.images : (payload?.url || payload?.src ? [payload] : []);
    list.forEach((im, idx) => {
      const obj = typeof im === 'string' ? { url: im } : im;
      upsertImage(obj, { activate: idx === (payload?.index ?? 0), fromDossier: Boolean(payload?.fromDossier) });
    });
    if (!list.length) {
      renderImageDeck();
      setDeck('image');
      onActivateBay?.('image');
    }
  }

  function openDossier(payload) {
    upsertDossier(payload, { activate: true });
  }

  function openWireframe(entryOrId, { list = null, autoAnimate = true, activate = true } = {}) {
    if (Array.isArray(list)) {
      wireTurnHits = list.filter((item) => item && typeof item === 'object' && item.id);
    }
    syncCounts();
    if (activate) {
      setDeck('wire');
      onActivateBay?.('wire');
    }
    const target = entryOrId || wireTurnHits[0] || catalogue.find((c) => c.id === 'quantum550w') || catalogue[0];
    loadWireModel(target, { autoAnimate });
  }

  function openPayload(payload) {
    const kind = String(payload?.kind || 'document').toLowerCase();
    if (kind === 'media-bay' || kind === 'media') {
      openMedia(payload?.media || null, payload?.turnContext);
      return true;
    }
    if (kind === 'bilibili' && payload?.url) {
      openMedia({ title: payload.title || 'Bilibili', selected: { title: payload.title || 'Bilibili', bvid: payload.bvid, url: payload.url }, autoplay: true });
      return true;
    }
    if (kind === 'image') {
      openImage(payload);
      return true;
    }
    if (kind === 'wireframe' || kind === 'wire') {
      openWireframe(payload?.wireframe || payload?.model || payload, {
        list: Array.isArray(payload?.list) ? payload.list : (Array.isArray(payload?.wireframes) ? payload.wireframes : null),
        autoAnimate: payload?.autoAnimate !== false,
      });
      return true;
    }
    if (kind === 'opening' || kind === 'video') {
      return false; // Let opening MP4 use dedicated video stage dialog
    }
    openDossier(payload);
    return true;
  }

  function syncConversationAssets(state) {
    const turns = Array.isArray(state?.turns) ? state.turns : [];
    let latestMediaPayload = null;
    let latestWireHits = [];
    turns.forEach((t) => {
      if (Array.isArray(t?.images)) {
        t.images.forEach((im, idx) => {
          const u = typeof im === 'string' ? im : (im?.url || im?.src || im?.path);
          if (u) upsertImage({ url: u, title: (typeof im === 'object' && (im.title || im.name)) || `影像 #${idx + 1}` }, { activate: false });
        });
      }
      const mediaObj = t?.media || t?.media_player || null;
      if (mediaObj && typeof mediaObj === 'object') {
        const list = Array.isArray(mediaObj.items) && mediaObj.items.length
          ? mediaObj.items
          : (mediaObj.selected ? [mediaObj.selected] : []);
        if (list.length) {
          latestMediaPayload = {
            media: mediaObj,
            items: list,
            selected: mediaObj.selected || list[0],
            turnContext: { turnId: t.id || t.turn_id || '', chatId: state?.chat_id || '' },
          };
        }
      }
      const docObj = t?.document || t?.dossier || null;
      if (docObj && typeof docObj === 'object' && (docObj.content || docObj.blocks || docObj.url)) {
        upsertDossier({
          id: `doc:${t.id || docObj.title || ''}`,
          title: docObj.title || docObj.filename || docObj.name || '图文档案',
          format: docObj.format || 'DOC',
          content: docObj.content || docObj.text || '',
          blocks: Array.isArray(docObj.blocks) ? docObj.blocks : null,
          url: safeUrl(docObj.url || docObj.href),
        }, { activate: false });
      }
      if (t?.weather && typeof t.weather === 'object') {
        const w = t.weather;
        const city = w.city || w.location || '本地气象';
        const range = (w.temperature_min != null && w.temperature_max != null)
          ? `${w.temperature_min}°C ~ ${w.temperature_max}°C`
          : (w.temperature != null ? `${w.temperature}°C` : '');
        upsertDossier({
          id: `weather:${t.id || city}`,
          kind: 'forecast',
          format: 'METEO',
          title: `${city} · 气象遥测预报`,
          subtitle: [w.date, w.condition, range].filter(Boolean).join(' · '),
          weather: w,
        }, { activate: false });
      }
      const overview = Array.isArray(t?.local_overview) && t.local_overview.length
        ? t.local_overview
        : (Array.isArray(t?.local_overview_partial) ? t.local_overview_partial : []);
      if (overview.length) {
        upsertDossier({
          id: `host:${t.id || 'overview'}`,
          kind: 'status',
          format: 'TELEM',
          title: '本机态势快照 · HOST OVERVIEW',
          subtitle: `${overview.length} 项遥测通道`,
          items: overview,
        }, { activate: false });
      }
      const rawReply = String(t?.reply || '').replace(/\[EMO:[^\]]+\]/gi, '').trim();
      if (rawReply.length >= 220) {
        upsertDossier({
          id: `reply:${t.id || rawReply.slice(0, 24)}`,
          kind: 'document',
          format: 'MARKDOWN',
          title: String(t?.user || 'MOSS 深度答复').slice(0, 42),
          subtitle: `MOSS 550W · ${rawReply.length} 字符`,
          content: rawReply,
        }, { activate: false });
      }
      if (Array.isArray(t?.wireframes) && t.wireframes.length) {
        latestWireHits = t.wireframes.filter((item) => item && typeof item === 'object' && item.id);
      }
    });
    wireTurnHits = latestWireHits;
    syncCounts();
    if (activeDeck === 'dossier' && dossierShelf.length) renderDossierDeck();
    if (activeDeck === 'image' && imageGallery.length) renderImageDeck();
    if (activeDeck === 'wire') renderWireCatalogue();
    if (latestMediaPayload) {
      const sig = `${latestMediaPayload.items.length}:${latestMediaPayload.selected?.media_id || latestMediaPayload.selected?.title || ''}`;
      if (sig !== hydratedMediaSig) {
        hydratedMediaSig = sig;
        hydratedMedia = latestMediaPayload;
        if (!mediaSnap.active) renderMediaDeck(mediaSnap);
      }
    }
    const mediaCount = mediaSnap.items?.length || hydratedMedia?.items?.length || 0;
    const wireframeCount = wireTurnHits.length;
    if (mediaCount || imageGallery.length || dossierShelf.length || wireframeCount) {
      onAssetsReady?.({ mediaCount, imageCount: imageGallery.length, dossierCount: dossierShelf.length, wireframeCount });
    }
  }

  return {
    openMedia,
    openImage,
    openDossier,
    openWireframe,
    openPayload,
    syncConversationAssets,
    setDeck,
    setVisible,
    setExpanded,
    getActiveDeck: () => activeDeck,
    destroy() {
      destroyed = true;
      stopVizLoop();
      pauseWireMotion();
      wireInstance?.destroy?.();
      wireInstance = null;
      bwCanvas?.removeEventListener('we2wire:render', onWireRenderFrame);
      window.removeEventListener('we2:scene-change', onWireSceneChange);
      reducedQuery.removeEventListener?.('change', onWireMotionChange);
      unsubLocaleWire();
      unsubMedia();
      window.removeEventListener('keydown', onKeyDown);
      document.documentElement.removeEventListener('we2:freeze', onBayFreeze);
      cinemaWrap.remove();
    },
  };
}
