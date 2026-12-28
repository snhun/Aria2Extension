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
  optSaveInvalidPollInterval: { message: 'Save failed: the refresh interval must be a positive number.' },
  optNoChanges: { message: 'No changes to save.' },
  optExcludedDomainsDropped: {
    message: 'Settings saved, but these lines are not valid domains and were ignored: $1',
    placeholders: { 1: { content: '$1' } }
  },
  optLoadFailed: { message: 'Could not read the saved settings: $1. Nothing has been changed.', placeholders: { 1: { content: '$1' } } },
  optTesting: { message: 'Testing…' },
  optTestOk: { message: 'Connected (aria2 $1).', placeholders: { 1: { content: '$1' } } },
  optTestFailed: { message: 'Connection failed: $1', placeholders: { 1: { content: '$1' } } },
  optCookiePermDenied: { message: 'Cookie permission was not granted.' },
  errInvalidProxy: { message: 'Invalid proxy' },
  errSocksProxyUnsupported: { message: 'SOCKS is not supported' },
  errInvalidSpeedLimit: { message: 'Invalid speed limit' },
  optSavedApplied: { message: 'Settings saved and applied immediately.' },
  optSavedAppliedTasks: { message: 'Settings saved and applied immediately ($1 task(s) updated).', placeholders: { 1: { content: '$1' } } },
  optSavedApplyPartial: { message: 'Settings saved and applied ($1 updated; some could not be updated).', placeholders: { 1: { content: '$1' } } },
  optSavedApplyFailed: { message: 'Settings saved, but apply failed: $1', placeholders: { 1: { content: '$1' } } }
};

const FIELDS = ['rpcUrl', 'rpcSecret', 'globalProxy', 'maxDownloadLimit', 'maxUploadLimit', 'minSizeMB', 'pollIntervalMs', 'excludedDomains'];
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
  // The init loop retries a rejected read with a short pause between attempts
  // (three reads in one tick are three identical failures), so a page whose
  // storage never answers takes ~300ms to reach its disabled state.
  await settle(400);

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
  assert.equal(page.byId('testBtn').disabled, true,
    'Test is withheld as well: its listener is never registered, so a live button here did nothing');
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
  assert.equal(page.byId('msg').textContent, 'No changes to save.',
    'and says so instead of claiming something was saved');
  page.close();
}

// ------------------- a second Save in the same tab writes nothing again
// The baseline used to stay at the load-time snapshot, so every Save after the
// first re-sent every key the first one had changed — and a value another tab
// wrote in between was overwritten by this tab's stale form value while the page
// reported "Settings saved".
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:6800/jsonrpc', minSizeMB: 5 } });
  const writes = [];
  const realSet = page.env.chrome.api.storage.local.set;
  page.env.chrome.api.storage.local.set = async (patch) => { writes.push(patch); return realSet(patch); };
  page.byId('minSizeMB').value = '20';
  page.click('saveBtn');
  await settle(20);
  // Another tab changes the endpoint behind this page's back.
  Object.assign(page.env.chrome.store, { rpcUrl: 'http://b:2/jsonrpc' });
  page.click('saveBtn');
  await settle(20);
  assert.deepEqual(writes, [{ minSizeMB: 20 }], 'the second Save writes nothing: the baseline moved with the first write');
  assert.equal(page.env.chrome.store.rpcUrl, 'http://b:2/jsonrpc',
    'so the endpoint another tab changed in between is not reverted');
  page.close();
}

// ------------------- a permission revoked elsewhere is not silently rewritten
// The box shows "off" because the browser will not honour the stored `true`. An
// untouched Save must then leave the stored preference alone: writing `false`
// would turn cookie forwarding off for good the next time the permission is
// granted through the browser UI.
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc', forwardCookies: true } });
  assert.equal(page.byId('forwardCookies').checked, false, 'the box reflects what the browser will honour');
  assert.equal(page.byId('msg').textContent, 'Cookie permission was not granted.', 'and says so');
  page.byId('pollIntervalMs').value = '2000';
  page.click('saveBtn');
  await settle(20);
  assert.equal(page.env.chrome.store.forwardCookies, true,
    'a Save that never touched the cookie box does not rewrite the stored preference');
  assert.equal(page.env.chrome.store.pollIntervalMs, 2000, 'while the field that was edited is written');
  page.close();
}

