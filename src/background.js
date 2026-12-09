import {
  ext,
  readConfig,
  DEFAULT_CONFIG,
  getSafeProxy,
  validateProxy,
  sanitizeHeaderValue,
  extractFilename,
  parseHttpUrl,
  parseSupportedUrl,
  isSupportedDownloadUrl,
  parseExcludedDomains,
  isHostExcluded,
  hasConfigChanges,
  applyStorageChanges,
  getErrorMessage,
  hasCookiePermission
} from './lib/ext.js';
import { rememberTaskHeaders } from './lib/headers.js';
import { t } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';

let cachedCfg = null;
let cfgPromise = null;
// False while the config could not be read and we are falling back to defaults.
// Interception refuses to act on a guessed config: cancelling the browser
// download is irreversible, and the defaults are not the user's settings.
let configKnown = true;
let cfgVersion = 0;
let cachedRpc = null;
let excludedSet = new Set();
let menuSetupPromise = null;
let notifyIconUrl = '';

const handledIds = new Map();
const HANDLED_TTL_MS = 15000;
const NOTIFY_DEDUPE_MS = 8000;
// Proxy edits wait for aria2 to restart the task on its own; see ensureResumed().
// The budget is wall-clock: a slow-but-responsive RPC must not turn one proxy
// edit into a multi-second wait while the popup sits on sendMessage().
const RESUME_POLL_MS = 150;
const RESUME_BUDGET_MS = 1200;
// The repair (unpause) gets at least this long even when the polling loop has
// consumed the whole budget: it is the operation that actually fixes the task.
const REPAIR_MIN_MS = 400;
// One wall-clock budget for the whole `applyTaskProxy` handler: the config read,
// the status read and the option change draw from it, and the resume repair is
// allowed a guaranteed window *after* it. The total must stay comfortably under
// the popup's SEND_MESSAGE_TIMEOUT_MS (8000), because that is the point at which
// the popup gives up and reports a failure the worker may still be completing.
// Worst case: PROXY_CONFIG_BUDGET_MS (1500, config) + HANDLER_BUDGET_MS (3000,
// status and option change share it; the option change has a REPAIR_MIN_MS floor
// *after* it, so 3400 together) + RESUME_BUDGET_MS (1200, repair loop) +
// REPAIR_MIN_MS (400, unpause) + REPAIR_MIN_MS (400, probe) = 6.9s, measured
// 6.4s against a hung daemon.
const HANDLER_BUDGET_MS = 3000;
// The handler's own bound on the config read. A cold worker (the popup woke it)
// reads storage on the very message that carries the proxy edit, and a profile
// that is slow to answer would otherwise add up to CONFIG_READ_TIMEOUT_MS (5s)
// *before* the deadline below even started — measured 9.5s end to end, past the
// popup's 8s timeout, so the popup reported "save failed" while the worker was
// still changing the daemon's state.
const PROXY_CONFIG_BUDGET_MS = 1500;
// Hard ceiling on how long `onDeterminingFilename` may hold the browser's download
// pipeline open. Must exceed the RPC timeout (3.5s) so a merely slow daemon still
// gets its answer, and stay well under the point where a user would call the
// download hung. It bounds how long the *browser* waits: the aria2 side keeps
// running after the watchdog releases the download, and whatever it creates then
// is cleaned up (see `isReleased()` in interceptDownload).
const SUGGEST_WATCHDOG_MS = 5000;
let lastNotify = { key: '', at: 0 };
// The config-unavailable notice is shown once per worker: the gates that would
// normally suppress it cannot be evaluated while the config is unknown.
let announcedConfigUnavailable = false;

function markHandled(id) {
  const now = Date.now();
  if (handledIds.size >= 20) {
    for (const [k, ts] of handledIds) {
      if (now - ts > HANDLED_TTL_MS) handledIds.delete(k);
    }
    while (handledIds.size >= 200) {
      handledIds.delete(handledIds.keys().next().value);
    }
  }
  handledIds.set(id, now);
}

function isHandled(id) {
  const ts = handledIds.get(id);
  if (!ts) return false;
  if (Date.now() - ts > HANDLED_TTL_MS) {
    handledIds.delete(id);
    return false;
  }
  return true;
}

// A storage read that never settles would otherwise pin `cfgPromise` for the
// worker's whole life: every later caller awaits the same dead promise, nothing
// re-reads, and interception stays silently disabled until the worker is torn
// down. Bounding the read turns "hung for ever" into "unknown for this event",
// which the next download retries.
const CONFIG_READ_TIMEOUT_MS = 5000;
// `contextMenus.removeAll()` has no timeout of its own; see setupContextMenu().
const MENU_SETUP_TIMEOUT_MS = 2000;

function withTimeout(promise, ms, onTimeout) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(onTimeout()), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(onTimeout()); }
    );
  });
}

