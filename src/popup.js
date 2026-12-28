/**
 * 弹窗仪表盘控制器（Popup UI）。
 *
 * 【第一性原理】弹窗是一个随时可能被用户关闭的短生命周期视图，它只负责四件事：
 * 1. **受控轮询**：用单并发槽 + `AbortController` + 指数退避拉取 Aria2 状态，
 *    页面隐藏或关闭时立即停表并释放等待者（`flushRefreshWaiters`）。
 * 2. **增量 DOM 渲染**：每张任务卡缓存上次写入的值，仅在真正变化时触碰 DOM，
 *    并在列表增删时主动维护焦点与无障碍属性（ARIA），避免闪烁与焦点的丢失。
 * 3. **按需详情解耦**：主轮询不拉 `files`，交由 `TaskDetailCache` 按需增量补齐。
 * 4. **安全写操作闭环**：配置未知（`!configKnown`）时拒绝一切写入与代理读取；重试操作带
 *    一次性防重守卫（`retriedGid`）与请求头回放，杜绝双击造成的重复下载。
 */
import {
  ext,
  readConfig,
  DEFAULT_CONFIG,
  getSafeProxy,
  getSafeSpeedLimit,
  isSpeedLimitActive,
  parseSpeedLimitBytes,
  validateProxy,
  proxyIdentity,
  isSupportedDownloadUrl,
  normalizeDownloadUrl,
  hasConfigChanges,
  applyStorageChanges,
  getErrorMessage
} from './lib/ext.js';
import { rejectAfterTimeout, sleepAbortable } from './lib/async.js';
import { TaskDetailCache } from './lib/detail-cache.js';
import { forgetTaskHeaders, forgetTaskHeadersMany, readTaskHeaders, rememberTaskHeaders } from './lib/headers.js';
import { t, applyI18n } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';
import {
  applyCardBusy,
  armRetryGuard,
  createTaskNode,
  updateTaskNode
} from './lib/task-card.js';
import {
  asString,
  formatBytes,
  isSeeding,
  splitLinks,
  toBase64
} from './lib/task-model.js';

const TOAST_OK_MS = 2800;
const TOAST_ERROR_MS = 8000;
const MAX_POLL_BACKOFF_MS = 15000;
const RETRY_GRACE_POLLS = 3;
const STOPPED_STATUSES = new Set(['complete', 'error', 'removed']);
const STATUS_KEY = {
  active: 'statusActive',
  waiting: 'statusWaiting',
  paused: 'statusPaused',
  complete: 'statusComplete',
  error: 'statusError',
  removed: 'statusRemoved'
};
const UNKNOWN_STATUS_KEY = 'statusUnknown';

const MAX_TORRENT_BYTES = 1500000;
const SEND_MESSAGE_TIMEOUT_MS = 8000;
const CONFIG_READ_TIMEOUT_MS = 3000;
const TORRENT_EXT_RE = /\.torrent$/i;
const TRAILING_WS_RE = /\s+$/;

const taskNodes = new Map();
const busyGids = new Set();
const detailCache = new TaskDetailCache();
const closeAbort = new AbortController();

let labels = null;
let rpc = null;
let currentCfg = null;
let pollIntervalMs = 1500;
let pollTimer = null;
let toastTimer = null;
let pollAbort = null;
let modalAbort = null;
let isPolling = false;
let isUploadingTorrent = false;
let isClosing = false;
let needImmediateRefresh = false;
let hasActiveWork = true;
let consecutiveFails = 0;
let pollSeq = 0;
let editingTask = null;
let lastMessageKey = '';
let lastStatKey = '';
let lastStatOffline = null;
let connBannerKey = '';
let footerCount = 0;
let storageChangedDuringInit = false;
let configKnown = true;
let pauseAllMode = '';
let speedLimitActive = null;
let speedLimitSummary = '';
let speedLimitBusy = false;
let speedLimitAbort = null;
let dom = null;
let refreshWaiters = null;

/** 唤醒所有等待本次轮询收敛的操作处理器（如删除/暂停后的防双击锁）。 */
function flushRefreshWaiters() {
  if (!refreshWaiters) return;
  const waiters = refreshWaiters;
  refreshWaiters = null;
  for (const resolve of waiters) resolve();
}

function initLabels() {
  const statusText = {};
  for (const [k, msgKey] of Object.entries(STATUS_KEY)) {
    statusText[k] = t(msgKey);
  }
  statusText.seeding = t('statusSeeding');
  statusText.unknown = t(UNKNOWN_STATUS_KEY);
  labels = {
    statusText,
    btnPause: t('btnPause'),
    btnResume: t('btnResume'),
    btnRetry: t('btnRetry'),
    btnDelete: t('btnDelete')
  };
}

/** 显示短暂提示条（先挂载显示再写入文本，确保 `role="status"` 实时区域被朗读）。 */
function showToast(msg, isErr = false) {
  if (isClosing || !dom) return;
  dom.toast.className = isErr ? 'err' : '';
  dom.toast.style.display = 'block';
  dom.toast.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { dom.toast.style.display = 'none'; }, isErr ? TOAST_ERROR_MS : TOAST_OK_MS);
}

/** 统一闭环拒绝守卫：配置未读出时拒绝任何针对未知 Aria2 节点的操作。 */
function refuseUnknownConfig() {
  if (configKnown) return false;
  showToast(t('errConfigUnavailable'), true);
  return true;
}

function abortModalFetch() {
  if (modalAbort) {
    modalAbort.abort();
    modalAbort = null;
  }
}

function abortSpeedLimitSync() {
  if (speedLimitAbort) {
    speedLimitAbort.abort();
    speedLimitAbort = null;
  }
}

function formatSpeedLimitSummary(dlRaw, ulRaw) {
  const dlBytes = parseSpeedLimitBytes(dlRaw);
  const ulBytes = parseSpeedLimitBytes(ulRaw);
  const parts = [];
  if (dlBytes > 0) parts.push(`↓ ${formatBytes(dlBytes)}/s`);
  if (ulBytes > 0) parts.push(`↑ ${formatBytes(ulBytes)}/s`);
  return parts.join(' / ');
}

function renderSpeedLimitBtn() {
  const btn = dom?.speedLimitBtn;
  if (!btn) return;
  const active = speedLimitActive === true;
  btn.classList.toggle('active', active);
  btn.setAttribute('aria-pressed', String(active));
  const tip = active && speedLimitSummary
    ? t('popupSpeedLimitActiveTitle', speedLimitSummary)
    : t('popupSpeedLimitTitle');
  btn.title = tip;
  btn.setAttribute('aria-label', tip);
}

