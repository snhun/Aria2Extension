/**
 * 扩展核心契约层：浏览器 API 兼容、配置规范化、域名规则解析与代理校验。
 *
 * 【第一性原理】外部输入（用户表单、浏览器 storage、网络 URL）永远不可信。
 * 本模块是整个插件的“边境海关”：所有配置、域名、代理字符串都必须在这里
 * 经过归一化与合法性检验，下游模块（background / popup / rpc）才能放心使用
 * 确定性的类型与语义，无需重复防御。
 */
export const ext = globalThis.browser ?? globalThis.chrome;

const MIN_POLL_INTERVAL_MS = 500;
const MAX_POLL_INTERVAL_MS = 60000;
const MAX_MIN_SIZE_MB = 1048576;

const MAX_SPEED_LIMIT_BYTES = 1099511627776; // 1 TiB/s

export const DEFAULT_CONFIG = Object.freeze({
  rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
  rpcSecret: '',
  globalProxy: '',
  maxDownloadLimit: '',
  maxUploadLimit: '',
  interceptEnabled: true,
  minSizeMB: 10,
  forwardCookies: false,
  pollIntervalMs: 1500,
  excludedDomains: 'localhost\n127.0.0.1'
});

const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:', 'ftp:', 'magnet:']);
// 支持省略 `magnet:?xt=urn:btih:` 前缀的 40 位十六进制或 32 位 Base32 InfoHash（可附带 &dn=... 等查询参数）。
const BARE_BTIH_RE = /^(?:[0-9a-f]{40}|[a-z2-7]{32})(?:&[^\s\0]+)?$/i;
const CTRL_CHARS_RE = /[\r\n\0]/;
const CTRL_CHARS_GLOBAL_RE = /[\r\n\0]+/g;
const WHITESPACE_OR_CTRL_RE = /[\s\0]/;
const WHITESPACE_RE = /\s/;
const SOCKS_SCHEME_RE = /^socks\w*:\/\//i;
const STRING_KEYS = new Set(['rpcUrl', 'rpcSecret', 'globalProxy', 'maxDownloadLimit', 'maxUploadLimit', 'excludedDomains']);
const SPEED_LIMIT_RE = /^(\d+)([KM])?$/i;
const BOOL_KEYS = new Set(['interceptEnabled', 'forwardCookies']);
const FALSEY_STRINGS_RE = /^(?:false|0|no|off)$/i;
const TRAILING_DOTS_RE = /\.+$/;
const TRAILING_SEPS_RE = /[\\/]+$/;
const LEADING_DOTS_RE = /^\.+/;
const LEADING_WILDCARD_DOTS_RE = /^[*.]+/;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const HOSTNAME_RE = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$/;
const SCHEME_NO_SLASHES_RE = /^(?:https?|ftp|file):/i;
const URL_WITH_PATH_RE = /^[a-z][a-z0-9+.-]*:(?:\/\/)?[^/?#]+[/?#]/i;
const SCHEME_PREFIX_RE = /^([a-z][a-z0-9+.-]*):/i;
const ABS_URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const DOTTED_HOST_RE = /^[a-z0-9_](?:[a-z0-9_-]*\.)+[a-z0-9_-]+(?::\d+)?$/i;
const BRACKET_IPV6_RE = /^\[[^\]]+\]/;
const DIGITS_ONLY_RE = /^\d+$/;
const LINE_COMMENT_RE = /(^|\s)(?:#|\/\/).*$/;
const EXPLICIT_PORT_RE = /:(\d{1,5})$/;
const LINE_SPLIT_RE = /\r?\n/;
const RULE_SEP_RE = /[,;]/;
const PATH_QUERY_HASH_RE = /[/?#]/;
const QUERY_OR_HASH_RE = /[?#]/;
const LEADING_SLASHES_RE = /^\/+/;
const OPAQUE_SCHEMES = new Set([
  'data', 'blob', 'magnet', 'javascript', 'about', 'mailto', 'tel', 'urn',
  'view-source', 'chrome', 'chrome-extension', 'moz-extension', 'edge'
]);

/**
 * 安全的 `decodeURIComponent`：遇到残缺的 `%` 转义时原样返回，不抛异常。
 * 供域名比对、代理凭据比对、RPC Basic Auth 与文件名提取复用。
 */
export function safeDecodeURIComponent(value) {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 清除 HTTP Header 中的换行与空字节，防止 Header 注入。 */
export function sanitizeHeaderValue(value) {
  return typeof value === 'string' ? value.replace(CTRL_CHARS_GLOBAL_RE, '').trim() : '';
}

/**
 * 从任意路径字符串中提取最后一段“纯文件名”。
 * 丢弃控制字符、尾部斜杠以及 `.` / `..`，防止路径穿越（Path Traversal）。
 */
export function extractFilename(pathStr) {
  if (typeof pathStr !== 'string' || !pathStr) return '';
  const cleaned = pathStr.replace(CTRL_CHARS_GLOBAL_RE, '').replace(TRAILING_SEPS_RE, '');
  if (!cleaned) return '';
  const sep = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  const name = (sep === -1 ? cleaned : cleaned.slice(sep + 1)).trim();
  return (name === '.' || name === '..') ? '' : name;
}

/** 严格解析 HTTP/HTTPS URL，要求含有效 hostname 且不含控制字符。 */
export function parseHttpUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || CTRL_CHARS_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname ? parsed : null;
  } catch {
    return null;
  }
}

export function isHttpUrl(url) {
  return parseHttpUrl(url) !== null;
}

/** 解析 Aria2 支持的下载链接（HTTP / HTTPS / FTP / Magnet）。 */
export function parseSupportedUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || CTRL_CHARS_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) return null;
    if (parsed.protocol === 'magnet:') {
      return parsed.search.length > 1 ? parsed : null;
    }
    return parsed.hostname ? parsed : null;
  } catch {
    return null;
  }
}

