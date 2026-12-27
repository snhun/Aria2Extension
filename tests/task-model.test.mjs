import assert from 'node:assert/strict';

import { resolveWithTimeout, rejectAfterTimeout, sleepAbortable, withAbortBudget } from '../src/lib/async.js';
import { safeDecodeURIComponent } from '../src/lib/ext.js';
import {
  asString,
  compactDetail,
  describeFailure,
  formatBytes,
  formatEta,
  getTaskName,
  isFallbackName,
  isPlaceholderName,
  isSeeding,
  isUsableDetail,
  magnetDisplayName,
  splitLinks,
  stripPlaceholderName,
  taskNameSignature,
  toBase64
} from '../src/lib/task-model.js';
import {
  DETAIL_BATCH_SIZE,
  MAX_TORRENT_DETAILS_PER_POLL,
  TaskDetailCache
} from '../src/lib/detail-cache.js';

// 1. async.js: resolveWithTimeout, rejectAfterTimeout & sleepAbortable
{
  const fast = await resolveWithTimeout(Promise.resolve('ok'), 100, () => 'fallback');
  assert.equal(fast, 'ok');

  const rejected = await resolveWithTimeout(Promise.reject(new Error('boom')), 100, () => 'fallback');
  assert.equal(rejected, 'fallback');

  let fallbackCalls = 0;
  let lateReject = null;
  const timedOut = await resolveWithTimeout(
    new Promise((_, reject) => { lateReject = reject; }),
    15,
    () => { fallbackCalls++; return 'expired'; }
  );
  assert.equal(timedOut, 'expired');
  lateReject(new Error('late'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fallbackCalls, 1);

  const strictOk = await rejectAfterTimeout(Promise.resolve(42), 100, 'timeout');
  assert.equal(strictOk, 42);

  await assert.rejects(
    rejectAfterTimeout(new Promise(() => {}), 15, 'strict timeout'),
    /strict timeout/
  );

  await assert.rejects(
    rejectAfterTimeout(Promise.reject(new Error('inner')), 100, 'strict timeout'),
    /inner/
  );

  // sleepAbortable: normal finish, pre-aborted signal, and mid-sleep abort
  const t0 = Date.now();
  await sleepAbortable(15);
  assert.ok(Date.now() - t0 >= 10);

  const preAborted = new AbortController();
  preAborted.abort();
  const t1 = Date.now();
  await sleepAbortable(5000, preAborted.signal);
  assert.ok(Date.now() - t1 < 50);

  const midAbort = new AbortController();
  setTimeout(() => midAbort.abort(), 15);
  const t2 = Date.now();
  await sleepAbortable(5000, midAbort.signal);
  assert.ok(Date.now() - t2 < 200);

  // withAbortBudget: aborts signal after completion and aborts when budget expires
  let capturedSignal = null;
  const val = await withAbortBudget(200, async (sig) => {
    capturedSignal = sig;
    assert.equal(sig.aborted, false);
    return 'done';
  });
  assert.equal(val, 'done');
  assert.equal(capturedSignal.aborted, true);

  let expiredAborted = false;
  await withAbortBudget(15, async (sig) => {
    await sleepAbortable(5000, sig);
    expiredAborted = sig.aborted;
  });
  assert.equal(expiredAborted, true);
}

// 2. ext.js: safeDecodeURIComponent
{
  assert.equal(safeDecodeURIComponent('hello%20world'), 'hello world');
  assert.equal(safeDecodeURIComponent('%E4%B8%AD%E6%96%87'), '中文');
  assert.equal(safeDecodeURIComponent('%E0%A4%A'), '%E0%A4%A');
  assert.equal(safeDecodeURIComponent(''), '');
}

// 3. task-model.js: pure domain helpers
{
  assert.equal(asString('abc'), 'abc');
  assert.equal(asString(123), '');
  assert.equal(asString(null), '');

  assert.equal(isPlaceholderName('[METADATA]Ubuntu'), true);
  assert.equal(isPlaceholderName('Ubuntu'), false);
  assert.equal(stripPlaceholderName('[METADATA] Ubuntu.iso '), 'Ubuntu.iso');
  assert.equal(stripPlaceholderName('plain.zip'), 'plain.zip');

  // formatBytes rounding promotion boundary: 1 MiB - 1 byte must promote to 1.0 MB, never 1024.0 KB
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-50), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1024 * 1024 - 1), '1.0 MB');
  assert.equal(formatBytes(1024 ** 3), '1.0 GB');

  // formatEta: zero/invalid/completed/seconds/minutes/hours/days/overflow
  assert.equal(formatEta(1000, 0, 0), '');
  assert.equal(formatEta(0, 0, 100), '');
  assert.equal(formatEta(1000, 1000, 100), '');
  assert.equal(formatEta(1000, 500, 100), '5s');
  assert.equal(formatEta(6500, 0, 100), '1m 05s');
  assert.equal(formatEta(12000, 0, 100), '2m 00s');
  assert.equal(formatEta(366000, 0, 100), '1h 01m');
  assert.equal(formatEta(9000000, 0, 100), '1d 01h');
  assert.equal(formatEta(100 * 86400 * 100, 0, 100), '>99d');

  // isSeeding: prefers explicit seeder flag, falls back to 100% active torrent
  assert.equal(isSeeding({ bittorrent: {}, totalLength: '100', completedLength: '100', seeder: 'true' }, 'active'), true);
  assert.equal(isSeeding({ bittorrent: {}, totalLength: '100', completedLength: '100', seeder: 'false' }, 'active'), false);
  assert.equal(isSeeding({ bittorrent: {}, totalLength: '100', completedLength: '100' }, 'active'), true);
  assert.equal(isSeeding({ bittorrent: {}, totalLength: '100', completedLength: '50', seeder: 'true' }, 'active'), false);
  assert.equal(isSeeding({ bittorrent: {}, totalLength: '100', completedLength: '100', seeder: 'true' }, 'paused'), false);
  assert.equal(isSeeding({ totalLength: '100', completedLength: '100', seeder: 'true' }, 'active'), false);

  // magnetDisplayName & getTaskName priority
  assert.equal(magnetDisplayName('magnet:?xt=urn:btih:abc&dn=Linux+ISO'), 'Linux ISO');
  assert.equal(magnetDisplayName('https://example.com/a.zip'), '');

  assert.equal(getTaskName({ gid: '1', bittorrent: { info: { name: 'Arch.iso' } } }), 'Arch.iso');
  assert.equal(getTaskName({ gid: '2', files: [{ path: '/dl/report.pdf', uris: [{ uri: 'https://a.com/dl?id=1' }] }] }), 'report.pdf');
  assert.equal(getTaskName({ gid: '3', files: [{ path: '/dl/[METADATA]hash', uris: [{ uri: 'magnet:?xt=urn:btih:123&dn=MyPack' }] }] }), 'MyPack');
  assert.equal(getTaskName({ gid: '4', files: [{ path: '/dl/[METADATA]deadbeef', uris: [] }] }), 'deadbeef');
  assert.equal(getTaskName({ gid: '5', files: [{ path: '/dl/', uris: [{ uri: 'https://mirror.example/' }] }] }), 'mirror.example');
  assert.equal(getTaskName({ gid: '0123456789abcdef' }), '0123456789abcdef');

  assert.equal(isFallbackName({ gid: 'g1' }), true);
  assert.equal(isFallbackName({ gid: 'g2', bittorrent: { info: { name: 'Real.iso' } } }), false);
  assert.equal(isFallbackName({ gid: 'g3', files: [{ path: '/dl/a.zip', uris: [] }] }), false);
  assert.equal(taskNameSignature({ files: [{ path: '/a', uris: [{ uri: 'http://x/a' }] }] }), '\u0000/a\u0000http://x/a');

  // describeFailure: prefers errorMessage, falls back to errorCode key/code
  assert.equal(describeFailure({ errorMessage: 'Disk full', errorCode: '9' }), 'Disk full');
  assert.equal(describeFailure({ errorMessage: '', errorCode: '0' }), '');
  assert.ok(describeFailure({ errorMessage: '', errorCode: '9' }).includes('errCode'));

  // compactDetail & isUsableDetail
  assert.equal(isUsableDetail(null), false);
  assert.equal(isUsableDetail({ files: [] }), false);
  assert.equal(isUsableDetail({ files: [{}] }), true);

  const compacted = compactDetail({
    files: [
      { path: '/dl/f1.bin', uris: [{ uri: 'https://cdn.example/f1.bin' }, { uri: 'https://cdn.example/f1.bin' }, { uri: '' }] },
      { path: '/dl/f2.bin', uris: [{ uri: 'magnet:?xt=urn:btih:abcdef' }] }
    ]
  });
  assert.equal(compacted.files.length, 1);
  assert.deepEqual(compacted.files[0].uris, [{ uri: 'https://cdn.example/f1.bin' }]);
  assert.equal(compacted.fileCount, 2);
  assert.equal(compacted.magnet, 'magnet:?xt=urn:btih:abcdef');
  assert.equal(compactDetail({ files: [null] }), null);

  // splitLinks: preserves spaces inside URLs, splits on newline and whitespace+scheme, ignores # comments
  assert.deepEqual(
    splitLinks('# comment http://ignored.example/x.zip\nhttps://a.com/my file.pdf https://b.com/2.zip\n\nmagnet:?xt=urn:btih:1'),
    ['https://a.com/my file.pdf', 'https://b.com/2.zip', 'magnet:?xt=urn:btih:1']
  );

  // toBase64
  assert.equal(toBase64(new Uint8Array([72, 105, 33])), 'SGkh');
}

