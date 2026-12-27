/**
 * @file src/lib/task-model.js
 * @description 纯函数任务领域模型（Task Domain Model）：任务命名、状态判定、错误码翻译、体积/剩余时间格式化与链接切分。
 *
 * 【第一性原理】
 * UI 渲染只关心“把 Aria2 返回的原始 JSON 投影成人类可读的状态”，而不应该掺杂 DOM 操作或网络状态。
 * 将这些纯计算逻辑独立成无副作用模块后：
 * 1. 所有字段均来自不可信的 RPC 对端，入口统一做类型防卫（`asString` / `Number.isFinite`），
 *    单条畸形数据只会优雅降级，不会击穿整个任务列表；
 * 2. 热路径零多余数组分配，脱离浏览器 DOM 即可独立单元测试。
 */

import { parseSupportedUrl } from './ext.js';
import { t } from './i18n.js';
import { fileEntryName } from './names.js';

const BYTE_UNITS = ['KB', 'MB', 'GB', 'TB'];
const MAGNET_RE = /^magnet:/i;
const SPLIT_SCHEME_RE = /\s+(?=(?:(?:https?|ftps?|sftp|magnet):|(?:[0-9a-f]{40}|[a-z2-7]{32})(?:&\S+)?(?=\s|$)))/i;
const LINE_SPLIT_RE = /\r?\n/;
const MAX_ETA_SECONDS = 99 * 86400;

/**
 * 磁力链接在元数据（Metadata）下载阶段，Aria2 会临时把文件命名为
 * `<下载目录>/[METADATA]<显示名或哈希>`。
 */
const METADATA_PREFIX = '[METADATA]';

/**
 * Aria2 退出/错误码映射表（对应 Aria2 源码 `src/error_code.h`）。
 * 0（正常完成）和 7（未完成退出）不是下载失败，故不收录。
 */
const ARIA2_ERROR_KEYS = Object.freeze({
  1: 'aria2Err1',   // UNKNOWN_ERROR
  2: 'aria2Err2',   // TIME_OUT
  3: 'aria2Err3',   // RESOURCE_NOT_FOUND
  4: 'aria2Err4',   // MAX_FILE_NOT_FOUND
  5: 'aria2Err5',   // TOO_SLOW_DOWNLOAD_SPEED
  6: 'aria2Err6',   // NETWORK_PROBLEM
  8: 'aria2Err8',   // CANNOT_RESUME
  9: 'aria2Err9',   // NOT_ENOUGH_DISK_SPACE
  10: 'aria2Err10', // PIECE_LENGTH_CHANGED
  11: 'aria2Err11', // DUPLICATE_DOWNLOAD
  12: 'aria2Err12', // DUPLICATE_INFO_HASH
  13: 'aria2Err13', // FILE_ALREADY_EXISTS
  14: 'aria2Err14', // FILE_RENAMING_FAILED
  15: 'aria2Err15', // FILE_OPEN_ERROR
  16: 'aria2Err16', // FILE_CREATE_ERROR
  17: 'aria2Err17', // FILE_IO_ERROR
  18: 'aria2Err18', // DIR_CREATE_ERROR
  19: 'aria2Err19', // NAME_RESOLVE_ERROR
  20: 'aria2Err20', // METALINK_PARSE_ERROR
  21: 'aria2Err21', // FTP_PROTOCOL_ERROR
  22: 'aria2Err22', // HTTP_PROTOCOL_ERROR
  23: 'aria2Err23', // HTTP_TOO_MANY_REDIRECTS
  24: 'aria2Err24', // HTTP_AUTH_FAILED
  25: 'aria2Err25', // BENCODE_PARSE_ERROR
  26: 'aria2Err26', // BITTORRENT_PARSE_ERROR
  27: 'aria2Err27', // MAGNET_PARSE_ERROR
  28: 'aria2Err28', // OPTION_ERROR
  29: 'aria2Err29', // HTTP_SERVICE_UNAVAILABLE
  30: 'aria2Err30', // JSON_PARSE_ERROR
  31: 'aria2Err31', // REMOVED
  32: 'aria2Err32'  // CHECKSUM_ERROR
});

