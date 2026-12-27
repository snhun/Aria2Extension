/**
 * @file src/lib/async.js
 * @description 异步超时与可取消等待原语（Bounded-Time & Abortable Async Primitives）。
 *
 * 【第一性原理】
 * 在浏览器扩展中，任何跨边界调用（`storage.local`、`storage.session`、`runtime.sendMessage`、
 * `contextMenus.removeAll`）本质上都是进程间通信（IPC），浏览器 API 本身大多不提供超时参数。
 * 一旦对端挂起（例如磁盘锁竞争、Service Worker 假死），无界 `await` 会永久阻塞调用链。
 *
 * 【费曼类比】
 * 给异步等待配三件“时间控制器”：
 * - `resolveWithTimeout`（容错沙漏）：到点没回音就用兜底值继续，永不抛错，且兜底工厂最多执行一次；
 * - `rejectAfterTimeout`（严格沙漏）：到点没回音立刻抛错中断；
 * - `sleepAbortable`（可打断小憩）：轮询间隔睡眠中一旦收到 `AbortSignal` 立即醒来并清掉定时器，绝不残留幽灵计时器；
 * - `withAbortBudget`（预算秒表）：为一次受 `AbortSignal` 约束的异步操作托管 `AbortController` 与定时器，离开作用域自动清理。
 */

/**
 * 等待 `promise` 完成；若超时或失败，则以 `onFallback()` 的返回值正常 resolve（永不 reject）。
 * 内部单次收敛守卫保证 `onFallback()` 最多被调用一次，即使超时后原 Promise 再次 reject。
 *
 * @template T
 * @param {Promise<T>} promise 待等待的异步操作
 * @param {number} ms 超时毫秒数
 * @param {() => T} onFallback 超时或拒绝时的兜底值工厂
 * @returns {Promise<T>}
 */
const MAX_TIMER_MS = 2147483647;

function clampDelay(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return n === Infinity ? MAX_TIMER_MS : 0;
  return n <= 0 ? 0 : Math.min(MAX_TIMER_MS, n);
}

export function resolveWithTimeout(promise, ms, onFallback) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const fallback = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(onFallback());
    };
    const timer = setTimeout(fallback, clampDelay(ms));
    Promise.resolve(promise).then(finish, fallback);
  });
}

/**
 * 等待 `promise` 完成；若在 `ms` 毫秒内未完成，则以 `Error(timeoutMessage)` reject。
 *
 * @template T
 * @param {Promise<T>} promise 待等待的异步操作
 * @param {number} ms 超时毫秒数
 * @param {string} timeoutMessage 超时错误文案
 * @returns {Promise<T>}
 */
export function rejectAfterTimeout(promise, ms, timeoutMessage, signal = null) {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(timeoutMessage));
    }, clampDelay(ms));
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

/**
 * 可被 `AbortSignal` 立即中断的睡眠；返回 `true` 表示自然睡醒，`false` 表示被提前中止。
 *
 * @param {number} ms 睡眠毫秒数
 * @param {AbortSignal | null} [signal] 可选中止信号
 * @returns {Promise<boolean>}
 */
export function sleepAbortable(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve(false);
  const delay = clampDelay(ms);
  if (delay <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, delay);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 为异步操作分配有界 `AbortController` 预算，结束后自动清理定时器并中止信号。
 *
 * @template T
 * @param {number} ms 预算毫秒数
 * @param {(signal: AbortSignal) => Promise<T>} fn 接收 `AbortSignal` 的异步任务
 * @returns {Promise<T>}
 */
export async function withAbortBudget(ms, fn) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), clampDelay(ms));
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