function hasSpeedLimitPreset() {
  return Boolean(getSafeSpeedLimit(currentCfg?.maxDownloadLimit) || getSafeSpeedLimit(currentCfg?.maxUploadLimit));
}

async function syncSpeedLimitState(activeRpc = rpc, { force = false } = {}) {
  if (isClosing || speedLimitBusy || !activeRpc || !configKnown || (!force && !hasSpeedLimitPreset())) return;
  abortSpeedLimitSync();
  const controller = new AbortController();
  speedLimitAbort = controller;
  const onClose = () => controller.abort();
  closeAbort.signal.addEventListener('abort', onClose, { once: true });
  try {
    const opts = await activeRpc.getGlobalOption(controller.signal);
    if (isClosing || controller.signal.aborted || activeRpc !== rpc) return;
    speedLimitActive = isSpeedLimitActive(opts);
    speedLimitSummary = speedLimitActive ? formatSpeedLimitSummary(opts?.['max-overall-download-limit'], opts?.['max-overall-upload-limit']) : '';
    renderSpeedLimitBtn();
  } catch {
    // 限速状态同步失败不影响主仪表盘轮询，点击按钮时会再次查询守护进程实时状态。
  } finally {
    closeAbort.signal.removeEventListener('abort', onClose);
    if (speedLimitAbort === controller) speedLimitAbort = null;
  }
}

function setCardBusy(gid, busy) {
  if (busy) {
    busyGids.add(gid);
  } else {
    busyGids.delete(gid);
  }
  const ref = taskNodes.get(gid);
  if (ref) applyCardBusy(ref, busy);
}

/** 有界配置读取：显式区分“超时挂起”与“瞬时拒绝”，复用共享超时原语并在弹窗关闭时立即释放计时器。 */
async function readConfigBounded() {
  if (closeAbort.signal.aborted) return { cfg: null, timedOut: true };
  try {
    const cfg = await rejectAfterTimeout(readConfig(), CONFIG_READ_TIMEOUT_MS, '__timeout__', closeAbort.signal);
    return { cfg, timedOut: false };
  } catch (err) {
    const timedOut = err?.message === '__timeout__' || err?.name === 'AbortError';
    return { cfg: null, timedOut };
  }
}

function buildAddOptions(proxyRaw = currentCfg?.globalProxy) {
  const options = {};
  const proxy = getSafeProxy(proxyRaw);
  if (proxy) options['all-proxy'] = proxy;
  return options;
}

function syncRetryProxyLabels() {
  if (!dom?.proxySaveBtn || editingTask?.mode !== 'retry') return;
  const hasProxy = dom.proxyInput.value.trim() !== '';
  dom.proxySaveBtn.textContent = hasProxy ? t('proxyDlgRetry') : t('proxyDlgRetryDirect');
  dom.proxyHint.textContent = t(hasProxy ? 'proxyDlgHintRetry' : 'proxyDlgHintRetryDirect');
}

async function openProxyModal(ref) {
  if (isClosing || !rpc) return;
  if (refuseUnknownConfig()) return;
  if (busyGids.has(ref.gid)) {
    showToast(t('toastTaskBusy'), true);
    return;
  }
  const mode = ref.proxyMode;
  if (mode === 'none') {
    showToast(t('toastProxyNotEditable'), true);
    return;
  }

  const targetGid = ref.gid;
  editingTask = { gid: targetGid, name: ref.name, mode, loadedProxy: null };
  dom.proxyTaskName.textContent = t('proxyDlgTaskPrefix', editingTask.name);
  dom.proxyTaskName.title = editingTask.name;
  dom.proxyErr.style.display = 'none';
  dom.proxyErr.textContent = '';
  dom.proxySaveBtn.textContent = mode === 'retry' ? t('proxyDlgRetry') : t('proxyDlgSave');
  dom.proxyHint.textContent = t(mode === 'retry' ? 'proxyDlgHintRetry' : 'proxyDlgHint');

  if (mode === 'retry') {
    if (!dom.proxyDlg.open) dom.proxyDlg.showModal();
    dom.proxyInput.value = getSafeProxy(currentCfg?.globalProxy);
    dom.proxyInput.placeholder = t('proxyDlgPlaceholder');
    dom.proxyInput.disabled = false;
    dom.proxySaveBtn.disabled = false;
    syncRetryProxyLabels();
    dom.proxyInput.focus();
    return;
  }

  abortModalFetch();
  const controller = new AbortController();
  modalAbort = controller;

  dom.proxyInput.value = '';
  dom.proxyInput.placeholder = t('proxyDlgLoading');
  dom.proxyInput.disabled = true;
  dom.proxySaveBtn.disabled = true;
  if (!dom.proxyDlg.open) dom.proxyDlg.showModal();

  let loaded = false;
  try {
    const opts = await rpc.getOption(targetGid, controller.signal);
    if (controller.signal.aborted || editingTask?.gid !== targetGid) return;
    const current = opts?.['all-proxy'] || '';
    dom.proxyInput.value = current;
    editingTask.loadedProxy = current;
    loaded = true;
  } catch (err) {
    if (controller.signal.aborted || editingTask?.gid !== targetGid) return;
    dom.proxyErr.style.display = 'block';
    dom.proxyErr.textContent = t('toastReadOptFailed', getErrorMessage(err, t('errUnknown')));
  } finally {
    if (modalAbort === controller) modalAbort = null;
    if (!controller.signal.aborted && editingTask?.gid === targetGid) {
      dom.proxyInput.placeholder = t('proxyDlgPlaceholder');
      dom.proxyInput.disabled = !loaded;
      dom.proxySaveBtn.disabled = !loaded;
      if (loaded) dom.proxyInput.focus();
    }
  }
}