function ensureConfig() {
  if (cachedCfg) return Promise.resolve(cachedCfg);
  if (!cfgPromise) {
    // Loop rather than a single re-read: two writes landing inside the first
    // read would otherwise leave a stale snapshot pinned, because the
    // storage.onChanged handler bails out while `cachedCfg` is still null.
    // Bounded so a runaway writer can never spin here forever.
    const readFresh = async () => {
      let cfg = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        const version = cfgVersion;
        try {
          cfg = await withTimeout(readConfig(), CONFIG_READ_TIMEOUT_MS, () => null);
        } catch {
          // A storage read can fail transiently (profile not ready right after
          // startup, lock contention). Treating that as "the config is the
          // defaults" would *pin* them: `cachedCfg` becomes non-null, nothing
          // re-reads, and the worker runs with interception re-enabled, the
          // user's excluded domains gone and the RPC endpoint reset. So the
          // failure is reported as `null` and the cache is left empty for the
          // next event. `configKnown` records that we are guessing.
          return null;
        }
        if (!cfg) return null;
        if (version === cfgVersion) return cfg;
      }
      // Every attempt raced a write. Caching the last snapshot anyway is what the
      // loop exists to prevent — it would pin a config that is already known to
      // be older than storage, with nothing left to invalidate it. Report the
      // read as unknown and let the next event retry.
      return null;
    };
    const p = readFresh()
      .then((cfg) => {
        if (!cfg) {
          // Guessing the config must never be *destructive*. The defaults turn
          // interception on with the factory exclusion list, so acting on them
          // would cancel and erase a browser download the user had explicitly
          // excluded, and send it to the factory endpoint instead of theirs.
          // Until a read succeeds, treat the config as unknown and let callers
          // fail closed (see interceptDownload()).
          configKnown = false;
          return { ...DEFAULT_CONFIG };
        }
        configKnown = true;
        announcedConfigUnavailable = false;
        cachedCfg = cfg;
        excludedSet = parseExcludedDomains(cfg.excludedDomains);
        return cfg;
      })
      .finally(() => {
        if (cfgPromise === p) cfgPromise = null;
      });
    cfgPromise = p;
  }
  return cfgPromise;
}

function getRpcClient(cfg) {
  const url = typeof cfg.rpcUrl === 'string' ? cfg.rpcUrl.trim() : '';
  const secret = typeof cfg.rpcSecret === 'string' ? cfg.rpcSecret.trim() : '';
  if (!cachedRpc || cachedRpc.url !== url || cachedRpc.secret !== secret) {
    cachedRpc = new Aria2RPC(url, secret);
  }
  return cachedRpc;
}

ext.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !hasConfigChanges(changes)) return;
  cfgVersion++;
  // A cold read re-checks cfgVersion when it resolves (see ensureConfig), so a
  // change that lands mid-read is already covered; dropping cfgPromise here
  // would only start a duplicate read.
  if (!cachedCfg) return;
  applyStorageChanges(cachedCfg, changes);
  if (changes.excludedDomains) {
    excludedSet = parseExcludedDomains(cachedCfg.excludedDomains);
  }
  // The RPC client is deliberately not invalidated here: `getRpcClient()` rebuilds
  // it whenever the endpoint or secret it holds differs from the config, so
  // clearing the cache would only cost a redundant object.
});

ensureConfig().catch(() => {});

function setupContextMenu() {
  if (menuSetupPromise) return menuSetupPromise;
  menuSetupPromise = (async () => {
    const createMenu = () => {
      try {
        // Firefox returns a promise here (rejects on duplicate ids); Chrome uses
        // the callback. Cover both so a failure never becomes an unhandled
        // rejection in the worker.
        const pending = ext.contextMenus.create(
          {
            id: 'send-to-aria2',
            title: t('contextMenuSend'),
            // `link` carries `info.linkUrl`; the media contexts carry `info.srcUrl`.
            // A right-click on an image or a video is the most common "download
            // this with aria2" gesture there is, and it used to offer no menu.
            contexts: ['link', 'image', 'video', 'audio']
          },
          () => { void ext.runtime?.lastError; }
        );
        pending?.catch?.(() => {});
      } catch {}
    };
    let removal = Promise.resolve(true);
    try {
      removal = Promise.resolve(ext.contextMenus.removeAll()).then(() => true, () => true);
    } catch {}
    // Bounded: a `removeAll()` that never settles (the API has been seen to hang
    // on a busy profile) would otherwise keep `menuSetupPromise` pending for the
    // worker's whole life, so every later onInstalled/onStartup would reuse the
    // same dead promise and the menu would never be created again.
    const settled = await withTimeout(removal, MENU_SETUP_TIMEOUT_MS, () => false);
    createMenu();
    if (!settled) {
      // The removal answered *after* our deadline — and `removeAll()` deletes
      // whatever exists at that moment, including the menu we just created. So
      // create it again once the removal has really finished; a duplicate id is
      // refused harmlessly, which is exactly the case where the first one
      // survived.
      removal.then(createMenu, createMenu);
    }
  })().finally(() => {
    menuSetupPromise = null;
  });
  return menuSetupPromise;
}

ext.runtime.onInstalled.addListener(setupContextMenu);
ext.runtime.onStartup?.addListener(setupContextMenu);

function isDownloadExcluded(item, parsedFinalUrl) {
  if (!excludedSet.size) return false;
  if (parsedFinalUrl?.hostname && isHostExcluded(excludedSet, parsedFinalUrl.hostname)) return true;
  if (item?.finalUrl && item?.url && item.url !== item.finalUrl) {
    const parsedInitial = parseSupportedUrl(item.url);
    if (parsedInitial?.hostname && isHostExcluded(excludedSet, parsedInitial.hostname)) return true;
  }
  return false;
}

