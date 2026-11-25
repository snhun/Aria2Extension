import { ext, getConfig, saveConfig, normalizeProxy } from './lib/ext.js';
import { t, applyI18n } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';

const fields = ['rpcUrl', 'rpcSecret', 'globalProxy', 'minSizeMB', 'pollIntervalMs', 'excludedDomains'];
const checks = ['interceptEnabled', 'forwardCookies'];

let msgEl = null;

function setMsg(text, isErr = false) {
  msgEl.textContent = text;
  msgEl.style.color = isErr ? 'var(--danger)' : 'var(--ok)';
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
  if (cookieCheck.checked && ext.permissions?.contains) {
    try {
      const hasPerm = await ext.permissions.contains({ permissions: ['cookies'] });
      if (!hasPerm) cookieCheck.checked = false;
    } catch {}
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

    if (!/^https?:\/\//i.test(next.rpcUrl)) {
      return setMsg(t('optSaveInvalidUrl'), true);
    }
    if (/^socks/i.test(next.globalProxy)) {
      return setMsg(t('errSocksProxyUnsupported'), true);
    }

    saveBtn.disabled = true;
    try {
      next.globalProxy = normalizeProxy(next.globalProxy);
      els.globalProxy.value = next.globalProxy;

      if (!next.forwardCookies && ext.permissions?.remove) {
        try {
          await ext.permissions.remove({ permissions: ['cookies'] });
        } catch {}
      }

      next.minSizeMB = Math.max(0, Number(next.minSizeMB) || 0);
      next.pollIntervalMs = Math.max(500, Number(next.pollIntervalMs) || 1500);
      els.minSizeMB.value = next.minSizeMB;
      els.pollIntervalMs.value = next.pollIntervalMs;

      await saveConfig(next);
      setMsg(t('optSaved'));
    } finally {
      saveBtn.disabled = false;
    }
  };

  testBtn.onclick = async () => {
    testBtn.disabled = true;
    setMsg(t('optTesting'));
    try {
      const rpc = new Aria2RPC(els.rpcUrl.value.trim(), els.rpcSecret.value.trim());
      const ver = await rpc.getVersion();
      setMsg(t('optTestOk', ver.version));
    } catch (err) {
      setMsg(t('optTestFailed', err.message), true);
    } finally {
      testBtn.disabled = false;
    }
  };
});