/** 全列表空态/错误态（会拆毁所有卡片；瞬时断连优先使用 `showConnBanner` 保留现有列表）。 */
function showMessageState(message, isErr = false, onActivate = null) {
  hideConnBanner();
  const key = `${isErr ? 1 : 0}:${message}`;
  if (lastMessageKey === key && taskNodes.size === 0) return;
  lastMessageKey = key;
  taskNodes.clear();
  detailCache.clearEntries();
  if (dom.listFooter) {
    dom.listFooter.remove();
    dom.listFooter = null;
    footerCount = 0;
  }
  const box = document.createElement('div');
  box.className = isErr ? 'empty err' : 'empty';
  if (isErr) box.setAttribute('aria-live', 'polite');
  if (onActivate) {
    box.classList.add('action');
    box.setAttribute('role', 'button');
    box.tabIndex = 0;
    box.addEventListener('click', onActivate);
    box.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      onActivate();
    });
  }
  const active = document.activeElement;
  const heldFocus = Boolean(active) && active !== document.body && dom.list.contains(active);
  dom.list.replaceChildren(box);
  box.textContent = message;
  if (heldFocus) {
    if (!onActivate && !box.hasAttribute('tabindex')) box.setAttribute('tabindex', '-1');
    focusWithoutScrolling(box);
  }
}

/** 列表卡片删除或重建时原地接管键盘焦点，防止焦点掉回 `<body>` 或引发列表跳滚。 */
function focusWithoutScrolling(target) {
  if (!target) return;
  try {
    if (typeof target.tabIndex === 'number' && target.tabIndex >= 0) {
      // 控件自身已在 Tab 顺序中，无需改动。
    } else if (!target.hasAttribute?.('tabindex')) {
      target.setAttribute('tabindex', '-1');
    }
    target.focus({ preventScroll: true });
  } catch {}
}

function showConnBanner(message) {
  if (!dom?.connBanner || !taskNodes.size) return false;
  dom.connBanner.classList.add('show');
  if (connBannerKey !== message) {
    connBannerKey = message;
    dom.connBanner.textContent = message;
    dom.connBanner.title = message;
  }
  return true;
}

function hideConnBanner() {
  if (connBannerKey === '') return;
  connBannerKey = '';
  dom?.connBanner?.classList.remove('show');
}

function setListFooter(hidden) {
  if (!dom) return;
  if (hidden <= 0) {
    footerCount = 0;
    dom.listFooter?.remove();
    return;
  }
  if (!dom.listFooter) {
    dom.listFooter = document.createElement('div');
    dom.listFooter.className = 'list-footer';
  }
  if (footerCount !== hidden) {
    footerCount = hidden;
    dom.listFooter.textContent = t('popupMoreTasks', String(hidden));
  }
  if (!dom.listFooter.isConnected) dom.list.append(dom.listFooter);
}

function setPauseAllMode(mode) {
  if (pauseAllMode === mode || !dom) return;
  pauseAllMode = mode;
  const isResume = mode === 'resume';
  const label = isResume ? t('popupResumeAll') : t('popupPauseAll');
  dom.pauseAllBtn.disabled = mode === 'idle';
  dom.pauseAllBtn.classList.toggle('is-resume', isResume);
  dom.pauseAllBtn.title = label;
  dom.pauseAllBtn.setAttribute('aria-label', label);
}

function renderTaskCard(ref, gid, item) {
  try {
    updateTaskNode(ref, item, labels, detailCache.get(gid) ?? null, detailCache.isStale(gid));
  } catch {
    ref.name = ref.gid;
    ref.nameSig = null;
    ref.nameEl.textContent = ref.gid;
  }
}

function setStatDisplay(key, textFactory, isOffline = false) {
  if (lastStatOffline !== isOffline) {
    lastStatOffline = isOffline;
    dom.stat.className = isOffline ? 'stats offline' : 'stats';
  }
  if (lastStatKey !== key) {
    lastStatKey = key;
    dom.stat.textContent = textFactory();
  }
}

async function recoverConfig() {
  let cfg = null;
  for (let attempt = 0; attempt < 2 && !isClosing; attempt++) {
    const read = await readConfigBounded();
    cfg = read.cfg;
    if (cfg || read.timedOut) break;
  }
  if (!cfg) return false;
  currentCfg = cfg;
  pollIntervalMs = cfg.pollIntervalMs;
  rpc = new Aria2RPC(cfg.rpcUrl, cfg.rpcSecret);
  configKnown = true;
  syncSpeedLimitState(rpc);
  return true;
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
  const base = pollIntervalMs;
  let delay = base;
  if (consecutiveFails > 0) {
    const multiplier = 1 << Math.min(consecutiveFails, 3);
    delay = Math.max(base, Math.min(MAX_POLL_BACKOFF_MS, base * multiplier));
  } else if (!hasActiveWork) {
    delay = Math.max(base, Math.min(MAX_POLL_BACKOFF_MS, Math.max(base * 3, 4500)));
  }
  pollTimer = setTimeout(refreshOnce, delay);
}

function triggerRefresh() {
  if (isClosing || !rpc || !dom) return Promise.resolve();
  consecutiveFails = 0;
  clearTimeout(pollTimer);
  if (isPolling) {
    needImmediateRefresh = true;
    if (!refreshWaiters) refreshWaiters = [];
    return new Promise((resolve) => refreshWaiters.push(resolve));
  }
  return refreshOnce();
}

