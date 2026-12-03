import {
  ext,
  readConfig,
  saveConfig,
  DEFAULT_CONFIG,
  validateProxy,
  isHttpUrl,
  clampPollInterval,
  clampMinSizeMB,
  isValidMinSize,
  hasCookiePermission,
  getErrorMessage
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

/**
 * Release the optional `cookies` permission.
 *
 * `permissions.remove` is best-effort: a browser may refuse (or the API may be
 * missing entirely), and a failure must never break the page — the setting is
 * already off, so the worst case is a permission that lingers until the next
 * attempt.
 */
async function revokeCookiePermission() {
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

  // `readConfig()` and not `getConfig()`: the latter substitutes the defaults when
  // storage is unreadable, and this page would then show — and, on the next Save,
  // *write* — the factory values over the user's real configuration. A settings
  // form must not silently offer defaults as if they were the stored settings, so
  // a read failure is surfaced and the Save button is withheld until a read works.
  let cfg = null;
  let loadError = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      cfg = await readConfig();
      break;
    } catch (err) {
      loadError = getErrorMessage(err, t('errUnknown'));
    }
  }
  const els = Object.fromEntries(
    [...fields, ...checks].map(k => [k, document.getElementById(k)])
  );
  if (!cfg) {
    setMsg(t('optLoadFailed', loadError), true);
    for (const k of [...fields, ...checks]) els[k].disabled = true;
    document.getElementById('saveBtn').disabled = true;
    document.getElementById('resetBtn').disabled = true;
    return;
  }

  fields.forEach(k => { els[k].value = cfg[k] ?? ''; });
  checks.forEach(k => { els[k].checked = Boolean(cfg[k]); });

  const cookieCheck = els.forwardCookies;
  // Drop a stored `true` that the browser will not honour: the permission was
  // revoked outside this page. The stored value is left alone so a later Save
  // does not silently rewrite the user's choice.
  if (cookieCheck.checked && !(await hasCookiePermission())) {
    cookieCheck.checked = false;
  }
  // NOTE: a granted-but-unused permission is deliberately NOT revoked here.
  // `permissions.remove` is extension-wide, so revoking on load would race a
  // grant made in another options tab (tick -> grant lands while this page is
  // awaiting its own check -> this page revokes it, and the later Save stores
  // `forwardCookies:true` with no permission). The permission is released when
  // the user actually unticks the box, which is the only signal that is really
  // about *their* intent. The cost of not doing it here is a permission that
  // lingers until the next untick — visible in the browser's own UI, harmless,
  // and never silently wrong.

  cookieCheck.addEventListener('change', async () => {
    if (!cookieCheck.checked) {
      // Revoke immediately instead of waiting for a Save that may never come.
      // Otherwise unticking and closing the tab leaves `cookies` granted while
      // forwarding stays off, contradicting the documented behaviour.
      await revokeCookiePermission();
      if (msgEl.textContent === t('optCookiePermDenied')) setMsg('');
      return;
    }
    if (!ext.permissions?.request) return;
    cookieCheck.disabled = true;
    // The permission prompt keeps `permissions.request` pending for as long as it
    // is on screen (seconds). Save/Reset bail out while the checkbox is disabled
    // to avoid racing the grant, so without a message a click in that window did
    // nothing at all: no write, no feedback, not even a disabled button.
    saveBtn.disabled = true;
    setMsg(t('optCookiePermPending'));
    try {
      const granted = await ext.permissions.request({ permissions: ['cookies'] });
      if (!granted) {
        cookieCheck.checked = false;
        setMsg(t('optCookiePermDenied'), true);
      } else if (msgEl.textContent === t('optCookiePermPending')) {
        setMsg('');
      }
    } catch {
      cookieCheck.checked = false;
      setMsg(t('optCookiePermDenied'), true);
    } finally {
      cookieCheck.disabled = false;
      saveBtn.disabled = false;
    }
  });

  const saveBtn = document.getElementById('saveBtn');
  const testBtn = document.getElementById('testBtn');
  const resetBtn = document.getElementById('resetBtn');

  const versionEl = document.getElementById('version');
  try {
    versionEl.textContent = `${t('extName')} v${ext.runtime.getManifest().version}`;
  } catch {
    versionEl.textContent = t('extName');
  }

  // Restore the factory values into the form; nothing is written until Save.
  resetBtn.addEventListener('click', () => {
    if (saveBtn.disabled || cookieCheck.disabled) return;
    fields.forEach(k => { els[k].value = DEFAULT_CONFIG[k]; });
    checks.forEach(k => { els[k].checked = Boolean(DEFAULT_CONFIG[k]); });
    setMsg(t('optResetDone'));
  });

  saveBtn.addEventListener('click', async () => {
    if (saveBtn.disabled || cookieCheck.disabled) return;
    testAbort?.abort();
    testAbort = null;

    const next = {};
    fields.forEach(k => { next[k] = els[k].value.trim(); });
    checks.forEach(k => { next[k] = els[k].checked; });

    if (!isHttpUrl(next.rpcUrl)) {
      return setMsg(t('optSaveInvalidUrl'), true);
    }

    const proxyCheck = validateProxy(next.globalProxy);
    if (!proxyCheck.ok) {
      return setMsg(t(proxyCheck.errorKey), true);
    }

    // Reject a negative minimum size instead of silently clamping it to 0, which
    // means the opposite of what the user asked for: -5 ("never intercept")
    // would become 0 ("intercept everything") while reporting "Settings saved".
    if (!isValidMinSize(next.minSizeMB)) {
      return setMsg(t('optSaveInvalidMinSize'), true);
    }

    saveBtn.disabled = true;
    try {
      next.globalProxy = proxyCheck.value;
      els.rpcUrl.value = next.rpcUrl;
      els.rpcSecret.value = next.rpcSecret;
      els.globalProxy.value = next.globalProxy;
      els.excludedDomains.value = next.excludedDomains;

      let cookiePermMissing = false;
      if (next.forwardCookies) {
        if (!(await hasCookiePermission())) {
          next.forwardCookies = false;
          els.forwardCookies.checked = false;
          cookiePermMissing = true;
        }
      } else {
        await revokeCookiePermission();
      }

      next.minSizeMB = clampMinSizeMB(next.minSizeMB);
      next.pollIntervalMs = clampPollInterval(next.pollIntervalMs);
      els.minSizeMB.value = next.minSizeMB;
      els.pollIntervalMs.value = next.pollIntervalMs;

      await saveConfig(next);
      setMsg(cookiePermMissing ? t('optCookiePermDenied') : t('optSaved'), cookiePermMissing);
    } catch (err) {
      setMsg(getErrorMessage(err, t('errUnknown')), true);
    } finally {
      saveBtn.disabled = false;
    }
  });

  testBtn.addEventListener('click', async () => {
    if (testBtn.disabled || saveBtn.disabled) return;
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
      setMsg(t('optTestFailed', getErrorMessage(err, t('errUnknown'))), true);
    } finally {
      if (testAbort === controller) testAbort = null;
      testBtn.disabled = false;
    }
  });
});

window.addEventListener('pagehide', () => {
  testAbort?.abort();
  testAbort = null;
});
