/**
 * 设置页控制器（Options UI）。
 *
 * 【第一性原理】设置页的核心风险不是“写不进去”，而是“把错误的值写进去覆盖掉用户的真配置”。
 * 因此本页严格遵守三条铁律：
 * 1. 读失败则锁死表单（Fail-Closed）：绝不把出厂默认值填进表单诱导用户误覆盖。
 * 2. 增量差分保存（Diff Patch）：只向 `storage.local` 写“相对初始基线真正改过”的键，
 *    避免打开很久的旧设置页覆盖掉另一个标签页刚保存的新值。
 * 3. 权限与状态强一致：可选 `cookies` 权限撤销与 `storage.session` 记忆清空联动，
 *    并统一加锁防止保存、测试连接与权限弹窗并发竞态。
 */
import {
  ext,
  readConfig,
  saveConfig,
  DEFAULT_CONFIG,
  validateProxy,
  validateSpeedLimit,
  isHttpUrl,
  clampPollInterval,
  clampMinSizeMB,
  isValidMinSize,
  isValidPollInterval,
  parseExcludedDomains,
  hasCookiePermission,
  getErrorMessage
} from './lib/ext.js';
import { rejectAfterTimeout, sleepAbortable } from './lib/async.js';
import { clearTaskHeaders } from './lib/headers.js';
import { t, applyI18n } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';

const singleLineFields = ['rpcUrl', 'rpcSecret', 'globalProxy', 'maxDownloadLimit', 'maxUploadLimit', 'minSizeMB', 'pollIntervalMs'];
const fields = [...singleLineFields, 'excludedDomains'];
const checks = ['interceptEnabled', 'forwardCookies'];
const allKeys = [...fields, ...checks];
const CONFIG_READ_TIMEOUT_MS = 3000;
const GLOBAL_APPLY_TIMEOUT_MS = 10000;

const pageAbort = new AbortController();
let msgEl = null;
let testAbort = null;

function setMsg(text, isErr = false) {
  msgEl.textContent = text;
  msgEl.style.color = isErr ? 'var(--danger)' : 'var(--ok)';
}

/** 关闭 Cookie 转发时，立即清空内存中的请求头记忆，并尽力回收可选 `cookies` 权限。 */
async function revokeCookiePermission() {
  clearTaskHeaders().catch(() => {});
  if (!ext.permissions?.remove) return;
  try {
    if (await hasCookiePermission()) {
      await ext.permissions.remove({ permissions: ['cookies'] });
    }
  } catch {}
}