async function refreshOnce() {
  if (isClosing || isPolling || document.hidden || !rpc || !dom) {
    flushRefreshWaiters();
    return;
  }
  isPolling = true;
  needImmediateRefresh = false;
  pollSeq++;
  clearTimeout(pollTimer);

  const controller = new AbortController();
  pollAbort = controller;

  try {
    if (!configKnown) {
      const recovered = await recoverConfig();
      if (isClosing || controller.signal.aborted) return;
      if (!recovered) {
        showMessageState(t('errConfigUnavailable'), true, () => triggerRefresh());
        setStatDisplay('offline', () => t('popupDisconnected'), true);
        consecutiveFails++;
        return;
      }
      setStatDisplay('connecting', () => t('popupConnecting'), false);
    }

    const activeRpc = rpc;
    if (!activeRpc) return;
    const { stat, active, waiting, stopped } = await activeRpc.fetchDashboard(20, 20, controller.signal);
    if (isClosing || controller.signal.aborted) return;

    const wasOffline = lastStatOffline === true;
    consecutiveFails = 0;
    if (wasOffline && speedLimitActive === null) syncSpeedLimitState(activeRpc);
    hideConnBanner();
    let hasWaitingTasks = false;
    let hasPausedTasks = false;
    for (let i = 0; i < waiting.length && !(hasWaitingTasks && hasPausedTasks); i++) {
      const st = waiting[i]?.status;
      if (st === 'waiting') hasWaitingTasks = true;
      else if (st === 'paused') hasPausedTasks = true;
    }
    const hasRunningTasks = active.length > 0 || hasWaitingTasks;
    hasActiveWork = hasWaitingTasks;
    for (let i = 0; i < active.length && !hasActiveWork; i++) {
      const item = active[i];
      if (!isSeeding(item, asString(item?.status))) hasActiveWork = true;
    }
    setPauseAllMode(hasRunningTasks ? 'pause' : (hasPausedTasks ? 'resume' : 'idle'));

    const totalWaiting = Number(stat.numWaiting) || 0;
    const totalStopped = Number(stat.numStopped) || 0;
    const hidden = Math.max(0, totalWaiting - waiting.length) + Math.max(0, totalStopped - stopped.length);

    const dlText = formatBytes(stat.downloadSpeed ?? '0');
    const ulText = formatBytes(stat.uploadSpeed ?? '0');
    const numActive = String(stat.numActive || 0);
    setStatDisplay(
      `ok:${dlText}:${ulText}:${numActive}`,
      () => t('popupGlobalStat', [dlText, ulText, numActive]),
      false
    );

    const groups = [active, waiting, stopped];
    const orderedTasks = [];
    const seenGids = new Set();
    for (const group of groups) {
      for (let i = 0; i < group.length; i++) {
        const item = group[i];
        if (!item || item.gid === undefined || item.gid === null) continue;
        const gid = typeof item.gid === 'string' ? item.gid : String(item.gid);
        if (!gid || seenGids.has(gid)) continue;
        seenGids.add(gid);
        orderedTasks.push({ gid, item });
      }
    }

    if (!orderedTasks.length) {
      showMessageState(t('popupEmpty'));
      return;
    }

    if (lastMessageKey) {
      lastMessageKey = '';
      dom.list.replaceChildren();
    }

    const activeEl = document.activeElement;
    let focusTarget = null;
    for (const [gid, ref] of taskNodes.entries()) {
      if (!seenGids.has(gid)) {
        if (!focusTarget && activeEl && ref.card.contains?.(activeEl)) {
          // 查找最近的“存活”兄弟卡片，避免把焦点挪到本轮同样会被删除的相邻卡片上。
          let cand = ref.card.nextElementSibling;
          while (cand && (!cand.classList?.contains('task') || !seenGids.has(cand.dataset?.gid))) {
            cand = cand.nextElementSibling;
          }
          if (!cand) {
            cand = ref.card.previousElementSibling;
            while (cand && (!cand.classList?.contains('task') || !seenGids.has(cand.dataset?.gid))) {
              cand = cand.previousElementSibling;
            }
          }
          focusTarget = cand || dom.list;
        }
        ref.card.remove();
        taskNodes.delete(gid);
        detailCache.delete(gid);
      }
    }
    if (focusTarget) focusWithoutScrolling(focusTarget);

    const needDetail = detailCache.planFetch(
      orderedTasks,
      (gid) => taskNodes.get(gid)?.status ?? '',
      pollSeq
    );

    for (const ref of taskNodes.values()) {
      if (!ref.retriedGid) continue;
      if (seenGids.has(ref.retriedGid)) {
        ref.retriedSeen = 0;
        continue;
      }
      if (++ref.retriedSeen > RETRY_GRACE_POLLS) {
        ref.retriedGid = '';
        ref.retriedSeen = 0;
      }
    }

    const focusedBeforeMove = document.activeElement;
    const trackReorderFocus = Boolean(focusedBeforeMove) && focusedBeforeMove !== document.body && dom.list.contains(focusedBeforeMove);
    let cursor = dom.list.firstElementChild;
    for (let i = 0; i < orderedTasks.length; i++) {
      const { gid, item } = orderedTasks[i];
      let ref = taskNodes.get(gid);
      if (!ref) {
        ref = createTaskNode(gid, labels);
        if (busyGids.has(gid)) applyCardBusy(ref, true);
        taskNodes.set(gid, ref);
      }
      renderTaskCard(ref, gid, item);
      if (cursor !== ref.card) {
        const movedFocused = trackReorderFocus && ref.card.contains?.(focusedBeforeMove);
        dom.list.insertBefore(ref.card, cursor);
        if (movedFocused && document.activeElement !== focusedBeforeMove) {
          focusWithoutScrolling(focusedBeforeMove);
        }
      }
      cursor = ref.card.nextElementSibling;
    }
    setListFooter(hidden);

    if (needDetail.length) {
      try {
        const fetched = await activeRpc.fetchFileDetails(needDetail, controller.signal);
        if (isClosing || controller.signal.aborted) return;
        const updatedGids = new Set();
        if (detailCache.ingest(needDetail, fetched, updatedGids)) {
          // 仅增量刷新实际收到新详情的卡片，避免二次遍历整张列表和重复校验 DOM 顺序。
          for (let i = 0; i < orderedTasks.length; i++) {
            const { gid, item } = orderedTasks[i];
            if (!updatedGids.has(gid)) continue;
            const ref = taskNodes.get(gid);
            if (ref) renderTaskCard(ref, gid, item);
          }
        }
      } catch {
        detailCache.recordBatchFailure(pollSeq);
      }
    }
  } catch (err) {
    if (isClosing || (err?.name === 'AbortError' && controller.signal.aborted)) return;
    consecutiveFails++;
    setStatDisplay('offline', () => t('popupDisconnected'), true);
    setPauseAllMode('idle');
    const detail = getErrorMessage(err, t('errUnknown'));
    const msg = `${t('popupRpcFailed', detail)} · ${t('popupRetryHint')}`;
    if (!showConnBanner(msg)) {
      showMessageState(msg, true, () => triggerRefresh());
    }
  } finally {
    if (pollAbort === controller) pollAbort = null;
    isPolling = false;
    if (needImmediateRefresh && !isClosing) {
      needImmediateRefresh = false;
      queueMicrotask(refreshOnce);
    } else {
      flushRefreshWaiters();
      if (!isClosing) scheduleNext();
    }
  }
}

async function removeResultWithRetry(client, gid) {
  try {
    await client.removeResult(gid);
  } catch {
    if (!(await sleepAbortable(150, closeAbort.signal)) || isClosing) return;
    await client.removeResult(gid).catch(() => {});
  }
}

function resetTaskList() {
  hideConnBanner();
  setPauseAllMode('idle');
  hasActiveWork = true;
  abortSpeedLimitSync();
  speedLimitActive = null;
  speedLimitSummary = '';
  renderSpeedLimitBtn();
  if (dom?.stat) setStatDisplay('connecting', () => t('popupConnecting'), false);
  taskNodes.clear();
  detailCache.resetAll();
  lastMessageKey = '';
  if (dom?.listFooter) {
    dom.listFooter.remove();
    dom.listFooter = null;
    footerCount = 0;
  }
  dom?.list.replaceChildren();
}

