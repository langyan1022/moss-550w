/**
 * Settings Audio Devices Controller (Microphone Input & Speaker Output Sink Picker).
 * Pure factory module: all DOM nodes, i18n helpers, and voice adapters are injected.
 */

export function createSettingsAudioDevices({
  micList,
  micStatus,
  speakerList,
  speakerStatus,
  settingsDlg,
  voice,
  t,
  localized,
  escapeHtml,
  rankMicDevices,
  rankSpeakerDevices,
}) {
  let micPopulateSeq = 0;
  let speakerPopulateSeq = 0;

  function buildDeviceBadges(device, activeDeviceId = '') {
    const badges = [];
    if (device.recommended) badges.push(t('set.mic_badge_best'));
    if (device.tier === 'dedicated') badges.push(t('set.mic_badge_ext'));
    else if (device.virtual) badges.push(t('set.mic_badge_virtual'));
    if (activeDeviceId && activeDeviceId === device.deviceId) badges.push(t('set.mic_badge_active'));
    return badges;
  }

  function renderDeviceChoiceList(listEl, items, activeId, onSelect) {
    if (!listEl) return;
    listEl.replaceChildren();
    for (const item of items) {
      const btn = listEl.ownerDocument.createElement('button');
      btn.type = 'button';
      btn.className = 'moss-choice-row';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', String(Boolean(item.checked ?? (item.id === activeId))));
      if (item.disabled) btn.disabled = true;
      const tagHtml = (item.badges || [])
        .map((b) => `<span class="fui-badge" data-state="${b === t('set.mic_badge_virtual') ? 'warn' : 'ok'}">${escapeHtml(b)}</span>`)
        .join(' ');
      btn.innerHTML = `<span class="moss-choice-row__code fui-num">${escapeHtml(item.code)}</span>`
        + `<span class="moss-choice-row__label">${escapeHtml(item.label)}${tagHtml ? ` ${tagHtml}` : ''}</span>`;
      if (!item.disabled && onSelect) {
        btn.addEventListener('click', () => {
          onSelect(item.id);
          for (const sib of listEl.querySelectorAll('[role="radio"]')) sib.setAttribute('aria-checked', String(sib === btn));
        });
      }
      listEl.append(btn);
    }
  }

  async function populateMics() {
    if (!micList) return;
    const seq = ++micPopulateSeq;
    const rawDevices = await voice.listMicDevices();
    if (seq !== micPopulateSeq) return;
    const devices = rawDevices.some((d) => typeof d.score === 'number') ? rawDevices : rankMicDevices(rawDevices);
    const activeId = voice.getMicDevice();
    const liveInfo = voice.getActiveMicInfo?.() || null;
    const bestDevice = devices[0] || null;
    const items = [
      { id: '', label: t('set.mic_default'), code: 'AUTO', badges: [] },
      ...devices.map((d, idx) => ({
        id: d.deviceId,
        label: d.label || `Mic ${d.deviceId.slice(0, 6)}`,
        code: `IN-${String(idx + 1).padStart(2, '0')}`,
        badges: buildDeviceBadges(d, liveInfo?.deviceId || ''),
      })),
    ];
    renderDeviceChoiceList(micList, items, activeId, (id) => {
      voice.setMicDevice(id);
      void populateMics();
    });
    if (micStatus) {
      if (!activeId) {
        const pickedLabel = liveInfo?.label || bestDevice?.label || localized('系统默认', 'System default');
        micStatus.textContent = t('set.mic_status_auto', { label: pickedLabel });
      } else {
        const chosen = devices.find((d) => d.deviceId === activeId);
        const liveMatch = liveInfo?.deviceId === activeId ? liveInfo.label : '';
        micStatus.textContent = t('set.mic_status_pinned', { label: chosen?.label || liveMatch || activeId.slice(0, 8) });
      }
    }
  }

  async function populateSpeakers() {
    if (!speakerList) return;
    const seq = ++speakerPopulateSeq;
    const supported = Boolean(voice.isSpeakerSinkSupported?.());
    if (!supported) {
      renderDeviceChoiceList(speakerList, [
        { id: '', label: t('set.speaker_default'), code: 'AUTO', badges: [], disabled: true, checked: true },
      ], '', null);
      if (speakerStatus) speakerStatus.textContent = t('set.speaker_unsupported');
      return;
    }
    const rawDevices = await voice.listSpeakerDevices();
    if (seq !== speakerPopulateSeq) return;
    const devices = rawDevices.some((d) => typeof d.score === 'number') ? rawDevices : rankSpeakerDevices(rawDevices);
    const activeId = voice.getSpeakerDevice?.() || '';
    const bestDevice = devices[0] || null;
    const items = [
      { id: '', label: t('set.speaker_default'), code: 'AUTO', badges: [] },
      ...devices.map((d, idx) => ({
        id: d.deviceId,
        label: d.label || `Speaker ${d.deviceId.slice(0, 6)}`,
        code: `OUT-${String(idx + 1).padStart(2, '0')}`,
        badges: buildDeviceBadges(d),
      })),
    ];
    renderDeviceChoiceList(speakerList, items, activeId, (id) => {
      voice.setSpeakerDevice?.(id);
      void populateSpeakers();
    });
    if (speakerStatus) {
      if (!activeId) {
        speakerStatus.textContent = bestDevice
          ? t('set.speaker_status_auto', { label: bestDevice.label || localized('系统默认', 'System default') })
          : t('set.speaker_status_empty');
      } else {
        const chosen = devices.find((d) => d.deviceId === activeId);
        speakerStatus.textContent = t('set.speaker_status_pinned', { label: chosen?.label || activeId.slice(0, 8) });
      }
    }
  }

  function refresh() {
    void populateMics();
    void populateSpeakers();
  }

  globalThis.navigator?.mediaDevices?.addEventListener?.('devicechange', () => {
    if (settingsDlg?.open) refresh();
  });
  globalThis.window?.addEventListener?.('moss-mic-changed', () => { if (settingsDlg?.open) void populateMics(); });
  globalThis.window?.addEventListener?.('moss-speaker-changed', () => { if (settingsDlg?.open) void populateSpeakers(); });

  return {
    populateMics,
    populateSpeakers,
    refresh,
  };
}
