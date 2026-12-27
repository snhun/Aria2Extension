/**
 * Regression tests for the aria2 `out` value the popup derives from a task.
 *
 * `out` is handed straight to aria2, which treats it as a path *relative to
 * --dir* and does no validation of its own (manual: "It is always relative to
 * the directory given in --dir option"). So a remote server that answers a
 * download with a URI like `http://host/%2e%2e%2f.bashrc` must not be able to
 * choose where the file lands: percent-decoding that once yields `../.bashrc`,
 * which would escape the download directory entirely.
 *
 * `fileEntryName()` used to be module-private inside popup.js and was reproduced
 * here verbatim, with a second suite asserting the copy had not drifted. It now
 * lives in src/lib/names.js and is imported directly, so these tests exercise the
 * real implementation the popup uses.
 */
import assert from 'node:assert/strict';
import { fileEntryName, uriPathPart } from '../src/lib/names.js';

const isSafeOut = (name) => typeof name === 'string'
  && !/[\\/]/.test(name)
  && name !== '.' && name !== '..'
  && !/[\r\n\0]/.test(name);

// Every one of these decodes to something that would escape --dir if it were
// passed to aria2 unchanged.
const traversalUris = [
  'http://host/%2e%2e%2f.bashrc',
  'http://host/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
  'http://host/..%2f..%2froot%2f.ssh%2fauthorized_keys',
  'http://host/%2e%2e%5c%2e%2e%5cwin.ini',
  'http://host/a%2fb',
  'http://host/a%5cb',
  'http://host/%00evil',
  'http://host/%2e%2e',
  'http://host/..',
  'http://host/.',
  'http://host/C%3A',
  'http://host/dir%2FC%3A',
];
for (const uri of traversalUris) {
  const out = fileEntryName({ uris: [{ uri }], path: '/downloads/' });
  assert.equal(isSafeOut(out), true, `fileEntryName() must not return a path for ${uri} (got ${JSON.stringify(out)})`);
}

// A URI with no path segment has no file name. Taking the basename of the whole
// URI returned the *host* ("http://mirror/" -> "mirror"), which then became both
// the displayed task title and the `out` value on retry — renaming the download
// to the server's hostname.
for (const uri of [
  'http://mirror/',
  'http://mirror',
  'https://mirror:8080/',
  'http://mirror/?a=1',
  'ftp://mirror/',
  'http://127.0.0.1/',
  'http://mirror//'
]) {
  const name = fileEntryName({ uris: [{ uri }], path: '/downloads/' });
  assert.equal(name, '', `a root-path URI must yield no name rather than its host (${uri} gave ${JSON.stringify(name)})`);
}
// ...but a real path segment still wins, and the authority is never consulted.
assert.equal(fileEntryName({ uris: [{ uri: 'http://mirror/a.bin' }], path: '/dl/' }), 'a.bin',
  'a URI with a real path segment still yields that segment');
assert.equal(fileEntryName({ uris: [{ uri: 'http://mirror/dir/a.bin' }], path: '/dl/' }), 'a.bin',
  'the basename comes from the path, not the authority');
assert.equal(fileEntryName({ uris: [{ uri: 'http://user:pw@mirror/a.bin' }], path: '/dl/' }), 'a.bin',
  'userinfo in the authority is never mistaken for a name');

// A directory-only path must never become the name: that was the original bug
// where a task with an unresolved name was re-queued with out="downloads".
assert.equal(fileEntryName({ uris: [], path: '/downloads/' }), '', 'a directory-only path yields no name');
assert.equal(fileEntryName({ uris: [], path: '/downloads/sub/' }), '', 'a nested directory-only path yields no name');
assert.equal(fileEntryName({ uris: [], path: 'C:\\downloads\\' }), '', 'a directory-only Windows path yields no name');
assert.equal(fileEntryName({ uris: [], path: '/downloads/   ' }), '', 'a directory path with trailing whitespace yields no name');
assert.equal(fileEntryName({ uris: [], path: '/downloads/\n' }), '', 'a directory path with trailing newline yields no name');
assert.equal(fileEntryName({ uris: [{ uri: 'magnet:?xt=urn:btih:abc' }], path: '/downloads/' }), '',
  'a magnet URI has no filename to offer');
