/**
 * Tactical Ctrl+K / Cmd+K Command Palette Controller.
 * Receives DOM nodes and action callbacks via factory injection (zero bare getElementById).
 */
import { escapeHtml } from './hud/utils.js';
import { getLocale, t } from './i18n.js';

export function createCmdkPaletteController({
  dlgEl,
  inputEl,
  listEl,
  triggerBtn,
  isAdmin,
  getModels,
  onToggleDrawer,
  onToggleDetach,
  onResetLayout,
  onToggleMute,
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
}) {
  let filtered = [];
  let activeIdx = 0;

  function buildItems() {
    const isZh = getLocale().startsWith('zh');
    const L = (zh, en) => (isZh ? zh : en);
    const items = [
      { group: L('通讯与布局', 'LAYOUT'), kw: 'drawer chat 抽屉 聊天 通讯 侧滑', label: L('展开 / 收起侧滑聊天抽屉 (Alt+C)', 'Toggle Slide-Out Comms Drawer (Alt+C)'), run: () => onToggleDrawer?.() },
      { group: L('通讯与布局', 'LAYOUT'), kw: 'float popup detach 浮窗 弹窗 独立 停靠', label: L('切换聊天框独立悬浮窗 / 停靠抽屉', 'Toggle Floating Comms Window / Drawer'), run: () => onToggleDetach?.() },
      { group: L('通讯与布局', 'LAYOUT'), kw: 'reset layout 布局 还原 默认 双栏 拖拽', label: L('恢复默认左右双栏与聊天框布局', 'Reset Dual-Rail & Comms Drawer Layout'), run: () => onResetLayout?.() },
      { group: L('声学控制', 'AUDIO'), kw: 'mute focus 静音 静默 会议 关闭声音', label: L('一键切换会议静音 / 静默总闸 (Ctrl+Shift+M)', 'Toggle Meeting Focus Mute (Ctrl+Shift+M)'), run: () => onToggleMute?.() },
      { group: L('陪伴语气', 'TONE'), label: L('陪伴语气 · 熟人搭档', 'Tone · Trusted Partner'), run: () => onSelectPersonality?.('partner') },
      { group: L('陪伴语气', 'TONE'), label: L('陪伴语气 · 550W 绝对理性', 'Tone · 550W Rational'), run: () => onSelectPersonality?.('rational') },
      { group: L('陪伴语气', 'TONE'), label: L('陪伴语气 · 鲜活热络', 'Tone · Lively & Warm'), run: () => onSelectPersonality?.('lively') },
      { group: L('陪伴语气', 'TONE'), label: L('陪伴语气 · 傲娇嘴硬', 'Tone · Cheeky & Snarky'), run: () => onSelectPersonality?.('sassy') },
      { group: L('机位视角', 'CAM'), label: L('切换下一个 550W 机位视角', 'Cycle Next 550W Camera Angle'), run: () => onCycleCamera?.() },
      { group: L('机位视角', 'CAM'), label: L('复位 550W 主视角', 'Reset 550W Main View'), run: () => onResetCamera?.() },
      { group: L('机位视角', 'CAM'), label: L('开启 / 关闭手势视觉交互（Alt+G）', 'Toggle Hand Gesture Control (Alt+G)'), run: () => onToggleGesture?.() },
      { group: L('控制台入口', 'PANEL'), label: L('打开历史对话全文检索与导出 MD', 'Open History Search & Export MD'), run: () => onOpenModal?.('history') },
      { group: L('控制台入口', 'PANEL'), label: L('打开控制台设置', 'Open Settings'), run: () => onOpenModal?.('settings') },
      { group: L('控制台入口', 'PANEL'), label: L('切换 4 位身份授权码（CS / C）', 'Switch 4-Char Identity Code (CS / C)'), run: () => onSwitchAuth?.() },
      { group: L('快捷指令', 'ACTION'), label: L('生成当前时刻态势简报', 'Generate Situational Briefing'), run: () => onSendPrompt?.('请给我一份当前时刻的态势简报') },
      { group: L('快捷指令', 'ACTION'), label: L('执行夜间深度整理并汇报世界模型', 'Run Nightly World-Model Consolidation'), run: () => onSendPrompt?.('帮我做一次深度整理并汇报世界模型') },
      { group: L('快捷指令', 'ACTION'), label: L('先来首歌吧', 'Play Local Music'), run: () => onSendPrompt?.('先来首歌吧') },
      { group: L('快捷指令', 'ACTION'), label: L('音乐 30 分钟后睡眠停播', 'Set 30m Music Sleep Timer'), run: () => onSetSleepTimer?.(30) },
    ];
    if (isAdmin?.()) {
      items.unshift({
        group: L('控制台入口 (CS)', 'PANEL (CS)'),
        label: L('打开 550W 大脑中枢（RSI / SAG / 脉搏 / 技能）', 'Open 550W Brain Hub'),
        run: () => onOpenBrain?.(),
      });
      items.splice(1, 0, {
        group: L('控制台入口 (CS)', 'PANEL (CS)'),
        label: L('打开灵魂与记忆档案 (USER / BELIEFS / .md)', 'Open Soul & Memory Archive'),
        run: () => onOpenModal?.('settings', { tab: 'soul' }),
      });
      const models = getModels?.()?.models || [];
      for (const m of models) {
        if (m.available !== false) {
          items.push({
            group: L('切换模型 (CS)', 'MODEL (CS)'),
            label: `${m.label || m.id} (${m.model || m.id})`,
            run: () => onSelectModel?.(m.id),
          });
        }
      }
    }
    return items;
  }

  function renderList(query = '') {
    if (!listEl) return;
    const q = String(query || '').trim().toLowerCase();
    const all = buildItems();
    filtered = q ? all.filter((it) => `${it.group} ${it.label} ${it.kw || ''}`.toLowerCase().includes(q)) : all;
    activeIdx = 0;
    listEl.replaceChildren();
    if (!filtered.length) {
      listEl.innerHTML = `<li class="moss-modal-row"><span class="moss-modal-row__meta">${escapeHtml(t('cmdk.empty'))}</span></li>`;
      return;
    }
    filtered.forEach((item, idx) => {
      const li = document.createElement('li');
      li.className = 'moss-cmdk__item';
      li.setAttribute('role', 'option');
      li.dataset.active = String(idx === activeIdx);
      li.innerHTML = `<span class="fui-badge" data-state="data">${escapeHtml(item.group)}</span><span class="moss-cmdk__label"></span>`;
      li.querySelector('.moss-cmdk__label').textContent = item.label;
      li.addEventListener('click', () => {
        if (dlgEl?.open) dlgEl.close();
        item.run();
      });
      listEl.append(li);
    });
  }

  function open() {
    if (!dlgEl) return;
    if (inputEl) inputEl.value = '';
    renderList('');
    if (!dlgEl.open) dlgEl.showModal();
    setTimeout(() => inputEl?.focus(), 30);
  }

  function close() {
    if (dlgEl?.open) dlgEl.close();
  }

  triggerBtn?.addEventListener('click', open);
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
      const chosen = filtered[activeIdx];
      close();
      chosen?.run();
    }
  });

  return {
    open,
    close,
    renderList,
  };
}
