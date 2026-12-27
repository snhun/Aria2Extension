/**
 * @file src/lib/detail-cache.js
 * @description 任务文件详情的按需缓存与调度器（On-Demand File Detail Cache & Scheduler）。
 *
 * 【第一性原理：为什么不随主轮询一起拉 `files`？】
 * Aria2 的 `tellActive/tellWaiting/tellStopped` 若包含 `files` 字段，会在每次轮询时
 * 完整序列化每个任务的全部文件列表。一个 5,000 文件的种子单次响应就高达 ~450 KB（1.5 秒一轮即 ~1 GB/小时）。
 *
 * 因此架构上将“高频状态流（Dashboard）”与“低频元数据（Files）”解耦：
 * 1. **按需拉取**：只有“出错任务（重试需要源 URI）”和“标题仍为占位符的普通任务”才请求 `files`；
 * 2. **陈旧保留（Stale-While-Revalidate）**：任务状态切换时先标记为 `stale` 并保留旧缓存用于渲染，
 *    避免卡片闪烁，同时在陈旧期间禁用旧文件名作为 `out`；
 * 3. **公平轮转与双层退避**：处于整批网络退避期时仍检测状态迁移，但绝不空转轮转种子队列，
 *    既节省分配又防止退避期间错乱轮转顺序。
 */

import { asString, compactDetail, isFallbackName, isUsableDetail } from './task-model.js';

export const DETAIL_BATCH_SIZE = 96;
export const MAX_TORRENT_DETAILS_PER_POLL = 4;
const MAX_DETAIL_ATTEMPTS = 3;
const DETAIL_LOW_RATE_POLLS = 8;

export class TaskDetailCache {
  constructor() {
    /** @type {Map<string, { files: Array, fileCount: number, magnet: string }>} */
    this._entries = new Map();
    /** @type {Set<string>} 状态变化后待刷新、但暂留旧值防闪烁的 gid */
    this._stale = new Set();
    /** @type {Map<string, number>} 单任务连续未拿到有效详情的次数 */
    this._attempts = new Map();
    /** @type {Map<string, number>} 预算耗尽后的下次允许重试轮次 */
    this._retryAt = new Map();
    /** @type {Set<string>} 上一轮实际请求过的种子 gid，用于轮转防饥饿 */
    this._lastAskedTorrents = new Set();
    /** 整批详情请求的连续网络失败次数与退避目标轮次 */
    this._failStreak = 0;
    this._batchRetryAtPoll = 0;
  }

  get(gid) {
    return this._entries.get(gid);
  }

  isStale(gid) {
    return this._stale.has(gid);
  }

  /** 移除已离开列表的单个任务缓存。 */
  delete(gid) {
    this._entries.delete(gid);
    this._attempts.delete(gid);
    this._stale.delete(gid);
    this._retryAt.delete(gid);
    this._lastAskedTorrents.delete(gid);
  }

  /** 清空所有卡片级缓存（用于进入空列表/全屏错误态）。 */
  clearEntries() {
    this._entries.clear();
    this._attempts.clear();
    this._stale.clear();
    this._retryAt.clear();
    this._lastAskedTorrents.clear();
  }

  /** 切换 RPC 端点时彻底重置缓存与退避状态。 */
  resetAll() {
    this.clearEntries();
    this._failStreak = 0;
    this._batchRetryAtPoll = 0;
  }

  /** 判断本轮是否允许发起整批详情请求（未处于整批退避期内）。 */
  canFetchBatch(pollSeq) {
    return pollSeq >= this._batchRetryAtPoll;
  }

