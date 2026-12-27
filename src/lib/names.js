/**
 * 文件名提取模块（从 Aria2 `files[0]` 记录推导安全文件名）。
 *
 * 【第一性原理】
 * 1. 磁盘上的真实路径（`files[0].path`）优先于请求 URI（`files[0].uris[0].uri`）：
 *    服务器常通过 `Content-Disposition` 或重定向把 `download.php?id=7` 写成 `report.pdf`。
 *    因为 Aria2 断点续传依赖 `<path>.aria2`，重试时若错用 URI 里的 `download.php` 作为 `out`，
 *    就会新建第二个文件从零下载、把已下载的一半变成孤儿。
 * 2. 安全边界（防路径穿越）：返回值可能被直接传给 Aria2 的 `out` 参数（相对 `--dir`）。
 *    对 URI 解码后必须再次剥离路径分隔符与 `.`/`..`，防止 `%2e%2e%2f.bashrc` 逃逸出下载目录。
 */
import { extractFilename, safeDecodeURIComponent } from './ext.js';

const QUERY_OR_HASH_RE = /[?#]/;
const SCHEME_SEP_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const CTRL_CHARS_RE = /[\r\n\0]+/g;

function asString(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * 提取 URI 的纯路径部分（去掉协议、主机 authority、查询参数与片段）。
 * 目的：防止 `http://mirror/` 这类根路径被 `extractFilename` 误提取成主机名 `"mirror"`。
 */
export function uriPathPart(uri) {
  const cut = uri.search(QUERY_OR_HASH_RE);
  const withoutQuery = cut === -1 ? uri : uri.slice(0, cut);
  const schemeMatch = SCHEME_SEP_RE.exec(withoutQuery);
  if (!schemeMatch) return withoutQuery;
  const afterScheme = withoutQuery.slice(schemeMatch[0].length);
  const slash = afterScheme.indexOf('/');
  return slash === -1 ? '' : afterScheme.slice(slash);
}

/**
 * 从 Aria2 的单个 file 对象中提取安全的裸文件名。
 * - 先看 `file.path`（排除以 `/` 或 `\` 结尾的纯目录路径及 Windows 盘符 `C:`）；
 * - 尚未确定落盘名时，回退到 `file.uris[0].uri` 的路径末尾并做二次安全解码。
 */
export function fileEntryName(file) {
  const rawPath = asString(file?.path).replace(CTRL_CHARS_RE, '').trim();
  if (rawPath) {
    const last = rawPath.charCodeAt(rawPath.length - 1);
    if (last !== 47 /* / */ && last !== 92 /* \ */) {
      const fromPath = extractFilename(rawPath);
      if (fromPath && !fromPath.endsWith(':')) return fromPath;
    }
  }

  const uriName = asString(file?.uris?.[0]?.uri);
  if (uriName) {
    const base = extractFilename(uriPathPart(uriName));
    if (base && !base.endsWith(':')) {
      const decoded = safeDecodeURIComponent(base);
      // 解码可能还原出 `%2f`、`.`/`..`、`C:` 盘符或控制字符，必须再次收口为纯文件名。
      const safe = extractFilename(decoded);
      if (safe && !safe.endsWith(':')) return safe;
    }
  }
  return '';
}
