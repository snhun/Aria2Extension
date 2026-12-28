/**
 * Runtime tests for src/background.js — download interception, config caching
 * and dispatch.
 *
 * background.js is a page script: it has no exports, registers listeners at
 * import time and captures `ext` (via lib/ext.js) when the module is evaluated.
 * That means the fake browser API must be installed *before* the first import in
 * the process, and swapping it afterwards has no effect — so every case here runs
 * in its own child process via `runScenario()`.
 *
 * Before this suite the file had no direct coverage at all, even though it owns
 * the extension's most dangerous logic: it cancels and erases the user's browser
 * download and hands it to aria2, and its failure paths are what decide whether
 * the user ends up with the file, two copies of it, or nothing.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Run one background scenario in a fresh process.
 *
 * The scenario is defined inline and printed as JSON, so the assertion messages
 * live here while the browser stubbing lives in the child. A fresh process per
 * case is not just hygiene: module-level state (`cachedCfg`, `handledIds`) and
 * the captured `ext` binding both persist for the life of a process, so sharing
 * one would make the cases order-dependent.
 */
function runScenario(body, { storage = {}, cancelThrows = false, pauseThrows = false, rpcThrows = false, addUriThrows = false, storageFailsOn = [], storageHangs = false, firefox = false } = {}) {
  const script = `
import { installBrowserEnv, settle } from ${JSON.stringify(new URL('./helpers/dom.mjs', import.meta.url).href)};

const SCENARIO = process.env.BG_SCENARIO;
const env = installBrowserEnv({ messages: {} });
const storage = ${JSON.stringify(storage)};
const storageFailsOn = ${JSON.stringify(storageFailsOn)};
const storageHangs = ${JSON.stringify(storageHangs)};
const knobs = ${JSON.stringify({ cancelThrows, pauseThrows, rpcThrows, addUriThrows })};
const firefox = ${JSON.stringify(firefox)};
let storageReads = 0;
const calls = [];
const requests = [];
const listeners = { determining: [], created: [], message: [], menu: [], installed: [] };
// Memory-only area backing the intercepted-header store (src/lib/headers.js).
const sessionStore = {};

Object.assign(globalThis.chrome, {
  storage: {
    local: {
      get: async (defaults) => {
        storageReads++;
        // A read that never settles models the one link the RPC timeout cannot
        // rescue: only the suggest watchdog can end the listener.
        if (storageHangs) return new Promise(() => {});
        if (storageFailsOn.includes(storageReads)) throw new Error('transient storage failure');
        const out = { ...defaults };
        for (const k of Object.keys(defaults)) if (Object.hasOwn(storage, k)) out[k] = storage[k];
        return out;
      },
      set: async () => {}
    },
    session: {
      get: async (keys) => {
        const out = {};
        for (const key of (Array.isArray(keys) ? keys : [keys])) {
          if (typeof key === 'string' && key in sessionStore) out[key] = sessionStore[key];
        }
        return out;
      },
      set: async (patch) => { Object.assign(sessionStore, patch); }
    },
    onChanged: { addListener() {}, removeListener() {} }
  },
  downloads: {
    pause: async (id) => { calls.push(['pause', id]); if (knobs.pauseThrows) throw new Error('pause failed'); },
    resume: async (id) => { calls.push(['resume', id]); },
    cancel: async (id) => { calls.push(['cancel', id]); if (knobs.cancelThrows) throw new Error('cancel failed'); },
    erase: async (q) => { calls.push(['erase', q.id]); },
    // Firefox has no onDeterminingFilename; background.js falls back to
    // downloads.onCreated and pauses the download instead of holding a suggest.
    onDeterminingFilename: firefox ? undefined : { addListener: (f) => listeners.determining.push(f) },
    onCreated: { addListener: (f) => listeners.created.push(f) }
  },
  contextMenus: { removeAll: async () => {}, create: () => {}, onClicked: { addListener: (f) => listeners.menu.push(f) } },
  runtime: {
    id: 'test-extension-id', lastError: undefined,
    getURL: (p) => 'chrome-extension://test/' + p,
    onMessage: { addListener: (f) => listeners.message.push(f) }, onInstalled: { addListener: (f) => listeners.installed.push(f) }, onStartup: { addListener() {} }
  },
  notifications: { create: (n) => { calls.push(['notify', n.title, n.message]); return 'n1'; } },
  // Cookie forwarding is opt-in; permissions.contains reports the grant and
  // cookies.getAll returns one cookie so the header path is exercised.
  permissions: { contains: async () => true },
  cookies: { getAll: async () => [{ name: 'sid', value: 'SECRET' }] }
});

globalThis.fetch = async (url, init = {}) => {
  const body = JSON.parse(String(init.body));
  requests.push({ url: String(url), body });
  if (knobs.rpcThrows) throw new TypeError('Failed to fetch');
  if (knobs.addUriThrows && body.method === 'aria2.addUri') {
    return { ok: false, status: 500, json: async () => { throw new SyntaxError('x'); } };
  }
  let result = 'OK';
  if (body.method === 'aria2.addUri') result = 'gid-added';
  if (body.method === 'aria2.tellStatus') result = { status: 'active' };
  return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result }) };
};

await import(${JSON.stringify(new URL('../src/background.js', import.meta.url).href)} + '?bg=' + Math.random());
await settle();

const item = (id, over = {}) => ({
  id, url: 'https://example.com/f.bin', finalUrl: 'https://example.com/f.bin',
  filename: '/dl/f.bin', fileSize: 1e9, state: 'in_progress', ...over
});

async function fire(id, over = {}) {
  let suggests = 0;
  const listener = listeners.determining[0] ?? listeners.created[0];
  listener(item(id, over), () => { suggests++; });
  await settle(40);
  return suggests;
}

/**
 * Fire a download and wait for the full RPC timeout to elapse.
 *
 * fire()'s 40ms is enough for a stubbed fetch that answers immediately, but a
 * scenario that *holds* the request open is only decided when the client's own
 * 3.5s deadline fires. Waiting less than that observed a half-finished
 * interception and asserted against it.
 */
async function fireSlow(id, over = {}, ms = 4200) {
  let suggests = 0;
  const listener = listeners.determining[0] ?? listeners.created[0];
  listener(item(id, over), () => { suggests++; });
  await settle(ms);
  return suggests;
}


const scenarios = {
  basic: async () => ({ suggests: await fire(1), calls, requests }),
  firefoxBasic: async () => ({ suggests: await fire(1), calls, requests }),
  cancelFails: async () => ({ suggests: await fire(2), calls, requests }),
  rpcFails: async () => ({ suggests: await fire(3), calls, requests }),
  addUriFails: async () => ({ suggests: await fire(4), calls, requests }),
  pauseFailsFirefox: async () => ({ suggests: await fire(5), calls, requests }),
  smallFile: async () => ({ suggests: await fire(6, { fileSize: 1024 * 1024 }), calls, requests }),
  unknownSize: async () => ({ suggests: await fire(7, { fileSize: undefined }), calls, requests }),
  excludedHost: async () => ({ suggests: await fire(8, { url: 'http://127.0.0.1/big.iso', finalUrl: 'http://127.0.0.1/big.iso' }), calls, requests }),
  dedupe: async () => {
    const a = await fire(9);
    const b = await fire(9);
    return { suggests: [a, b], calls, requests };
  },
  addUriTimeoutLanded: async () => {
    // addUri times out, but aria2 actually created the task. The client sends a
    // chosen gid, so the reconciliation can find it: the browser copy must then be
    // cancelled (not kept), otherwise the file downloads twice.
    const chosen = [];
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.addUri') {
        chosen.push(b.params[1]?.gid ?? '');
        return new Promise((_, reject) => {
          i.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      if (b.method === 'aria2.tellStatus') {
        return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result: { gid: b.params[0], status: 'active' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result: 'OK' }) };
    };
    const suggests = await fireSlow(19);
    return { suggests, calls, requests, chosen };
  },
  addUriTimeoutLost: async () => {
    // addUri times out and aria2 has no such task: the add genuinely failed, so
    // the browser must keep the download.
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.addUri') {
        return new Promise((_, reject) => {
          i.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      if (b.method === 'aria2.tellStatus') {
        return { ok: false, status: 500, json: async () => { throw new SyntaxError('no'); } };
      }
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result: [] }) };
    };
    const suggests = await fireSlow(20);
    return { suggests, calls, requests };
  },
  addUriUnaskable: async () => {
    // addUri times out AND the reconciliation cannot be answered (the daemon is
    // unresponsive). Nothing is known. Inventing a gid here would hand a phantom
    // handle to forceRemove and report "Task added" for an operation that may
    // never have happened, so the conservative path must win: keep the browser
    // download and claim nothing.
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      return new Promise((_, reject) => {
        i.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    };
    const suggests = await fireSlow(21, {}, 9000);
    return { suggests, calls, requests };
  },
  staleTaskNotRemoved: async () => {
    // The user already has the same URL queued. A timed-out add must NOT be
    // "matched" to that pre-existing task: the extension would cancel the browser
    // copy (nothing new was queued) and could force-remove the user's own task.
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.addUri') {
        return new Promise((_, reject) => {
          i.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      if (b.method === 'aria2.tellStatus') {
        // The requested gid was never created.
        return { ok: false, status: 500, json: async () => { throw new SyntaxError('not found'); } };
      }
      // A pre-existing task for the SAME uri, sitting in the stopped list.
      return {
        ok: true, status: 200,
        json: async () => ({
          jsonrpc: '2.0', id: b.id,
          result: [{ gid: 'OLDTASK000000000', files: [{ uris: [{ uri: 'https://example.com/f.bin' }] }] }]
        })
      };
    };
    const suggests = await fireSlow(22, {}, 9000);
    return { suggests, calls, requests };
  },
  storageFailure: async () => {
    // First read (module init) fails; the download-time read must retry instead
    // of pinning the defaults.
    const first = await fire(10, { url: 'https://secret.example.com/big.iso', finalUrl: 'https://secret.example.com/big.iso' });
    const second = await fire(11, { url: 'https://other.example/big.iso', finalUrl: 'https://other.example/big.iso' });
    return { suggests: [first, second], calls, requests, storageReads };
  },
  interceptDisabled: async () => ({ suggests: await fire(12), calls, requests }),
  storageAlwaysFails: async () => {
    const first = await fire(18, { url: 'https://secret.example.com/big.iso', finalUrl: 'https://secret.example.com/big.iso' });
    return { suggests: [first], calls, requests, storageReads };
  },
  crossOriginReferer: async () => ({
    suggests: await fire(13, {
      url: 'https://cdn.example.com/f.bin', finalUrl: 'https://cdn.example.com/f.bin',
      referrer: 'https://site.example.com/private/page?token=abc'
    }),
    calls, requests
  }),
  sameOriginReferer: async () => ({
    suggests: await fire(14, { referrer: 'https://example.com/page?x=1' }),
    calls, requests
  }),
  cookieSameOrigin: async () => ({
    suggests: await fire(16, { referrer: 'https://example.com/page' }),
    calls, requests
  }),
  cookieCrossOrigin: async () => ({
    suggests: await fire(17, {
      url: 'https://files.example.com/f.bin', finalUrl: 'https://files.example.com/f.bin',
      referrer: 'https://app.example.org/page'
    }),
    calls, requests
  }),
  proxyLiveActive: async () => {
    // Live read says "active" -> the resume dance must run and aria2 stays paused
    // (it parked the group), so the repair must actually unpause.
    let status = 'active';
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.changeOption') status = 'paused';
      if (b.method === 'aria2.unpause') { calls.push(['unpause']); status = 'active'; }
      const result = b.method === 'aria2.tellStatus' ? { status } : 'OK';
      await new Promise((r) => setTimeout(r, 10));
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result }) };
    };
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, calls, requests };
  },
  proxyLivePaused: async () => {
    // A task the user paused on purpose: the live read says "paused", so the
    // resume path must not run at all.
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      const result = b.method === 'aria2.tellStatus' ? { status: 'paused' } : 'OK';
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result }) };
    };
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, calls, requests };
  },
  // A malformed message must be refused, not read as "clear the task's proxy".
  // validateProxy() maps every non-string to the empty proxy, which is right for
  // the options form but wrong for a handler that mutates daemon state: an
  // absent/null/object proxy used to send an empty all-proxy and answer ok:true,
  // silently wiping a running task's proxy.
  proxyNonString: async () => {
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      const result = b.method === 'aria2.tellStatus' ? { status: 'active' } : 'OK';
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result }) };
    };
    const answers = [];
    for (const proxy of [undefined, null, {}, 123, ['http://p:1']]) {
      const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy }, { id: 'test-extension-id' }, r));
      answers.push(resp);
    }
    return { answers, requests, calls };
  },
  proxyReadFails: async () => {
    // The live status read fails. That is NOT evidence the task is running, so no
    // unpause may be issued (it would revive a deliberately paused task).
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.tellStatus') throw new TypeError('Failed to fetch');
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result: 'OK' }) };
    };
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, calls, requests };
  },
  proxyStatusHangs: async () => {
    // The status read hangs past the handler's wall-clock budget. The shared
    // controller aborts, and changeOption must STILL be sent: sharing that
    // signal meant the abort killed the option too, so the popup reported the raw
    // DOMException text ("Aborted") instead of applying the proxy or timing out.
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.tellStatus') {
        // Never resolves; the abort signal is what ends it.
        return new Promise((_, reject) => {
          i.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result: 'OK' }) };
    };
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, calls, requests };
  },
  proxyBothHang: async () => {
    // Both the status read and changeOption miss their deadlines. Nothing is
    // known: the option may or may not have landed. The reply must say so —
    // reporting a plain "not resumed" made the popup tell the user to press
    // Resume, which aria2 rejects for an active task.
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      return new Promise((_, reject) => {
        i.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    };
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, calls, requests };
  },
  proxyChangeOptionSlow: async () => {
    // changeOption misses the handler's own deadline but is well under the RPC
    // timeout. The abort is OUR deadline, so the reply must be a translated
    // timeout, never the raw DOMException text, and the resume repair must still
    // be attempted. The handler budget is the single wall-clock bound for the
    // whole handler, so the request is cut off by it rather than by a per-step
    // timer that each step used to reset.
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.changeOption') {
        // Honour the abort signal like a real fetch, so the client's own deadline
        // is what ends the request.
        return new Promise((_, reject) => {
          i.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      }
      const result = b.method === 'aria2.tellStatus' ? { status: 'active' } : 'OK';
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result }) };
    };
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, calls, requests };
  },
  proxySlowButHealthy: async () => {
    // tellStatus + changeOption together exceed the 1.2s handler budget, but the
    // daemon is healthy and the task is genuinely active. resumed must be
    // confirmed from a real read, not defaulted to false.
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      // 700ms per call: two pre-calls exceed the 1200ms handler budget, which is
      // exactly the slow-but-healthy daemon case.
      await new Promise((r) => setTimeout(r, 700));
      const result = b.method === 'aria2.tellStatus' ? { status: 'active' } : 'OK';
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result }) };
    };
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, calls, requests };
  },
  repairConfirmAfterTimeout: async () => {
    // The unpause request reaches aria2 and IS applied, but the client aborts at
    // its repair deadline before the reply lands. The confirmation read must use a
    // fresh controller: reusing the aborted repair signal meant rpc.call threw
    // before sending anything, so the daemon was never asked and the popup
    // reported "not resumed" with zero reads after the unpause.
    let unpauseSeen = false;
    let statusReads = 0;
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.unpause') {
        unpauseSeen = true;
        // Never answers; the repair deadline aborts it.
        return new Promise((_, reject) => {
          i.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      // The handler's first read sees the task active (so the resume path is
      // taken); every read after changeOption sees it parked, which is what
      // justifies the repair.
      statusReads++;
      const status = statusReads === 1 ? 'active' : (unpauseSeen ? 'active' : 'paused');
      const result = b.method === 'aria2.tellStatus' ? { status } : 'OK';
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result }) };
    };
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, calls, requests };
  },
  suggestWatchdog: async () => {
    // A daemon that accepts the connection and never answers. Without a watchdog
    // the listener returns true and never calls suggest(), so Chrome keeps the
    // download pending for ever: no error, no file, nothing in the UI.
    let suggests = 0;
    const listener = listeners.determining[0] ?? listeners.created[0];
    const returned = listener(item(9), () => { suggests++; });
    // The watchdog (5s) deliberately outlives the RPC timeout (3.5s): the RPC
    // timeout is the normal rescue, and the watchdog only matters when the chain
    // never settles (worker killed mid-flight, a slower internal step). Sample
    // just after the watchdog fires to prove it is armed and fires exactly once.
    await settle(5100);
    const suggestsDuringHang = suggests;
    await settle(1500);
    return { returned, suggests, suggestsDuringHang, cancelIssued: calls.some(([n]) => n === 'cancel'), requests };
  },
  // The watchdog releases the download WHILE downloads.cancel() is in flight, and
  // the cancel then wins.
  //
  // This is the one ordering where the browser copy is dead and the aria2 task is
  // the only copy left. The interception used to call fallBackToBrowser() here,
  // which force-removed that task and resumed nothing (holdSuggest is true on this
  // path), so the file existed nowhere: the download started, then vanished, with
  // no notification. Reachable whenever the add takes just under the 5s watchdog —
  // the 3.5s RPC timeout plus a reconciliation probe is enough.
  suggestReleasedDuringCancel: async () => {
    let suggests = 0;
    const listener = listeners.determining[0] ?? listeners.created[0];
    // downloads.cancel() is what the watchdog races against. Holding it past the
    // watchdog deadline and then resolving it successfully reproduces the
    // measured sequence exactly: cancel wins, but the watchdog has already
    // released the download to the browser in the meantime.
    Object.assign(globalThis.chrome.downloads, {
      cancel: async (id) => {
        calls.push(['cancel', id]);
        await settle(5200);
      }
    });
    listener(item(11), () => { suggests++; });
    await settle(6000);
    return {
      suggests,
      cancelIssued: calls.some(([n]) => n === 'cancel'),
      eraseIssued: calls.some(([n]) => n === 'erase'),
      // The aria2 task must SURVIVE: it is the only copy of the file.
      removeIssued: calls.some(([n]) => n === 'remove'),
      notifications: calls.filter(([n]) => n === 'notify').map(([, title, message]) => ({ title, message })),
      requests
    };
  },
  contextMenuMedia: async () => {
    // A right-click on an image / video / audio offers the menu too, and the URL
    // comes from info.srcUrl rather than info.linkUrl.
    const menuListener = listeners.menu[0];
    await menuListener({ menuItemId: 'send-to-aria2', srcUrl: 'https://cdn.example/img.png' }, { url: 'https://page.example/', incognito: false });
    await settle(40);
    await menuListener({ menuItemId: 'send-to-aria2', srcUrl: 'data:image/png;base64,AAAA' }, { url: 'https://page.example/' });
    await settle(40);
    return { requests, calls };
  },
  menuSlowRemove: async () => {
    // removeAll() answers *after* the setup deadline. It deletes whatever exists
    // at that moment — including the menu created at the deadline — so the menu
    // has to be created again once the removal has really finished.
    let created = 0;
    let removed = 0;
    globalThis.chrome.contextMenus.removeAll = () => new Promise((resolve) => {
      setTimeout(() => { removed++; resolve(); }, 2600);
    });
    globalThis.chrome.contextMenus.create = () => { created++; return undefined; };
    listeners.installed[0]();
    await settle(3600);
    return { created, removed };
  },
  cleanupRefused: async () => {
    // The aria2 copy is already gone (it finished, or its record was cleared):
    // forceRemove answers with a refusal, which is the state the cleanup wants,
    // so it must not be announced as a leftover duplicate.
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.forceRemove') {
        return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, error: { code: 1, message: 'No such download for GID#x' } }) };
      }
      const result = b.method === 'aria2.addUri' ? 'gid-added' : 'OK';
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result }) };
    };
    const suggests = await fire(41);
    return {
      suggests,
      notifications: calls.filter(([n]) => n === 'notify').map(([, , message]) => message),
      requests
    };
  },
  applyGlobalProxyAndSpeed: async () => {
    const taskOptions = {
      'g-active-parked': { 'all-proxy': 'http://127.0.0.1:1080' },
      'g-active-same': { 'all-proxy': 'http://127.0.0.1:7890' },
      'g-paused': { 'all-proxy': '' },
      'g-waiting': { 'all-proxy': 'http://127.0.0.1:1080' }
    };
    const taskStatus = {
      'g-active-parked': 'active',
      'g-active-same': 'active',
      'g-paused': 'paused',
      'g-waiting': 'waiting'
    };
    const changedGids = [];
    const unpausedGids = [];
    let statusPolls = 0;
    let globalOptsApplied = null;
    globalThis.fetch = async (url, init = {}) => {
      const body = JSON.parse(String(init.body));
      requests.push({ url: String(url), body });
      if (body.method === 'aria2.changeGlobalOption') {
        globalOptsApplied = body.params[0];
        return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result: 'OK' }) };
      }
      if (body.method === 'system.multicall') {
        const calls = body.params[0];
        const results = calls.map((c) => {
          if (c.methodName === 'aria2.tellActive') {
            return [[
              { gid: 'g-active-parked', status: 'active' },
              { gid: 'g-active-same', status: 'active' }
            ]];
          }
          if (c.methodName === 'aria2.tellWaiting') {
            return [[
              { gid: 'g-paused', status: 'paused' },
              { gid: 'g-waiting', status: 'waiting' }
            ]];
          }
          const gid = c.params[0];
          if (c.methodName === 'aria2.getOption') return [taskOptions[gid] || {}];
          if (c.methodName === 'aria2.changeOption') {
            changedGids.push(gid);
            taskOptions[gid] = { ...taskOptions[gid], ...c.params[1] };
            // Simulate Aria2 parking an active task when all-proxy changes.
            if (gid === 'g-active-parked') taskStatus[gid] = 'paused';
            return ['OK'];
          }
          if (c.methodName === 'aria2.tellStatus') {
            statusPolls++;
            return [{ status: taskStatus[gid] }];
          }
          if (c.methodName === 'aria2.unpause') {
            unpausedGids.push(gid);
            taskStatus[gid] = 'active';
            return [gid];
          }
          return ['OK'];
        });
        return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result: results }) };
      }
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result: 'OK' }) };
    };
    const resp = await new Promise((resolve) => {
      listeners.message[0]({
        type: 'applyGlobalSettings',
        applyProxy: true,
        globalProxy: 'http://127.0.0.1:7890',
        applySpeedLimit: true,
        maxDownloadLimit: '2M',
        maxUploadLimit: ''
      }, { id: 'test-extension-id' }, resolve);
    });
    return { resp, globalOptsApplied, changedGids, unpausedGids, statusPolls, finalStatus: taskStatus };
  },
  applyGlobalSpeedOnly: async () => {
    const methods = [];
    globalThis.fetch = async (url, init = {}) => {
      const body = JSON.parse(String(init.body));
      methods.push(body.method);
      requests.push({ url: String(url), body });
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result: 'OK' }) };
    };
    const resp = await new Promise((resolve) => {
      listeners.message[0]({
        type: 'applyGlobalSettings',
        applyProxy: false,
        applySpeedLimit: true,
        maxDownloadLimit: '',
        maxUploadLimit: ''
      }, { id: 'test-extension-id' }, resolve);
    });
    return { resp, methods, requests };
  },
  applyGlobalInvalidRejected: async () => {
    const resp = await new Promise((resolve) => {
      listeners.message[0]({
        type: 'applyGlobalSettings',
        applyProxy: true,
        globalProxy: 'socks5://127.0.0.1:1080',
        applySpeedLimit: false
      }, { id: 'test-extension-id' }, resolve);
    });
    return { resp, requests };
  },
  firefoxPauseWatchdogRace: async () => {
    // Watchdog fires while Firefox downloads.pause() is still pending. Once pause()
    // resolves late, interceptDownload must issue a follow-up resume() and never
    // dispatch to Aria2 so the browser download is never stranded paused.
    globalThis.chrome.downloads.pause = (id) => new Promise((resolve) => {
      calls.push(['pause-start', id]);
      setTimeout(() => {
        calls.push(['pause-done', id]);
        resolve();
      }, 5300);
    });
    const item = {
      id: 42,
      state: 'in_progress',
      url: 'https://example.com/slow-pause.bin',
      finalUrl: 'https://example.com/slow-pause.bin',
      filename: '/tmp/slow-pause.bin',
      fileSize: 20 * 1024 * 1024,
      referrer: ''
    };
    listeners.created[0](item);
    await settle(5700);
    return { calls, requests };
  },
  headersRemembered: async () => {
    // An intercepted download is queued with a Referer (and, when the user opted
    // in, the cookies the browser would have sent). aria2 keeps those only inside
    // the task and getOption does not answer for a stopped gid, so they are
    // remembered per gid for the popup's retry to replay.
    const suggests = await fire(40, { referrer: 'https://page.example/private' });
    return { suggests, sessionStore, requests };
  },
  downgradeReferer: async () => ({
    suggests: await fire(15, {
      url: 'http://example.com/f.bin', finalUrl: 'http://example.com/f.bin',
      referrer: 'https://example.com/page'
    }),
    calls, requests
  }),
  proxyConfigHangs: async () => {
    // A cold worker whose storage read never settles. The handler has to fail
    // closed on its own 1.5s budget: waiting out CONFIG_READ_TIMEOUT_MS (5s)
    // *before* the deadline even starts pushed the whole handler past the
    // popup's 8s sendMessage timeout, so the popup reported "save failed" while
    // the worker was still changing the daemon's state.
    const started = Date.now();
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, elapsed: Date.now() - started, requests };
  },
  proxyChangeOptionDropped: async () => {
    // aria2 applied the option (it parks the group while it swaps 'all-proxy')
    // and the connection was then dropped, so the reply never arrived and fetch
    // reports a transport error rather than a timeout. That is exactly as
    // ambiguous as a timeout: treating it as a failure skipped the repair and
    // left a running task parked while the popup said "save failed".
    let status = 'active';
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.changeOption') {
        status = 'paused';
        throw new TypeError('Failed to fetch');
      }
      if (b.method === 'aria2.unpause') { calls.push(['unpause']); status = 'active'; }
      const result = b.method === 'aria2.tellStatus' ? { status } : 'OK';
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result }) };
    };
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, calls, requests };
  },
  proxyResumeUnknown: async () => {
    // The first status read says "active" and changeOption succeeds, then every
    // later read fails. Nothing was observed about the paused/running question,
    // so the answer must be 'unconfirmed' — not a definite "not resumed", which
    // the popup turns into "please resume it manually" (an aria2 error for a task
    // that is most likely running).
    let reads = 0;
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.tellStatus') {
        reads++;
        if (reads > 1) throw new TypeError('Failed to fetch');
        return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result: { status: 'active' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result: 'OK' }) };
    };
    const resp = await new Promise((r) => listeners.message[0]({ type: 'applyTaskProxy', gid: 'g1', proxy: 'http://p:1' }, { id: 'test-extension-id' }, r));
    return { resp, calls, requests };
  },
  cleanupFailsNotifies: async () => {
    // The browser keeps the download (cancel failed) and the aria2 duplicate
    // cannot be dropped. Two copies now exist and the user knows about neither
    // unless this path says so — it used to swallow the failure silently.
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(String(i.body));
      requests.push({ url: String(u), body: b });
      if (b.method === 'aria2.forceRemove') {
        return { ok: false, status: 500, json: async () => { throw new SyntaxError('x'); } };
      }
      const result = b.method === 'aria2.addUri' ? 'gid-added' : 'OK';
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: b.id, result }) };
    };
    const suggests = await fire(30);
    return {
      suggests,
      notifications: calls.filter(([n]) => n === 'notify').map(([, title, message]) => ({ title, message })),
      requests
    };
  }
};

const result = await scenarios[SCENARIO]();
console.log('__RESULT__' + JSON.stringify(result));
env.teardown();
`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, BG_SCENARIO: body }
  });
  const line = (run.stdout || '').split('\n').find((l) => l.startsWith('__RESULT__'));
  if (!line) {
    throw new Error(`scenario ${body} produced no result\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
  }
  return JSON.parse(line.slice('__RESULT__'.length));
}

const addUriOf = (requests) => requests.find((r) => r.body.method === 'aria2.addUri');
const methods = (requests) => requests.map((r) => r.body.method);

// ------------------------------------------------------- the happy path
{
  const r = runScenario('basic', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 0, 'an intercepted download never reaches the browser download manager');
  // The notification is only emitted once ownership is settled — after the
  // erase — so its position in the call log is part of the contract.
  assert.deepEqual(r.calls.map(([name, ...rest]) => [name, ...rest]), [
    ['cancel', 1], ['erase', 1], ['notify', 'extName', 'notifyAdded']
  ], 'the browser download is cancelled and erased, and only then is the task announced as added');
  const add = addUriOf(r.requests);
  assert.ok(add, 'the download is handed to aria2');
  assert.deepEqual(add.body.params[0], ['https://example.com/f.bin'], 'the final URL is what aria2 downloads');
  assert.equal(add.body.params[1].out, 'f.bin', 'the browser filename is preserved as `out`');
}

// ------------------------------------------- every fallback hands it back
// A failed cancel is not a reason to leave the user with nothing: the aria2 copy
// is removed and the browser download survives.
{
  const r = runScenario('cancelFails', { cancelThrows: true, storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 1, 'when the cancel fails the browser keeps the download');
  assert.ok(r.requests.some((q) => q.body.method === 'aria2.forceRemove'),
    'the duplicate aria2 task is removed so the file is not downloaded twice');
}
// A fallback must not announce "Task added" first. `dispatchToAria2()` used to
// notify on its way out, before the caller decided the browser should keep the
// file, so a failed `cancel()` told the user the task had gone to aria2 exactly
// when `fallBackToBrowser()` removed it again.
{
  const r = runScenario('cancelFails', { cancelThrows: true, storage: { interceptEnabled: true, minSizeMB: 10 } });
  const notifications = r.calls.filter(([name]) => name === 'notify');
  assert.deepEqual(notifications.map(([, title]) => title), [],
    'a download that is handed back to the browser is never announced as added');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.forceRemove'), true,
    'the aria2 copy is still removed');
}
// aria2 being unreachable must not cost the user the download.
{
  const r = runScenario('rpcFails', { rpcThrows: true, storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 1, 'an unreachable aria2 hands the download back to the browser');
  assert.equal(r.calls.some(([name, title]) => name === 'notify' && title === 'extName'), false,
    'an add that never landed is not announced as added');
}
// An HTTP-level rejection from aria2 is the same situation as a transport error.
{
  const r = runScenario('addUriFails', { addUriThrows: true, storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 1, 'an aria2 error response hands the download back to the browser');
}
// A *timeout* on addUri is not a refusal: the request was already on the wire, so
// aria2 may have created the task and only the reply was lost. Falling back to the
// browser then downloads the file twice. The client supplies a gid it can look for
// afterwards, which is what makes "did my add land?" answerable.
{
  const r = runScenario('addUriTimeoutLanded', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  const add = addUriOf(r.requests);
  assert.match(String(add.body.params[1].gid), /^[0-9a-f]{16}$/,
    'the add carries a client-chosen 16-hex gid so a lost reply can be reconciled');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.tellStatus'), true,
    'the lost reply is reconciled by asking aria2 about that gid');
  assert.equal(r.suggests, 0,
    'a download aria2 did receive is not also kept in the browser (that would be two copies)');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.forceRemove'), false,
    'the landed task is kept, not rolled back');
}
{
  const r = runScenario('addUriTimeoutLost', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 1,
    'a timeout that aria2 confirms did not land still hands the download back to the browser');
}
// When the reconciliation itself cannot be answered, nothing is known. The old
// behaviour invented a gid, handed it to the caller as the add's result, and then
// used it as a delete handle — while the notification claimed the task was added.
{
  const r = runScenario('addUriUnaskable', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 1,
    'an unanswerable reconciliation keeps the browser download instead of claiming success');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.forceRemove'), false,
    'no phantom gid is force-removed from aria2');
}
// A pre-existing task with the SAME uri must never be mistaken for the add that
// timed out: matching it would cancel the browser copy (nothing new was queued)
// and could then force-remove the user's own running download.
{
  const r = runScenario('staleTaskNotRemoved', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 1,
    'a stale task with the same uri is not treated as the lost add');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.forceRemove'), false,
    'the pre-existing task is not force-removed');
}
// Firefox has no `onDeterminingFilename`, so background.js falls back to
// downloads.onCreated and pauses the download before dispatching. This is the
// path where `pause()` is actually called at all.
{
  const r = runScenario('firefoxBasic', { firefox: true, storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.deepEqual(r.calls.map(([name]) => name), ['pause', 'cancel', 'erase', 'notify'],
    'the Firefox path pauses, then cancels and erases the browser download, and announces it last');
  assert.ok(addUriOf(r.requests), 'the Firefox path still hands the download to aria2');
}
// `pause()` is best-effort: it holds the download still while the RPC is in
// flight, but `cancel()` is what actually decides ownership. A pause that fails
// must therefore not abandon the interception — the download is still cancelled
// and erased, and only one copy of the file ends up on disk.
{
  const r = runScenario('pauseFailsFirefox', { firefox: true, pauseThrows: true, storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.deepEqual(r.calls.filter(([name]) => name !== 'pause').map(([name]) => name), ['cancel', 'erase', 'notify'],
    'a failed pause still cancels and erases the browser download');
  assert.ok(addUriOf(r.requests), 'a failed pause still hands the download to aria2');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.forceRemove'), false,
    'nothing is rolled back when the cancel succeeded, so no aria2 task is discarded');
}

// -------------------------------------------------- size and host gates
{
  const r = runScenario('smallFile', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 1, 'a file below the minimum size is left to the browser');
  assert.equal(r.requests.length, 0, 'a size-gated download never reaches aria2');
}
// An unknown size must intercept: `totalBytes` is what was received, not the file
// size, so it is not a usable fallback and guessing "small" would silently skip
// every download whose size the server did not announce.
{
  const r = runScenario('unknownSize', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 0, 'an unknown file size still intercepts');
  assert.ok(addUriOf(r.requests), 'the unknown-size download is dispatched');
}
{
  const r = runScenario('excludedHost', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 1, 'an excluded host is left to the browser');
  assert.equal(r.requests.length, 0, 'an excluded host never reaches aria2');
}
{
  const r = runScenario('interceptDisabled', { storage: { interceptEnabled: false, minSizeMB: 10 } });
  assert.equal(r.suggests, 1, 'with interception disabled every download stays with the browser');
  assert.equal(r.requests.length, 0, 'interception disabled means no RPC at all');
}
// The same download id must only ever be dispatched once: the two browser events
// for one download must not produce two aria2 tasks.
{
  const r = runScenario('dedupe', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.requests.filter((q) => q.body.method === 'aria2.addUri').length, 1,
    'a repeated event for the same download id is ignored');
}

// ------------------------------------------------ config-cache robustness
// A transient storage read failure used to substitute DEFAULT_CONFIG and then
// *cache* it, which silently re-enabled interception, dropped the excluded
// domains and repointed at the default endpoint for the life of the worker.
// Now the failure is never cached, and while the config is unknown the worker
// refuses to intercept at all: cancelling the browser download on a *guessed*
// config is irreversible, so failing closed is the only safe choice.
{
  const r = runScenario('storageFailure', {
    storage: { interceptEnabled: false, excludedDomains: 'secret.example.com', rpcUrl: 'http://remote:6800/jsonrpc', minSizeMB: 10 },
    storageFailsOn: [1]
  });
  assert.ok(r.storageReads >= 2, 'the config is re-read after a failed read instead of caching the defaults');
  // The retry succeeds, so the *stored* config applies — and it says the host is
  // excluded, so the download stays with the browser and nothing is dispatched.
  assert.equal(r.suggests[0], 1, 'the stored excluded domain still applies after a transient read failure');
  assert.equal(r.suggests[1], 1, 'the stored "interception disabled" still applies after a transient read failure');
  assert.equal(r.requests.length, 0, 'no request goes to the default endpoint after a failed read');
}

// A *permanently* unreadable config must fail closed. Acting on the factory
// defaults would cancel and erase a browser download the user had explicitly
// excluded, and send it to the factory endpoint instead of theirs — both
// irreversible, both on a guess.
{
  const r = runScenario('storageAlwaysFails', {
    storage: { interceptEnabled: false, excludedDomains: 'secret.example.com', rpcUrl: 'http://remote:6800/jsonrpc', minSizeMB: 10 },
    storageFailsOn: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  });
  assert.equal(r.suggests[0], 1, 'with the config permanently unknown the download stays with the browser');
  assert.equal(r.calls.some(([name]) => name === 'cancel'), false,
    'the browser download is never cancelled on a guessed config');
  assert.equal(r.requests.length, 0, 'nothing is dispatched to the factory endpoint on a guessed config');
}

// ------------------------------------------------------- referer policy
// A raw Referer header sent to aria2 has no browser policy attached, so passing
// a third-party host the full page URL would leak the path and query string.
{
  const r = runScenario('crossOriginReferer', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  const header = addUriOf(r.requests).body.params[1].header;
  assert.deepEqual(header, ['Referer: https://site.example.com/'],
    'a cross-origin referer is reduced to its origin');
  assert.equal(JSON.stringify(header).includes('token=abc'), false, 'the query string never leaks cross-origin');
}
{
  const r = runScenario('sameOriginReferer', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.deepEqual(addUriOf(r.requests).body.params[1].header, ['Referer: https://example.com/page?x=1'],
    'a same-origin referer keeps its path so hotlink protection still works');
}
// Sending an https referer to an http target leaks it over the wire.
{
  const r = runScenario('downgradeReferer', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(addUriOf(r.requests).body.params[1].header, undefined,
    'no referer is sent when the download downgrades from https to http');
}

// Cookie forwarding is opt-in and forwards exactly what the browser would send to
// the *target*. It must NOT be gated on the referrer's origin: a CDN on
// files.example.com served from www.example.com, and an http page downloading
// over https, are both ordinary cases where the cookie is the target's own.
// Gating on the referrer silently turned those into a login wall.
{
  const r = runScenario('cookieSameOrigin', { storage: { interceptEnabled: true, minSizeMB: 10, forwardCookies: true } });
  const header = addUriOf(r.requests).body.params[1].header;
  assert.ok(header.some((h) => h.startsWith('Cookie: sid=SECRET')),
    'a same-origin download forwards the cookies the user opted into');
}
{
  const r = runScenario('cookieCrossOrigin', { storage: { interceptEnabled: true, minSizeMB: 10, forwardCookies: true } });
  const header = addUriOf(r.requests).body.params[1].header;
  assert.ok(header.some((h) => h.startsWith('Cookie: sid=SECRET')),
    'a CDN/subdomain download still forwards the target\'s own cookies');
  assert.ok(header.some((h) => h.startsWith('Referer: https://app.example.org/')),
    'the referer is still reduced to its origin for a third-party host');
}
// The default is off, and the header must not appear at all unless it is on.
{
  const r = runScenario('cookieSameOrigin', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  const header = addUriOf(r.requests).body.params[1].header ?? [];
  assert.equal(header.some((h) => h.startsWith('Cookie:')), false,
    'cookie forwarding stays off unless the user opts in');
}

// ------------------------------------------- per-task proxy resume semantics
// A paused task must be repaired (aria2 parks the group instead of restarting
// it), but a task the user paused on purpose must be left alone, and an
// unreadable status must never justify reviving anything.
{
  const r = runScenario('proxyLiveActive', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.resp.ok, true, 'applying a task proxy succeeds');
  assert.equal(r.resp.resumed, true, 'a task aria2 parked in the queue is reported as resumed');
  assert.equal(r.calls.some(([name]) => name === 'unpause'), true,
    'the repair actually issues aria2.unpause (this was dead code before)');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.changeOption'), true,
    'the proxy option is still applied');
}
{
  const r = runScenario('proxyLivePaused', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.resp.resumed, true, 'applying a proxy to a paused task still succeeds');
  assert.equal(r.calls.some(([name]) => name === 'unpause'), false,
    'a task the user paused deliberately is never unpaused');
}
{
  const r = runScenario('proxyReadFails', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.calls.some(([name]) => name === 'unpause'), false,
    'an unreadable status is not evidence that the task is running, so nothing is revived');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.changeOption'), true,
    'the proxy is still applied even when the status could not be read');
}

{
  const r = runScenario('proxyStatusHangs', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.changeOption'), true,
    'the proxy option is applied even when the status read burns the whole budget');
  assert.equal(r.resp.ok, true, 'a hung status read does not turn into a raw "Aborted" failure');
  assert.equal(r.calls.some(([name]) => name === 'unpause'), false,
    'an unreadable status still never justifies an unpause');
  // Nothing was observed about the task, so the reply must not claim a definite
  // "not resumed": the popup turns that into "please resume it manually", which is
  // actively wrong advice for a task that is probably still running (aria2
  // rejects Resume on an active task).
  assert.equal(r.resp.unconfirmed, true,
    'an unreadable status is reported as unconfirmed, not as a definite "not resumed"');
}

{
  const r = runScenario('proxyChangeOptionSlow', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  // `changeOption` took 2.6s while the handler's own deadline is 1.2s, but the RPC
  // timeout is 3.5s — so the request was on the wire and aria2 applied the option;
  // only the reply was cut off. Reporting that as a failure skipped the resume
  // repair on exactly the path that needs it (aria2 pauses the group while it
  // swaps `all-proxy`) and left a running task parked while the popup said "save
  // failed". A timeout must therefore be "unknown", not "refused": the option is
  // treated as applied, the repair still runs, and the result is flagged
  // `unconfirmed` so nothing claims more certainty than we have.
  assert.equal(r.resp.ok, true, 'a changeOption timeout is not reported as a refusal');
  assert.equal(r.resp.unconfirmed, true, 'the reply marks the outcome as unconfirmed rather than certain');
  assert.notEqual(r.resp.error, 'Aborted',
    'the raw DOMException text never reaches the UI (it must be a translated timeout)');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.changeOption'), true,
    'the option was still sent before the deadline fired');
  assert.equal(r.calls.some(([name]) => name === 'unpause'), false,
    'a task already reading "active" needs no unpause');
  assert.equal(r.resp.resumed, true,
    'the resume state is still confirmed after the timeout instead of being skipped');
}
{
  const r = runScenario('proxyBothHang', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.resp.ok, true, 'an unreadable status plus a lost changeOption reply is not a hard failure');
  assert.equal(r.resp.unconfirmed, true,
    'the reply marks the outcome unknown even when the status read failed first');
  assert.equal(r.resp.resumed, false, 'and it does not claim the task was resumed');
}
{
  const r = runScenario('proxySlowButHealthy', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.resp.ok, true, 'a slow but healthy daemon still applies the proxy');
  assert.equal(r.resp.resumed, true,
    'a genuinely running task is reported as resumed, not "please resume it manually"');
  assert.equal(r.requests.filter((q) => q.body.method === 'aria2.tellStatus').length >= 2, true,
    'the resume path reads the status again instead of giving up at the deadline');
}

{
  const r = runScenario('repairConfirmAfterTimeout', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.unpause'), true,
    'the repair actually issues the unpause');
  const readsAfterUnpause = r.requests.filter((q) => q.body.method === 'aria2.tellStatus').length;
  assert.equal(readsAfterUnpause >= 2, true,
    'the status is re-read after the repair instead of trusting an already-aborted signal');
  assert.equal(r.resp.resumed, true,
    'a daemon that applied the unpause is reported as resumed');
}

{
  const r = runScenario('suggestWatchdog', { storage: { interceptEnabled: true, minSizeMB: 10 }, storageHangs: true });
  assert.equal(r.returned, true, 'the listener keeps the async suggest path open');
  assert.equal(r.suggestsDuringHang, 1,
    'the watchdog fires on its own deadline and releases the download');
  assert.equal(r.suggests, 1,
    'suggest is called exactly once overall (watchdog and the late settle do not double-fire)');
  assert.equal(r.cancelIssued, false,
    'the browser download is handed back rather than cancelled without an aria2 copy');
}

// ------------- a malformed applyTaskProxy message never clears the proxy
{
  const r = runScenario('proxyNonString', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  for (const resp of r.answers) {
    assert.equal(resp.ok, false, 'a non-string proxy is refused rather than treated as "clear it"');
  }
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.changeOption'), false,
    'no changeOption is sent, so a running task keeps its proxy');
}

// ------------------------- the watchdog releasing during a winning cancel
{
  const r = runScenario('suggestReleasedDuringCancel', {
    storage: { interceptEnabled: true, minSizeMB: 10 }
  });
  assert.equal(r.cancelIssued, true, 'the browser copy was cancelled');
  assert.equal(r.eraseIssued, false,
    'the aria2 task is kept rather than erased: it is the only copy left');
  assert.equal(r.removeIssued, false,
    'the aria2 task is never force-removed once the cancel has won — deleting both copies loses the file entirely');
  // The scenario's message stub has no locale table, so t() returns the key
  // itself; what matters is that an announcement was made at all.
  assert.equal(r.notifications.some((n) => n.message === 'notifyAdded'), true,
    'the surviving aria2 task is announced instead of disappearing silently');
}

// ------------------------- the proxy handler is bounded by its own config budget
{
  const r = runScenario('proxyConfigHangs', { storageHangs: true });
  assert.equal(r.resp.ok, false, 'a config read that never settles fails closed instead of mutating a guessed endpoint');
  assert.equal(r.resp.error, 'errConfigUnavailable', 'and says the config is unavailable');
  assert.equal(r.requests.length, 0, 'nothing is sent to the factory endpoint');
  assert.ok(r.elapsed < 4000, `the handler answers on its own 1.5s budget, not the 5s read timeout (took ${r.elapsed}ms)`);
}

// ------------------------- a dropped changeOption reply still repairs the task
{
  const r = runScenario('proxyChangeOptionDropped', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.resp.ok, true, 'a transport failure after the option was applied is not a refusal');
  assert.equal(r.resp.unconfirmed, true, 'and the outcome is reported as unconfirmed');
  assert.equal(r.calls.some(([name]) => name === 'unpause'), true,
    'the resume repair still runs, so a task aria2 parked does not stay parked');
  assert.equal(r.resp.resumed, true, 'and the result of that repair is reported');
}

// ------------------------- no observation at all is "unconfirmed", not "not resumed"
{
  const r = runScenario('proxyResumeUnknown', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.resp.ok, true, 'a status that cannot be read after the change is not a hard failure');
  assert.equal(r.resp.unconfirmed, true,
    'zero observations are reported as unconfirmed, so the popup never advises "resume it manually"');
  assert.equal(r.calls.some(([name]) => name === 'unpause'), false,
    'and nothing is revived on the strength of an unreadable status');
}

// ------------------------- a failed cleanup is announced, not silent
{
  const r = runScenario('cleanupFailsNotifies', {
    storage: { interceptEnabled: true, minSizeMB: 10 },
    cancelThrows: true
  });
  assert.equal(r.suggests, 1, 'the browser keeps its copy when the cancel fails');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.forceRemove'), true,
    'the aria2 duplicate is dropped before anything else');
  assert.equal(r.notifications.some((n) => n.message === 'notifyDuplicateLeft'), true,
    'a cleanup that failed says so: two copies now exist and the user must know');
}

// ------------------------- failing closed is announced too
{
  const r = runScenario('storageAlwaysFails', {
    storage: { interceptEnabled: false, excludedDomains: 'secret.example.com', rpcUrl: 'http://remote:6800/jsonrpc', minSizeMB: 10 },
    storageFailsOn: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  });
  assert.equal(r.calls.some(([name, , message]) => name === 'notify' && message === 'errConfigUnavailable'), true,
    'an unreadable config is announced, so interception is not silently off');
}

// ------------------------- the intercepted request headers are remembered
{
  const r = runScenario('headersRemembered', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  assert.equal(r.suggests, 0, 'the download is intercepted as usual');
  const add = addUriOf(r.requests);
  assert.ok(add.body.params[1].header?.some((h) => h.startsWith('Referer: ')),
    'the add carries the referer, which is exactly what a retry has to replay');
  const stored = r.sessionStore.aria2TaskHeaders;
  assert.ok(stored && typeof stored === 'object', 'the headers are remembered in session storage');
  const [gid, entry] = Object.entries(stored)[0] ?? [];
  assert.equal(typeof gid, 'string', 'keyed by the gid aria2 assigned');
  assert.deepEqual(entry?.h, add.body.params[1].header,
    'and holding exactly the headers the download was queued with');
}

// ------------------------- the context menu covers media, not only links
{
  const r = runScenario('contextMenuMedia', { storage: { interceptEnabled: true, minSizeMB: 10 } });
  const add = addUriOf(r.requests);
  assert.ok(add, 'a right-click on an image queues it');
  assert.deepEqual(add.body.params[0], ['https://cdn.example/img.png'],
    'the media URL comes from info.srcUrl');
  assert.equal(r.requests.filter((q) => q.body.method === 'aria2.addUri').length, 1,
    'an unsupported srcUrl (data:) is refused instead of being queued');
  assert.equal(r.calls.some(([name, , message]) => name === 'notify' && message === 'errUnsupportedUrl'), true,
    'and says why');
}

// ------------------------- a late removeAll() must not take the new menu with it
{
  const r = runScenario('menuSlowRemove');
  assert.equal(r.removed, 1, 'the removal did answer, after the setup deadline');
  assert.equal(r.created, 2,
    'so the menu is created again once the removal has really finished (it was created once at the deadline)');
}

// ------------------------- an already-removed aria2 copy is not a leftover duplicate
{
  const r = runScenario('cleanupRefused', {
    storage: { interceptEnabled: true, minSizeMB: 10 },
    cancelThrows: true
  });
  assert.equal(r.suggests, 1, 'the browser keeps its copy when the cancel fails');
  assert.equal(r.requests.some((q) => q.body.method === 'aria2.forceRemove'), true,
    'the cleanup is attempted');
  assert.equal(r.notifications.includes('notifyDuplicateLeft'), false,
    "a refusal means aria2 has no such download any more, so nothing is announced as a duplicate");
}

// ------------------------- Firefox pause racing the watchdog never leaves a download paused
{
  const r = runScenario('firefoxPauseWatchdogRace', {
    firefox: true,
    storage: { interceptEnabled: true, minSizeMB: 10 }
  });
  const names = r.calls.map(([name]) => name);
  const pauseDoneIdx = names.indexOf('pause-done');
  const lastResumeIdx = names.lastIndexOf('resume');
  assert.ok(pauseDoneIdx > 0, 'pause resolved after the watchdog fired');
  assert.ok(lastResumeIdx > pauseDoneIdx, 'a follow-up resume() runs after late pause() settles so the download cannot stay paused');
  assert.equal(r.requests.length, 0, 'released download is never dispatched to Aria2');
}

// ------------------------- saving global proxy + speed limit applies immediately to daemon & all live tasks
{
  const r = runScenario('applyGlobalProxyAndSpeed', { storage: { rpcUrl: 'http://127.0.0.1:6800/jsonrpc' } });
  assert.equal(r.resp.ok, true, 'applyGlobalSettings succeeds');
  assert.deepEqual(r.globalOptsApplied, {
    'all-proxy': 'http://127.0.0.1:7890',
    'max-overall-download-limit': '2M',
    'max-overall-upload-limit': '0'
  }, 'changeGlobalOption applies global proxy and speed limits in one RPC');
  assert.deepEqual(r.changedGids, ['g-active-parked', 'g-paused', 'g-waiting'],
    'all live tasks with a different proxy are updated while the already-matching active task is skipped');
  assert.equal(r.resp.updatedTasks, 3, 'reports 3 updated tasks');
  assert.equal(r.resp.skippedTasks, 1, 'reports 1 skipped task');
  assert.deepEqual(r.unpausedGids, ['g-active-parked'],
    'only the previously-active task parked by Aria2 is resumed; the deliberately paused task is untouched');
  assert.equal(r.finalStatus['g-paused'], 'paused', 'deliberately paused task remains paused');
  assert.equal(r.finalStatus['g-active-parked'], 'active', 'parked active task is restored to active');
  assert.ok(r.statusPolls <= 15, `resume observation window stays bounded (~1.2s), got ${r.statusPolls} polls`);
}

// ------------------------- speed-limit-only save sends only changeGlobalOption (0 = unlimited)
{
  const r = runScenario('applyGlobalSpeedOnly', { storage: { rpcUrl: 'http://127.0.0.1:6800/jsonrpc' } });
  assert.equal(r.resp.ok, true, 'speed-limit-only apply succeeds');
  assert.deepEqual(r.methods, ['aria2.changeGlobalOption'], 'no task-listing RPCs when proxy did not change');
  assert.deepEqual(r.requests[0].body.params[0], {
    'max-overall-download-limit': '0',
    'max-overall-upload-limit': '0'
  }, 'empty speed limits clear daemon limits to 0');
}

// ------------------------- invalid proxy in applyGlobalSettings is refused before any RPC
{
  const r = runScenario('applyGlobalInvalidRejected', { storage: { rpcUrl: 'http://127.0.0.1:6800/jsonrpc' } });
  assert.equal(r.resp.ok, false, 'SOCKS proxy is rejected');
  assert.equal(r.requests.length, 0, 'no RPC is sent for an invalid proxy');
}

console.log('ALL TESTS PASSED: background (interception cancels and erases the browser download and preserves its filename as `out`, every fallback path — cancel failure, RPC failure, aria2 error response, unpausable download — hands the download back with no duplicate left in aria2, a timed-out addUri is reconciled through its client-chosen gid so a landed task is neither duplicated in the browser nor rolled back while a lost one still falls back, an unanswerable reconciliation and a stale same-URI task neither invent nor delete a gid, and a changeOption timeout is reported as unconfirmed rather than refused, size and excluded-host gates, unknown size still intercepts, interception-disabled short-circuit, repeated download ids dispatch once, a transient storage failure is retried instead of pinning DEFAULT_CONFIG while a permanent one fails closed, the referer is origin-only cross-origin, full same-origin and absent on an https->http downgrade, per-task proxy resume repairs a parked task but never revives a deliberately paused one (and never treats an unreadable status as evidence), cookie forwarding stays opt-in and follows the target rather than the referrer so CDN/subdomain and scheme-upgrade downloads keep working, \"Task added\" is announced only once ownership is settled so a fallback never claims success, an unreadable status is reported as unconfirmed rather than as a definite \"not resumed\", a non-string proxy in an applyTaskProxy message is refused instead of clearing the task\u2019s proxy, a watchdog release that races a winning cancel keeps the aria2 copy (the only one left) and announces it instead of deleting both, the proxy handler answering on its own config budget, a dropped changeOption reply still repairing a parked task, zero observations being reported as unconfirmed rather than as "not resumed", and a failed cleanup or an unreadable config being announced instead of silently leaving a duplicate)');
