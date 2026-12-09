import { ext } from './ext.js';

/**
 * The request headers an intercepted download was queued with, remembered so a
 * retry can replay them.
 *
 * WHY THIS EXISTS: an intercepted download is queued with `header` (a `Referer`
 * and, when the user opted in, the `Cookie` the browser would have sent). A failed
 * task keeps those only inside aria2, and `aria2.getOption` does not answer for a
 * *stopped* gid — so the popup's Retry could re-queue the URI but not the headers,
 * and a download that needed a Referer or a session cookie failed again on every
 * retry. The headers are therefore kept here, keyed by the gid they were used for,
 * and carried over to the gid a retry creates so a second failure still has them.
 *
 * STORAGE: `storage.session` (Chrome 102+, Firefox 115+) is memory-only, is not
 * exposed to content scripts, and is cleared when the browser closes — which is
 * the right lifetime for a session cookie. Everything degrades to "no headers" on
 * a browser without the API or when the area throws: a retry then behaves exactly
 * as it did before this existed.
 *
 * BOUNDS: at most `MAX_ENTRIES` tasks are kept (the oldest are dropped) and an
 * entry older than `TTL_MS` is ignored, so the store cannot grow with a long
 * browsing session. Writes are serialised through a promise chain so two downloads
 * landing together cannot lose each other's entry in the read-modify-write.
 *
 * The TTL is a day, not a week: a replayed session cookie is the *snapshot* the
 * browser would have sent at interception time, so a retry hours later may present
 * a session that has since expired. That is still strictly better than the
 * previous behaviour (no headers at all, so every retry failed), and it keeps a
 * logged-out cookie from being replayed for long.
 */
const STORE_KEY = 'aria2TaskHeaders';
const MAX_ENTRIES = 50;
const TTL_MS = 24 * 60 * 60 * 1000;
// Every access is bounded. `storage.session` is in-memory, so a hang is not
// expected — but a wedged extension process must not leave a retry awaiting for
// ever, nor a serialised write chain blocked behind one stuck write.
const ACCESS_TIMEOUT_MS = 1500;

/** The session area, or null when this browser has none. */
function sessionArea() {
  const area = ext?.storage?.session;
  return area && typeof area.get === 'function' && typeof area.set === 'function' ? area : null;
}

/** Serialises the read-modify-write below; see the note above. */
let writeChain = Promise.resolve();

/** Resolve `promise`, or `fallback()` once `ms` has passed. Never rejects. */
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback()), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(fallback()); }
    );
  });
}

async function readStore(area) {
  const stored = await area.get(STORE_KEY);
  const map = stored?.[STORE_KEY];
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

async function writeStore(area, map) {
  await area.set({ [STORE_KEY]: map });
}

/** Drop malformed, expired and oldest-first overflow entries. */
function prune(map, now) {
  const entries = Object.entries(map).filter(([gid, entry]) => (
    typeof gid === 'string' && gid
    && entry && typeof entry === 'object'
    && Array.isArray(entry.h)
    && Number.isFinite(entry.at)
    && now - entry.at <= TTL_MS
  ));
  entries.sort((a, b) => a[1].at - b[1].at);
  return Object.fromEntries(entries.slice(-MAX_ENTRIES));
}

/**
 * Remember the headers `gid` was queued with. Resolves `true` when they were
 * stored. Never rejects.
 */
export function rememberTaskHeaders(gid, headers) {
  const area = sessionArea();
  if (!area || typeof gid !== 'string' || !gid) return Promise.resolve(false);
  const clean = Array.isArray(headers) ? headers.filter((h) => typeof h === 'string' && h) : [];
  if (!clean.length) return Promise.resolve(false);
  const run = async () => {
    try {
      const now = Date.now();
      const map = prune(await withTimeout(readStore(area), ACCESS_TIMEOUT_MS, () => ({})), now);
      map[gid] = { h: clean, at: now };
      const ok = await withTimeout(writeStore(area, prune(map, now)), ACCESS_TIMEOUT_MS, () => false);
      return ok !== false;
    } catch {
      return false;
    }
  };
  // `then(run, run)`: a failed predecessor must not stop the chain.
  writeChain = writeChain.then(run, run);
  return writeChain;
}

/**
 * The headers `gid` was queued with, or `[]` when none were recorded (or they have
 * expired, or the area is unavailable). Never rejects.
 */
export async function readTaskHeaders(gid) {
  const area = sessionArea();
  if (!area || typeof gid !== 'string' || !gid) return [];
  try {
    const map = prune(await withTimeout(readStore(area), ACCESS_TIMEOUT_MS, () => ({})), Date.now());
    const entry = map[gid];
    return entry ? entry.h.filter((h) => typeof h === 'string' && h) : [];
  } catch {
    return [];
  }
}

/**
 * Drop what is remembered for `gid`. Called when the user deletes the task, so a
 * cookie captured for it does not outlive the download it belonged to. Never
 * rejects; a failure only means the entry stays until it expires or is evicted.
 */
export function forgetTaskHeaders(gid) {
  const area = sessionArea();
  if (!area || typeof gid !== 'string' || !gid) return Promise.resolve(false);
  const run = async () => {
    try {
      const map = prune(await withTimeout(readStore(area), ACCESS_TIMEOUT_MS, () => ({})), Date.now());
      if (!Object.hasOwn(map, gid)) return true;
      delete map[gid];
      const ok = await withTimeout(writeStore(area, map), ACCESS_TIMEOUT_MS, () => false);
      return ok !== false;
    } catch {
      return false;
    }
  };
  writeChain = writeChain.then(run, run);
  return writeChain;
}

/**
 * Drop everything. Called when the user turns cookie forwarding off, so no
 * captured cookie stays in memory after the feature that captured it is disabled.
 */
export function clearTaskHeaders() {
  const area = sessionArea();
  if (!area) return Promise.resolve(false);
  const run = async () => {
    try {
      const ok = await withTimeout(writeStore(area, {}), ACCESS_TIMEOUT_MS, () => false);
      return ok !== false;
    } catch {
      return false;
    }
  };
  writeChain = writeChain.then(run, run);
  return writeChain;
}