export function isSupportedDownloadUrl(url) {
  return parseSupportedUrl(url) !== null;
}

/**
 * 归一化用户输入的下载链接：若为裸 BitTorrent InfoHash（40 位 Hex 或 32 位 Base32，
 * 可选附带 `&dn=...` 等磁力参数），自动补全 `magnet:?xt=urn:btih:` 前缀。
 */
export function normalizeDownloadUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || CTRL_CHARS_RE.test(trimmed)) return trimmed;
  return BARE_BTIH_RE.test(trimmed) ? `magnet:?xt=urn:btih:${trimmed}` : trimmed;
}

/**
 * 将单个候选主机名归一化为浏览器 `URL.hostname` 的标准形态（小写、去前导通配符与点、IDNA 转码）。
 * 原则：若规则在浏览器侧永远不可能命中（如中间通配符 `a.*.com` 或非法 IP），宁可丢弃，
 * 也绝不静默保留一条“假装生效”的无效规则。
 */
function normalizeRule(raw) {
  let s = String(raw ?? '').toLowerCase()
    .replace(LEADING_WILDCARD_DOTS_RE, '')
    .replace(TRAILING_DOTS_RE, '');
  if (s.includes('*') || !s || WHITESPACE_RE.test(s)) return '';
  if (NON_ASCII_RE.test(s) || !HOSTNAME_RE.test(s)) {
    try {
      s = new URL(`http://${s}`).hostname.toLowerCase();
    } catch {
      return '';
    }
    if (!HOSTNAME_RE.test(s)) return '';
  }
  s = s.replace(TRAILING_DOTS_RE, '').replace(LEADING_DOTS_RE, '');
  try {
    if (new URL(`http://${s}`).hostname.toLowerCase() !== s) return '';
  } catch {
    return '';
  }
  return s;
}

/** 判断逗号后的片段是否像一条独立规则（完整 URL 或带点主机名）。 */
function looksLikeRule(segment) {
  if (!segment) return false;
  return ABS_URL_RE.test(segment) || DOTTED_HOST_RE.test(segment);
}

/**
 * 把已经切分好的单个片段（可能是 URL、IPv6、`user:pw@host:port` 或裸域名）
 * 提炼为纯小写 hostname；无法提炼时返回空串。
 */
