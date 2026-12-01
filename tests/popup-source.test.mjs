/**
 * Guards the copies of module-private popup helpers kept in tests/.
 *
 * `tests/popup.test.mjs` reproduces `fileEntryName()` verbatim because it is
 * private to src/popup.js. That is only honest while the two really match, so
 * this test fails loudly the moment popup.js changes shape without the copy
 * being updated.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const popupSrc = fs.readFileSync(path.join(ROOT, 'src/popup.js'), 'utf8');
const testSrc = fs.readFileSync(path.join(ROOT, 'tests/popup.test.mjs'), 'utf8');

/** Extract the body of a top-level `function name(...) { ... }` declaration. */
function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `src/popup.js must still declare ${name}()`);
  const open = source.indexOf('{', start);
  assert.notEqual(open, -1, `${name}() must have a body`);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`${name}() body is unbalanced`);
}

const realBody = functionBody(popupSrc, 'fileEntryName');
const copyBody = functionBody(testSrc, 'fileEntryName');

// Compare with comments and all whitespace removed: comments and indentation may
// legitimately differ between the two, the executable shape may not.
const squash = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/[^\n]*/g, '')
  .replace(/\s+/g, '');
assert.equal(squash(copyBody), squash(realBody),
  'tests/popup.test.mjs:fileEntryName() has drifted from src/popup.js — update the copy');
// fileEntryName() now delegates the authority stripping to uriPathPart(), so that
// helper needs the same guard: a drift there would silently reintroduce the
// host-as-filename bug the copy in popup.test.mjs is meant to catch.
assert.equal(
  squash(functionBody(testSrc, 'uriPathPart')),
  squash(functionBody(popupSrc, 'uriPathPart')),
  'tests/popup.test.mjs:uriPathPart() has drifted from src/popup.js — update the copy'
);

// The security property the copy exists to protect: decoding happens BEFORE the
// basename reduction, and the reduced value is what gets returned.
assert.match(realBody, /decodeURIComponent\(/, 'fileEntryName() must still decode the URI basename');
assert.match(realBody, /extractFilename\(decoded\)/,
  'fileEntryName() must reduce the *decoded* value, otherwise %2f escapes the basename');

console.log('ALL TESTS PASSED: popup-source (fileEntryName() and uriPathPart() copies match src/popup.js byte-for-byte modulo whitespace, and still reduce the decoded value)');
