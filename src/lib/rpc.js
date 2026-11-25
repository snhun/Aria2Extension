import { t } from './i18n.js';

// 仅请求单任务卡片实际渲染所需字段，移除冗余的 uploadSpeed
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
    this.url = (url || '').trim();
    this.secret = (secret || '').trim();
    this.timeoutMs = timeoutMs;
    this._reqSeq = 0;
  }

  _withToken(params = []) {
    return this.secret ? [`token:${this.secret}`, ...params] : params;
  }

  async call(method, params = []) {
    if (!/^https?:\/\//i.test(this.url)) {
      throw new RpcError(t('errInvalidRpcUrl'));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const payload = {
        jsonrpc: '2.0',
        id: `${Date.now().toString(36)}-${++this._reqSeq}`,
        method,
        params: method === 'system.multicall' ? params : this._withToken(params)
      };

      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
          const errJson = await res.json();
          if (errJson?.error?.message) detail = errJson.error.message;
        } catch {}
        throw new RpcError(formatRpcError(detail));
      }

      const json = await res.json();
      if (json.error) {
        throw new RpcError(formatRpcError(json.error.message || t('errCode', String(json.error.code))));
      }
      return json.result;
    } catch (err) {
      throw err?.isFormatted ? err : new RpcError(formatRpcError(err));
    } finally {
      clearTimeout(timer);
    }
  }

  getVersion() {
    return this.call('aria2.getVersion', []);
  }

  async fetchDashboard(maxWaiting = 20, maxStopped = 30) {
    const calls = [
      { methodName: 'aria2.getGlobalStat', params: this._withToken([]) },
      { methodName: 'aria2.tellActive', params: this._withToken([TASK_KEYS]) },
      { methodName: 'aria2.tellWaiting', params: this._withToken([0, maxWaiting, TASK_KEYS]) },
      { methodName: 'aria2.tellStopped', params: this._withToken([0, maxStopped, TASK_KEYS]) }
    ];
    const results = await this.call('system.multicall', [calls]);

    if (!Array.isArray(results)) {
      throw new RpcError(t('errBadRpcResponse'));
    }

    for (const item of results) {
      if (item && !Array.isArray(item) && (item.code !== undefined || item.message)) {
        throw new RpcError(formatRpcError(item.message || t('errCode', String(item.code))));
      }
    }

    return {
      stat: results[0]?.[0] || {},
      active: results[1]?.[0] || [],
      waiting: results[2]?.[0] || [],
      stopped: results[3]?.[0] || []
    };
  }

  addUri(uris, options = {}) {
    return this.call('aria2.addUri', [Array.isArray(uris) ? uris : [uris], options]);
  }

  getOption(gid) { return this.call('aria2.getOption', [gid]); }
  changeOption(gid, options) { return this.call('aria2.changeOption', [gid, options]); }
  pause(gid) { return this.call('aria2.pause', [gid]); }
  unpause(gid) { return this.call('aria2.unpause', [gid]); }
  remove(gid) { return this.call('aria2.forceRemove', [gid]); }
  removeResult(gid) { return this.call('aria2.removeDownloadResult', [gid]); }
  purgeDownloadResult() { return this.call('aria2.purgeDownloadResult', []); }
}
