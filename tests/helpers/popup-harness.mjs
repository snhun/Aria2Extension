/**
 * Loads `src/popup.js` into a fake DOM.
 *
 * popup.js is a page script, not a module with exports: importing it runs it and
 * its only entry point is the `DOMContentLoaded` listener. So the harness:
 *
 *   1. installs the fake `document` / `chrome` globals,
 *   2. imports a cache-busted copy of the module,
 *   3. fires `DOMContentLoaded` and lets the async handler settle,
 *   4. exposes the fake DOM plus the `<div id="list">` contents for assertions.
 *
 * Everything the popup looks up by id is created here, mirroring the ids in
 * src/popup.html. If popup.js starts using a new id, `getElementById()` returns
 * null and the first assertion against it fails — which is the point: the
 * harness must not silently paper over a missing node.
 */
import { installBrowserEnv, settle } from './dom.mjs';

const POPUP_URL = new URL('../../src/popup.js', import.meta.url);

/** The element ids src/popup.html defines, in the order the popup reads them. */
const POPUP_IDS = [
  'globalStat', 'list', 'toast', 'connBanner', 'uriInput', 'addBtn', 'pauseAllBtn',
  'dropOverlay', 'speedLimitBtn', 'purgeBtn', 'openOptions', 'proxyDialog', 'proxyTaskName',
  'taskProxyInput', 'proxyDlgErr', 'proxyDlgHint', 'proxyCancelBtn', 'proxySaveBtn',
  'pickTorrentBtn', 'torrentFileInput'
];

/**
 * Build the DOM tree popup.js expects.
 *
 * The structure mirrors popup.html closely enough for `closest()` walks and for
 * `dom.list.firstElementChild` to behave like the real page: the toolbar and
 * dialog live outside #list, so the reconciliation cursor walk cannot trip over
 * them.
 */
function buildDom(document) {
  const body = document.body;
  const header = document.createElement('header');
  const globalStat = document.createElement('span');
  globalStat.id = 'globalStat';
  header.appendChild(globalStat);

  const toolbar = document.createElement('div');
  // A <textarea>, like popup.html: a single-line <input> cannot hold the newlines
  // a pasted list is split on.
  const uriInput = document.createElement('textarea');
  uriInput.id = 'uriInput';
  const pickTorrentBtn = document.createElement('button');
  pickTorrentBtn.id = 'pickTorrentBtn';
  const torrentFileInput = document.createElement('input');
  torrentFileInput.id = 'torrentFileInput';
  const pauseAllBtn = document.createElement('button');
  pauseAllBtn.id = 'pauseAllBtn';
  pauseAllBtn.disabled = true;
  const addBtn = document.createElement('button');
  addBtn.id = 'addBtn';
  toolbar.append(uriInput, pickTorrentBtn, torrentFileInput, pauseAllBtn, addBtn);

  const toast = document.createElement('div');
  toast.id = 'toast';
  toast.style.display = 'none';

  const connBanner = document.createElement('div');
  connBanner.id = 'connBanner';

  const list = document.createElement('div');
  list.id = 'list';

  const dropOverlay = document.createElement('div');
  dropOverlay.id = 'dropOverlay';

  const proxyDlg = document.createElement('dialog');
  proxyDlg.id = 'proxyDialog';
  const proxyTaskName = document.createElement('div');
  proxyTaskName.id = 'proxyTaskName';
  const proxyInput = document.createElement('input');
  proxyInput.id = 'taskProxyInput';
  const proxyErr = document.createElement('div');
  proxyErr.id = 'proxyDlgErr';
  proxyErr.style.display = 'none';
  const proxyHint = document.createElement('div');
  proxyHint.id = 'proxyDlgHint';
  const proxyCancelBtn = document.createElement('button');
  proxyCancelBtn.id = 'proxyCancelBtn';
  const proxySaveBtn = document.createElement('button');
  proxySaveBtn.id = 'proxySaveBtn';
  proxyDlg.append(proxyTaskName, proxyInput, proxyErr, proxyHint, proxyCancelBtn, proxySaveBtn);

  const speedLimitBtn = document.createElement('button');
  speedLimitBtn.id = 'speedLimitBtn';
  const openOptions = document.createElement('button');
  openOptions.id = 'openOptions';
  const purgeBtn = document.createElement('button');
  purgeBtn.id = 'purgeBtn';

  body.append(header, toolbar, toast, connBanner, list, dropOverlay, proxyDlg, speedLimitBtn, openOptions, purgeBtn);

  for (const id of POPUP_IDS) {
    const el = document.getElementById(id);
    if (!el) throw new Error(`harness bug: #${id} was not created`);
  }
  return { document, list, connBanner, toast, uriInput, addBtn, pauseAllBtn, proxyDlg, proxyInput, proxyErr, proxySaveBtn, proxyTaskName, proxyHint, speedLimitBtn, purgeBtn, globalStat, pickTorrentBtn, torrentFileInput };
}

