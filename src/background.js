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
  validateSpeedLimit,
  proxyIdentity,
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
// 全局代理/限速批量生效墙钟预算（含配置读取与批量变更，最坏总耗时 <= 6.5 + 0.4 + 1.2 + 0.4 + 0.4 = 8.9s < 设置页 10s 超时）。
const PROXY_CONFIG_BUDGET_MS = 1500;
const GLOBAL_APPLY_BUDGET_MS = 6500;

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
  if (!cachedCfg) {
    if (changes.forwardCookies && changes.forwardCookies.newValue === false) {
      clearTaskHeaders().catch(() => {});
    }
    return;
  }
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
  // 观察窗口固定为 RESUME_BUDGET_MS（1.2s），避免本地快节点白等完剩余 HANDLER_BUDGET_MS 才执行 unpause 修复。
  const resumeDeadline = () => Date.now() + RESUME_BUDGET_MS;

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

/**
 * 批量观察多个曾处于 `active` 的任务在修改 `all-proxy` 后是否自动恢复；
 * 若 Aria2 将其中部分任务卡在 `paused`，则统一批量 `unpause` 并复查。
 * 绝不触碰原本就是用户主动暂停（`paused`）的任务。
 */
async function ensureResumedMany(client, gids, deadline = Date.now() + RESUME_BUDGET_MS) {
  const pending = new Set(gids);
  if (!pending.size) return { parkedCount: 0, unknownCount: 0 };
  const remaining = () => Math.max(0, deadline - Date.now());
  const sawPaused = new Set();

  await withAbortBudget(remaining(), async (signal) => {
    for (;;) {
      if (!pending.size || remaining() <= 0 || signal.aborted) break;
      const statuses = await client.getStatuses([...pending], { signal }).catch(() => new Map());
      let sawAny = false;
      for (const gid of [...pending]) {
        const status = statuses.get(gid) || '';
        if (!status) continue;
        sawAny = true;
        if (status !== 'paused') {
          pending.delete(gid);
        } else {
          sawPaused.add(gid);
        }
      }
      if (!pending.size || (!sawAny && !sawPaused.size)) break;
      const pause = Math.min(RESUME_POLL_MS, remaining());
      if (pause <= 0 || !(await sleepAbortable(pause, signal))) break;
    }
  });

  if (!pending.size) return { parkedCount: 0, unknownCount: 0 };
  const stuckPaused = [];
  let unknownCount = 0;
  for (const gid of pending) {
    if (sawPaused.has(gid)) stuckPaused.push(gid);
    else unknownCount++;
  }
  if (!stuckPaused.length) return { parkedCount: 0, unknownCount };

  const repairTimeout = Math.max(REPAIR_MIN_MS, Math.min(RESUME_BUDGET_MS, remaining()));
  const { failed } = await withAbortBudget(
    repairTimeout,
    (signal) => client.unpauseMany(stuckPaused, { signal }).catch(() => ({ resumed: 0, failed: stuckPaused.length }))
  );
  if (failed === 0) return { parkedCount: 0, unknownCount };

  const verify = await withAbortBudget(
    REPAIR_MIN_MS,
    (signal) => client.getStatuses(stuckPaused, { signal }).catch(() => new Map())
  );
  let parkedCount = 0;
  for (const gid of stuckPaused) {
    const status = verify.get(gid) || '';
    if (!status) unknownCount++;
    else if (status === 'paused') parkedCount++;
  }
  return { parkedCount, unknownCount };
}

/**
 * 立刻将全局代理与全局限速设置应用到 Aria2 守护进程及全部现存任务：
 * 1. 单次 `changeGlobalOption` 同步全局默认代理（影响后续任务）与全局限速（立刻对所有任务生效）；
 * 2. 若修改了全局代理，拉取全部未结束任务（active / waiting / paused），跳过代理已一致的任务避免无谓断流，
 *    批量 `changeOption` 更新 `all-proxy`，并对原本处于 `active` 的任务执行批量防卡死恢复校验。
 * 托管在后台 Service Worker 中执行，即使用户点击保存后立刻关闭设置页也能完整收尾。
 */