function onRuntimeMessage(msg, sender) {
  if (isClosing || speedLimitBusy || sender?.id !== ext.runtime.id) return;
  if (msg?.type !== 'globalSpeedLimitApplied') return;
  abortSpeedLimitSync();
  const dl = getSafeSpeedLimit(msg.maxDownloadLimit);
  const ul = getSafeSpeedLimit(msg.maxUploadLimit);
  speedLimitActive = Boolean(dl || ul);
  speedLimitSummary = speedLimitActive ? formatSpeedLimitSummary(dl, ul) : '';
  renderSpeedLimitBtn();
}

function onStorageChanged(changes, area) {
  if (isClosing || area !== 'local' || !hasConfigChanges(changes)) return;
  if (!currentCfg) {
    storageChangedDuringInit = true;
    return;
  }
  applyStorageChanges(currentCfg, changes);
  if (changes.pollIntervalMs) {
    pollIntervalMs = currentCfg.pollIntervalMs;
  }
  if (changes.rpcUrl || changes.rpcSecret) {
    abortInFlightPoll();
    abortModalFetch();
    if (dom?.proxyDlg?.open) dom.proxyDlg.close();
    rpc = new Aria2RPC(currentCfg.rpcUrl, currentCfg.rpcSecret);
    resetTaskList();
    triggerRefresh();
    syncSpeedLimitState(rpc);
  } else {
    if (changes.maxDownloadLimit || changes.maxUploadLimit) {
      syncSpeedLimitState(rpc, { force: true });
    }
    if (changes.pollIntervalMs && !isPolling) {
      scheduleNext();
    }
  }
}

async function requeueTask(ref, client, proxyRaw) {
  const options = buildAddOptions(proxyRaw);
  if (ref.retryOut) options.out = ref.retryOut;
  if (ref.retryDir) options.dir = ref.retryDir;
  const headers = await readTaskHeaders(ref.gid);
  if (headers.length) options.header = headers;
  const newGid = await client.addUri(ref.uris, options);
  if (headers.length) rememberTaskHeaders(newGid, headers).catch(() => {});
  armRetryGuard(ref, newGid);
  return newGid;
}

function appendToUriInput(text) {
  if (!text || !dom) return;
  const existing = dom.uriInput.value.replace(TRAILING_WS_RE, '');
  dom.uriInput.value = existing ? `${existing}\n${text}` : text;
}

function appendLeftover(links) {
  if (links.length) appendToUriInput(links.join('\n'));
}

async function addLink(url) {
  if (isClosing || !rpc) return false;
  if (refuseUnknownConfig()) return false;
  const clean = normalizeDownloadUrl(url);
  if (!clean) return false;
  if (!isSupportedDownloadUrl(clean)) {
    showToast(t('errUnsupportedUrl'), true);
    return false;
  }
  try {
    await rpc.addUri(clean, buildAddOptions());
    showToast(t('toastAdded'));
    triggerRefresh();
    return true;
  } catch (err) {
    showToast(t('toastAddFailed', getErrorMessage(err, t('errUnknown'))), true);
    return false;
  }
}

async function addLinks(candidates, { putLeftover = null } = {}) {
  if (isClosing || !rpc) return;
  if (refuseUnknownConfig()) return;
  const activeRpc = rpc;
  const accepted = [];
  const normalized = new Array(candidates.length);
  const supportedFlags = new Array(candidates.length);
  for (let i = 0; i < candidates.length; i++) {
    const uri = normalizeDownloadUrl(candidates[i]);
    normalized[i] = uri;
    const ok = isSupportedDownloadUrl(uri);
    supportedFlags[i] = ok;
    if (ok) accepted.push(uri);
  }
  if (!accepted.length) {
    showToast(t('errUnsupportedUrl'), true);
    return;
  }
  let gids = [];
  let failures = [];
  try {
    ({ gids, failures } = await activeRpc.addUriList(accepted, buildAddOptions()));
  } catch (err) {
    showToast(t('toastAddFailed', getErrorMessage(err, t('errUnknown'))), true);
    return;
  }
  if (!gids.length) {
    showToast(t('toastAddFailed', failures[0]?.error || t('errUnknown')), true);
    return;
  }
  const refusedCounts = new Map();
  for (let i = 0; i < failures.length; i++) {
    const u = failures[i].uri;
    refusedCounts.set(u, (refusedCounts.get(u) ?? 0) + 1);
  }
  const leftover = [];
  for (let i = 0; i < candidates.length; i++) {
    if (!supportedFlags[i]) {
      leftover.push(candidates[i]);
    } else {
      const rem = refusedCounts.get(normalized[i]) ?? 0;
      if (rem > 0) {
        refusedCounts.set(normalized[i], rem - 1);
        leftover.push(candidates[i]);
      }
    }
  }
  if (putLeftover) putLeftover(leftover);
  if (leftover.length) {
    showToast(t('toastAddedManyPartial',
      [String(gids.length), String(leftover.length), failures[0]?.error || t('errUnsupportedUrl')]), true);
  } else {
    showToast(t('toastAddedMany', String(gids.length)));
  }
  triggerRefresh();
}

async function submitUri() {
  if (isClosing || !rpc || !dom || dom.addBtn.disabled) return;
  const raw = dom.uriInput.value.trim();
  if (!raw) return;
  dom.addBtn.disabled = true;
  try {
    const candidates = splitLinks(raw);
    if (candidates.length > 1) {
      await addLinks(candidates, {
        putLeftover: (leftover) => {
          const unchanged = dom.uriInput.value.trim() === raw;
          if (!leftover.length) {
            if (unchanged) dom.uriInput.value = '';
            return;
          }
          if (unchanged) {
            dom.uriInput.value = leftover.join('\n');
            return;
          }
          appendToUriInput(leftover.join('\n'));
        }
      });
      return;
    }
    if (!candidates.length) return;
    if (await addLink(candidates[0]) && dom.uriInput.value.trim() === raw) dom.uriInput.value = '';
  } finally {
    if (!isClosing && dom) dom.addBtn.disabled = false;
  }
}