async function buildHeaders(url, referer, forwardCookies, { incognito = false, cookieStoreId = '' } = {}) {
  const headers = [];
  const parsedTarget = parseHttpUrl(url);
  if (!parsedTarget) return headers;

  const parsedRef = parseHttpUrl(referer);
  if (parsedRef && !(parsedRef.protocol === 'https:' && parsedTarget.protocol === 'http:')) {
    parsedRef.hash = '';
    parsedRef.username = '';
    parsedRef.password = '';
    // Browsers default to strict-origin-when-cross-origin, but a raw Referer
    // header sent to aria2 has no such policy: passing the full page URL to a
    // third-party host would leak the path and query string (session ids,
    // tokens). Same-origin downloads keep the full referer so hotlink
    // protection still works; cross-origin ones only get the bare origin.
    const sameOrigin = parsedRef.origin === parsedTarget.origin;
    const safeReferer = sanitizeHeaderValue(sameOrigin ? parsedRef.href : `${parsedRef.origin}/`);
    if (safeReferer) headers.push(`Referer: ${safeReferer}`);
  }

  if (forwardCookies && ext.cookies) {
    // Chromium DownloadItem omits cookieStoreId; skip cookie forwarding in incognito
    // to prevent leaking standard-profile cookies into private downloads.
    if (incognito && !cookieStoreId) return headers;
    try {
      if (await hasCookiePermission()) {
        parsedTarget.hash = '';
        parsedTarget.username = '';
        parsedTarget.password = '';
        const targetHref = parsedTarget.href;
        const query = cookieStoreId ? { url: targetHref, storeId: cookieStoreId } : { url: targetHref };
        // `getAll({url})` returns exactly the cookies a browser would send to
        // *this* target, so forwarding them is the target's own entitlement —
        // including the common cases where the referrer is a different host
        // (a CDN such as files.example.com served from www.example.com) or a
        // different scheme (an http page downloading over https). Gating this on
        // the referrer's origin silently broke both and turned a working
        // login-gated download into a login wall.
        //
        // Residual risk, which no referrer comparison can remove: aria2 applies
        // the `header` option to every request in the download group, so if the
        // target itself redirects cross-origin, those cookies go along. That is
        // a limitation of aria2's static per-download headers; the feature is
        // opt-in (`forwardCookies` defaults to off) and this is the only way to
        // reach a session-gated URL at all. Only forward cookies that are
        // actually scoped to the target.
        const cookies = await ext.cookies.getAll(query);
        if (cookies?.length) {
          const pairs = [];
          for (const c of cookies) {
            const name = sanitizeHeaderValue(c.name);
            const value = sanitizeHeaderValue(c.value);
            if (name) pairs.push(`${name}=${value}`);
          }
          if (pairs.length) headers.push(`Cookie: ${pairs.join('; ')}`);
        }
      }
    } catch {}
  }
  return headers;
}

function notify(title, message) {
  try {
    const safeTitle = String(title || t('extName'));
    const safeMessage = String(message || t('errUnknown'));
    // An unreachable aria2 makes every intercepted download report the same
    // failure; suppress identical popups so the user does not get a storm.
    const key = `${safeTitle}\u0000${safeMessage}`;
    const now = Date.now();
    if (key === lastNotify.key && now - lastNotify.at < NOTIFY_DEDUPE_MS) return;
    lastNotify = { key, at: now };

    if (!notifyIconUrl) notifyIconUrl = ext.runtime.getURL('icons/icon128.png');
    const res = ext.notifications.create({
      type: 'basic',
      iconUrl: notifyIconUrl,
      title: safeTitle,
      message: safeMessage
    });
    res?.catch?.(() => {});
  } catch {}
}

/**
 * Queue one download and return the gid aria2 assigned.
 *
 * Throws when the task was definitively not created. A lost reply is reconciled
 * before that decision, so a timeout never becomes a silent second copy.
 */
async function dispatchToAria2(url, { filename = '', referer = '', incognito = false, cookieStoreId = '' } = {}) {
  const cleanUrl = typeof url === 'string' ? url.trim() : '';
  if (!isSupportedDownloadUrl(cleanUrl)) throw new Error(t('errUnsupportedUrl'));

  const cfg = await ensureConfig();
  // An unknown config means the endpoint, the secret and the proxy are all
  // guesses. Sending the user's link to the factory endpoint (with their cookies
  // and without their token) is worse than refusing: report it so the popup or
  // notification can say so.
  if (!configKnown) throw new Error(t('errConfigUnavailable'));
  const rpc = getRpcClient(cfg);
  const options = {};
  if (filename) options.out = filename;

  const globalProxy = getSafeProxy(cfg.globalProxy);
  if (globalProxy) options['all-proxy'] = globalProxy;

  const headers = await buildHeaders(cleanUrl, referer, cfg.forwardCookies, { incognito, cookieStoreId });
  if (headers.length) options.header = headers;

  // `addUri()` chooses the gid up front and reconciles a lost reply, so a
  // timeout never becomes a silent second copy — see lib/rpc.js.
  const gid = await rpc.addUri(cleanUrl, options);
  // Keep the request headers so the popup can replay them when this task fails and
  // is retried: aria2 keeps them only inside the task, and `getOption` does not
  // answer for a stopped gid. Memory-only and bounded; a failure here must never
  // affect the download, so it is not awaited.
  if (headers.length) rememberTaskHeaders(gid, headers).catch(() => {});
  return { gid, label: filename || (cleanUrl.length > 60 ? `${cleanUrl.slice(0, 59)}…` : cleanUrl) };
}

