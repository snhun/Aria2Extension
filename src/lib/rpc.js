import { parseHttpUrl } from './ext.js';
import { t } from './i18n.js';

// The dashboard poll deliberately does NOT ask for `files`. aria2 re-serialises
// every file entry of every task on each poll, and the popup only ever reads
// `files[0]` — for a 5,000-file torrent that was ~450 KB per poll (~1 GB/h of
// loopback traffic) to render one card. `bittorrent.info.name` is small and
// covers the torrent case directly, so it stays.
const TASK_KEYS = Object.freeze([
  'gid',
  'status',
  'totalLength',
  'completedLength',
  'downloadSpeed',
  // aria2 keeps a finished torrent at `status: "active"` while it seeds, so
  // without these a seeding task is indistinguishable from a stalled download:
  // it rendered as "Downloading · 100% · ↓ 0 B/s".
  //   * `seeder` is the authoritative signal — the manual: "true if the local
  //     endpoint is a seeder. Otherwise false. BitTorrent only."
  //   * `uploadSpeed` is what the card *shows* while seeding (the flag decides
  //     the label; the rate is the only number that still changes).
  'uploadSpeed',
  'seeder',
  // `--out` is relative to `--dir` and the pair is what identifies the partial
  // file and its `.aria2` control file. Without `dir`, a retry of a task that was
  // added with a per-task directory re-creates it under aria2's global `--dir`
  // instead, orphaning the partial file and restarting from zero.
  'dir',
  'bittorrent',
  'errorCode',
  'errorMessage'
]);

// Per-list projections of `TASK_KEYS`. aria2's `keys` argument is top-level only,
// but that is enough to drop the fields a list can never show:
//   * `dir`, `errorCode` and `errorMessage` are read for a *stopped* task only
//     (Retry's `out`/`dir`, and the failure sentence), so the two moving lists do
//     not need them;
//   * `uploadSpeed` and `seeder` are read only while `status === 'active'`
//     (`isSeeding()` and the upload-rate readout), so the waiting and stopped
//     lists do not need them.
// Measured on a 20/40/80-task queue this takes a poll from 13.3/28.4/48.7 KiB to
// 8.0/17.3/33.6 KiB. Every field the popup reads for a task of that status stays
// present; `tests/rpc.test.mjs` pins the sets and `tests/popup-runtime.test.mjs`
// pins that a projected dashboard renders byte-identical cards.
const ACTIVE_KEYS = Object.freeze(TASK_KEYS.filter((k) => k !== 'dir' && k !== 'errorCode' && k !== 'errorMessage'));
const WAITING_KEYS = Object.freeze(ACTIVE_KEYS.filter((k) => k !== 'uploadSpeed' && k !== 'seeder'));
const STOPPED_KEYS = Object.freeze(TASK_KEYS.filter((k) => k !== 'downloadSpeed' && k !== 'uploadSpeed' && k !== 'seeder'));

// `files` is fetched separately, and only for the tasks that actually need it.
// `bittorrent` is deliberately NOT re-requested: the dashboard poll already carries
// it for every task, the card reads `item.bittorrent`, and re-asking doubled the
// detail payload (a torrent row's announce list and comment are the bulk of it)
// for a value nothing read.
const FILE_KEYS = Object.freeze(['files']);

// `ensureResumed()` polls tellStatus in a tight loop, so the key list is shared
// instead of being rebuilt on every poll.
const TASK_STATUS_KEYS = Object.freeze(['status']);

class RpcError extends Error {
  constructor(message, { isTimeout = false, isRefusal = false, isUnsent = false } = {}) {
    super(message);
    this.name = 'RpcError';
    this.isFormatted = true;
    // `isTimeout`: our own deadline fired, so the request was already on the
    // wire and the daemon may have acted on it.
    // `isRefusal`: aria2 itself answered with a JSON-RPC error object (or its
    // RPC layer rejected the request with 401 before dispatching it). That is
    // the *only* outcome that proves nothing happened, and the only one an add
    // path must not reconcile. A dropped connection, a garbled body and a
    // timeout all leave the question open, so they are probed — see the three
    // `add*` methods below and `handleApplyTaskProxy` in background.js.
    this.isTimeout = isTimeout;
    this.isRefusal = isRefusal;
    // `isUnsent`: the request never left the client (an invalid endpoint, a
    // signal that was already aborted). There is nothing to reconcile and
    // nothing to repair, so callers must treat it as a plain failure.
    this.isUnsent = isUnsent;
  }
}

