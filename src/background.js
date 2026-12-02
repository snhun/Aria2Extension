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
// Hard ceiling on how long `onDeterminingFilename` may hold the browser's download
// pipeline open. Must exceed the RPC timeout (3.5s) so a merely slow daemon still
// gets its answer, and stay well under the point where a user would call the
// download hung.
const SUGGEST_WATCHDOG_MS = 5000;
let lastNotify = { key: '', at: 0 };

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
          cfg = await readConfig();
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
        if (version === cfgVersion) return cfg;
      }
      return cfg;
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
  if (changes.rpcUrl || changes.rpcSecret) {
    cachedRpc = null;
  }
});

ensureConfig().catch(() => {});

function setupContextMenu() {
  if (menuSetupPromise) return menuSetupPromise;
  menuSetupPromise = (async () => {
    try {
      await ext.contextMenus.removeAll();
    } catch {}
    try {
      // Firefox returns a promise here (rejects on duplicate ids); Chrome uses
      // the callback. Cover both so a failure never becomes an unhandled
      // rejection in the worker.
      const pending = ext.contextMenus.create(
        {
          id: 'send-to-aria2',
          title: t('contextMenuSend'),
          contexts: ['link']
        },
        () => { void ext.runtime?.lastError; }
      );
      pending?.catch?.(() => {});
    } catch {}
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

  const gid = await rpc.addUri(cleanUrl, options);
  const label = filename || (cleanUrl.length > 60 ? `${cleanUrl.slice(0, 59)}…` : cleanUrl);
  notify(t('extName'), t('notifyAdded', label));
  return typeof gid === 'string' ? gid : '';
}

/**
 * aria2 treats `all-proxy` as a *pending* option for a running group: it pauses
 * the group, swaps the option and restarts it on its own (ChangeOptionRpcMethod
 * -> restartRequested). Pausing it again from here would drop the connection a
 * second time, and the follow-up `unpause` would then race that restart and
 * report a bogus "could not resume". So wait for the transition to settle and
 * only unpause when aria2 parked the group in the queue for good.
 *
 * Resolves `true` when the task is (or is about to be) running again, and
 * `false` when that could not be confirmed — an unreadable status is *not*
 * evidence of success, it only means we do not know.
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
        return false;
      }
      const status = typeof live.status === 'string' ? live.status : '';
      // Anything but "paused" means aria2 is done with it: restarting, queued,
      // finished or already gone. None of those need an unpause.
      if (status !== 'paused') return true;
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
    if (!sawPaused) return false;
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
      return true;
    } catch {
      // Refused because it left the paused state in the meantime: that is the
      // restart we were waiting for, not a failure. An unreadable status is not
      // evidence either way, so it stays "not confirmed".
      //
      // This read needs its OWN controller. `repair.signal` is already aborted on
      // the timeout path — the only path that reaches this catch — and `rpc.call`
      // throws before sending anything when its signal is aborted, so the read was
      // short-circuited and this branch could never observe anything. That made
      // the "it left the paused state by itself" case structurally unreachable and
      // reported a definitive `resumed: false` with zero reads after the unpause.
      const probe = new AbortController();
      const probeTimer = setTimeout(() => probe.abort(), REPAIR_MIN_MS);
      try {
        const live = await client.getStatus(gid, probe.signal).catch(() => null);
        const status = typeof live?.status === 'string' ? live.status : '';
        return status !== '' && status !== 'paused';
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
  const check = validateProxy(proxy);
  if (!check.ok) throw new Error(t(check.errorKey));

  const cfg = await ensureConfig();
  // Same rule as dispatchToAria2: never mutate a task through a guessed endpoint.
  if (!configKnown) throw new Error(t('errConfigUnavailable'));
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
  const deadline = Date.now() + RESUME_BUDGET_MS;
  const controller = new AbortController();
  const { signal } = controller;
  // A per-request signal alone does not bound the handler: each request would
  // still sit through its own RPC timeout before the budget was re-checked. The
  // timer is what actually cuts a hung aria2 off at the deadline.
  const timer = setTimeout(() => controller.abort(), RESUME_BUDGET_MS);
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
    const applyTimer = setTimeout(() => apply.abort(), Math.max(REPAIR_MIN_MS, RESUME_BUDGET_MS));
    try {
      await rpc.changeOption(gid, { 'all-proxy': check.value }, apply.signal);
    } catch (err) {
      // `rpc.call` deliberately rethrows the raw AbortError when *its own* signal
      // was aborted (that is right for a page teardown, where the caller wants to
      // know it was cancelled). Here the abort is our own deadline, so letting it
      // through surfaced the untranslated internal string "Aborted" in the popup
      // toast — and skipped the resume repair entirely, because the handler
      // rejected before reaching it. Report a real timeout instead.
      if (err?.name === 'AbortError') throw new Error(t('errTimeout'));
      throw err;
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
    if (!before) return { proxy: check.value, resumed: false };
    // `ensureResumed` gets a floor of its own, exactly like the repair does. The
    // shared deadline is taken *before* `getStatus`, so on a slow-but-healthy
    // daemon (600ms per call is ordinary for the remote setup the README
    // advertises) the two pre-calls consume the whole 1.2s budget and
    // `ensureResumed` returns at its first `remaining() <= 0` check without ever
    // reading the status. The popup then told the user "could not be resumed
    // automatically, please resume it manually" for a task that was running the
    // whole time — and pressing Resume on an active task is an aria2 error.
    // Budgeting exists to bound an *unresponsive* daemon, not to refuse to look.
    const resumeDeadline = Math.max(deadline, Date.now() + RESUME_BUDGET_MS);
    const resumed = wasActive ? await ensureResumed(rpc, gid, resumeDeadline) : true;
    return { proxy: check.value, resumed };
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
  if (info.menuItemId !== 'send-to-aria2' || !info.linkUrl) return;
  if (!isSupportedDownloadUrl(info.linkUrl)) {
    notify(t('extName'), t('errUnsupportedUrl'));
    return;
  }
  try {
    await dispatchToAria2(info.linkUrl, {
      referer: tab?.url || '',
      incognito: Boolean(tab?.incognito),
      cookieStoreId: tab?.cookieStoreId || ''
    });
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

async function interceptDownload(item, parsedUrl, holdSuggest = false, prechecked = false) {
  if (!prechecked) {
    const cfg = await ensureConfig();
    if (!configKnown) return false;
    if (isHandled(item.id) || !shouldInterceptSync(item, parsedUrl, cfg)) return false;
  }

  markHandled(item.id);
  const targetUrl = item.finalUrl || item.url;

  if (!holdSuggest) {
    try {
      await ext.downloads.pause(item.id);
    } catch {}
  }

  try {
    const filename = extractFilename(item.filename);
    const gid = await dispatchToAria2(targetUrl, {
      filename,
      referer: item.referrer || '',
      incognito: Boolean(item.incognito),
      cookieStoreId: item.cookieStoreId || ''
    });
    const canceled = await ext.downloads.cancel(item.id).then(() => true, () => false);
    if (canceled) {
      await ext.downloads.erase({ id: item.id }).catch(() => {});
      return true;
    }
    // The browser download survived the cancel: hand it back to the user and
    // drop the aria2 duplicate so the file is not downloaded twice.
    if (gid) {
      const cfg = await ensureConfig();
      await getRpcClient(cfg).remove(gid).catch(() => {});
    }
    // Firefox paused it above, and a failed cancel is not a reason to keep it
    // parked: with the aria2 copy gone, nobody would download the file. Chrome
    // never paused it and hands it back through suggest() instead.
    if (!holdSuggest) {
      await ext.downloads.resume(item.id).catch(() => {});
    }
    return false;
  } catch (err) {
    if (!holdSuggest) {
      await ext.downloads.resume(item.id).catch(() => {});
    }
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
    interceptDownload(item, parsedUrl, true, warmChecked)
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
    interceptDownload(item, parsedUrl, false, warmChecked).catch(() => {});
  });
}
