/**
 * MOSS 550W Brain Deck Sub-View:
 *  1) RSI Tab — Lessons, Recent Reflection Cycles, Telemetry Totals & Provider Health
 *  2) SAG Tab — Hybrid Vector/Hyperedge Query, Ingest, Invalidate & Camera Vision-to-SAG
 *  3) Dream / World Model + Soul Profile Summary
 *  4) IoT & Physical 550W Hardware — Home Assistant Config/Devices, SSE HW Stream & Servos
 *
 * Factory-injected DOM & callbacks — zero bare DOM lookups.
 */
import { escapeHtml as esc } from '../hud/utils.js';
import { t } from '../i18n.js';

export function createSoulMemoryView(opts) {
  const {
    dom, apiJson, makeRow, makeActionBtn, bindSubmit,
    onRefresh, onOverview, onLog, isLive, isVisitor, isIotTabOpen,
  } = opts;
  const {
    rsiRunBtn, rsiEvalBtn, rsiStatusEl, rsiListEl, rsiCyclesEl, telemetrySummaryEl, providerHealthEl,
    sagMetaEl, sagEntitiesEl, sagSearchForm, sagSearchInput, sagIncludeStaleEl, sagSearchResult,
    sagIngestForm, sagTitleInput, sagContentInput, sagFileInput, sagIngestMsg,
    sagInvalidateForm, sagInvalidateIdEl, sagInvalidateByEl, sagInvalidateMsgEl,
    dreamBtn, worldModelBox,
    haForm, haUrlEl, haTokenEl, haModeEl, haEnabledEl, haMsgEl, haRefreshBtn, haDiscoverBtn, haDevicesEl,
    hwModeButtons = [], hwGestureButtons = [], hwYawEl, hwPitchEl, hwStatusEl, hwSensorsEl,
    iotActionsEl, mobileLinkEl, camSagBtn, camVideo,
  } = dom || {};

  let latestOverview = null;
  let hwStream = null;

  function renderHwFrameLine(frame) {
    if (!hwStatusEl || !frame) return;
    const sub = latestOverview?.iot?.hardware_stream_subscribers ?? 0;
    const sat = frame.satellite;
    const satTxt = sat?.room ? ` · 卫星[${sat.room}${sat.vad_active ? '/VAD' : ''}]` : '';
    hwStatusEl.textContent = `帧 #${frame.seq ?? 0} · 灯态 ${frame.mode || 'standby'} · 舵机 (${frame.servo?.yaw_deg ?? 0}°, ${frame.servo?.pitch_deg ?? 0}°) · 订阅终端 ${sub}${satTxt}`;
  }

  function closeHwStream() {
    if (!hwStream) return;
    hwStream.close();
    hwStream = null;
  }

  function syncHwStream() {
    if (!(isIotTabOpen?.() && isLive?.() && latestOverview && !latestOverview.iot?.restricted)) {
      closeHwStream();
      return;
    }
    if (hwStream) return;
    hwStream = new EventSource('/api/hardware/moss/stream');
    hwStream.addEventListener('hw-frame', (ev) => {
      try { renderHwFrameLine(JSON.parse(ev.data)); } catch { /* ignore */ }
    });
    hwStream.onerror = () => { if (!isIotTabOpen?.()) closeHwStream(); };
  }

  async function querySag(query) {
    return apiJson('/api/sag/query', {
      method: 'POST',
      body: JSON.stringify({ query, limit: 6, hops: 1, include_invalidated: Boolean(sagIncludeStaleEl?.checked) }),
    });
  }

  function renderRsi(data) {
    const rsi = data.rsi || {};
    if (rsiStatusEl) {
      rsiStatusEl.textContent = `生效 ${rsi.active_count ?? 0} 条 · 淘汰 ${rsi.retired_count ?? 0} 条 · DPO 样本 ${rsi.dpo_export_count ?? 0} 条`;
    }
    if (rsiListEl) {
      const items = rsi.lessons || [];
      if (!items.length) {
        rsiListEl.innerHTML = `<li class="moss-card__meta">${esc(t('brain.rsi_empty'))}</li>`;
      } else {
        rsiListEl.replaceChildren(...items.map((l) => makeRow(
          `<div class="moss-modal-row__main"><p class="moss-modal-row__text"><span class="fui-badge" data-state="info">L#${l.id} ${esc(l.scope)}</span> ${esc(l.rule)}</p>`
            + `<span class="moss-modal-row__meta fui-num">CONF ${Number(l.confidence).toFixed(2)} · HIT ${l.applied_count} · OK ${l.helped_count} · FAIL ${l.failed_count}</span></div>`,
          makeActionBtn(t('brain.retire'), async () => {
            await apiJson(`/api/rsi/lessons/${l.id}`, { method: 'DELETE' });
            await onRefresh?.();
          }, { logSrc: 'RSI' }),
        )));
      }
    }
    if (rsiCyclesEl) {
      const cycles = rsi.recent_cycles || [];
      if (!cycles.length) {
        rsiCyclesEl.innerHTML = `<li class="moss-card__meta">—</li>`;
      } else {
        rsiCyclesEl.replaceChildren(...cycles.slice(0, 4).map((c) => {
          const pct = Math.round(Number(c.eval_pass_rate ?? 1) * 100);
          return makeRow(
            `<div class="moss-modal-row__main"><p class="moss-modal-row__text"><span class="fui-badge" data-state="${pct >= 80 ? 'ok' : 'warn'}">#${c.id} · ${esc(c.trigger)}</span> ${esc(c.summary || '')}</p>`
              + `<span class="moss-modal-row__meta fui-num">REPLAY ${pct}% · +${c.lessons_added} ~${c.lessons_merged} -${c.lessons_retired}</span></div>`,
          );
        }));
      }
    }
    if (telemetrySummaryEl) {
      const tt = data.telemetry_totals || {};
      telemetrySummaryEl.textContent = tt.turns_counted || tt.avg_reply_ms
        ? `RECENT ${tt.turns_counted ?? 0}T · ${tt.total_tokens ?? 0} TOK · AVG ${tt.avg_reply_ms ?? 0}ms`
        : '';
    }
    if (providerHealthEl) {
      const entries = Object.entries(data.provider_health || {});
      if (!entries.length) {
        providerHealthEl.innerHTML = `<li class="moss-card__meta">—</li>`;
      } else {
        providerHealthEl.replaceChildren(...entries.map(([pid, st]) => {
          const cooling = Number(st.cooldown_remaining_s || 0) > 0;
          const badge = cooling ? 'crit' : Number(st.failures || 0) > 0 ? 'warn' : 'ok';
          const label = cooling ? `COOLDOWN ${Math.ceil(st.cooldown_remaining_s)}s` : `${Math.round(st.ewma_ms || 0)}ms`;
          return makeRow(
            `<div class="moss-modal-row__main"><p class="moss-modal-row__text"><span class="fui-badge" data-state="${badge}">${esc(pid.toUpperCase())} · ${esc(label)}</span>`
              + ` OK ${st.successes ?? 0} · FAIL ${st.failures ?? 0} · FAILOVER ${st.failover_hits ?? 0}</p></div>`,
          );
        }));
      }
    }
  }

  function renderSag(sag) {
    if (sagMetaEl) {
      const vecBadge = sag.sqlite_vec_enabled ? 'sqlite-vec' : 'dense-fallback';
      const dimTxt = sag.neural_vector_dim ? `BGE ${sag.neural_vector_dim}d` : 'LEXICAL';
      sagMetaEl.textContent = `INDEX ${vecBadge} · ${dimTxt} · 历史已废止 ${sag.invalidated_count ?? 0} 条`;
    }
    if (sagEntitiesEl) {
      const ents = sag.top_entities || [];
      if (!ents.length) {
        sagEntitiesEl.innerHTML = `<span class="moss-card__meta">${esc(t('brain.sag_empty'))}</span>`;
      } else {
        sagEntitiesEl.replaceChildren(...ents.map((e) => {
          const b = sagEntitiesEl.ownerDocument.createElement('button');
          b.type = 'button';
          b.className = 'fui-key fui-key--sm';
          b.textContent = `${e.name} (${e.degree})`;
          b.addEventListener('click', () => {
            if (sagSearchInput) sagSearchInput.value = e.name;
            sagSearchForm?.requestSubmit();
          });
          return b;
        }));
      }
    }
  }

  function renderWorldModel(wm, soul) {
    if (!worldModelBox) return;
    if (!wm?.world_model) {
      worldModelBox.innerHTML = `<p class="moss-card__meta">${esc(t('brain.dream_empty'))}</p>`;
      return;
    }
    const m = wm.world_model;
    const conflictsHtml = (m.conflicts || []).length
      ? `<div class="moss-brain-conflicts"><strong>待核对冲突 (${m.conflicts.length})</strong><ul>${m.conflicts.map((c) => `<li>${esc(c.detail)}</li>`).join('')}</ul></div>`
      : '';
    worldModelBox.innerHTML = `<p class="moss-card__meta">${esc(wm.summary)}</p><div class="moss-brain-kv">`
      + `<div><span class="fui-label">活跃项目</span><span>${esc((m.active_projects || []).join(' · ') || '—')}</span></div>`
      + `<div><span class="fui-label">协作人物</span><span>${esc((m.key_collaborators || []).join(' · ') || '—')}</span></div>`
      + `<div><span class="fui-label">音乐偏好</span><span>${esc((m.media_taste || []).map((x) => `${x.artist}(${x.plays})`).join(' · ') || '—')}</span></div>`
      + `<div><span class="fui-label">关注主题</span><span>${esc((m.focus_topics || []).join(' · ') || '—')}</span></div>`
      + `<div><span class="fui-label">灵魂档案</span><span>${esc(`画像 ${soul.profile_count ?? 0} · 信念 ${soul.active_beliefs ?? 0} · 记忆 ${soul.memory_count ?? 0}`)}</span></div>`
      + `</div>${conflictsHtml}`;
  }

  function renderIot(iot, mobileUrl) {
    const icfg = iot.config || {};
    if (haUrlEl && haUrlEl.ownerDocument?.activeElement !== haUrlEl) haUrlEl.value = icfg.ha_url || '';
    if (haModeEl && haModeEl.ownerDocument?.activeElement !== haModeEl) haModeEl.value = icfg.ha_mode || 'dry_run';
    if (haEnabledEl) haEnabledEl.checked = Boolean(icfg.ha_enabled);
    if (haTokenEl && icfg.ha_token_configured) haTokenEl.placeholder = `已保存令牌 (${icfg.ha_token_hint}) · 留空保持不变`;
    renderHwFrameLine(iot.hardware_frame || {});
    if (hwSensorsEl) {
      const sen = iot.hardware_sensors || {};
      const pres = sen.person_present === true ? '在席' : sen.person_present === false ? '离席' : '未知';
      const dist = sen.distance_cm != null ? `${sen.distance_cm}cm` : '—';
      const lux = sen.ambient_lux != null ? `${sen.ambient_lux}lx` : '—';
      const temp = sen.chassis_temp_c != null ? `${sen.chassis_temp_c}°C` : '—';
      hwSensorsEl.textContent = `物理传感 · ${sen.connected ? 'ONLINE' : 'STANDBY'} · 人员 ${pres} · 距 ${dist} · 光 ${lux} · 机温 ${temp}`;
    }
    if (iotActionsEl) {
      const acts = iot.recent_actions || [];
      if (!acts.length) {
        iotActionsEl.innerHTML = `<li class="moss-card__meta">—</li>`;
      } else {
        iotActionsEl.replaceChildren(...acts.slice(0, 5).map((a) => makeRow(
          `<div class="moss-modal-row__main"><p class="moss-modal-row__text"><span class="fui-badge" data-state="${a.ok ? 'ok' : 'warn'}">${esc(a.action)}</span> ${esc(a.target)}</p>`
            + `<span class="moss-modal-row__meta fui-num">${esc(a.detail || '')} · ${esc(a.created_at || '')}</span></div>`,
        )));
      }
    }
    if (mobileLinkEl && mobileUrl && /^(\/|https?:\/\/)/i.test(String(mobileUrl)) && !String(mobileUrl).startsWith('//')) {
      mobileLinkEl.href = mobileUrl;
      mobileLinkEl.textContent = mobileUrl;
    }
    syncHwStream();
  }

  function renderOverview(data) {
    if (!data) return;
    latestOverview = data;
    renderRsi(data);
    renderSag(data.sag || {});
    renderWorldModel(data.world_model, data.soul || {});
    renderIot(data.iot || {}, data.mobile_url);
  }

  async function refreshHaDevices() {
    if (!haDevicesEl || !isLive?.()) return;
    if (isVisitor?.()) {
      haDevicesEl.replaceChildren();
      return;
    }
    try {
      const res = await apiJson('/api/ha/entities');
      const items = res.entities || [];
      haDevicesEl.replaceChildren(...items.slice(0, 10).map((e) => {
        const domain = e.entity_id.split('.')[0];
        const html = `<div class="moss-modal-row__main"><p class="moss-modal-row__text">${esc(e.friendly_name)} <span class="fui-num">(${esc(e.entity_id)})</span></p>`
          + `<span class="moss-modal-row__meta fui-num">${esc(res.mode.toUpperCase())} · STATE: ${esc(e.state)}</span></div>`;
        if (!['light', 'switch', 'fan'].includes(domain)) return makeRow(html);
        return makeRow(html, makeActionBtn(t('brain.ha_toggle'), async () => {
          await apiJson('/api/ha/service', { method: 'POST', body: JSON.stringify({ entity_id: e.entity_id, service: 'toggle' }) });
          await refreshHaDevices();
        }, { onErr: (err) => { if (haMsgEl) haMsgEl.textContent = err.message; }, reenableOnSuccess: true }));
      }));
    } catch (err) {
      haDevicesEl.innerHTML = `<li class="moss-card__meta">${esc(err.message)}</li>`;
    }
  }

  function bindRsiAction(btn, url, onDone) {
    btn?.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await onDone(await apiJson(url, { method: 'POST', body: '{}' }));
      } catch (err) {
        if (rsiStatusEl) rsiStatusEl.textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    });
  }

  bindRsiAction(rsiRunBtn, '/api/rsi/iterate', async (res) => {
    if (rsiStatusEl) rsiStatusEl.textContent = res.cycle?.summary || 'RSI 复盘完成';
    await onRefresh?.();
  });
  bindRsiAction(rsiEvalBtn, '/api/rsi/eval', (res) => {
    const ev = res.eval || {};
    if (rsiStatusEl) {
      rsiStatusEl.textContent = `DPO Eval: score ${(Number(ev.composite_score || 0) * 100).toFixed(0)}% · recall ${(Number(ev.playbook_recall_rate || 0) * 100).toFixed(0)}% · grounding ${(Number(ev.rule_grounding_rate || 0) * 100).toFixed(0)}% · episodes ${ev.total_episodes ?? 0}`;
    }
  });

  sagSearchForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = (sagSearchInput?.value || '').trim();
    if (!q || !sagSearchResult) return;
    sagSearchResult.textContent = '正在执行混合向量 + 动态超边检索…';
    try {
      const res = await querySag(q);
      sagSearchResult.textContent = res.evidence_text || '未检索到直接命中或超边关联条目。';
    } catch (err) {
      sagSearchResult.textContent = err.message;
    }
  });

  sagIngestForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!sagIngestMsg) return;
    const fpath = (sagFileInput?.value || '').trim();
    const title = (sagTitleInput?.value || '').trim();
    const content = (sagContentInput?.value || '').trim();
    try {
      if (fpath) {
        const res = await apiJson('/api/sag/ingest', { method: 'POST', body: JSON.stringify({ file_path: fpath }) });
        sagIngestMsg.textContent = `已导入文件：新增 ${res.ingested} 个 SAG 知识节点。`;
        if (sagFileInput) sagFileInput.value = '';
      } else {
        const res = await apiJson('/api/sag/ingest', { method: 'POST', body: JSON.stringify({ title, content }) });
        sagIngestMsg.textContent = `已入库节点 E#${res.event?.id}（关联 ${(res.event?.entities || []).length} 个实体）。`;
        if (sagTitleInput) sagTitleInput.value = '';
        if (sagContentInput) sagContentInput.value = '';
      }
      await onRefresh?.();
    } catch (err) {
      sagIngestMsg.textContent = err.message;
    }
  });

  bindSubmit(sagInvalidateForm, async () => {
    const eid = Number.parseInt(sagInvalidateIdEl?.value || '0', 10);
    if (!eid || eid <= 0) {
      if (sagInvalidateMsgEl) sagInvalidateMsgEl.textContent = '请输入合法的事件 ID';
      return;
    }
    const byVal = Number.parseInt(sagInvalidateByEl?.value || '0', 10);
    try {
      const payload = byVal > 0 ? { event_id: eid, invalidated_by_id: byVal } : { event_id: eid };
      await apiJson('/api/sag/invalidate', { method: 'POST', body: JSON.stringify(payload) });
      if (sagInvalidateMsgEl) sagInvalidateMsgEl.textContent = `已将 E#${eid} 标记为历史失效。`;
      if (sagInvalidateIdEl) sagInvalidateIdEl.value = '';
      if (sagInvalidateByEl) sagInvalidateByEl.value = '';
      if (sagSearchResult) {
        const curQ = (sagSearchInput?.value || '').trim();
        sagSearchResult.textContent = '';
        if (curQ) {
          try {
            const refreshed = await querySag(curQ);
            sagSearchResult.textContent = refreshed.evidence_text || '未检索到直接命中或超边关联条目。';
          } catch { /* keep cleared */ }
        }
      }
      await onRefresh?.();
    } catch (err) {
      if (sagInvalidateMsgEl) sagInvalidateMsgEl.textContent = err.message;
    }
  });

  dreamBtn?.addEventListener('click', async () => {
    dreamBtn.disabled = true;
    try {
      const res = await apiJson('/api/brain/consolidate', { method: 'POST', body: '{}' });
      if (res.overview) onOverview?.(res.overview);
    } catch (err) {
      if (worldModelBox) worldModelBox.textContent = err.message;
    } finally {
      dreamBtn.disabled = false;
    }
  });

  haForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiJson('/api/iot/config', {
        method: 'POST',
        body: JSON.stringify({
          ha_url: haUrlEl?.value || '',
          ha_token: haTokenEl?.value || '',
          ha_mode: haModeEl?.value || 'dry_run',
          ha_enabled: Boolean(haEnabledEl?.checked),
        }),
      });
      if (haTokenEl) haTokenEl.value = '';
      if (haMsgEl) haMsgEl.textContent = 'Home Assistant 配置已保存。';
      await onRefresh?.();
      await refreshHaDevices();
    } catch (err) {
      if (haMsgEl) haMsgEl.textContent = err.message;
    }
  });
  haRefreshBtn?.addEventListener('click', () => void refreshHaDevices());
  haDiscoverBtn?.addEventListener('click', async () => {
    haDiscoverBtn.disabled = true;
    try {
      const res = await apiJson('/api/iot/ha-mcp-discover', { method: 'POST', body: '{}' });
      if (haMsgEl) haMsgEl.textContent = `HA Streamable HTTP MCP 已发现 ${(res.tools || []).length} 项可用控制工具 (${res.mcp_url || ''})。`;
    } catch (err) {
      if (haMsgEl) haMsgEl.textContent = err.message;
    } finally {
      haDiscoverBtn.disabled = false;
    }
  });

  async function sendHwCommand(payload) {
    try {
      await apiJson('/api/hardware/moss/command', { method: 'POST', body: JSON.stringify(payload) });
      await onRefresh?.();
    } catch (err) {
      if (hwStatusEl) hwStatusEl.textContent = err.message;
    }
  }
  for (const btn of hwModeButtons) {
    btn.addEventListener('click', () => void sendHwCommand({ mode: btn.dataset.hwMode }));
  }
  for (const btn of hwGestureButtons) {
    btn.addEventListener('click', () => void sendHwCommand({
      gesture: btn.dataset.hwGesture,
      yaw_deg: Number(hwYawEl?.value || 0),
      pitch_deg: Number(hwPitchEl?.value || 0),
    }));
  }

  camSagBtn?.addEventListener('click', async () => {
    if (!camVideo || camVideo.hidden || !camVideo.videoWidth) {
      onLog?.({ time: Date.now(), source: 'SAG', text: '请先开启光学摄像头再执行识图入库。', level: 'warn' });
      return;
    }
    camSagBtn.disabled = true;
    try {
      const c = camSagBtn.ownerDocument.createElement('canvas');
      c.width = Math.min(1280, camVideo.videoWidth);
      c.height = Math.round(c.width * (camVideo.videoHeight / camVideo.videoWidth));
      c.getContext('2d').drawImage(camVideo, 0, 0, c.width, c.height);
      const b64 = c.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
      const res = await apiJson('/api/context/vision-to-sag', { method: 'POST', body: JSON.stringify({ image: b64 }) });
      onLog?.({ time: Date.now(), source: 'SAG', text: `镜头识图已入库 E#${res.event?.id}：${(res.summary || '').slice(0, 70)}`, level: 'ok' });
      await onRefresh?.();
    } catch (err) {
      onLog?.({ time: Date.now(), source: 'SAG', text: `识图入库失败：${err.message}`, level: 'warn' });
    } finally {
      camSagBtn.disabled = false;
    }
  });

  return { renderOverview, refreshHaDevices, closeHwStream, syncHwStream };
}
