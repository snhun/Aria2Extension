/**
 * 后台 Service Worker（MV3 调度中枢）。
 *
 * 【第一性原理】后台只做三件必须脱离弹窗生命周期存活的事：
 * 1. 下载拦截（Chromium `onDeterminingFilename` / Firefox `onCreated`）：
 *    把浏览器下载安全移交给 Aria2，坚守“零丢失、零重复”与“配置未知则闭环拒绝（Fail-Closed）”。
 * 2. 右键菜单投递（`contextMenus`）：直投链接/图片/音视频到 Aria2，并按同源策略附带 Referer / Cookie。
 * 3. 单任务热切代理（`applyTaskProxy`）：弹窗可能随时关闭，而 Aria2 切换 `all-proxy` 会先暂停
 *    任务再自动重启，因此把“改选项 + 观察重启 + 必要时自动 unpause”的完整事务托管在后台，
 *    并用统一墙钟预算（Wall-Clock Budget）保证总耗时稳稳低于弹窗的 8s 消息超时。
 */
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
import { resolveWithTimeout, sleepAbortable, withAbortBudget } from './lib/async.js';
import { clearTaskHeaders, forgetTaskHeaders, rememberTaskHeaders } from './lib/headers.js';
import { t } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';

let cachedCfg = null;
let cfgPromise = null;
// 配置读取失败时为 false：绝不能凭出厂默认值拦截并取消用户的浏览器下载。
let configKnown = true;
let cfgVersion = 0;
let cachedRpc = null;
let excludedSet = new Set();
let menuSetupPromise = null;
let notifyIconUrl = '';

const handledIds = new Map();
const HANDLED_TTL_MS = 15000;
const NOTIFY_DEDUPE_MS = 8000;

// 单任务热切代理的墙钟时间预算（总最坏耗时 <= 6.9s，稳稳低于弹窗 8s 超时）：
// PROXY_CONFIG_BUDGET_MS (1.5s) + HANDLER_BUDGET_MS (3.0s) + REPAIR_MIN_MS (0.4s)
// + RESUME_BUDGET_MS (1.2s) + REPAIR_MIN_MS (0.4s) + REPAIR_MIN_MS (0.4s) = 6.9s。
const RESUME_POLL_MS = 150;
const RESUME_BUDGET_MS = 1200;
const REPAIR_MIN_MS = 400;
const HANDLER_BUDGET_MS = 3000;
const PROXY_CONFIG_BUDGET_MS = 1500;

// 拦截看门狗上限（5s > RPC 3.5s 超时）：避免慢节点或异常 Worker 永久卡死浏览器下载管线。
const SUGGEST_WATCHDOG_MS = 5000;
const CONFIG_READ_TIMEOUT_MS = 5000;
const COOKIE_READ_TIMEOUT_MS = 1500;
const MENU_SETUP_TIMEOUT_MS = 2000;

let lastNotify = { key: '', at: 0 };
// 配置未知提示在单次 Worker 生命周期内只弹一次，防止连续下载产生通知风暴。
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

/**
 * 惰性加载并缓存配置（并发复用同一个 Promise）。
 * - 乐观版本校验（`cfgVersion`）：防止读取期间发生 `storage.onChanged` 导致缓存钉死旧快照；
 * - 失败或超时绝不缓存默认值，仅置 `configKnown = false`，等待下次事件重试。
 */
