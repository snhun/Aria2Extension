import {
  ext,
  readConfig,
  DEFAULT_CONFIG,
  getSafeProxy,
  validateProxy,
  proxyIdentity,
  parseHttpUrl,
  isSupportedDownloadUrl,
  hasConfigChanges,
  applyStorageChanges,
  getErrorMessage
} from './lib/ext.js';
import { t, applyI18n } from './lib/i18n.js';
import { forgetTaskHeaders, readTaskHeaders, rememberTaskHeaders } from './lib/headers.js';
import { fileEntryName } from './lib/names.js';
import { Aria2RPC } from './lib/rpc.js';

const BYTE_UNITS = ['KB', 'MB', 'GB', 'TB'];
// How long a toast stays: short for a confirmation, long for a reason.
const TOAST_OK_MS = 2800;
const TOAST_ERROR_MS = 8000;
// Ceiling for the polling backoff. At the default 1500ms interval the failure
// path tops out at 1500*8 = 12s, so the real cap is min(15s, base*8).
const MAX_POLL_BACKOFF_MS = 15000;
const EDITABLE_STATUSES = new Set(['active', 'waiting', 'paused']);
// How many polls a re-queued gid may be missing before the retry guard lifts.
// Enough to cover a double-click, short enough that a card never stays stuck.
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
// A status we do not recognise must still render a translated label rather than
// leaking aria2's raw token ("seeding") into the badge.
const UNKNOWN_STATUS_KEY = 'statusUnknown';

/**
 * aria2 reports a torrent that finished downloading and is now seeding as
 * `status: "active"` with the length complete and upload traffic flowing. Without
 * this the card said "Downloading · 4.8 MB / 4.8 MB (100%) · ↓ 0 B/s", which
 * reads as a stalled download and hides the fact that the task is seeding.
 */
function isSeeding(task, status) {
  if (status !== 'active' || !task.bittorrent) return false;
  const total = Number(task.totalLength);
  const done = Number(task.completedLength);
  if (!Number.isFinite(total) || total <= 0 || done < total) return false;
  // `seeder` is aria2's own answer ("true if the local endpoint is a seeder"),
  // so prefer it when present.
  const seeder = text(task.seeder);
  if (seeder === 'true') return true;
  if (seeder === 'false') return false;
  // No `seeder` key (older daemon). The download is provably finished here — a
  // torrent at 100% that is still `active` is seeding, whether or not anyone is
  // currently leeching from us. Requiring `uploadSpeed > 0` made the badge flap
  // between "Seeding" and "Downloading" on every poll where the rate hit zero,
  // which is the normal state of a torrent nobody is pulling from.
  return true;
}

const taskNodes = new Map();
const busyGids = new Set();
/**
 * Per-gid `files` detail, fetched on demand.
 *
 * The dashboard poll no longer asks for `files` (aria2 re-serialises every file
 * of every task on each poll, and only `files[0]` is ever read — a 5,000-file
 * torrent was ~450 KB per poll). The detail is fetched in one extra batched
 * request, and only when a card actually needs it:
 *
 *   * `error` tasks — retry needs `files[0].uris` and `files[0].path`;
 *   * tasks whose name is still unknown (no torrent name, no usable path).
 *
 * Bounded by the number of rendered cards, and dropped when a card goes away.
 */
const fileDetails = new Map();
/**
 * Gids whose cached `files` answer is known to be out of date (a status
 * transition happened) but has not been replaced yet.
 *
 * The cache entry is *kept* while the new answer is in flight: the poll renders
 * before the detail request returns, and a card that loses its name — or, for a
 * task that just failed, shows a false "no recoverable source" explanation and
 * loses its Retry button — for a whole poll interval is worse than a name that
 * is one round trip stale. `needDetail` consults this set, so the re-read happens
 * in the same poll that observed the transition.
 */
const detailStale = new Set();
/** gid -> the poll from which a spent per-gid budget may be tried again. */
const detailRetryAt = new Map();
// How many times a gid's detail has been requested without success. A gid that
// aria2 keeps failing to describe (or that vanishes between the poll and the
// detail call) would otherwise sit at the front of the queue on every poll and
// starve the cards behind it.
const detailAttempts = new Map();
const MAX_DETAIL_ATTEMPTS = 3;
// How many polls to wait before trying a gid whose per-gid budget ran out.
const DETAIL_LOW_RATE_POLLS = 8;
let labels = null;

let rpc = null;
let currentCfg = null;
let pollIntervalMs = 1500;
let pollTimer = null;
let toastTimer = null;
let pollAbort = null;
let modalAbort = null;
let isPolling = false;
let isClosing = false;
let needImmediateRefresh = false;
let hasRunningTasks = true;
/** True while something is actually downloading or queued — the poll-rate input. */
let hasActiveWork = true;
let consecutiveFails = 0;
let editingTask = null;
let lastMessageKey = '';
let lastStatKey = '';
let lastStatOffline = null;
let storageChangedDuringInit = false;
// False while `currentCfg` is a substitute for a config that could not be read.
let configKnown = true;
let pauseAllMode = '';
let dom = null;
/**
 * Resolvers waiting for the next completed poll (see triggerRefresh).
 *
 * A plain array rather than a promise chain so a caller can never be left
 * hanging: every exit path of refreshOnce() drains it in `finally`.
 */
let refreshWaiters = null;

/** Settle every pending triggerRefresh() awaiter. */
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

/**
 * Show a transient message.
 *
 * Order matters for `#toast`, which is a `role="status"` live region: a screen
 * reader only announces content that *changes while the region is in the
 * accessibility tree*. Writing `textContent` first and revealing the node after
 * means the text is inserted while `display:none`, so nothing is announced and
 * every toast is silent for assistive technology. Reveal, then write.
 */
function showToast(msg, isErr = false) {
  if (isClosing || !dom) return;
  dom.toast.className = isErr ? 'err' : '';
  dom.toast.style.display = 'block';
  dom.toast.textContent = msg;
  clearTimeout(toastTimer);
  // An error carries the reason a user has to act on (aria2's own message for a
  // refused link, which file of a drop was not a torrent). 2.8s is enough to
  // register "added" but not to read a sentence, and nothing else on the page
  // keeps that text, so errors stay up much longer.
  toastTimer = setTimeout(() => { dom.toast.style.display = 'none'; }, isErr ? TOAST_ERROR_MS : TOAST_OK_MS);
}

/** Aria2 sends numbers as strings; anything unexpected becomes an empty string. */
function text(value) {
  return typeof value === 'string' ? value : '';
}

function formatBytes(bytes) {
  const raw = Number(bytes);
  const n = Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (n < 1024) return `${Math.round(n)} B`;
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  // Round *before* the unit is final. Picking the unit from the raw value and
  // then rounding to one decimal printed "1024.0 KB" for anything in
  // [1048570, 1048576) instead of "1.0 MB" — a value that reads as a bug to
  // anyone looking at a download that is exactly 1 MiB minus a few bytes.
  // Promoting on the rounded value keeps every printed number below 1024.
  let rounded = Number(v.toFixed(1));
  if (rounded >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
    rounded = Number(v.toFixed(1));
  }
  return `${rounded.toFixed(1)} ${BYTE_UNITS[i]}`;
}

function magnetDisplayName(uri) {
  if (!/^magnet:/i.test(uri)) return '';
  try {
    return new URL(uri).searchParams.get('dn')?.trim() || '';
  } catch {
    return '';
  }
}

/**
 * While a magnet's metadata is still downloading, aria2 names the pending file
 * `<download-dir>/[METADATA]<dn or infohash>` (bittorrent_helper.cc builds that
 * name from the magnet's `dn` parameter). The placeholder therefore sits in the
 * file *name*, never at the start of the full path — testing the whole path
 * always failed and leaked "[METADATA]…" into the task title.
 */
const METADATA_PREFIX = '[METADATA]';
const isPlaceholderName = (name) => name.startsWith(METADATA_PREFIX);
const stripPlaceholderName = (name) => (isPlaceholderName(name) ? name.slice(METADATA_PREFIX.length).trim() : name);

function getTaskName(task) {
  // Every field below comes from the RPC peer, so never trust its type: an
  // unexpected shape must degrade the label, not blow up the whole list.
  const btName = text(task.bittorrent?.info?.name).trim();
  if (btName && !isPlaceholderName(btName)) return btName;

  const file = task.files?.[0];
  const fileBase = fileEntryName(file);
  const rawUri = text(file?.uris?.[0]?.uri);

  if (fileBase && !isPlaceholderName(fileBase)) return fileBase;

  const dn = magnetDisplayName(rawUri);
  if (dn) return dn;

  // Only the placeholder is left: its remainder (the magnet display name, or
  // the infohash) still beats showing a literal "[METADATA]…" label.
  const stripped = stripPlaceholderName(btName) || stripPlaceholderName(fileBase);
  if (stripped) return stripped;

  // Nothing named the task: fall back to the host, which at least tells the user
  // where the download is coming from, and only then to the opaque gid.
  const host = parseHttpUrl(rawUri)?.hostname;
  if (host) return host;

  return typeof task.gid === 'string' ? task.gid : String(task.gid ?? '');
}

// How many gids one detail request may cover.
//
// `tellActive` has no offset/num, so the row count is not bounded by the popup's
// own page sizes: 20 stopped, up to 40 waiting (the head and tail windows in
// `fetchDashboard()` can each return 20 and are deduped) plus *every* active task.
// The cap therefore only has to be big enough not to starve the tail of a busy
// list, and 96 covers a realistic queue. A gid whose answer is unusable drops out
// of `needDetail` once its budget is spent, so the tail is reached on a later
// poll; while it is still wanted it only delays the name and the Retry button of
// exactly the cards a busy queue pushes last. Bounding the multicall still
// matters: one request/poll. (The torrent cap below is the one place where
// starvation could be permanent, which is why it rotates.)
const DETAIL_BATCH_SIZE = 96;
// How many *torrents* may be asked for in one poll. Every other detail answer is a
// single file entry; a torrent's is its whole file set, so a handful of them can
// turn one request into several megabytes.
const MAX_TORRENT_DETAILS_PER_POLL = 4;
// When the detail request itself keeps failing (transport error, timeout) no gid
// is charged — the failure says nothing about any of them — so it used to be
// re-issued on *every* poll for ever: with four torrents in the batch that was
// ~9 MB per poll, ~3.9 GiB/h, and the cards never got their Retry button. The
// request is therefore backed off like any other failure: 1, 2, 4 then 8 polls
// between attempts, reset by the first success.
let detailFailStreak = 0;
let detailRetryAtPoll = 0;
let pollSeq = 0;
/** The torrent gids the previous poll asked for; see the rotation note below. */
let lastAskedTorrents = new Set();

/**
 * Reduce a `files` answer to the parts the card actually reads.
 *
 * `tellStatus` returns the *whole* file list, and a multi-file torrent can carry
 * thousands of entries (the project's own figure: ~450 KB for 5,000 files). The
 * poll deliberately stopped requesting it; keeping the full answer here would
 * put the same payload back into a cache that lives as long as the popup, which
 * for a few failed torrents reached several MB.
 *
 * The card needs only: the first entry (name, path, uris — for the title and for
 * Retry), the total file count (to decide whether a multi-file torrent can be
 * retried at all), and `bittorrent.info.name`. Every entry's `uris` is kept only
 * when it could be a magnet, because a magnet URI describes the whole torrent and
 * is the one case where a multi-file task is retryable.
 *
 * Returns `null` when the answer cannot name a task or build a retry.
 */
