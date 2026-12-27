/**
 * Tests for src/lib/headers.js — the memory-only store that remembers the request
 * headers an intercepted download was queued with, so a retry can replay them.
 *
 * aria2 keeps those headers only inside the task, and `aria2.getOption` does not
 * answer for a *stopped* gid, so without this store a retry of a Referer- or
 * cookie-gated download failed again every time.
 *
 * The store reads `ext` (captured by lib/ext.js when it is first imported), so the
 * fake browser global has to be installed before the import — which is why this
 * lives in its own process rather than inside tests/ext.test.mjs.
 */
import assert from 'node:assert/strict';

const session = {};
const sessionArea = {
  get: async (key) => (typeof key === 'string' ? (key in session ? { [key]: session[key] } : {}) : { ...session }),
  set: async (patch) => { Object.assign(session, patch); }
};
globalThis.chrome = { storage: { session: sessionArea } };

const { rememberTaskHeaders, readTaskHeaders, forgetTaskHeaders, forgetTaskHeadersMany, clearTaskHeaders } = await import('../src/lib/headers.js');

assert.deepEqual(await readTaskHeaders('g1'), [], 'an unknown gid has no remembered headers');
assert.equal(await rememberTaskHeaders('g1', []), false, 'nothing to remember is not stored');
assert.equal(await rememberTaskHeaders('g1', ['Referer: https://a/', 'Cookie: sid=1']), true,
  'the headers an intercepted download was queued with are stored');
assert.deepEqual(await readTaskHeaders('g1'), ['Referer: https://a/', 'Cookie: sid=1'],
  'and read back for the retry, in order');

// A retry carries them over to the new gid, so a second failure can be retried too.
await rememberTaskHeaders('g2', await readTaskHeaders('g1'));
assert.deepEqual(await readTaskHeaders('g2'), ['Referer: https://a/', 'Cookie: sid=1'],
  'the retry chain keeps the headers under the new gid');

// Two writes landing together must not lose each other (serialised writes).
await Promise.all([
  rememberTaskHeaders('g3', ['Referer: https://c/']),
  rememberTaskHeaders('g4', ['Referer: https://d/'])
]);
assert.deepEqual(await readTaskHeaders('g3'), ['Referer: https://c/'], 'a concurrent write is kept');
assert.deepEqual(await readTaskHeaders('g4'), ['Referer: https://d/'], 'and so is its sibling');

// Bounded: the oldest entries fall out.
for (let i = 0; i < 60; i++) await rememberTaskHeaders(`bulk${i}`, ['Referer: https://bulk/']);
assert.deepEqual(await readTaskHeaders('g1'), [], 'the store is capped, so the oldest entries are dropped');
assert.deepEqual(await readTaskHeaders('bulk59'), ['Referer: https://bulk/'], 'and the newest are kept');

// An entry older than the TTL is ignored rather than replayed.
session.aria2TaskHeaders.old = { h: ['Referer: https://old/'], at: Date.now() - 8 * 24 * 60 * 60 * 1000 };
assert.deepEqual(await readTaskHeaders('old'), [], 'an entry older than the TTL is ignored');

// A malformed entry must not throw or leak into a retry.
session.aria2TaskHeaders.bad = { h: 'not-an-array', at: Date.now() };
assert.deepEqual(await readTaskHeaders('bad'), [], 'a malformed entry reads as no headers');

// Deleting a task drops what was captured for it, and turning cookie forwarding
// off drops everything.
await rememberTaskHeaders('keep', ['Referer: https://keep/']);
assert.equal(await forgetTaskHeaders('keep'), true, 'a deleted task\'s headers are dropped');
assert.deepEqual(await readTaskHeaders('keep'), [], 'and read back as nothing');
assert.equal(await forgetTaskHeaders('never-stored'), true, 'forgetting an unknown gid is a no-op success');
await rememberTaskHeaders('batch1', ['Referer: https://b1/']);
await rememberTaskHeaders('batch2', ['Referer: https://b2/']);
await rememberTaskHeaders('stay', ['Referer: https://stay/']);
assert.equal(await forgetTaskHeadersMany(['batch1', 'batch2', 'missing']), true, 'batch forget removes multiple gids atomically');
assert.deepEqual(await readTaskHeaders('batch1'), [], 'batch1 is removed');
assert.deepEqual(await readTaskHeaders('batch2'), [], 'batch2 is removed');
assert.deepEqual(await readTaskHeaders('stay'), ['Referer: https://stay/'], 'unrelated entries survive batch forget');
assert.equal(await clearTaskHeaders(), true, 'the whole store can be cleared');
assert.deepEqual(await readTaskHeaders('bulk59'), [], 'and nothing survives it');