async function addTorrentFile(file, { silent = false, deferRefresh = false, client = rpc } = {}) {
  const fail = (message) => {
    if (!silent) showToast(message, true);
    return { ok: false, error: message };
  };
  if (isClosing || !client || !file) return { ok: false, error: '' };
  if (!TORRENT_EXT_RE.test(file.name || '') && file.type !== 'application/x-bittorrent') {
    return fail(t('errNotTorrent'));
  }
  if (file.size > MAX_TORRENT_BYTES) {
    return fail(t('errTorrentTooBig'));
  }
  if (refuseUnknownConfig()) return { ok: false, error: t('errConfigUnavailable') };
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (isClosing) return { ok: false, error: '' };
    if (bytes.length > MAX_TORRENT_BYTES) return fail(t('errTorrentTooBig'));
    await client.addTorrent(toBase64(bytes), [], buildAddOptions());
    if (!silent) showToast(t('toastTorrentAdded'));
    if (!deferRefresh) triggerRefresh();
    return { ok: true, error: '' };
  } catch (err) {
    return fail(t('toastAddFailed', getErrorMessage(err, t('errUnknown'))));
  }
}

async function addTorrentFiles(files) {
  const list = Array.from(files ?? []).filter(Boolean);
  if (!list.length || isUploadingTorrent || !rpc) return;
  if (refuseUnknownConfig()) return;
  const activeRpc = rpc;
  isUploadingTorrent = true;
  if (dom?.pickTorrentBtn) dom.pickTorrentBtn.disabled = true;
  try {
    if (list.length === 1) {
      await addTorrentFile(list[0], { client: activeRpc });
      return;
    }
    let added = 0;
    let firstError = '';
    for (const file of list) {
      if (isClosing) return;
      const result = await addTorrentFile(file, { silent: true, deferRefresh: true, client: activeRpc });
      if (result.ok) added++;
      else if (!firstError) firstError = result.error;
    }
    if (added > 0) triggerRefresh();
    const skipped = list.length - added;
    if (!skipped) {
      showToast(t('toastTorrentAddedMany', String(added)));
    } else {
      showToast(t('toastTorrentAddedManyPartial',
        [String(added), String(skipped), firstError || t('errUnknown')]), true);
    }
  } finally {
    isUploadingTorrent = false;
    if (!isClosing && dom?.pickTorrentBtn) dom.pickTorrentBtn.disabled = false;
  }
}

function hasTransferType(types, target) {
  if (!types) return false;
  if (typeof types.includes === 'function') return types.includes(target);
  if (typeof types.contains === 'function') return types.contains(target);
  for (let i = 0; i < types.length; i++) if (types[i] === target) return true;
  return false;
}

function dragHasFiles(e) {
  return hasTransferType(e.dataTransfer?.types, 'Files');
}

function dragHasLink(e) {
  const types = e.dataTransfer?.types;
  return hasTransferType(types, 'text/uri-list') || hasTransferType(types, 'text/plain');
}

function showDrop(on) {
  dom?.dropOverlay?.classList.toggle('show', on);
}

function getDroppedLinks(dataTransfer) {
  const read = (type) => {
    try {
      return dataTransfer?.getData(type) || '';
    } catch {
      return '';
    }
  };
  const seen = new Set();
  const links = [];
  for (const type of ['text/uri-list', 'text/plain']) {
    for (const raw of splitLinks(read(type))) {
      const candidate = normalizeDownloadUrl(raw);
      if (seen.has(candidate) || !isSupportedDownloadUrl(candidate)) continue;
      seen.add(candidate);
      links.push(candidate);
    }
  }
  return links;
}

function handleListKeydown(e) {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const target = e.target.closest('[data-act="proxy"]');
  if (!target) return;
  const card = target.closest('.task');
  const ref = card ? taskNodes.get(card.dataset.gid) : null;
  if (!ref || ref.proxyMode === 'none') return;
  e.preventDefault();
  openProxyModal(ref);
}

async function handleListClick(e) {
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

  if (!rpc || busyGids.has(ref.gid)) return;
  if (refuseUnknownConfig()) return;
  const activeRpc = rpc;
  setCardBusy(ref.gid, true);
  try {
    if (act === 'retry') {
      if (!ref.uris.length || ref.retriedGid) return;
      await requeueTask(ref, activeRpc, currentCfg?.globalProxy);
      showToast(t('toastRetried'));
    } else if (act === 'toggle') {
      if (ref.status === 'active' || ref.status === 'waiting') {
        await activeRpc.pause(ref.gid);
      } else if (ref.status === 'paused') {
        await activeRpc.unpause(ref.gid);
      }
    } else if (act === 'delete') {
      if (STOPPED_STATUSES.has(ref.status)) {
        await activeRpc.removeResult(ref.gid);
      } else {
        try {
          await activeRpc.remove(ref.gid);
          await removeResultWithRetry(activeRpc, ref.gid);
        } catch (removeErr) {
          try {
            await activeRpc.removeResult(ref.gid);
          } catch {
            throw removeErr;
          }
        }
      }
      // 仅在 Aria2 确认删除后才清除内存中的请求头，避免删除失败时破坏后续重试所需的 Cookie/Referer。
      forgetTaskHeaders(ref.gid).catch(() => {});
    }
    await triggerRefresh();
  } catch (err) {
    const key = act === 'delete' ? 'toastDeleteFailed' : (act === 'retry' ? 'toastRetryFailed' : 'toastActionFailed');
    showToast(t(key, getErrorMessage(err, t('errUnknown'))), true);
    triggerRefresh();
  } finally {
    setCardBusy(ref.gid, false);
  }
}

async function handlePauseAllClick() {
  if (isClosing || !rpc || !dom || dom.pauseAllBtn.disabled || pauseAllMode === 'idle') return;
  if (refuseUnknownConfig()) return;
  const mode = pauseAllMode;
  const activeRpc = rpc;
  dom.pauseAllBtn.disabled = true;
  try {
    if (mode === 'pause') await activeRpc.pauseAll();
    else await activeRpc.unpauseAll();
    showToast(t(mode === 'pause' ? 'toastPausedAll' : 'toastResumedAll'));
    await triggerRefresh();
  } catch (err) {
    showToast(t('toastActionFailed', getErrorMessage(err, t('errUnknown'))), true);
  } finally {
    if (!isClosing && dom) dom.pauseAllBtn.disabled = pauseAllMode === 'idle';
  }
}