/**
 * Import popup.js with a stubbed RPC layer.
 *
 * The popup constructs `new Aria2RPC(...)` from lib/rpc.js, which is imported
 * (not injected), so the only way to control it is to stub the global `fetch`
 * the client uses. `rpcHandler(entry)` receives the parsed JSON-RPC request and
 * returns the `result` payload.
 */
export async function loadPopup({
  messages = {},
  manifest = { version: '1.0.0' },
  rpcHandler,
  cfg = {},
  /**
   * Make `storage.local.get` reject this many times before working again.
   *
   * The popup retries the config read and must fail closed when it never
   * succeeds; driving that needs the failure in place *before* the page loads,
   * which is why it is an option here rather than a post-load patch.
   */
  storageFails = 0,
  /**
   * Make `storage.local.get` never settle.
   *
   * A hung read is the one failure an RPC timeout cannot rescue, and it used to
   * take the whole page down: the init loop would await for ever (leaving `rpc`
   * null and the header on "Connecting…" with no timer) and `recoverConfig()`
   * would never return, so the "click to retry" box re-entered the same dead
   * await. Both reads are now bounded.
   */
  storageHangs = false
} = {}) {
  // The popup keeps running after this function returns: its polling loop and
  // async handlers resolve `document` at call time, so the fake globals stay
  // installed until the caller's close().
  const env = installBrowserEnv({ messages, manifest });
  const { document, chrome } = env;
  Object.assign(chrome.store, cfg);
  if (storageFails > 0) {
    let remaining = storageFails;
    const realGet = chrome.api.storage.local.get;
    chrome.api.storage.local.get = async (defaults) => {
      if (remaining > 0) {
        remaining--;
        throw new Error('storage unavailable');
      }
      return realGet(defaults);
    };
  }
  if (storageHangs) {
    chrome.api.storage.local.get = () => new Promise(() => {});
  }
  const dom = buildDom(document);

  // Track the popup's timers so teardown can be asserted rather than assumed: a
  // page whose polling timer is still armed after pagehide keeps issuing RPC
  // requests (or throws against the torn-down globals).
  const pendingTimers = new Set();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => {
    const id = realSetTimeout((...callArgs) => {
      pendingTimers.delete(id);
      fn(...callArgs);
    }, delay, ...args);
    pendingTimers.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    pendingTimers.delete(id);
    realClearTimeout(id);
  };

  const requests = [];
  const makeFetch = (handler) => async (url, init = {}) => {
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    requests.push({ url: String(url), body, init });
    const r = await handler(body, requests.length);
    if (r instanceof Error) throw r;
    let result = r;
    // Every dashboard fixture in the suite models the five-call batch (stat,
    // active, waiting-tail, waiting-head, stopped). The client now asks for a
    // single waiting window when the previous poll showed a short queue, so the
    // answer is reshaped to match the request: the two waiting slots become one,
    // exactly as aria2 would answer `tellWaiting(0, 40)`.
    const batch = body?.method === 'system.multicall' ? body.params?.[0] : null;
    if (Array.isArray(batch) && Array.isArray(result) && result.length === 5 && batch.length === 4
      && batch[0]?.methodName === 'aria2.getGlobalStat') {
      const tail = Array.isArray(result[2]?.[0]) ? result[2][0] : [];
      const head = Array.isArray(result[3]?.[0]) ? result[3][0] : [];
      result = [result[0], result[1], [[...head, ...tail]], result[4]];
    }
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body?.id ?? '1', result }) };
  };
  globalThis.fetch = makeFetch(rpcHandler);

  // popup.js is a page script: importing it registers a DOMContentLoaded
  // listener, and firing that event is the only entry point it has.
  const module = await import(`${POPUP_URL.href}?popup=${Math.random()}`);
  document.dispatchEvent({ type: 'DOMContentLoaded', target: document });
  await settle();

  let closed = false;
  return {
    module,
    document,
    dom,
    chrome,
    requests,
    /** Timers still armed; pagehide must bring this to zero. */
    pendingTimers: () => pendingTimers.size,
    setFetch: (fn) => { globalThis.fetch = makeFetch(fn); },
    /**
     * Replace the `runtime.sendMessage` answer.
     *
     * The popup's per-task proxy path goes through the worker, and the worker can
     * report states the default stub never produces (`unconfirmed`, `resumed:
     * false`). Driving those needs a per-test answer instead of editing the stub.
     */
    setSendMessage: (fn) => { chrome.api.runtime.sendMessage = fn; },
    /**
     * Force a poll now instead of waiting out the (>=500ms) interval.
     *
     * popup.js re-polls immediately on a visibility change, which is what
     * happens when the user brings the popup back to the front, so this drives a
     * real code path rather than reaching into module internals.
     */
    refresh: async () => {
      document.hidden = true;
      document.dispatchEvent({ type: 'visibilitychange', target: document });
      document.hidden = false;
      document.dispatchEvent({ type: 'visibilitychange', target: document });
      await settle(5);
    },
    /** Tear the page down the way the browser does when the popup closes. */
    close: () => {
      if (closed) return;
      closed = true;
      document.dispatchEvent({ type: 'pagehide', target: document });
      for (const id of pendingTimers) realClearTimeout(id);
      pendingTimers.clear();
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      env.teardown();
    }
  };
}