function compactDetail(detail) {
  const files = detail?.files;
  if (!Array.isArray(files) || !files.length || !files[0] || typeof files[0] !== 'object') return null;
  const first = files[0];
  const firstUris = Array.isArray(first.uris)
    ? first.uris.map((entry) => ({ uri: text(entry?.uri) })).filter((entry) => entry.uri)
    : [];
  // A magnet anywhere in the set makes the whole task retryable, so the search
  // happens once here rather than on every render pass.
  let magnet = firstUris.find((entry) => /^magnet:/i.test(entry.uri))?.uri ?? '';
  if (!magnet) {
    for (let i = 1; i < files.length && !magnet; i++) {
      const uris = Array.isArray(files[i]?.uris) ? files[i].uris : [];
      magnet = uris.map((entry) => text(entry?.uri)).find((uri) => /^magnet:/i.test(uri)) ?? '';
    }
  }
  return {
    // A one-element array keeps every existing `task.files[0]` read working while
    // `fileCount` carries the real total for the multi-file retry decision.
    files: [{ path: text(first.path), uris: firstUris }],
    fileCount: files.length,
    magnet
  };
}

/** A cached detail that can actually name a task / build a retry. */
function isUsableDetail(detail) {
  return Boolean(detail && Array.isArray(detail.files) && detail.files.length);
}

/**
 * True when `getTaskName()` could only produce a placeholder.
 *
 * That is the case where the card needs the `files` detail: the poll does not
 * carry it, so without it a plain HTTP/FTP download has no name at all and the
 * label degrades to the host or the opaque gid. A torrent is named by
 * `bittorrent.info.name`, which the poll does carry, so it never needs a fetch.
 */
function isFallbackName(task) {
  const btName = text(task.bittorrent?.info?.name).trim();
  if (btName && !isPlaceholderName(btName)) return false;
  const file = task.files?.[0];
  const fileBase = fileEntryName(file);
  if (fileBase && !isPlaceholderName(fileBase)) return false;
  if (magnetDisplayName(text(file?.uris?.[0]?.uri))) return false;
  // A stripped placeholder still names the task ("[METADATA]xyz" -> "xyz").
  return !stripPlaceholderName(btName) && !stripPlaceholderName(fileBase);
}

/** Cheap fingerprint of every task field `getTaskName` depends on. */
function taskNameSignature(task) {
  const file = task.files?.[0];
  return `${text(task.bittorrent?.info?.name)}\u0000${text(file?.path)}\u0000${text(file?.uris?.[0]?.uri)}`;
}