// ------------------- the cookie box is locked while a Save is in flight
// Toggling it mid-save revoked the permission while the click-time snapshot wrote
// `forwardCookies: true`: storage said on, the browser said no permission, and the
// page reported success.
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc' } });
  let release = () => {};
  page.env.chrome.api.storage.local.set = () => new Promise((r) => { release = () => r(); });
  page.byId('minSizeMB').value = '20';
  page.click('saveBtn');
  await settle(10);
  assert.equal(page.byId('forwardCookies').disabled, true, 'the cookie box is locked while a Save is in flight');
  release();
  await settle(20);
  assert.equal(page.byId('forwardCookies').disabled, false, 'and released once the write is done');
  page.close();
}

// ------------------- a zero or negative refresh interval is refused
// It used to be stored as the 1500 ms default while the page said "Settings
// saved" — the same silent rewrite the minimum size refuses for a negative value.
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc', pollIntervalMs: 1500 } });
  for (const bad of ['0', '-1', 'abc']) {
    page.byId('pollIntervalMs').value = bad;
    page.click('saveBtn');
    await settle(20);
    assert.match(page.byId('msg').textContent, /refresh interval/, `a ${bad} interval is refused with a message`);
    assert.equal(page.env.chrome.store.pollIntervalMs, 1500, `and nothing is written for ${bad}`);
  }
  // Empty still means "not filled in" (the default), and an out-of-range positive
  // value is clamped — visibly, in the field.
  page.byId('pollIntervalMs').value = '';
  page.click('saveBtn');
  await settle(20);
  assert.notEqual(page.byId('msg').textContent, 'Save failed: the refresh interval must be a positive number.',
    'an empty interval is accepted');
  assert.equal(page.byId('pollIntervalMs').value, '1500',
    'and the field shows the default the empty value resolves to');
  page.byId('pollIntervalMs').value = '300';
  page.click('saveBtn');
  await settle(20);
  assert.equal(page.env.chrome.store.pollIntervalMs, 500, 'an interval below the floor is clamped');
  assert.equal(page.byId('pollIntervalMs').value, '500', 'and the field shows the clamped value');
  page.close();
}

// ------------------- no permission API means "denied", not a silently dead box
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc' } });
  page.env.chrome.api.permissions.request = undefined;
  const box = page.byId('forwardCookies');
  box.checked = true;
  box.dispatchEvent({ type: 'change', target: box });
  await settle(20);
  assert.equal(box.checked, false, 'without a permission API the box cannot stay ticked');
  assert.equal(page.byId('msg').textContent, 'Cookie permission was not granted.', 'and the user is told why');
  page.close();
}

// ------------------- excluded-domain lines that cannot become rules are named
// The parser silently ignores a line it cannot turn into a hostname (an interior
// wildcard, an opaque scheme, a control character), so the page used to say
// "Settings saved" while the user believed that host was excluded.
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc', excludedDomains: 'ok.example' } });
  page.byId('excludedDomains').value = 'good.example\na.*.com\ndata:text/html,x\n*.wild.example';
  page.click('saveBtn');
  await settle(20);
  assert.match(page.byId('msg').textContent, /not valid domains/,
    'a save that ignores lines says so');
  assert.match(page.byId('msg').textContent, /a\.\*\.com/, 'and names them');
  assert.match(page.byId('msg').textContent, /data:text\/html,x/, 'including the opaque-scheme one');
  assert.equal(page.byId('msg').textContent.includes('good.example'), false,
    'but not the lines that did become rules');
  assert.equal(page.env.chrome.store.excludedDomains, 'good.example\na.*.com\ndata:text/html,x\n*.wild.example',
    'the stored text is untouched: only the rules it yields are dropped');
  page.close();
}
// ...and a clean save is unaffected.
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc' } });
  page.byId('excludedDomains').value = 'a.example\n*.b.example\nhttps://c.example/path';
  page.click('saveBtn');
  await settle(20);
  assert.equal(page.byId('msg').textContent, 'Settings saved', 'lines that all become rules save silently');
  page.close();
}