// 4. detail-cache.js: TaskDetailCache scheduling, staleness, rotation, and backoff
{
  const cache = new TaskDetailCache();
  assert.equal(DETAIL_BATCH_SIZE, 96);
  assert.equal(MAX_TORRENT_DETAILS_PER_POLL, 4);

  const tasks = [
    { gid: 'http1', item: { gid: 'http1', status: 'active' } },
    { gid: 'bt1', item: { gid: 'bt1', status: 'active', bittorrent: { info: { name: 'Ubuntu' } } } },
    { gid: 'err1', item: { gid: 'err1', status: 'error', bittorrent: { info: { name: 'FailBT' } } } }
  ];

  // Poll 1: http1 needs name, err1 needs retry URI, healthy bt1 needs nothing
  const batch1 = cache.planFetch(tasks, () => '', 1);
  assert.deepEqual(batch1, ['http1', 'err1']);

  const updatedGids = new Set();
  const gained = cache.ingest(batch1, new Map([
    ['http1', { files: [{ path: '/dl/file.zip', uris: [{ uri: 'https://a.com/file.zip' }] }] }],
    ['err1', { files: [] }] // empty files = not ready yet, counts as attempt 1
  ]), updatedGids);
  assert.equal(gained, true);
  assert.deepEqual([...updatedGids], ['http1']);
  assert.equal(cache.get('http1')?.files[0].path, '/dl/file.zip');
  assert.equal(cache.isStale('http1'), false);

  // Status transition on http1 marks it stale while retaining previous entry for smooth rendering
  const batch2 = cache.planFetch(
    [{ gid: 'http1', item: { gid: 'http1', status: 'error' } }],
    (gid) => (gid === 'http1' ? 'active' : ''),
    2
  );
  assert.deepEqual(batch2, ['http1']);
  assert.equal(cache.isStale('http1'), true);
  assert.equal(cache.get('http1')?.files[0].path, '/dl/file.zip');

  // Batch network failure triggers exponential backoff (1, 2, 4, 8 polls)
  cache.recordBatchFailure(2);
  assert.equal(cache.canFetchBatch(2), false);
  assert.equal(cache.canFetchBatch(3), true);
  cache.recordBatchFailure(3);
  assert.equal(cache.canFetchBatch(4), false);
  assert.equal(cache.canFetchBatch(5), true);

  // Torrent rotation prevents starvation when > MAX_TORRENT_DETAILS_PER_POLL errored torrents exist,
  // and batch backoff must preserve rotation order + still run status-transition staleness detection.
  cache.resetAll();
  const manyTorrents = Array.from({ length: 6 }, (_, i) => ({
    gid: `t${i}`,
    item: { gid: `t${i}`, status: 'error', bittorrent: { info: { name: `T${i}` } } }
  }));
  const firstWave = cache.planFetch(manyTorrents, () => '', 1);
  assert.deepEqual(firstWave, ['t0', 't1', 't2', 't3']);

  // Trigger 2-poll backoff at poll 1 -> poll 2 is skipped without mutating rotation order
  cache.recordBatchFailure(1);
  cache.recordBatchFailure(1);
  const skipped = cache.planFetch(manyTorrents, () => '', 2);
  assert.deepEqual(skipped, []);

  // Once backoff expires at poll 3, t4 and t5 must still lead the next wave
  const secondWave = cache.planFetch(manyTorrents, () => '', 3);
  assert.deepEqual(secondWave.slice(0, 2), ['t4', 't5']);
}

