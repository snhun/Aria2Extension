import { ext, getConfig } from './lib/ext.js';
import { t, applyI18n } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';

const STATUS_KEY = {
  active: 'statusActive',
  waiting: 'statusWaiting',
  paused: 'statusPaused',
  complete: 'statusComplete',
  error: 'statusError',
  removed: 'statusRemoved'
};

const EDITABLE_STATUSES = new Set(['active', 'waiting', 'paused']);
const taskNodes = new Map();

let rpc = null;
let currentCfg = null;
let pollTimer = null;
let toastTimer = null;
let isPolling = false;
let needImmediateRefresh = false;
let editingTask = null;

// 缓存高频访问的 DOM 节点，避免轮询周期重复查询
let dom = null;

function showToast(msg, isErr = false) {
  dom.toast.textContent = msg;
  dom.toast.className = isErr ? 'err' : '';
  dom.toast.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { dom.toast.style.display = 'none'; }, 2800);
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(1)} ${units[i]}`;
}

function getTaskName(task) {
  if (task.bittorrent?.info?.name) return task.bittorrent.info.name;
  const path = task.files?.[0]?.path || task.files?.[0]?.uris?.[0]?.uri || task.gid;
  const base = path.split(/[\\/]/).pop() || task.gid;
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

async function openProxyModal(ref) {
  if (!EDITABLE_STATUSES.has(ref.status)) {
    showToast(t('toastProxyNotEditable'), true);
    return;
  }
  const targetGid = ref.gid;
  editingTask = { gid: targetGid, status: ref.status, name: ref.nameEl.textContent };
  dom.proxyTaskName.textContent = t('proxyDlgTaskPrefix', editingTask.name);
  dom.proxyErr.style.display = 'none';
  dom.proxyErr.textContent = '';

  dom.proxyInput.value = '';
  dom.proxyInput.placeholder = t('proxyDlgLoading');
  dom.proxyDlg.showModal();

  try {
    const opts = await rpc.getOption(targetGid);
    // 防止用户快速切换弹窗时旧请求覆盖新任务的输入框
    if (editingTask?.gid !== targetGid) return;
    dom.proxyInput.value = opts?.['all-proxy'] || '';
    dom.proxyInput.placeholder = t('proxyDlgPlaceholder');
    dom.proxyInput.focus();
  } catch (err) {
    if (editingTask?.gid !== targetGid) return;
    dom.proxyInput.placeholder = t('proxyDlgPlaceholder');
    showToast(t('toastReadOptFailed', err.message), true);
  }
}

function createTaskNode(gid) {
  const card = document.createElement('div');
  card.className = 'task';

  const head = document.createElement('div');
  head.className = 'task-head';
  const nameEl = document.createElement('span');
  nameEl.className = 'name';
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
  const delBtn = document.createElement('button');
  delBtn.className = 'danger';
  delBtn.textContent = t('btnDelete');

  actions.append(toggleBtn, delBtn);
  card.append(head, meta, bar, actions);

  const ref = { gid, card, nameEl, badgeEl, sizeEl, speedEl, fillEl, toggleBtn, delBtn, status: '' };

  nameEl.onclick = () => openProxyModal(ref);

  toggleBtn.onclick = async () => {
    toggleBtn.disabled = true;
    try {
      if (ref.status === 'active') await rpc.pause(gid);
      else await rpc.unpause(gid);
      triggerRefresh();
    } catch (e) {
      showToast(t('toastActionFailed', e.message), true);
    } finally {
      toggleBtn.disabled = false;
    }
  };

  delBtn.onclick = async () => {
    delBtn.disabled = true;
    try {
      if (['complete', 'error', 'removed'].includes(ref.status)) {
        await rpc.removeResult(gid);
      } else {
        await rpc.remove(gid);
        await rpc.removeResult(gid).catch(() => {});
      }
      triggerRefresh();
    } catch (e) {
      showToast(t('toastDeleteFailed', e.message), true);
      delBtn.disabled = false;
    }
  };

  return ref;
}

function updateTaskNode(ref, task) {
  const total = Number(task.totalLength) || 0;
  const done = Number(task.completedLength) || 0;
  const pct = total > 0 ? Math.min(100, (done / total) * 100) : (task.status === 'complete' ? 100 : 0);

  const name = getTaskName(task);
  const isEditable = EDITABLE_STATUSES.has(task.status);
  const nameChanged = ref.nameEl.textContent !== name;
  const statusChanged = ref.status !== task.status;

  if (nameChanged) ref.nameEl.textContent = name;
  if (nameChanged || statusChanged) {
    ref.nameEl.title = isEditable ? t('taskProxyTooltip', name) : name;
  }

  if (statusChanged) {
    ref.status = task.status;
    ref.nameEl.className = isEditable ? 'name editable' : 'name';
    ref.badgeEl.className = `badge ${task.status}`;
    ref.badgeEl.textContent = STATUS_KEY[task.status] ? t(STATUS_KEY[task.status]) : task.status;
    ref.fillEl.className = `fill ${task.status}`;

    if (task.status === 'active') {
      ref.toggleBtn.style.display = '';
      ref.toggleBtn.textContent = t('btnPause');
    } else if (task.status === 'paused' || task.status === 'waiting') {
      ref.toggleBtn.style.display = '';
      ref.toggleBtn.textContent = t('btnResume');
    } else {
      ref.toggleBtn.style.display = 'none';
    }
  }

  const sizeText = `${formatBytes(done)} / ${formatBytes(total)} (${pct.toFixed(1)}%)`;
  if (ref.sizeEl.textContent !== sizeText) ref.sizeEl.textContent = sizeText;

  const speedText = task.status === 'active' ? `↓ ${formatBytes(task.downloadSpeed)}/s` : '';
  if (ref.speedEl.textContent !== speedText) ref.speedEl.textContent = speedText;

  const widthStr = `${pct.toFixed(1)}%`;
  if (ref.fillEl.style.width !== widthStr) ref.fillEl.style.width = widthStr;
}

function showMessageState(text, isErr = false) {
  taskNodes.clear();
  const box = document.createElement('div');
  box.className = isErr ? 'empty err' : 'empty';
  box.textContent = text;
  dom.list.replaceChildren(box);
}

function scheduleNext() {
  clearTimeout(pollTimer);
  if (document.hidden) return;
  const interval = Math.max(500, Number(currentCfg?.pollIntervalMs) || 1500);
  pollTimer = setTimeout(refreshOnce, interval);
}

function triggerRefresh() {
  clearTimeout(pollTimer);
  if (isPolling) {
    needImmediateRefresh = true;
  } else {
    refreshOnce();
  }
}

async function refreshOnce() {
  if (isPolling || document.hidden) return;
  isPolling = true;
  needImmediateRefresh = false;
  clearTimeout(pollTimer);

  try {
    const { stat, active, waiting, stopped } = await rpc.fetchDashboard();
    dom.stat.className = 'stats';
    dom.stat.textContent = t('popupGlobalStat', [
      formatBytes(stat.downloadSpeed),
      formatBytes(stat.uploadSpeed),
      String(stat.numActive || 0)
    ]);

    const all = [...active, ...waiting, ...stopped];
    if (!all.length) {
      showMessageState(t('popupEmpty'));
      return;
    }

    if (dom.list.firstElementChild?.classList.contains('empty')) {
      dom.list.replaceChildren();
    }

    const currentGids = new Set(all.map(item => item.gid));
    for (const [gid, ref] of taskNodes.entries()) {
      if (!currentGids.has(gid)) {
        ref.card.remove();
        taskNodes.delete(gid);
      }
    }

    all.forEach((item, idx) => {
      let ref = taskNodes.get(item.gid);
      if (!ref) {
        ref = createTaskNode(item.gid);
        taskNodes.set(item.gid, ref);
      }
      updateTaskNode(ref, item);
      const currentAtIdx = dom.list.children[idx];
      if (currentAtIdx !== ref.card) {
        dom.list.insertBefore(ref.card, currentAtIdx || null);
      }
    });
  } catch (err) {
    dom.stat.className = 'stats offline';
    dom.stat.textContent = t('popupDisconnected');
    showMessageState(t('popupRpcFailed', err.message), true);
  } finally {
    isPolling = false;
    if (needImmediateRefresh) {
      needImmediateRefresh = false;
      refreshOnce();
    } else {
      scheduleNext();
    }
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  applyI18n();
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
  rpc = new Aria2RPC(currentCfg.rpcUrl, currentCfg.rpcSecret);

  dom.openOptions.onclick = () => ext.runtime.openOptionsPage();

  dom.purgeBtn.onclick = async () => {
    dom.purgeBtn.disabled = true;
    try {
      await rpc.purgeDownloadResult();
      showToast(t('toastPurged'));
      triggerRefresh();
    } catch (err) {
      showToast(t('toastPurgeFailed', err.message), true);
    } finally {
      dom.purgeBtn.disabled = false;
    }
  };

  async function submitUri() {
    const url = dom.uriInput.value.trim();
    if (!url || dom.addBtn.disabled) return;
    dom.addBtn.disabled = true;

    const options = {};
    if (currentCfg.globalProxy?.trim()) {
      options['all-proxy'] = currentCfg.globalProxy.trim();
    }

    try {
      await rpc.addUri(url, options);
      dom.uriInput.value = '';
      showToast(t('toastAdded'));
      triggerRefresh();
    } catch (err) {
      showToast(t('toastAddFailed', err.message), true);
    } finally {
      dom.addBtn.disabled = false;
    }
  }
  dom.addBtn.onclick = submitUri;
  dom.uriInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitUri();
  });

  dom.proxyDlg.addEventListener('cancel', () => {
    editingTask = null;
  });

  dom.proxyCancelBtn.onclick = () => {
    editingTask = null;
    dom.proxyDlg.close();
  };

  async function saveTaskProxy() {
    if (!editingTask) return dom.proxyDlg.close();
    const rawProxy = dom.proxyInput.value.trim();
    if (/^socks/i.test(rawProxy)) {
      dom.proxyErr.textContent = t('errSocksProxyUnsupported');
      dom.proxyErr.style.display = 'block';
      return;
    }
    dom.proxyErr.style.display = 'none';

    const { gid, status } = editingTask;
    const proxyVal = ['none', 'direct'].includes(rawProxy.toLowerCase()) ? '' : rawProxy;
    editingTask = null;
    dom.proxyDlg.close();

    try {
      await rpc.changeOption(gid, { 'all-proxy': proxyVal });
      if (status === 'active') {
        await rpc.pause(gid).catch(() => {});
        await new Promise(r => setTimeout(r, 150));
        await rpc.unpause(gid).catch(() => {});
      }
      showToast(proxyVal ? t('toastProxyApplied', proxyVal) : t('toastProxyCleared'));
      triggerRefresh();
    } catch (err) {
      showToast(t('toastProxySaveFailed', err.message), true);
    }
  }
  dom.proxySaveBtn.onclick = saveTaskProxy;
  dom.proxyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveTaskProxy();
  });

  refreshOnce();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(pollTimer);
  else triggerRefresh();
});

window.addEventListener('pagehide', () => {
  clearTimeout(pollTimer);
  clearTimeout(toastTimer);
});
