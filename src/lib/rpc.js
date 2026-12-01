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
  //   * `uploadSpeed` is the fallback for a seeder that is momentarily idle
  //     (no peers), where the flag is set but the rate is 0.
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

// `files` is fetched separately, and only for the tasks that actually need it.
const FILE_KEYS = Object.freeze(['files', 'bittorrent']);

// `ensureResumed()` polls tellStatus in a tight loop, so the key list is shared
// instead of being rebuilt on every poll.
const TASK_STATUS_KEYS = Object.freeze(['status']);

class RpcError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RpcError';
    this.isFormatted = true;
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
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(1000, Math.round(n));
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

function toRpcError(err) {
  if (err?.isFormatted) return err;
  if (err?.name === 'AbortError') return new RpcError(t('errTimeout'));
  if (err instanceof SyntaxError) return new RpcError(t('errBadRpcResponse'));
  const msg = typeof err === 'string' ? err : (err?.message || t('errUnknown'));
  if (/failed to fetch|networkerror|load failed/i.test(msg)) return new RpcError(t('errNetwork'));
  if (/unauthorized/i.test(msg)) return new RpcError(t('errUnauthorized'));
  return new RpcError(msg);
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
  }

  _withToken(params = []) {
    return this.secret ? [`token:${this.secret}`, ...params] : params;
  }

  async call(method, params = [], signal = null) {
    if (!this._isValidUrl) {
      throw new RpcError(t('errInvalidRpcUrl'));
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
        try {
          const errJson = await res.json();
          if (errJson?.error) {
            detail = formatRpcErrorDetail(errJson.error, detail);
          }
        } catch {}
        throw toRpcError(detail);
      }

      const json = await res.json();
      if (!json || typeof json !== 'object') {
        throw new RpcError(t('errBadRpcResponse'));
      }
      if (json.error) {
        throw toRpcError(formatRpcErrorDetail(json.error));
      }
      if (!Object.hasOwn(json, 'result')) {
        throw new RpcError(t('errBadRpcResponse'));
      }
      return json.result;
    } catch (err) {
      if (err?.name === 'AbortError' && !timedOut && signal?.aborted) {
        throw err;
      }
      throw toRpcError(err);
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
    const calls = [
      { methodName: 'aria2.getGlobalStat', params: this._withToken([]) },
      { methodName: 'aria2.tellActive', params: this._withToken([TASK_KEYS]) },
      // Negative offset = "the last N", newest first. This matters for the
      // waiting list too, not just the stopped one: a *positive* offset counts
      // from the front of the queue (the manual: `tellWaiting(0, 1)` returns the
      // first entry, i.e. the next one to run). With 30 items queued, `0..20`
      // would show the twenty oldest and the download the user just added would
      // never appear in the popup at all — only the "N more" footer would move.
      { methodName: 'aria2.tellWaiting', params: this._withToken([-1, waitingLimit, TASK_KEYS]) },
      // ...and ALSO the head of the queue. The manual: "If the download was
      // active, the download is placed in the front of waiting queue" — so pausing
      // a task moves it to index 0, which the tail window above excludes as soon
      // as the queue is longer than one page. The card would vanish instead of
      // turning "Paused", taking its Resume/Delete with it. Two windows cover both
      // ends; the popup dedupes by gid.
      { methodName: 'aria2.tellWaiting', params: this._withToken([0, waitingLimit, TASK_KEYS]) },
      // aria2 stores results oldest-first; a negative offset returns the newest
      // N in newest-first order.
      { methodName: 'aria2.tellStopped', params: this._withToken([-1, stoppedLimit, TASK_KEYS]) }
    ];
    const results = await this.call('system.multicall', [calls], signal);

    if (!Array.isArray(results) || results.length < 5) {
      throw new RpcError(t('errBadRpcResponse'));
    }

    for (const item of results) {
      if (item && !Array.isArray(item) && (item.code !== undefined || item.message)) {
        throw toRpcError(formatRpcErrorDetail(item));
      }
    }

    const stat = results[0]?.[0];
    const tail = Array.isArray(results[2]?.[0]) ? results[2][0] : [];
    const head = Array.isArray(results[3]?.[0]) ? results[3][0] : [];
    // Queue head first (it holds the next-to-run and every just-paused task),
    // then the tail window, deduped so an overlap is only listed once.
    const waiting = [];
    const seen = new Set();
    for (const row of [...head, ...tail]) {
      const gid = typeof row?.gid === 'string' ? row.gid : null;
      if (!gid || seen.has(gid)) continue;
      seen.add(gid);
      waiting.push(row);
    }
    return {
      stat: stat && typeof stat === 'object' ? stat : {},
      active: Array.isArray(results[1]?.[0]) ? results[1][0] : [],
      waiting,
      stopped: Array.isArray(results[4]?.[0]) ? results[4][0] : []
    };
  }

  /**
   * Add ONE download. `uris` is a list of mirrors of the *same* resource — the
   * manual is explicit: "uris is an array of HTTP/FTP/SFTP/BitTorrent URIs
   * (strings) pointing to the same resource. If you mix URIs pointing to
   * different resources, then the download may fail or be corrupted without
   * aria2 complaining."
   *
   * For several independent downloads use `addUriList()`.
   */
  addUri(uris, options = {}) {
    return this.call('aria2.addUri', [Array.isArray(uris) ? uris : [uris], options]);
  }

  /**
   * Add several *independent* downloads, one `aria2.addUri` each, batched into a
   * single `system.multicall` request.
   *
   * Passing them all in one `uris` array would declare them as mirrors of one
   * resource — aria2 would download a single file (and may silently corrupt or
   * fail it). Each link therefore gets its own sub-call.
   *
   * Returns the gids that were accepted, in input order; a rejected link is
   * simply absent (its sub-call carries an error struct).
   */
  async addUriList(uris, options = {}) {
    const list = Array.isArray(uris) ? uris.filter((uri) => typeof uri === 'string' && uri) : [];
    if (!list.length) return [];
    if (list.length === 1) {
      const gid = await this.addUri(list[0], options);
      return [gid];
    }
    const calls = list.map((uri) => ({
      methodName: 'aria2.addUri',
      params: this._withToken([[uri], options])
    }));
    const results = await this.call('system.multicall', [calls]);
    const gids = [];
    if (Array.isArray(results)) {
      for (const row of results) {
        // `[result]` on success; a bare error struct (or anything else) on
        // failure, which must not be mistaken for a gid.
        if (Array.isArray(row) && typeof row[0] === 'string' && row[0]) gids.push(row[0]);
      }
    }
    return gids;
  }

  /** `torrent` is the raw .torrent file, base64-encoded. */
  addTorrent(torrent, uris = [], options = {}) {
    return this.call('aria2.addTorrent', [torrent, Array.isArray(uris) ? uris : [], options]);
  }

  getOption(gid, signal = null) { return this.call('aria2.getOption', [gid], signal); }
  getStatus(gid, signal = null) { return this.call('aria2.tellStatus', [gid, TASK_STATUS_KEYS], signal); }
  changeOption(gid, options, signal = null) { return this.call('aria2.changeOption', [gid, options], signal); }
  pause(gid) { return this.call('aria2.pause', [gid]); }
  pauseAll() { return this.call('aria2.pauseAll', []); }
  unpauseAll() { return this.call('aria2.unpauseAll', []); }
  unpause(gid, signal = null) { return this.call('aria2.unpause', [gid], signal); }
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
      // A per-call fault (the gid vanished between the poll and this request) is
      // not worth surfacing: the card just keeps whatever it already had.
      if (!Array.isArray(row) || !row[0] || typeof row[0] !== 'object') continue;
      // A failed sub-call comes back as a bare error struct instead of a
      // `[result]` pair. Caching that would poison the name cache with an object
      // that has no `files` at all, and the card would never be retried.
      if (!Array.isArray(row[0]) && (row[0].code !== undefined || row[0].message)) continue;
      out.set(list[i], row[0]);
    }
    return out;
  }

  /** All stopped records (newest first), for actions that must not be limited
   *  to the page currently on screen. Only gid/status are requested. */
  async listStopped(limit = 1000, signal = null) {
    const rows = await this.call('aria2.tellStopped', [-1, clampCount(limit, 1000), ['gid', 'status']], signal);
    return Array.isArray(rows) ? rows : [];
  }

  /**
   * Remove several stopped records in a single request. Individual failures are
   * ignored: a record that vanished between the poll and the click is not an
   * error worth surfacing.
   */
  async removeResults(gids) {
    const list = Array.isArray(gids) ? gids.filter((gid) => typeof gid === 'string' && gid) : [];
    if (!list.length) return [];
    const calls = list.map((gid) => ({
      methodName: 'aria2.removeDownloadResult',
      params: this._withToken([gid])
    }));
    const results = await this.call('system.multicall', [calls]);
    return Array.isArray(results) ? results : [];
  }
}
