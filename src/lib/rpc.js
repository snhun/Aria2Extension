/**
 * Aria2 JSON-RPC 2.0 协议客户端。
 *
 * 【第一性原理】网络请求存在三种本质不同的结局，绝不能混为一谈：
 * 1. `isUnsent`（未发出）：本地 URL 非法或调用前已取消——服务端必然未受影响。
 * 2. `isRefusal`（明确拒绝）：Aria2 返回了 JSON-RPC error 或 401——服务端确认未创建任务。
 * 3. 未知结局（超时 / 断连 / 非法响应体）：请求已在路上，服务端**可能已经建好任务**。
 *    对于“添加下载”类非幂等操作，必须预先指定客户端 16 位十六进制 `gid`，并在遇到
 *    未知结局时用 `tellStatus(gid)` 做确定性对账（Reconciliation），从而实现
 *    “零丢失、零重复”。
 */
import { parseHttpUrl, safeDecodeURIComponent } from './ext.js';
import { t } from './i18n.js';

const TASK_KEYS = Object.freeze([
  'gid',
  'status',
  'totalLength',
  'completedLength',
  'downloadSpeed',
  'uploadSpeed',
  'seeder',
  'dir',
  'bittorrent',
  'errorCode',
  'errorMessage'
]);

const ACTIVE_KEYS = Object.freeze(TASK_KEYS.filter((k) => k !== 'dir' && k !== 'errorCode' && k !== 'errorMessage'));
const WAITING_KEYS = Object.freeze(ACTIVE_KEYS.filter((k) => k !== 'uploadSpeed' && k !== 'seeder'));
const STOPPED_KEYS = Object.freeze(TASK_KEYS.filter((k) => k !== 'downloadSpeed' && k !== 'uploadSpeed' && k !== 'seeder'));
const FILE_KEYS = Object.freeze(['files']);
const TASK_STATUS_KEYS = Object.freeze(['status']);
const GID_STATUS_KEYS = Object.freeze(['gid', 'status']);

const NETWORK_ERR_RE = /failed to fetch|networkerror|load failed/i;
const UNAUTHORIZED_RE = /unauthorized/i;
const NOT_FOUND_RE = /not found|no such download/i;
const REMOVED_ERR_RE = /could not remove download result|no such download/i;
const UTF8_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;