/**
 * Announce a task that aria2 accepted.
 *
 * Deliberately separate from `dispatchToAria2()`: the caller may still decide the
 * browser should keep the file, and `fallBackToBrowser()` then deletes that same
 * task. Announcing success inside the dispatch told the user the file had gone to
 * aria2 exactly when the extension was about to remove it.
 */
function notifyAdded(label) {
  notify(t('extName'), t('notifyAdded', label));
}

/**
 * aria2 treats `all-proxy` as a *pending* option for a running group: it pauses
 * the group, swaps the option and restarts it on its own (ChangeOptionRpcMethod
 * -> restartRequested). Pausing it again from here would drop the connection a
 * second time, and the follow-up `unpause` would then race that restart and
 * report a bogus "could not resume". So wait for the transition to settle and
 * only unpause when aria2 parked the group in the queue for good.
 *
 * Resolves with one of three outcomes, because "we could not read anything" and
 * "the task is parked" are different facts and the popup gives different advice
 * for each:
 *   * `'resumed'` — the task is (or is about to be) running again;
 *   * `'parked'` — it was observed paused and the unpause did not take;
 *   * `'unknown'` — no status was ever read, so nothing was observed. This used
 *     to be reported as a plain `false`, which made the popup tell the user to
 *     resume the task manually on the strength of zero observations — and
 *     pressing Resume on an active task is an aria2 error.
 */
async function ensureResumed(client, gid, deadline = Date.now() + RESUME_BUDGET_MS) {
  // Checking the budget before each request is not enough: a single getStatus
  // may burn the full RPC timeout (3.5s), so an unresponsive aria2 turned a
  // 1.2s budget into ~7s while the popup sat on sendMessage() with the card
  // disabled. The signal is what actually bounds each request.
  const remaining = () => Math.max(0, deadline - Date.now());
  // One controller for the whole helper. It is NOT the handler's controller: that
  // one is aborted by the handler-level timer the moment the budget expires, and
  // reusing it would make every request here fail instantly — including the
  // status read whose "paused" observation is the whole point of this helper.
  const controller = new AbortController();
  const signal = controller.signal;
  // Whether the last thing we actually saw was "paused". This is what decides
  // the unpause: exiting the loop is not evidence of anything on its own.
  let sawPaused = false;

  // The controller is only aborted in the `finally` below, so without a timer
  // each read was bounded only by the RPC's own 3.5s timeout — the loop could
  // overrun the budget by a full timeout (measured 3503ms against 1200ms).
  const budgetTimer = setTimeout(() => controller.abort(), Math.max(0, remaining()));

  try {
    for (;;) {
      if (remaining() <= 0) break;
      const live = await client.getStatus(gid, signal).catch(() => null);
      // An unreadable read says nothing about the task, but it must not discard a
      // "paused" we already confirmed: the repair below is exactly what that
      // observation is for, and bailing here left the task parked with no
      // unpause at all.
      if (!live) {
        if (sawPaused) break;
        return 'unknown';
      }
      const status = typeof live.status === 'string' ? live.status : '';
      // A readable status that is not "paused" means aria2 is done with it:
      // restarting, queued, finished or already gone. None of those need an
      // unpause. An answer *without* a status says nothing at all, so it is
      // treated like an unreadable read rather than as evidence of a resume —
      // the same rule the probe after `unpause` follows.
      if (!status) {
        if (sawPaused) break;
        return 'unknown';
      }
      if (status !== 'paused') return 'resumed';
      sawPaused = true;
      // Never sleep past the deadline: the loop must not overshoot the budget by
      // a whole poll interval either.
      const pause = Math.min(RESUME_POLL_MS, remaining());
      if (pause <= 0) break;
      await new Promise(r => setTimeout(r, pause));
    }

    // The loop exits either because the budget ran out or because it had nothing
    // left to wait for. Only a *definitively observed* "paused" justifies an
    // unpause — that is the case this helper exists for: aria2 parked the group
    // in the queue instead of restarting it. Without an observation we know
    // nothing, and guessing would either revive a task the user paused on
    // purpose or report success we never confirmed.
    if (!sawPaused) return 'unknown';
    // The unpause is the actual repair, so it gets its own bounded window rather
    // than inheriting an already-exhausted budget — otherwise the polling loop
    // would consume the whole budget and the repair could never run. It cannot
    // reuse `signal`: the `finally` below aborts that as soon as this function
    // returns, and the popup's handler-level timer may have fired already. A
    // dedicated timeout is what actually bounds a hung `unpause` (measured ~4.7s
    // against a 1.2s budget before this).
    const repairTimeout = Math.max(REPAIR_MIN_MS, Math.min(RESUME_BUDGET_MS, remaining()));
    const repair = new AbortController();
    const repairTimer = setTimeout(() => repair.abort(), repairTimeout);
    try {
      await client.unpause(gid, repair.signal);
      return 'resumed';
    } catch {
      // Refused — most often because it left the paused state in the meantime,
      // which is the restart we were waiting for rather than a failure. So read
      // the status again: a readable non-paused status is a resume, a readable
      // "paused" is a parked task, and an unreadable one stays unknown.
      //
      // This read needs its OWN controller. `repair.signal` is already aborted on
      // the timeout path, and `rpc.call` throws before sending anything when its
      // signal is aborted, so reusing it short-circuited the read and this branch
      // could never observe anything — which made the "it left the paused state by
      // itself" case structurally unreachable and reported a definitive `false`
      // with zero reads after the unpause.
      const probe = new AbortController();
      const probeTimer = setTimeout(() => probe.abort(), REPAIR_MIN_MS);
      try {
        const live = await client.getStatus(gid, probe.signal).catch(() => null);
        const status = typeof live?.status === 'string' ? live.status : '';
        if (status === '') return 'unknown';
        return status === 'paused' ? 'parked' : 'resumed';
      } finally {
        clearTimeout(probeTimer);
      }
    } finally {
      clearTimeout(repairTimer);
    }
  } finally {
    clearTimeout(budgetTimer);
    controller.abort();
  }
}