// ------------------- an untouched Save never writes, even for un-normalised storage
// A stored value whose spelling differs from its normalised form (trailing
// whitespace, an uppercase proxy scheme) used to look like an edit, so an
// untouched Save wrote it back — over a value another tab had just changed.
{
  const page = await loadOptions({
    cfg: {
      rpcUrl: '  http://a:1/jsonrpc  ', excludedDomains: 'a.com\n\n',
      globalProxy: 'HTTP://127.0.0.1:7890', minSizeMB: 10, pollIntervalMs: 1500
    }
  });
  const writes = [];
  const realSet = page.env.chrome.api.storage.local.set;
  page.env.chrome.api.storage.local.set = async (patch) => { writes.push(patch); return realSet(patch); };
  page.click('saveBtn');
  await settle(20);
  assert.deepEqual(writes, [], 'nothing is written when no field was edited');
  assert.equal(page.byId('msg').textContent, 'No changes to save.', 'and the page says so');
  page.close();
}

// ------------------- Reset and Test are locked while a Save is in flight
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc' } });
  let release = () => {};
  page.env.chrome.api.storage.local.set = () => new Promise((r) => { release = () => r(); });
  page.byId('minSizeMB').value = '20';
  page.click('saveBtn');
  await settle(10);
  assert.equal(page.byId('resetBtn').disabled, true, 'Reset is locked while a Save is in flight');
  assert.equal(page.byId('testBtn').disabled, true, 'and so is Test');
  release();
  await settle(20);
  assert.equal(page.byId('resetBtn').disabled, false, 'both are released once the write is done');
  assert.equal(page.byId('testBtn').disabled, false, 'including Test');
  page.close();
}

// ------------------- Reset + Save actually turns off forwardCookies when permission is granted
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc', forwardCookies: true } });
  // Simulate a page that loaded with cookie permission already granted.
  page.close();

  const env = installBrowserEnv({ messages: MESSAGES, manifest: { version: '1.2.3' } });
  const { document } = env;
  Object.assign(env.chrome.store, { rpcUrl: 'http://a:1/jsonrpc', forwardCookies: true });
  let cookieGranted = true;
  let removeCalls = 0;
  env.chrome.api.permissions.contains = async () => cookieGranted;
  env.chrome.api.permissions.remove = async () => { removeCalls++; cookieGranted = false; return true; };

  for (const id of ALL_IDS) {
    const tag = CHECKS.includes(id) ? 'input' : (id.endsWith('Btn') ? 'button' : (id === 'msg' || id === 'version' ? 'span' : 'input'));
    const el = document.createElement(tag);
    el.id = id;
    if (tag === 'input') el.value = '';
    document.body.append(el);
  }
  const byId = (id) => document.getElementById(id);
  await import(`${OPTIONS_URL.href}?options=${Math.random()}`);
  document.dispatchEvent({ type: 'DOMContentLoaded', target: document });
  await settle(50);

  assert.equal(byId('forwardCookies').checked, true, 'loaded with forwardCookies enabled');
  byId('resetBtn').dispatchEvent({ type: 'click', target: byId('resetBtn') });
  assert.equal(byId('forwardCookies').checked, false, 'Reset unchecks forwardCookies');
  byId('saveBtn').dispatchEvent({ type: 'click', target: byId('saveBtn') });
  await settle(30);
  assert.equal(byId('forwardCookies').checked, false, 'Save keeps forwardCookies unchecked after Reset');
  assert.equal(env.chrome.store.forwardCookies, false, 'Save persists forwardCookies: false');
  assert.equal(removeCalls, 1, 'Save revokes the cookie permission');
  env.teardown();
}
// ------------------- global speed limit fields: normalise on save, reject invalid, clear on reset
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc' } });
  page.byId('maxDownloadLimit').value = ' 2m ';
  page.byId('maxUploadLimit').value = '512k';
  page.click('saveBtn');
  await settle(30);
  assert.equal(page.byId('maxDownloadLimit').value, '2M', 'download limit is normalised in the form');
  assert.equal(page.byId('maxUploadLimit').value, '512K', 'upload limit is normalised in the form');
  assert.equal(page.env.chrome.store.maxDownloadLimit, '2M', 'normalised download limit is persisted');
  assert.equal(page.env.chrome.store.maxUploadLimit, '512K', 'normalised upload limit is persisted');

  // Invalid decimal speed limit is rejected without overwriting stored values.
  page.byId('maxDownloadLimit').value = '1.5M';
  page.click('saveBtn');
  await settle(30);
  assert.equal(page.byId('msg').textContent, MESSAGES.errInvalidSpeedLimit.message, 'invalid speed limit shows error');
  assert.equal(page.env.chrome.store.maxDownloadLimit, '2M', 'rejected speed limit does not overwrite storage');

  // 0 normalises to empty string (unlimited) and Reset clears both fields.
  page.byId('maxDownloadLimit').value = '0';
  page.click('saveBtn');
  await settle(30);
  assert.equal(page.byId('maxDownloadLimit').value, '', '0 normalises to empty string');
  assert.equal(page.env.chrome.store.maxDownloadLimit, '', 'unlimited speed limit is persisted as empty string');

  page.click('resetBtn');
  assert.equal(page.byId('maxUploadLimit').value, '', 'Reset clears maxUploadLimit');
  page.close();
}

