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
 * `fileEntryName()` is module-private inside popup.js, so it is reproduced here
 * verbatim. `tests/popup-source.test.mjs` asserts the two stay in sync.
 */
import assert from 'node:assert/strict';
import { extractFilename } from '../src/lib/ext.js';

const text = (value) => (typeof value === 'string' ? value : '');

// --- verbatim copy of src/popup.js:fileEntryName() -------------------------
function fileEntryName(file) {
  const uriName = text(file?.uris?.[0]?.uri);
  if (uriName) {
    const base = extractFilename(uriName.split(/[?#]/)[0]);
    if (base && !base.endsWith(':')) {
      let decoded = base;
      try {
        decoded = decodeURIComponent(base);
      } catch {}
      const safe = extractFilename(decoded);
      if (safe) return safe;
    }
  }
  const rawPath = text(file?.path);
  if (!rawPath || /[\\/]$/.test(rawPath)) return '';
  return extractFilename(rawPath);
}
// --------------------------------------------------------------------------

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
];
for (const uri of traversalUris) {
  const out = fileEntryName({ uris: [{ uri }], path: '/downloads/' });
  assert.equal(isSafeOut(out), true, `fileEntryName() must not return a path for ${uri} (got ${JSON.stringify(out)})`);
}

// A directory-only path must never become the name: that was the original bug
// where a task with an unresolved name was re-queued with out="downloads".
assert.equal(fileEntryName({ uris: [], path: '/downloads/' }), '', 'a directory-only path yields no name');
assert.equal(fileEntryName({ uris: [], path: '/downloads/sub/' }), '', 'a nested directory-only path yields no name');
assert.equal(fileEntryName({ uris: [], path: 'C:\\downloads\\' }), '', 'a directory-only Windows path yields no name');
assert.equal(fileEntryName({ uris: [{ uri: 'magnet:?xt=urn:btih:abc' }], path: '/downloads/' }), '',
  'a magnet URI has no filename to offer');

// Legitimate names must survive intact, including percent-encoded ones.
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/movie.mkv' }], path: '/dl/movie.mkv' }), 'movie.mkv',
  'a plain filename is returned as-is');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/My%20File.zip' }], path: '/dl/My File.zip' }), 'My File.zip',
  'a percent-encoded space decodes to a real space');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/%E7%A4%BA%E4%BE%8B.iso' }], path: '/dl/x.iso' }), '示例.iso',
  'a percent-encoded UTF-8 name decodes correctly');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/file.zip?a=1&b=2#frag' }], path: '/dl/file.zip' }), 'file.zip',
  'a query string and fragment are stripped before the basename');
assert.equal(fileEntryName({ uris: [], path: 'C:\\dl\\file.bin' }), 'file.bin',
  'a Windows path yields its final segment');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/a.bin' }], path: '/dl/a.bin' }), 'a.bin',
  'the URI is preferred over the path');

// Malformed input degrades to '' rather than throwing.
assert.equal(fileEntryName({}), '', 'an empty file entry yields no name');
assert.equal(fileEntryName(null), '', 'a null file entry yields no name');
assert.equal(fileEntryName({ uris: [{ uri: 'http://h/%ZZ.bin' }], path: '/dl/x.bin' }), '%ZZ.bin',
  'an undecodable escape falls back to the raw basename');

console.log('ALL TESTS PASSED: popup (aria2 `out` derivation — traversal and dot-segment URIs reduced to a bare final segment, directory-only and magnet paths yield no name, percent-encoded/UTF-8/query/Windows names preserved, malformed input degrades to empty)');