async function handleApplyTaskProxy({ gid, proxy }) {
  if (typeof gid !== 'string' || !gid) throw new Error(t('errBadRpcResponse'));
  // A non-string `proxy` must be *rejected*, not read as "clear the proxy".
  // `validateProxy()` maps every non-string to the empty proxy, which is the
  // right rule for the options form (there is nothing to write) but wrong for a
  // handler that mutates daemon state: a malformed `{type:'applyTaskProxy', gid}`
  // message used to send `all-proxy: ''` and answer `{ok:true}`, silently wiping
  // a running task's proxy. `popup.js` happens to guard this on its own side, but
  // a mutation must not depend on its caller having done so.
  if (typeof proxy !== 'string') throw new Error(t('errInvalidProxy'));
  const check = validateProxy(proxy);
  if (!check.ok) throw new Error(t(check.errorKey));

  // The config read is bounded by this handler's own budget, not by the 5s the
  // rest of the worker allows: on a cold worker this is the first thing the
  // message does, and a slow profile would otherwise push the whole handler past
  // the popup's sendMessage timeout (see PROXY_CONFIG_BUDGET_MS). An unknown
  // config fails closed, exactly as it does everywhere else in this file.
  const cfg = await withTimeout(ensureConfig(), PROXY_CONFIG_BUDGET_MS, () => null);
  // Same rule as dispatchToAria2: never mutate a task through a guessed endpoint.
  if (!cfg || !configKnown) throw new Error(t('errConfigUnavailable'));
  const rpc = getRpcClient(cfg);

  // Decide from the *live* status, not from the popup's snapshot: the popup's
  // last poll can be a couple of seconds stale, and aria2 only restarts a group
  // that was active when changeOption landed. If the popup saw "waiting" but the
  // group had already started, trusting it would leave the task parked in
  // "paused" while the toast claimed the proxy was applied. Reading the status
  // here also keeps the "never revive a task the user paused on purpose" rule:
  // a genuinely paused task reports "paused" and is left alone.
  // The whole handler runs inside the popup's sendMessage() await with the card
  // disabled, so it gets one wall-clock budget that covers every request it
  // makes — not a budget per helper. A single hung `getStatus` would otherwise
  // stall the UI for its own RPC timeout before ensureResumed() even started.
  //
  // This has to be a real deadline that later steps *consume*, not one each step
  // resets. It used to be passed as `Math.max(deadline, Date.now() + BUDGET)`,
  // which always evaluates to the second operand — so every step got a fresh
  // budget and the measured worst case ran to ~2.8s (and ~8.2s with a hung status
  // read plus a slow config read), past the popup's own 8s sendMessage timeout.
  // The popup then reported "save failed" while the worker was still going.
  const deadline = Date.now() + HANDLER_BUDGET_MS;
  const remaining = () => Math.max(0, deadline - Date.now());
  // The resume repair is the step that actually fixes a parked task, so it must
  // never be skipped just because the two pre-calls consumed the budget: that is
  // how the popup ended up telling the user "could not be resumed automatically,
  // please resume it manually" for a task that had been running the whole time
  // (and pressing Resume on an active task is an aria2 error). It therefore gets
  // a guaranteed window of its own *after* the deadline; the worst case is
  // documented next to the constants above and stays inside the popup's 8s.
  const resumeDeadline = () => Math.max(deadline, Date.now() + RESUME_BUDGET_MS);
  const controller = new AbortController();
  const { signal } = controller;
  // A per-request signal alone does not bound the handler: each request would
  // still sit through its own RPC timeout before the budget was re-checked. The
  // timer is what actually cuts a hung aria2 off at the deadline.
  const timer = setTimeout(() => controller.abort(), HANDLER_BUDGET_MS);
  try {
    const before = await rpc.getStatus(gid, signal).catch(() => null);
    // An unreadable status is NOT evidence that the task is running. Falling back
    // to the popup's last-poll snapshot made a single failed read authoritative:
    // ensureResumed() then saw "paused" and unpaused a task the user had
    // deliberately paused, while reporting success. When we cannot read the
    // status we still apply the option, but never take the resume path.
    const wasActive = before ? before.status === 'active' : false;

    // `changeOption` gets its own controller. Sharing the handler-wide one means
    // a `getStatus` that burns the whole budget aborts the shared signal, and the
    // option is then never sent at all — rpc.js rethrows the AbortError, and the
    // popup surfaces the raw DOMException text ("Aborted") instead of the proxy
    // change or a translated timeout. It also made the documented "we could not
    // read the status, but still apply the option" branch below unreachable on
    // exactly the timeout path that motivates it.
    const apply = new AbortController();
    // Bounded by what is *left* of the handler budget, with `REPAIR_MIN_MS` as a
    // floor so the option change is never skipped entirely on a slow daemon.
    const applyTimer = setTimeout(
      () => apply.abort(),
      Math.min(HANDLER_BUDGET_MS, Math.max(REPAIR_MIN_MS, remaining()))
    );
    // Whether the option was actually applied. A timeout here is *not* a refusal:
    // `applyTimer` is shorter than the RPC's own timeout (3.5s), so any daemon
    // that takes between the two has already received and applied `changeOption`
    // — only the reply was cut off. aria2 pauses the group while it swaps
    // `all-proxy`, so rejecting here skipped the resume repair on exactly the path
    // that needs it and left a running task parked while the popup said "save
    // failed". The timeout therefore falls through to the same "applied, but not
    // confirmed" result the unreadable-status path returns.
    let optionApplied = true;
    try {
      await rpc.changeOption(gid, { 'all-proxy': check.value }, apply.signal);
    } catch (err) {
      // "Unknown", not "failed": keep going so the resume repair still runs. That
      // covers the timeout above *and* every outcome where the request may have
      // reached the daemon and only the answer was lost — a connection the daemon
      // dropped while it swapped the option, a reverse proxy's error page. Treating
      // those as failures skipped the repair on exactly the path that needs it:
      // aria2 pauses the group to swap `all-proxy`, so a running task stayed parked
      // while the popup said "save failed". Only a refusal — aria2's own error
      // object, or a 401 from its RPC layer — proves the option was not applied.
      if (err?.isRefusal || err?.isUnsent) {
        throw err;
      }
      optionApplied = false;
    } finally {
      clearTimeout(applyTimer);
    }

    // The popup's last-poll snapshot is deliberately not used as evidence: it can
    // be seconds stale, and treating it as such is what caused a deliberately
    // paused task to be revived. Only a live "active" read justifies the resume
    // dance.
    //
    // When the status could not be read at all we have observed nothing, so the
    // result must not claim a resume either: aria2 pauses the group on
    // `changeOption` and restarts it itself, and the popup only warns on
    // `resumed === false`. Reporting `true` there told the user everything was
    // fine while the task could be sitting parked.
    // The option may or may not have landed, and the task may be parked: run the
    // repair when we were confident it was active, and report the uncertainty
    // rather than claiming success.
    //
    // This must be checked BEFORE the unreadable-status branch. That branch used
    // to return first, so a run where `getStatus` failed *and* `changeOption`'s
    // reply was lost came back as a plain `{resumed:false}` with no `unconfirmed`
    // — and the popup then said "applied, but the task could not be resumed,
    // please resume it manually" for an operation the worker itself logs as
    // unknown. Pressing Resume on an active task is an aria2 error, so that
    // advice can be actively wrong.
    if (!optionApplied) {
      const repaired = wasActive ? await ensureResumed(rpc, gid, resumeDeadline()) : 'unknown';
      return { proxy: check.value, resumed: repaired === 'resumed', unconfirmed: true };
    }
    // The status could not be read, so nothing was observed: aria2 pauses the
    // group while it swaps `all-proxy` and restarts it itself, and there is no
    // evidence either way. Reporting a definite `resumed: false` made the popup
    // say "applied, but the task could not be resumed, please resume it manually"
    // for a task that was most likely running — and pressing Resume on an active
    // task is an aria2 error. The sibling branch above already answers
    // `unconfirmed` for exactly this "we observed nothing" state; this one has to
    // agree.
    if (!before) return { proxy: check.value, resumed: false, unconfirmed: true };
    // `ensureResumed` gets the same guaranteed floor as the repair above; see
    // `resumeDeadline()`. Budgeting exists to bound an *unresponsive* daemon, not
    // to refuse to look.
    const outcome = wasActive ? await ensureResumed(rpc, gid, resumeDeadline()) : 'resumed';
    // 'unknown' (no status was ever read) must not turn into the popup's
    // "please resume it manually" advice: see ensureResumed().
    return outcome === 'unknown'
      ? { proxy: check.value, resumed: false, unconfirmed: true }
      : { proxy: check.value, resumed: outcome === 'resumed' };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id !== ext.runtime.id) return;
  if (msg?.type !== 'applyTaskProxy') return;
  handleApplyTaskProxy(msg).then(
    (res) => sendResponse({ ok: true, ...res }),
    (err) => sendResponse({ ok: false, error: getErrorMessage(err, t('errUnknown')) })
  );
  return true;
});