// ------------------- form stays locked until async cookie permission check finishes
{
  const env = installBrowserEnv({ messages: MESSAGES, manifest: { version: '1.2.3' } });
  const { document } = env;
  Object.assign(env.chrome.store, { rpcUrl: 'http://a:1/jsonrpc', forwardCookies: true });
  let releasePerm = () => {};
  env.chrome.api.permissions.contains = () => new Promise((r) => { releasePerm = r; });

  for (const id of ALL_IDS) {
    const tag = CHECKS.includes(id) ? 'input' : (id.endsWith('Btn') ? 'button' : (id === 'msg' || id === 'version' ? 'span' : 'input'));
    const el = document.createElement(tag);
    el.id = id;
    if (tag === 'input') el.value = '';
    document.body.append(el);
  }
  const byId = (id) => document.getElementById(id);
  await import(`${OPTIONS_URL.href}?options=${Math.random()}`);
  document.dispatchEvent({ type: 'DOMContentLoaded', target: document });
  await settle(20);

  assert.equal(byId('saveBtn').disabled, true, 'Save stays disabled while load-time cookie permission check is pending');
  assert.equal(byId('forwardCookies').disabled, true, 'checkbox stays disabled while permission check is pending');

  releasePerm(true);
  await settle(20);
  assert.equal(byId('saveBtn').disabled, false, 'Save unlocks once permission check and listener setup finish');
  assert.equal(byId('forwardCookies').checked, true, 'checkbox remains checked when permission is granted');
  env.teardown();
}