/** Collect the gids of the task cards currently rendered in #list, in order. */
export function cardGids(list) {
  return list.children.filter((el) => el.classList.contains('task')).map((el) => el.dataset.gid);
}

/** Find the rendered card element for a gid. */
export function cardFor(list, gid) {
  return list.children.find((el) => el.classList.contains('task') && el.dataset.gid === gid) ?? null;
}

/** Read the visible text of a card's name/badge/size/speed slots. */
export function readCard(card) {
  const head = card.children.find((c) => c.classList.contains('task-head'));
  const meta = card.children.find((c) => c.classList.contains('meta'));
  const bar = card.children.find((c) => c.classList.contains('bar'));
  const actions = card.children.find((c) => c.classList.contains('actions'));
  const name = head?.children.find((c) => c.classList.contains('name'));
  const badge = head?.children.find((c) => c.classList.contains('badge'));
  const fill = bar?.children.find((c) => c.classList.contains('fill'));
  const buttons = actions ? actions.children : [];
  return {
    name: name?.textContent ?? '',
    nameTitle: name?.title ?? '',
    nameClass: name?.className ?? '',
    badge: badge?.textContent ?? '',
    badgeClass: badge?.className ?? '',
    size: meta?.children[0]?.textContent ?? '',
    speed: meta?.children[1]?.textContent ?? '',
    scale: fill?.style.transform ?? '',
    fillClass: fill?.className ?? '',
    buttons: buttons.map((b) => ({ act: b.dataset.act, text: b.textContent, title: b.title, isResume: b.classList.contains('is-resume'), display: b.style.display, disabled: b.disabled, aria: b.getAttribute('aria-label') })),
    aria: card.getAttribute('aria-label')
  };
}

export { settle };
