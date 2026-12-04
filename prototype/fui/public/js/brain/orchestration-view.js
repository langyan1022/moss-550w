import { t } from '../i18n.js';
import { escapeHtml as esc } from '../hud/utils.js';

export function createBrainOrchestrationView({
  doc, apiJson, getMode, makeRow, makeActionBtn, bindSubmit,
  refresh, onAddLog, onSendPrompt, closeDeck,
}) {
  // Jobs & Skills tab elements
  const jobForm = doc.getElementById('brain-job-form');
  const jobKindEl = doc.getElementById('brain-job-kind');
  const jobTargetEl = doc.getElementById('brain-job-target');
  const jobsListEl = doc.getElementById('brain-jobs-list');
  const skillsListEl = doc.getElementById('brain-skills-list');
  const skillForm = doc.getElementById('brain-skill-form');
  const skillNameEl = doc.getElementById('brain-skill-name');
  const skillPromptEl = doc.getElementById('brain-skill-prompt');
  const watcherForm = doc.getElementById('brain-watcher-form');
  const watcherNameEl = doc.getElementById('brain-watcher-name');
  const watcherPathEl = doc.getElementById('brain-watcher-path');
  const watcherPatternEl = doc.getElementById('brain-watcher-pattern');
  const watchersListEl = doc.getElementById('brain-watchers-list');
  const routineForm = doc.getElementById('brain-routine-form');
  const routineNameEl = doc.getElementById('brain-routine-name');
  const routineSchedEl = doc.getElementById('brain-routine-schedule');
  const routineKindEl = doc.getElementById('brain-routine-kind');
  const routinePayloadEl = doc.getElementById('brain-routine-payload');
  const routinesListEl = doc.getElementById('brain-routines-list');
  const mcpForm = doc.getElementById('brain-mcp-form');
  const mcpNameEl = doc.getElementById('brain-mcp-name');
  const mcpTransportEl = doc.getElementById('brain-mcp-transport');
  const mcpEndpointEl = doc.getElementById('brain-mcp-endpoint');
  const mcpArgsEl = doc.getElementById('brain-mcp-args');
  const mcpToolsEl = doc.getElementById('brain-mcp-tools');
  const mcpMsgEl = doc.getElementById('brain-mcp-msg');
  const mcpListEl = doc.getElementById('brain-mcp-list');

  function renderOverview(data) {
    // Jobs & Skills
    if (jobsListEl) {
      const jobs = data.jobs || [];
      if (!jobs.length) {
        jobsListEl.innerHTML = `<li class="moss-card__meta">${esc(t('brain.jobs_empty'))}</li>`;
      } else {
        jobsListEl.replaceChildren(...jobs.slice(0, 8).map((j) => {
          const st = j.status === 'done' ? 'ok' : j.status === 'error' ? 'crit' : 'warn';
          return makeRow(
            `<div class="moss-modal-row__main"><p class="moss-modal-row__text"><span class="fui-badge" data-state="${st}">J#${j.id} ${j.progress}%</span> ${esc(j.title)}</p>`
              + `<span class="moss-modal-row__meta">${esc(j.step_text)}</span></div>`,
          );
        }));
      }
    }
    if (skillsListEl) {
      const skills = data.skills || [];
      skillsListEl.replaceChildren(...skills.map((sk) => {
        const runBtn = doc.createElement('button');
        runBtn.type = 'button';
        runBtn.className = 'fui-btn fui-btn--primary';
        runBtn.textContent = t('brain.skill_run');
        runBtn.addEventListener('click', () => {
          void apiJson('/api/skills', { method: 'POST', body: JSON.stringify({ mark_used: sk.id }) }).catch((err) => {
            onAddLog?.({ time: Date.now(), source: 'SKILL', text: err.message, level: 'warn' });
          });
          closeDeck();
          onSendPrompt?.(sk.prompt);
        });
        return makeRow(
          `<div class="moss-modal-row__main"><p class="moss-modal-row__text">${esc(sk.name)}</p><span class="moss-modal-row__meta">${esc(sk.description || sk.prompt)}</span></div>`,
          runBtn,
          makeActionBtn(t('brain.skill_delete'), async () => {
            await apiJson(`/api/skills/${sk.id}`, { method: 'DELETE' });
            await refresh();
          }, { logSrc: 'SKILL' }),
        );
      }));
    }
    if (watchersListEl) {
      const watchers = data.watchers || [];
      if (!watchers.length) {
        watchersListEl.innerHTML = `<li class="moss-card__meta">—</li>`;
      } else {
        watchersListEl.replaceChildren(...watchers.slice(0, 8).map((w) => makeRow(
          `<div class="moss-modal-row__main"><p class="moss-modal-row__text">${esc(w.name)}</p><span class="moss-modal-row__meta fui-num">${esc(w.file_path)} · /${esc(w.pattern)}/ · HIT ${w.hit_count ?? w.match_count ?? 0}</span></div>`,
          makeActionBtn('移除', async () => {
            await apiJson(`/api/watchers/${w.id}`, { method: 'DELETE' });
            await refresh();
          }, { logSrc: 'WATCH' }),
        )));
      }
    }
    if (routinesListEl) {
      const routines = data.routines || [];
      if (!routines.length) {
        routinesListEl.innerHTML = `<li class="moss-card__meta">—</li>`;
      } else {
        routinesListEl.replaceChildren(...routines.slice(0, 8).map((rt) => makeRow(
          `<div class="moss-modal-row__main"><p class="moss-modal-row__text"><span class="fui-badge" data-state="${rt.enabled ? 'ok' : 'idle'}">${esc(rt.action_kind)}</span> ${esc(rt.name)}</p>`
            + `<span class="moss-modal-row__meta fui-num">${esc(rt.schedule_label || '')}${rt.last_run_at ? ` · LAST ${esc(rt.last_run_at)}` : ''}</span></div>`,
          makeActionBtn(rt.enabled ? '暂停' : '启用', async () => {
            await apiJson(`/api/routines/${rt.id}/toggle`, { method: 'POST', body: JSON.stringify({ enabled: !rt.enabled }) });
            await refresh();
          }, { logSrc: 'ROUTINE' }),
          makeActionBtn('删除', async () => {
            await apiJson(`/api/routines/${encodeURIComponent(rt.id)}`, { method: 'DELETE' });
            await refresh();
          }, { logSrc: 'ROUTINE' }),
        )));
      }
    }
  }

  let latestMcpServers = [];

  async function refreshMcpServers() {
    if (!mcpListEl || getMode?.() !== 'live') return;
    if (doc.body.dataset.authRole === 'C') {
      latestMcpServers = [];
      mcpListEl.replaceChildren();
      return;
    }
    try {
      const res = await apiJson('/api/mcp/servers');
      const items = res.servers || [];
      latestMcpServers = items;
      if (!items.length) {
        mcpListEl.innerHTML = `<li class="moss-card__meta">—</li>`;
        return;
      }
      mcpListEl.replaceChildren(...items.map((srv) => {
        const ep = srv.transport === 'streamable_http' ? (srv.url || '') : `${srv.command || ''} ${Array.isArray(srv.args) ? srv.args.join(' ') : ''}`.trim();
        const tCount = srv.tools && typeof srv.tools === 'object' ? Object.keys(srv.tools).length : 0;
        const onErr = (err) => { if (mcpMsgEl) mcpMsgEl.textContent = err.message; };
        return makeRow(
          `<div class="moss-modal-row__main"><p class="moss-modal-row__text"><span class="fui-badge" data-state="info">${esc(String(srv.transport || 'stdio').toUpperCase())}</span> ${esc(srv.name || '')}</p>`
            + `<span class="moss-modal-row__meta fui-num">${esc(ep)} · TOOLS ${tCount}</span></div>`,
          makeActionBtn(t('brain.mcp_probe'), async () => {
            const pRes = await apiJson('/api/mcp/test', { method: 'POST', body: JSON.stringify({ name: srv.name }) });
            const cnt = Array.isArray(pRes.tools) ? pRes.tools.length : 0;
            const sLabel = pRes.server_name || pRes.name || 'MCP';
            if (mcpMsgEl) mcpMsgEl.textContent = pRes.ok ? `${srv.name}: ${sLabel} (${cnt} tools OK)` : (pRes.error || 'Probe failed');
          }, { onErr, reenableOnSuccess: true }),
          makeActionBtn(t('brain.mcp_delete'), async () => {
            await apiJson(`/api/mcp/servers/${encodeURIComponent(srv.name)}`, { method: 'DELETE' });
            if (mcpMsgEl) mcpMsgEl.textContent = `已删除 MCP 服务 ${srv.name}`;
            await refreshMcpServers();
          }, { onErr }),
        );
      }));
    } catch (err) {
      mcpListEl.innerHTML = `<li class="moss-card__meta">${esc(err.message)}</li>`;
    }
  }

  bindSubmit(jobForm, async () => {
    const kind = jobKindEl?.value || 'web_research';
    const target = (jobTargetEl?.value || '').trim();
    if (!target) return;
    try {
      await apiJson('/api/jobs', {
        method: 'POST',
        body: JSON.stringify({
          kind,
          title: target.slice(0, 48),
          topic: kind === 'web_research' ? target : '',
          path: kind === 'folder_digest' ? target : '',
        }),
      });
      if (jobTargetEl) jobTargetEl.value = '';
      await refresh();
    } catch (err) {
      onAddLog?.({ time: Date.now(), source: 'JOB', text: err.message, level: 'warn' });
    }
  });

  bindSubmit(skillForm, async () => {
    const name = (skillNameEl?.value || '').trim();
    const prompt = (skillPromptEl?.value || '').trim();
    if (!name || !prompt) return;
    try {
      await apiJson('/api/skills', { method: 'POST', body: JSON.stringify({ name, prompt }) });
      if (skillNameEl) skillNameEl.value = '';
      if (skillPromptEl) skillPromptEl.value = '';
      await refresh();
    } catch (err) {
      onAddLog?.({ time: Date.now(), source: 'SKILL', text: err.message, level: 'warn' });
    }
  });

  bindSubmit(watcherForm, async () => {
    const name = (watcherNameEl?.value || '').trim();
    const file_path = (watcherPathEl?.value || '').trim();
    const pattern = (watcherPatternEl?.value || '').trim();
    if (!name || !file_path || !pattern) return;
    try {
      await apiJson('/api/watchers', { method: 'POST', body: JSON.stringify({ name, file_path, pattern }) });
      if (watcherNameEl) watcherNameEl.value = '';
      if (watcherPathEl) watcherPathEl.value = '';
      if (watcherPatternEl) watcherPatternEl.value = '';
      await refresh();
    } catch (err) {
      onAddLog?.({ time: Date.now(), source: 'WATCH', text: err.message, level: 'warn' });
    }
  });

  bindSubmit(routineForm, async () => {
    const name = (routineNameEl?.value || '').trim();
    const schedule = (routineSchedEl?.value || '').trim();
    const action_kind = routineKindEl?.value || 'prompt';
    const payload = (routinePayloadEl?.value || '').trim();
    if (!name || !schedule) return;
    try {
      await apiJson('/api/routines', { method: 'POST', body: JSON.stringify({ name, schedule, action_kind, payload }) });
      if (routineNameEl) routineNameEl.value = '';
      if (routineSchedEl) routineSchedEl.value = '';
      if (routinePayloadEl) routinePayloadEl.value = '';
      await refresh();
    } catch (err) {
      onAddLog?.({ time: Date.now(), source: 'ROUTINE', text: err.message, level: 'warn' });
    }
  });

  mcpForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = (mcpNameEl?.value || '').trim();
    const transport = mcpTransportEl?.value || 'stdio';
    const endpoint = (mcpEndpointEl?.value || '').trim();
    if (!name || !endpoint) {
      if (mcpMsgEl) mcpMsgEl.textContent = '请填写服务别名及命令或 URL';
      return;
    }
    let parsedArgs = [];
    const rawArgs = (mcpArgsEl?.value || '').trim();
    if (rawArgs) {
      try {
        parsedArgs = JSON.parse(rawArgs);
        if (!Array.isArray(parsedArgs)) {
          if (mcpMsgEl) mcpMsgEl.textContent = '命令行参数 JSON 须为字符串数组（如 ["--mode","ro"]）';
          return;
        }
      } catch {
        if (rawArgs.startsWith('[')) {
          if (mcpMsgEl) mcpMsgEl.textContent = '命令行参数 JSON 数组格式无效';
          return;
        }
        parsedArgs = (rawArgs.match(/"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|\S+/g) || [])
          .map((tok) => {
            if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
              return tok.slice(1, -1).replace(/\\(["'\\])/g, '$1');
            }
            return tok;
          })
          .filter(Boolean);
      }
    }
    let parsedTools = {};
    const rawTools = (mcpToolsEl?.value || '').trim();
    if (!rawTools) {
      if (mcpMsgEl) mcpMsgEl.textContent = '请提供至少一项工具白名单 JSON（如 {"get_time":"查时间"}）';
      return;
    }
    try {
      parsedTools = JSON.parse(rawTools);
    } catch {
      if (mcpMsgEl) mcpMsgEl.textContent = '工具映射需为合法 JSON 对象';
      return;
    }
    if (!parsedTools || typeof parsedTools !== 'object' || Array.isArray(parsedTools) || !Object.keys(parsedTools).length) {
      if (mcpMsgEl) mcpMsgEl.textContent = '工具映射需为非空 JSON 对象（至少包含一项工具别名）';
      return;
    }
    const prevSrv = latestMcpServers.find((s) => s.name === name);
    const preserved = {};
    if (prevSrv) {
      for (const optKey of ['allow_remote', 'elicitation_mode', 'read_only_only', 'timeout_seconds', 'cwd', 'server_name', 'natural', 'model_match']) {
        if (prevSrv[optKey] !== undefined && prevSrv[optKey] !== null) preserved[optKey] = prevSrv[optKey];
      }
      if (prevSrv.headers && typeof prevSrv.headers === 'object') {
        const cleanHdrs = {};
        for (const [hk, hv] of Object.entries(prevSrv.headers)) {
          if (typeof hv === 'string' && !hv.includes('***')) cleanHdrs[hk] = hv;
        }
        if (Object.keys(cleanHdrs).length) preserved.headers = cleanHdrs;
      }
    }
    const cfg = transport === 'streamable_http'
      ? { ...preserved, transport: 'streamable_http', url: endpoint, tools: parsedTools }
      : { ...preserved, transport: 'stdio', command: endpoint, args: parsedArgs.map(String), tools: parsedTools };
    const submitBtn = mcpForm.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      await apiJson('/api/mcp/servers', { method: 'POST', body: JSON.stringify({ name, config: cfg }) });
      if (mcpMsgEl) mcpMsgEl.textContent = `已保存 MCP 服务 ${name}`;
      if (mcpNameEl) mcpNameEl.value = '';
      if (mcpEndpointEl) mcpEndpointEl.value = '';
      if (mcpArgsEl) mcpArgsEl.value = '';
      if (mcpToolsEl) mcpToolsEl.value = '';
      await refreshMcpServers();
    } catch (err) {
      if (mcpMsgEl) mcpMsgEl.textContent = err.message;
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  return { renderOverview, refreshMcpServers };
}
