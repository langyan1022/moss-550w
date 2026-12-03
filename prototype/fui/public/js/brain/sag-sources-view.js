import { t } from '../i18n.js';

function syncOutcome(result) {
  const errors = result.errors || [];
  if (errors.length) {
    return ['warn', 'sync_partial', { count: errors.length, error: errors[0].error }];
  }
  const files = result.added_files + result.updated_files + result.removed_files;
  return ['ok', 'synced', { files, chunks: result.chunks_ingested }];
}

export function createSagSourcesView({ dom, api, isLive, onChanged }) {
  const { root, badge, syncAll, reindex, folderInput, folderAdd, urlInput, urlClip, status, retry, list } = dom;
  if (!root) return { refresh() {}, refreshI18n() {} };

  const doc = root.ownerDocument;
  const controls = [syncAll, reindex, folderInput, folderAdd, urlInput, urlClip, retry];
  let overview = null;
  let busy = false;
  let currentStatus = null;

  function setStatus(state, key, params) {
    currentStatus = [state, key, params];
    status.dataset.state = state;
    status.textContent = t(`brain.sag_sources_${key}`, params);
    retry.hidden = key !== 'load_failed' && key !== 'reload_failed';
  }

  function setBusy(next) {
    busy = next;
    list.setAttribute('aria-busy', String(busy));
    const disabled = busy || !isLive();
    for (const control of controls) control.disabled = disabled;
    for (const button of list.querySelectorAll('button')) button.disabled = disabled;
    syncAll.disabled = disabled || !overview?.folders?.length;
  }

  function rowButton(key, onClick) {
    const button = doc.createElement('button');
    button.className = 'fui-btn';
    button.type = 'button';
    button.dataset.action = key;
    button.textContent = t(`brain.sag_sources_${key}`);
    button.addEventListener('click', onClick);
    return button;
  }

  function restoreFocus(previous) {
    if (!previous || (doc.activeElement !== doc.body && doc.activeElement !== previous)) return;
    if (previous.isConnected && !previous.disabled && !previous.hidden) {
      previous.focus();
      return;
    }
    const folderId = previous.closest('[data-folder-id]')?.dataset.folderId;
    const row = [...list.children].find((el) => el.dataset.folderId === folderId);
    const replacement = row?.querySelector(`button[data-action="${previous.dataset.action}"]`);
    (replacement || folderInput).focus();
  }

  function renderOverview() {
    const neural = overview?.neural_available;
    badge.dataset.state = neural ? 'ok' : 'idle';
    badge.textContent = neural
      ? `BGE-512D · ${t('brain.sag_sources_vectors', { indexed: overview.vec_indexed_count, total: overview.total_events })}`
      : overview ? 'LOCAL-256D' : '—';

    list.replaceChildren(...(overview?.folders || []).map((folder) => {
      const row = doc.createElement('div');
      row.className = 'moss-row moss-row--tight moss-sag-sources__folder';
      row.dataset.folderId = String(folder.id);
      row.setAttribute('role', 'listitem');
      const path = doc.createElement('span');
      path.className = 'moss-sag-sources__path';
      path.textContent = folder.label ? `${folder.label} · ${folder.path}` : folder.path;
      const counts = doc.createElement('span');
      counts.className = 'moss-sag-sources__counts';
      counts.textContent = t('brain.sag_sources_counts', { files: folder.file_count, chunks: folder.chunk_count });
      const sync = rowButton('sync', () => run('syncing', async () => syncOutcome(await api.sagSyncFolder(folder.id))));
      const remove = rowButton('remove', () => run('removing', async () => {
        const result = await api.sagRemoveFolder(folder.id);
        return ['ok', 'removed', { count: result.purged_events }];
      }));
      row.append(path, counts, sync, remove);
      return row;
    }));
  }

  async function run(pending, action) {
    if (busy) return;
    if (!isLive()) {
      overview = null;
      renderOverview();
      setStatus('idle', 'offline');
      setBusy(false);
      return;
    }
    const previousFocus = root.contains(doc.activeElement) ? doc.activeElement : null;
    setBusy(true);
    setStatus('data', pending);
    let outcome;
    try {
      if (action) {
        outcome = await action();
        void onChanged();
      }
      overview = await api.sagSources();
      renderOverview();
      const count = overview.folders?.length || 0;
      setStatus(...(outcome || (count ? ['ok', 'mounted', { count }] : ['idle', 'empty'])));
    } catch (err) {
      const key = outcome ? 'reload_failed' : action ? 'failed' : 'load_failed';
      setStatus('crit', key, { error: err.message });
    } finally {
      setBusy(false);
      restoreFocus(previousFocus);
    }
  }

  function bindInput(input, button, pending, submit) {
    button.addEventListener('click', () => input.form.requestSubmit());
    input.form.addEventListener('submit', (event) => {
      event.preventDefault();
      const value = input.value.trim();
      if (!value) {
        setStatus('crit', 'value_required');
        return;
      }
      void run(pending, async () => {
        const outcome = await submit(value);
        input.value = '';
        return outcome;
      });
    });
  }

  bindInput(folderInput, folderAdd, 'mounting', async (path) => syncOutcome(await api.sagAddFolder(path)));
  bindInput(urlInput, urlClip, 'clipping', async (url) => {
    const result = await api.sagClipUrl(url);
    return ['ok', 'clipped', { chunks: result.chunks }];
  });
  syncAll.addEventListener('click', () => run('syncing', async () => syncOutcome(await api.sagSyncAllFolders())));
  retry.addEventListener('click', () => run('loading'));
  reindex.addEventListener('click', () => run('reindexing', async () => {
    const result = await api.sagReindex();
    return result.skipped ? ['warn', 'bge_unavailable'] : ['ok', 'reindexed', { count: result.reindexed }];
  }));
  setBusy(false);

  return {
    refresh: () => run('loading'),
    refreshI18n() {
      const previousFocus = list.contains(doc.activeElement) ? doc.activeElement : null;
      renderOverview();
      setBusy(busy);
      if (currentStatus) setStatus(...currentStatus);
      restoreFocus(previousFocus);
    },
  };
}