ext.contextMenus.onClicked.addListener(async (info, tab) => {
  const target = info.linkUrl || info.srcUrl || '';
  if (info.menuItemId !== 'send-to-aria2' || !target) return;
  if (!isSupportedDownloadUrl(target)) {
    notify(t('extName'), t('errUnsupportedUrl'));
    return;
  }
  try {
    const { label } = await dispatchToAria2(target, {
      referer: tab?.url || '',
      incognito: Boolean(tab?.incognito),
      cookieStoreId: tab?.cookieStoreId || ''
    });
    // The context-menu path never hands the download back, so success is settled
    // the moment the add returns.
    notifyAdded(label);
  } catch (err) {
    notify(t('notifyConnectFailed'), getErrorMessage(err, t('errUnknown')));
  }
});

function getCandidateUrl(item) {
  if (!item || item.id == null || isHandled(item.id)) return null;
  if (item.state && item.state !== 'in_progress') return null;
  return parseSupportedUrl(item.finalUrl || item.url);
}

function shouldInterceptSync(item, parsedUrl, cfg) {
  if (!cfg?.interceptEnabled || !parsedUrl || isDownloadExcluded(item, parsedUrl)) return false;
  // cfg comes from normalizeConfig(), so minSizeMB is already a clamped number.
  const minBytes = cfg.minSizeMB * 1024 * 1024;
  if (minBytes <= 0) return true;
  // `totalBytes` is how much was *received*, not the file size, so it must not
  // be used as a fallback here: an unknown size always intercepts.
  const fileSize = Number(item.fileSize);
  const known = Number.isFinite(fileSize) && fileSize > 0;
  return !(known && fileSize < minBytes);
}