async function handleSpeedLimitClick() {
  if (isClosing || !rpc || !dom?.speedLimitBtn || speedLimitBusy || dom.speedLimitBtn.disabled) return;
  if (refuseUnknownConfig()) return;
  const activeRpc = rpc;
  abortSpeedLimitSync();
  speedLimitBusy = true;
  dom.speedLimitBtn.disabled = true;
  try {
    const opts = await activeRpc.getGlobalOption(closeAbort.signal);
    if (isClosing || activeRpc !== rpc) return;
    const currentlyLimited = isSpeedLimitActive(opts);
    if (currentlyLimited) {
      await activeRpc.changeGlobalOption({
        'max-overall-download-limit': '0',
        'max-overall-upload-limit': '0'
      }, closeAbort.signal);
      if (isClosing || activeRpc !== rpc) return;
      speedLimitActive = false;
      speedLimitSummary = '';
      renderSpeedLimitBtn();
      showToast(t('toastSpeedLimitOff'));
    } else {
      const dl = getSafeSpeedLimit(currentCfg?.maxDownloadLimit);
      const ul = getSafeSpeedLimit(currentCfg?.maxUploadLimit);
      if (!dl && !ul) {
        speedLimitActive = false;
        speedLimitSummary = '';
        renderSpeedLimitBtn();
        showToast(t('toastSpeedLimitNotConfigured'), true);
        return;
      }
      await activeRpc.changeGlobalOption({
        'max-overall-download-limit': dl || '0',
        'max-overall-upload-limit': ul || '0'
      }, closeAbort.signal);
      if (isClosing || activeRpc !== rpc) return;
      speedLimitActive = true;
      speedLimitSummary = formatSpeedLimitSummary(dl, ul);
      renderSpeedLimitBtn();
      showToast(t('toastSpeedLimitOn', speedLimitSummary));
    }
  } catch (err) {
    if (isClosing || err?.name === 'AbortError') return;
    showToast(t('toastSpeedLimitFailed', getErrorMessage(err, t('errUnknown'))), true);
  } finally {
    speedLimitBusy = false;
    if (!isClosing && dom?.speedLimitBtn) dom.speedLimitBtn.disabled = false;
  }
}

async function handlePurgeClick() {
  if (isClosing || !rpc || !dom || dom.purgeBtn.disabled) return;
  if (refuseUnknownConfig()) return;
  const activeRpc = rpc;
  dom.purgeBtn.disabled = true;
  try {
    const { rows, truncated } = await activeRpc.listAllStopped(closeAbort.signal);
    if (isClosing) return;
    const gids = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if ((row?.status === 'complete' || row?.status === 'removed') && typeof row.gid === 'string' && row.gid) {
        gids.push(row.gid);
      }
    }
    if (!gids.length) {
      showToast(t('toastNothingToPurge'));
      return;
    }
    const { removed, failed } = await activeRpc.removeResults(gids, { signal: closeAbort.signal });
    if (isClosing) return;
    if (removed > 0) forgetTaskHeadersMany(gids).catch(() => {});
    if (!removed) {
      showToast(t('toastPurgeFailed', t('errUnknown')), true);
    } else if (failed) {
      showToast(t('toastPurgedPartial', [String(removed), String(failed)]), true);
    } else if (truncated) {
      showToast(t('toastPurgedTruncated', String(removed)), true);
    } else {
      showToast(t('toastPurged', String(removed)));
    }
    triggerRefresh();
  } catch (err) {
    if (isClosing || err?.name === 'AbortError') return;
    showToast(t('toastPurgeFailed', getErrorMessage(err, t('errUnknown'))), true);
  } finally {
    if (!isClosing && dom) dom.purgeBtn.disabled = false;
  }
}