function abortModalFetch() {
  if (modalAbort) {
    modalAbort.abort();
    modalAbort = null;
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

function applyCardBusy(ref, busy) {
  ref.toggleBtn.disabled = busy;
  ref.retryBtn.disabled = busy;
  ref.delBtn.disabled = busy;
}

/**
 * Arm the one-shot retry guard after a re-queue, so a second click cannot queue
 * the same download twice.
 *
 * Both re-queue paths (the Retry button and the proxy dialog's retry branch) used
 * to write these four lines themselves; a miss in either one would have left a
 * visible Retry button that silently did nothing, or an armed guard with a visible
 * button. `addUri()` either answers with the real gid — after reconciling a lost
 * reply against it — or throws, so there is no "gid we do not know" case left to
 * invent a sentinel for.
 */
function armRetryGuard(ref, newGid) {
  ref.retriedGid = newGid;
  ref.retriedSeen = 0;
  ref.canRetry = false;
  ref.retryBtn.style.display = 'none';
}

/**
 * Give each per-task button an accessible name that includes the task.
 *
 * The visible label is a bare verb ("Pause", "Delete"), which is fine next to a
 * card but meaningless when a screen reader lists the buttons, and ambiguous
 * when the same verb appears on twenty cards. `title` carries the same string so
 * a sighted user hovering the button also sees which task it acts on.
 */
function applyActionLabels(ref) {
  const name = ref.name || ref.gid;
  // A terminal-status card hides the toggle and clears its text (see the status
  // block in updateTaskNode). A control that is itself `display:none` is not in
  // the accessibility tree, so there is nothing to label — and re-deriving
  // "Pause" from the *cleared* text would only invent a name for it.
  // (`visibility:hidden`/`opacity:0` would *not* remove it, which is why the
  // toggle is hidden with `display` rather than either of those.)
  const toggleVisible = ref.toggleBtn.style.display !== 'none';
  for (const [btn, label] of [
    [toggleVisible ? ref.toggleBtn : null, ref.toggleBtn.textContent],
    [ref.retryBtn, labels.btnRetry],
    [ref.delBtn, labels.btnDelete]
  ]) {
    if (!btn || !label) continue;
    const full = t('taskActionLabel', [label, name]);
    btn.setAttribute('aria-label', full);
    btn.title = full;
  }
}

/** base64 of a byte array, chunked so large torrents cannot blow the stack. */
function toBase64(bytes) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// aria2's default `--rpc-max-request-size` is 2 MiB and it *drops the connection*
// on anything larger (manual: "If aria2 detects the request is more than SIZE
// bytes, it drops connection"). The base64 payload is 4/3 of the file and the
// JSON envelope adds a few hundred bytes, so 1.5 MB of torrent becomes 2,000,000
// characters and still leaves ~97 KB of headroom. The previous 8 MB cap accepted
// files that could never reach a default daemon and reported the failure as
// "cannot connect to Aria2".
const MAX_TORRENT_BYTES = 1500000;

// The worker's proxy handler bounds itself at 1.5s (config) + 3s (status and
// option change) + ~2s (resume repair) with a 3.5s RPC timeout, so a reply that
// takes longer than this is not coming.
const SEND_MESSAGE_TIMEOUT_MS = 8000;

// A `storage.local.get()` that never settles is the one failure that takes the
// whole page down: `recoverConfig()` is the only way back from
// `configKnown === false`, and the init loop is the only way to build the first
// client — a hung read there leaves the popup on "Connecting…" for ever with no
// timer, no error box and no working retry. The background bounds the same read
// for the same reason (see CONFIG_READ_TIMEOUT_MS in background.js).
const CONFIG_READ_TIMEOUT_MS = 3000;

/**
 * `readConfig()`, bounded in time.
 *
 * Resolves `{ cfg }` on success, `{ cfg: null, timedOut: true }` when the read
 * never settled, and `{ cfg: null, timedOut: false }` when it rejected.
 *
 * The distinction matters because the two failure modes need opposite handling:
 * a *rejection* is often transient (profile not ready, lock contention) and is
 * worth retrying, while a *hang* will simply hang again — retrying it multiplied
 * the page's dead time by the retry count (3 × 5s at init) for no chance of
 * success. Callers stop retrying as soon as `timedOut` is set.
 */
async function readConfigBounded() {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve('__timeout__'), CONFIG_READ_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([readConfig(), timeout]);
    if (result === '__timeout__') return { cfg: null, timedOut: true };
    return { cfg: result, timedOut: false };
  } catch {
    return { cfg: null, timedOut: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reject if `promise` has not settled within `ms`.
 *
 * Used for `runtime.sendMessage`, which has no timeout: a worker that never
 * answers leaves the caller awaiting for ever.
 */
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(t('errTimeout'))), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

/** Options for a manual add: the global proxy, when one is configured. */
function buildAddOptions(proxyRaw = currentCfg?.globalProxy) {
  const options = {};
  const proxy = getSafeProxy(proxyRaw);
  if (proxy) options['all-proxy'] = proxy;
  return options;
}

/**
 * Keep the retry-mode dialog honest about what the button will do.
 *
 * In retry mode the field is pre-filled from the global proxy, which may be
 * empty. An empty field re-queues the task *directly*, so the button must not
 * promise "through the proxy above" — that was a lie whenever no proxy was
 * configured, and the toast then said the download was retried "through" it.
 */
function syncRetryProxyLabels() {
  if (!dom?.proxySaveBtn || editingTask?.mode !== 'retry') return;
  const hasProxy = dom.proxyInput.value.trim() !== '';
  dom.proxySaveBtn.textContent = hasProxy ? t('proxyDlgRetry') : t('proxyDlgRetryDirect');
  dom.proxyHint.textContent = t(hasProxy ? 'proxyDlgHintRetry' : 'proxyDlgHintRetryDirect');
}

async function openProxyModal(ref) {
  if (isClosing || !rpc) return;
  if (busyGids.has(ref.gid)) {
    // A click on a busy card used to do nothing at all, which reads as a broken
    // control rather than as "an action is still running".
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
  // The name is truncated with an ellipsis, so the full text has to stay reachable
  // on hover; and it is the dialog's accessible description (see popup.html), so a
  // screen-reader user learns which task is being edited.
  dom.proxyTaskName.title = editingTask.name;
  dom.proxyErr.style.display = 'none';
  dom.proxyErr.textContent = '';
  dom.proxySaveBtn.textContent = mode === 'retry' ? t('proxyDlgRetry') : t('proxyDlgSave');
  dom.proxyHint.textContent = t(mode === 'retry' ? 'proxyDlgHintRetry' : 'proxyDlgHint');

  if (mode === 'retry') {
    if (!dom.proxyDlg.open) dom.proxyDlg.showModal();
    // A stopped task has no options to read, so start from the global proxy
    // and let the user override it before re-downloading.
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

  // Disable the field *before* `showModal()`. `showModal()` focuses the first
  // focusable element, which is this input; disabling it afterwards pushed focus
  // to `<body>` — outside the dialog subtree — for the whole `getOption` round
  // trip (up to the RPC timeout), so a keyboard or screen-reader user landed on
  // nothing. Disabling first makes the browser focus the Cancel button instead,
  // which is a real, labelled control that stays usable while the read is in
  // flight.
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
    // Reveal, then write: `#proxyDlgErr` is `role="alert"`, and text inserted
    // while it is still `display:none` is never announced. This is the same
    // ordering showToast()/showConnBanner()/showMessageState() use.
    dom.proxyErr.style.display = 'block';
    dom.proxyErr.textContent = t('toastReadOptFailed', getErrorMessage(err, t('errUnknown')));
  } finally {
    if (modalAbort === controller) modalAbort = null;
    if (!controller.signal.aborted && editingTask?.gid === targetGid) {
      dom.proxyInput.placeholder = t('proxyDlgPlaceholder');
      // Stay disarmed when the read failed: `validateProxy('')` is a *valid*
      // empty proxy, so an armed Save over an empty field would silently clear
      // the task's proxy just because we could not read it.
      dom.proxyInput.disabled = !loaded;
      dom.proxySaveBtn.disabled = !loaded;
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
  const badgeEl = document.createElement('span');
  badgeEl.className = 'badge';
  head.append(nameEl, badgeEl);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const sizeEl = document.createElement('span');
  const speedEl = document.createElement('span');
  meta.append(sizeEl, speedEl);

  // Why a failed task has no Retry button. The sentence used to exist only as the
  // size line's `title` and the card's `aria-description`, so a sighted user who
  // did not hover saw a card with no button and no explanation at all.
  const hintEl = document.createElement('div');
  hintEl.className = 'hint';
  hintEl.style.display = 'none';

  const bar = document.createElement('div');
  bar.className = 'bar';
  // The fill is a scaled div, so without this the progress had no semantics at
  // all: a screen-reader user could only read the percentage out of the meta text,
  // which is not a live region and therefore never announced. `aria-valuenow` is
  // kept in step with the fill below, so it costs a write only when the rounded
  // percentage actually changes.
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
  toggleBtn.dataset.act = 'toggle';
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.dataset.act = 'retry';
  retryBtn.textContent = labels.btnRetry;
  retryBtn.style.display = 'none';
  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'danger';
  delBtn.dataset.act = 'delete';
  delBtn.textContent = labels.btnDelete;

  actions.append(toggleBtn, retryBtn, delBtn);
  card.append(head, meta, hintEl, bar, actions);
  // The card is a group so a screen reader announces the task name together with
  // the three buttons below it, instead of reading "Pause, Retry, Delete" with no
  // idea which download they belong to (there can be twenty cards on screen).
  // The name is also applied to each button as a suffix; `aria-labelledby` would
  // be enough in a perfect AT, but a per-button label survives a card whose name
  // is still the gid placeholder.
  card.setAttribute('role', 'group');

  return {
    gid, card, nameEl, badgeEl, sizeEl, speedEl, hintEl, fillEl, barEl: bar, toggleBtn, retryBtn, delBtn,
    // `null`, not '': a task whose status is missing or is not a string must
    // still count as "changed" on its first render. With '' as the initial value
    // `statusChanged` was false for such a task, so the badge and the toggle
    // button were never written at all — an empty badge plus a visible,
    // unlabelled button whose click matched no branch and did nothing.
    status: null, name: '', nameSig: null,
    rawTotal: null, rawDone: null, rawSpeed: null,
    // Initialised to what the freshly built DOM already holds ('' for the title,
    // `false` for the retry button that starts hidden), so the first render does
    // not "write" a default over an identical default.
    sizeText: '', sizeTitle: '', speedText: '', scaleStr: '0.0000', progressValue: '', errorMessage: '', seeding: false,
    hint: '',
    // `retryBlocked` is the *reason key* ('' when retry is available), so the
    // explanation can differ per cause instead of naming only the multi-file one.
    retryBlocked: '', description: '',
    uris: [], retryOut: '', retryDir: '', canRetry: false, proxyMode: 'none',
    // The gid the last retry queued, or '' when nothing is pending. The guard
    // must lift once that re-queued download is gone, otherwise the card stays
    // permanently inert after the user deletes the new download. `addUri()`
    // answers with the real gid or throws, so there is no "unknown gid" case
    // that would need a sentinel here.
    retriedGid: '',
    // Polls since the re-queued gid was last seen; the guard lifts once it
    // exceeds RETRY_GRACE_POLLS.
    retriedSeen: 0
  };
}

/**
 * aria2's exit/error codes (src/error_code.h), which are what `errorCode` carries.
 *
 * `errorMessage` is often empty — the daemon sets the code and moves on — so a
 * failed task read "Error code 9", which tells the user nothing. The codes are a
 * small fixed set with precise meanings, and the difference between them is
 * exactly the difference between "retry later", "free up disk space" and "fix your
 * credentials". 0 (FINISHED) and 7 (IN_PROGRESS) are not failures and are absent.
 */
const ARIA2_ERROR_KEYS = Object.freeze({
  1: 'aria2Err1',   // UNKNOWN_ERROR
  2: 'aria2Err2',   // TIME_OUT
  3: 'aria2Err3',   // RESOURCE_NOT_FOUND
  4: 'aria2Err4',   // MAX_FILE_NOT_FOUND
  5: 'aria2Err5',   // TOO_SLOW_DOWNLOAD_SPEED
  6: 'aria2Err6',   // NETWORK_PROBLEM
  8: 'aria2Err8',   // CANNOT_RESUME
  9: 'aria2Err9',   // NOT_ENOUGH_DISK_SPACE
  10: 'aria2Err10', // PIECE_LENGTH_CHANGED
  11: 'aria2Err11', // DUPLICATE_DOWNLOAD
  12: 'aria2Err12', // DUPLICATE_INFO_HASH
  13: 'aria2Err13', // FILE_ALREADY_EXISTS
  14: 'aria2Err14', // FILE_RENAMING_FAILED
  15: 'aria2Err15', // FILE_OPEN_ERROR
  16: 'aria2Err16', // FILE_CREATE_ERROR
  17: 'aria2Err17', // FILE_IO_ERROR
  18: 'aria2Err18', // DIR_CREATE_ERROR
  19: 'aria2Err19', // NAME_RESOLVE_ERROR
  20: 'aria2Err20', // METALINK_PARSE_ERROR
  21: 'aria2Err21', // FTP_PROTOCOL_ERROR
  22: 'aria2Err22', // HTTP_PROTOCOL_ERROR
  23: 'aria2Err23', // HTTP_TOO_MANY_REDIRECTS
  24: 'aria2Err24', // HTTP_AUTH_FAILED
  25: 'aria2Err25', // BENCODE_PARSE_ERROR
  26: 'aria2Err26', // BITTORRENT_PARSE_ERROR
  27: 'aria2Err27', // MAGNET_PARSE_ERROR
  28: 'aria2Err28', // OPTION_ERROR
  29: 'aria2Err29', // HTTP_SERVICE_UNAVAILABLE
  30: 'aria2Err30', // JSON_PARSE_ERROR
  31: 'aria2Err31', // REMOVED
  32: 'aria2Err32'  // CHECKSUM_ERROR
});

/**
 * A human sentence for a failure.
 *
 * aria2's own `errorMessage` wins when present (it can name the exact file or URL
 * that failed). Otherwise the code is translated; an unknown code still falls back
 * to the bare number rather than inventing a meaning.
 */
function describeFailure(task) {
  const msg = text(task.errorMessage).trim();
  if (msg) return msg;
  const code = Number(task.errorCode);
  if (!Number.isFinite(code) || code <= 0) return '';
  const key = ARIA2_ERROR_KEYS[code];
  // `t()` returns the key itself when the message is missing, so only accept a
  // lookup that actually resolved.
  const translated = key ? t(key) : '';
  if (translated && translated !== key) return `${translated} (${t('errCode', String(code))})`;
  return t('errCode', String(code));
}

function updateTaskNode(ref, task) {
  const nameSig = taskNameSignature(task);
  const name = nameSig === ref.nameSig ? ref.name : getTaskName(task);
  ref.nameSig = nameSig;
  const status = text(task.status);

  // Retry re-queues the original URI list (mirrors of the same resource).
  //
  // For a multi-file torrent, `files[0].uris` are *web seeds for that one file*,
  // so replaying them would silently download just the first file of the set.
  // The one exception is a magnet: the magnet URI describes the whole torrent, so
  // re-queuing it restores everything. Everything else stays non-retryable, and
  // the button explains why instead of simply not existing.
  const files = Array.isArray(task.files) ? task.files : [];
  // `fileCount` is the real total when the task carries a compacted detail (which
  // keeps only `files[0]`); a raw poll answer has no such key, so fall back to the
  // array it actually provided.
  const fileCount = Number.isInteger(task.fileCount) ? task.fileCount : files.length;
  // The magnet is precomputed by `compactDetail()`, which is the only source of a
  // `files` array here: the poll does not carry one. There is therefore no raw
  // list left to scan, and re-scanning it on every render pass is exactly the cost
  // the precomputation exists to avoid.
  const magnetUri = text(task.magnet);
  const singleFile = fileCount === 1;
  const uris = status !== 'error'
    ? []
    : (magnetUri
      ? [magnetUri]
      : (singleFile && Array.isArray(files[0]?.uris)
        ? files[0].uris.map((entry) => text(entry?.uri)).filter(Boolean)
        : []));
  ref.uris = uris;
  const canRetry = uris.length > 0;
  // Tell the user why a failed task cannot be retried, rather than leaving them
  // with a missing button and no explanation. The two reasons are different and
  // must not be conflated: a multi-file torrent has *only* per-file web seeds, so
  // replaying them would download just the first file; a task with no recoverable
  // source at all (aria2 could not answer its `files`, or answered with none — a
  // magnet whose metadata never parsed is the realistic case) has nothing to
  // replay. Reporting only the multi-file case left that second class of card with
  // no Retry button, no name click and no sentence, i.e. the exact outcome this
  // explanation exists to prevent.
  const retryBlockedReason = status !== 'error' || canRetry
    ? ''
    : (fileCount > 1 ? 'retryUnavailableMultiFile' : 'retryUnavailableNoSource');
  // live = edit the running task through aria2.changeOption;
  // retry = re-queue the failed task through the chosen proxy.
  const proxyMode = EDITABLE_STATUSES.has(status) ? 'live' : (canRetry ? 'retry' : 'none');
  const modeChanged = ref.proxyMode !== proxyMode;
  ref.proxyMode = proxyMode;
  if (canRetry) {
    // `out` must be a *file* name: the old code took it from the full path, so a
    // task whose path was only the download directory re-queued as "out=downloads"
    // and aria2 wrote the file under that name. `fileEntryName()` never returns a
    // directory, and a "[METADATA]…" placeholder is not a name either.
    const retryBase = fileEntryName(files[0]);
    ref.retryOut = retryBase && !isPlaceholderName(retryBase) && !task.outSuppressed ? retryBase : '';
    // `out` alone is not enough: aria2 resolves it against `--dir`, so a task
    // that was added with a per-task directory must carry that directory too or
    // the retry lands somewhere else and restarts from zero.
    ref.retryDir = text(task.dir).trim();
  } else if (ref.retryOut) {
    ref.retryOut = '';
    ref.retryDir = '';
  }
  // The retry-guard release is deliberately NOT counted here. `updateTaskNode` is
  // called twice per poll whenever a detail request returns (the list is painted
  // once from the cache and again after the fetch), so a counter incremented here
  // advanced two steps per poll and released the guard in half the documented
  // grace period. `advanceRetryGuard()` runs exactly once per poll, from
  // `refreshOnce`.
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
    // The progress bar needs a name of its own: `role="progressbar"` is not
    // named by the card's label.
    ref.barEl.setAttribute('aria-label', name);
  }
  // The tooltip and the role/class decoration are two different dependencies, so
  // they get two different guards. Sharing one `nameChanged || modeChanged` wrote
  // all six attributes on a name-only change, where four of them (className,
  // data-act, tabindex, role) depend on `isEditable` alone and were no-ops — this
  // file measures every DOM write, so a mixed guard defeats its own accounting.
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
      // Finished tasks cannot change proxy; keep the name inert instead of
      // answering clicks with an error toast.
      delete ref.nameEl.dataset.act;
      ref.nameEl.removeAttribute('tabindex');
      ref.nameEl.removeAttribute('role');
    }
  }

  const seeding = isSeeding(task, status);
  if (statusChanged || ref.seeding !== seeding) {
    ref.seeding = seeding;
    ref.status = status;
    // A task that moved on is no longer "already retried": if the re-queued copy
    // fails again the user must be able to retry it once more.
    ref.retriedGid = '';
    ref.retriedSeen = 0;
    const badgeKey = seeding ? 'seeding' : status;
    ref.badgeEl.className = `badge ${badgeKey}`;
    ref.badgeEl.textContent = seeding
      ? labels.statusText.seeding
      : (labels.statusText[status] || labels.statusText.unknown);
    ref.fillEl.className = `fill ${badgeKey}`;
  }

  // The toggle button's verb depends on the STATUS only. It used to live inside the
  // block above, which also fires on a seeding flip (status stays "active" while
  // `isSeeding()` changes), so a torrent reaching 100% rewrote `display` and
  // `textContent` with the values they already held — measured 8 no-op writes per
  // torrent. Keying it on the status alone removes them.
  if (statusChanged) {
    // The label must be cleared for a terminal status, not just hidden. Leaving
    // "Pause" behind meant `applyActionLabels()` derived the accessible name from
    // it, so a finished card's hidden button was announced as "Pause: file.bin".
    // A hidden control is still in the accessibility tree when it is only
    // `display:none`-ed by its parent state, and screen readers do read it.
    if (status === 'active' || status === 'waiting') {
      ref.toggleBtn.style.display = '';
      ref.toggleBtn.textContent = labels.btnPause;
    } else if (status === 'paused') {
      ref.toggleBtn.style.display = '';
      ref.toggleBtn.textContent = labels.btnResume;
    } else {
      ref.toggleBtn.style.display = 'none';
      ref.toggleBtn.textContent = '';
    }
  }

  // The accessible name is a function of the task name AND the toggle verb, so one
  // call covers both changes. Calling it from the name block and again from the
  // status block wrote the same six attributes twice for every card that was both
  // new and status-changed — which is every newly created card.
  if (nameChanged || statusChanged) {
    applyActionLabels(ref);
  }

  const errorMessage = status === 'error' ? describeFailure(task) : '';
  const rawTotal = String(task.totalLength ?? '0');
  const rawDone = String(task.completedLength ?? '0');
  if (statusChanged || ref.rawTotal !== rawTotal || ref.rawDone !== rawDone || ref.errorMessage !== errorMessage) {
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

    // A failed task is more interesting for its reason than for its size.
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
    // Whole percent for the assistive value: `toFixed(1)` changed on 99 of 120
    // polls of a 1.2 GB download (0.083% per poll), which turned a meaningful
    // accessibility attribute into a per-poll DOM write for every active card.
    const progressValue = String(Math.round(pct));
    if (ref.progressValue !== progressValue) {
      ref.progressValue = progressValue;
      ref.barEl.setAttribute('aria-valuenow', progressValue);
    }
  }

  // `title` follows the error message, not the size text: for a healthy task it
  // is always '' and writing it on every progress tick was the single largest
  // source of pointless DOM writes in the poll.
  //
  // It must stay OUTSIDE the progress block above. `retryBlocked` is decided from
  // `files`, which arrives one poll *after* the error card first renders (the
  // detail request can fail, fault per-gid, or fall beyond DETAIL_BATCH_SIZE). When
  // the explanation was written inside that block, the flip `false -> true` came
  // with no change to status/lengths/errorMessage, so the guard skipped the write
  // and the card kept the bare error code — leaving a failed multi-file torrent
  // with neither a Retry button nor the sentence explaining why. Its own memo key
  // is enough to keep this cheap.
  const sizeTitle = ref.retryBlocked ? t(ref.retryBlocked) : errorMessage;
  if (ref.sizeTitle !== sizeTitle) {
    ref.sizeTitle = sizeTitle;
    ref.sizeEl.title = sizeTitle;
  }
  // `title` alone is hover-only, so a keyboard or screen-reader user never learned
  // why a failed multi-file torrent has no Retry button. The explanation is also
  // exposed as the card's accessible description, which every assistive technology
  // announces with the group it belongs to.
  const description = ref.retryBlocked ? t(ref.retryBlocked) : '';
  if (ref.description !== description) {
    ref.description = description;
    if (description) ref.card.setAttribute('aria-description', description);
    else ref.card.removeAttribute('aria-description');
    // The same sentence, visibly, so the reason is not hover-only.
    if (description) {
      ref.hintEl.textContent = description;
      ref.hintEl.style.display = '';
    } else {
      ref.hintEl.textContent = '';
      ref.hintEl.style.display = 'none';
    }
  }

  // A seeding task's interesting number is its upload rate, not its (zero)
  // download rate.
  const rawSpeed = status !== 'active'
    ? ''
    : (seeding ? `up:${String(task.uploadSpeed ?? '0')}` : String(task.downloadSpeed ?? '0'));
  if (ref.rawSpeed !== rawSpeed) {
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
}

/**
 * The full-page empty/error box. Only for a genuinely empty list: this tears
 * every card down, so it must not be reached from a transient RPC failure.
 */
function showMessageState(message, isErr = false, onActivate = null) {
  const key = `${isErr ? 1 : 0}:${message}`;
  if (lastMessageKey === key && taskNodes.size === 0) return;
  lastMessageKey = key;
  taskNodes.clear();
  // The caches are keyed by gid and documented as "dropped when a card goes
  // away"; this is the path where *every* card goes away at once.
  fileDetails.clear();
  detailAttempts.clear();
  detailStale.clear();
  detailRetryAt.clear();
  // `busyGids` is deliberately NOT cleared here. Each action removes its own
  // gid in its finally block, so entries cannot leak; wiping them here would
  // forget an action that is still in flight if its card comes back later.
  if (dom.listFooter) {
    // Drop the reference as well: a detached node left in `dom` would be
    // re-appended by the next setListFooter() with a stale `footerCount`, so a
    // changed sentence would silently keep the old text.
    dom.listFooter.remove();
    dom.listFooter = null;
    footerCount = 0;
  }
  const box = document.createElement('div');
  box.className = isErr ? 'empty err' : 'empty';
  if (isErr) {
    // #toast is the only live region otherwise, and it is not used for this
    // message; without this a screen reader never learns polling died. The text
    // is written *after* the node is in the document for the same reason as
    // showToast(): a live region only announces changes made while it is
    // attached, and filling a detached node announces nothing.
    box.setAttribute('aria-live', 'polite');
  }
  if (onActivate) {
    // A dead RPC backs off (up to 15s); letting the user retry by hand is
    // much faster than waiting for the next scheduled poll.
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
  // A card that held focus is about to be torn down with the rest of the list.
  // Without this, focus fell to `<body>` and a keyboard user had to tab in from
  // the header again after the list emptied — the same loss `renderList()`
  // compensates for when only some cards go away.
  const active = document.activeElement;
  const heldFocus = Boolean(active) && active !== document.body && dom.list.contains(active);
  dom.list.replaceChildren(box);
  // Attached first, then filled: see the comment above.
  box.textContent = message;
  if (heldFocus) {
    if (!onActivate && !box.hasAttribute('tabindex')) box.setAttribute('tabindex', '-1');
    focusWithoutScrolling(box);
  }
}

/**
 * Keep keyboard focus inside the task list across a re-render.
 *
 * `renderList()` removes the cards that dropped out of the poll and
 * `showMessageState()` replaces the whole list; either way the focused element
 * goes with the removed subtree and the browser resets focus to `<body>`. A
 * keyboard user deleting several tasks then has to tab in from the header again
 * after each one, and a screen-reader user loses the position cue entirely.
 *
 * The replacement is the nearest surviving card in the same list, or the list
 * container itself, so focus never escapes the region the user was working in.
 *
 * Both targets are plain `<div>`s, so they are NOT focusable by default and
 * `focus()` on them is a no-op that leaves focus on `<body>` — which is exactly
 * what the previous version did: it tested `target.tabIndex === undefined`, but
 * `HTMLElement.tabIndex` is a `long` IDL attribute and is always a number (-1
 * when the attribute is absent), so the assignment could never run. The
 * `tabindex="-1"` attribute is therefore set for real here; `-1` keeps the node
 * out of the tab order while still making it programmatically focusable.
 */
function focusWithoutScrolling(target) {
  if (!target) return;
  try {
    if (typeof target.tabIndex === 'number' && target.tabIndex >= 0) {
      // Already in the tab order (a card's own control): leave it alone.
    } else if (!target.hasAttribute?.('tabindex')) {
      target.setAttribute('tabindex', '-1');
    }
    // `preventScroll` is the point of the function: plain focus() scrolls the
    // target into view, so removing a card above the viewport made the list jump.
    target.focus({ preventScroll: true });
  } catch {}
}

let connBannerKey = '';

/**
 * Surface an RPC failure *without* discarding the last known task list. A
 * single 3.5s timeout (routine while aria2 restarts after a proxy change) used
 * to clear every card, drop the scroll position and — worse — clear `busyGids`
 * while an action was still in flight, which re-enabled the buttons and let the
 * same delete/retry fire twice. Returns false when there is nothing on screen
 * yet, so the caller can fall back to the full-page error box.
 */
function showConnBanner(message) {
  if (!dom?.connBanner) return false;
  if (!taskNodes.size) return false;
  // Reveal before writing: `#connBanner` is a live region, and text inserted
  // while it is still `display:none` is never announced. This is the banner that
  // tells a screen-reader user that polling died, so silence here is the worst
  // case.
  dom.connBanner.classList.add('show');
  if (connBannerKey !== message) {
    connBannerKey = message;
    dom.connBanner.textContent = message;
    // Even with wrapping the message can exceed the available height; `title`
    // makes the full text reachable on hover rather than lost.
    dom.connBanner.title = message;
  }
  return true;
}

function hideConnBanner() {
  if (connBannerKey === '') return;
  connBannerKey = '';
  dom?.connBanner?.classList.remove('show');
}

let footerCount = 0;

/** aria2 may hold far more tasks than one page; say so instead of hiding them. */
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
  // Rewriting the same sentence on every poll dirties the node for nothing.
  if (footerCount !== hidden) {
    footerCount = hidden;
    dom.listFooter.textContent = t('popupMoreTasks', String(hidden));
  }
  if (!dom.listFooter.isConnected) dom.list.append(dom.listFooter);
}

function setPauseAllMode(mode) {
  if (pauseAllMode === mode || !dom) return;
  pauseAllMode = mode;
  dom.pauseAllBtn.disabled = mode === 'idle';
  dom.pauseAllBtn.textContent = mode === 'resume' ? t('popupResumeAll') : t('popupPauseAll');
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

/**
 * Re-read the config after a load that could not read it.
 *
 * `configKnown` is not a one-way latch: storage can recover, and the user can
 * repair the endpoint in the settings page. Retrying here is what lets the popup
 * come back without being closed and reopened. Returns false when the config is
 * still unreadable, in which case nothing is repointed.
 */
async function recoverConfig() {
  let cfg = null;
  for (let attempt = 0; attempt < 2 && !isClosing; attempt++) {
    // Bounded: a hung `storage.local.get()` never rejects, so without the timeout
    // this loop would await for ever, `refreshOnce` would never reach its
    // `finally`, and the popup would sit on "settings unavailable" with no timer
    // and a retry box whose click re-enters the same dead await.
    const read = await readConfigBounded();
    cfg = read.cfg;
    if (cfg || read.timedOut) break;
  }
  if (!cfg) return false;
  currentCfg = cfg;
  pollIntervalMs = cfg.pollIntervalMs;
  rpc = new Aria2RPC(cfg.rpcUrl, cfg.rpcSecret);
  configKnown = true;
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
    // Exponential backoff: base, 2x, 4x, then 8x forever. The shift is bounded to
    // 3, so the multiplier never exceeds 8; the outer max() is what keeps a base
    // above MAX_POLL_BACKOFF_MS (60 s * 8) from being clamped *down* to 15 s.
    const multiplier = 1 << Math.min(consecutiveFails, 3);
    delay = Math.max(base, Math.min(MAX_POLL_BACKOFF_MS, base * multiplier));
  } else if (!hasActiveWork) {
    // Idle polling is a *slowdown*, so it must never shorten the configured
    // interval. Without the outer max(), a base above MAX_POLL_BACKOFF_MS was
    // clamped *down* to 15s — a user who set 60s got 4x the RPC rate they asked
    // for, on exactly the path meant to be the quietest.
    delay = Math.max(base, Math.min(MAX_POLL_BACKOFF_MS, Math.max(base * 3, 4500)));
  }
  pollTimer = setTimeout(refreshOnce, delay);
}

/**
 * Ask for a poll now (or right after the one in flight).
 *
 * Returns a promise that settles once the *requested* poll has finished, so an
 * action handler can keep its card disabled until the UI has actually converged.
 * Releasing the busy guard as soon as the RPC returned left a window where the
 * card was still on screen with live buttons but the action was already done, so
 * a normal double-click during a slow poll fired a second delete/pause — which
 * aria2 rejects ("Active Download not found for GID#…") and the popup then
 * reported as a failure *after* the action had succeeded.
 */
function triggerRefresh() {
  if (isClosing || !rpc || !dom) return Promise.resolve();
  // Every caller is a user action or a deliberate endpoint swap, i.e. a fresh
  // reason to try: the backoff restarts from the configured interval. (The
  // `resetBackoff` parameter that used to gate this was always `true` at every
  // call site, so it was removed rather than left as dead configuration.)
  consecutiveFails = 0;
  clearTimeout(pollTimer);
  if (isPolling) {
    needImmediateRefresh = true;
    // The in-flight poll resolves this when its follow-up run finishes.
    if (!refreshWaiters) refreshWaiters = [];
    return new Promise((resolve) => refreshWaiters.push(resolve));
  }
  return refreshOnce();
}

async function refreshOnce() {
  // This early return must still settle any queued triggerRefresh() awaiter. A
  // follow-up poll is queued as a microtask from the `finally` below, and the page
  // can go hidden (or start closing) before it runs — without this, an action that
  // awaited the refresh would never resume and its card would stay disabled.
  if (isClosing || isPolling || document.hidden || !rpc || !dom) {
    flushRefreshWaiters();
    return;
  }
  // Claim the slot *before* any await. It used to be set after the config-recovery
  // await below, so while that read was in flight the guard still read `false` and
  // a second run could enter: a visibility change or a click on the "settings
  // unavailable" box landing on the same tick as the scheduled timer started two
  // overlapping polls. That broke three things at once — `pollAbort` is a single
  // slot, so `abortInFlightPoll()` could cancel only one of them and the orphan
  // kept polling a swapped-away endpoint; `isPolling` was cleared by whichever
  // run's `finally` ran first; and that `finally` drains `refreshWaiters`, so an
  // action handler awaiting `triggerRefresh()` was released before *its* poll had
  // finished — re-enabling the card inside exactly the double-click window the
  // busy guard exists to close.
  isPolling = true;
  needImmediateRefresh = false;
  pollSeq++;
  clearTimeout(pollTimer);

  const controller = new AbortController();
  pollAbort = controller;

  try {
    // Never poll a guessed endpoint: it would render another daemon's queue (the
    // default setup is a local aria2 on 127.0.0.1:6800) as if it were the user's,
    // and the cards' buttons act on it.
    //
    // This must re-read storage rather than latch for the life of the page. The
    // early return used to sit *before* the try/finally, so it never reached
    // `scheduleNext()`: after one unreadable read no timer existed at all, the
    // "click to retry" box called `triggerRefresh()` into an identical message
    // that was memoised away, and even a later successful `storage.set` (which
    // does build a fresh client) produced no request. A transient hiccup
    // therefore pinned the popup on "settings unavailable" until it was closed
    // and reopened. It now lives *inside* the try so every early return still
    // runs the `finally` that re-arms the timer and releases the waiters.
    if (!configKnown) {
      const recovered = await recoverConfig();
      if (isClosing || controller.signal.aborted) return;
      if (!recovered) {
        showMessageState(t('errConfigUnavailable'), true, () => triggerRefresh());
        setStatDisplay('offline', () => t('popupDisconnected'), true);
        // Back off like any other failure: retrying the read on every tick of a
        // 1.5s interval would hammer a storage area that is already unhappy. A
        // click on the box goes through `triggerRefresh()`, which resets this.
        // The `finally` below re-arms the timer.
        consecutiveFails++;
        return;
      }
      // A distinct key from the 'offline' above: sharing it meant the memo guard
      // in setStatDisplay() skipped this write entirely, so the header kept
      // saying "Disconnected" for the whole of the first successful round trip
      // and "Connecting…" never appeared on the recovery path at all.
      setStatDisplay('offline:connecting', () => t('popupConnecting'), true);
    }

    const { stat, active, waiting, stopped } = await rpc.fetchDashboard(20, 20, controller.signal);
    if (isClosing || controller.signal.aborted) return;

    consecutiveFails = 0;
    hideConnBanner();
    // Aria2 tellWaiting includes paused tasks; only active or truly waiting tasks need fast polling.
    hasRunningTasks = active.length > 0 || waiting.some(item => item?.status === 'waiting');
    // The poll *rate* is a separate question: a finished torrent that is only
    // seeding still reports `active`, so a seedbox would keep polling at the full
    // interval for ever to refresh nothing but an upload counter. The pause-all
    // button still has to offer "Pause all" for it, which is why the two flags
    // are kept apart.
    hasActiveWork = active.some(item => !isSeeding(item, text(item?.status)))
      || waiting.some(item => item?.status === 'waiting');
    const hasPausedTasks = waiting.some(item => item?.status === 'paused');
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

    // aria2 returns results oldest-first, except for `tellStopped` with a
    // negative offset: the manual states that form comes back newest-first
    // (the same `-1` request that selects "the last N" also reverses it), so
    // the most recently finished task already sits at the top of the group.
    const groups = [active, waiting, stopped];
    const orderedTasks = [];
    const seenGids = new Set();
    for (const group of groups) {
      for (let i = 0; i < group.length; i++) {
        const item = group[i];
        if (!item || item.gid === undefined || item.gid === null) continue;
        // Normalise once, here: `taskNodes` is keyed by this value and the click
        // handler looks it up from `card.dataset.gid`, which is always a string.
        // A numeric gid from a misbehaving peer rendered a perfectly normal card
        // whose buttons then did nothing at all — no RPC, no toast, no error.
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

    for (const [gid, ref] of taskNodes.entries()) {
      if (!seenGids.has(gid)) {
        // The card holding focus is about to be removed; hand focus to its next
        // sibling (or the previous one) so a keyboard user stays in the list.
        // The check has to happen *before* the removal: afterwards the focused
        // element is already detached and `contains()` answers false.
        const active = document.activeElement;
        const holdsFocus = Boolean(active) && Boolean(ref.card.contains?.(active));
        const neighbour = ref.card.nextElementSibling || ref.card.previousElementSibling;
        ref.card.remove();
        if (holdsFocus) {
          focusWithoutScrolling(neighbour && neighbour.classList?.contains('task') ? neighbour : dom.list);
        }
        taskNodes.delete(gid);
        fileDetails.delete(gid);
        detailAttempts.delete(gid);
        detailStale.delete(gid);
        detailRetryAt.delete(gid);
        // `busyGids` is intentionally left alone: an action can still be in
        // flight for a card that just dropped out of the poll, and the task
        // may reappear later — it must come back disabled. The action's own
        // finally block clears the entry, so nothing leaks.
      }
    }

    // Ask for file details only where the card cannot do without them.
    //
    // The test is `getTaskName()` returning a *fallback*, not merely a non-empty
    // string: with `files` gone from the poll, `getTaskName()` always has the gid
    // to fall back to, so "is the name empty?" was never true and no detail was
    // ever fetched — every plain HTTP download was titled with its raw gid.
    const needDetail = [];
    // A torrent's answer is the only one that can be huge — aria2 serialises every
    // file of the set — so those are capped per poll. Without the cap a remote
    // daemon that cannot deliver a multi-megabyte response inside the RPC timeout
    // re-requests the same batch on *every* poll and never produces a Retry
    // button; the remaining torrents are picked up by later polls.
    let torrentDetails = 0;
    // Torrents are the expensive answers, so only a few are asked per poll. When
    // the request then fails as a whole, no gid is charged and the *same* first
    // few would be picked again on every poll, starving the rest for ever. The
    // ones asked last poll are therefore pushed to the back of this poll's
    // selection (a stable reordering, so the visible order is unaffected).
    const askedTorrents = new Set();
    const wantedTorrents = [];
    for (const { gid, item } of orderedTasks) {
      const status = text(item.status);
      const cached = fileDetails.get(gid);
      // "Cached" must mean "cached *and sufficient*". aria2 legitimately answers
      // with an empty `files` array while metadata is still being fetched, and a
      // write-once cache would then pin that answer forever: `files.length === 1`
      // can never hold, so a perfectly retryable single-file failure showed no
      // Retry button for the rest of the popup's life.
      //
      // A cached-but-stale answer counts as *not* sufficient for the request
      // decision (it must be re-read) while still being rendered below, which is
      // what keeps a card from losing its name — and a just-failed card from
      // showing a false "no recoverable source" — for a whole poll interval. The
      // flag lives in `detailStale` rather than in this loop because the re-read
      // has to be retried on later polls too: a detail request that fails leaves
      // the status unchanged, so the transition branch never fires again.
      let usable = isUsableDetail(cached) && !detailStale.has(gid);
      // Only a settled task has immutable files. Anything still running can be
      // renamed by Content-Disposition / --auto-file-renaming, so its name must
      // stay refreshable rather than frozen at the first observation.
      // A real status *transition* is new information, so it gets a fresh detail
      // budget. This must happen here, not in updateTaskNode(): the budget is
      // consulted while building this list, which runs first, so a reset there
      // would only take effect one poll late (and could leave a now-retryable
      // card with no Retry button). The first render ('' -> 'active') is not a
      // transition and must not keep resetting the cap.
      const ref = taskNodes.get(gid);
      const prevStatus = ref ? (ref.status ?? '') : '';
      if (prevStatus !== '' && prevStatus !== status) {
        detailAttempts.delete(gid);
        detailRetryAt.delete(gid);
        // The detail must be re-read on a transition too, not just the budget
        // reset. aria2 renames a file mid-download (redirect, Content-Disposition,
        // --auto-file-renaming), and a task that has now *failed* is the one case
        // where the cached name is load-bearing: Retry passes it as `out`, and
        // aria2 keys resumption off `<path>.aria2`, so a stale basename starts a
        // second file from zero and orphans the partial one. Keeping the cache
        // *usable* here made it write-once per gid, so the "must stay refreshable"
        // rule above could never take effect.
        //
        // The entry itself is kept until the new answer arrives: the poll renders
        // before the detail request does, and deleting it here meant every
        // transition (pause, failure) flashed a gid title — and for a task that
        // had just failed, a false "no recoverable source" explanation and no
        // Retry button — for a full poll interval. The stale name is only reachable
        // for the one round trip it takes to replace it.
        detailStale.add(gid);
        // ...and this poll must already treat it as stale, because the flag above
        // is read before this branch runs.
        usable = false;
      }
      const attempts = detailAttempts.get(gid) ?? 0;
      if (pollSeq < (detailRetryAt.get(gid) ?? 0)) continue;
      if (attempts >= MAX_DETAIL_ATTEMPTS) {
        // The budget is spent, but giving up for the rest of the popup's life is
        // what left a card permanently titled with its gid and permanently
        // without a Retry button — even after aria2 recovered, or after a
        // "metadata not ready yet" answer became ready. Ask again at a low rate
        // instead: the next attempt is one full cycle away.
        detailAttempts.set(gid, 0);
        detailRetryAt.set(gid, pollSeq + DETAIL_LOW_RATE_POLLS);
        continue;
      }
      // Retry needs `files[0].uris`, so an unusable answer for an error task must
      // be re-asked — this is the one case where the detail is load-bearing, not
      // cosmetic. Anything else is asked only while its name is still a fallback.
      const wanted = !usable && (status === 'error' || isFallbackName(item));
      if (!wanted) continue;
      if (item.bittorrent) {
        wantedTorrents.push(gid);
        continue;
      }
      needDetail.push(gid);
      // A *usable* answer for a still-running task is kept as-is. aria2 can
      // rename a file mid-download (Content-Disposition / --auto-file-renaming),
      // but re-reading every running task's file list on every poll is exactly
      // the cost this cache exists to remove, and a slightly stale label on an
      // in-progress download is far cheaper than that. A settled task's name is
      // final, so its cached entry is always right.
    }
    if (wantedTorrents.length) {
      const ordered = [...wantedTorrents].sort((a, b) => (lastAskedTorrents.has(a) ? 1 : 0) - (lastAskedTorrents.has(b) ? 1 : 0));
      for (const gid of ordered.slice(0, MAX_TORRENT_DETAILS_PER_POLL)) {
        needDetail.push(gid);
        askedTorrents.add(gid);
      }
    }
    lastAskedTorrents = askedTorrents;

    /**
     * Reconcile every card against `orderedTasks`, in order.
     *
     * Extracted so it can run TWICE per poll: once with whatever detail is already
     * cached (so the first card paints as soon as the dashboard answers) and once
     * after the detail request returns. It is idempotent — every DOM write is
     * memoised in updateTaskNode — so the second pass costs nothing when the
     * detail changed no labels, which the benchmark confirms (0 writes).
     */
    const renderList = () => {
      let cursor = dom.list.firstElementChild;
      for (let i = 0; i < orderedTasks.length; i++) {
        const { gid, item } = orderedTasks[i];
        let ref = taskNodes.get(gid);
        if (!ref) {
          ref = createTaskNode(gid);
          // A poll can drop a card and later recreate it while its action is
          // still in flight; without this the fresh buttons would look enabled
          // and only silently ignore clicks.
          if (busyGids.has(gid)) applyCardBusy(ref, true);
          taskNodes.set(gid, ref);
        }
        try {
          // `updateTaskNode` reads `task.files` for the name and the retry URI;
          // the poll does not carry it, so splice in whatever we have.
          const cachedDetail = fileDetails.get(gid);
          // Only splice in a *usable* answer: a detail object without `files` must
          // not overwrite whatever the poll already provided.
          const cachedFiles = Array.isArray(cachedDetail?.files) ? cachedDetail.files : null;
          // A cached answer that is known to be stale must not supply Retry's
          // `out`: aria2 keys resumption off `<path>.aria2`, so a basename from
          // before a rename starts a second file from zero and orphans the partial
          // one. Staleness is cleared only by a *successful* re-read, so this also
          // covers the case where that re-read keeps failing (a whole-request
          // timeout charges no gid, so the per-gid budget never runs out and the
          // old name would otherwise be replayed for ever). The URI list is still
          // correct — a rename does not change where the download came from — so
          // Retry stays available and lets aria2 name the file again.
          const outSuppressed = detailStale.has(gid);
          const taskForRender = cachedFiles
            ? {
              ...item,
              files: cachedFiles,
              fileCount: cachedDetail.fileCount,
              magnet: cachedDetail.magnet,
              outSuppressed
            }
            : item;
          updateTaskNode(ref, taskForRender);
        } catch {
          // One malformed task must not take down the whole list.
          ref.name = ref.gid;
          ref.nameSig = null;
          ref.nameEl.textContent = ref.gid;
        }
        if (cursor !== ref.card) {
          dom.list.insertBefore(ref.card, cursor);
        }
        cursor = ref.card.nextElementSibling;
      }
      setListFooter(hidden);
    };

    /**
     * Advance the retry guard by exactly ONE poll.
     *
     * The guard lifts once the re-queued gid has been missing for
     * `RETRY_GRACE_POLLS` polls. It covers a gid that appears then finishes and
     * also releases one that never appears at all (already complete, or pushed off
     * the end of the page), so a card can never stay stuck non-retryable.
     *
     * This must run from the poll, not from `updateTaskNode`: that function is
     * called twice per poll whenever a detail request returns, which made the
     * counter advance two steps at a time and released the guard in half the
     * documented grace period.
     */
    const advanceRetryGuard = () => {
      for (const ref of taskNodes.values()) {
        if (!ref.retriedGid) continue;
        // Only the *re-queued* gid counts: the card's own gid is in `seenGids` by
        // definition, so testing it would pin the counter at zero for ever.
        if (seenGids.has(ref.retriedGid)) {
          ref.retriedSeen = 0;
          continue;
        }
        if (++ref.retriedSeen > RETRY_GRACE_POLLS) {
          ref.retriedGid = '';
          ref.retriedSeen = 0;
          // The button's visibility is derived from the guard by
          // `updateTaskNode()`, which runs right after this in the same poll.
        }
      }
    };

    // Paint what we already have BEFORE asking for detail. The detail round trip
    // used to sit ahead of this loop, so the first card waited for it: measured
    // 5.9ms with an instant answer versus 65.8ms at a 60ms RTT, i.e. exactly 1:1
    // with the extra request. Nothing in this pass depends on the new detail, and
    // a card whose name is still unknown simply shows its host/gid for one round
    // trip — which is what it showed before the fetch too.
    advanceRetryGuard();
    renderList();

    if (needDetail.length && pollSeq >= detailRetryAtPoll) {
      const asked = needDetail.slice(0, DETAIL_BATCH_SIZE);
      try {
        const fetched = await rpc.fetchFileDetails(asked, controller.signal);
        // A second await point in the middle of the poll. Bail out exactly like
        // the first await does if the popup closed (or the endpoint was swapped,
        // aborting the poll) while this request was in flight. Reconciliation is
        // idempotent so this is hardening rather than a visible bug today, but a
        // future edit that adds a side effect after this point would otherwise
        // run against a torn-down page.
        if (isClosing || controller.signal.aborted) return;
        let gained = false;
        for (const gid of asked) {
          const detail = fetched.get(gid);
          // `isUsableDetail()` only checks that `files` is a non-empty array,
          // while `compactDetail()` additionally requires `files[0]` to be an
          // object. A malformed answer (`files: [null]`) therefore passed the
          // first test, stored `null` in the cache, cleared the attempt counter
          // and claimed `gained`, so a full second render pass ran for nothing and
          // the next poll re-asked anyway. Charge it as the miss it is.
          const compact = isUsableDetail(detail) ? compactDetail(detail) : null;
          if (compact) {
            // Only a *usable* answer ends the retrying. An empty `files` array is
            // a legitimate "not ready yet" answer and must be asked again, but it
            // must not be re-asked forever either — it is charged as a miss below.
            fileDetails.set(gid, compact);
            detailAttempts.delete(gid);
            detailRetryAt.delete(gid);
            // A fresh answer also ends the "stale" state a status transition put
            // this gid in: the card may now show the new name.
            detailStale.delete(gid);
            gained = true;
          } else {
            detailAttempts.set(gid, (detailAttempts.get(gid) ?? 0) + 1);
          }
        }
        // Second pass, only when the detail actually produced something a card can
        // use. Skipping it when every answer was "not ready yet" avoids a full
        // reconciliation for nothing.
        if (gained) renderList();
        detailFailStreak = 0;
        detailRetryAtPoll = 0;
      } catch {
        // The whole request failed (transport/timeout), which says nothing about
        // any individual gid. Charging every gid for one network hiccup used to
        // exhaust the budget for the entire batch — after three hiccups a failed
        // task lost its Retry button *permanently* and a plain download stayed
        // titled with its gid, which is exactly the bug this cache was added to
        // fix. The per-gid budget is therefore left untouched, and the *request*
        // is backed off instead: re-issuing it every poll re-downloaded megabytes
        // that could not arrive.
        detailFailStreak = Math.min(detailFailStreak + 1, 4);
        detailRetryAtPoll = pollSeq + (1 << (detailFailStreak - 1));
      }
    }
  } catch (err) {
    if (isClosing || (err?.name === 'AbortError' && controller.signal.aborted)) return;
    consecutiveFails++;
    setStatDisplay('offline', () => t('popupDisconnected'), true);
    setPauseAllMode('idle');
    const detail = getErrorMessage(err, t('errUnknown'));
    const msg = `${t('popupRpcFailed', detail)} · ${t('popupRetryHint')}`;
    // Keep the last good list on screen: only fall back to the full-page error
    // box when there is nothing to preserve (first load, or a genuinely empty
    // list). `busyGids` deliberately survives a failed poll.
    if (!showConnBanner(msg)) {
      showMessageState(msg, true, () => triggerRefresh());
    }
  } finally {
    if (pollAbort === controller) pollAbort = null;
    isPolling = false;
    // A queued follow-up poll has its own waiters to settle, so only drain here
    // when this run was the last one.
    if (needImmediateRefresh && !isClosing) {
      needImmediateRefresh = false;
      queueMicrotask(refreshOnce);
    } else {
      flushRefreshWaiters();
      if (!isClosing) {
        scheduleNext();
      }
    }
  }
}

async function removeResultWithRetry(client, gid) {
  try {
    await client.removeResult(gid);
  } catch {
    // The delay exists because aria2 can refuse `removeDownloadResult` for a gid it
    // has just removed, and a single retry after the record settles is enough. It
    // is bounded and short, but the page can close during it, so the retry is
    // skipped rather than issued against a torn-down popup. (The only other delays
    // in this file are the bounded waits in readConfigBounded()/withTimeout(),
    // which a page teardown simply abandons.)
    await new Promise(r => setTimeout(r, 150));
    if (isClosing) return;
    await client.removeResult(gid).catch(() => {});
  }
}

/**
 * Drop every card and every per-gid cache.
 *
 * Used when the list on screen no longer describes the daemon it would be acted
 * on: after an endpoint swap the cards belong to the *previous* daemon, and a
 * failed poll deliberately keeps them — so without this a click in that window
 * sent the old daemon's gids (or, for Retry, its URIs and `dir`) to the new one.
 */
function resetTaskList() {
  taskNodes.clear();
  fileDetails.clear();
  detailAttempts.clear();
  detailStale.clear();
  detailRetryAt.clear();
  lastAskedTorrents = new Set();
  // The backoff belongs to the daemon that failed; a new endpoint starts clean.
  detailFailStreak = 0;
  detailRetryAtPoll = 0;
  lastMessageKey = '';
  if (dom?.listFooter) {
    dom.listFooter.remove();
    dom.listFooter = null;
    footerCount = 0;
  }
  dom?.list.replaceChildren();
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
    // The cards on screen are the previous daemon's queue; keeping them would let
    // their buttons act on the new one. Start from an empty list instead.
    resetTaskList();
    triggerRefresh();
  } else if (changes.pollIntervalMs && !isPolling) {
    scheduleNext();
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

  // Every listener below is attached after the config read, so until it answers
  // these controls would look live and do nothing at all — a hung storage read
  // turns that into several seconds of dead buttons. Disable them for the window
  // instead; `openOptions` stays live because it does not need the config.
  dom.addBtn.disabled = true;
  dom.purgeBtn.disabled = true;
  dom.uriInput.disabled = true;

  ext.storage.onChanged.addListener(onStorageChanged);
  // A single transient `storage.get` rejection used to pin the factory endpoint
  // with no secret for the whole popup, and `onStorageChanged` could never repair
  // it because it only merges the keys that change later. Retry a few times, and
  // when the read still fails mark the config *unknown* rather than accepting the
  // defaults as if they were the user's settings (see `configKnown`); the same
  // bounded loop also covers a write that lands mid-read.
  let loadedCfg = null;
  for (let attempt = 0; attempt < 3 && !isClosing; attempt++) {
    storageChangedDuringInit = false;
    // Bounded for the same reason as `recoverConfig()`: a read that never settles
    // would leave this handler unfinished, so `rpc` would stay null and the header
    // would sit on "Connecting…" for the life of the page with no timer and no
    // error box. A hang is not retried — it would only hang again, tripling the
    // dead time — while a rejection is, because that is often transient.
    const read = await readConfigBounded();
    loadedCfg = read.cfg;
    if (loadedCfg) {
      // A write that arrived while we were reading means this snapshot may be
      // stale, so loop once more rather than pinning it.
      if (!storageChangedDuringInit) break;
      continue;
    }
    // A hang will only hang again, so it is not retried; a rejection often is
    // transient (profile not ready, lock contention), so the loop tries again.
    if (read.timedOut) break;
  }
  storageChangedDuringInit = false;
  // Whether the config below is the user's real settings or a substitute for a
  // read that never succeeded. The popup used to fall back to DEFAULT_CONFIG and
  // then *act* on it — polling, adding, deleting and purging against
  // `127.0.0.1:6800` with no secret, i.e. whatever daemon happens to listen there
  // (the documented default setup). The background refuses to act on a guessed
  // config (`configKnown`); this makes the popup agree with it instead of showing
  // and mutating the wrong daemon's queue.
  configKnown = Boolean(loadedCfg);
  if (!loadedCfg) loadedCfg = { ...DEFAULT_CONFIG };
  if (isClosing) return;
  currentCfg = loadedCfg;
  pollIntervalMs = currentCfg.pollIntervalMs;
  rpc = new Aria2RPC(currentCfg.rpcUrl, currentCfg.rpcSecret);
  // The endpoint is known now, so the controls can become live.
  dom.addBtn.disabled = false;
  dom.purgeBtn.disabled = false;
  dom.uriInput.disabled = false;

  dom.list.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const target = e.target.closest('[data-act="proxy"]');
    if (!target) return;
    const card = target.closest('.task');
    const ref = card ? taskNodes.get(card.dataset.gid) : null;
    if (!ref || ref.proxyMode === 'none') return;
    e.preventDefault();
    openProxyModal(ref);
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

    if (!rpc || busyGids.has(ref.gid)) return;
    // A guessed endpoint must never receive a mutation. `refreshOnce` already
    // stops polling when the config is unknown; this covers the click paths.
    if (!configKnown) {
      showToast(t('errConfigUnavailable'), true);
      return;
    }
    const activeRpc = rpc;
    setCardBusy(ref.gid, true);
    try {
      if (act === 'retry') {
        if (!ref.uris.length || ref.retriedGid) return;
        const options = buildAddOptions();
        if (ref.retryOut) options.out = ref.retryOut;
        if (ref.retryDir) options.dir = ref.retryDir;
        // Replay the headers this download was intercepted with. aria2 keeps them
        // only inside the task and `getOption` does not answer for a stopped gid,
        // so without this a retry of a Referer- or cookie-gated download failed
        // again every time (see lib/headers.js).
        const headers = await readTaskHeaders(ref.gid);
        if (headers.length) options.header = headers;
        // `addUri()` reconciles a lost reply instead of reporting failure, so a
        // timeout cannot leave the guard unarmed while the task actually exists.
        const newGid = await activeRpc.addUri(ref.uris, options);
        // Carry them over to the new gid, so a second failure can be retried too.
        if (headers.length) rememberTaskHeaders(newGid, headers).catch(() => {});
        // The failed record stays in aria2's stopped list until the user deletes
        // it, so without this the card looks untouched and a normal double-click
        // queues the same file twice. Remember *which* gid was queued so the
        // guard lifts as soon as that download is gone.
        armRetryGuard(ref, newGid);
        showToast(t('toastRetried'));
      } else if (act === 'toggle') {
        if (ref.status === 'active' || ref.status === 'waiting') {
          await activeRpc.pause(ref.gid);
        } else if (ref.status === 'paused') {
          await activeRpc.unpause(ref.gid);
        }
      } else if (act === 'delete') {
        // The task is gone, so the headers captured for it must not outlive it
        // (see lib/headers.js). Best-effort: a failure here only means the entry
        // waits for its TTL.
        forgetTaskHeaders(ref.gid).catch(() => {});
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
      }
      // Await the poll this starts, so the card stays disabled until it has been
      // re-rendered or removed. Releasing the guard at RPC completion left the
      // finished card on screen with live buttons, and a double-click in that
      // window issued a second delete/pause that aria2 rejected — surfacing a
      // failure toast after a successful action.
      await triggerRefresh();
    } catch (err) {
      const key = act === 'delete' ? 'toastDeleteFailed' : (act === 'retry' ? 'toastRetryFailed' : 'toastActionFailed');
      showToast(t(key, getErrorMessage(err, t('errUnknown'))), true);
      // Re-poll even though the action failed. The failure is often precisely
      // because the task moved on (aria2 answers "Active Download not found for
      // GID#…" for a download that just finished, "cannot be paused now" for one
      // that started), so the card on screen is the stale part. Without this the
      // popup kept showing "Downloading · Pause" for a finished task until the
      // next scheduled poll — 1.5s normally, up to 60s at the documented maximum
      // interval, with no way to force it.
      triggerRefresh();
    } finally {
      setCardBusy(ref.gid, false);
    }
  });

  dom.pauseAllBtn.addEventListener('click', async () => {
    if (isClosing || !rpc || dom.pauseAllBtn.disabled || pauseAllMode === 'idle') return;
    if (!configKnown) {
      showToast(t('errConfigUnavailable'), true);
      return;
    }
    const mode = pauseAllMode;
    const activeRpc = rpc;
    dom.pauseAllBtn.disabled = true;
    try {
      if (mode === 'pause') await activeRpc.pauseAll();
      else await activeRpc.unpauseAll();
      showToast(t(mode === 'pause' ? 'toastPausedAll' : 'toastResumedAll'));
      triggerRefresh();
    } catch (err) {
      showToast(t('toastActionFailed', getErrorMessage(err, t('errUnknown'))), true);
    } finally {
      // The refresh re-derives the mode; never leave the button stuck disabled
      // if aria2 has not reflected the change yet.
      dom.pauseAllBtn.disabled = pauseAllMode === 'idle';
    }
  });

  dom.openOptions.addEventListener('click', () => {
    Promise.resolve(ext.runtime.openOptionsPage()).catch(() => {});
  });

  dom.purgeBtn.addEventListener('click', async () => {
    if (isClosing || !rpc || dom.purgeBtn.disabled) return;
    if (!configKnown) {
      showToast(t('errConfigUnavailable'), true);
      return;
    }
    const activeRpc = rpc;
    dom.purgeBtn.disabled = true;
    try {
      // Ask aria2 for *every* stopped record instead of trusting the page on
      // screen: the button promises to clear them all, and `tellStopped` answers
      // at most 1000 rows per call, so a daemon with a raised
      // `--max-download-result` used to be cleared only down to its newest 1000.
      // Errored records stay because the retry action needs their URI.
      const { rows, truncated } = await activeRpc.listAllStopped();
      const gids = rows
        .filter((row) => (row?.status === 'complete' || row?.status === 'removed')
          && typeof row.gid === 'string' && row.gid)
        .map((row) => row.gid);
      if (!gids.length) {
        showToast(t('toastNothingToPurge'));
        return;
      }
      // Report what was really cleared, not what was asked for: a batch whose
      // reply never arrived leaves those records in place.
      const { removed, failed } = await activeRpc.removeResults(gids);
      if (!removed) {
        showToast(t('toastPurgeFailed', t('errUnknown')), true);
      } else if (failed) {
        showToast(t('toastPurgedPartial', [String(removed), String(failed)]), true);
      } else if (truncated) {
        // The listing hit its page ceiling with a full last page, so records may
        // still be there: saying "cleared N" alone would read as a complete clear.
        showToast(t('toastPurgedTruncated', String(removed)), true);
      } else {
        showToast(t('toastPurged', String(removed)));
      }
      triggerRefresh();
    } catch (err) {
      showToast(t('toastPurgeFailed', getErrorMessage(err, t('errUnknown'))), true);
    } finally {
      dom.purgeBtn.disabled = false;
    }
  });

  /**
   * Refuse a mutation when the config could not be read.
   *
   * Every path that writes to aria2 goes through this. The defaults point at the
   * documented `127.0.0.1:6800` with no secret, so acting on a guessed config
   * shows and mutates whatever daemon happens to listen there. It is one function
   * rather than a repeated `if` because two paths (the batch add and the torrent
   * drop) had quietly been left without the check.
   */
  function refuseUnknownConfig() {
    if (configKnown) return false;
    showToast(t('errConfigUnavailable'), true);
    return true;
  }

  /** Queue one link in aria2; shared by the input box and dropped links. */
  async function addLink(url) {
    if (isClosing || !rpc) return false;
    if (refuseUnknownConfig()) return false;
    const clean = typeof url === 'string' ? url.trim() : '';
    if (!clean) return false;
    if (!isSupportedDownloadUrl(clean)) {
      showToast(t('errUnsupportedUrl'), true);
      return false;
    }
    try {
      // Same reconciliation as the retry path: a lost reply must not invite a
      // second press that queues the file twice.
      await rpc.addUri(clean, buildAddOptions());
      showToast(t('toastAdded'));
      triggerRefresh();
      return true;
    } catch (err) {
      showToast(t('toastAddFailed', getErrorMessage(err, t('errUnknown'))), true);
      return false;
    }
  }

  /**
   * Split pasted or dropped text into candidate links.
   *
   * People paste several links at once (a download list, a chat message).
   * Validating the whole text as a single URL reported "unsupported protocol" for
   * a perfectly good pair of links, so each link is handled on its own. Split on
   * line breaks, plus on a *scheme* that follows whitespace.
   *
   * Splitting on plain whitespace mangles a URL that legitimately contains a space
   * ("http://host/my file.pdf" became "http://host/my" — a different resource,
   * queued silently) and truncates a magnet's `dn` parameter. Splitting on line
   * breaks only, however, silently merged two links pasted on ONE line into a
   * single bogus URI: the WHATWG parser turns the space into `%20` and keeps the
   * first host, so aria2 received one download whose path contained
   * " http://b/2.zip", the toast said "added", and the box was cleared. Anchoring
   * on the scheme is the discriminator that tells a real separator from a space
   * inside a path.
   *
   * `#` starts a comment in a `text/uri-list`, and pasted download lists use the
   * same convention. The whole line is dropped *before* the split: splitting
   * first turned `# see http://off.example/x.zip` into a stray `#` plus a live
   * link, so a download the user had commented out was queued.
   */
  function splitLinks(text) {
    const out = [];
    for (const line of String(text ?? '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      for (const part of trimmed.split(/\s+(?=(?:https?|ftps?|sftp|magnet):)/i)) {
        const candidate = part.trim();
        if (candidate) out.push(candidate);
      }
    }
    return out;
  }

  /**
   * Queue every supported link of `candidates`, one `addUri` each.
   *
   * A single multi-element `uris` array would tell aria2 these are MIRRORS of one
   * resource, so it would download one file (and may corrupt or fail it silently).
   *
   * `putLeftover(links)` is how the caller keeps what did not make it: the input
   * box writes it back, a drop appends it. Links this extension cannot hand to
   * aria2 (a `file:///` line, a stray word) and links aria2 refused both end up
   * there, in the order the user gave them so they can be found again by
   * position — the old concatenation listed the unsupported ones first and the
   * refused ones after, which did not match the paste at all.
   */
  async function addLinks(candidates, { putLeftover = null } = {}) {
    if (refuseUnknownConfig()) return;
    const accepted = candidates.filter((c) => isSupportedDownloadUrl(c));
    if (!accepted.length) {
      showToast(t('errUnsupportedUrl'), true);
      return;
    }
    let gids = [];
    let failures = [];
    try {
      ({ gids, failures } = await rpc.addUriList(accepted, buildAddOptions()));
    } catch (err) {
      showToast(t('toastAddFailed', getErrorMessage(err, t('errUnknown'))), true);
      return;
    }
    if (!gids.length) {
      // aria2 refused every link; say why and keep the text untouched.
      showToast(t('toastAddFailed', failures[0]?.error || t('errUnknown')), true);
      return;
    }
    const refused = new Set(failures.map((f) => f.uri));
    const leftover = candidates.filter((c) => !isSupportedDownloadUrl(c) || refused.has(c));
    if (putLeftover) putLeftover(leftover);
    if (leftover.length) {
      showToast(t('toastAddedManyPartial',
        [String(gids.length), String(leftover.length), failures[0]?.error || t('errUnsupportedUrl')]), true);
    } else {
      showToast(t('toastAddedMany', String(gids.length)));
    }
    triggerRefresh();
  }

  /** Keep links that did not make it in the input box, without losing what is there. */
  function appendLeftover(links) {
    if (!links.length) return;
    const existing = dom.uriInput.value.replace(/\s+$/, '');
    const joined = links.join('\n');
    dom.uriInput.value = existing ? `${existing}\n${joined}` : joined;
  }

  async function submitUri() {
    if (isClosing || !rpc || dom.addBtn.disabled) return;
    const raw = dom.uriInput.value.trim();
    if (!raw) return;
    dom.addBtn.disabled = true;
    try {
      const candidates = splitLinks(raw);
      if (candidates.length > 1) {
        // The batch path mutates aria2 exactly like the single-link one, so it
        // needs the same refusal on a guessed config. It had none: with storage
        // unreadable, a pasted list was queued on `127.0.0.1:6800` — the
        // documented default setup — with no secret and no user consent.
        await addLinks(candidates, {
          putLeftover: (leftover) => {
            const unchanged = dom.uriInput.value.trim() === raw;
            if (!leftover.length) {
              // Everything made it: clear the box, unless the user has typed
              // something in the meantime (that text is theirs).
              if (unchanged) dom.uriInput.value = '';
              return;
            }
            // One per line: the box is a textarea now, so the newlines survive
            // and the next submit splits the leftovers back into the same
            // candidates — including the ones that are not links at all, which a
            // space join glued onto the previous entry and turned into one bogus
            // download.
            if (unchanged) {
              dom.uriInput.value = leftover.join('\n');
              return;
            }
            // The user typed something while the batch was in flight. Their text
            // must survive, and so must the links that did not make it (this is
            // the path that promises never to destroy the user's only copy), so
            // the leftovers are appended rather than dropped.
            const existing = dom.uriInput.value.replace(/\s+$/, '');
            dom.uriInput.value = existing ? `${existing}\n${leftover.join('\n')}` : leftover.join('\n');
          }
        });
        return;
      }
      if (!candidates.length) return;
      if (await addLink(candidates[0]) && dom.uriInput.value.trim() === raw) dom.uriInput.value = '';
    } finally {
      dom.addBtn.disabled = false;
    }
  }
  dom.addBtn.addEventListener('click', submitUri);
  // Enter submits; Shift+Enter inserts a line break, which the textarea keeps and
  // `splitLinks()` treats as a separator. (A single-line <input> used to be here,
  // and it rewrote a pasted multi-line list: Chrome turned the newlines into
  // spaces and other engines stripped them, so a note glued itself onto the
  // previous link and two links merged into one bogus URL.)
  dom.uriInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    submitUri();
  });

  /**
   * Queue one `.torrent` from a drop or the file picker.
   *
   * `silent` is for the multi-file path, which collects the outcome of every file
   * and reports one sentence for the whole selection instead of N competing
   * toasts. A single file keeps its own specific message either way.
   */
  async function addTorrentFile(file, { silent = false } = {}) {
    const fail = (message) => {
      if (!silent) showToast(message, true);
      return { ok: false, error: message };
    };
    if (isClosing || !rpc || !file) return { ok: false, error: '' };
    if (!/\.torrent$/i.test(file.name || '') && file.type !== 'application/x-bittorrent') {
      return fail(t('errNotTorrent'));
    }
    if (file.size > MAX_TORRENT_BYTES) {
      return fail(t('errTorrentTooBig'));
    }
    // Same refusal as every other mutation: a dropped .torrent is an add, and an
    // add on a guessed endpoint lands in someone else's queue.
    if (refuseUnknownConfig()) return { ok: false, error: t('errConfigUnavailable') };
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      // Reconciled like the link paths, so a torrent whose reply was lost is not
      // reported as failed and then dropped a second time.
      await rpc.addTorrent(toBase64(bytes), [], buildAddOptions());
      if (!silent) showToast(t('toastTorrentAdded'));
      triggerRefresh();
      return { ok: true, error: '' };
    } catch (err) {
      return fail(t('toastAddFailed', getErrorMessage(err, t('errUnknown'))));
    }
  }

  /**
   * Queue every file of a drop or a picker selection.
   *
   * A multi-file drop used to add only `files[0]` and discard the rest without a
   * word — and in a mixed selection (one .zip plus one .torrent) it reported "not
   * a torrent" while silently throwing away the real torrent beside it.
   */
  async function addTorrentFiles(files) {
    const list = Array.from(files ?? []).filter(Boolean);
    if (!list.length) return;
    if (list.length === 1) {
      await addTorrentFile(list[0]);
      return;
    }
    let added = 0;
    let firstError = '';
    for (const file of list) {
      if (isClosing) return;
      const result = await addTorrentFile(file, { silent: true });
      if (result.ok) added++;
      else if (!firstError) firstError = result.error;
    }
    const skipped = list.length - added;
    if (!skipped) {
      showToast(t('toastTorrentAddedMany', String(added)));
    } else {
      showToast(t('toastTorrentAddedManyPartial',
        [String(added), String(skipped), firstError || t('errUnknown')]), true);
    }
  }

  const dragHasFiles = (e) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  // `text/plain` is claimed too: dragging a URL out of a text editor or a plain
  // text page offers only that type, so the `text/plain` fallback in
  // `getDroppedLinks()` could never run — `dragover` returned without cancelling,
  // `drop` never fired, and the browser handled the drop by navigating the popup
  // away. The overlay already promises "a .torrent file or a download link".
  const dragHasLink = (e) => {
    const types = Array.from(e.dataTransfer?.types ?? []);
    return types.includes('text/uri-list') || types.includes('text/plain');
  };
  const showDrop = (on) => dom.dropOverlay.classList.toggle('show', on);

  /**
   * Every usable link of a drop payload, in order and without duplicates.
   * `text/uri-list` is the standard form (one URI per line, `#` starts a
   * comment); `text/plain` is the fallback for sources that only expose a plain
   * string.
   */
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
      for (const candidate of splitLinks(read(type))) {
        if (seen.has(candidate) || !isSupportedDownloadUrl(candidate)) continue;
        seen.add(candidate);
        links.push(candidate);
      }
    }
    return links;
  }

  document.addEventListener('dragover', (e) => {
    const files = dragHasFiles(e);
    const link = dragHasLink(e);
    // `drop` only fires when `dragover` was cancelled, so a dropped link would
    // otherwise navigate this popup away and close it. Claim both payloads and
    // let the drop listener below decide what to do with them.
    if (!files && !link) return;
    e.preventDefault();
    if (files || link) showDrop(true);
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) showDrop(false);
  });
  document.addEventListener('drop', (e) => {
    // Always swallow the drop: letting the browser navigate the popup to a
    // dropped link would close it and lose the user's context.
    e.preventDefault();
    showDrop(false);
    if (dragHasFiles(e)) {
      const files = e.dataTransfer?.files;
      if (files?.length) addTorrentFiles(files);
      return;
    }
    // A dropped link used to be swallowed and silently discarded, and dropping a
    // selection of five URLs added the first one and lost the other four without
    // a word. Queue all of them and keep whatever aria2 refused in the input box.
    const links = getDroppedLinks(e.dataTransfer);
    if (links.length === 1) addLink(links[0]);
    else if (links.length > 1) addLinks(links, { putLeftover: appendLeftover });
  });
  // An aborted drag (Esc) does not always fire dragleave with an empty
  // relatedTarget, so drop the overlay on dragend too.
  document.addEventListener('dragend', () => showDrop(false));

  // Drag-and-drop is the only way to hand over a .torrent, and it is unreachable
  // for a keyboard or screen-reader user. The button opens a file picker whose
  // selection goes through the same addTorrentFiles() path as a drop.
  dom.pickTorrentBtn.addEventListener('click', () => {
    if (isClosing) return;
    dom.torrentFileInput.click();
  });
  dom.torrentFileInput.addEventListener('change', () => {
    const files = dom.torrentFileInput.files;
    if (files?.length) addTorrentFiles(files);
    // Clear the selection so picking the same file again still fires `change`.
    dom.torrentFileInput.value = '';
  });

  // A dead RPC backs off (up to 15s); a click is a much faster way to retry.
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

  async function saveTaskProxy() {
    if (isClosing || !editingTask || dom.proxySaveBtn.disabled) return;
    const check = validateProxy(dom.proxyInput.value);
    if (!check.ok) {
      // Reveal first; see the note in openProxyModal().
      dom.proxyErr.style.display = 'block';
      dom.proxyErr.textContent = t(check.errorKey);
      return;
    }
    dom.proxyErr.style.display = 'none';

    const { gid, mode: openedMode, loadedProxy } = editingTask;
    const liveRef = taskNodes.get(gid);
    const mode = liveRef ? liveRef.proxyMode : 'none';
    // The mode the dialog was opened in is what the button *says* it will do, so
    // it must be the mode the click actually performs. Re-deriving the action from
    // the live card alone meant a task that failed while the dialog was open turned
    // "Save & Apply" into a silent re-queue (a brand-new download through the
    // proxy, orphaning the partial file), and the inverse drift produced a
    // misleading "not editable" refusal. When the two disagree, nothing is done:
    // the dialog is closed and the user is told to reopen it.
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

    // The "retry through a proxy" branch below re-queues the task, so it must
    // honour the same one-shot guard as the Retry button. The card's name stays
    // clickable after a retry (`proxyMode` is derived from status + uris, not from
    // `retriedGid`), so without this a second re-queue went straight past the
    // guard and downloaded the file again — the exact duplicate the guard exists
    // to prevent.
    if (mode === 'retry' && liveRef.retriedGid) {
      dom.proxyDlg.close();
      showToast(t('toastAlreadyRetried'), true);
      return;
    }

    const proxyVal = check.value;
    // Nothing to change is not a reason to touch the daemon. `changeOption` on an
    // active download makes aria2 pause the group, swap the option and restart it
    // (manual: "changing the other options of active download makes it restart"),
    // which drops every live connection — and at best it is a wasted round trip
    // through the worker's resume repair. The comparison uses aria2's own
    // normalisation, so re-typing the same proxy in another spelling ("host:8080"
    // vs "http://host:8080") is recognised as unchanged; a value that cannot be
    // compared (`proxyIdentity()` → null) is always sent.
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

    // Failed task: re-queue it through the chosen proxy instead of trying to
    // change options on a stopped gid (aria2 rejects that).
    if (mode === 'retry') {
      try {
        const uris = liveRef.uris ?? [];
        if (!uris.length) throw new Error(t('toastProxyNotEditable'));
        const options = buildAddOptions(proxyVal);
        if (liveRef.retryOut) options.out = liveRef.retryOut;
        if (liveRef.retryDir) options.dir = liveRef.retryDir;
        // Same header replay as the Retry button; see lib/headers.js.
        const headers = await readTaskHeaders(gid);
        if (headers.length) options.header = headers;
        const newGid = await rpc.addUri(uris, options);
        if (headers.length) rememberTaskHeaders(newGid, headers).catch(() => {});
        // Same duplicate guard as the plain retry: this branch re-queues too, so
        // it has to arm the flag or a double-click here still queues twice.
        armRetryGuard(liveRef, newGid);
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
      // `sendMessage` has no timeout of its own: if the worker never answers (a
      // hung storage read inside it), the await never settles, the `finally`
      // below never runs, and that card's buttons stay disabled for the life of
      // the popup with no explanation. Bound it.
      const resp = await withTimeout(
        ext.runtime.sendMessage({ type: 'applyTaskProxy', gid, proxy: proxyVal }),
        SEND_MESSAGE_TIMEOUT_MS
      );
      if (!resp?.ok) {
        throw new Error(resp?.error || t('errUnknown'));
      }
      // `unconfirmed` means the worker could not tell whether aria2 accepted the
      // change (its reply was cut off at the handler's deadline). Claiming the
      // proxy "took effect" there is a positive assertion about an operation that
      // is logged as unknown — if the daemon never received it, the task keeps the
      // old proxy and the user was told otherwise.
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
  dom.proxySaveBtn.addEventListener('click', saveTaskProxy);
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
    // The aborted poll's `finally` still runs, but nothing will start the queued
    // follow-up while the page is hidden, so release anyone waiting on it now.
    flushRefreshWaiters();
  } else {
    triggerRefresh();
  }
});

window.addEventListener('pagehide', () => {
  isClosing = true;
  needImmediateRefresh = false;
  clearTimeout(pollTimer);
  clearTimeout(toastTimer);
  abortInFlightPoll();
  abortModalFetch();
  // Nothing will ever complete a pending refresh after teardown.
  flushRefreshWaiters();
  try {
    ext.storage.onChanged.removeListener(onStorageChanged);
  } catch {}
});