assert.equal(fileEntryName({ uris: [{ uri: 'http://host/C%3A' }], path: '/downloads/' }), '',
  'a percent-encoded Windows drive letter yields no filename');

// Legitimate names must survive intact, including percent-encoded ones.
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/movie.mkv' }], path: '/dl/movie.mkv' }), 'movie.mkv',
  'a plain filename is returned as-is');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/My%20File.zip' }], path: '/dl/My File.zip' }), 'My File.zip',
  'the real file name with a space survives unchanged');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/My%20File.zip' }], path: '/dl/' }), 'My File.zip',
  'a percent-encoded space decodes to a real space when taken from the URI');
// The path is authoritative, so a percent-encoded URI only decides the name when
// there is no usable path — otherwise the decoded form is what it would have been.
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/%E7%A4%BA%E4%BE%8B.iso' }], path: '/dl/' }), '示例.iso',
  'a percent-encoded UTF-8 URI basename decodes correctly when the path is only a directory');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/file.zip?a=1&b=2#frag' }], path: '/dl/file.zip' }), 'file.zip',
  'a query string and fragment are stripped before the basename');
assert.equal(fileEntryName({ uris: [], path: 'C:\\dl\\file.bin' }), 'file.bin',
  'a Windows path yields its final segment');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/a.bin' }], path: '/dl/a.bin' }), 'a.bin',
  'a matching path and URI basename agree');

// The path is the name aria2 actually wrote, and the URI is only the *request*
// URL. A server answering `download.php?id=7` with `Content-Disposition:
// report.pdf` puts "report.pdf" in `path` and "download.php" in `uris[0].uri`.
// Preferring the URI titled the card with a URL slug and, far worse, re-queued
// Retry with out="download.php", which restarts the download from zero under a
// second name and orphans the partial file.
assert.equal(
  fileEntryName({ uris: [{ uri: 'http://h/download.php?id=7' }], path: '/dl/report.pdf' }),
  'report.pdf',
  'the on-disk path wins over the request URI basename'
);
assert.equal(
  fileEntryName({ uris: [{ uri: 'http://h/getfile?token=abc' }], path: '/dl/Movie.mkv' }),
  'Movie.mkv',
  'a query-only URI basename never overrides the real file name'
);
// ...but when the path is still only the download directory, the URI is the
// best available name and is used as the fallback.
assert.equal(
  fileEntryName({ uris: [{ uri: 'http://h/movie.mkv' }], path: '/dl/' }),
  'movie.mkv',
  'a directory-only path falls back to the URI basename'
);

// Malformed input degrades to '' rather than throwing.
assert.equal(fileEntryName({}), '', 'an empty file entry yields no name');
assert.equal(fileEntryName(null), '', 'a null file entry yields no name');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/%ZZ.bin' }], path: '/dl/' }), '%ZZ.bin',
  'an undecodable escape falls back to the raw URI basename');

// The two properties the deleted popup-source suite used to assert on the *source
// text*: decoding happens before the basename reduction, and what is returned is
// the reduced value. Stated here as behaviour, against the real implementation.
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/a%2Fb.bin' }], path: '/dl/' }), 'b.bin',
  'decoding happens before the basename reduction, so %2f cannot escape --dir');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/a%2e%2e%2fb.bin' }], path: '/dl/' }), 'b.bin',
  'a decoded dot segment is reduced to the bare final segment');
// uriPathPart() is exported for the same reason: the authority must be stripped
// before a basename is taken, or a root request is named after its host.
assert.equal(uriPathPart('http://mirror/'), '/', 'a root URL keeps only its path');
assert.equal(uriPathPart('http://mirror'), '', 'a URL with no path has no path component');
assert.equal(uriPathPart('magnet:?xt=urn:btih:abc'), 'magnet:', 'a non-hierarchical URI is returned unchanged');
assert.equal(uriPathPart('http://h/a.bin?x=1#f'), '/a.bin', 'the query and fragment are stripped');

console.log('ALL TESTS PASSED: popup (aria2 `out` derivation — traversal and dot-segment URIs reduced to a bare final segment, directory-only, magnet and root-path URIs yield no name instead of the host, percent-encoded/UTF-8/query/Windows names preserved, malformed input degrades to empty)');