class RpcError extends Error {
  constructor(message, { isTimeout = false, isRefusal = false, isUnsent = false } = {}) {
    super(message);
    this.name = 'RpcError';
    this.isFormatted = true;
    this.isTimeout = isTimeout;
    this.isRefusal = isRefusal;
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
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(1000, n);
}

function normalizeBatchArgs(gids, batchSize, fallback) {
  const list = Array.isArray(gids) ? gids.filter((gid) => typeof gid === 'string' && gid) : [];
  const size = Math.max(1, Math.round(Number(batchSize)) || fallback);
  return { list, size };
}

/** 生成符合 Aria2 规范的 16 位小写十六进制 GID（64 bit）。 */
function makeClientGid() {
  const bytes = new Uint8Array(8);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function toBase64Utf8(text) {
  const bytes = (UTF8_ENCODER ?? new TextEncoder()).encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** 剥离 URL 中的 Basic Auth 凭据并转为 `Authorization: Basic ...` 请求头。 */
function splitEndpointCredentials(rawUrl) {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return { valid: false, endpoint: rawUrl, authHeader: '' };

  const user = safeDecodeURIComponent(parsed.username);
  const pass = safeDecodeURIComponent(parsed.password);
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

/** 将任意异常翻译为带语义标记（isTimeout / isRefusal）的 `RpcError`。 */
function toRpcError(err, { timedOut = false, refusal = false } = {}) {
  if (err?.isFormatted) return err;
  if (err?.name === 'AbortError') return new RpcError(t('errTimeout'), { isTimeout: timedOut });
  if (err instanceof SyntaxError) return new RpcError(t('errBadRpcResponse'));
  const msg = typeof err === 'string' ? err : (err?.message || t('errUnknown'));
  if (NETWORK_ERR_RE.test(msg)) {
    return new RpcError(refusal ? msg : t('errNetwork'), { isRefusal: refusal });
  }
  if (UNAUTHORIZED_RE.test(msg)) return new RpcError(t('errUnauthorized'), { isRefusal: true });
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
    this._lastNumWaiting = Infinity;
    // 预构建静态请求头与轮询固定子调用，减少每 1.5s 轮询的重复对象分配。
    this._headers = Object.freeze(
      this._authHeader
        ? { 'Content-Type': 'application/json', Authorization: this._authHeader }
        : { 'Content-Type': 'application/json' }
    );
    this._statCall = Object.freeze({ methodName: 'aria2.getGlobalStat', params: this._withToken([]) });
    this._activeCall = Object.freeze({ methodName: 'aria2.tellActive', params: this._withToken([ACTIVE_KEYS]) });
    const defaultStopped = Object.freeze({ methodName: 'aria2.tellStopped', params: this._withToken([-1, 20, STOPPED_KEYS]) });
    this._defaultSingleCalls = Object.freeze([
      this._statCall,
      this._activeCall,
      Object.freeze({ methodName: 'aria2.tellWaiting', params: this._withToken([0, 40, WAITING_KEYS]) }),
      defaultStopped
    ]);
    this._defaultDualCalls = Object.freeze([
      this._statCall,
      this._activeCall,
      Object.freeze({ methodName: 'aria2.tellWaiting', params: this._withToken([-1, 20, WAITING_KEYS]) }),
      Object.freeze({ methodName: 'aria2.tellWaiting', params: this._withToken([0, 20, WAITING_KEYS]) }),
      defaultStopped
    ]);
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

      const res = await fetch(this._endpoint, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'omit',
        headers: this._headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!res.ok) {
        let detail = res.status === 401 ? 'Unauthorized' : `HTTP ${res.status}`;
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

  /** 单次 `system.multicall` 拉取仪表盘快照（自适应单/双窗查询等待队列）。 */
  async fetchDashboard(maxWaiting = 20, maxStopped = 20, signal = null) {
    const waitingLimit = clampCount(maxWaiting, 20);
    const stoppedLimit = clampCount(maxStopped, 20);
    const singleWaitingWindow = this._lastNumWaiting <= waitingLimit * 2 - 4;
    let calls;
    if (waitingLimit === 20 && stoppedLimit === 20) {
      calls = singleWaitingWindow ? this._defaultSingleCalls : this._defaultDualCalls;
    } else {
      calls = [this._statCall, this._activeCall];
      if (singleWaitingWindow) {
        calls.push({ methodName: 'aria2.tellWaiting', params: this._withToken([0, waitingLimit * 2, WAITING_KEYS]) });
      } else {
        calls.push({ methodName: 'aria2.tellWaiting', params: this._withToken([-1, waitingLimit, WAITING_KEYS]) });
        calls.push({ methodName: 'aria2.tellWaiting', params: this._withToken([0, waitingLimit, WAITING_KEYS]) });
      }
      calls.push({ methodName: 'aria2.tellStopped', params: this._withToken([-1, stoppedLimit, STOPPED_KEYS]) });
    }
    const results = await this.call('system.multicall', [calls], signal);

    if (!Array.isArray(results) || results.length !== calls.length) {
      throw new RpcError(t('errBadRpcResponse'));
    }

    for (let i = 0; i < results.length; i++) {
      const item = results[i];
      if (item && !Array.isArray(item) && (item.code !== undefined || item.message)) {
        throw toRpcError(formatRpcErrorDetail(item), { refusal: true });
      }
    }

    const stat = results[0]?.[0];
    const rawWaiting = Number(stat?.numWaiting);
    this._lastNumWaiting = Number.isFinite(rawWaiting) && rawWaiting >= 0 ? rawWaiting : Infinity;
    let waiting = [];
    if (singleWaitingWindow) {
      waiting = Array.isArray(results[2]?.[0]) ? results[2][0] : [];
    } else {
      const tail = Array.isArray(results[2]?.[0]) ? results[2][0] : [];
      const head = Array.isArray(results[3]?.[0]) ? results[3][0] : [];
      if (head.length || tail.length) {
        const seen = new Set();
        for (let i = 0; i < head.length; i++) {
          const row = head[i];
          const gid = typeof row?.gid === 'string' ? row.gid : null;
          if (!gid || seen.has(gid)) continue;
          seen.add(gid);
          waiting.push(row);
        }
        // 负偏移返回逆序，倒序遍历即可还原队列正序且零数组拷贝。
        for (let i = tail.length - 1; i >= 0; i--) {
          const row = tail[i];
          const gid = typeof row?.gid === 'string' ? row.gid : null;
          if (!gid || seen.has(gid)) continue;
          seen.add(gid);
          waiting.push(row);
        }
      }
    }
    return {
      stat: stat && typeof stat === 'object' ? stat : {},
      active: Array.isArray(results[1]?.[0]) ? results[1][0] : [],
      waiting,
      stopped: Array.isArray(results[calls.length - 1]?.[0]) ? results[calls.length - 1][0] : []
    };
  }

  /** 统一的客户端预设 GID 提交与丢包对账原语（供 addUri / addTorrent 共用）。 */
  async _addWithReconcile(method, buildParams, signal = null) {
    const wantedGid = makeClientGid();
    try {
      const gid = await this.call(method, buildParams(wantedGid), signal);
      if (typeof gid === 'string' && gid) return gid;
      throw new RpcError(t('errBadRpcResponse'));
    } catch (err) {
      if (err?.isRefusal || err?.isUnsent || signal?.aborted) throw err;
      const found = await this.findAddedGid(wantedGid, signal).catch(() => '');
      if (!found) throw err;
      return found;
    }
  }

  /** 添加单个下载任务（支持客户端预设 GID 丢包对账）。 */
  addUri(uris, options = {}, signal = null) {
    return this._addWithReconcile(
      'aria2.addUri',
      (gid) => [Array.isArray(uris) ? uris : [uris], { ...options, gid }],
      signal
    );
  }

  /** 批量添加多个独立下载链接（单次 `system.multicall` + 丢包对账）。 */
  async addUriList(uris, options = {}, signal = null) {
    const list = Array.isArray(uris) ? uris.filter((uri) => typeof uri === 'string' && uri) : [];
    if (!list.length) return { gids: [], failures: [] };
    if (list.length === 1) {
      const gid = await this.addUri(list[0], options, signal);
      return { gids: [gid], failures: [] };
    }
    const wanted = list.map(() => makeClientGid());
    const calls = list.map((uri, i) => ({
      methodName: 'aria2.addUri',
      params: this._withToken([[uri], { ...options, gid: wanted[i] }])
    }));
    let results;
    let lostReplyDetail = '';
    try {
      results = await this.call('system.multicall', [calls], signal);
      if (!Array.isArray(results) || results.length !== calls.length) {
        throw new RpcError(t('errBadRpcResponse'));
      }
    } catch (err) {
      if (err?.isRefusal || err?.isUnsent || signal?.aborted) throw err;
      const landed = await this.findAddedGids(wanted, signal).catch(() => null);
      if (!landed || !landed.size) throw err;
      lostReplyDetail = err.message || t('errTimeout');
      results = list.map((_, i) => (landed.has(wanted[i]) ? [wanted[i]] : undefined));
    }
    const gids = [];
    const failures = [];
    for (let i = 0; i < list.length; i++) {
      const row = Array.isArray(results) ? results[i] : undefined;
      if (Array.isArray(row) && typeof row[0] === 'string' && row[0]) {
        gids.push(row[0]);
        continue;
      }
      failures.push({
        uri: list[i],
        error: (row?.[0] ?? row)
          ? formatRpcErrorDetail(row?.[0] ?? row)
          : (lostReplyDetail || t('errUnknown'))
      });
    }
    return { gids, failures };
  }

  /** 上传 base64 编码的 `.torrent` 文件，同样支持预设 GID 丢包对账。 */
  addTorrent(torrent, uris = [], options = {}, signal = null) {
    return this._addWithReconcile(
      'aria2.addTorrent',
      (gid) => [torrent, Array.isArray(uris) ? uris : [], { ...options, gid }],
      signal
    );
  }

  getOption(gid, signal = null) { return this.call('aria2.getOption', [gid], signal); }
  getGlobalOption(signal = null) { return this.call('aria2.getGlobalOption', [], signal); }
  getStatus(gid, signal = null) { return this.call('aria2.tellStatus', [gid, TASK_STATUS_KEYS], signal); }
  changeOption(gid, options, signal = null) { return this.call('aria2.changeOption', [gid, options], signal); }
  changeGlobalOption(options, signal = null) { return this.call('aria2.changeGlobalOption', [options], signal); }
  pause(gid, signal = null) { return this.call('aria2.pause', [gid], signal); }
  pauseAll(signal = null) { return this.call('aria2.pauseAll', [], signal); }
  unpauseAll(signal = null) { return this.call('aria2.unpauseAll', [], signal); }
  unpause(gid, signal = null) { return this.call('aria2.unpause', [gid], signal); }
  remove(gid, signal = null) { return this.call('aria2.forceRemove', [gid], signal); }
  removeResult(gid, signal = null) { return this.call('aria2.removeDownloadResult', [gid], signal); }

  /** 按需批量拉取指定 `gid` 的 `files` 数组。 */
  async fetchFileDetails(gids, signal = null) {
    const list = Array.isArray(gids) ? gids.filter((gid) => typeof gid === 'string' && gid) : [];
    if (!list.length) return new Map();
    const calls = list.map((gid) => ({
      methodName: 'aria2.tellStatus',
      params: this._withToken([gid, FILE_KEYS])
    }));
    const results = await this.call('system.multicall', [calls], signal);
    const out = new Map();
    if (!Array.isArray(results)) return out;
    for (let i = 0; i < list.length; i++) {
      const row = results[i];
      if (!Array.isArray(row) || !row[0] || typeof row[0] !== 'object') continue;
      out.set(list[i], row[0]);
    }
    return out;
  }

  /** 分页拉取全部已停止记录（硬上限 20 页防死循环，触顶返回 `truncated: true`）。 */
  async listAllStopped(signal = null) {
    const PAGE = 1000;
    const MAX_PAGES = 20;
    const out = [];
    let truncated = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await this.call('aria2.tellStopped', [page * PAGE, PAGE, GID_STATUS_KEYS], signal);
      if (!Array.isArray(rows) || !rows.length) break;
      out.push(...rows);
      if (rows.length < PAGE) break;
      if (page === MAX_PAGES - 1) truncated = true;
    }
    return { rows: out, truncated };
  }

  /** 拉取全部未结束任务（首屏合并 tellActive + tellWaiting 为单次 multicall，按 gid 去重并受 20 页上限保护）。 */
  async listAllLiveTasks(signal = null) {
    const PAGE = 1000;
    const MAX_PAGES = 20;
    const out = [];
    const seen = new Set();
    const pushRows = (rows) => {
      if (!Array.isArray(rows)) return;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const gid = typeof row?.gid === 'string' ? row.gid : '';
        if (!gid || seen.has(gid)) continue;
        seen.add(gid);
        out.push({ gid, status: typeof row.status === 'string' ? row.status : '' });
      }
    };

    const initialCalls = [
      { methodName: 'aria2.tellActive', params: this._withToken([GID_STATUS_KEYS]) },
      { methodName: 'aria2.tellWaiting', params: this._withToken([0, PAGE, GID_STATUS_KEYS]) }
    ];
    const results = await this.call('system.multicall', [initialCalls], signal);
    if (!Array.isArray(results) || results.length !== initialCalls.length) {
      throw new RpcError(t('errBadRpcResponse'));
    }
    for (let i = 0; i < results.length; i++) {
      const item = results[i];
      if (item && !Array.isArray(item) && (item.code !== undefined || item.message)) {
        throw toRpcError(formatRpcErrorDetail(item), { refusal: true });
      }
    }

    pushRows(results[0]?.[0]);
    const firstWaiting = Array.isArray(results[1]?.[0]) ? results[1][0] : [];
    pushRows(firstWaiting);

    let truncated = false;
    if (firstWaiting.length >= PAGE) {
      for (let page = 1; page < MAX_PAGES; page++) {
        const rows = await this.call('aria2.tellWaiting', [page * PAGE, PAGE, GID_STATUS_KEYS], signal);
        if (!Array.isArray(rows) || !rows.length) break;
        pushRows(rows);
        if (rows.length < PAGE) break;
        if (page === MAX_PAGES - 1) truncated = true;
      }
    }
    return { rows: out, truncated };
  }

  /** 分批读取多个任务的当前选项（`aria2.getOption`），单批失败时降级跳过而非中断整次操作。 */
  async getOptions(gids, { batchSize = 200, signal = null } = {}) {
    const { list, size } = normalizeBatchArgs(gids, batchSize, 200);
    const out = new Map();
    for (let i = 0; i < list.length; i += size) {
      if (signal?.aborted) break;
      const batch = list.slice(i, i + size);
      const calls = batch.map((gid) => ({
        methodName: 'aria2.getOption',
        params: this._withToken([gid])
      }));
      let results;
      try {
        results = await this.call('system.multicall', [calls], signal);
      } catch {
        if (signal?.aborted) break;
        continue;
      }
      if (!Array.isArray(results)) continue;
      for (let k = 0; k < batch.length; k++) {
        const row = results[k];
        if (Array.isArray(row) && row[0] && typeof row[0] === 'object') {
          out.set(batch[k], row[0]);
        }
      }
    }
    return out;
  }

  /** 分批修改多个任务的运行时选项（`aria2.changeOption`），区分明确拒绝与丢包未确认。 */
  async changeOptions(gids, options, { batchSize = 100, signal = null } = {}) {
    const { list, size } = normalizeBatchArgs(gids, batchSize, 100);
    let updated = 0;
    let failed = 0;
    let unconfirmed = false;
    const affectedGids = [];
    for (let i = 0; i < list.length; i += size) {
      if (signal?.aborted) {
        unconfirmed = true;
        break;
      }
      const batch = list.slice(i, i + size);
      const calls = batch.map((gid) => ({
        methodName: 'aria2.changeOption',
        params: this._withToken([gid, options])
      }));
      let results;
      try {
        results = await this.call('system.multicall', [calls], signal);
      } catch (err) {
        if (err?.isRefusal || err?.isUnsent) {
          failed += batch.length;
        } else {
          unconfirmed = true;
          affectedGids.push(...batch);
        }
        if (signal?.aborted) break;
        continue;
      }
      if (!Array.isArray(results)) {
        unconfirmed = true;
        affectedGids.push(...batch);
        continue;
      }
      for (let k = 0; k < batch.length; k++) {
        const row = results[k];
        if (Array.isArray(row)) {
          updated++;
          affectedGids.push(batch[k]);
        } else if (row && typeof row === 'object' && (row.code !== undefined || row.message)) {
          failed++;
        } else {
          unconfirmed = true;
          affectedGids.push(batch[k]);
        }
      }
    }
    return { updated, failed, unconfirmed, affectedGids };
  }

  /** 分批查询多个任务的实时状态（`gid -> status`）。 */
  async getStatuses(gids, { batchSize = 200, signal = null } = {}) {
    const { list, size } = normalizeBatchArgs(gids, batchSize, 200);
    const out = new Map();
    for (let i = 0; i < list.length; i += size) {
      if (signal?.aborted) break;
      const batch = list.slice(i, i + size);
      const calls = batch.map((gid) => ({
        methodName: 'aria2.tellStatus',
        params: this._withToken([gid, TASK_STATUS_KEYS])
      }));
      let results;
      try {
        results = await this.call('system.multicall', [calls], signal);
      } catch {
        if (signal?.aborted) break;
        continue;
      }
      if (!Array.isArray(results)) continue;
      for (let k = 0; k < batch.length; k++) {
        const row = results[k];
        if (Array.isArray(row) && row[0] && typeof row[0].status === 'string') {
          out.set(batch[k], row[0].status);
        }
      }
    }
    return out;
  }

  /** 分批恢复多个被意外卡在 paused 的任务（`aria2.unpause`）。 */
  async unpauseMany(gids, { batchSize = 100, signal = null } = {}) {
    const { list, size } = normalizeBatchArgs(gids, batchSize, 100);
    let resumed = 0;
    let failed = 0;
    for (let i = 0; i < list.length; i += size) {
      if (signal?.aborted) {
        failed += list.length - i;
        break;
      }
      const batch = list.slice(i, i + size);
      const calls = batch.map((gid) => ({
        methodName: 'aria2.unpause',
        params: this._withToken([gid])
      }));
      let results;
      try {
        results = await this.call('system.multicall', [calls], signal);
      } catch {
        if (signal?.aborted) {
          failed += list.length - i;
          break;
        }
        failed += batch.length;
        continue;
      }
      for (let k = 0; k < batch.length; k++) {
        if (Array.isArray(results) && Array.isArray(results[k])) resumed++;
        else failed++;
      }
    }
    return { resumed, failed };
  }

  /** 分批删除多条 stopped 记录，返回真实统计 `{ removed, failed }`。 */
  async removeResults(gids, { batchSize = 500, signal = null } = {}) {
    const { list, size } = normalizeBatchArgs(gids, batchSize, 500);
    let removed = 0;
    let failed = 0;
    for (let i = 0; i < list.length; i += size) {
      if (signal?.aborted) {
        failed += list.length - i;
        break;
      }
      const batch = list.slice(i, i + size);
      const calls = batch.map((gid) => ({
        methodName: 'aria2.removeDownloadResult',
        params: this._withToken([gid])
      }));
      let results;
      try {
        results = await this.call('system.multicall', [calls], signal);
      } catch {
        if (signal?.aborted) {
          failed += list.length - i;
          break;
        }
        failed += batch.length;
        continue;
      }
      for (let k = 0; k < batch.length; k++) {
        const row = Array.isArray(results) ? results[k] : undefined;
        if (Array.isArray(row)) {
          removed++;
          continue;
        }
        const detail = row && typeof row === 'object' ? String(row.message ?? '') : '';
        if (REMOVED_ERR_RE.test(detail)) {
          removed++;
          continue;
        }
        failed++;
      }
    }
    return { removed, failed };
  }

  /** 精确探测客户端预设的 `gid` 是否已落地在 Aria2 中。 */
  async findAddedGid(gid, signal = null) {
    if (typeof gid !== 'string' || !gid) return '';
    const status = await this.call('aria2.tellStatus', [gid, GID_STATUS_KEYS], signal).catch((err) => {
      if (err?.isRefusal && NOT_FOUND_RE.test(String(err.message ?? ''))) return null;
      throw err;
    });
    if (status === null) return '';
    if (status && typeof status.gid === 'string' && status.gid) return status.gid;
    throw new RpcError(t('errBadRpcResponse'));
  }

  /** 批量探测多个客户端预设 `gid` 哪些已落地；要求响应行数与请求严格一致。 */
  async findAddedGids(gids, signal = null) {
    const list = Array.isArray(gids) ? gids.filter((gid) => typeof gid === 'string' && gid) : [];
    const found = new Set();
    if (!list.length) return found;
    const calls = list.map((gid) => ({
      methodName: 'aria2.tellStatus',
      params: this._withToken([gid, GID_STATUS_KEYS])
    }));
    const results = await this.call('system.multicall', [calls], signal);
    if (!Array.isArray(results) || results.length !== calls.length) {
      throw new RpcError(t('errBadRpcResponse'));
    }
    for (let i = 0; i < list.length; i++) {
      const row = results[i];
      if (!Array.isArray(row) || !row[0] || typeof row[0] !== 'object') continue;
      if (row[0].code !== undefined || row[0].message) continue;
      if (typeof row[0].gid === 'string' && row[0].gid) found.add(row[0].gid);
    }
    return found;
  }
}