function ensureConfig() {
  if (cachedCfg) return Promise.resolve(cachedCfg);
  if (!cfgPromise) {
    const readFresh = async () => {
      let cfg = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        const version = cfgVersion;
        cfg = await resolveWithTimeout(readConfig(), CONFIG_READ_TIMEOUT_MS, () => null);
        if (!cfg) return null;
        if (version === cfgVersion) return cfg;
      }
      return null;
    };
    const p = readFresh()
      .then((cfg) => {
        if (!cfg) {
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
  if (!cachedCfg) return;
  applyStorageChanges(cachedCfg, changes);
  if (changes.excludedDomains) {
    excludedSet = parseExcludedDomains(cachedCfg.excludedDomains);
  }
  if (changes.rpcUrl || changes.rpcSecret) {
    cachedRpc = null;
  }
  if (changes.forwardCookies && !cachedCfg.forwardCookies) {
    clearTaskHeaders().catch(() => {});
  }
});

ensureConfig().catch(() => {});

/**
 * 注册“发送到 Aria2”右键菜单（覆盖链接、图片、视频、音频）。
 * 对 `removeAll()` 加超时边界，并在其超时后补建一次，兼容 Chrome 回调与 Firefox Promise。
 */
function setupContextMenu() {
  if (menuSetupPromise) return menuSetupPromise;
  menuSetupPromise = (async () => {
    const createMenu = () => {
      try {
        const pending = ext.contextMenus.create(
          {
            id: 'send-to-aria2',
            title: t('contextMenuSend'),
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
    const settled = await resolveWithTimeout(removal, MENU_SETUP_TIMEOUT_MS, () => false);
    createMenu();
    if (!settled) {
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

/**
 * 构造发送给 Aria2 的最小必要请求头（Referer 与可选 Cookie）。
 * Referer 遵守 `strict-origin-when-cross-origin`；Cookie 仅在授权且非无痕缺 storeId 时读取。
 */
async function buildHeaders(url, referer, forwardCookies, { incognito = false, cookieStoreId = '' } = {}) {
  const headers = [];
  const parsedTarget = parseHttpUrl(url);
  if (!parsedTarget) return headers;

  const parsedRef = parseHttpUrl(referer);
  if (parsedRef && !(parsedRef.protocol === 'https:' && parsedTarget.protocol === 'http:')) {
    parsedRef.hash = '';
    parsedRef.username = '';
    parsedRef.password = '';
    const sameOrigin = parsedRef.origin === parsedTarget.origin;
    const safeReferer = sanitizeHeaderValue(sameOrigin ? parsedRef.href : `${parsedRef.origin}/`);
    if (safeReferer) headers.push(`Referer: ${safeReferer}`);
  }

  if (forwardCookies && ext.cookies) {
    if (incognito && !cookieStoreId) return headers;
    try {
      if (await resolveWithTimeout(hasCookiePermission(), COOKIE_READ_TIMEOUT_MS, () => false)) {
        parsedTarget.hash = '';
        parsedTarget.username = '';
        parsedTarget.password = '';
        const targetHref = parsedTarget.href;
        const query = cookieStoreId ? { url: targetHref, storeId: cookieStoreId } : { url: targetHref };
        const cookies = await resolveWithTimeout(ext.cookies.getAll(query), COOKIE_READ_TIMEOUT_MS, () => []);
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

/** 把单个链接投递到 Aria2 并返回 `{ gid, label }`，同时在内存级记忆其请求头供重试使用。 */
async function dispatchToAria2(url, { filename = '', referer = '', incognito = false, cookieStoreId = '' } = {}) {
  const cleanUrl = typeof url === 'string' ? url.trim() : '';
  if (!isSupportedDownloadUrl(cleanUrl)) throw new Error(t('errUnsupportedUrl'));

  const cfg = await ensureConfig();
  if (!configKnown) throw new Error(t('errConfigUnavailable'));
  const rpc = getRpcClient(cfg);
  const options = {};
  if (filename) options.out = filename;

  const globalProxy = getSafeProxy(cfg.globalProxy);
  if (globalProxy) options['all-proxy'] = globalProxy;

  const headers = await buildHeaders(cleanUrl, referer, cfg.forwardCookies, { incognito, cookieStoreId });
  if (headers.length) options.header = headers;

  const gid = await rpc.addUri(cleanUrl, options);
  if (headers.length) rememberTaskHeaders(gid, headers).catch(() => {});
  return { gid, label: filename || (cleanUrl.length > 60 ? `${cleanUrl.slice(0, 59)}…` : cleanUrl), rpc };
}

/** 仅在所有权尘埃落定归属 Aria2 后才播报“已添加”，避免回退删除时误报。 */
function notifyAdded(label) {
  notify(t('extName'), t('notifyAdded', label));
}

/**
 * 观察运行中任务修改 `all-proxy` 后是否自动恢复；若 Aria2 将其卡在 `paused`，则自动 `unpause`。
 * 轮询间隔使用可中止睡眠（`sleepAbortable`），预算到期瞬间立即退出且不残留计时器。
 */
async function ensureResumed(client, gid, deadline = Date.now() + RESUME_BUDGET_MS) {
  const remaining = () => Math.max(0, deadline - Date.now());
  let sawPaused = false;

  const pollOutcome = await withAbortBudget(remaining(), async (signal) => {
    for (;;) {
      if (remaining() <= 0 || signal.aborted) break;
      const live = await client.getStatus(gid, signal).catch(() => null);
      const status = typeof live?.status === 'string' ? live.status : '';
      if (!status) return sawPaused ? null : 'unknown';
      if (status !== 'paused') return 'resumed';
      sawPaused = true;
      const pause = Math.min(RESUME_POLL_MS, remaining());
      if (pause <= 0 || !(await sleepAbortable(pause, signal))) break;
    }
    return null;
  });
  if (pollOutcome) return pollOutcome;
  if (!sawPaused) return 'unknown';

  const repairTimeout = Math.max(REPAIR_MIN_MS, Math.min(RESUME_BUDGET_MS, remaining()));
  try {
    await withAbortBudget(repairTimeout, (signal) => client.unpause(gid, signal));
    return 'resumed';
  } catch {
    const live = await withAbortBudget(
      REPAIR_MIN_MS,
      (signal) => client.getStatus(gid, signal).catch(() => null)
    );
    const status = typeof live?.status === 'string' ? live.status : '';
    if (status === '') return 'unknown';
    return status === 'paused' ? 'parked' : 'resumed';
  }
}

/** 处理弹窗发来的单任务代理热切请求（全链路受墙钟时间预算约束）。 */
async function handleApplyTaskProxy({ gid, proxy }) {
  if (typeof gid !== 'string' || !gid) throw new Error(t('errBadRpcResponse'));
  if (typeof proxy !== 'string') throw new Error(t('errInvalidProxy'));
  const check = validateProxy(proxy);
  if (!check.ok) throw new Error(t(check.errorKey));

  const cfg = await resolveWithTimeout(ensureConfig(), PROXY_CONFIG_BUDGET_MS, () => null);
  if (!cfg || !configKnown) throw new Error(t('errConfigUnavailable'));
  const rpc = getRpcClient(cfg);

  const deadline = Date.now() + HANDLER_BUDGET_MS;
  const remaining = () => Math.max(0, deadline - Date.now());
  const resumeDeadline = () => Math.max(deadline, Date.now() + RESUME_BUDGET_MS);

  const before = await withAbortBudget(
    HANDLER_BUDGET_MS,
    (signal) => rpc.getStatus(gid, signal).catch(() => null)
  );
  const wasActive = before ? before.status === 'active' : false;

  let optionApplied = true;
  try {
    await withAbortBudget(
      Math.min(HANDLER_BUDGET_MS, Math.max(REPAIR_MIN_MS, remaining())),
      (signal) => rpc.changeOption(gid, { 'all-proxy': check.value }, signal)
    );
  } catch (err) {
    if (err?.isRefusal || err?.isUnsent) throw err;
    optionApplied = false;
  }

  if (!optionApplied) {
    const repaired = wasActive ? await ensureResumed(rpc, gid, resumeDeadline()) : 'unknown';
    return { proxy: check.value, resumed: repaired === 'resumed', unconfirmed: true };
  }
  if (!before) return { proxy: check.value, resumed: false, unconfirmed: true };

  const outcome = wasActive ? await ensureResumed(rpc, gid, resumeDeadline()) : 'resumed';
  return outcome === 'unknown'
    ? { proxy: check.value, resumed: false, unconfirmed: true }
    : { proxy: check.value, resumed: outcome === 'resumed' };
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
  const minBytes = cfg.minSizeMB * 1024 * 1024;
  if (minBytes <= 0) return true;
  const fileSize = Number(item.fileSize);
  const known = Number.isFinite(fileSize) && fileSize > 0;
  return !(known && fileSize < minBytes);
}

/** 交还下载给浏览器，并尽力清理已创建的 Aria2 副本及其请求头记忆。 */
async function fallBackToBrowser(item, gid, holdSuggest, client = null) {
  if (gid) {
    forgetTaskHeaders(gid).catch(() => {});
    let targetRpc = client;
    if (!targetRpc) {
      const cfg = await ensureConfig();
      if (configKnown) targetRpc = getRpcClient(cfg);
    }
    if (targetRpc) {
      const outcome = await targetRpc
        .remove(gid)
        .then(() => 'removed', (err) => (err?.isRefusal ? 'gone' : 'unknown'));
      if (outcome === 'unknown') {
        notify(t('notifyFallbackTitle'), t('notifyDuplicateLeft'));
      }
    }
  }
  if (!holdSuggest) {
    await ext.downloads.resume(item.id).catch(() => {});
  }
}

/** 拦截接管核心状态机：围绕 `isReleased()` 严格守护“零丢失、零重复”。 */
async function interceptDownload(item, parsedUrl, holdSuggest = false, prechecked = false, isReleased = null) {
  if (!prechecked) {
    const cfg = await ensureConfig();
    if (!configKnown) {
      if (!announcedConfigUnavailable) {
        announcedConfigUnavailable = true;
        notify(t('notifyFallbackTitle'), t('errConfigUnavailable'));
      }
      return false;
    }
    if (isHandled(item.id) || !shouldInterceptSync(item, parsedUrl, cfg)) return false;
  }

  markHandled(item.id);
  if (isReleased?.()) return false;
  const targetUrl = item.finalUrl || item.url;

  if (!holdSuggest) {
    try {
      await ext.downloads.pause(item.id);
    } catch {}
    if (isReleased?.()) {
      await ext.downloads.resume(item.id).catch(() => {});
      return false;
    }
  }

  try {
    const filename = extractFilename(item.filename);
    const { gid, label, rpc } = await dispatchToAria2(targetUrl, {
      filename,
      referer: item.referrer || '',
      incognito: Boolean(item.incognito),
      cookieStoreId: item.cookieStoreId || ''
    });
    if (isReleased?.()) {
      await fallBackToBrowser(item, gid, holdSuggest, rpc);
      return false;
    }
    const canceled = await ext.downloads.cancel(item.id).then(() => true, () => false);
    if (canceled) {
      if (isReleased?.()) {
        notifyAdded(label);
        return true;
      }
      await ext.downloads.erase({ id: item.id }).catch(() => {});
      notifyAdded(label);
      return true;
    }
    await fallBackToBrowser(item, gid, holdSuggest, rpc);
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
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      fn();
    };
    const watchdog = setTimeout(() => finish(safeSuggest), SUGGEST_WATCHDOG_MS);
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