function ruleFromSegment(raw) {
  let s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s.includes('://')) {
    try {
      s = new URL(s).hostname.toLowerCase();
    } catch {
      return '';
    }
  } else if (s.startsWith('[')) {
    const m = BRACKET_IPV6_RE.exec(s);
    if (!m) return '';
    try {
      s = new URL(`http://${m[0]}`).hostname.toLowerCase();
    } catch {
      return '';
    }
  } else {
    if (SCHEME_NO_SLASHES_RE.test(s)) {
      const afterColon = s.slice(s.indexOf(':') + 1).replace(LEADING_SLASHES_RE, '');
      const authCut = afterColon.search(PATH_QUERY_HASH_RE);
      const authority = authCut === -1 ? afterColon : afterColon.slice(0, authCut);
      let parsed;
      try {
        parsed = new URL(s);
      } catch {
        return '';
      }
      if (!parsed.hostname || !authority || DIGITS_ONLY_RE.test(authority)) return '';
      return normalizeRule(parsed.hostname.toLowerCase());
    }
    const cut = s.search(PATH_QUERY_HASH_RE);
    if (cut !== -1) s = s.slice(0, cut);
    const scheme = SCHEME_PREFIX_RE.exec(s)?.[1]?.toLowerCase() ?? '';
    if (scheme && OPAQUE_SCHEMES.has(scheme)) return '';
    const at = s.lastIndexOf('@');
    if (at !== -1) s = s.slice(at + 1);
    const firstColon = s.indexOf(':');
    if (firstColon !== -1) {
      if (s.indexOf(':', firstColon + 1) !== -1) {
        try {
          s = new URL(`http://[${s}]`).hostname.toLowerCase();
        } catch {
          return '';
        }
      } else {
        s = s.slice(0, firstColon);
      }
    }
  }
  return normalizeRule(s);
}

/**
 * 解析“排除域名”多行文本框，返回纯小写 hostname 的 Set。
 * 处理顺序：按行拆 → 剥离 `#`/`//` 注释 → 保护带路径/查询 URL 内的逗号 → 逐段归一化。
 */
export function parseExcludedDomains(text = '', dropped = null) {
  const set = new Set();
  if (typeof text !== 'string' || !text) return set;

  for (const raw of text.split(LINE_SPLIT_RE)) {
    const trimmedLine = raw.trim();
    if (!trimmedLine) continue;
    const withoutComment = trimmedLine.replace(LINE_COMMENT_RE, '').trim();
    if (!withoutComment) continue;

    const segments = [];
    let produced = 0;
    let urlTail = '';
    for (const part of withoutComment.split(RULE_SEP_RE)) {
      const trimmed = part.trim();
      if (urlTail === 'content') break;
      if (urlTail === 'path' && !looksLikeRule(trimmed)) {
        segments[segments.length - 1] += `,${part}`;
        continue;
      }
      segments.push(part);
      urlTail = '';
      if (URL_WITH_PATH_RE.test(trimmed)) {
        const scheme = SCHEME_PREFIX_RE.exec(trimmed)?.[1]?.toLowerCase() ?? '';
        urlTail = QUERY_OR_HASH_RE.test(trimmed) || OPAQUE_SCHEMES.has(scheme) ? 'content' : 'path';
      }
    }
    for (const part of segments) {
      const rule = ruleFromSegment(part);
      if (rule) {
        set.add(rule);
        produced++;
      }
    }
    if (dropped && !produced) dropped.push(trimmedLine);
  }
  return set;
}

/** 判断 `hostname` 是否命中排除集合（逐级向上剥离子域名，时间复杂度 O(标签层数)）。 */
export function isHostExcluded(excludedSet, hostname) {
  if (!excludedSet?.size || typeof hostname !== 'string') return false;
  let host = hostname.toLowerCase().replace(TRAILING_DOTS_RE, '');
  if (!host) return false;
  for (;;) {
    if (excludedSet.has(host)) return true;
    const dot = host.indexOf('.');
    if (dot === -1) return false;
    host = host.slice(dot + 1);
  }
}

function normalizeProxy(raw) {
  if (typeof raw !== 'string') return '';
  const val = raw.trim();
  if (!val) return '';
  const lower = val.toLowerCase();
  return (lower === 'none' || lower === 'direct') ? '' : val;
}

/**
 * 校验并归一化 Aria2 的 `all-proxy` 参数（仅允许 HTTP/HTTPS 代理，拒绝 SOCKS）。
 * 重建为标准 ASCII 主机名 + 小写协议 + 显式端口 + 百分号编码的 userinfo。
 */