function formatRpcErrorDetail(errObj, fallback = '') {
  if (errObj && typeof errObj === 'object') {
    if (typeof errObj.message === 'string' && errObj.message) return errObj.message;
    if (errObj.code !== undefined && errObj.code !== null) return t('errCode', String(errObj.code));
  }
  return fallback || t('errUnknown');
}

function clampCount(value, fallback) {
  // Round *before* the floor check: Math.round(0.4) is 0, and `tellWaiting(-1, 0)`
  // answers with an empty list, which the popup renders as "no tasks".
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(1000, n);
}

/**
 * A 16-hex-digit gid, the form aria2 uses (GID is a 64-bit value printed as 16
 * lowercase hex characters).
 *
 * A caller-chosen gid is what makes `addUri` answerable after a lost reply: if the
 * request timed out, asking aria2 about this exact gid tells us whether the task
 * exists (see `findAddedGid()`). `crypto.getRandomValues` is available in workers
 * and pages alike; the `Math.random` fallback exists for a host that has no
 * `crypto` at all and only has to be good enough to avoid a collision within one
 * user's queue.
 *
 * Lives here rather than in each caller because the 16-hex contract is what
 * `aria2.addUri`'s `gid` option and `findAddedGid()` both depend on: two private
 * copies had already started to drift apart.
 */