// FTP root-path URLs fall back to their hostname instead of raw gid.
assert.equal(
  getTaskName({ gid: 'abcdef0123456789', files: [{ path: '', uris: [{ uri: 'ftp://ftp.example.com/' }] }] }),
  'ftp.example.com',
  'getTaskName falls back to FTP hostname'
);

// When non-torrent tasks already fill DETAIL_BATCH_SIZE, torrents are not falsely marked as asked.
{
  const cache = new TaskDetailCache();
  const nonTorrents = Array.from({ length: 96 }, (_, i) => ({
    gid: `n${i}`,
    item: { gid: `n${i}`, status: 'active' }
  }));
  const torrents = Array.from({ length: 4 }, (_, i) => ({
    gid: `t${i}`,
    item: { gid: `t${i}`, status: 'error', bittorrent: { info: { name: `T${i}` } } }
  }));
  const wave1 = cache.planFetch([...nonTorrents, ...torrents], () => '', 1);
  assert.equal(wave1.length, 96, 'batch stays capped at DETAIL_BATCH_SIZE');
  assert.equal(wave1.some((g) => g.startsWith('t')), false, 'no torrents fit in saturated batch');
  // Next poll with only torrents: t0..t3 must all be treated as unasked (not deferred).
  const wave2 = cache.planFetch(torrents, () => '', 2);
  assert.deepEqual(wave2, ['t0', 't1', 't2', 't3'], 'unsent torrents were not falsely deferred');
}
// Timer overflow & NaN guards in async.js: Infinity does not fire in 0ms; NaN sleep resolves immediately.
assert.equal(await sleepAbortable(NaN), true, 'sleepAbortable(NaN) resolves immediately instead of scheduling NaN ms');
assert.equal(
  await resolveWithTimeout(Promise.resolve('ok'), Infinity, () => 'fallback'),
  'ok',
  'resolveWithTimeout(p, Infinity) clamps to safe 32-bit timer max instead of overflowing to 0ms'
);