document.addEventListener('DOMContentLoaded', async () => {
  applyI18n();
  msgEl = document.getElementById('msg');

  const versionEl = document.getElementById('version');
  try {
    if (versionEl) versionEl.textContent = `${t('extName')} v${ext.runtime.getManifest().version}`;
  } catch {
    if (versionEl) versionEl.textContent = t('extName');
  }

  const els = Object.fromEntries(
    allKeys.map(k => [k, document.getElementById(k)])
  );
  const saveBtn = document.getElementById('saveBtn');
  const testBtn = document.getElementById('testBtn');
  const resetBtn = document.getElementById('resetBtn');
  const toggleSecretBtn = document.getElementById('toggleSecretBtn');
  const setFormLocked = (locked) => {
    for (const k of allKeys) {
      if (els[k]) els[k].disabled = locked;
    }
    saveBtn.disabled = locked;
    resetBtn.disabled = locked;
    testBtn.disabled = locked;
    if (toggleSecretBtn) toggleSecretBtn.disabled = locked;
  };
  // 配置尚未读出前先锁死表单，防止慢读取或挂起期间用户编辑或点击无响应按钮。
  setFormLocked(true);

  let cfg = null;
  let loadError = '';
  for (let attempt = 0; attempt < 3 && !pageAbort.signal.aborted; attempt++) {
    try {
      cfg = await rejectAfterTimeout(readConfig(), CONFIG_READ_TIMEOUT_MS, t('errTimeout'), pageAbort.signal);
      break;
    } catch (err) {
      loadError = getErrorMessage(err, t('errUnknown'));
      if (loadError === t('errTimeout')) break;
      if (attempt < 2 && !(await sleepAbortable(150, pageAbort.signal))) break;
    }
  }
  if (pageAbort.signal.aborted) return;

  if (!cfg) {
    setMsg(t('optLoadFailed', loadError), true);
    return;
  }

  fields.forEach(k => { if (els[k]) els[k].value = cfg[k] ?? ''; });
  checks.forEach(k => { if (els[k]) els[k].checked = Boolean(cfg[k]); });

  const loaded = {
    ...cfg,
    rpcUrl: String(cfg.rpcUrl ?? '').trim(),
    rpcSecret: String(cfg.rpcSecret ?? '').trim(),
    globalProxy: validateProxy(cfg.globalProxy).value,
    maxDownloadLimit: validateSpeedLimit(cfg.maxDownloadLimit).value,
    maxUploadLimit: validateSpeedLimit(cfg.maxUploadLimit).value,
    excludedDomains: String(cfg.excludedDomains ?? '').trim(),
    minSizeMB: clampMinSizeMB(cfg.minSizeMB),
    pollIntervalMs: clampPollInterval(cfg.pollIntervalMs)
  };

  let saving = false;
  let testing = false;
  let cookiePromptOpen = false;
  // 若上次保存写入了存储但向 Aria2 实时同步失败，记录待重放标记，允许用户恢复守护进程后直接再点“保存”重试生效。
  let pendingApplyProxy = false;
  let pendingApplySpeedLimit = false;
  const cookieCheck = els.forwardCookies;
  // 统一按钮禁用状态机：避免中止测试连接的 finally 在 saving/权限弹窗期间误把 testBtn 重新启用。
  const syncSaveEnabled = () => {
    const locked = saving || cookiePromptOpen;
    saveBtn.disabled = locked;
    resetBtn.disabled = locked;
    testBtn.disabled = locked || testing;
    cookieCheck.disabled = locked;
  };

  let cookiePermRevokedAtLoad = false;
  if (cookieCheck.checked && !(await hasCookiePermission())) {
    if (pageAbort.signal.aborted) return;
    cookieCheck.checked = false;
    cookiePermRevokedAtLoad = true;
    setMsg(t('optCookiePermDenied'), true);
  }

  cookieCheck.addEventListener('change', async () => {
    cookiePermRevokedAtLoad = false;
    if (!cookieCheck.checked) {
      await revokeCookiePermission();
      if (!pageAbort.signal.aborted && msgEl.textContent === t('optCookiePermDenied')) setMsg('');
      return;
    }
    if (!ext.permissions?.request) {
      cookieCheck.checked = false;
      setMsg(t('optCookiePermDenied'), true);
      return;
    }
    cookiePromptOpen = true;
    syncSaveEnabled();
    setMsg(t('optCookiePermPending'));
    try {
      const granted = await ext.permissions.request({ permissions: ['cookies'] });
      if (pageAbort.signal.aborted) return;
      if (!granted) {
        cookieCheck.checked = false;
        setMsg(t('optCookiePermDenied'), true);
      } else if (msgEl.textContent === t('optCookiePermPending')) {
        setMsg('');
      }
    } catch {
      if (pageAbort.signal.aborted) return;
      cookieCheck.checked = false;
      setMsg(t('optCookiePermDenied'), true);
    } finally {
      cookiePromptOpen = false;
      if (!pageAbort.signal.aborted) syncSaveEnabled();
    }
  });

  toggleSecretBtn?.addEventListener('click', () => {
    const reveal = els.rpcSecret.type === 'password';
    els.rpcSecret.type = reveal ? 'text' : 'password';
    toggleSecretBtn.setAttribute('aria-pressed', String(reveal));
    toggleSecretBtn.textContent = t(reveal ? 'optHideSecret' : 'optShowSecret');
  });

  resetBtn.addEventListener('click', () => {
    if (saveBtn.disabled || cookieCheck.disabled) return;
    cookiePermRevokedAtLoad = false;
    testAbort?.abort();
    testAbort = null;
    testing = false;
    syncSaveEnabled();
    fields.forEach(k => { if (els[k]) els[k].value = DEFAULT_CONFIG[k]; });
    checks.forEach(k => { if (els[k]) els[k].checked = Boolean(DEFAULT_CONFIG[k]); });
    setMsg(t('optResetDone'));
  });

  saveBtn.addEventListener('click', async () => {
    if (saveBtn.disabled || cookieCheck.disabled) return;
    testAbort?.abort();
    testAbort = null;
    testing = false;
    syncSaveEnabled();

    const next = {};
    fields.forEach(k => { next[k] = els[k] ? els[k].value.trim() : loaded[k]; });
    checks.forEach(k => { next[k] = els[k] ? els[k].checked : loaded[k]; });

    if (!isHttpUrl(next.rpcUrl)) {
      return setMsg(t('optSaveInvalidUrl'), true);
    }

    const proxyCheck = validateProxy(next.globalProxy);
    if (!proxyCheck.ok) {
      return setMsg(t(proxyCheck.errorKey), true);
    }

    const dlLimitCheck = validateSpeedLimit(next.maxDownloadLimit);
    if (!dlLimitCheck.ok) {
      return setMsg(t(dlLimitCheck.errorKey), true);
    }
    const ulLimitCheck = validateSpeedLimit(next.maxUploadLimit);
    if (!ulLimitCheck.ok) {
      return setMsg(t(ulLimitCheck.errorKey), true);
    }

    if (!isValidMinSize(next.minSizeMB)) {
      return setMsg(t('optSaveInvalidMinSize'), true);
    }
    if (!isValidPollInterval(next.pollIntervalMs)) {
      return setMsg(t('optSaveInvalidPollInterval'), true);
    }

    saving = true;
    syncSaveEnabled();
    try {
      next.globalProxy = proxyCheck.value;
      next.maxDownloadLimit = dlLimitCheck.value;
      next.maxUploadLimit = ulLimitCheck.value;
      els.rpcUrl.value = next.rpcUrl;
      els.rpcSecret.value = next.rpcSecret;
      els.globalProxy.value = next.globalProxy;
      if (els.maxDownloadLimit) els.maxDownloadLimit.value = next.maxDownloadLimit;
      if (els.maxUploadLimit) els.maxUploadLimit.value = next.maxUploadLimit;
      els.excludedDomains.value = next.excludedDomains;

      if (cookiePermRevokedAtLoad && !next.forwardCookies && await hasCookiePermission()) {
        next.forwardCookies = true;
        els.forwardCookies.checked = true;
        cookiePermRevokedAtLoad = false;
      }

      let cookiePermMissing = false;
      if (next.forwardCookies) {
        if (!(await hasCookiePermission())) {
          next.forwardCookies = false;
          els.forwardCookies.checked = false;
          cookiePermMissing = true;
        }
      }

      next.minSizeMB = clampMinSizeMB(next.minSizeMB);
      next.pollIntervalMs = clampPollInterval(next.pollIntervalMs);
      els.minSizeMB.value = next.minSizeMB;
      els.pollIntervalMs.value = next.pollIntervalMs;

      const patch = {};
      for (const k of allKeys) {
        if (k === 'forwardCookies' && cookiePermRevokedAtLoad) continue;
        if (next[k] !== loaded[k]) patch[k] = next[k];
      }
      const droppedRules = [];
      if (Object.hasOwn(patch, 'excludedDomains')) {
        parseExcludedDomains(next.excludedDomains, droppedRules);
      }
      const wrote = Object.keys(patch).length > 0;
      if (wrote) await saveConfig(patch);
      Object.assign(loaded, patch);

      if (!next.forwardCookies && Object.hasOwn(patch, 'forwardCookies')) {
        await revokeCookiePermission();
      }

      const applyProxy = Object.hasOwn(patch, 'globalProxy') || pendingApplyProxy;
      const applySpeedLimit = Object.hasOwn(patch, 'maxDownloadLimit')
        || Object.hasOwn(patch, 'maxUploadLimit')
        || pendingApplySpeedLimit;
      let liveSync = null;
      if ((applyProxy || applySpeedLimit) && ext.runtime?.sendMessage) {
        try {
          const resp = await rejectAfterTimeout(
            ext.runtime.sendMessage({
              type: 'applyGlobalSettings',
              applyProxy,
              globalProxy: next.globalProxy,
              applySpeedLimit,
              maxDownloadLimit: next.maxDownloadLimit,
              maxUploadLimit: next.maxUploadLimit
            }),
            GLOBAL_APPLY_TIMEOUT_MS,
            t('errTimeout'),
            pageAbort.signal
          );
          if (pageAbort.signal.aborted) return;
          if (resp && typeof resp === 'object') {
            liveSync = resp.ok
              ? { ok: true, ...resp }
              : { ok: false, error: resp.error || t('errUnknown') };
          }
        } catch (err) {
          if (pageAbort.signal.aborted) return;
          liveSync = { ok: false, error: getErrorMessage(err, t('errUnknown')) };
        }
      }
      const partialLiveSync = Boolean(
        liveSync?.ok
        && (liveSync.failedTasks > 0 || liveSync.unresumedTasks > 0 || liveSync.unconfirmed || liveSync.truncated)
      );
      if (liveSync) {
        if (liveSync.ok) {
          if (applyProxy) pendingApplyProxy = partialLiveSync;
          if (applySpeedLimit) pendingApplySpeedLimit = false;
        } else {
          if (applyProxy) pendingApplyProxy = true;
          if (applySpeedLimit) pendingApplySpeedLimit = true;
        }
      }

      if (pageAbort.signal.aborted) return;
      if (cookiePermMissing) {
        setMsg(t('optCookiePermDenied'), true);
      } else if (liveSync && !liveSync.ok) {
        setMsg(t('optSavedApplyFailed', liveSync.error), true);
      } else if (droppedRules.length) {
        const shown = droppedRules.slice(0, 5).join(' · ');
        const more = droppedRules.length > 5 ? ` (+${droppedRules.length - 5})` : '';
        setMsg(t('optExcludedDomainsDropped', `${shown}${more}`), true);
      } else if (!wrote && !liveSync) {
        setMsg(t('optNoChanges'));
      } else if (liveSync) {
        if (partialLiveSync) {
          setMsg(t('optSavedApplyPartial', String(liveSync.updatedTasks || 0)), true);
        } else if (liveSync.updatedTasks > 0) {
          setMsg(t('optSavedAppliedTasks', String(liveSync.updatedTasks)));
        } else {
          setMsg(t('optSavedApplied'));
        }
      } else {
        setMsg(t('optSaved'));
      }
    } catch (err) {
      if (!pageAbort.signal.aborted) setMsg(getErrorMessage(err, t('errUnknown')), true);
    } finally {
      saving = false;
      if (!pageAbort.signal.aborted) syncSaveEnabled();
    }
  });

  // 支持 Ctrl+S / Cmd+S 快捷保存（避免误触浏览器的“网页另存为”对话框）。
  document.addEventListener?.('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 's') {
      e.preventDefault();
      if (!saveBtn.disabled) saveBtn.click();
    }
  });

  // 在单行输入框中按 Enter 直接触发保存，保留多行排除域名框的正常换行行为。
  for (const k of singleLineFields) {
    els[k]?.addEventListener?.('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && !saveBtn.disabled) {
        e.preventDefault();
        saveBtn.click();
      }
    });
  }

  testBtn.addEventListener('click', async () => {
    if (testBtn.disabled || saveBtn.disabled) return;
    testing = true;
    syncSaveEnabled();
    setMsg(t('optTesting'));
    testAbort?.abort();
    const controller = new AbortController();
    testAbort = controller;
    try {
      const rpc = new Aria2RPC(els.rpcUrl.value.trim(), els.rpcSecret.value.trim());
      const ver = await rpc.getVersion(controller.signal);
      if (controller.signal.aborted) return;
      if (!ver?.version) throw new Error(t('errBadRpcResponse'));
      setMsg(t('optTestOk', ver.version));
    } catch (err) {
      if (controller.signal.aborted) return;
      setMsg(t('optTestFailed', getErrorMessage(err, t('errUnknown'))), true);
    } finally {
      if (testAbort === controller) {
        testAbort = null;
        testing = false;
      }
      if (!pageAbort.signal.aborted) syncSaveEnabled();
    }
  });

  // 所有初始化校验（含异步权限探测）与事件监听就绪后再解锁表单，消除空窗期点击失效。
  setFormLocked(false);
});

window.addEventListener('pagehide', () => {
  pageAbort.abort();
  if (testAbort) {
    testAbort.abort();
    testAbort = null;
    if (msgEl?.textContent === t('optTesting')) setMsg('');
  }
});
