import {
  ext,
  getConfig,
  saveConfig,
  normalizeProxy,
  isHttpUrl,
  isSocksProxy,
  clampPollInterval
} from './lib/ext.js';
import { t, applyI18n } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';

const fields = ['rpcUrl', 'rpcSecret', 'globalProxy', 'minSizeMB', 'pollIntervalMs', 'excludedDomains'];
const checks = ['interceptEnabled', 'forwardCookies'];

let msgEl = null;
let testAbort = null;

function setMsg(text, isErr = false) {
  msgEl.textContent = text;
  msgEl.style.color = isErr ? 'var(--danger)' : 'var(--ok)';
}

async function hasCookiePermission() {
  if (!ext.permissions?.contains) return true;
  try {
    return await ext.permissions.contains({ permissions: ['cookies'] });
  } catch {
    return true;
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  applyI18n();
  msgEl = document.getElementById('msg');

  const cfg = await getConfig();
  const els = Object.fromEntries(
    [...fields, ...checks].map(k => [k, document.getElementById(k)])
  );

  fields.forEach(k => { els[k].value = cfg[k] ?? ''; });
  checks.forEach(k => { els[k].checked = Boolean(cfg[k]); });

  const cookieCheck = els.forwardCookies;
  if (cookieCheck.checked && !(await hasCookiePermission())) {
    cookieCheck.checked = false;
  }

  cookieCheck.addEventListener('change', async () => {
    if (!cookieCheck.checked || !ext.permissions?.request) return;
    try {
      const granted = await ext.permissions.request({ permissions: ['cookies'] });
      if (!granted) {
        cookieCheck.checked = false;
        setMsg(t('optCookiePermDenied'), true);
      }
    } catch {
      cookieCheck.checked = false;
      setMsg(t('optCookiePermDenied'), true);
    }
  });

  const saveBtn = document.getElementById('saveBtn');
  const testBtn = document.getElementById('testBtn');

  saveBtn.onclick = async () => {
    if (saveBtn.disabled) return;
    const next = {};
    fields.forEach(k => { next[k] = els[k].value.trim(); });
    checks.forEach(k => { next[k] = els[k].checked; });

    if (!isHttpUrl(next.rpcUrl)) {
      return setMsg(t('optSaveInvalidUrl'), true);
    }
    if (isSocksProxy(next.globalProxy)) {
      return setMsg(t('errSocksProxyUnsupported'), true);
    }

    saveBtn.disabled = true;
    try {
      next.globalProxy = normalizeProxy(next.globalProxy);
      els.globalProxy.value = next.globalProxy;

      if (next.forwardCookies) {
        if (!(await hasCookiePermission())) {
          next.forwardCookies = false;
          els.forwardCookies.checked = false;
        }
      } else if (ext.permissions?.remove) {
        try {
          await ext.permissions.remove({ permissions: ['cookies'] });
        } catch {}
      }

      const rawMin = Number(next.minSizeMB);
      next.minSizeMB = Number.isFinite(rawMin) && rawMin >= 0 ? rawMin : 0;
      next.pollIntervalMs = clampPollInterval(next.pollIntervalMs);
      els.minSizeMB.value = next.minSizeMB;
      els.pollIntervalMs.value = next.pollIntervalMs;

      await saveConfig(next);
      setMsg(t('optSaved'));
    } catch (err) {
      setMsg(err?.message || t('errUnknown'), true);
    } finally {
      saveBtn.disabled = false;
    }
  };

  testBtn.onclick = async () => {
    if (testBtn.disabled) return;
    testBtn.disabled = true;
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
      setMsg(t('optTestFailed', err.message), true);
    } finally {
      if (testAbort === controller) testAbort = null;
      testBtn.disabled = false;
    }
  };
});

window.addEventListener('pagehide', () => {
  testAbort?.abort();
  testAbort = null;
});