async function handleApplyGlobalSettings(msg) {
  const applyProxy = Boolean(msg?.applyProxy);
  const applySpeedLimit = Boolean(msg?.applySpeedLimit);
  if (!applyProxy && !applySpeedLimit) return { applied: false };

  let proxyVal = '';
  if (applyProxy) {
    if (typeof msg.globalProxy !== 'string') throw new Error(t('errInvalidProxy'));
    const check = validateProxy(msg.globalProxy);
    if (!check.ok) throw new Error(t(check.errorKey));
    proxyVal = check.value;
  }

  let dlVal = '';
  let ulVal = '';
  if (applySpeedLimit) {
    const dlCheck = validateSpeedLimit(msg.maxDownloadLimit);
    if (!dlCheck.ok) throw new Error(t(dlCheck.errorKey));
    const ulCheck = validateSpeedLimit(msg.maxUploadLimit);
    if (!ulCheck.ok) throw new Error(t(ulCheck.errorKey));
    dlVal = dlCheck.value;
    ulVal = ulCheck.value;
  }

  // 从入口即锚定统一墙钟预算，防止慢配置读取叠加后续 RPC 突破设置页 10s 超时。
  const deadline = Date.now() + GLOBAL_APPLY_BUDGET_MS;
  const remaining = () => Math.max(0, deadline - Date.now());

  // 直接从 storage 读取刚提交的最新配置，并以 cfgVersion 乐观校验防止覆盖读取期间的新变更。
  const version = cfgVersion;
  const freshCfg = await resolveWithTimeout(readConfig(), Math.min(PROXY_CONFIG_BUDGET_MS, remaining()), () => null);
  let cfg = null;
  if (freshCfg && version === cfgVersion) {
    configKnown = true;
    announcedConfigUnavailable = false;
    cachedCfg = freshCfg;
    excludedSet = parseExcludedDomains(freshCfg.excludedDomains);
    cfg = freshCfg;
  } else if (configKnown && cachedCfg) {
    cfg = cachedCfg;
  } else if (freshCfg) {
    cfg = freshCfg;
  }
  if (!cfg) throw new Error(t('errConfigUnavailable'));
  const rpc = getRpcClient(cfg);

  const globalOpts = {};
  if (applyProxy) globalOpts['all-proxy'] = proxyVal;
  if (applySpeedLimit) {
    globalOpts['max-overall-download-limit'] = dlVal || '0';
    globalOpts['max-overall-upload-limit'] = ulVal || '0';
  }

  await withAbortBudget(
    Math.min(HANDLER_BUDGET_MS, Math.max(REPAIR_MIN_MS, remaining())),
    (signal) => rpc.changeGlobalOption(globalOpts, signal)
  );

  // 通知可能已打开的弹窗同步限速图标状态，消除 storage.onChanged 先于守护进程更新的竞态窗口。
  if (applySpeedLimit && ext.runtime?.sendMessage) {
    try {
      const pending = ext.runtime.sendMessage({
        type: 'globalSpeedLimitApplied',
        maxDownloadLimit: dlVal,
        maxUploadLimit: ulVal
      });
      pending?.catch?.(() => {});
    } catch {}
  }

  if (!applyProxy) {
    return {
      applied: true,
      updatedTasks: 0,
      skippedTasks: 0,
      failedTasks: 0,
      unresumedTasks: 0,
      unconfirmed: false,
      truncated: false
    };
  }

  const { rows, truncated } = await withAbortBudget(
    Math.min(HANDLER_BUDGET_MS, Math.max(REPAIR_MIN_MS, remaining())),
    (signal) => rpc.listAllLiveTasks(signal)
  );
  if (!rows.length) {
    return {
      applied: true,
      updatedTasks: 0,
      skippedTasks: 0,
      failedTasks: 0,
      unresumedTasks: 0,
      unconfirmed: false,
      truncated
    };
  }

  const activeSet = new Set();
  const allGids = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    allGids.push(row.gid);
    if (row.status === 'active') activeSet.add(row.gid);
  }

  // 先批量探测现有代理，跳过与目标代理等价的任务，避免无谓打断活跃连接。
  let toUpdate = allGids;
  let skippedTasks = 0;
  const targetId = proxyIdentity(proxyVal);
  if (targetId !== null && remaining() > RESUME_BUDGET_MS + REPAIR_MIN_MS * 2) {
    const optsMap = await withAbortBudget(
      Math.min(HANDLER_BUDGET_MS, Math.max(REPAIR_MIN_MS, remaining() - RESUME_BUDGET_MS - REPAIR_MIN_MS)),
      (signal) => rpc.getOptions(allGids, { signal }).catch(() => new Map())
    );
    if (optsMap.size) {
      toUpdate = [];
      for (let i = 0; i < allGids.length; i++) {
        const gid = allGids[i];
        const opt = optsMap.get(gid);
        if (opt) {
          const curId = proxyIdentity(typeof opt['all-proxy'] === 'string' ? opt['all-proxy'] : '');
          if (curId !== null && curId === targetId) {
            skippedTasks++;
            continue;
          }
        }
        toUpdate.push(gid);
      }
    }
  }

  if (!toUpdate.length) {
    return {
      applied: true,
      updatedTasks: 0,
      skippedTasks,
      failedTasks: 0,
      unresumedTasks: 0,
      unconfirmed: false,
      truncated
    };
  }

  const changeBudget = Math.max(REPAIR_MIN_MS, remaining() - RESUME_BUDGET_MS);
  const { updated, failed, unconfirmed, affectedGids } = await withAbortBudget(
    changeBudget,
    (signal) => rpc.changeOptions(toUpdate, { 'all-proxy': proxyVal }, { signal })
  );

  const affectedActive = [];
  for (let i = 0; i < affectedGids.length; i++) {
    if (activeSet.has(affectedGids[i])) affectedActive.push(affectedGids[i]);
  }

  let parkedCount = 0;
  let unknownCount = 0;
  if (affectedActive.length) {
    ({ parkedCount, unknownCount } = await ensureResumedMany(
      rpc,
      affectedActive,
      Date.now() + RESUME_BUDGET_MS
    ));
  }

  return {
    applied: true,
    updatedTasks: updated,
    skippedTasks,
    failedTasks: failed,
    unresumedTasks: parkedCount,
    unconfirmed: unconfirmed || unknownCount > 0,
    truncated
  };
}

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id !== ext.runtime.id) return;
  let handler = null;
  if (msg?.type === 'applyTaskProxy') handler = handleApplyTaskProxy;
  else if (msg?.type === 'applyGlobalSettings') handler = handleApplyGlobalSettings;
  if (!handler) return;
  handler(msg).then(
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