/**
 * Hand a download back to the browser and drop the aria2 copy, if any.
 *
 * Used by every path that decides the browser should keep the file. `holdSuggest`
 * is true on the Chromium path, where the download was never paused and the
 * listener releases it through `suggest()`; on the Firefox path it was paused and
 * has to be resumed explicitly.
 */
async function fallBackToBrowser(item, gid, holdSuggest) {
  // Drop the aria2 duplicate first: if this fails the user keeps both copies,
  // which is recoverable; leaving the browser copy cancelled is not.
  if (gid) {
    // Never aim the cleanup at a *guessed* endpoint. `ensureConfig()` substitutes
    // the factory defaults when storage is unreadable, and removing a gid from
    // whatever daemon happens to answer there is the same fail-open the rest of
    // this file refuses.
    const cfg = await ensureConfig();
    if (configKnown) {
      // A *refusal* means aria2 has no such download any more (it finished, or the
      // record is gone) — which is the state this cleanup wants, so it must not be
      // announced as a leftover duplicate. Only an outcome we cannot interpret
      // (transport failure, timeout, garbage) leaves a possible duplicate behind.
      const outcome = await getRpcClient(cfg).remove(gid).then(() => 'removed', (err) => (err?.isRefusal ? 'gone' : 'unknown'));
      if (outcome === 'unknown') {
        // "Recoverable" only if the user knows. A `forceRemove` that fails leaves
        // an aria2 task the user never asked for, downloading the same file a
        // second time (or already finished, as a stray record) — and every other
        // path here announced itself, so this one was the only silent double
        // download. `notify()` dedupes for 8s, so a burst of fallbacks is one
        // popup, not a storm.
        notify(t('notifyFallbackTitle'), t('notifyDuplicateLeft'));
      }
    }
  }
  if (!holdSuggest) {
    await ext.downloads.resume(item.id).catch(() => {});
  }
}

async function interceptDownload(item, parsedUrl, holdSuggest = false, prechecked = false, isReleased = null) {
  if (!prechecked) {
    const cfg = await ensureConfig();
    if (!configKnown) {
      // Failing closed is right — the defaults would send the user's download to
      // the factory endpoint — but it must not be invisible: without this every
      // download silently stayed in the browser while the user believed
      // interception was on. The gates cannot be evaluated without the config
      // (so this fires even for a download the user would not have intercepted),
      // which is why it is announced once per worker rather than per download.
      if (!announcedConfigUnavailable) {
        announcedConfigUnavailable = true;
        notify(t('notifyFallbackTitle'), t('errConfigUnavailable'));
      }
      return false;
    }
    if (isHandled(item.id) || !shouldInterceptSync(item, parsedUrl, cfg)) return false;
  }

  markHandled(item.id);
  // Ownership is settled the moment the watchdog releases the download: the
  // browser is already running it, so anything this function does from here on
  // can only make things worse. Bailing *before* the pause/dispatch matters
  // because `ensureConfig()` (up to 5s) + `addUri` (3.5s) + a reconciliation probe
  // (3.5s) can outlast the 5s watchdog by seconds — the old order created an
  // aria2 task and then force-removed it, which cost the daemon a real download
  // attempt (partial file, `.aria2` control file, bandwidth racing the browser
  // copy) and, if that cleanup failed, left two copies of the file with no
  // notification either way.
  if (isReleased?.()) return false;
  const targetUrl = item.finalUrl || item.url;

  if (!holdSuggest) {
    try {
      await ext.downloads.pause(item.id);
    } catch {}
  }

  try {
    const filename = extractFilename(item.filename);
    const { gid, label } = await dispatchToAria2(targetUrl, {
      filename,
      referer: item.referrer || '',
      incognito: Boolean(item.incognito),
      cookieStoreId: item.cookieStoreId || ''
    });
    // The suggest() watchdog may have released the download to the browser while
    // this was in flight. Cancelling it now would destroy a download the user can
    // already see running, so the aria2 copy is dropped and nothing is announced.
    if (isReleased?.()) {
      await fallBackToBrowser(item, gid, holdSuggest);
      return false;
    }
    const canceled = await ext.downloads.cancel(item.id).then(() => true, () => false);
    if (canceled) {
      // Re-check after the await. The watchdog can fire *during* `cancel()`, and
      // the release it performed would then be undone by the `erase()` below: the
      // download starts (resumed by the watchdog) and immediately vanishes. The
      // earlier check cannot see that, because it runs before the await.
      //
      // This branch must NOT fall back to the browser. It is not the same
      // situation as the pre-cancel check above: `cancel()` has already won, so
      // the browser copy is dead and the aria2 task is the only copy left.
      // Dropping the aria2 task here deleted the file from both sides at once —
      // the download started (the watchdog's `suggest()`), then vanished, with no
      // notification at all. Keep the aria2 task and report it as the success it
      // is: this is exactly what the interception was for. `resume()` is not an
      // alternative, because the item was cancelled rather than paused and
      // `downloads.resume` only revives a `downloads.pause`.
      if (isReleased?.()) {
        notifyAdded(label);
        return true;
      }
      await ext.downloads.erase({ id: item.id }).catch(() => {});
      // Ownership is settled: only now is the task really aria2's, so only now is
      // "Task added" true. Announcing it earlier told the user the file had gone
      // to aria2 on the very paths that then deleted it again.
      notifyAdded(label);
      return true;
    }
    // The browser download survived the cancel: hand it back to the user and
    // drop the aria2 duplicate so the file is not downloaded twice.
    await fallBackToBrowser(item, gid, holdSuggest);
    return false;
  } catch (err) {
    await fallBackToBrowser(item, '', holdSuggest);
    notify(t('notifyFallbackTitle'), t('notifyFallbackBody', getErrorMessage(err, t('errUnknown'))));
    return false;
  }
}