export function makeClientGid() {
  const bytes = new Uint8Array(8);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function decodeUrlComponent(value) {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function toBase64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/**
 * `fetch()` refuses URLs that carry userinfo ("Request cannot be constructed
 * from a URL that includes credentials"), so turn `http://user:pw@host/jsonrpc`
 * into a credential-free endpoint plus an `Authorization: Basic` header.
 */
function splitEndpointCredentials(rawUrl) {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return { valid: false, endpoint: rawUrl, authHeader: '' };

  const user = decodeUrlComponent(parsed.username);
  const pass = decodeUrlComponent(parsed.password);
  if (!user && !pass) return { valid: true, endpoint: rawUrl, authHeader: '' };

  let authHeader = '';
  try {
    authHeader = `Basic ${toBase64Utf8(`${user}:${pass}`)}`;
  } catch {
    authHeader = '';
  }
  parsed.username = '';
  parsed.password = '';
  return { valid: true, endpoint: parsed.href, authHeader };
}

/**
 * Translate anything `call()` caught into a formatted RpcError.
 *
 * `timedOut` distinguishes the two ways a request can end without an answer: our
 * own deadline fired (the request was already sent, so the daemon may have acted
 * on it) versus the caller aborted (a page teardown — nothing should be retried).
 * Only the former is reported as `isTimeout`.
 *
 * `refusal` marks the one answer that *is* conclusive: a JSON-RPC error object
 * from aria2 (or its 401), which proves the method was rejected and nothing
 * changed. Everything else — a transport failure, a body that is not JSON, a
 * missing `result` — leaves the outcome unknown and must be probed by the caller
 * rather than reported as a failure.
 */
function toRpcError(err, { timedOut = false, refusal = false } = {}) {
  if (err?.isFormatted) return err;
  if (err?.name === 'AbortError') return new RpcError(t('errTimeout'), { isTimeout: timedOut });
  if (err instanceof SyntaxError) return new RpcError(t('errBadRpcResponse'));
  const msg = typeof err === 'string' ? err : (err?.message || t('errUnknown'));
  // The remapping below is about *wording*, so a message that is already known to
  // be a refusal keeps that flag: an aria2 error whose text happens to contain
  // "Failed to fetch" must not become "network error, outcome unknown".
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return new RpcError(refusal ? msg : t('errNetwork'), { isRefusal: refusal });
  }
  if (/unauthorized/i.test(msg)) return new RpcError(t('errUnauthorized'), { isRefusal: true });
  return new RpcError(msg, { isRefusal: refusal });
}

export class Aria2RPC {
  constructor(url, secret = '', timeoutMs = 3500) {
    this.url = typeof url === 'string' ? url.trim() : '';
    this.secret = typeof secret === 'string' ? secret.trim() : '';
    const endpoint = splitEndpointCredentials(this.url);
    this._isValidUrl = endpoint.valid;
    this._endpoint = endpoint.endpoint;
    this._authHeader = endpoint.authHeader;
    const parsedTimeout = Number(timeoutMs);
    this.timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout >= 500
      ? Math.min(30000, Math.round(parsedTimeout))
      : 3500;
    this._reqSeq = 0;
    // `numWaiting` from the previous dashboard poll; see fetchDashboard().
    this._lastNumWaiting = Infinity;
  }

  _withToken(params = []) {
    return this.secret ? [`token:${this.secret}`, ...params] : params;
  }

  async call(method, params = [], signal = null) {
    if (!this._isValidUrl) {
      throw new RpcError(t('errInvalidRpcUrl'), { isUnsent: true });
    }
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      this._reqSeq = (this._reqSeq + 1) % 1000000000;
      const payload = {
        jsonrpc: '2.0',
        id: String(this._reqSeq),
        method,
        params: method === 'system.multicall' ? params : this._withToken(params)
      };

      const headers = { 'Content-Type': 'application/json' };
      if (this._authHeader) headers.Authorization = this._authHeader;

      const res = await fetch(this._endpoint, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'omit',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!res.ok) {
        let detail = res.status === 401 ? 'Unauthorized' : `HTTP ${res.status}`;
        // A 401 is the RPC layer rejecting the request before it was dispatched,
        // and *aria2's own* JSON-RPC error object in the body is its answer: both
        // prove nothing was changed. A reverse proxy's 5xx body
        // (`{"error":"upstream timeout"}`) proves nothing at all — it may have
        // forwarded the request first — so only a real JSON-RPC envelope counts.
        let refusal = res.status === 401;
        try {
          const errJson = await res.json();
          if (errJson?.error) {
            detail = formatRpcErrorDetail(errJson.error, detail);
            refusal = refusal || (errJson.jsonrpc === '2.0' && typeof errJson.error === 'object');
          }
        } catch {}
        throw toRpcError(detail, { refusal });
      }

      const json = await res.json();
      if (!json || typeof json !== 'object') {
        throw new RpcError(t('errBadRpcResponse'));
      }
      if (json.error) {
        throw toRpcError(formatRpcErrorDetail(json.error), { refusal: true });
      }
      if (!Object.hasOwn(json, 'result')) {
        throw new RpcError(t('errBadRpcResponse'));
      }
      return json.result;
    } catch (err) {
      if (err?.name === 'AbortError' && !timedOut && signal?.aborted) {
        throw err;
      }
      throw toRpcError(err, { timedOut });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  getVersion(signal = null) {
    return this.call('aria2.getVersion', [], signal);
  }

  async fetchDashboard(maxWaiting = 20, maxStopped = 20, signal = null) {
    const waitingLimit = clampCount(maxWaiting, 20);
    const stoppedLimit = clampCount(maxStopped, 20);
    // The waiting queue needs two windows only when it is longer than one: the
    // tail (the newest, i.e. a download the user just added) and the head (aria2
    // moves a just-paused task to index 0, which the tail window excludes as soon
    // as the queue is longer than a page). For a short queue both windows return
    // the *same rows*, so the daemon serialises every one of them twice per poll —
    // measured 50% of the waiting payload for a 20-row queue.
    //
    // `numWaiting` from the previous poll decides: at or below `2 * limit - 4` a
    // single `tellWaiting(0, 2 * limit)` covers the whole queue in queue order, and
    // the 4-row margin means a queue that grows past one window in a single poll
    // still fits. The first poll has no history and asks for both, which is the
    // safe default. (The cost of guessing wrong is one poll without the newest
    // rows — the same hole the two-window form has for the middle of a long queue.)
    const singleWaitingWindow = this._lastNumWaiting <= waitingLimit * 2 - 4;
    const calls = [
      { methodName: 'aria2.getGlobalStat', params: this._withToken([]) },
      { methodName: 'aria2.tellActive', params: this._withToken([ACTIVE_KEYS]) }
    ];
    if (singleWaitingWindow) {
      calls.push({ methodName: 'aria2.tellWaiting', params: this._withToken([0, waitingLimit * 2, WAITING_KEYS]) });
    } else {
      // Negative offset = "the last N", newest first. This matters for the
      // waiting list too, not just the stopped one: a *positive* offset counts
      // from the front of the queue (the manual: `tellWaiting(0, 1)` returns the
      // first entry, i.e. the next one to run). With 30 items queued, `0..20`
      // would show the twenty oldest and the download the user just added would
      // never appear in the popup at all — only the "N more" footer would move.
      calls.push({ methodName: 'aria2.tellWaiting', params: this._withToken([-1, waitingLimit, WAITING_KEYS]) });
      // ...and ALSO the head of the queue. The manual: "If the download was
      // active, the download is placed in the front of waiting queue" — so pausing
      // a task moves it to index 0, which the tail window above excludes as soon
      // as the queue is longer than one page. The card would vanish instead of
      // turning "Paused", taking its Resume/Delete with it. Two windows cover both
      // ends; the popup dedupes by gid.
      calls.push({ methodName: 'aria2.tellWaiting', params: this._withToken([0, waitingLimit, WAITING_KEYS]) });
    }
    // aria2 stores results oldest-first; a negative offset returns the newest
    // N in newest-first order.
    calls.push({ methodName: 'aria2.tellStopped', params: this._withToken([-1, stoppedLimit, STOPPED_KEYS]) });
    const results = await this.call('system.multicall', [calls], signal);

    if (!Array.isArray(results) || results.length !== calls.length) {
      throw new RpcError(t('errBadRpcResponse'));
    }

    for (const item of results) {
      if (item && !Array.isArray(item) && (item.code !== undefined || item.message)) {
        throw toRpcError(formatRpcErrorDetail(item), { refusal: true });
      }
    }

    const stat = results[0]?.[0];
    this._lastNumWaiting = Number(stat?.numWaiting) || 0;
    let waiting = [];
    if (singleWaitingWindow) {
      // A positive offset already answers in queue order.
      waiting = Array.isArray(results[2]?.[0]) ? results[2][0] : [];
    } else {
      const tail = Array.isArray(results[2]?.[0]) ? results[2][0] : [];
      const head = Array.isArray(results[3]?.[0]) ? results[3][0] : [];
      // Queue head first (it holds the next-to-run and every just-paused task),
      // then the tail window, deduped so an overlap is only listed once.
      //
      // The tail is *reversed* first: the manual states that a negative offset
      // returns its window in reverse order (`tellWaiting(-1, 2)` answers
      // `["C", "B"]`), so concatenating it as-is rendered queue positions 20..24
      // backwards and made that block re-shuffle whenever the queue crossed a page
      // boundary. Reversed, both windows are in queue order and the merged list
      // reads top-to-bottom exactly as aria2 would run it.
      const seen = new Set();
      for (const row of [...head, ...[...tail].reverse()]) {
        const gid = typeof row?.gid === 'string' ? row.gid : null;
        if (!gid || seen.has(gid)) continue;
        seen.add(gid);
        waiting.push(row);
      }
    }
    return {
      stat: stat && typeof stat === 'object' ? stat : {},
      active: Array.isArray(results[1]?.[0]) ? results[1][0] : [],
      waiting,
      stopped: Array.isArray(results[calls.length - 1]?.[0]) ? results[calls.length - 1][0] : []
    };
  }

  /**
   * Add ONE download and return its gid.
   *
   * `uris` is a list of mirrors of the *same* resource — the manual is explicit:
   * "uris is an array of HTTP/FTP/SFTP/BitTorrent URIs (strings) pointing to the
   * same resource. If you mix URIs pointing to different resources, then the
   * download may fail or be corrupted without aria2 complaining."
   *
   * For several independent downloads use `addUriList()`.
   *
   * A lost reply is reconciled rather than reported as a failure: the gid is
   * chosen up front, so `findAddedGid()` can answer whether the task exists. There
   * is deliberately no unreconciled variant — a caller that used one would report
   * "add failed" for a download that is already running, and its natural retry
   * would queue the file a second time.
   *
   * "Lost" means *every* outcome except a refusal: a timeout, a connection the
   * daemon dropped after the request reached it (a restart, a proxy reset), a body
   * that is not JSON. Only an aria2 error object proves nothing was created.
   */
  async addUri(uris, options = {}, signal = null) {
    const wantedGid = makeClientGid();
    try {
      const gid = await this.call(
        'aria2.addUri',
        [Array.isArray(uris) ? uris : [uris], { ...options, gid: wantedGid }],
        signal
      );
      if (typeof gid === 'string' && gid) return gid;
      // A `result` that is not a gid is not an answer either: fall through to the
      // probe rather than handing the caller an empty success it would act on
      // (background.js cancels and erases the browser copy on a returned gid).
      throw new RpcError(t('errBadRpcResponse'));
    } catch (err) {
      // A refusal means aria2 answered "no"; `isUnsent` means nothing left the
      // client. Neither can have created a task, so neither is worth a probe.
      if (err?.isRefusal || err?.isUnsent) throw err;
      // A probe that cannot answer leaves the outcome unknown: report the original
      // failure rather than inventing either answer.
      const found = await this.findAddedGid(wantedGid, signal).catch(() => '');
      if (!found) throw err;
      return found;
    }
  }

  /**
   * Add several *independent* downloads, one `aria2.addUri` each, batched into a
   * single `system.multicall` request.
   *
   * Passing them all in one `uris` array would declare them as mirrors of one
   * resource — aria2 would download a single file (and may silently corrupt or
   * fail it). Each link therefore gets its own sub-call.
   *
   * Returns `{ gids, failures }`: the accepted gids in input order, plus one
   * `{ uri, error }` per link aria2 refused.
   *
   * The failure detail matters: a sub-call that was rejected (a duplicate
   * download, an unsupported scheme the daemon refuses) used to be dropped on the
   * floor, so the popup reported "Added 1 link" with no way to tell which link
   * failed or why.
   *
   * Every sub-call carries a client-chosen gid, so a lost reply is reconciled
   * exactly like the single-link path: a batch whose answer never arrived used to
   * be reported as a flat failure, the popup kept every link in the box, and the
   * user's retry queued all of them a second time. A refusal is the one error
   * that needs no probe — aria2 answered, and the answer was "no".
   */
  async addUriList(uris, options = {}) {
    const list = Array.isArray(uris) ? uris.filter((uri) => typeof uri === 'string' && uri) : [];
    if (!list.length) return { gids: [], failures: [] };
    if (list.length === 1) {
      const gid = await this.addUri(list[0], options);
      return { gids: [gid], failures: [] };
    }
    // One gid per link, in input order, so a lost reply is answerable per link.
    const wanted = list.map(() => makeClientGid());
    const calls = list.map((uri, i) => ({
      methodName: 'aria2.addUri',
      params: this._withToken([[uri], { ...options, gid: wanted[i] }])
    }));
    let results;
    // The reason to attribute to links that the probe proves never landed; see
    // the catch block below.
    let lostReplyDetail = '';
    try {
      results = await this.call('system.multicall', [calls]);
      // A reply that is not one row per link is no answer at all: the missing
      // rows must not be reported as refusals, so this takes the same
      // reconciliation path as a lost reply.
      if (!Array.isArray(results) || results.length !== calls.length) {
        throw new RpcError(t('errBadRpcResponse'));
      }
    } catch (err) {
      // Only a refusal (aria2 answered "no") or an unsent request is conclusive;
      // anything else means the reply was lost and the daemon may have created
      // some of the tasks.
      if (err?.isRefusal || err?.isUnsent) throw err;
      // Ask aria2 which of the chosen gids exist. A probe that cannot answer
      // leaves the whole batch unknown, so the original timeout is rethrown and
      // nothing is claimed either way — as does a probe that confirms *nothing*
      // landed: the batch really did fail, and the timeout is the honest message
      // for it (an empty failure list would otherwise surface as "Unknown error").
      //
      // The probe is guarded exactly like the single-link path's. The situation
      // that produced the timeout (an unresponsive daemon) usually makes the
      // probe fail too, and an unguarded probe then surfaced *its* error — e.g.
      // "Cannot connect to Aria2 RPC URL" — instead of the timeout that actually
      // describes the add.
      const landed = await this.findAddedGids(wanted).catch(() => null);
      if (!landed || !landed.size) throw err;
      // A link the probe proves did *not* land has no per-call error struct to
      // report — the reply that carried it was lost — so it inherits the timeout
      // that lost it. Without this every such link reported "Unknown error",
      // which is strictly less useful than the reason we actually have.
      lostReplyDetail = err.message || t('errTimeout');
      results = list.map((_, i) => (landed.has(wanted[i]) ? [wanted[i]] : undefined));
    }
    const gids = [];
    const failures = [];
    for (let i = 0; i < list.length; i++) {
      const row = Array.isArray(results) ? results[i] : undefined;
      // `[result]` on success; a bare error struct (or anything else) on failure,
      // which must not be mistaken for a gid.
      if (Array.isArray(row) && typeof row[0] === 'string' && row[0]) {
        gids.push(row[0]);
        continue;
      }
      failures.push({
        uri: list[i],
        // A row that carries a real error struct reports aria2's own reason.
        // A row that is *absent* is the reconciled case: the probe proved this
        // link never landed, and the only reason we have is the timeout that lost
        // its reply. `formatRpcErrorDetail()` always returns a string (it falls
        // back to `errUnknown` itself), so it cannot be used as the "no detail"
        // sentinel — testing the struct directly is what lets the timeout show.
        error: (row?.[0] ?? row)
          ? formatRpcErrorDetail(row?.[0] ?? row)
          : (lostReplyDetail || t('errUnknown'))
      });
    }
    return { gids, failures };
  }

  /**
   * Upload a `.torrent` and return its gid.
   *
   * `torrent` is the raw .torrent file, base64-encoded. `aria2.addTorrent`
   * accepts the same client-chosen `gid`, so a lost reply is reconciled exactly
   * like `addUri()`: without that, a dropped torrent whose reply timed out was
   * reported as a failure and simply re-dropped, leaving two copies in the queue.
   */
  async addTorrent(torrent, uris = [], options = {}, signal = null) {
    const wantedGid = makeClientGid();
    try {
      const gid = await this.call(
        'aria2.addTorrent',
        [torrent, Array.isArray(uris) ? uris : [], { ...options, gid: wantedGid }],
        signal
      );
      if (typeof gid === 'string' && gid) return gid;
      throw new RpcError(t('errBadRpcResponse'));
    } catch (err) {
      if (err?.isRefusal || err?.isUnsent) throw err;
      const found = await this.findAddedGid(wantedGid, signal).catch(() => '');
      if (!found) throw err;
      return found;
    }
  }

  getOption(gid, signal = null) { return this.call('aria2.getOption', [gid], signal); }
  getStatus(gid, signal = null) { return this.call('aria2.tellStatus', [gid, TASK_STATUS_KEYS], signal); }
  changeOption(gid, options, signal = null) { return this.call('aria2.changeOption', [gid, options], signal); }
  pause(gid) { return this.call('aria2.pause', [gid]); }
  pauseAll() { return this.call('aria2.pauseAll', []); }
  unpauseAll() { return this.call('aria2.unpauseAll', []); }
  unpause(gid, signal = null) { return this.call('aria2.unpause', [gid], signal); }
  /**
   * `forceRemove`: halts a running download and removes it from the queue, but
   * leaves a `removed` record in the stopped list — `removeResult()` is what
   * clears that. On a gid that already finished it fails with "No such download",
   * because there is nothing left in the queue to remove.
   */
  remove(gid) { return this.call('aria2.forceRemove', [gid]); }
  removeResult(gid) { return this.call('aria2.removeDownloadResult', [gid]); }

  /**
   * Fetch the `files` array for a handful of gids in one request.
   *
   * Used for the tasks whose card needs a file name or a retry URI. Returns a
   * Map of gid -> task so a gid that failed to resolve is simply absent.
   */
  async fetchFileDetails(gids, signal = null) {
    const list = Array.isArray(gids) ? gids.filter((gid) => typeof gid === 'string' && gid) : [];
    if (!list.length) return new Map();
    const calls = list.map((gid) => ({
      methodName: 'aria2.tellStatus',
      params: this._withToken([gid, FILE_KEYS])
    }));
    // The signal matters: without it `abortInFlightPoll()` could not cancel the
    // poll's *second* await, so after an endpoint/secret swap the old poll kept
    // `isPolling` true for up to the full RPC timeout and delayed the first poll
    // against the new endpoint.
    const results = await this.call('system.multicall', [calls], signal);
    const out = new Map();
    if (!Array.isArray(results)) return out;
    for (let i = 0; i < list.length; i++) {
      const row = results[i];
      // A failed sub-call comes back as a bare error struct instead of a
      // `[result]` pair, and a gid that vanished between the poll and this request
      // is simply absent. Both are skipped: caching either would poison the name
      // cache with an object that has no `files` at all, and the card would never
      // be retried.
      if (!Array.isArray(row) || !row[0] || typeof row[0] !== 'object') continue;
      out.set(list[i], row[0]);
    }
    return out;
  }

  /**
   * Every stopped record, oldest first, in bounded pages.
   *
   * One `tellStopped` call returns one page, so a single call silently capped the
   * popup's purge button at the newest 1000 records while its toast still reported
   * success — a daemon configured with `--max-download-result` above the default
   * kept the rest for ever. Paging from the front covers them; `MAX_PAGES` is a
   * hard ceiling so a daemon that keeps answering full pages can never turn one
   * click into an endless loop, and `truncated` is true when that ceiling was hit
   * with a full last page, so the caller can say the queue is not empty instead of
   * claiming a complete clear.
   */
  async listAllStopped(signal = null) {
    const PAGE = 1000;
    const MAX_PAGES = 20;
    const out = [];
    let truncated = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await this.call('aria2.tellStopped', [page * PAGE, PAGE, ['gid', 'status']], signal);
      if (!Array.isArray(rows) || !rows.length) break;
      out.push(...rows);
      if (rows.length < PAGE) break;
      // The last page was still full, so there may be more behind the cap.
      if (page === MAX_PAGES - 1) truncated = true;
    }
    return { rows: out, truncated };
  }

  /**
   * Remove several stopped records, in bounded batches.
   *
   * Returns `{ removed, failed }` so the caller reports what really happened
   * instead of what it asked for: a record that vanished between the poll and the
   * click is not an error worth surfacing, but a batch whose reply never arrived
   * must not be counted as cleared.
   */
  async removeResults(gids, { batchSize = 500 } = {}) {
    const list = Array.isArray(gids) ? gids.filter((gid) => typeof gid === 'string' && gid) : [];
    // A zero/negative/NaN batch size would never advance the loop.
    const size = Math.max(1, Math.round(Number(batchSize)) || 500);
    let removed = 0;
    let failed = 0;
    for (let i = 0; i < list.length; i += size) {
      const batch = list.slice(i, i + size);
      const calls = batch.map((gid) => ({
        methodName: 'aria2.removeDownloadResult',
        params: this._withToken([gid])
      }));
      let results;
      try {
        results = await this.call('system.multicall', [calls]);
      } catch {
        // The whole batch is unknown: claim nothing for it and keep going, so one
        // hiccup does not abandon the records behind it.
        failed += batch.length;
        continue;
      }
      for (let k = 0; k < batch.length; k++) {
        const row = Array.isArray(results) ? results[k] : undefined;
        // `[result]` on success.
        if (Array.isArray(row)) {
          removed++;
          continue;
        }
        // A bare fault struct saying the record is already gone counts as cleared:
        // "it is not there any more" is the state the button asks for, and it is
        // what happens when another client (or aria2's own
        // `--max-download-result` eviction) removed it between the listing and the
        // click. Reporting that as a failure told the user about a problem that
        // does not exist.
        const detail = row && typeof row === 'object' ? String(row.message ?? '') : '';
        if (/could not remove download result|no such download/i.test(detail)) {
          removed++;
          continue;
        }
        failed++;
      }
    }
    return { removed, failed };
  }

  /**
   * Did an `addUri` whose reply we never saw actually land?
   *
   * A timeout on `addUri` is not a refusal: the request was already on the wire,
   * so aria2 may have created the task and only the response was lost. Falling
   * back to the browser then downloads the file twice. aria2 accepts a
   * client-chosen `gid` (manual, `--gid`: "The GID must be hex string of 16
   * characters... The GID must be unique, otherwise error is reported and the
   * download is not added"), so the caller supplies one it can look for
   * afterwards; this answers with the matching gid, or `''` when no such task
   * exists.
   *
   * ONLY the gid is probed. An earlier version also scanned active/waiting/stopped
   * for a task whose `files[].uris[]` matched the URI, to cover a daemon that
   * ignored the requested gid. That fallback was actively harmful: a user
   * re-downloading a URL they already had queued got the *pre-existing* task
   * matched, the add was declared "landed", and `interceptDownload()` then
   * cancelled the browser copy — so the second download silently never happened
   * and only the old one remained. A wrong "it landed" answer costs the download;
   * a wrong "it did not" only costs a duplicate the user can see and delete, and
   * it is unreachable anyway because a daemon that honours `--gid` always answers
   * `tellStatus`.
   *
   * Returns `''` only for a *conclusive* "no such download" (aria2's own error
   * object). A probe that could not be answered — a timeout, a dropped connection,
   * a garbled body — throws instead, so a caller can never read "the question was
   * not answered" as "the task does not exist".
   */
  async findAddedGid(gid, signal = null) {
    if (typeof gid !== 'string' || !gid) return '';
    const status = await this.call('aria2.tellStatus', [gid, ['gid', 'status']], signal).catch((err) => {
      // "GID ... is not found" is the answer we are looking for. Any other
      // refusal (an expired token, a daemon that is not aria2) says nothing about
      // this gid, so it propagates rather than being read as absence.
      if (err?.isRefusal && /not found|no such download/i.test(String(err.message ?? ''))) return null;
      throw err;
    });
    if (status === null) return '';
    if (status && typeof status.gid === 'string' && status.gid) return status.gid;
    // A `result` that carries no gid is not evidence of absence either.
    throw new RpcError(t('errBadRpcResponse'));
  }

  /**
   * The batch form of `findAddedGid()`: which of these gids aria2 knows about.
   *
   * One `system.multicall` of `tellStatus` calls, so reconciling a whole pasted
   * list costs a single request. A gid that faulted (absent) is simply not in the
   * returned Set, and a transport failure propagates so the caller can keep the
   * outcome "unknown" instead of reading it as "nothing landed".
   */
  async findAddedGids(gids, signal = null) {
    const list = Array.isArray(gids) ? gids.filter((gid) => typeof gid === 'string' && gid) : [];
    const found = new Set();
    if (!list.length) return found;
    const calls = list.map((gid) => ({
      methodName: 'aria2.tellStatus',
      params: this._withToken([gid, ['gid', 'status']])
    }));
    const results = await this.call('system.multicall', [calls], signal);
    // One row per sub-call is the contract. A reply with fewer rows says nothing
    // about the gids that are missing, and reading them as "did not land" would
    // make `addUriList` keep those links in the input box and invite a duplicate.
    if (!Array.isArray(results) || results.length !== calls.length) {
      throw new RpcError(t('errBadRpcResponse'));
    }
    for (let i = 0; i < list.length; i++) {
      const row = results[i];
      // `[result]` on success, a bare error struct when the gid is unknown.
      if (!Array.isArray(row) || !row[0] || typeof row[0] !== 'object') continue;
      if (row[0].code !== undefined || row[0].message) continue;
      // A result that does not echo the gid proves nothing: counting it as landed
      // would make `addUriList` drop the link from the input box and report
      // "added" for a download that may not exist. Missing it only costs a
      // duplicate the user can see and delete.
      if (typeof row[0].gid === 'string' && row[0].gid) found.add(row[0].gid);
    }
    return found;
  }
}