export function validateProxy(raw) {
  const normalized = normalizeProxy(raw);
  if (!normalized) return { ok: true, value: '' };
  if (SOCKS_SCHEME_RE.test(normalized)) {
    return { ok: false, value: normalized, errorKey: 'errSocksProxyUnsupported' };
  }
  if (WHITESPACE_OR_CTRL_RE.test(normalized)) {
    return { ok: false, value: normalized, errorKey: 'errInvalidProxy' };
  }
  const probe = normalized.includes('://') ? normalized : `http://${normalized}`;
  const parsed = parseHttpUrl(probe);
  if (!parsed || parsed.port === '0' || (parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return { ok: false, value: normalized, errorKey: 'errInvalidProxy' };
  }

  const scheme = normalized.includes('://') ? normalized.slice(0, normalized.indexOf('://')).toLowerCase() : '';
  const portNum = parsed.port || explicitPortOf(normalized);
  const port = portNum ? `:${portNum}` : '';
  const userinfo = parsed.username || parsed.password
    ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
    : '';
  return { ok: true, value: `${scheme ? `${scheme}://` : ''}${userinfo}${parsed.hostname}${port}` };
}

/** 从代理字符串中读取用户显式书写的端口号，避免被 `URL` 序列化抹掉默认端口。 */
function explicitPortOf(value) {
  const afterScheme = value.includes('://') ? value.slice(value.indexOf('://') + 3) : value;
  const authCut = afterScheme.search(PATH_QUERY_HASH_RE);
  const authority = authCut === -1 ? afterScheme : afterScheme.slice(0, authCut);
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const match = EXPLICIT_PORT_RE.exec(hostPort);
  if (!match) return '';
  const port = Number(match[1]);
  return port > 0 && port <= 65535 ? String(port) : '';
}

export function getSafeProxy(raw) {
  const check = validateProxy(raw);
  return check.ok ? check.value : '';
}

/**
 * 校验并归一化 Aria2 全局限速参数（`max-overall-download-limit` / `max-overall-upload-limit`）。
 * Aria2 仅接受非负整数（单位字节/秒）及可选 `K` / `M` 后缀，`0` 表示不限速。
 * 拒绝小数、负数、非法单位与溢出数值；`0` 统一归一化为空串表示不限速。
 */
function parseSpeedLimit(raw) {
  if (raw === null || raw === undefined) return { ok: true, value: '', bytes: 0 };
  const val = String(raw).trim();
  if (!val) return { ok: true, value: '', bytes: 0 };
  const match = SPEED_LIMIT_RE.exec(val);
  if (!match) return { ok: false, value: val, bytes: 0, errorKey: 'errInvalidSpeedLimit' };
  const num = Number(match[1]);
  const unit = (match[2] || '').toUpperCase();
  if (!Number.isSafeInteger(num)) return { ok: false, value: val, bytes: 0, errorKey: 'errInvalidSpeedLimit' };
  if (num === 0) return { ok: true, value: '', bytes: 0 };
  const mult = unit === 'M' ? 1024 * 1024 : (unit === 'K' ? 1024 : 1);
  const bytes = num * mult;
  if (!Number.isSafeInteger(bytes) || bytes > MAX_SPEED_LIMIT_BYTES) {
    return { ok: false, value: val, bytes: 0, errorKey: 'errInvalidSpeedLimit' };
  }
  return { ok: true, value: `${num}${unit}`, bytes };
}

export function validateSpeedLimit(raw) {
  const res = parseSpeedLimit(raw);
  return res.ok ? { ok: true, value: res.value } : { ok: false, value: res.value, errorKey: res.errorKey };
}

export function getSafeSpeedLimit(raw) {
  const check = parseSpeedLimit(raw);
  return check.ok ? check.value : '';
}

/** 解析 Aria2 限速字符串（字节/秒或带 K/M 后缀）为字节数；无效或 0 返回 0。 */
export function parseSpeedLimitBytes(raw) {
  const check = parseSpeedLimit(raw);
  return check.ok ? check.bytes : 0;
}

/** 根据 `aria2.getGlobalOption` 返回对象判断守护进程当前是否处于全局限速状态。 */
export function isSpeedLimitActive(opts) {
  if (!opts || typeof opts !== 'object') return false;
  return parseSpeedLimitBytes(opts['max-overall-download-limit']) > 0
    || parseSpeedLimitBytes(opts['max-overall-upload-limit']) > 0;
}

/**
 * 计算代理配置的“等价指纹”，精确镜像 Aria2 的归一化语义，
 * 用于跳过无意义的 `changeOption`（会打断进行中的连接）。
 */
export function proxyIdentity(raw) {
  if (typeof raw !== 'string') return null;
  const val = raw.trim();
  if (!val) return '';
  const scheme = val.includes('://') ? val.slice(0, val.indexOf('://')).toLowerCase() : '';
  if (scheme && scheme !== 'http' && scheme !== 'https') return null;
  let parsed;
  try {
    parsed = new URL(scheme ? val : `http://${val}`);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.port === '0') return null;
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  const user = safeDecodeURIComponent(parsed.username);
  const pass = safeDecodeURIComponent(parsed.password);
  const userinfo = user || pass ? `${user}${pass ? `:${pass}` : ''}@` : '';
  return `http://${userinfo}${parsed.hostname}:${port}`;
}

function isCoercibleNonNumber(val) {
  return typeof val === 'boolean' || Array.isArray(val) || (typeof val === 'string' && !val.trim());
}

export function clampPollInterval(val) {
  if (isCoercibleNonNumber(val)) return DEFAULT_CONFIG.pollIntervalMs;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CONFIG.pollIntervalMs;
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.round(n)));
}

