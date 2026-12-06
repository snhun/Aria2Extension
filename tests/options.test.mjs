/**
 * Runtime tests for src/options.js — the settings page.
 *
 * The page is the only place a user's configuration can be *overwritten*, so the
 * failure that matters most is not a cosmetic one: when the stored settings cannot
 * be read, showing the factory defaults as if they were the saved values means the
 * next Save silently replaces a working remote endpoint and secret with
 * `127.0.0.1:6800` and an empty token. A defaults-substituting reader does exactly that,
 * so this suite pins the contract that the page must not build its form from it.
 */
import assert from 'node:assert/strict';
import { installBrowserEnv, settle } from './helpers/dom.mjs';

const OPTIONS_URL = new URL('../src/options.js', import.meta.url);
const MESSAGES = {
  extName: { message: 'Aria2 Download' },
  errUnknown: { message: 'Unknown error' },
  optSaved: { message: 'Settings saved' },
  optResetDone: { message: 'Factory values restored — press Save to apply.' },
  optSaveInvalidUrl: { message: 'Save failed: the RPC URL is not a valid http(s) URL.' },
  optSaveInvalidMinSize: { message: 'Save failed: the minimum file size must be 0 or more.' },
  optLoadFailed: { message: 'Could not read the saved settings: $1. Nothing has been changed.', placeholders: { 1: { content: '$1' } } },
  optTesting: { message: 'Testing…' },
  optTestOk: { message: 'Connected (aria2 $1).', placeholders: { 1: { content: '$1' } } },
  optTestFailed: { message: 'Connection failed: $1', placeholders: { 1: { content: '$1' } } },
  optCookiePermDenied: { message: 'Cookie permission was not granted.' },
  errInvalidProxy: { message: 'Invalid proxy' },
  errSocksProxyUnsupported: { message: 'SOCKS is not supported' }
};

const FIELDS = ['rpcUrl', 'rpcSecret', 'globalProxy', 'minSizeMB', 'pollIntervalMs', 'excludedDomains'];
const CHECKS = ['interceptEnabled', 'forwardCookies'];
const ALL_IDS = [...FIELDS, ...CHECKS, 'saveBtn', 'testBtn', 'resetBtn', 'msg', 'version'];

/**
 * Build the elements options.js looks up by id, then load and boot the page.
 *
 * `storageGet` replaces the storage read so a failure can be injected before the
 * module's DOMContentLoaded handler runs.
 */
async function loadOptions({ cfg = {}, storageGet = null } = {}) {
  const env = installBrowserEnv({ messages: MESSAGES, manifest: { version: '1.2.3' } });
  const { document } = env;
  const api = env.chrome.api;
  Object.assign(env.chrome.store, cfg);
  if (storageGet) api.storage.local.get = storageGet;

  for (const id of ALL_IDS) {
    const tag = CHECKS.includes(id) ? 'input' : (id.endsWith('Btn') ? 'button' : (id === 'msg' || id === 'version' ? 'span' : 'input'));
    const el = document.createElement(tag);
    el.id = id;
    // A real <input> always exposes a string `.value`; options.js relies on that
    // (`next[k] = els[k].value.trim()`), so the stand-in must too.
    if (tag === 'input') el.value = '';
    document.body.append(el);
  }
  const byId = (id) => document.getElementById(id);

  await import(`${OPTIONS_URL.href}?options=${Math.random()}`);
  document.dispatchEvent({ type: 'DOMContentLoaded', target: document });
  await settle(20);

  return {
    env,
    byId,
    /** Click a button the way a user would. */
    click: (id) => byId(id).dispatchEvent({ type: 'click', target: byId(id) }),
    close: () => env.teardown()
  };
}

// -------------------------------------------------- a healthy load fills the form
{
  const page = await loadOptions({
    cfg: { rpcUrl: 'http://my:6800/jsonrpc', rpcSecret: 'sekret', minSizeMB: 5, pollIntervalMs: 2000 }
  });
  assert.equal(page.byId('rpcUrl').value, 'http://my:6800/jsonrpc', 'the stored endpoint is shown');
  assert.equal(page.byId('minSizeMB').value, '5', 'the stored minimum size is shown (form values are strings)');
  assert.equal(page.byId('saveBtn').disabled, false, 'Save is available when the settings loaded');
  assert.equal(page.byId('msg').textContent, '', 'a healthy load shows no error');
  assert.match(page.byId('version').textContent, /v1\.2\.3/, 'the version line carries the manifest version');
  page.close();
}

