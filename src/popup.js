import {
  ext,
  getConfig,
  normalizeProxy,
  isSupportedDownloadUrl,
  isSocksProxy,
  clampPollInterval,
  applyStorageChanges
} from './lib/ext.js';
import { t, applyI18n } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';

const BYTE_UNITS = ['KB', 'MB', 'GB', 'TB'];
const EDITABLE_STATUSES = new Set(['active', 'waiting', 'paused']);
const STOPPED_STATUSES = new Set(['complete', 'error', 'removed']);
const STATUS_KEY = {
  active: 'statusActive',
  waiting: 'statusWaiting',
  paused: 'statusPaused',
  complete: 'statusComplete',
  error: 'statusError',
  removed: 'statusRemoved'
};

const taskNodes = new Map();
const currentGids = new Set();
let labels = null;

let rpc = null;
let currentCfg = null;
let pollTimer = null;
let toastTimer = null;
let pollAbort = null;
let modalAbort = null;
let isPolling = false;
let isClosing = false;
let needImmediateRefresh = false;
let consecutiveFails = 0;
let editingTask = null;
let lastMessageKey = '';
let lastStatText = '';
let lastStatOffline = null;
let dom = null;

function initLabels() {
  const statusText = {};
  for (const [k, msgKey] of Object.entries(STATUS_KEY)) {
    statusText[k] = t(msgKey);
  }
  labels = {
    statusText,
    btnPause: t('btnPause'),
    btnResume: t('btnResume'),
    btnDelete: t('btnDelete')
  };
}

function showToast(msg, isErr = false) {
  if (isClosing || !dom) return;
  dom.toast.textContent = msg;
  dom.toast.className = isErr ? 'err' : '';
  dom.toast.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { dom.toast.style.display = 'none'; }, 2800);
}

function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} B`;
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${BYTE_UNITS[i]}`;
}