// Zero-spread getTaskName(task, detail) uses detail.files without mutating or cloning task.
assert.equal(
  getTaskName(
    { gid: 'g1' },
    { files: [{ path: '/dl/archive.tar.gz', uris: [] }] }
  ),
  'archive.tar.gz',
  'getTaskName reads detail.files directly when passed separately'
);

// rejectAfterTimeout aborts immediately and clears its timer when signal aborts.
{
  const ac = new AbortController();
  const pending = rejectAfterTimeout(new Promise(() => {}), 60000, 'timeout', ac.signal);
  ac.abort();
  await assert.rejects(pending, { name: 'AbortError' }, 'rejectAfterTimeout rejects with AbortError on signal abort');
}

{
  const h1 = '0123456789abcdef0123456789abcdef01234567';
  const h2 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  assert.deepEqual(
    splitLinks(`${h1} ${h2}`),
    [h1, h2],
    'space-separated bare BTIH hashes on one line split cleanly'
  );
  assert.deepEqual(
    splitLinks(`https://example.com/my file.zip ${h1}`),
    ['https://example.com/my file.zip', h1],
    'URLs with spaces stay intact while a trailing bare hash splits cleanly'
  );
}

console.log('ALL TESTS PASSED: task-model (async timeout/sleep primitives, safeDecodeURIComponent, pure task naming/seeding/error/byte/ETA formatting/link splitting/base64, and TaskDetailCache stale-while-revalidate, backoff-safe torrent rotation, and exponential backoff)');
