/**
 * 拦截任务的请求头短期记忆（`storage.session` 内存级存储）。
 *
 * 【第一性原理】
 * 为什么需要它？浏览器拦截下载时，后台会把 `Referer`（及用户授权时的 `Cookie`）
 * 作为 `header` 传给 Aria2；但 Aria2 对“已停止（stopped）”的任务不再开放 `getOption`。
 * 如果不在这里按 `gid` 记住这份请求头，用户在弹窗点“重试”时就会丢失登录态或防盗链
 * Referer，导致重试必败。
 *
 * 【安全与生命周期边界】
 * - 仅存放在 `storage.session`（纯内存、不落盘、不暴露给网页脚本、关闭浏览器即销毁）；
 * - 最多保留 50 条、单条 TTL 24 小时，防止长会话内存膨胀或陈旧 Cookie 长期回放；
 * - 所有写入通过 Promise 链串行化，避免两个并发下载的“读-改-写”互相覆盖；
 * - 所有读写均有超时兜底且永不 reject，确保任何存储异常都不会卡死下载或重试主流程。
 */
import { ext } from './ext.js';
import { resolveWithTimeout } from './async.js';

const STORE_KEY = 'aria2TaskHeaders';
const MAX_ENTRIES = 50;
const TTL_MS = 24 * 60 * 60 * 1000;
const ACCESS_TIMEOUT_MS = 1500;

function sessionArea() {
  const area = ext?.storage?.session;
  return area && typeof area.get === 'function' && typeof area.set === 'function' ? area : null;
}

/** 串行写队列：保证并发的 remember / forget / clear 不会发生丢写竞争。 */
let writeChain = Promise.resolve();

async function readStore(area) {
  const stored = await area.get(STORE_KEY);
  const map = stored?.[STORE_KEY];
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

async function writeStore(area, map) {
  await area.set({ [STORE_KEY]: map });
}

function isValidEntry(entry, now) {
  return Boolean(
    entry && typeof entry === 'object'
    && Array.isArray(entry.h)
    && Number.isFinite(entry.at)
    && now - entry.at <= TTL_MS
  );
}

/** 剔除格式异常、超期（> 24h）以及超出容量上限的最旧记录。 */
function prune(map, now) {
  const entries = Object.entries(map).filter(([gid, entry]) => (
    typeof gid === 'string' && gid && isValidEntry(entry, now)
  ));
  entries.sort((a, b) => a[1].at - b[1].at);
  return Object.fromEntries(entries.slice(-MAX_ENTRIES));
}

/** 记录某个 `gid` 对应的请求头数组；单次 `prune()` 完成校验与淘汰，永不 reject。 */
export function rememberTaskHeaders(gid, headers) {
  const area = sessionArea();
  if (!area || typeof gid !== 'string' || !gid) return Promise.resolve(false);
  const clean = Array.isArray(headers) ? headers.filter((h) => typeof h === 'string' && h) : [];
  if (!clean.length) return Promise.resolve(false);
  const run = async () => {
    try {
      const now = Date.now();
      const map = await resolveWithTimeout(readStore(area), ACCESS_TIMEOUT_MS, () => null);
      if (!map) return false;
      map[gid] = { h: clean, at: now };
      const ok = await resolveWithTimeout(writeStore(area, prune(map, now)), ACCESS_TIMEOUT_MS, () => false);
      return ok !== false;
    } catch {
      return false;
    }
  };
  // 使用 `.then(run, run)`：前一条写失败绝不能阻塞后续写队列。
  writeChain = writeChain.then(run, run);
  return writeChain;
}

/** 读取某个 `gid` 对应的请求头（O(1) 单键校验）；无记录、过期或存储不可用时返回空数组。 */
export async function readTaskHeaders(gid) {
  const area = sessionArea();
  if (!area || typeof gid !== 'string' || !gid) return [];
  try {
    await resolveWithTimeout(writeChain, ACCESS_TIMEOUT_MS, () => undefined);
    const map = await resolveWithTimeout(readStore(area), ACCESS_TIMEOUT_MS, () => ({}));
    if (!Object.hasOwn(map, gid)) return [];
    const entry = map[gid];
    if (!isValidEntry(entry, Date.now())) return [];
    return entry.h.filter((h) => typeof h === 'string' && h);
  } catch {
    return [];
  }
}

/** 删除单条任务对应的记忆（删除任务时调用，避免 Cookie 活得比任务更久）。 */
export function forgetTaskHeaders(gid) {
  if (typeof gid !== 'string' || !gid) return Promise.resolve(false);
  return forgetTaskHeadersMany([gid]);
}

/** 批量删除多条已完成/已清理任务的请求头记忆（单次原子读-改-写）。 */
export function forgetTaskHeadersMany(gids) {
  const area = sessionArea();
  if (!area || !Array.isArray(gids)) return Promise.resolve(false);
  const targets = gids.filter((gid) => typeof gid === 'string' && gid);
  if (!targets.length) return Promise.resolve(false);
  const run = async () => {
    try {
      const rawMap = await resolveWithTimeout(readStore(area), ACCESS_TIMEOUT_MS, () => null);
      if (!rawMap) return false;
      let rawCount = 0;
      for (const k in rawMap) {
        if (Object.hasOwn(rawMap, k)) rawCount++;
      }
      if (!rawCount) return true;
      const map = prune(rawMap, Date.now());
      let remaining = Object.keys(map).length;
      let changed = remaining !== rawCount;
      for (let i = 0; i < targets.length && remaining > 0; i++) {
        if (Object.hasOwn(map, targets[i])) {
          delete map[targets[i]];
          remaining--;
          changed = true;
        }
      }
      if (!changed) return true;
      const ok = await resolveWithTimeout(writeStore(area, map), ACCESS_TIMEOUT_MS, () => false);
      return ok !== false;
    } catch {
      return false;
    }
  };
  writeChain = writeChain.then(run, run);
  return writeChain;
}

/** 清空所有记忆（用户关闭 Cookie 转发时立即调用，兑现最小权限承诺）。 */
export function clearTaskHeaders() {
  const area = sessionArea();
  if (!area) return Promise.resolve(false);
  const run = async () => {
    try {
      const ok = await resolveWithTimeout(writeStore(area, {}), ACCESS_TIMEOUT_MS, () => false);
      return ok !== false;
    } catch {
      return false;
    }
  };
  writeChain = writeChain.then(run, run);
  return writeChain;
}