// ------------------------- an unreadable config must NOT be replaced by defaults
// This is the destructive case: the page used to call a defaults-substituting reader, which returns
// DEFAULT_CONFIG when storage fails. The form then showed the factory endpoint and
// an empty secret, and pressing Save wrote them over the real configuration.
{
  const page = await loadOptions({
    cfg: { rpcUrl: 'http://real:6800/jsonrpc', rpcSecret: 'sekret' },
    storageGet: async () => { throw new Error('storage down'); }
  });
  assert.equal(page.byId('rpcUrl').value, '',
    'the factory endpoint is not presented as the stored value');
  assert.equal(page.byId('saveBtn').disabled, true,
    'Save is withheld, so the defaults cannot be written over the real settings');
  assert.equal(page.byId('resetBtn').disabled, true, 'Reset is withheld too');
  assert.equal(page.byId('rpcUrl').disabled, true, 'the fields are not editable');
  assert.match(page.byId('msg').textContent, /Could not read the saved settings: storage down/,
    'the failure is reported with its cause');
  page.close();
}

// ------------------------------------ a transient read failure is retried, not fatal
{
  const store = { rpcUrl: 'http://real:6800/jsonrpc', rpcSecret: 'sekret' };
  let calls = 0;
  const page = await loadOptions({
    cfg: store,
    storageGet: async (defaults) => {
      calls++;
      if (calls === 1) throw new Error('transient');
      const out = { ...defaults };
      for (const key of Object.keys(defaults)) {
        if (Object.hasOwn(store, key)) out[key] = store[key];
      }
      return out;
    }
  });
  assert.equal(calls >= 2, true, 'a failed read is retried');
  assert.equal(page.byId('rpcUrl').value, 'http://real:6800/jsonrpc',
    'the retry recovers the real configuration instead of falling back to defaults');
  assert.equal(page.byId('saveBtn').disabled, false, 'Save is available once the read succeeds');
  page.close();
}

// ------------------------------------------- Save validates before it writes
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://ok:6800/jsonrpc' } });
  page.byId('rpcUrl').value = 'not-a-url';
  page.click('saveBtn');
  await settle(20);
  assert.match(page.byId('msg').textContent, /not a valid http\(s\) URL/,
    'an invalid endpoint is rejected with a specific message');
  assert.equal(page.env.chrome.store.rpcUrl, 'http://ok:6800/jsonrpc',
    'nothing is written when validation fails');
  page.close();
}

// --------------------------------------- Reset restores factory values into the form
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://mine:1/jsonrpc', minSizeMB: 7 } });
  page.click('resetBtn');
  await settle(5);
  assert.equal(page.byId('rpcUrl').value, 'http://127.0.0.1:6800/jsonrpc',
    'Reset puts the factory endpoint in the field');
  assert.equal(page.env.chrome.store.rpcUrl, 'http://mine:1/jsonrpc',
    'Reset does not write anything until Save is pressed');
  page.close();
}

// ------------------------- Save writes only what this page actually changed
// A settings tab that has been open for a while used to write its whole load-time
// snapshot, so it reverted an endpoint/secret changed in another tab and revoked a
// cookie permission that tab had just obtained — while reporting "Settings saved".
{
  const page = await loadOptions({
    cfg: { rpcUrl: 'http://a:6800/jsonrpc', rpcSecret: 'fromA', minSizeMB: 5, forwardCookies: false }
  });
  // Another tab changes the endpoint and secret behind this page's back.
  Object.assign(page.env.chrome.store, { rpcUrl: 'http://b:2/jsonrpc', rpcSecret: 'rotatedByB' });
  // This page only touches the minimum size.
  page.byId('minSizeMB').value = '20';
  page.click('saveBtn');
  await settle(20);
  assert.equal(page.env.chrome.store.minSizeMB, 20, 'the edited field is written');
  assert.equal(page.env.chrome.store.rpcUrl, 'http://b:2/jsonrpc',
    'the endpoint changed in another tab is not reverted');
  assert.equal(page.env.chrome.store.rpcSecret, 'rotatedByB',
    'the secret changed in another tab is not reverted');
  page.close();
}

// ------------------------- an untouched page writes nothing at all
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc', minSizeMB: 5 } });
  const writes = [];
  const realSet = page.env.chrome.api.storage.local.set;
  page.env.chrome.api.storage.local.set = async (patch) => { writes.push(patch); return realSet(patch); };
  page.click('saveBtn');
  await settle(20);
  assert.deepEqual(writes, [], 'a Save with no edits writes nothing');
  assert.equal(page.byId('msg').textContent, 'Settings saved', 'and still reports success');
  page.close();
}

console.log('ALL TESTS PASSED: options (healthy load fills the form from stored settings and reports the manifest version, an unreadable config is surfaced and disables Save/Reset/fields instead of presenting the factory defaults as the stored values — the failure that would otherwise let a Save overwrite a real endpoint and secret, a transient read failure is retried and recovers the real configuration, Save rejects an invalid endpoint without writing, Reset only repopulates the form without persisting, a Save writes only the keys this page actually changed so a stale tab cannot revert the endpoint or secret set by another tab, and a Save with no edits writes nothing)');
