/**
 * WE2 MOSS 550W Single-Layer Native <dialog> Modals Controller.
 *
 * Manages native <dialog class="we2-dialog"> surfaces:
 *  1. Auth Gate (#we2-dlg-auth) — supports data-required="true" (blocks Esc & backdrop close)
 *  2. Cmd+K Command Palette (#we2-dlg-cmdk) — full parity command catalog + free-prompt fallback
 *  3. 7-Tab Console Settings (#we2-dlg-settings) — driven by settings-tabs.js
 *  4. Stage Full Viewer (#we2-dlg-viewer) — Opening MP4 / 5-Day Forecast / Status / Bilibili / Image / Document
 *  Plus single floating toast (#we2-toast) and coordination with #we2-dlg-brain.
 */
import { copyText, escapeHtml, isTrustedBilibiliUrl } from './markdown.js';
import { getLocale, localized, setLocale } from './i18n-we2.js';
import { createSettingsTabsController } from './settings-tabs.js';
import { renderWeatherForecastModal } from './weather-geo-we2.js';

function safeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  return /^(?:https?:|blob:)/i.test(s) ? s : '';
}

export function createModalsController({
  api,
  themeStore,
  stage,
  voiceDuplex,
  telemetryVox,
  brainHub,
  onAuthSuccess,
  onToast,
  onLog,
  onAction,
} = {}) {
  const authDlg = document.getElementById('we2-dlg-auth');
  const authForm = document.getElementById('we2-auth-form');
  const authCodeEl = document.getElementById('we2-auth-code');
  const authPassWrap = document.getElementById('we2-auth-pass-wrap');
  const authPassEl = document.getElementById('we2-auth-password');
  const authHintEl = document.getElementById('we2-auth-hint');
  const authCurrentEl = document.getElementById('we2-auth-current');
  const authErrEl = document.getElementById('we2-auth-error');
  const authCloseBtn = document.getElementById('we2-auth-close-btn');
  const authCancelBtn = document.getElementById('we2-auth-cancel-btn');
  const authLogoutBtn = document.getElementById('we2-auth-logout-btn');
  const authSubmitBtn = document.getElementById('we2-auth-submit-btn');

  const cmdkDlg = document.getElementById('we2-dlg-cmdk');
  const cmdkInput = document.getElementById('we2-cmdk-input');
  const cmdkList = document.getElementById('we2-cmdk-list');

  const settingsDlg = document.getElementById('we2-dlg-settings');
  const settingsTabBody = document.getElementById('we2-settings-tab-body');
  const settingsTabBtns = [...document.querySelectorAll('[data-settings-tab]')];
  const setCNote = document.getElementById('we2-set-c-note');

  const brainDlg = document.getElementById('we2-dlg-brain');

  const viewerDlg = document.getElementById('we2-dlg-viewer');
  const viewerKindEl = document.getElementById('we2-viewer-kind');
  const viewerTitleEl = document.getElementById('we2-viewer-title');
  const viewerCopyBtn = document.getElementById('we2-viewer-copy');
  const viewerExtLink = document.getElementById('we2-viewer-ext');
  const viewerBodyEl = document.getElementById('we2-viewer-body');

  const toastEl = document.getElementById('we2-toast');
  const toastTextEl = document.getElementById('we2-toast-text');
  const toastCloseBtn = document.getElementById('we2-toast-close');

  const allDialogs = [authDlg, cmdkDlg, settingsDlg, viewerDlg, brainDlg].filter(Boolean);
  const focusReturnMap = new WeakMap();
  let currentAuth = { role: 'C', code: '', authorized: false, is_admin: false };
  let toastTimer = 0;
  let cmdkItems = [];
  let cmdkActiveIdx = 0;
  let viewerCopyPayload = '';

  const isAdmin = () => currentAuth?.role === 'CS' || Boolean(currentAuth?.is_admin);

  function hideToast() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = 0;
    }
    if (toastEl) toastEl.hidden = true;
  }

  function showToast(msg, tone = 'ok') {
    if (!toastEl || !toastTextEl) return;
    const text = String(msg || '').trim();
    if (!text) return;
    toastEl.dataset.tone = tone === 'alert' || tone === 'signal' || tone === 'focus' ? tone : 'ok';
    const span = toastTextEl.querySelector('span') || toastTextEl;
    span.textContent = text;
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 3600);
  }

  toastCloseBtn?.addEventListener('click', hideToast);

  function closeDialog(dlg) {
    if (!dlg || !dlg.open) return;
    if (dlg.dataset.required === 'true') return;
    dlg.close();
  }

  function openSingleDialog(dlg) {
    if (!dlg) return;
    if (authDlg?.open && authDlg.dataset.required === 'true' && dlg !== authDlg) return;
    for (const other of allDialogs) {
      if (other !== dlg && other.open && other.dataset.required !== 'true') {
        other.close();
      }
    }
    if (!dlg.open) {
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (opener) focusReturnMap.set(dlg, opener);
      dlg.showModal();
    }
  }

  const settingsTabs = createSettingsTabsController({
    mountEl: settingsTabBody,
    tabBtns: settingsTabBtns,
    api,
    themeStore,
    stage,
    voiceDuplex,
    telemetryVox,
    openViewer: (payload) => openViewer(payload),
    onToast: (msg, tone) => (onToast || showToast)(msg, tone),
    onLog,
    onAction: (act) => {
      if (act?.type === 'replay-opening') {
        openViewer({ kind: 'opening', title: '550W · MOSS 开机引导序列', url: '/conversation-assets/opening.mp4' });
        return;
      }
      onAction?.(act);
    },
  });

  allDialogs.forEach((dlg) => {
    dlg.addEventListener('cancel', (ev) => {
      if (dlg.dataset.required === 'true') {
        ev.preventDefault();
      }
    });
    dlg.addEventListener('click', (ev) => {
      if (ev.target === dlg && dlg.dataset.required !== 'true') {
        closeDialog(dlg);
      }
    });
    dlg.addEventListener('close', () => {
      if (dlg === viewerDlg && viewerBodyEl) {
        viewerBodyEl.replaceChildren();
        viewerCopyPayload = '';
      }
      if (dlg === settingsDlg) {
        settingsTabs.setOpen(false);
      }
      const prev = focusReturnMap.get(dlg);
      focusReturnMap.delete(dlg);
      if (prev && prev.isConnected) {
        try { prev.focus(); } catch { /* ignore */ }
      }
    });
  });

  document.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('[data-dialog-close]');
    if (!btn) return;
    const dlg = btn.closest('dialog');
    if (dlg) closeDialog(dlg);
  });

  // ── 1. Auth Gate ──
  function setAuthError(msg) {
    if (!authErrEl) return;
    const span = authErrEl.querySelector('span') || authErrEl;
    if (!msg) {
      authErrEl.hidden = true;
      span.textContent = '';
    } else {
      span.textContent = String(msg);
      authErrEl.hidden = false;
    }
  }

  function openAuth({ required = false, switchMode = false, reason = '' } = {}) {
    if (!authDlg) return;
    const req = Boolean(required);
    authDlg.dataset.required = String(req);
    if (authCloseBtn) authCloseBtn.hidden = req;
    if (authCancelBtn) authCancelBtn.hidden = req;
    if (authLogoutBtn) authLogoutBtn.hidden = req || !currentAuth.authorized;
    if (authCurrentEl) {
      if (currentAuth.authorized && currentAuth.code) {
        authCurrentEl.hidden = false;
        authCurrentEl.textContent = localized(
          `当前已授权：${currentAuth.role} · ${currentAuth.code}`,
          `Authorized: ${currentAuth.role} · ${currentAuth.code}`,
        );
      } else {
        authCurrentEl.hidden = true;
      }
    }
    if (authHintEl) {
      authHintEl.textContent = reason || (switchMode
        ? localized('输入新的 4 位授权码切换操作员身份（CS 管理员码如 MOSS，或任意 4 位 C 级访客码）。', 'Enter a 4-char code to switch operator role (CS admin or 4-char C guest).')
        : localized('输入 4 位授权码进入 550W 控制台：CS 管理员码开放完整系统配置，C 级访客码拥有独立会话空间。', 'Enter 4-char access code: CS unlocks full system config; C grants isolated session.'));
    }
    if (authCodeEl) authCodeEl.value = '';
    if (authPassEl) authPassEl.value = '';
    if (authPassWrap) authPassWrap.hidden = true;
    setAuthError('');
    openSingleDialog(authDlg);
    setTimeout(() => authCodeEl?.focus(), 30);
  }

  function closeAuth() {
    if (!authDlg) return;
    authDlg.dataset.required = 'false';
    if (authDlg.open) authDlg.close();
  }

  authForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const code = String(authCodeEl?.value || '').trim().toUpperCase();
    const password = String(authPassEl?.value || '');
    if (!/^[A-Z0-9]{4}$/.test(code)) {
      setAuthError(localized('授权码须为 4 位英文字母或数字（例如 MOSS 或 TEST）。', 'Access code must be 4 alphanumeric chars.'));
      authCodeEl?.focus();
      return;
    }
    setAuthError('');
    if (authSubmitBtn) authSubmitBtn.disabled = true;
    try {
      const auth = await api?.verifyAuth?.(password ? { code, password } : { code });
      currentAuth = {
        role: auth?.role === 'CS' || auth?.is_admin ? 'CS' : 'C',
        code: String(auth?.code || code),
        authorized: Boolean(auth?.authorized ?? true),
        is_admin: Boolean(auth?.role === 'CS' || auth?.is_admin),
      };
      closeAuth();
      onAuthSuccess?.(currentAuth);
      (onToast || showToast)(`身份核验通过：${currentAuth.role} · ${currentAuth.code}`, 'ok');
      onLog?.({ source: 'AUTH', text: `已核验身份 ${currentAuth.role} · ${currentAuth.code}`, level: 'ok' });
    } catch (err) {
      const msg = String(err?.message || '授权验证失败');
      if (/密码|口令|password/i.test(msg) && authPassWrap) {
        authPassWrap.hidden = false;
        authPassEl?.focus();
      }
      setAuthError(msg);
    } finally {
      if (authSubmitBtn) authSubmitBtn.disabled = false;
    }
  });

  authLogoutBtn?.addEventListener('click', async () => {
    authLogoutBtn.disabled = true;
    try {
      await api?.logoutAuth?.();
      currentAuth = { role: 'C', code: '', authorized: false, is_admin: false };
      (onToast || showToast)('已注销当前授权会话。', 'signal');
      openAuth({ required: true, reason: '会话已注销，请重新输入 4 位授权码。' });
    } catch (err) {
      setAuthError(err?.message || '注销失败');
    } finally {
      authLogoutBtn.disabled = false;
    }
  });

  // ── 2. Expanded Cmd+K Command Palette ──
  function buildCmdkCatalog(query) {
    const q = String(query || '').trim().toLowerCase();
    const all = [];

    const scenes = themeStore?.SCENES || [];
    scenes.forEach((sc) => {
      all.push({
        badge: 'SCENE',
        label: `切换视觉场景 · ${sc.label}`,
        meta: sc.code,
        keywords: `scene theme 主题 场景 ${sc.id} ${sc.code} ${sc.label} ${sc.labelEn}`,
        run: () => {
          themeStore?.setScene?.(sc.id);
          (onToast || showToast)(`已切换场景：${sc.label}`, 'focus');
        },
      });
    });

    all.push({
      badge: 'THEME',
      label: '切换主题皮肤 · WE1 经典驾驶舱',
      meta: 'WE1 · ALT+1',
      keywords: 'theme skin we1 皮肤 主题 切回 原版 经典 驾驶舱',
      run: () => {
        if (typeof themeStore?.switchToWe1 === 'function') themeStore.switchToWe1({ preserveSettings: false });
        else window.location.href = '/?theme=we1';
      },
    });

    const layouts = themeStore?.LAYOUTS || [];
    layouts.forEach((ly, i) => {
      const themeCode = themeStore?.layoutToTheme?.(ly.id)?.toUpperCase() || `WE2-${ly.code}`;
      all.push({
        badge: 'THEME',
        label: `切换主题皮肤 · ${ly.label}`,
        meta: `${themeCode} · ALT+${i + 2}`,
        keywords: `theme skin layout 皮肤 主题 布局 版式 ${themeCode.toLowerCase()} ${ly.id} ${ly.code} ${ly.label} ${ly.labelEn} ${ly.desc}`,
        run: () => {
          themeStore?.setLayout?.(ly.id);
          (onToast || showToast)(`已切换布局：${ly.label}`, 'focus');
        },
      });
    });

    [
      { id: 'entity',  label: '主视场 · 550W 3D 实时机体 (ENTITY)', meta: '550W 3D' },
      { id: 'optical', label: '主视场 · 550W 光学单眼 (OPTICAL)',   meta: 'OPTICAL' },
    ].forEach((m) => {
      all.push({
        badge: 'STAGE',
        label: m.label,
        meta: m.meta,
        keywords: `stage 视场 3d optical ${m.id} ${m.label}`,
        run: () => stage?.setMode?.(m.id),
      });
    });

    all.push({
      badge: 'CORE',
      label: '切换 ∞ 量子矩阵渲染 · 光束 / 灵气',
      meta: '∞ MODE',
      keywords: 'infinity neural beam aura 量子矩阵 光束 灵气',
      run: () => {
        const modeBtn = document.querySelector('[data-ops-inf-mode]');
        if (modeBtn) modeBtn.click();
      },
    });

    all.push({
      badge: 'WALL',
      label: '打开 16:9 全球态势监视墙 · Situation Wall',
      meta: '16:9 WALL',
      keywords: 'wall 态势墙 大屏 monitor situation',
      run: () => {
        const href = themeStore?.getWallHref?.() || './wall.html';
        window.open(href, '_blank', 'noopener,noreferrer');
      },
    });

    ['solid', 'wire', 'pulse', 'assembly'].forEach((rv) => {
      all.push({
        badge: '3D',
        label: `3D 模型显影 · ${rv.toUpperCase()}`,
        meta: rv.toUpperCase(),
        keywords: `3d reveal wireframe solid pulse assembly 线框 显影 ${rv}`,
        run: () => {
          stage?.setMode?.('entity');
          stage?.setRevealMode?.(rv);
        },
      });
    });

    all.push({
      badge: '3D',
      label: '切换顶部吊轨显隐 · Toggle Overhead Rail',
      meta: 'RAIL',
      keywords: 'rail 吊轨 mount 性能优化',
      run: () => {
        let next = true;
        try {
          next = localStorage.getItem('moss.we2.railHidden.v2') !== 'true';
          localStorage.setItem('moss.we2.railHidden.v2', String(next));
        } catch { /* ignore */ }
        stage?.setRailHidden?.(next);
      },
    });

    [
      { id: 'mono-white', label: '550W OLED · 冷白工程屏' },
      { id: 'ssd-dual', label: '550W OLED · 双态量子屏' },
      { id: 'ice-cyan', label: '550W OLED · 冰青遥测屏' },
      { id: 'amber', label: '550W OLED · 琥珀警戒屏' },
      { id: 'phosphor-green', label: '550W OLED · 荧光绿矩阵' },
      { id: 'moss-red', label: '550W OLED · 550W 锐红' },
    ].forEach((ol) => {
      all.push({
        badge: 'OLED',
        label: ol.label,
        meta: ol.id.toUpperCase(),
        keywords: `oled screen 550w ${ol.id} ${ol.label}`,
        run: () => stage?.setOledPreset?.(ol.id),
      });
    });

    if (isAdmin()) {
      [
        { tab: 'soul', label: '大脑中枢 · Soul 灵魂与长期记忆' },
        { tab: 'sag', label: '大脑中枢 · SAG 本地知识库与切片' },
        { tab: 'rsi', label: '大脑中枢 · RSI 自进化与情感时间线' },
        { tab: 'autonomy', label: '大脑中枢 · v11 自主巡检 / Hermes / Heartbeat' },
        { tab: 'iot', label: '大脑中枢 · IoT 智能家居 / 硬件 / MCP' },
      ].forEach((b) => {
        all.push({
          badge: 'BRAIN',
          label: b.label,
          meta: b.tab.toUpperCase(),
          keywords: `brain hub 大脑 ${b.tab} ${b.label}`,
          run: () => onAction?.({ type: 'open-brain', tab: b.tab }),
        });
      });
    }

    all.push(
      {
        badge: 'VOX',
        label: '切换云端全双工对话 · Cloud Realtime LIVE',
        meta: 'LIVE',
        keywords: 'live cloud realtime duplex 全双工 云端 语音',
        run: () => onAction?.({ type: 'toggle-live' }),
      },
      {
        badge: 'VOX',
        label: '切换本地连续全双工 · Local Duplex',
        meta: 'DUPLEX',
        keywords: 'duplex local vad 全双工 本地 语音',
        run: () => onAction?.({ type: 'toggle-duplex' }),
      },
      {
        badge: 'VOX',
        label: '切换播报静音 · Audio Mute',
        meta: 'CTRL+SHIFT+M',
        keywords: 'mute audio 静音 播报 语音',
        run: () => onAction?.({ type: 'toggle-mute' }),
      },
      {
        badge: 'VISION',
        label: '屏幕截取提问 · Screen Capture',
        meta: 'ALT+S',
        keywords: 'screen capture 截屏 屏幕 视觉',
        run: () => onAction?.({ type: 'capture-screen' }),
      },
      {
        badge: 'VISION',
        label: '打开光学摄像头预览舱 · OPT-CAM Preview',
        meta: '/CAM',
        keywords: 'camera cam opt-cam preview 摄像头 镜头 预览 光学',
        run: () => onAction?.({ type: 'open-camera-preview' }),
      },
      {
        badge: 'VISION',
        label: '开关手势控机与光学战术舱 · Hand Gesture Deck',
        meta: 'ALT+G',
        keywords: 'gesture hand cam 手势 控机 摄像头 骨架',
        run: () => onAction?.({ type: 'toggle-gesture' }),
      },
      ...(isAdmin() ? [{
        badge: 'SAG',
        label: '镜头识图入库 · Capture Camera to Local SAG',
        meta: 'VISION->SAG',
        keywords: 'sag vision camera capture 识图 入库 知识库 摄像头 镜头',
        run: () => onAction?.({ type: 'vision-to-sag' }),
      }] : []),
      {
        badge: 'VISION',
        label: '读取活动窗口内容 · Window Read',
        meta: 'WIN',
        keywords: 'window read 读屏 窗口',
        run: () => onAction?.({ type: 'window-read' }),
      },
      {
        badge: 'SET',
        label: '打开 BSC-IQC 数字工牌 · Badge & Auth',
        meta: 'BADGE',
        keywords: 'badge 工牌 门禁 权限',
        run: () => openSettings('badge'),
      },
      {
        badge: 'SET',
        label: '打开城市定位与气象预报 · Geo City Picker',
        meta: 'GEO',
        keywords: 'city geo weather 城市 定位 天气',
        run: () => openSettings('geo'),
      },
      {
        badge: 'VIEW',
        label: '重播 550W 开机影像 · Replay Opening Video',
        meta: 'MP4',
        keywords: 'opening video replay 开机 视频',
        run: () => openViewer({ kind: 'opening', title: '550W · MOSS 开机引导序列', url: '/conversation-assets/opening.mp4' }),
      },
      {
        badge: 'LANG',
        label: '切换界面语言 · Switch Language 中文/EN',
        meta: getLocale().toUpperCase(),
        keywords: 'lang language i18n 中文 english 语言',
        run: () => {
          setLocale(getLocale() === 'en' ? 'zh-CN' : 'en');
          onAction?.({ type: 'locale-changed', locale: getLocale() });
        },
      },
    );

    [
      { id: 'companion', label: '战术模式 · 日常伴侣 (COMPANION)' },
      { id: 'focus',     label: '战术模式 · 专注工作 (FOCUS)' },
      { id: 'night',     label: '战术模式 · 深夜轻语 (NIGHT)' },
      { id: 'briefing',  label: '战术模式 · 战情简报 (BRIEFING)' },
    ].forEach((tm) => {
      all.push({
        badge: 'MODE',
        label: tm.label,
        meta: tm.id.toUpperCase(),
        keywords: `tactical mode 模式 ${tm.id} ${tm.label}`,
        run: async () => {
          await api?.setTacticalMode?.(tm.id);
          (onToast || showToast)(`已切换：${tm.label}`, 'ok');
        },
      });
    });

    all.push(
      {
        badge: 'CMD',
        label: '新建对话会话 · New Session',
        meta: 'CHAT',
        keywords: 'new chat 新建 会话',
        run: () => api?.postAction?.('new-chat', {}),
      },
      {
        badge: 'CMD',
        label: '切换沉浸专注模式 · Toggle Zen Mode',
        meta: 'ALT+Z',
        keywords: 'zen 沉浸 专注 全屏',
        run: () => onAction?.({ type: 'toggle-zen' }),
      },
      {
        badge: 'CMD',
        label: '冻结 / 恢复界面动效 · Freeze Frame',
        meta: 'KEY F',
        keywords: 'freeze pause 冻结 暂停',
        run: () => onAction?.({ type: 'toggle-freeze' }),
      },
      {
        badge: 'CMD',
        label: '打开系统设置工作台 · Console Settings',
        meta: 'SET',
        keywords: 'settings voice 设置 语音',
        run: () => openSettings('display'),
      },
      {
        badge: 'CMD',
        label: '切换操作员授权码 · Switch Auth Code',
        meta: 'AUTH',
        keywords: 'auth login 授权 登录 切换',
        run: () => openAuth({ switchMode: true }),
      },
      {
        badge: 'CMD',
        label: '打开 16:9 态势大屏 · Open Wall',
        meta: 'WALL',
        keywords: 'wall 大屏 态势墙',
        run: () => { window.location.href = themeStore?.getWallHref?.() || './wall.html'; },
      },
      {
        badge: 'LINK',
        label: api?.getMode?.() === 'simulated' ? '切回 LIVE 真后端直连' : '切换至 SIM 离线演练模式',
        meta: api?.getMode?.() === 'simulated' ? 'LIVE' : 'SIM',
        keywords: 'sim live 离线 演练 直连',
        run: () => api?.forceSimulated?.(api?.getMode?.() !== 'simulated'),
      },
    );

    const chats = api?.getState?.()?.chats || [];
    chats.slice(0, 6).forEach((c) => {
      all.push({
        badge: 'CHAT',
        label: `切换会话 · ${c.title || c.id}`,
        meta: String(c.id).slice(0, 8),
        keywords: `chat session 会话 ${c.title || ''} ${c.id}`,
        run: () => api?.postAction?.('switch-chat', { id: c.id }),
      });
    });

    const filtered = q
      ? all.filter((item) => item.keywords.toLowerCase().includes(q) || item.label.toLowerCase().includes(q))
      : all;

    if (q) {
      filtered.push({
        badge: 'ASK',
        label: `直接向 MOSS 提问：“${query.trim()}”`,
        meta: 'ENTER',
        keywords: q,
        run: () => onAction?.({ type: 'submit-prompt', text: query.trim() }),
      });
    }
    return filtered;
  }

  function renderCmdkList() {
    if (!cmdkList) return;
    cmdkItems = buildCmdkCatalog(cmdkInput?.value || '');
    if (cmdkActiveIdx >= cmdkItems.length) cmdkActiveIdx = Math.max(0, cmdkItems.length - 1);
    cmdkList.replaceChildren();
    cmdkItems.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'we2-moss-cmdk-row';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === cmdkActiveIdx));
      btn.innerHTML = `<span class="we2-code-badge" data-tone="ueg">${escapeHtml(item.badge)}</span>`
        + `<span>${escapeHtml(item.label)}</span>`
        + `<span class="we2-ops__item-meta">${escapeHtml(item.meta)}</span>`;
      btn.addEventListener('click', () => {
        closeDialog(cmdkDlg);
        void Promise.resolve(item.run?.()).catch((err) => {
          (onToast || showToast)(err?.message || '命令执行失败', 'alert');
        });
      });
      cmdkList.append(btn);
    });
  }

  function openCmdk() {
    if (!cmdkDlg) return;
    if (cmdkInput) cmdkInput.value = '';
    cmdkActiveIdx = 0;
    renderCmdkList();
    openSingleDialog(cmdkDlg);
    setTimeout(() => cmdkInput?.focus(), 20);
  }

  cmdkInput?.addEventListener('input', () => {
    cmdkActiveIdx = 0;
    renderCmdkList();
  });

  cmdkInput?.addEventListener('keydown', (ev) => {
    if (!cmdkItems.length) return;
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      cmdkActiveIdx = (cmdkActiveIdx + 1) % cmdkItems.length;
      renderCmdkList();
      cmdkList?.children[cmdkActiveIdx]?.scrollIntoView({ block: 'nearest' });
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      cmdkActiveIdx = (cmdkActiveIdx - 1 + cmdkItems.length) % cmdkItems.length;
      renderCmdkList();
      cmdkList?.children[cmdkActiveIdx]?.scrollIntoView({ block: 'nearest' });
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      const picked = cmdkItems[cmdkActiveIdx];
      closeDialog(cmdkDlg);
      if (picked) {
        void Promise.resolve(picked.run?.()).catch((err) => {
          (onToast || showToast)(err?.message || '命令执行失败', 'alert');
        });
      }
    }
  });

  // ── 3. 7-Tab Settings Workbench ──
  function syncSettingsControls(opts = {}) {
    settingsTabs.syncControls(opts);
    if (setCNote) setCNote.hidden = isAdmin();
  }

  function openSettings(tab = 'display') {
    if (!settingsDlg) return;
    syncSettingsControls();
    openSingleDialog(settingsDlg);
    settingsTabs.setOpen(true);
    settingsTabs.setActiveTab(tab || 'display');
  }

  // ── 4. Full-Stage Viewer (.we2-dialog--stage) ──
  function openViewer(payload = {}) {
    if (!viewerDlg || !viewerBodyEl) return;
    const kind = String(payload.kind || 'document').toLowerCase();
    const title = String(payload.title || '全幅检视器');
    viewerDlg.dataset.viewerKind = (kind === 'forecast' || kind === 'weather') ? 'forecast' : kind;
    if (viewerKindEl) viewerKindEl.textContent = (kind === 'forecast' || kind === 'weather') ? 'METEO' : kind.toUpperCase();
    if (viewerTitleEl) viewerTitleEl.textContent = title;
    viewerBodyEl.replaceChildren();
    viewerCopyPayload = '';
    if (viewerCopyBtn) viewerCopyBtn.hidden = true;
    if (viewerExtLink) {
      viewerExtLink.hidden = true;
      viewerExtLink.removeAttribute('href');
    }

    if (kind === 'opening' || kind === 'video') {
      const url = safeUrl(payload.url || '/conversation-assets/opening.mp4');
      if (!url) {
        viewerBodyEl.innerHTML = '<p class="we2-field-error"><span>视频地址未通过安全校验。</span></p>';
      } else {
        const video = document.createElement('video');
        video.className = 'we2-moss-viewer-video';
        video.src = url;
        video.controls = true;
        video.autoplay = true;
        video.playsInline = true;
        video.addEventListener('error', () => {
          const note = document.createElement('p');
          note.className = 'we2-field-hint';
          note.textContent = localized('无法加载开机视频资源，请确认服务已启动或切换至主控台。', 'Unable to load opening video asset.');
          viewerBodyEl.append(note);
        }, { once: true });
        viewerBodyEl.append(video);
      }
    } else if (kind === 'forecast' || kind === 'weather') {
      const w = payload.weather || payload.data || {};
      renderWeatherForecastModal(viewerBodyEl, {
        weather: w,
        geo: payload.geo || {},
        isEn: getLocale() === 'en',
        onOpenGeoSettings: () => {
          closeDialog(viewerDlg);
          openSettings('geo');
        },
      });
    } else if (kind === 'status' || kind === 'local_overview') {
      const rows = Array.isArray(payload.items) ? payload.items : Object.entries(payload.data || payload.overview || {});
      if (rows.length) {
        const table = document.createElement('table');
        table.className = 'we2-table';
        table.innerHTML = `<thead><tr><th>ITEM</th><th>VALUE</th></tr></thead><tbody>${rows.map((r) => {
          const [k, v] = Array.isArray(r) ? r : [r.label || r.name || r.key, r.value ?? r.detail ?? ''];
          return `<tr><td>${escapeHtml(String(k))}</td><td>${escapeHtml(typeof v === 'object' ? JSON.stringify(v) : String(v))}</td></tr>`;
        }).join('')}</tbody>`;
        viewerBodyEl.append(table);
      } else {
        const pre = document.createElement('pre');
        pre.className = 'we2-moss-viewer-pre';
        pre.textContent = String(payload.content || payload.text || JSON.stringify(payload, null, 2));
        viewerBodyEl.append(pre);
      }
    } else if (kind === 'image') {
      const url = safeUrl(payload.url);
      if (!url) {
        viewerBodyEl.innerHTML = '<p class="we2-field-error"><span>图像地址未通过安全校验。</span></p>';
      } else {
        const img = document.createElement('img');
        img.className = 'we2-moss-viewer-img';
        img.src = url;
        img.alt = title;
        viewerBodyEl.append(img);
        if (viewerExtLink) {
          viewerExtLink.href = url;
          viewerExtLink.hidden = false;
        }
      }
    } else if (kind === 'bilibili') {
      const url = String(payload.url || '').trim();
      if (!isTrustedBilibiliUrl(url)) {
        viewerBodyEl.innerHTML = '<p class="we2-field-error"><span>拒绝嵌入非受信任的 Bilibili 播放地址。</span></p>';
      } else {
        const frame = document.createElement('iframe');
        frame.className = 'we2-moss-viewer-iframe';
        frame.src = url;
        frame.title = title;
        frame.referrerPolicy = 'no-referrer';
        frame.allowFullscreen = true;
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
        viewerBodyEl.append(frame);
      }
    } else {
      const text = String(payload.content || payload.text || '');
      const pre = document.createElement('pre');
      pre.className = 'we2-moss-viewer-pre';
      pre.textContent = text || '（空文档）';
      viewerBodyEl.append(pre);
      if (text) {
        viewerCopyPayload = text;
        if (viewerCopyBtn) viewerCopyBtn.hidden = false;
      }
      const ext = safeUrl(payload.url);
      if (ext && viewerExtLink) {
        viewerExtLink.href = ext;
        viewerExtLink.hidden = false;
      }
    }

    openSingleDialog(viewerDlg);
  }

  viewerCopyBtn?.addEventListener('click', async () => {
    if (!viewerCopyPayload) return;
    const ok = await copyText(viewerCopyPayload);
    (onToast || showToast)(ok ? '已复制文档全文。' : '复制失败', ok ? 'ok' : 'alert');
  });

  return {
    openAuth,
    closeAuth,
    openCmdk,
    openSettings,
    openViewer,
    showToast,
    syncAuth(auth) {
      currentAuth = {
        role: auth?.role === 'CS' || auth?.is_admin ? 'CS' : 'C',
        code: String(auth?.code || ''),
        authorized: Boolean(auth?.authorized),
        is_admin: Boolean(auth?.role === 'CS' || auth?.is_admin),
      };
      settingsTabs.syncAuth(currentAuth);
      syncSettingsControls();
    },
    syncSettingsControls,
    destroy() {
      hideToast();
      settingsTabs.destroy();
      allDialogs.forEach((dlg) => {
        if (dlg.open) {
          dlg.dataset.required = 'false';
          dlg.close();
        }
      });
    },
  };
}
