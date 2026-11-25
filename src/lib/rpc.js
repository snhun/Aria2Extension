import { isHttpUrl } from './ext.js';
import { t } from './i18n.js';

const TASK_KEYS = [
  'gid',
  'status',
  'totalLength',
  'completedLength',
  'downloadSpeed',
  'files',
  'bittorrent'
];

class RpcError extends Error {
  constructor(message) {
    super(message);
    this.isFormatted = true;
  }
}

function formatRpcError(err) {
  if (err?.isFormatted) return err.message;
  if (err?.name === 'AbortError') return t('errTimeout');
  if (err instanceof SyntaxError) return t('errBadRpcResponse');
  const msg = typeof err === 'string' ? err : (err?.message || t('errUnknown'));
  if (/failed to fetch|networkerror|load failed/i.test(msg)) return t('errNetwork');
  if (/unauthorized/i.test(msg)) return t('errUnauthorized');
  return msg;
}

export class Aria2RPC {
  constructor(url, secret = '', timeoutMs = 3500) {
    this.url = typeof url === 'string' ? url.trim() : '';
    this.secret = typeof secret === 'string' ? secret.trim() : '';
    this.timeoutMs = timeoutMs;
    this._reqSeq = 0;
    this._dashCacheKey = '';
    this._dashCalls = null;
  }

  _withToken(params = []) {
    return this.secret ? [`token:${this.secret}`, ...params] : params;
  }

  async call(method, params = [], signal = null) {
    if (!isHttpUrl(this.url)) {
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
      const payload = {
        jsonrpc: '2.0',
        id: String(++this._reqSeq),
        method,
        params: method === 'system.multicall' ? params : this._withToken(params)
      };

      const res = await fetch(this.url, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!res.ok) {
        let detail = res.status === 401 ? 'Unauthorized' : `HTTP ${res.status}`;
        try {
          const errJson = await res.json();
          if (errJson?.error?.message) {
            detail = errJson.error.message;
          } else if (errJson?.error?.code !== undefined) {
            detail = t('errCode', String(errJson.error.code));
          }
        } catch {}
        throw new RpcError(formatRpcError(detail));
      }

      const json = await res.json();
      if (!json || typeof json !== 'object') {
        throw new RpcError(t('errBadRpcResponse'));
      }
      if (json.error) {
        throw new RpcError(formatRpcError(json.error.message || t('errCode', String(json.error.code))));
      }
      return json.result;
    } catch (err) {
      if (err?.name === 'AbortError' && !timedOut && signal?.aborted) {
        throw err;
      }
      throw err?.isFormatted ? err : new RpcError(formatRpcError(err));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  getVersion(signal = null) {
    return this.call('aria2.getVersion', [], signal);
  }

  async fetchDashboard(maxWaiting = 20, maxStopped = 30, signal = null) {
    const cacheKey = `${maxWaiting}:${maxStopped}`;
    if (this._dashCacheKey !== cacheKey || !this._dashCalls) {
      this._dashCacheKey = cacheKey;
      this._dashCalls = [
        { methodName: 'aria2.getGlobalStat', params: this._withToken([]) },
        { methodName: 'aria2.tellActive', params: this._withToken([TASK_KEYS]) },
        { methodName: 'aria2.tellWaiting', params: this._withToken([0, maxWaiting, TASK_KEYS]) },
        { methodName: 'aria2.tellStopped', params: this._withToken([0, maxStopped, TASK_KEYS]) }
      ];
    }
    const results = await this.call('system.multicall', [this._dashCalls], signal);

    if (!Array.isArray(results) || results.length < 4) {
      throw new RpcError(t('errBadRpcResponse'));
    }

    for (const item of results) {
      if (item && !Array.isArray(item) && (item.code !== undefined || item.message)) {
        throw new RpcError(formatRpcError(item.message || t('errCode', String(item.code))));
      }
    }

    const stat = results[0]?.[0];
    return {
      stat: stat && typeof stat === 'object' ? stat : {},
      active: Array.isArray(results[1]?.[0]) ? results[1][0] : [],
      waiting: Array.isArray(results[2]?.[0]) ? results[2][0] : [],
      stopped: Array.isArray(results[3]?.[0]) ? results[3][0] : []
    };
  }

  addUri(uris, options = {}) {
    return this.call('aria2.addUri', [Array.isArray(uris) ? uris : [uris], options]);
  }

  getOption(gid, signal = null) { return this.call('aria2.getOption', [gid], signal); }
  changeOption(gid, options) { return this.call('aria2.changeOption', [gid, options]); }
  pause(gid) { return this.call('aria2.pause', [gid]); }
  forcePause(gid) { return this.call('aria2.forcePause', [gid]); }
  unpause(gid) { return this.call('aria2.unpause', [gid]); }
  remove(gid) { return this.call('aria2.forceRemove', [gid]); }
  removeResult(gid) { return this.call('aria2.removeDownloadResult', [gid]); }
  purgeDownloadResult() { return this.call('aria2.purgeDownloadResult', []); }
}
