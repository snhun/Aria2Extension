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
  isValidPollInterval,
  parseExcludedDomains,
  hasCookiePermission,
  getErrorMessage
} from './lib/ext.js';
import { clearTaskHeaders } from './lib/headers.js';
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
  // Whatever cookie was captured for a retry (lib/headers.js) must not stay in
  // memory once forwarding is off. Independent of the permission call below, so
  // it runs even where `permissions.remove` does not exist.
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

  // Guarded: a page without #version must not abort the whole initialisation
  // (which would leave an empty form that a Save could write over the settings).
  const versionEl = document.getElementById('version');
  try {
    if (versionEl) versionEl.textContent = `${t('extName')} v${ext.runtime.getManifest().version}`;
  } catch {
    if (versionEl) versionEl.textContent = t('extName');
  }

  // `readConfig()` propagates a storage failure instead of substituting the
  // defaults: this page would otherwise show — and, on the next Save, *write* —
  // the factory values over the user's real configuration. A settings form must
  // not silently offer defaults as if they were the stored settings, so a read
  // failure is surfaced and the Save button is withheld until a read works.
  let cfg = null;
  let loadError = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      cfg = await readConfig();
      break;
    } catch (err) {
      loadError = getErrorMessage(err, t('errUnknown'));
      // A short pause between attempts: the failure is usually momentary (profile
      // still loading, lock contention), and three reads in the same tick are
      // three identical failures.
      if (attempt < 2) await new Promise((r) => setTimeout(r, 150));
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
    // Test is disabled too: its listener is registered below, so a live button
    // here was a control that looked usable and did nothing at all.
    document.getElementById('testBtn').disabled = true;
    return;
  }

  fields.forEach(k => { els[k].value = cfg[k] ?? ''; });
  checks.forEach(k => { els[k].checked = Boolean(cfg[k]); });

  // The values this page started from. Save writes only the keys whose *current*
  // form value differs from this snapshot, so a settings tab that has been open
  // for a while cannot revert a change made in another tab (or revoke a cookie
  // permission that tab just obtained) while reporting "Settings saved".
  // ...and normalised the same way Save normalises its input, so an untouched
  // field whose *stored* spelling differs from its normalised form (trailing
  // whitespace, an uppercase proxy scheme) is not mistaken for an edit and
  // written back over a value another tab has just changed.
  const loaded = {
    ...cfg,
    rpcUrl: String(cfg.rpcUrl ?? '').trim(),
    rpcSecret: String(cfg.rpcSecret ?? '').trim(),
    globalProxy: validateProxy(cfg.globalProxy).value,
    excludedDomains: String(cfg.excludedDomains ?? '').trim(),
    minSizeMB: clampMinSizeMB(cfg.minSizeMB),
    pollIntervalMs: clampPollInterval(cfg.pollIntervalMs)
  };
  // What storage said about cookie forwarding, before the permission check below
  // may lower the baseline: the box can only show "off" because the browser
  // would not honour the stored `true`, and that can change while this page is
  // open.
  const storedForwardCookies = Boolean(cfg.forwardCookies);

  const saveBtn = document.getElementById('saveBtn');
  const testBtn = document.getElementById('testBtn');
  const resetBtn = document.getElementById('resetBtn');

  // Two independent reasons to keep Save disabled, plus one function that folds
  // them into the button's state. A single flag was written by both the save
  // handler and the cookie-permission handler, so whichever `finally` ran last
  // re-enabled the button — and a Save issued in that window wrote a snapshot
  // that a still-in-flight earlier Save then overwrote.
  //
  // The cookie box is part of the same lock: it must not be toggled while a Save
  // is in flight, or the patch written from the click-time snapshot (`true`) and
  // the permission the untick just revoked disagree — storage says forwarding is
  // on, the browser says there is no permission, and the page reported success.
  // Reset and Test are locked by the same function: both handlers bail out
  // silently during a Save or a permission prompt, which read as a broken button.
  let saving = false;
  let cookiePromptOpen = false;
  const cookieCheck = els.forwardCookies;
  const syncSaveEnabled = () => {
    const locked = saving || cookiePromptOpen;
    saveBtn.disabled = locked;
    // Reset and Test must be locked too: both handlers bail out silently while a
    // Save or a permission prompt is in flight, which read as a broken button.
    resetBtn.disabled = locked;
    testBtn.disabled = locked;
    cookieCheck.disabled = locked;
  };

  // Drop a stored `true` that the browser will not honour: the permission was
  // revoked outside this page. The stored value is left alone — the baseline is
  // lowered instead, so a Save that never touched this field does not rewrite the
  // user's choice to `false` behind their back. Forwarding stays off either way
  // (the background checks the permission itself), and the message below says why
  // the box shows "off".
  if (cookieCheck.checked && !(await hasCookiePermission())) {
    cookieCheck.checked = false;
    loaded.forwardCookies = false;
    setMsg(t('optCookiePermDenied'), true);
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
    if (!ext.permissions?.request) {
      // No prompt API at all: the box must not stay ticked with nothing behind
      // it, and the user has to be told why.
      cookieCheck.checked = false;
      setMsg(t('optCookiePermDenied'), true);
      return;
    }
    // The permission prompt keeps `permissions.request` pending for as long as it
    // is on screen (seconds). Save/Reset/Test are all locked while it is open, so
    // without a message a click in that window would do nothing at all: no write,
    // no feedback, and (before they were locked) not even a disabled button.
    cookiePromptOpen = true;
    syncSaveEnabled();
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
      cookiePromptOpen = false;
      syncSaveEnabled();
    }
  });

  // Restore the factory values into the form; nothing is written until Save.
  resetBtn.addEventListener('click', () => {
    if (saveBtn.disabled || cookieCheck.disabled) return;
    // A test in flight would otherwise report "Connected (aria2 …)" against a form
    // that has since been reset.
    testAbort?.abort();
    testAbort = null;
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
    // The same rule for the interval: a zero or negative one used to be stored as
    // the 1500 ms default while the page said "Settings saved". An empty field
    // still means "not filled in" and an out-of-range positive value is clamped
    // (and shown clamped).
    if (!isValidPollInterval(next.pollIntervalMs)) {
      return setMsg(t('optSaveInvalidPollInterval'), true);
    }

    // A line that cannot become a rule is ignored by the parser — an interior
    // wildcard, an opaque scheme, a control character — and until now the page
    // said "Settings saved" while the user believed that host was excluded. The
    // ignored lines are collected so the save can name them.
    const droppedRules = [];
    parseExcludedDomains(next.excludedDomains, droppedRules);

    saving = true;
    syncSaveEnabled();
    try {
      next.globalProxy = proxyCheck.value;
      els.rpcUrl.value = next.rpcUrl;
      els.rpcSecret.value = next.rpcSecret;
      els.globalProxy.value = next.globalProxy;
      els.excludedDomains.value = next.excludedDomains;

      // The permission may have been granted since this page loaded — the box
      // showed "off" only because the browser would not honour the stored `true`
      // then. Honour it now, so storage, the permission and the UI agree.
      if (storedForwardCookies && !next.forwardCookies && await hasCookiePermission()) {
        next.forwardCookies = true;
        els.forwardCookies.checked = true;
        loaded.forwardCookies = true;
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

      // Write only what actually differs from what this page loaded. Writing the
      // whole snapshot made a stale tab authoritative over keys it never touched.
      const patch = {};
      for (const k of [...fields, ...checks]) {
        if (next[k] !== loaded[k]) patch[k] = next[k];
      }
      const wrote = Object.keys(patch).length > 0;
      if (wrote) await saveConfig(patch);
      // Advance the baseline to what this page now knows. Without it the second
      // Save in a session re-sent every field the first one had changed, so a
      // value another tab wrote in between was silently overwritten by this tab's
      // stale form value — and an untouched Save wrote `minSizeMB` all over again.
      Object.assign(loaded, patch);

      // Release the permission only when the user really turned forwarding off
      // in *this* page (i.e. the change is part of what is being written). Doing
      // it whenever the box is merely unchecked revoked a grant made in another
      // tab, and did so before the write was known to succeed.
      if (!next.forwardCookies && Object.hasOwn(patch, 'forwardCookies')) {
        await revokeCookiePermission();
      }
      if (cookiePermMissing) {
        setMsg(t('optCookiePermDenied'), true);
      } else if (droppedRules.length) {
        // Kept visible and styled as a problem: the settings *were* saved, but
        // part of what the user wrote does nothing.
        const shown = droppedRules.slice(0, 5).join(' · ');
        const more = droppedRules.length > 5 ? ` (+${droppedRules.length - 5})` : '';
        setMsg(t('optExcludedDomainsDropped', `${shown}${more}`), true);
      } else if (!wrote) {
        setMsg(t('optNoChanges'));
      } else {
        setMsg(t('optSaved'));
      }
    } catch (err) {
      setMsg(getErrorMessage(err, t('errUnknown')), true);
    } finally {
      saving = false;
      syncSaveEnabled();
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
  // The page may come back from the bfcache, so the aborted test must not leave
  // "Testing connection…" on screen with nothing running.
  if (testAbort) {
    testAbort.abort();
    testAbort = null;
    if (msgEl?.textContent === t('optTesting')) setMsg('');
  }
});