if (ext.downloads.onDeterminingFilename) {
  ext.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const safeSuggest = () => {
      try { suggest(); } catch {}
    };
    // With no cached config there is nothing to decide synchronously, so fall
    // through to the async path: it re-reads storage (the failure that made the
    // config unknown may well be gone) and only fails closed if the read fails
    // again. Bailing here instead would leave interception off until some
    // unrelated storage event happened to arrive.
    if (cachedCfg && !cachedCfg.interceptEnabled) {
      safeSuggest();
      return;
    }
    const parsedUrl = getCandidateUrl(item);
    if (!parsedUrl) {
      safeSuggest();
      return;
    }
    const warmChecked = Boolean(cachedCfg);
    if (warmChecked && !shouldInterceptSync(item, parsedUrl, cachedCfg)) {
      safeSuggest();
      return;
    }
    // Chrome's contract: "the DownloadItem will not complete until all listeners
    // have called suggest". Returning `true` means the browser will NOT
    // auto-suggest for us, so a listener that never calls it leaves the download
    // pending for ever — no error, no file, nothing in the UI to explain it.
    //
    // Today that window is real but bounded: a daemon that accepts the connection
    // and never answers holds the chain for the full RPC timeout (measured
    // ~3.5s), and a service worker killed inside that window (memory pressure,
    // extension update, profile shutdown) never suggests at all. A watchdog makes
    // the worst case "the download falls back to the browser after 5s" instead of
    // "the download never completes". `finish` guarantees exactly one suggest(),
    // which the contract also requires.
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      fn();
    };
    const watchdog = setTimeout(() => finish(safeSuggest), SUGGEST_WATCHDOG_MS);
    // `settled` means the download was already released to the browser (by the
    // watchdog or by a previous outcome), so the interception must stop touching
    // it. Without this, a watchdog release followed by a late `cancel()` left the
    // user with a download that started and then vanished — while the
    // "Task added" notification still claimed it was in aria2.
    const isReleased = () => settled;
    interceptDownload(item, parsedUrl, true, warmChecked, isReleased)
      .then((canceled) => finish(() => { if (!canceled) safeSuggest(); }), () => finish(safeSuggest));
    return true;
  });
} else {
  ext.downloads.onCreated.addListener((item) => {
    if (cachedCfg && !cachedCfg.interceptEnabled) return;
    const parsedUrl = getCandidateUrl(item);
    if (!parsedUrl) return;
    const warmChecked = Boolean(cachedCfg);
    if (warmChecked && !shouldInterceptSync(item, parsedUrl, cachedCfg)) return;
    // This path has no `suggest()` contract to hold open, but it *pauses* the
    // download first, and between that pause and the `resume()`/`cancel()` that
    // settles it sit unbounded awaits: the config read, the cookie permission
    // check, `cookies.getAll()` and the RPC call. Only the RPC has its own
    // timeout. Without a watchdog a hung cookie store or a service worker torn
    // down mid-flight leaves the download paused for ever, with no aria2 task and
    // no notification — the user just sees a download that never starts.
    //
    // The watchdog cannot simply cancel: the file may already be queued. Resuming
    // is always safe (resuming an unpaused download is a no-op) and it restores
    // the browser's own behaviour, which is the whole fallback promise.
    let settled = false;
    const watchdog = setTimeout(() => {
      if (settled) return;
      settled = true;
      ext.downloads.resume(item.id).catch(() => {});
    }, SUGGEST_WATCHDOG_MS);
    const isReleased = () => settled;
    interceptDownload(item, parsedUrl, false, warmChecked, isReleased)
      .catch(() => {})
      .finally(() => {
        settled = true;
        clearTimeout(watchdog);
      });
  });
}