export function clampMinSizeMB(val) {
  if (val === '' || val === null || val === undefined) return DEFAULT_CONFIG.minSizeMB;
  if (isCoercibleNonNumber(val)) return DEFAULT_CONFIG.minSizeMB;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_CONFIG.minSizeMB;
  if (n === 0) return 0;
  return Math.min(MAX_MIN_SIZE_MB, n);
}

export function isValidMinSize(val) {
  if (val === '' || val === null || val === undefined) return true;
  if (isCoercibleNonNumber(val)) return false;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0;
}

export function isValidPollInterval(val) {
  if (val === '' || val === null || val === undefined) return true;
  if (isCoercibleNonNumber(val)) return false;
  const n = Number(val);
  return Number.isFinite(n) && n > 0;
}

export function hasConfigChanges(changes) {
  for (const k in changes) {
    if (Object.hasOwn(changes, k) && Object.hasOwn(DEFAULT_CONFIG, k)) return true;
  }
  return false;
}

function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? !FALSEY_STRINGS_RE.test(trimmed) : fallback;
  }
  return fallback;
}

function normalizeConfigField(k, value) {
  if (STRING_KEYS.has(k)) {
    return typeof value === 'string' ? value : (value == null ? '' : String(value));
  }
  if (BOOL_KEYS.has(k)) {
    return toBool(value, DEFAULT_CONFIG[k]);
  }
  if (k === 'minSizeMB') {
    return clampMinSizeMB(value);
  }
  if (k === 'pollIntervalMs') {
    return clampPollInterval(value);
  }
  return DEFAULT_CONFIG[k];
}

/** 将任意（甚至损坏的）配置对象归一化为字段齐全、类型安全的完整配置。 */
export function normalizeConfig(source) {
  const cfg = { ...DEFAULT_CONFIG };
  if (!source || typeof source !== 'object') return cfg;
  for (const [k, value] of Object.entries(source)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, k)) continue;
    cfg[k] = normalizeConfigField(k, value);
  }
  return cfg;
}

/** 将 `storage.onChanged` 增量补丁原地归一化并合并到目标配置对象中（仅处理变更键）。 */
export function applyStorageChanges(targetCfg, changes) {
  for (const [k, change] of Object.entries(changes)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, k)) continue;
    const next = change?.newValue !== undefined ? change.newValue : DEFAULT_CONFIG[k];
    targetCfg[k] = normalizeConfigField(k, next);
  }
}

export function getErrorMessage(err, fallback) {
  if (typeof err === 'string' && err) return err;
  if (err && typeof err.message === 'string' && err.message) return err.message;
  return fallback;
}

export async function hasCookiePermission() {
  if (!ext.permissions?.contains) return false;
  try {
    return await ext.permissions.contains({ permissions: ['cookies'] });
  } catch {
    return false;
  }
}

/** 唯一的配置读取入口：故意不吞掉 `storage.local.get` 异常，贯彻 Fail-Closed 原则。 */
export async function readConfig() {
  return normalizeConfig(await ext.storage.local.get(DEFAULT_CONFIG));
}

export async function saveConfig(partial) {
  await ext.storage.local.set(partial);
}
