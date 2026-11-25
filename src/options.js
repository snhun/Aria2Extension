import { ext, getConfig, saveConfig } from './lib/ext.js';
import { t, applyI18n } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';

const fields = ['rpcUrl', 'rpcSecret', 'globalProxy', 'minSizeMB', 'pollIntervalMs', 'excludedDomains'];
const checks = ['interceptEnabled', 'forwardCookies'];

function setMsg(text, isErr = false) {
  const el = document.getElementById('msg');
  el.textContent = text;
  el.style.color = isErr ? 'var(--danger)' : 'var(--ok)';
}

document.addEventListener('DOMContentLoaded', async () => {
  applyI18n();
  const cfg = await getConfig();
  fields.forEach(k => { document.getElementById(k).value = cfg[k] ?? ''; });
  checks.forEach(k => { document.getElementById(k).checked = Boolean(cfg[k]); });

  const cookieCheck = document.getElementById('forwardCookies');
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
    const next = {};
    fields.forEach(k => { next[k] = document.getElementById(k).value.trim(); });
    checks.forEach(k => { next[k] = document.getElementById(k).checked; });

    if (!/^https?:\/\//i.test(next.rpcUrl)) {
      return setMsg(t('optSaveInvalidUrl'), true);
    }
    if (/^socks/i.test(next.globalProxy)) {
      return setMsg(t('errSocksProxyUnsupported'), true);
    }

    if (!next.forwardCookies && ext.permissions?.remove) {
      try {
        await ext.permissions.remove({ permissions: ['cookies'] });
      } catch {}
    }

    next.minSizeMB = Math.max(0, Number(next.minSizeMB) || 0);
    next.pollIntervalMs = Math.max(500, Number(next.pollIntervalMs) || 1500);
    document.getElementById('minSizeMB').value = next.minSizeMB;
    document.getElementById('pollIntervalMs').value = next.pollIntervalMs;

    await saveConfig(next);
    setMsg(t('optSaved'));
  };

  testBtn.onclick = async () => {
    const url = document.getElementById('rpcUrl').value.trim();
    const secret = document.getElementById('rpcSecret').value.trim();
    testBtn.disabled = true;
    setMsg(t('optTesting'));
    try {
      const rpc = new Aria2RPC(url, secret);
      const ver = await rpc.getVersion();
      setMsg(t('optTestOk', ver.version));
    } catch (err) {
      setMsg(t('optTestFailed', err.message), true);
    } finally {
      testBtn.disabled = false;
    }
  };
});