async function saveTaskProxy() {
  if (isClosing || !editingTask || !dom || dom.proxySaveBtn.disabled) return;
  const check = validateProxy(dom.proxyInput.value);
  if (!check.ok) {
    dom.proxyErr.style.display = 'block';
    dom.proxyErr.textContent = t(check.errorKey);
    return;
  }
  dom.proxyErr.style.display = 'none';

  const { gid, mode: openedMode, loadedProxy } = editingTask;
  const liveRef = taskNodes.get(gid);
  const mode = liveRef ? liveRef.proxyMode : 'none';
  if (mode !== openedMode) {
    dom.proxyDlg.close();
    showToast(t('toastProxyTaskChanged'), true);
    return;
  }
  if (mode === 'none' || busyGids.has(gid)) {
    dom.proxyDlg.close();
    showToast(t('toastProxyNotEditable'), true);
    return;
  }

  if (mode === 'retry' && liveRef.retriedGid) {
    dom.proxyDlg.close();
    showToast(t('toastAlreadyRetried'), true);
    return;
  }

  if (mode === 'retry' && refuseUnknownConfig()) {
    dom.proxyDlg.close();
    return;
  }

  const proxyVal = check.value;
  if (mode === 'live' && loadedProxy !== null) {
    const before = proxyIdentity(loadedProxy);
    const after = proxyIdentity(proxyVal);
    if (before !== null && after !== null && before === after) {
      dom.proxyDlg.close();
      showToast(t('toastProxyUnchanged'));
      return;
    }
  }
  dom.proxyDlg.close();
  setCardBusy(gid, true);

  if (mode === 'retry') {
    const activeRpc = rpc;
    try {
      if (!activeRpc || !liveRef.uris?.length) throw new Error(t('toastProxyNotEditable'));
      await requeueTask(liveRef, activeRpc, proxyVal);
      showToast(proxyVal ? t('toastProxyRetried', proxyVal) : t('toastRetried'));
      triggerRefresh();
    } catch (err) {
      showToast(t('toastProxySaveFailed', getErrorMessage(err, t('errUnknown'))), true);
    } finally {
      setCardBusy(gid, false);
    }
    return;
  }

  try {
    const resp = await rejectAfterTimeout(
      ext.runtime.sendMessage({ type: 'applyTaskProxy', gid, proxy: proxyVal }),
      SEND_MESSAGE_TIMEOUT_MS,
      t('errTimeout'),
      closeAbort.signal
    );
    if (!resp?.ok) {
      throw new Error(resp?.error || t('errUnknown'));
    }
    if (resp.unconfirmed) {
      showToast(t('toastProxyUnconfirmed'), true);
    } else if (resp.resumed === false) {
      showToast(t('toastProxyAppliedNotResumed'), true);
    } else {
      showToast(proxyVal ? t('toastProxyApplied', proxyVal) : t('toastProxyCleared'));
    }
    triggerRefresh();
  } catch (err) {
    showToast(t('toastProxySaveFailed', getErrorMessage(err, t('errUnknown'))), true);
  } finally {
    setCardBusy(gid, false);
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  applyI18n();
  initLabels();
  dom = {
    stat: document.getElementById('globalStat'),
    list: document.getElementById('list'),
    toast: document.getElementById('toast'),
    connBanner: document.getElementById('connBanner'),
    uriInput: document.getElementById('uriInput'),
    addBtn: document.getElementById('addBtn'),
    pauseAllBtn: document.getElementById('pauseAllBtn'),
    dropOverlay: document.getElementById('dropOverlay'),
    speedLimitBtn: document.getElementById('speedLimitBtn'),
    purgeBtn: document.getElementById('purgeBtn'),
    openOptions: document.getElementById('openOptions'),
    proxyDlg: document.getElementById('proxyDialog'),
    proxyTaskName: document.getElementById('proxyTaskName'),
    proxyInput: document.getElementById('taskProxyInput'),
    proxyErr: document.getElementById('proxyDlgErr'),
    proxyHint: document.getElementById('proxyDlgHint'),
    proxyCancelBtn: document.getElementById('proxyCancelBtn'),
    proxySaveBtn: document.getElementById('proxySaveBtn'),
    pickTorrentBtn: document.getElementById('pickTorrentBtn'),
    torrentFileInput: document.getElementById('torrentFileInput')
  };

  const setBootControlsDisabled = (disabled) => {
    dom.addBtn.disabled = disabled;
    dom.purgeBtn.disabled = disabled;
    dom.uriInput.disabled = disabled;
    if (dom.speedLimitBtn) dom.speedLimitBtn.disabled = disabled;
    if (dom.pickTorrentBtn) dom.pickTorrentBtn.disabled = disabled;
  };
  setBootControlsDisabled(true);

  ext.storage.onChanged.addListener(onStorageChanged);
  ext.runtime?.onMessage?.addListener?.(onRuntimeMessage);
  let loadedCfg = null;
  for (let attempt = 0; attempt < 3 && !isClosing; attempt++) {
    storageChangedDuringInit = false;
    const read = await readConfigBounded();
    loadedCfg = read.cfg;
    if (loadedCfg) {
      if (!storageChangedDuringInit) break;
      continue;
    }
    if (read.timedOut) break;
  }
  storageChangedDuringInit = false;
  configKnown = Boolean(loadedCfg);
  if (!loadedCfg) loadedCfg = { ...DEFAULT_CONFIG };
  if (isClosing) return;
  currentCfg = loadedCfg;
  pollIntervalMs = currentCfg.pollIntervalMs;
  rpc = new Aria2RPC(currentCfg.rpcUrl, currentCfg.rpcSecret);

  setBootControlsDisabled(false);
  renderSpeedLimitBtn();

  dom.list.addEventListener('keydown', handleListKeydown);
  dom.list.addEventListener('click', handleListClick);
  dom.pauseAllBtn.addEventListener('click', handlePauseAllClick);
  dom.speedLimitBtn?.addEventListener('click', handleSpeedLimitClick);
  dom.purgeBtn.addEventListener('click', handlePurgeClick);
  dom.openOptions.addEventListener('click', () => {
    Promise.resolve(ext.runtime.openOptionsPage()).catch(() => {});
  });

  dom.addBtn.addEventListener('click', submitUri);
  dom.uriInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    submitUri();
  });

  // 打开弹窗后直接按 Ctrl+V / Cmd+V（焦点不在输入框且未打开模态框时），自动将剪贴板链接填入输入框并聚焦。
  document.addEventListener('paste', (e) => {
    if (isClosing || dom.uriInput.disabled || dom.proxyDlg?.open) return;
    const tag = String(e.target?.tagName ?? '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    const text = e.clipboardData?.getData?.('text/plain') || '';
    if (!text.trim()) return;
    e.preventDefault();
    appendToUriInput(text.trim());
    dom.uriInput.focus?.();
  });

  document.addEventListener('dragover', (e) => {
    if (isClosing || !rpc || dom.proxyDlg?.open || (!dragHasFiles(e) && !dragHasLink(e))) return;
    e.preventDefault();
    showDrop(true);
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) showDrop(false);
  });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    showDrop(false);
    if (isClosing || !rpc || dom.proxyDlg?.open) return;
    if (dragHasFiles(e)) {
      const files = e.dataTransfer?.files;
      if (files?.length) addTorrentFiles(files);
      return;
    }
    const links = getDroppedLinks(e.dataTransfer);
    if (links.length === 1) addLink(links[0]);
    else if (links.length > 1) addLinks(links, { putLeftover: appendLeftover });
  });
  document.addEventListener('dragend', () => showDrop(false));

  dom.pickTorrentBtn.addEventListener('click', () => {
    if (isClosing || dom.pickTorrentBtn.disabled) return;
    dom.torrentFileInput.click();
  });
  dom.torrentFileInput.addEventListener('change', () => {
    const files = dom.torrentFileInput.files;
    if (files?.length) addTorrentFiles(files);
    dom.torrentFileInput.value = '';
  });

  dom.connBanner.addEventListener('click', () => triggerRefresh());
  dom.connBanner.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    triggerRefresh();
  });

  dom.proxyDlg.addEventListener('close', () => {
    abortModalFetch();
    editingTask = null;
  });
  dom.proxyCancelBtn.addEventListener('click', () => {
    dom.proxyDlg.close();
  });
  dom.proxyInput.addEventListener('input', () => {
    if (dom.proxyErr.style.display === 'block') {
      dom.proxyErr.style.display = 'none';
    }
    syncRetryProxyLabels();
  });
  dom.proxySaveBtn.addEventListener('click', saveTaskProxy);
  dom.proxyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) saveTaskProxy();
  });

  refreshOnce();
  syncSpeedLimitState(rpc);
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    needImmediateRefresh = false;
    clearTimeout(pollTimer);
    abortInFlightPoll();
    flushRefreshWaiters();
  } else {
    triggerRefresh();
  }
});

window.addEventListener('pagehide', () => {
  isClosing = true;
  closeAbort.abort();
  needImmediateRefresh = false;
  clearTimeout(pollTimer);
  clearTimeout(toastTimer);
  abortInFlightPoll();
  abortModalFetch();
  abortSpeedLimitSync();
  flushRefreshWaiters();
  try {
    ext.storage.onChanged.removeListener(onStorageChanged);
  } catch {}
  try {
    ext.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
  } catch {}
});