// A hung area must not leave a retry (or the serialised write chain) waiting.
let stuck = true;
globalThis.chrome.storage.session = {
  get: async () => (stuck ? new Promise(() => {}) : {}),
  set: async () => (stuck ? new Promise(() => {}) : undefined)
};
const hung = await import('../src/lib/headers.js?hung-area=1');
const startedAt = Date.now();
assert.deepEqual(await hung.readTaskHeaders('g1'), [], 'a hung read resolves as no headers');
assert.equal(await hung.rememberTaskHeaders('g1', ['Referer: https://a/']), false,
  'a hung write resolves as false instead of blocking the chain');
assert.ok(Date.now() - startedAt < 5000, 'and both are bounded (they took ' + (Date.now() - startedAt) + 'ms)');

// A browser without storage.session degrades to "no headers", never an error.
globalThis.chrome.storage.session = undefined;
assert.equal(await rememberTaskHeaders('g1', ['Referer: https://a/']), false,
  'without storage.session nothing is stored');
assert.deepEqual(await readTaskHeaders('g1'), [], 'and nothing is read');

// A throwing area must not break the retry path either.
globalThis.chrome.storage.session = {
  get: async () => { throw new Error('session unavailable'); },
  set: async () => { throw new Error('session unavailable'); }
};
assert.deepEqual(await readTaskHeaders('g1'), [], 'a throwing session area reads as no headers');
assert.equal(await rememberTaskHeaders('g1', ['Referer: https://a/']), false,
  'and a failing write reports false instead of rejecting');

// A read failure during rememberTaskHeaders must NOT clobber existing entries.
{
  const preserved = { aria2TaskHeaders: { existing: { h: ['Referer: https://keep/'], at: Date.now() } } };
  let writes = 0;
  globalThis.chrome.storage.session = {
    get: async () => { throw new Error('transient read error'); },
    set: async (patch) => { writes++; Object.assign(preserved, patch); }
  };
  const safeMod = await import('../src/lib/headers.js?no-clobber=1');
  assert.equal(await safeMod.rememberTaskHeaders('new1', ['Referer: https://new/']), false,
    'a failed read aborts the write instead of clobbering existing entries');
  assert.equal(writes, 0, 'no set() is issued when readStore fails');
  assert.ok(preserved.aria2TaskHeaders.existing, 'existing headers remain intact');
}

// readTaskHeaders waits for an in-flight clearTaskHeaders so cleared cookies are never replayed.
{
  const mem = { aria2TaskHeaders: { g1: { h: ['Cookie: sid=secret'], at: Date.now() } } };
  let releaseClear = null;
  globalThis.chrome.storage.session = {
    get: async (key) => ({ [key]: mem[key] }),
    set: async (patch) => {
      await new Promise((r) => { releaseClear = r; });
      Object.assign(mem, patch);
    }
  };
  const linearMod = await import('../src/lib/headers.js?linear=1');
  const clearP = linearMod.clearTaskHeaders();
  const readP = linearMod.readTaskHeaders('g1');
  await new Promise((r) => setTimeout(r, 15));
  releaseClear();
  await clearP;
  assert.deepEqual(await readP, [], 'readTaskHeaders observes the completed clearTaskHeaders');
}
// forgetTaskHeadersMany short-circuits on an empty store and persists pruning of expired entries.
{
  const staleAt = Date.now() - 25 * 60 * 60 * 1000;
  const mem = { aria2TaskHeaders: {} };
  let writes = 0;
  globalThis.chrome.storage.session = {
    get: async (key) => ({ [key]: mem[key] }),
    set: async (patch) => { writes++; Object.assign(mem, patch); }
  };
  const pruneMod = await import('../src/lib/headers.js?prune-forget=1');
  assert.equal(await pruneMod.forgetTaskHeadersMany(['missing']), true, 'empty store returns true');
  assert.equal(writes, 0, 'empty store avoids unnecessary set()');

  mem.aria2TaskHeaders = { expired: { h: ['Cookie: old=1'], at: staleAt } };
  assert.equal(await pruneMod.forgetTaskHeadersMany(['other']), true, 'pruning expired entry returns true');
  assert.equal(writes, 1, 'expired entry eviction is persisted even when target gid was absent');
  assert.deepEqual(mem.aria2TaskHeaders, {}, 'expired entry is removed from storage.session');
}
delete globalThis.chrome;

console.log('ALL TESTS PASSED: headers (the intercepted-request headers are remembered per gid in memory-only session storage so a retry can replay them, carried over to the gid a retry creates, serialised against concurrent writes, capped and TTL-bounded, and degrading to "no headers" on a browser without storage.session or on a throwing area)');