  /**
   * 扫描当前可见任务，先同步状态迁移标记，再在非退避轮次规划本轮待拉取的 gid 列表。
   *
   * @param {Array<{ gid: string, item: object }>} orderedTasks
   * @param {(gid: string) => string} getPrevStatus 读取该卡片上次渲染的状态
   * @param {number} pollSeq 当前轮询序号
   * @returns {string[]} 本轮待拉取的 gid（退避期内返回空数组）
   */
  planFetch(orderedTasks, getPrevStatus, pollSeq) {
    const allowBatch = this.canFetchBatch(pollSeq);
    const needDetail = allowBatch ? [] : null;
    const wantedTorrents = allowBatch ? [] : null;

    for (let i = 0; i < orderedTasks.length; i++) {
      const { gid, item } = orderedTasks[i];
      const status = asString(item.status);
      const cached = this._entries.get(gid);
      let usable = isUsableDetail(cached) && !this._stale.has(gid);

      // 即使处于整批退避期，状态迁移仍必须立刻标记 stale 并重置单任务预算，
      // 确保陈旧的 `out` 马上被禁用，且退避结束后第一时间补拉。
      const prevStatus = getPrevStatus(gid);
      if (prevStatus !== '' && prevStatus !== status) {
        this._attempts.delete(gid);
        this._retryAt.delete(gid);
        this._stale.add(gid);
        usable = false;
      }

      if (!allowBatch) continue;
      if (pollSeq < (this._retryAt.get(gid) ?? 0)) continue;

      const attempts = this._attempts.get(gid) ?? 0;
      if (attempts >= MAX_DETAIL_ATTEMPTS) {
        this._attempts.set(gid, 0);
        this._retryAt.set(gid, pollSeq + DETAIL_LOW_RATE_POLLS);
        continue;
      }

      if (usable || (status !== 'error' && !isFallbackName(item))) continue;
      if (item.bittorrent) {
        wantedTorrents.push(gid);
      } else {
        needDetail.push(gid);
      }
    }

    if (!allowBatch) return [];

    const torrentBudget = Math.min(MAX_TORRENT_DETAILS_PER_POLL, Math.max(0, DETAIL_BATCH_SIZE - needDetail.length));
    if (!wantedTorrents.length) {
      if (this._lastAskedTorrents.size) this._lastAskedTorrents.clear();
    } else if (torrentBudget > 0) {
      // 单趟线性分桶（优先本轮未问过的种子，再补足上一轮问过的种子），零拷贝且免排序。
      const askedTorrents = new Set();
      const prev = this._lastAskedTorrents;
      const deferred = [];
      let picked = 0;
      for (let i = 0; i < wantedTorrents.length && picked < torrentBudget; i++) {
        const gid = wantedTorrents[i];
        if (prev.has(gid)) {
          deferred.push(gid);
        } else {
          needDetail.push(gid);
          askedTorrents.add(gid);
          picked++;
        }
      }
      for (let i = 0; i < deferred.length && picked < torrentBudget; i++) {
        const gid = deferred[i];
        needDetail.push(gid);
        askedTorrents.add(gid);
        picked++;
      }
      this._lastAskedTorrents = askedTorrents;
    }
    return needDetail.length > DETAIL_BATCH_SIZE ? needDetail.slice(0, DETAIL_BATCH_SIZE) : needDetail;
  }

  /**
   * 写入一批成功的详情响应，返回是否有任意任务获得了新的可用详情。
   *
   * @param {string[]} asked 本轮请求的 gid 列表
   * @param {Map<string, object>} fetched RPC 返回的 gid -> detail 映射
   * @param {Set<string>|null} [updatedOut=null] 可选输出集合，收集本批实际拿到新详情的 gid
   * @returns {boolean} 是否需要触发第二次增量渲染
   */
  ingest(asked, fetched, updatedOut = null) {
    let gained = false;
    for (let i = 0; i < asked.length; i++) {
      const gid = asked[i];
      const detail = fetched.get(gid);
      const compact = isUsableDetail(detail) ? compactDetail(detail) : null;
      if (compact) {
        this._entries.set(gid, compact);
        this._attempts.delete(gid);
        this._retryAt.delete(gid);
        this._stale.delete(gid);
        updatedOut?.add(gid);
        gained = true;
      } else {
        this._attempts.set(gid, (this._attempts.get(gid) ?? 0) + 1);
      }
    }
    this._failStreak = 0;
    this._batchRetryAtPoll = 0;
    return gained;
  }

  /**
   * 记录整批详情请求失败（网络/超时）：不扣单任务预算，而是对整批请求做 1/2/4/8 轮指数退避。
   *
   * @param {number} pollSeq 当前轮询序号
   */
  recordBatchFailure(pollSeq) {
    this._failStreak = Math.min(this._failStreak + 1, 4);
    this._batchRetryAtPoll = pollSeq + (1 << (this._failStreak - 1));
  }
}
