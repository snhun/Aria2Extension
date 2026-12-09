import { extractFilename } from './ext.js';

/** Aria2 sends numbers as strings; anything unexpected becomes an empty string. */
function text(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * The path component of a URI, with the query, fragment and authority removed.
 *
 * `extractFilename('http://mirror/')` returns "mirror" because the URL's
 * authority looks like a path segment once the scheme is gone. Splitting the
 * path off explicitly is what keeps a root request from being named after its
 * host. A non-hierarchical URI (magnet:) has no authority to strip.
 */
export function uriPathPart(uri) {
  const withoutQuery = uri.split(/[?#]/)[0];
  const schemeMatch = /^[a-z][a-z0-9+.-]*:\/\//i.exec(withoutQuery);
  if (!schemeMatch) return withoutQuery;
  const afterScheme = withoutQuery.slice(schemeMatch[0].length);
  // The authority ends at the first `/`; with no `/` there is no path at all.
  const slash = afterScheme.indexOf('/');
  return slash === -1 ? '' : afterScheme.slice(slash);
}

/**
 * The file name aria2 will use, taken from the *file entry* rather than its path.
 *
 * `files[0].path` is the name aria2 actually writes: the manual defines it as
 * "the value of the path key of the first struct whose selected key is true in
 * the response of aria2.getFiles", and it may change during an HTTP download
 * "because of redirection or Content-Disposition header". That is exactly what
 * the extension wants, because `background.js` passes the browser's filename as
 * `out` in the first place.
 *
 * `files[0].uris[0].uri` is NOT that name — it is the *original request* URI
 * (the manual's own example pairs `path: "/downloads/file"` with
 * `uri: "http://example.org/file"`). For a server that answers
 * `download.php?id=7` with `Content-Disposition: report.pdf`, the URI basename
 * is "download.php" while the file on disk is "report.pdf". Preferring the URI
 * therefore titled the card with a URL slug and, far worse, re-queued Retry with
 * `out=download.php`: aria2 keys resumption off `<path>.aria2`, so the retry
 * started a *second* file from zero and orphaned the partial one.
 *
 * So the path is consulted first — but only when it actually names a file rather
 * than a directory, because an unresolved task reports just the download
 * directory (`/downloads/`) and `extractFilename()` would hand back "downloads".
 * The URI is the fallback for a task whose path is still a directory.
 *
 * SECURITY: this value can be handed to aria2 as `out`, and aria2 treats `out`
 * as a path relative to `--dir` with no validation of its own (manual: "always
 * relative to the directory given in --dir"). A URI such as
 * `http://host/%2e%2e%2f.bashrc` percent-decodes to `../.bashrc` and would let a
 * remote server choose where the file lands. So the result is reduced to a bare
 * final segment, and anything that is still not a plain file name is dropped.
 *
 * A URI whose path is empty or `/` has no file name at all: `extractFilename()`
 * would then hand back the *host* (`http://mirror/` -> "mirror"), which became
 * both the task title and the `out` value on retry — renaming the download to
 * the server's hostname. The authority must be stripped before taking the
 * basename so only a real path segment can ever be returned.
 */
export function fileEntryName(file) {
  // The on-disk name wins: it is what aria2 wrote and what a retry must reuse.
  // `path` is a directory when it ends in a separator; extractFilename() strips
  // that and would hand back the directory name, so check the raw value first.
  const rawPath = text(file?.path);
  if (rawPath && !/[\\/]$/.test(rawPath)) {
    const fromPath = extractFilename(rawPath);
    // `extractFilename()` already rejects "." / ".." / empty, but a bare drive
    // letter ("C:") is still not a file name.
    if (fromPath && !fromPath.endsWith(':')) return fromPath;
  }
  // Fall back to the request URI: it at least names the resource when the path
  // is still only the download directory.
  const uriName = text(file?.uris?.[0]?.uri);
  if (uriName) {
    const base = extractFilename(uriPathPart(uriName));
    if (base && !base.endsWith(':')) {
      let decoded = base;
      try {
        decoded = decodeURIComponent(base);
      } catch {}
      // Re-run the basename reduction *after* decoding, then re-check: decoding
      // can reintroduce separators (`%2f`), dot segments and control characters
      // that the raw URI never contained.
      const safe = extractFilename(decoded);
      if (safe) return safe;
    }
  }
  return '';
}
