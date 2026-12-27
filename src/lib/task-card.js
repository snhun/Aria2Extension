/**
 * @file src/lib/task-card.js
 * @description 弹窗任务卡片的增量 DOM 视图组件（Incremental Task Card View）。
 *
 * 【第一性原理】
 * 弹窗每 1.5 秒轮询一次 Aria2 状态，若每次都重建卡片 DOM，不仅会引发高频重排，
 * 更会导致键盘焦点丢失、悬停提示闪烁与读屏器反复播报。
 *
 * 本模块将“卡片 DOM 结构 + 上次写入的记忆快照”封装在 `ref` 对象中：
 * - `createTaskNode(gid, labels)`：一次构建整张卡片与全部子元素引用；
 * - `updateTaskNode(ref, task, labels)`：逐字段比对记忆键，仅在值真正变化时触碰 DOM，
 *   并在无变化时保持零 DOM 写入与零多余数组分配；
 * - `applyCardBusy` / `armRetryGuard`：统一管理卡片并发忙锁与一次性防重重试守卫。
 */

import { t } from './i18n.js';
import { fileEntryName } from './names.js';
import {
  asString,
  describeFailure,
  formatBytes,
  formatEta,
  getTaskName,
  isPlaceholderName,
  isSeeding,
  taskNameSignature
} from './task-model.js';

const EDITABLE_STATUSES = new Set(['active', 'waiting', 'paused']);
const EMPTY_URIS = Object.freeze([]);
const SVG_NS = 'http://www.w3.org/2000/svg';

function createSvgIcon(paths, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  if (className) svg.setAttribute('class', className);
  for (const spec of paths) {
    const el = document.createElementNS(SVG_NS, 'path');
    el.setAttribute('d', spec.d);
    el.setAttribute('fill', spec.fill ?? 'none');
    el.setAttribute('stroke', 'currentColor');
    el.setAttribute('stroke-width', spec.sw ?? '1.5');
    el.setAttribute('stroke-linecap', 'round');
    el.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(el);
  }
  return svg;
}