// ------------------- saving globalProxy or speed limits triggers immediate background apply
{
  const page = await loadOptions({ cfg: { rpcUrl: 'http://a:1/jsonrpc' } });
  const sent = [];
  page.env.chrome.api.runtime.sendMessage = async (msg) => {
    sent.push(msg);
    if (msg.applyProxy) return { ok: true, applied: true, updatedTasks: 2, skippedTasks: 0, failedTasks: 0, unresumedTasks: 0, unconfirmed: false };
    return { ok: true, applied: true, updatedTasks: 0, skippedTasks: 0, failedTasks: 0, unresumedTasks: 0, unconfirmed: false };
  };

  // Unrelated edit does not trigger applyGlobalSettings.
  page.byId('minSizeMB').value = '25';
  page.click('saveBtn');
  await settle(20);
  assert.equal(sent.length, 0, 'changing minSizeMB alone does not call applyGlobalSettings');

  // Changing globalProxy triggers applyGlobalSettings and reports updated task count.
  page.byId('globalProxy').value = 'http://127.0.0.1:7890';
  page.click('saveBtn');
  await settle(20);
  assert.equal(sent.length, 1, 'saving globalProxy sends applyGlobalSettings');
  assert.deepEqual(sent[0], {
    type: 'applyGlobalSettings',
    applyProxy: true,
    globalProxy: 'http://127.0.0.1:7890',
    applySpeedLimit: false,
    maxDownloadLimit: '',
    maxUploadLimit: ''
  });
  assert.equal(page.byId('msg').textContent, 'Settings saved and applied immediately (2 task(s) updated).');

  // Changing speed limit triggers applyGlobalSettings and reports immediate apply.
  page.byId('maxDownloadLimit').value = '2M';
  page.click('saveBtn');
  await settle(20);
  assert.equal(sent.length, 2, 'saving maxDownloadLimit sends applyGlobalSettings');
  assert.equal(sent[1].applyProxy, false);
  assert.equal(sent[1].applySpeedLimit, true);
  assert.equal(sent[1].maxDownloadLimit, '2M');
  assert.equal(page.byId('msg').textContent, 'Settings saved and applied immediately.');

  // When Aria2 is offline, settings are still saved and the failure is surfaced honestly.
  page.env.chrome.api.runtime.sendMessage = async () => ({ ok: false, error: 'Cannot connect' });
  page.byId('maxUploadLimit').value = '500K';
  page.click('saveBtn');
  await settle(20);
  assert.equal(page.env.chrome.store.maxUploadLimit, '500K', 'setting is persisted even when Aria2 is unreachable');
  assert.equal(page.byId('msg').textContent, 'Settings saved, but apply failed: Cannot connect');

  // Clicking Save again after Aria2 comes back online retries applyGlobalSettings without redundant storage writes.
  const retryWrites = [];
  const realSet = page.env.chrome.api.storage.local.set;
  page.env.chrome.api.storage.local.set = async (p) => { retryWrites.push(p); return realSet(p); };
  let retriedMsg = null;
  page.env.chrome.api.runtime.sendMessage = async (msg) => {
    retriedMsg = msg;
    return { ok: true, applied: true, updatedTasks: 0, skippedTasks: 0, failedTasks: 0, unresumedTasks: 0, unconfirmed: false };
  };
  page.click('saveBtn');
  await settle(20);
  assert.deepEqual(retryWrites, [], 'retrying a failed live sync writes nothing redundant to storage');
  assert.equal(retriedMsg?.type, 'applyGlobalSettings', 'Save retries the failed applyGlobalSettings call');
  assert.equal(retriedMsg?.applySpeedLimit, true, 'retried call preserves the failed applySpeedLimit flag');
  assert.equal(page.byId('msg').textContent, 'Settings saved and applied immediately.');

  // Once live sync has succeeded, another untouched Save returns to "No changes to save."
  retriedMsg = null;
  page.click('saveBtn');
  await settle(20);
  assert.equal(retriedMsg, null, 'no further applyGlobalSettings call after sync succeeded');
  assert.equal(page.byId('msg').textContent, 'No changes to save.');
  page.close();
}

// ------------------- pre-existing invalid excludedDomains line never shadows liveSync status
{
  const page = await loadOptions({
    cfg: { rpcUrl: 'http://a:1/jsonrpc', excludedDomains: 'ok.example\na.*.com' }
  });
  page.env.chrome.api.runtime.sendMessage = async () => ({
    ok: true, applied: true, updatedTasks: 1, skippedTasks: 0, failedTasks: 0, unresumedTasks: 0, unconfirmed: false
  });
  page.byId('globalProxy').value = 'http://127.0.0.1:7890';
  page.click('saveBtn');
  await settle(20);
  assert.equal(
    page.byId('msg').textContent,
    'Settings saved and applied immediately (1 task(s) updated).',
    'untouched excludedDomains does not shadow liveSync confirmation'
  );

  // When both excludedDomains (invalid) and globalProxy are edited and Aria2 fails, apply failure takes precedence.
  page.env.chrome.api.runtime.sendMessage = async () => ({ ok: false, error: 'RPC down' });
  page.byId('excludedDomains').value = 'ok.example\nb.*.com';
  page.byId('globalProxy').value = 'http://127.0.0.1:8080';
  page.click('saveBtn');
  await settle(20);
  assert.equal(
    page.byId('msg').textContent,
    'Settings saved, but apply failed: RPC down',
    'liveSync failure takes precedence over excluded-domain drop warnings'
  );
  page.close();
}

console.log('ALL TESTS PASSED: options (healthy load fills the form from stored settings and reports the manifest version, an unreadable config is surfaced and disables Save/Reset/fields instead of presenting the factory defaults as the stored values — the failure that would otherwise let a Save overwrite a real endpoint and secret, a transient read failure is retried and recovers the real configuration, Save rejects an invalid endpoint without writing, Reset only repopulates the form without persisting, a Save writes only the keys this page actually changed so a stale tab cannot revert the endpoint or secret set by another tab (including on a second Save in the same tab), a Save with no edits writes nothing, a cookie permission revoked elsewhere is not silently rewritten, the cookie box is locked while a Save is in flight, a zero or negative refresh interval is refused instead of being stored as the default, a missing permission API is reported as denied, and Test is withheld when the settings cannot be read)');