function getTaskName(task) {
  if (task.bittorrent?.info?.name) return task.bittorrent.info.name;
  const filePath = task.files?.[0]?.path;
  if (filePath) {
    return filePath.split(/[\\/]/).pop() || task.gid;
  }
  const uri = (task.files?.[0]?.uris?.[0]?.uri || '').split(/[?#]/)[0];
  const base = uri.split(/[\\/]/).pop() || task.gid;
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

function abortModalFetch() {
  if (modalAbort) {
    modalAbort.abort();
    modalAbort = null;
  }
}

async function openProxyModal(ref) {
  if (!EDITABLE_STATUSES.has(ref.status)) {
    showToast(t('toastProxyNotEditable'), true);
    return;
  }
  abortModalFetch();
  const controller = new AbortController();
  modalAbort = controller;

  const targetGid = ref.gid;
  editingTask = { gid: targetGid, status: ref.status, name: ref.name };
  dom.proxyTaskName.textContent = t('proxyDlgTaskPrefix', editingTask.name);
  dom.proxyErr.style.display = 'none';
  dom.proxyErr.textContent = '';

  dom.proxyInput.value = '';
  dom.proxyInput.placeholder = t('proxyDlgLoading');
  dom.proxyInput.disabled = true;
  dom.proxySaveBtn.disabled = true;
  if (!dom.proxyDlg.open) dom.proxyDlg.showModal();

  let loaded = false;
  try {
    const opts = await rpc.getOption(targetGid, controller.signal);
    if (controller.signal.aborted || editingTask?.gid !== targetGid) return;
    dom.proxyInput.value = opts?.['all-proxy'] || '';
    loaded = true;
  } catch (err) {
    if (controller.signal.aborted || editingTask?.gid !== targetGid) return;
    dom.proxyErr.textContent = t('toastReadOptFailed', err.message);
    dom.proxyErr.style.display = 'block';
  } finally {
    if (modalAbort === controller) modalAbort = null;
    if (!controller.signal.aborted && editingTask?.gid === targetGid) {
      dom.proxyInput.placeholder = t('proxyDlgPlaceholder');
      dom.proxyInput.disabled = false;
      dom.proxySaveBtn.disabled = false;
      if (loaded) dom.proxyInput.focus();
    }
  }
}

function createTaskNode(gid) {
  const card = document.createElement('div');
  card.className = 'task';
  card.dataset.gid = gid;

  const head = document.createElement('div');
  head.className = 'task-head';
  const nameEl = document.createElement('span');
  nameEl.className = 'name';
  nameEl.dataset.act = 'proxy';
  const badgeEl = document.createElement('span');
  badgeEl.className = 'badge';
  head.append(nameEl, badgeEl);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const sizeEl = document.createElement('span');
  const speedEl = document.createElement('span');
  meta.append(sizeEl, speedEl);

  const bar = document.createElement('div');
  bar.className = 'bar';
  const fillEl = document.createElement('div');
  fillEl.className = 'fill';
  bar.append(fillEl);

  const actions = document.createElement('div');
  actions.className = 'actions';

  const toggleBtn = document.createElement('button');
  toggleBtn.dataset.act = 'toggle';
  const delBtn = document.createElement('button');
  delBtn.className = 'danger';
  delBtn.dataset.act = 'delete';
  delBtn.textContent = labels.btnDelete;

  actions.append(toggleBtn, delBtn);
  card.append(head, meta, bar, actions);

  return {
    gid, card, nameEl, badgeEl, sizeEl, speedEl, fillEl, toggleBtn,
    status: '', name: '', isEditable: null, sizeText: '', speedText: '', widthStr: ''
  };
}

function updateTaskNode(ref, task) {
  const total = Number(task.totalLength) || 0;
  const done = Number(task.completedLength) || 0;
  const pct = total > 0 ? Math.max(0, Math.min(100, (done / total) * 100)) : (task.status === 'complete' ? 100 : 0);
  const pctStr = pct.toFixed(1);

  const name = getTaskName(task);
  const isEditable = EDITABLE_STATUSES.has(task.status);
  const nameChanged = ref.name !== name;
  const editableChanged = ref.isEditable !== isEditable;
  const statusChanged = ref.status !== task.status;

  if (nameChanged) {
    ref.name = name;
    ref.nameEl.textContent = name;
  }
  if (nameChanged || editableChanged) {
    ref.isEditable = isEditable;
    ref.nameEl.title = isEditable ? t('taskProxyTooltip', name) : name;
    ref.nameEl.className = isEditable ? 'name editable' : 'name';
  }

  if (statusChanged) {
    ref.status = task.status;
    ref.badgeEl.className = `badge ${task.status}`;
    ref.badgeEl.textContent = labels.statusText[task.status] || task.status;
    ref.fillEl.className = `fill ${task.status}`;

    if (task.status === 'active' || task.status === 'waiting') {
      ref.toggleBtn.style.display = '';
      ref.toggleBtn.textContent = labels.btnPause;
    } else if (task.status === 'paused') {
      ref.toggleBtn.style.display = '';
      ref.toggleBtn.textContent = labels.btnResume;
    } else {
      ref.toggleBtn.style.display = 'none';
    }
  }

  const sizeText = total > 0
    ? `${formatBytes(done)} / ${formatBytes(total)} (${pctStr}%)`
    : (done > 0 ? formatBytes(done) : '0 B');
  if (ref.sizeText !== sizeText) {
    ref.sizeText = sizeText;
    ref.sizeEl.textContent = sizeText;
  }

  const speedText = task.status === 'active' ? `↓ ${formatBytes(task.downloadSpeed)}/s` : '';
  if (ref.speedText !== speedText) {
    ref.speedText = speedText;
    ref.speedEl.textContent = speedText;
  }

  const widthStr = `${pctStr}%`;
  if (ref.widthStr !== widthStr) {
    ref.widthStr = widthStr;
    ref.fillEl.style.width = widthStr;
  }
}

function showMessageState(text, isErr = false) {
  const key = `${isErr ? 1 : 0}:${text}`;
  if (lastMessageKey === key && taskNodes.size === 0) return;
  lastMessageKey = key;
  taskNodes.clear();
  const box = document.createElement('div');
  box.className = isErr ? 'empty err' : 'empty';
  box.textContent = text;
  dom.list.replaceChildren(box);
}

function setStatText(text, isOffline = false) {
  if (lastStatOffline !== isOffline) {
    lastStatOffline = isOffline;
    dom.stat.className = isOffline ? 'stats offline' : 'stats';
  }
  if (lastStatText !== text) {
    lastStatText = text;
    dom.stat.textContent = text;
  }
}

function abortInFlightPoll() {
  if (pollAbort) {
    pollAbort.abort();
    pollAbort = null;
  }
}

function scheduleNext() {
  clearTimeout(pollTimer);
  if (isClosing || document.hidden || !rpc) return;
  const base = clampPollInterval(currentCfg?.pollIntervalMs);
  let delay = base;
  if (consecutiveFails > 0) {
    const multiplier = Math.min(4, 1 << Math.min(consecutiveFails, 2));
    delay = Math.max(base, Math.min(10000, base * multiplier));
  }
  pollTimer = setTimeout(refreshOnce, delay);
}

function triggerRefresh(resetBackoff = true) {
  if (isClosing || !rpc || !dom) return;
  if (resetBackoff) consecutiveFails = 0;
  clearTimeout(pollTimer);
  if (isPolling) {
    needImmediateRefresh = true;
  } else {
    refreshOnce();
  }
}

async function refreshOnce() {
  if (isClosing || isPolling || document.hidden || !rpc || !dom) return;
  isPolling = true;
  needImmediateRefresh = false;
  clearTimeout(pollTimer);

  const controller = new AbortController();
  pollAbort = controller;

  try {
    const { stat, active, waiting, stopped } = await rpc.fetchDashboard(20, 30, controller.signal);
    if (isClosing || controller.signal.aborted) return;

    consecutiveFails = 0;
    setStatText(t('popupGlobalStat', [
      formatBytes(stat.downloadSpeed),
      formatBytes(stat.uploadSpeed),
      String(stat.numActive || 0)
    ]), false);

    const totalTasks = active.length + waiting.length + stopped.length;
    if (!totalTasks) {
      showMessageState(t('popupEmpty'));
      return;
    }

    if (lastMessageKey) {
      lastMessageKey = '';
      dom.list.replaceChildren();
    }

    const groups = [active, waiting, stopped];
    currentGids.clear();
    for (const group of groups) {
      for (let i = 0; i < group.length; i++) {
        if (group[i]?.gid) currentGids.add(group[i].gid);
      }
    }

    for (const [gid, ref] of taskNodes.entries()) {
      if (!currentGids.has(gid)) {
        ref.card.remove();
        taskNodes.delete(gid);
      }
    }

    let cursor = dom.list.firstElementChild;
    for (const group of groups) {
      for (let i = 0; i < group.length; i++) {
        const item = group[i];
        if (!item?.gid) continue;
        let ref = taskNodes.get(item.gid);
        if (!ref) {
          ref = createTaskNode(item.gid);
          taskNodes.set(item.gid, ref);
        }
        updateTaskNode(ref, item);
        if (cursor !== ref.card) {
          dom.list.insertBefore(ref.card, cursor);
        }
        cursor = ref.card.nextElementSibling;
      }
    }
  } catch (err) {
    if (isClosing || (err?.name === 'AbortError' && controller.signal.aborted)) return;
    consecutiveFails++;
    setStatText(t('popupDisconnected'), true);
    showMessageState(t('popupRpcFailed', err.message), true);
  } finally {
    if (pollAbort === controller) pollAbort = null;
    isPolling = false;
    if (!isClosing) {
      if (needImmediateRefresh) {
        needImmediateRefresh = false;
        refreshOnce();
      } else {
        scheduleNext();
      }
    }
  }
}

async function unpauseWithRetry(client, gid) {
  const delays = [0, 150, 300];
  let lastErr = null;
  for (const ms of delays) {
    if (ms > 0) await new Promise(r => setTimeout(r, ms));
    try {
      await client.unpause(gid);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

document.addEventListener('DOMContentLoaded', async () => {
  applyI18n();
  initLabels();
  dom = {
    stat: document.getElementById('globalStat'),
    list: document.getElementById('list'),
    toast: document.getElementById('toast'),
    uriInput: document.getElementById('uriInput'),
    addBtn: document.getElementById('addBtn'),
    purgeBtn: document.getElementById('purgeBtn'),
    openOptions: document.getElementById('openOptions'),
    proxyDlg: document.getElementById('proxyDialog'),
    proxyTaskName: document.getElementById('proxyTaskName'),
    proxyInput: document.getElementById('taskProxyInput'),
    proxyErr: document.getElementById('proxyDlgErr'),
    proxyCancelBtn: document.getElementById('proxyCancelBtn'),
    proxySaveBtn: document.getElementById('proxySaveBtn')
  };

  currentCfg = await getConfig();
  if (isClosing) return;
  rpc = new Aria2RPC(currentCfg.rpcUrl, currentCfg.rpcSecret);

  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !currentCfg) return;
    applyStorageChanges(currentCfg, changes);
    if (changes.rpcUrl || changes.rpcSecret) {
      abortInFlightPoll();
      rpc = new Aria2RPC(currentCfg.rpcUrl, currentCfg.rpcSecret);
      triggerRefresh(true);
    } else if (changes.pollIntervalMs && !isPolling) {
      scheduleNext();
    }
  });

  dom.list.addEventListener('click', async (e) => {
    const target = e.target.closest('[data-act]');
    if (!target || target.disabled) return;
    const card = target.closest('.task');
    const ref = card ? taskNodes.get(card.dataset.gid) : null;
    if (!ref) return;

    const act = target.dataset.act;
    if (act === 'proxy') {
      openProxyModal(ref);
      return;
    }

    target.disabled = true;
    const activeRpc = rpc;
    try {
      if (act === 'toggle') {
        if (ref.status === 'active' || ref.status === 'waiting') {
          await activeRpc.pause(ref.gid);
        } else if (ref.status === 'paused') {
          await activeRpc.unpause(ref.gid);
        }
      } else if (act === 'delete') {
        if (STOPPED_STATUSES.has(ref.status)) {
          await activeRpc.removeResult(ref.gid);
        } else {
          await activeRpc.remove(ref.gid);
          await activeRpc.removeResult(ref.gid).catch(() => {});
        }
      }
      triggerRefresh(true);
    } catch (err) {
      showToast(t(act === 'delete' ? 'toastDeleteFailed' : 'toastActionFailed', err.message), true);
    } finally {
      target.disabled = false;
    }
  });

  dom.openOptions.onclick = () => ext.runtime.openOptionsPage();

  dom.purgeBtn.onclick = async () => {
    dom.purgeBtn.disabled = true;
    try {
      await rpc.purgeDownloadResult();
      showToast(t('toastPurged'));
      triggerRefresh(true);
    } catch (err) {
      showToast(t('toastPurgeFailed', err.message), true);
    } finally {
      dom.purgeBtn.disabled = false;
    }
  };

  async function submitUri() {
    const url = dom.uriInput.value.trim();
    if (!url || dom.addBtn.disabled) return;
    if (!isSupportedDownloadUrl(url)) {
      showToast(t('errUnsupportedUrl'), true);
      return;
    }
    dom.addBtn.disabled = true;

    const options = {};
    const globalProxy = normalizeProxy(currentCfg.globalProxy);
    if (globalProxy) options['all-proxy'] = globalProxy;

    try {
      await rpc.addUri(url, options);
      dom.uriInput.value = '';
      showToast(t('toastAdded'));
      triggerRefresh(true);
    } catch (err) {
      showToast(t('toastAddFailed', err.message), true);
    } finally {
      dom.addBtn.disabled = false;
    }
  }
  dom.addBtn.onclick = submitUri;
  dom.uriInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) submitUri();
  });

  dom.proxyDlg.addEventListener('close', () => {
    abortModalFetch();
    editingTask = null;
  });

  dom.proxyCancelBtn.onclick = () => {
    dom.proxyDlg.close();
  };

  dom.proxyInput.addEventListener('input', () => {
    if (dom.proxyErr.style.display === 'block') {
      dom.proxyErr.style.display = 'none';
    }
  });

  async function saveTaskProxy() {
    if (!editingTask || dom.proxySaveBtn.disabled) return;
    const rawProxy = dom.proxyInput.value.trim();
    if (isSocksProxy(rawProxy)) {
      dom.proxyErr.textContent = t('errSocksProxyUnsupported');
      dom.proxyErr.style.display = 'block';
      return;
    }
    dom.proxyErr.style.display = 'none';

    const { gid, status } = editingTask;
    const liveStatus = taskNodes.get(gid)?.status || status;
    const proxyVal = normalizeProxy(rawProxy);
    dom.proxyDlg.close();

    const activeRpc = rpc;
    try {
      await activeRpc.changeOption(gid, { 'all-proxy': proxyVal });
      if (liveStatus === 'active') {
        const paused = await activeRpc.forcePause(gid).then(() => true, () => false);
        if (paused) {
          await unpauseWithRetry(activeRpc, gid);
        }
      }
      showToast(proxyVal ? t('toastProxyApplied', proxyVal) : t('toastProxyCleared'));
      triggerRefresh(true);
    } catch (err) {
      showToast(t('toastProxySaveFailed', err.message), true);
    }
  }
  dom.proxySaveBtn.onclick = saveTaskProxy;
  dom.proxyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) saveTaskProxy();
  });

  refreshOnce();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    needImmediateRefresh = false;
    clearTimeout(pollTimer);
    abortInFlightPoll();
  } else {
    triggerRefresh(true);
  }
});

window.addEventListener('pagehide', () => {
  isClosing = true;
  needImmediateRefresh = false;
  clearTimeout(pollTimer);
  clearTimeout(toastTimer);
  abortInFlightPoll();
  abortModalFetch();
});