/** Aria2 的 JSON-RPC 总是把数字当作字符串发送；任何非字符串值安全降级为空串。 */
export function asString(value) {
  return typeof value === 'string' ? value : '';
}

export function isPlaceholderName(name) {
  return name.startsWith(METADATA_PREFIX);
}

export function stripPlaceholderName(name) {
  return isPlaceholderName(name) ? name.slice(METADATA_PREFIX.length).trim() : name;
}

/**
 * 将字节数格式化为人类可读的体积（B / KB / MB / GB / TB）。
 * 先四舍五入到 1 位小数再判进位，防止 1 MiB - 1 字节显示成 `1024.0 KB`。
 */
export function formatBytes(bytes) {
  const raw = Number(bytes);
  const n = Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (n < 1024) return `${Math.round(n)} B`;
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  let rounded = Number(v.toFixed(1));
  if (rounded >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
    rounded = Number(v.toFixed(1));
  }
  return `${rounded.toFixed(1)} ${BYTE_UNITS[i]}`;
}

/**
 * 计算并格式化下载预计剩余时间（ETA）；无法估算时返回空串。
 * 用于活跃任务的速率悬停提示（tooltip），不侵入主文案布局。
 */
export function formatEta(totalBytes, doneBytes, speedBytesPerSec) {
  const total = Number(totalBytes);
  const done = Number(doneBytes);
  const speed = Number(speedBytesPerSec);
  if (!Number.isFinite(total) || !Number.isFinite(done) || !Number.isFinite(speed)) return '';
  if (total <= 0 || done < 0 || done >= total || speed <= 0) return '';
  const seconds = Math.ceil((total - done) / speed);
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds > MAX_ETA_SECONDS) return '>99d';
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m ${String(seconds % 60).padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${String(mins % 60).padStart(2, '0')}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${String(hours % 24).padStart(2, '0')}h`;
}

/**
 * 判断一个活跃的 BitTorrent 任务是否正处于“做种中（Seeding）”。
 * 优先信任 Aria2 自带的 `seeder` 字段；旧版守护进程缺失该字段时，100% 且 active 的 BT 即为做种。
 */
export function isSeeding(task, status) {
  if (status !== 'active' || !task.bittorrent) return false;
  const total = Number(task.totalLength);
  const done = Number(task.completedLength);
  if (!Number.isFinite(total) || total <= 0 || done < total) return false;
  const seeder = asString(task.seeder);
  if (seeder === 'true') return true;
  if (seeder === 'false') return false;
  return true;
}

/** 提取磁力链接中的 `dn`（Display Name）参数作为友好名称。 */
export function magnetDisplayName(uri) {
  if (!MAGNET_RE.test(uri)) return '';
  try {
    return new URL(uri).searchParams.get('dn')?.trim() || '';
  } catch {
    return '';
  }
}

/**
 * 按优先级推导任务卡片的展示标题：
 * 1. 种子名 `bittorrent.info.name`（非 `[METADATA]` 占位符）
 * 2. 实际落盘文件名或请求路径文件名 `fileEntryName(files[0])`
 * 3. 磁力链接的 `dn` 参数
 * 4. 剥离 `[METADATA]` 前缀后的临时名
 * 5. 下载来源主机名
 * 6. 最终兜底：Aria2 的 `gid`
 */
export function getTaskName(task, detail = null) {
  const btName = asString(task.bittorrent?.info?.name).trim();
  if (btName && !isPlaceholderName(btName)) return btName;

  const file = detail?.files?.[0] ?? task.files?.[0];
  const fileBase = fileEntryName(file);
  const rawUri = asString(file?.uris?.[0]?.uri);

  if (fileBase && !isPlaceholderName(fileBase)) return fileBase;

  const dn = magnetDisplayName(rawUri);
  if (dn) return dn;

  const stripped = stripPlaceholderName(btName) || stripPlaceholderName(fileBase);
  if (stripped) return stripped;

  const host = parseSupportedUrl(rawUri)?.hostname;
  if (host) return host;

  return typeof task.gid === 'string' ? task.gid : String(task.gid ?? '');
}

/** 判断该任务目前是否只能得到占位标题（主机名或 gid），用于决定是否按需拉取 `files`。 */
export function isFallbackName(task) {
  const btName = asString(task.bittorrent?.info?.name).trim();
  if (btName && !isPlaceholderName(btName)) return false;
  const file = task.files?.[0];
  if (!file) return !stripPlaceholderName(btName);
  const fileBase = fileEntryName(file);
  if (fileBase && !isPlaceholderName(fileBase)) return false;
  if (magnetDisplayName(asString(file.uris?.[0]?.uri))) return false;
  return !stripPlaceholderName(btName) && !stripPlaceholderName(fileBase);
}

/** 生成任务标题依赖字段的轻量指纹，用于跳过无变化的标题重算。 */
export function taskNameSignature(task, detail = null) {
  const file = detail?.files?.[0] ?? task.files?.[0];
  return `${asString(task.bittorrent?.info?.name)}\u0000${asString(file?.path)}\u0000${asString(file?.uris?.[0]?.uri)}`;
}

/** 将任务失败原因翻译为人类可读的句子（优先 `errorMessage`，其次查表翻译 `errorCode`）。 */
export function describeFailure(task) {
  const msg = asString(task.errorMessage).trim();
  if (msg) return msg;
  const code = Number(task.errorCode);
  if (!Number.isFinite(code) || code <= 0) return '';
  const key = ARIA2_ERROR_KEYS[code];
  const translated = key ? t(key) : '';
  if (translated && translated !== key) return `${translated} (${t('errCode', String(code))})`;
  return t('errCode', String(code));
}

/** 判断拉取到的详情对象是否包含有效的 `files` 数组。 */
export function isUsableDetail(detail) {
  return Boolean(detail && Array.isArray(detail.files) && detail.files.length);
}

/**
 * 将 Aria2 返回的完整 `files` 数组压缩为弹窗真正需要的最小结构（`files[0]` + `fileCount` + `magnet`）。
 * 扫描后续文件时使用零额外数组分配的循环，避免大种子触发数千次临时数组 GC。
 */
export function compactDetail(detail) {
  const files = detail?.files;
  if (!Array.isArray(files) || !files.length || !files[0] || typeof files[0] !== 'object') return null;
  const first = files[0];
  const firstUris = [];
  let magnet = '';
  if (Array.isArray(first.uris)) {
    // Aria2 为同一文件的每条连接都记录一份 URI，入缓存前去重以减小内存占用并避免重试提交重复镜像。
    const seen = new Set();
    for (let j = 0; j < first.uris.length; j++) {
      const uri = asString(first.uris[j]?.uri);
      if (!uri || seen.has(uri)) continue;
      seen.add(uri);
      firstUris.push({ uri });
      if (!magnet && MAGNET_RE.test(uri)) magnet = uri;
    }
  }
  if (!magnet) {
    for (let i = 1; i < files.length && !magnet; i++) {
      const uris = files[i]?.uris;
      if (!Array.isArray(uris)) continue;
      for (let j = 0; j < uris.length; j++) {
        const uri = asString(uris[j]?.uri);
        if (uri && MAGNET_RE.test(uri)) {
          magnet = uri;
          break;
        }
      }
    }
  }
  return {
    files: [{ path: asString(first.path), uris: firstUris }],
    fileCount: files.length,
    magnet
  };
}

/**
 * 将用户粘贴或拖入的文本切分为候选下载链接列表。
 * 忽略 `#` 注释行，同时在“空白符后紧跟协议头”处切分，既保护含空格 URL，又拆开同行的多条链接。
 */
export function splitLinks(rawText) {
  const out = [];
  for (const line of String(rawText ?? '').split(LINE_SPLIT_RE)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    for (const part of trimmed.split(SPLIT_SCHEME_RE)) {
      const candidate = part.trim();
      if (candidate) out.push(candidate);
    }
  }
  return out;
}

/** 分块将字节数组编码为 Base64，避免大种子文件栈溢出与多次长字符串拼接。 */
export function toBase64(bytes) {
  const chunks = [];
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
  }
  return btoa(chunks.join(''));
}