const ICON_PAUSE = [{ d: 'M5.5 3.5v9M10.5 3.5v9', sw: '1.8' }];
const ICON_RESUME = [{ d: 'M5 3.2l7.5 4.8L5 12.8z', fill: 'currentColor', sw: '1.1' }];
const ICON_RETRY = [{ d: 'M13 8a5 5 0 1 1-1.4-3.5M13 2.5v2.8h-2.8' }];
const ICON_DELETE = [{ d: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M6.8 7v3.8M9.2 7v3.8' }];

/** 切换单张卡片操作按钮的禁用状态（防并发操作竞态）。 */
export function applyCardBusy(ref, busy) {
  ref.toggleBtn.disabled = busy;
  ref.retryBtn.disabled = busy;
  ref.delBtn.disabled = busy;
}

/** 挂起一次性重试守卫，防止在失败记录消失前被用户双击入队两份。 */
export function armRetryGuard(ref, newGid) {
  ref.retriedGid = newGid;
  ref.retriedSeen = 0;
  ref.canRetry = false;
  ref.retryBtn.style.display = 'none';
}

function setButtonLabel(btn, label, name) {
  if (!btn || !label) return;
  const full = t('taskActionLabel', [label, name]);
  btn.setAttribute('aria-label', full);
  btn.title = full;
}

/** 为卡片动作按钮附上具体任务名（`aria-label` + `title`），避免多卡场景下无障碍名称撞车。 */
function applyActionLabels(ref, labels, { nameChanged = true, toggleChanged = true } = {}) {
  const name = ref.name || ref.gid;
  if ((nameChanged || toggleChanged) && ref.toggleBtn.style.display !== 'none') {
    setButtonLabel(ref.toggleBtn, ref.toggleLabel, name);
  }
  if (nameChanged) {
    setButtonLabel(ref.retryBtn, labels.btnRetry, name);
    setButtonLabel(ref.delBtn, labels.btnDelete, name);
  }
}

/** 创建一张新的任务卡片 DOM 及其记忆化状态引用对象。 */
export function createTaskNode(gid, labels) {
  const card = document.createElement('div');
  card.className = 'task';
  card.dataset.gid = gid;
  card.setAttribute('role', 'group');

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

  const hintEl = document.createElement('div');
  hintEl.className = 'hint';
  hintEl.style.display = 'none';

  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  const fillEl = document.createElement('div');
  fillEl.className = 'fill';
  bar.append(fillEl);

  const actions = document.createElement('div');
  actions.className = 'actions';

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'icon';
  toggleBtn.dataset.act = 'toggle';
  toggleBtn.append(createSvgIcon(ICON_PAUSE, 'icon-pause'), createSvgIcon(ICON_RESUME, 'icon-resume'));
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'icon';
  retryBtn.dataset.act = 'retry';
  retryBtn.appendChild(createSvgIcon(ICON_RETRY));
  retryBtn.style.display = 'none';
  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'icon danger';
  delBtn.dataset.act = 'delete';
  delBtn.appendChild(createSvgIcon(ICON_DELETE));

  actions.append(toggleBtn, retryBtn, delBtn);
  card.append(head, meta, hintEl, bar, actions);

  return {
    gid, card, nameEl, badgeEl, sizeEl, speedEl, hintEl, fillEl, barEl: bar, toggleBtn, retryBtn, delBtn,
    status: null, toggleLabel: '', name: '', nameSig: null,
    rawTotal: null, rawDone: null, rawSpeed: null,
    sizeText: '', sizeTitle: '', speedText: '', speedTitle: '', scaleStr: '0.0000', progressValue: '',
    errorMessage: '', seeding: false, retryBlocked: '', description: '',
    uris: EMPTY_URIS, rawUrisRef: null, rawMagnet: '', retryOut: '', retryDir: '', canRetry: false, proxyMode: 'none',
    retriedGid: '', retriedSeen: 0
  };
}

/** 增量更新单张任务卡 DOM：每项写入均以记忆键守卫，无变化时零 DOM 写操作。 */
export function updateTaskNode(ref, task, labels, detail = null, outSuppressed = false) {
  const detailFiles = Array.isArray(detail?.files) ? detail.files : null;
  const nameSig = taskNameSignature(task, detailFiles ? detail : null);
  const name = nameSig === ref.nameSig ? ref.name : getTaskName(task, detailFiles ? detail : null);
  ref.nameSig = nameSig;
  const status = asString(task.status);

  const files = detailFiles ?? (Array.isArray(task.files) ? task.files : []);
  const rawFileCount = detailFiles ? detail.fileCount : task.fileCount;
  const fileCount = Number.isInteger(rawFileCount) ? rawFileCount : files.length;
  const magnetUri = asString(detailFiles ? detail.magnet : task.magnet);
  const suppressOut = Boolean(outSuppressed || task.outSuppressed);
  const singleFile = fileCount === 1;
  const rawUris = status === 'error' && !magnetUri && singleFile && Array.isArray(files[0]?.uris)
    ? files[0].uris
    : null;
  let uris;
  if (status !== 'error') {
    uris = EMPTY_URIS;
  } else if (magnetUri) {
    uris = ref.rawMagnet === magnetUri && ref.rawUrisRef === null ? ref.uris : [magnetUri];
  } else if (rawUris) {
    uris = ref.rawUrisRef === rawUris && ref.rawMagnet === ''
      ? ref.uris
      : rawUris.map((entry) => asString(entry?.uri)).filter(Boolean);
  } else {
    uris = EMPTY_URIS;
  }
  ref.rawUrisRef = rawUris;
  ref.rawMagnet = status === 'error' ? magnetUri : '';
  ref.uris = uris;
  const canRetry = uris.length > 0;
  const retryBlockedReason = status !== 'error' || canRetry
    ? ''
    : (fileCount > 1 ? 'retryUnavailableMultiFile' : 'retryUnavailableNoSource');

  const proxyMode = EDITABLE_STATUSES.has(status) ? 'live' : (canRetry ? 'retry' : 'none');
  const modeChanged = ref.proxyMode !== proxyMode;
  ref.proxyMode = proxyMode;
  if (canRetry) {
    const retryBase = fileEntryName(files[0]);
    ref.retryOut = retryBase && !isPlaceholderName(retryBase) && !suppressOut ? retryBase : '';
    ref.retryDir = asString(task.dir).trim();
  } else if (ref.retryOut || ref.retryDir) {
    ref.retryOut = '';
    ref.retryDir = '';
  }

  const showRetry = canRetry && !ref.retriedGid;
  if (ref.canRetry !== showRetry) {
    ref.canRetry = showRetry;
    ref.retryBtn.style.display = showRetry ? '' : 'none';
  }
  ref.retryBlocked = retryBlockedReason;

  const isEditable = proxyMode !== 'none';
  const nameChanged = ref.name !== name;
  const statusChanged = ref.status !== status;

  if (nameChanged) {
    ref.name = name;
    ref.nameEl.textContent = name;
    ref.card.setAttribute('aria-label', name);
    ref.barEl.setAttribute('aria-label', name);
  }
  if (nameChanged || modeChanged) {
    ref.nameEl.title = isEditable
      ? t(proxyMode === 'retry' ? 'taskProxyRetryTooltip' : 'taskProxyTooltip', name)
      : name;
  }
  if (modeChanged) {
    ref.nameEl.className = isEditable ? 'name editable' : 'name';
    if (isEditable) {
      ref.nameEl.dataset.act = 'proxy';
      ref.nameEl.tabIndex = 0;
      ref.nameEl.setAttribute('role', 'button');
    } else {
      delete ref.nameEl.dataset.act;
      ref.nameEl.removeAttribute('tabindex');
      ref.nameEl.removeAttribute('role');
    }
  }

  const seeding = isSeeding(task, status);
  const seedingChanged = ref.seeding !== seeding;
  if (statusChanged || seedingChanged) {
    ref.seeding = seeding;
    ref.status = status;
    ref.retriedGid = '';
    ref.retriedSeen = 0;
    const badgeKey = seeding ? 'seeding' : status;
    ref.badgeEl.className = `badge ${badgeKey}`;
    ref.badgeEl.textContent = seeding
      ? labels.statusText.seeding
      : (labels.statusText[status] || labels.statusText.unknown);
    ref.fillEl.className = `fill ${badgeKey}`;
  }

  let toggleChanged = false;
  if (statusChanged) {
    const nextToggleLabel = (status === 'active' || status === 'waiting')
      ? labels.btnPause
      : (status === 'paused' ? labels.btnResume : '');
    toggleChanged = ref.toggleLabel !== nextToggleLabel;
    ref.toggleLabel = nextToggleLabel;
    if (nextToggleLabel) {
      ref.toggleBtn.style.display = '';
      ref.toggleBtn.classList.toggle('is-resume', status === 'paused');
    } else {
      ref.toggleBtn.style.display = 'none';
      ref.toggleBtn.classList.remove('is-resume');
    }
  }

  if (nameChanged || toggleChanged) {
    applyActionLabels(ref, labels, { nameChanged, toggleChanged });
  }

  const errorMessage = status === 'error' ? describeFailure(task) : '';
  const rawTotal = String(task.totalLength ?? '0');
  const rawDone = String(task.completedLength ?? '0');
  const progressChanged = statusChanged || ref.rawTotal !== rawTotal || ref.rawDone !== rawDone || ref.errorMessage !== errorMessage;
  if (progressChanged) {
    ref.errorMessage = errorMessage;
    ref.rawTotal = rawTotal;
    ref.rawDone = rawDone;
    const totalNum = Number(rawTotal);
    const doneNum = Number(rawDone);
    const total = Number.isFinite(totalNum) && totalNum > 0 ? totalNum : 0;
    const done = Number.isFinite(doneNum) && doneNum > 0 ? doneNum : 0;
    const pct = total > 0
      ? Math.max(0, Math.min(100, (done / total) * 100))
      : (status === 'complete' ? 100 : 0);
    const pctStr = pct.toFixed(1);

    const sizeText = errorMessage
      ? errorMessage
      : (total > 0
        ? `${formatBytes(done)} / ${formatBytes(total)} (${pctStr}%)`
        : (done > 0 ? formatBytes(done) : '0 B'));
    if (ref.sizeText !== sizeText) {
      ref.sizeText = sizeText;
      ref.sizeEl.textContent = sizeText;
    }

    const scaleStr = (pct / 100).toFixed(4);
    if (ref.scaleStr !== scaleStr) {
      ref.scaleStr = scaleStr;
      ref.fillEl.style.transform = `scaleX(${scaleStr})`;
    }
    const progressValue = String(Math.round(pct));
    if (ref.progressValue !== progressValue) {
      ref.progressValue = progressValue;
      ref.barEl.setAttribute('aria-valuenow', progressValue);
    }
  }

  const sizeTitle = ref.retryBlocked ? t(ref.retryBlocked) : errorMessage;
  if (ref.sizeTitle !== sizeTitle) {
    ref.sizeTitle = sizeTitle;
    ref.sizeEl.title = sizeTitle;
  }
  const description = ref.retryBlocked ? t(ref.retryBlocked) : '';
  if (ref.description !== description) {
    ref.description = description;
    if (description) {
      ref.card.setAttribute('aria-description', description);
      ref.hintEl.textContent = description;
      ref.hintEl.style.display = '';
    } else {
      ref.card.removeAttribute('aria-description');
      ref.hintEl.textContent = '';
      ref.hintEl.style.display = 'none';
    }
  }

  const rawSpeed = status !== 'active'
    ? ''
    : (seeding ? `up:${String(task.uploadSpeed ?? '0')}` : String(task.downloadSpeed ?? '0'));
  const speedChanged = ref.rawSpeed !== rawSpeed;
  if (speedChanged) {
    ref.rawSpeed = rawSpeed;
    let speedText = '';
    if (rawSpeed.startsWith('up:')) {
      const up = rawSpeed.slice(3);
      speedText = up && up !== '0' ? `↑ ${formatBytes(up)}/s` : '';
    } else if (rawSpeed) {
      speedText = `↓ ${formatBytes(rawSpeed)}/s`;
    }
    if (ref.speedText !== speedText) {
      ref.speedText = speedText;
      ref.speedEl.textContent = speedText;
    }
  }

  // 悬停速率显示预计剩余时间（ETA），仅在进度/速率/状态实际变化时重算并按需写入 title。
  if (statusChanged || seedingChanged || progressChanged || speedChanged) {
    const eta = status === 'active' && !seeding
      ? formatEta(rawTotal, rawDone, task.downloadSpeed)
      : '';
    const speedTitle = eta ? `ETA ${eta}` : '';
    if (ref.speedTitle !== speedTitle) {
      ref.speedTitle = speedTitle;
      ref.speedEl.title = speedTitle;
    }
  }
}
