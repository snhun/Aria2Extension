/**
 * Runtime tests for src/popup.js — the popup's polling state machine, its
 * incremental DOM reconciliation and its per-task actions.
 *
 * popup.js was previously only covered indirectly (its `out`-derivation helper
 * was copied into popup.test.mjs). Everything else — the reconciliation walk
 * that keeps card identity stable across polls, the failure/banner transitions,
 * the busy-state bookkeeping, the retry and proxy flows — had no test at all,
 * even though that is where a regression is most visible to a user and most
 * likely to be introduced by an innocent-looking edit.
 *
 * The popup runs for real here: the module is imported against a fake DOM and a
 * fake `chrome`, and `fetch` is stubbed so the RPC layer is exercised end to
 * end (request shape included) rather than mocked out.
 */
import assert from 'node:assert/strict';
import { loadPopup, cardGids, cardFor, readCard, settle } from './helpers/popup-harness.mjs';

// ---------------------------------------------------------------- fixtures
/** A well-formed aria2 task. */
function task(gid, over = {}) {
  return {
    gid,
    status: 'active',
    totalLength: '1000',
    completedLength: '500',
    downloadSpeed: '1024',
    files: [{ path: `/downloads/${gid}.bin`, uris: [{ uri: `http://host/${gid}.bin` }] }],
    ...over
  };
}

const STAT = (over = {}) => ({
  downloadSpeed: '0', uploadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0', ...over
});

/**
 * Build a `system.multicall` result from three task groups. This is the exact
 * shape aria2 returns: `[result]` per merged call, in request order.
 */
function dashboard({ active = [], waiting = [], stopped = [], stat = {} } = {}) {
  // The dashboard is five merged calls: stat, active, waiting-tail, waiting-head,
  // stopped. `waiting` models the TAIL window; the head window is empty here
  // unless a test asks for it explicitly.
  return [
    [STAT({ numActive: String(active.length), numWaiting: String(waiting.length), numStopped: String(stopped.length), ...stat })],
    [active],
    [waiting],
    [[]],
    [stopped]
  ];
}

/** Serve `dashboards` in order, repeating the last one once exhausted. */
function sequence(dashboards) {
  let i = 0;
  return (body) => {
    if (body.method === 'system.multicall') {
      const next = dashboards[Math.min(i, dashboards.length - 1)];
      i++;
      return typeof next === 'function' ? next(body) : next;
    }
    return 'ok';
  };
}

/**
 * The popup fetches `files` separately from the dashboard poll (aria2
 * re-serialises every file entry of every task on each poll, and only `files[0]`
 * is read). A stub therefore has to answer the batched detail request too:
 * `system.multicall` whose sub-calls are all `aria2.tellStatus`.
 */
function isDetailRequest(body) {
  return body.method === 'system.multicall'
    && Array.isArray(body.params?.[0])
    && body.params[0].length > 0
    && body.params[0].every((call) => call.methodName === 'aria2.tellStatus');
}

/** Answer a detail request with one `{files}` payload per requested gid. */
function detailResponse(body, filesByGid = {}) {
  return body.params[0].map((call) => [{ files: filesByGid[call.params[call.params.length - 2]] ?? [] }]);
}

/** Let the popup's polling loop run: one poll plus the microtask flush after it. */
async function tick(ms = 5) {
  await settle(ms);
}

// ------------------------------------------------------- initial render / order
{
  const env = await loadPopup({
    rpcHandler: sequence([dashboard({
      active: [task('a1')],
      waiting: [task('w1', { status: 'waiting' }), task('p1', { status: 'paused' })],
      stopped: [task('s1', { status: 'complete', completedLength: '1000' })]
    })])
  });

  assert.deepEqual(cardGids(env.dom.list), ['a1', 'p1', 'w1', 's1'],
    'cards render in aria2 order: active, then the waiting queue in run order, then stopped. '
    + 'The tail window comes back newest-first (the manual: tellWaiting(-1, 2) answers '
    + '["C", "B"]), so it is reversed into queue order before it is merged with the head.');

  const a1 = readCard(cardFor(env.dom.list, 'a1'));
  assert.equal(a1.name, 'a1.bin', 'the task name comes from the file URI basename');
  assert.equal(a1.badge, 'statusActive', 'the badge uses the status i18n key');
  assert.equal(a1.badgeClass, 'badge active', 'the badge class carries the status for styling');
  assert.equal(a1.size, '500 B / 1000 B (50.0%)', 'size shows done / total with a percentage');
  assert.equal(a1.speed, '↓ 1.0 KB/s', 'an active task shows its download speed');
  assert.equal(a1.scale, 'scaleX(0.5000)', 'the progress bar is driven by a scaleX transform');
  const a1Bar = cardFor(env.dom.list, 'a1').children.find((c) => c.classList.contains('bar'));
  assert.equal(a1Bar.getAttribute('role'), 'progressbar', 'the progress bar exposes its role');
  assert.equal(a1Bar.getAttribute('aria-valuenow'), '50', 'and its value as a whole percent, so it is not a decorative div');
  assert.equal(a1Bar.getAttribute('aria-label'), 'a1.bin', 'named after the task it belongs to');

  const w1 = readCard(cardFor(env.dom.list, 'w1'));
  assert.equal(w1.speed, '', 'a waiting task shows no speed even if aria2 reports one');
  const w1Toggle = w1.buttons.find((b) => b.act === 'toggle');
  assert.equal(w1Toggle.isResume, false, 'a waiting task shows the Pause icon');
  assert.equal(w1Toggle.title, 'taskActionLabel', 'a waiting task Pause icon exposes its hover tooltip');

  const p1 = readCard(cardFor(env.dom.list, 'p1'));
  const p1Toggle = p1.buttons.find((b) => b.act === 'toggle');
  assert.equal(p1Toggle.isResume, true, 'a paused task shows the Resume icon');
  assert.equal(p1Toggle.title, 'taskActionLabel', 'a paused task Resume icon exposes its hover tooltip');

  const s1 = readCard(cardFor(env.dom.list, 's1'));
  assert.equal(s1.buttons.find((b) => b.act === 'toggle').display, 'none', 'a finished task hides the toggle button');
  assert.equal(s1.speed, '', 'a finished task shows no speed');

  // One poll is exactly one HTTP request: the whole dashboard is a multicall.
  assert.equal(env.requests.length, 1, 'the first render costs a single RPC request');
  assert.equal(env.requests[0].body.method, 'system.multicall', 'the dashboard is fetched with system.multicall');
  env.close();
}

// --------------------------------------------------- stable node identity / order
{
  const env = await loadPopup({
    rpcHandler: sequence([
      dashboard({ active: [task('x'), task('y')] }),
      // y finishes and lands in the stopped group: it must move to the end
      // without being destroyed and rebuilt.
      dashboard({ active: [task('x')], stopped: [task('y', { status: 'complete', completedLength: '1000' })] })
    ])
  });

  const before = cardFor(env.dom.list, 'y');
  assert.deepEqual(cardGids(env.dom.list), ['x', 'y'], 'both tasks render initially');

  env.setFetch(sequence([dashboard({ active: [task('x')], stopped: [task('y', { status: 'complete', completedLength: '1000' })] })]));
  await env.refresh();

  assert.deepEqual(cardGids(env.dom.list), ['x', 'y'], 'the finished task is still listed, now last');
  assert.equal(cardFor(env.dom.list, 'y'), before,
    'reconciliation reuses the existing card node instead of rebuilding the list');
  const y = readCard(cardFor(env.dom.list, 'y'));
  assert.equal(y.badgeClass, 'badge complete', 'the reused node is updated to the new status');
  assert.equal(y.buttons.find((b) => b.act === 'toggle').display, 'none', 'the reused node hides its toggle');
  env.close();
}

// --------------------------------------------------------------- removal
{
  const env = await loadPopup({
    rpcHandler: sequence([dashboard({ active: [task('keep'), task('gone')] })])
  });
  assert.deepEqual(cardGids(env.dom.list), ['keep', 'gone'], 'both cards render');

  env.setFetch(sequence([dashboard({ active: [task('keep')] })]));
  await env.refresh();
  assert.deepEqual(cardGids(env.dom.list), ['keep'], 'a task that leaves every group has its card removed');
  env.close();
}

// -------------------------------------------------------- empty / error states
{
  const env = await loadPopup({ rpcHandler: sequence([dashboard({})]) });
  assert.deepEqual(cardGids(env.dom.list), [], 'no tasks means no cards');
  const empty = env.dom.list.children[0];
  assert.ok(empty?.classList.contains('empty'), 'an empty dashboard shows the empty-state box');
  assert.equal(empty.textContent, 'popupEmpty', 'the empty state uses the popupEmpty message');
  env.close();
}

// A failed poll must keep the cards on screen and show a banner instead of
// tearing the list down: a single 3.5s timeout is routine while aria2 restarts.
{
  let fail = false;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (fail) throw new Error('network down');
      return dashboard({ active: [task('a1')] });
    }
  });
  assert.deepEqual(cardGids(env.dom.list), ['a1'], 'the first poll renders a card');

  fail = true;
  await env.refresh();

  assert.deepEqual(cardGids(env.dom.list), ['a1'], 'a failed poll preserves the last known task list');
  assert.equal(env.dom.connBanner.classList.contains('show'), true, 'a failed poll surfaces the connection banner');
  assert.match(env.dom.connBanner.textContent, /popupRpcFailed/, 'the banner names the RPC failure');
  assert.equal(env.dom.globalStat.className, 'stats offline', 'the stat line switches to the offline style');

  // Recovery hides the banner and restores the stat line.
  fail = false;
  env.setFetch((body) => dashboard({ active: [task('a1')] }));
  await env.refresh();
  assert.equal(env.dom.connBanner.classList.contains('show'), false, 'a successful poll hides the banner');
  assert.equal(env.dom.globalStat.className, 'stats', 'the stat line leaves the offline style');
  env.close();
}

// A failure on the very first poll has no list to preserve, so it must fall back
// to the full-page error box (which is also the retry affordance).
{
  const env = await loadPopup({ rpcHandler: () => { throw new Error('boom'); } });
  const box = env.dom.list.children[0];
  assert.ok(box?.classList.contains('empty') && box.classList.contains('err'),
    'a first-poll failure shows the error box instead of an empty list');
  assert.equal(box.getAttribute('role'), 'button', 'the error box is a retry affordance');
  assert.equal(box.tabIndex, 0, 'the retry affordance is keyboard reachable');
  env.close();
}

// -------------------------------------------------- poll payload stays small
// aria2 re-serialises every file entry of every task on each poll, and the popup
// only ever reads `files[0]`. A 5,000-file torrent made the dashboard response
// hundreds of KB per poll (~1 GB/h of loopback traffic at the default interval)
// to render a single card, so the poll must not request `files` at all and the
// detail must be fetched on demand instead.
{
  const requestedKeys = [];
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') {
        for (const call of body.params[0]) {
          if (Array.isArray(call.params)) {
            const keys = call.params[call.params.length - 1];
            if (Array.isArray(keys)) requestedKeys.push({ method: call.methodName, keys });
          }
        }
        return dashboard({ active: [task('a1')] });
      }
      return 'OK';
    }
  });
  const dashboardKeys = requestedKeys.filter((r) => r.method !== 'aria2.tellStatus');
  assert.ok(dashboardKeys.length >= 3, 'the poll asks for three task lists');
  for (const { method, keys } of dashboardKeys) {
    assert.equal(keys.includes('files'), false, `${method} must not request the per-file array`);
  }
  // `bittorrent.info.name` is small and is what names a torrent card, so it stays.
  assert.equal(dashboardKeys[0].keys.includes('bittorrent'), true,
    'the poll still asks for the torrent name, which is cheap');
  env.close();
}

// ------------------------------------- file detail is fetched for plain downloads
// The dashboard poll no longer asks for `files`, so a real aria2 response has no
// `files` key at all. Every stub that returns one is therefore testing a shape
// the extension never sees — which is exactly how a regression slipped through
// where every plain HTTP/FTP card was titled with its raw gid.
{
  // Emulate aria2's key projection: only the requested keys come back.
  const project = (t, keys) => {
    const out = {};
    for (const k of keys ?? []) if (t[k] !== undefined) out[k] = t[k];
    return out;
  };
  const full = {
    gid: 'g1', status: 'active', totalLength: '1000', completedLength: '500', downloadSpeed: '1024',
    files: [{ path: '/dl/report.pdf', uris: [{ uri: 'http://host/report.pdf' }] }]
  };
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method !== 'system.multicall') return 'OK';
      const calls = body.params[0];
      if (isDetailRequest(body)) return detailResponse(body, { g1: full.files });
      const out = [];
      for (const call of calls) {
        const p = call.params;
        if (call.methodName === 'aria2.getGlobalStat') {
          out.push([{ numActive: '1', numWaiting: '0', numStopped: '0', downloadSpeed: '1024', uploadSpeed: '0' }]);
        } else if (call.methodName === 'aria2.tellActive') {
          out.push([[project(full, p[0])]]);
        } else {
          out.push([[]]);
        }
      }
      return out;
    }
  });
  assert.equal(env.requests.some((r) => isDetailRequest(r.body)), true,
    'a plain download whose name is not in the poll triggers one detail request');
  assert.equal(readCard(cardFor(env.dom.list, 'g1')).name, 'report.pdf',
    'the card is titled from the fetched file detail, not the gid');
  env.close();
}

// A torrent is named by `bittorrent.info.name`, which the poll does carry, so it
// must not cost a detail request.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method !== 'system.multicall') return 'OK';
      if (isDetailRequest(body)) return detailResponse(body, {});
      return dashboard({ active: [task('t1', { bittorrent: { info: { name: 'Show.S01' } } })] });
    }
  });
  assert.equal(env.requests.some((r) => isDetailRequest(r.body)), false,
    'a torrent already has its name from the poll and needs no detail request');
  assert.equal(readCard(cardFor(env.dom.list, 't1')).name, 'Show.S01', 'the torrent name is used directly');
  env.close();
}

// -------------------------- a huge file list is not kept in the detail cache
// `tellStatus` returns the whole `files` array, and a multi-file torrent can carry
// thousands of entries (~450 KB for 5,000 — the very payload the poll stopped
// requesting). Caching it verbatim put that back into a cache that lives as long
// as the popup. Only the first entry, the count and the torrent name are read.
{
  const many = Array.from({ length: 500 }, (_, i) => ({
    path: `/dl/big/part${i}.bin`,
    uris: [{ uri: `https://seed/${i}.bin` }]
  }));
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        // Only `files` is asked for any more: the poll row already carries the
        // torrent name, and re-requesting the whole `bittorrent` struct doubled
        // the payload for a value nothing read.
        return body.params[0].map(() => [{ files: many }]);
      }
      if (body.method === 'system.multicall') {
        return dashboard({
          stopped: [task('big', {
            status: 'error', errorCode: '1', files: undefined,
            bittorrent: { info: { name: 'big' } }
          })]
        });
      }
      return 'OK';
    }
  });
  await tick(); await tick();
  // The card is titled from `bittorrent.info.name`, which the poll carries.
  assert.equal(readCard(cardFor(env.dom.list, 'big')).name, 'big',
    'the torrent name comes from the poll row, so the detail does not have to ask for it');
  // A 500-entry torrent is multi-file, so Retry stays hidden AND the reason is
  // exposed — which needs the real count, not the compacted one-element array.
  const card = cardFor(env.dom.list, 'big');
  assert.equal(card.getAttribute('aria-description'), 'retryUnavailableMultiFile',
    'the multi-file decision still uses the real file count after compaction');
  const retry = readCard(card).buttons.find((b) => b.act === 'retry');
  assert.equal(retry.display, 'none', 'a multi-file torrent still shows no Retry button');
  env.close();
}

// A failed task with NO recoverable source must explain itself too. Only the
// multi-file case used to be described, so this class of card showed neither a
// Retry button, nor a clickable name, nor any sentence — the exact dead end the
// explanation exists to prevent.
{
  const env = await loadPopup({
    rpcHandler: sequence([dashboard({
      stopped: [task('nosrc', {
        status: 'error',
        errorCode: '1',
        // aria2 answered with no files at all: nothing to replay.
        files: [],
        dir: '/downloads'
      })]
    })]),
    // The detail request also answers with nothing usable.
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return [[{ files: [] }]];
      if (body.method === 'system.multicall') {
        return dashboard({
          stopped: [task('nosrc', {
            status: 'error', errorCode: '1', files: [], dir: '/downloads'
          })]
        });
      }
      return 'OK';
    }
  });
  await tick(); await tick(); await tick();
  const card = cardFor(env.dom.list, 'nosrc');
  assert.equal(card.getAttribute('aria-description'), 'retryUnavailableNoSource',
    'a failed task with no source is explained, not left as a bare error code');
  const retry = readCard(card).buttons.find((b) => b.act === 'retry');
  assert.equal(retry.display, 'none', 'and it still offers no Retry button');
  env.close();
}

// A magnet anywhere in a multi-file set keeps the task retryable, and compaction
// must still find it without keeping every entry.
{
  const files = [
    { path: '/dl/a.bin', uris: [{ uri: 'https://seed/a.bin' }] },
    { path: '/dl/b.bin', uris: [{ uri: 'magnet:?xt=urn:btih:deadbeef' }] }
  ];
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return body.params[0].map(() => [{ files }]);
      if (body.method === 'system.multicall') {
        return dashboard({ stopped: [task('mag', { status: 'error', errorCode: '1', files: undefined })] });
      }
      return 'OK';
    }
  });
  await tick(); await tick();
  env.requests.length = 0;
  cardFor(env.dom.list, 'mag').children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'retry').click();
  await tick(10);
  const add = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.ok(add, 'a magnet found anywhere in the set makes the task retryable');
  assert.deepEqual(add.body.params[0], ['magnet:?xt=urn:btih:deadbeef'],
    'retry replays the magnet, which describes the whole torrent');
  env.close();
}

// ------------------------------------------------------------ busy bookkeeping
// While an action is in flight its card must not accept a second click, and a
// card that is rebuilt by a poll in the meantime must come back disabled.
{
  let releaseDelete = null;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') return dashboard({ active: [task('d1')] });
      if (body.method === 'aria2.forceRemove') {
        return new Promise((resolve) => { releaseDelete = () => resolve('OK'); });
      }
      return 'OK';
    }
  });

  const delBtn = () => cardFor(env.dom.list, 'd1').children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'delete');

  delBtn().click();
  await tick(2);
  assert.equal(delBtn().disabled, true, 'the delete button is disabled while its action is in flight');

  // A second click must be a no-op rather than a second forceRemove.
  const removeCallsBefore = env.requests.filter((r) => r.body.method === 'aria2.forceRemove').length;
  delBtn().click();
  await tick(2);
  assert.equal(env.requests.filter((r) => r.body.method === 'aria2.forceRemove').length, removeCallsBefore,
    'a second click on a busy card does not fire a second RPC');

  releaseDelete?.();
  await tick(10);
  env.close();
}

// --------------------------------------------------------------- delete paths
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') {
        return dashboard({ active: [task('act')], stopped: [task('done', { status: 'complete' })] });
      }
      return 'OK';
    }
  });
  const click = (gid, act) => cardFor(env.dom.list, gid).children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === act).click();

  click('act', 'delete');
  await tick(10);
  const methods = env.requests.map((r) => r.body.method);
  assert.ok(methods.includes('aria2.forceRemove'), 'deleting a running task force-removes it');
  assert.ok(methods.includes('aria2.removeDownloadResult'), 'deleting a running task also drops its result record');

  env.requests.length = 0;
  click('done', 'delete');
  await tick(10);
  const stoppedMethods = env.requests.map((r) => r.body.method);
  assert.ok(stoppedMethods.includes('aria2.removeDownloadResult'),
    'deleting a stopped task removes its result record');
  assert.equal(stoppedMethods.includes('aria2.forceRemove'), false,
    'deleting a stopped task must not call forceRemove, which aria2 rejects for a finished gid');
  env.close();
}

// ------------------------------------------------------------ pause / resume
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') {
        return dashboard({ active: [task('run')], waiting: [task('held', { status: 'paused' })] });
      }
      return 'OK';
    }
  });
  const toggle = (gid) => cardFor(env.dom.list, gid).children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'toggle');

  toggle('run').click();
  await tick(10);
  assert.ok(env.requests.some((r) => r.body.method === 'aria2.pause'), 'the toggle pauses a running task');

  env.requests.length = 0;
  toggle('held').click();
  await tick(10);
  assert.ok(env.requests.some((r) => r.body.method === 'aria2.unpause'), 'the toggle resumes a paused task');
  env.close();
}

// ------------------------------------------------------------------- retry
// Retry re-queues the original URI list with the original file name as `out`.
{
  const failed = {
    gid: 'f1',
    status: 'error',
    errorCode: '1',
    totalLength: '0',
    completedLength: '0',
    files: [{ path: '/downloads/movie.mkv', uris: [{ uri: 'http://mirror/movie.mkv' }] }]
  };
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, { f1: failed.files });
      if (body.method === 'system.multicall') return dashboard({ stopped: [failed] });
      return 'OK';
    }
  });

  const card = readCard(cardFor(env.dom.list, 'f1'));
  assert.equal(card.badgeClass, 'badge error', 'a failed task renders with the error status');
  assert.equal(card.size, 'errCode', 'a failed task shows aria2\'s failure reason instead of a size');
  const retry = card.buttons.find((b) => b.act === 'retry');
  assert.equal(retry.display, '', 'a retryable failed task shows its retry button');

  env.requests.length = 0;
  cardFor(env.dom.list, 'f1').children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'retry').click();
  await tick(10);

  const add = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.ok(add, 'retry re-queues the task with aria2.addUri');
  const [uris, options] = add.body.params;
  assert.deepEqual(uris, ['http://mirror/movie.mkv'], 'retry replays the original URI list');
  assert.equal(options.out, 'movie.mkv', 'retry keeps the original file name as `out`');
  // `out` is resolved against `--dir`, so the pair must travel together or the
  // retry lands in aria2's global directory and restarts from zero.
  assert.equal(options.dir, undefined,
    'a task without a per-task directory sends no `dir` (aria2 uses its global one)');
  env.close();
}

// Retry must be idempotent from the UI's point of view. The failed record stays
// in aria2's stopped list until it is deleted, so the card looks unchanged after
// a successful retry — and a normal double-click would queue the same file twice
// (duplicate bandwidth, a stray "movie_2.mkv").
{
  const failed = {
    gid: 'f3', status: 'error', errorCode: '1', totalLength: '0', completedLength: '0',
    files: [{ path: '/dl/movie.mkv', uris: [{ uri: 'http://mirror/movie.mkv' }] }]
  };
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, { f3: failed.files });
      if (body.method === 'system.multicall') return dashboard({ stopped: [failed] });
      return 'OK';
    }
  });
  const retryBtn = () => cardFor(env.dom.list, 'f3').children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'retry');

  env.requests.length = 0;
  retryBtn().click();
  await tick(10);
  // A second click must be a no-op, not a second download. The RPC stub answers
  // instantly, so the in-flight `busyGids` guard is already gone by now — only
  // the "already retried" flag can prevent the duplicate.
  retryBtn().click();
  await tick(10);
  assert.equal(env.requests.filter((r) => r.body.method === 'aria2.addUri').length, 1,
    'clicking retry twice only queues the download once');

  // The guard must not be permanent: a task whose status changes is re-armed, so
  // a re-queued download that fails again can still be retried.
  env.setFetch((body) => body.method === 'system.multicall'
    ? dashboard({ active: [task('f3', { files: [{ path: '/dl/movie.mkv', uris: [{ uri: 'http://mirror/movie.mkv' }] }] })] })
    : 'OK');
  await env.refresh();
  env.setFetch((body) => body.method === 'system.multicall' ? dashboard({ stopped: [failed] }) : 'OK');
  await env.refresh();
  assert.notEqual(retryBtn().display, 'none', 'a task that failed again can be retried again');
  env.close();
}

// The card's *name* is a second way to re-queue a failed task ("retry through a
// proxy"), and it must honour the same one-shot guard as the Retry button.
// `proxyMode` is derived from status + uris, so the name stays clickable after a
// retry; without an explicit guard the dialog queued the same file a second time —
// the exact duplicate the button's guard exists to prevent.
{
  const failed = {
    gid: 'f4', status: 'error', errorCode: '1', totalLength: '0', completedLength: '0',
    files: [{ path: '/dl/movie.mkv', uris: [{ uri: 'http://mirror/movie.mkv' }] }]
  };
  const env = await loadPopup({
    messages: { toastAlreadyRetried: { message: 'already re-queued' } },
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, { f4: failed.files });
      if (body.method === 'system.multicall') return dashboard({ stopped: [failed] });
      return 'OK';
    }
  });
  const nameOf = () => cardFor(env.dom.list, 'f4').children
    .find((c) => c.classList.contains('task-head')).children
    .find((c) => c.classList.contains('name'));

  env.requests.length = 0;
  // 1. The Retry button queues the download and arms the guard.
  cardFor(env.dom.list, 'f4').children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'retry').click();
  await tick(10);
  assert.equal(env.requests.filter((r) => r.body.method === 'aria2.addUri').length, 1,
    'the first retry queues the download');

  // 2. The name is still an active proxy affordance — that is what made the
  //    bypass possible — and using it must not queue a second copy.
  assert.equal(nameOf().dataset.act, 'proxy', 'the name remains clickable for a retryable task');
  nameOf().click();
  await tick(10);
  const save = env.dom.proxySaveBtn;
  assert.equal(save.disabled, false, 'the retry dialog opens armed');
  save.click();
  await tick(10);
  assert.equal(env.requests.filter((r) => r.body.method === 'aria2.addUri').length, 1,
    'retrying through the proxy dialog after a retry does not queue the file twice');
  assert.equal(env.dom.toast.className, 'err', 'the refused second retry is reported, not silent');
  env.close();
}

// A failed task whose only file entry is the download *directory* must not be
// retried with out="downloads": that was a real bug that renamed the download.
{
  const failed = {
    gid: 'f2',
    status: 'error',
    errorCode: '1',
    totalLength: '0',
    completedLength: '0',
    // The URI offers no basename either, so the only candidate is the directory.
    files: [{ path: '/downloads/', uris: [{ uri: 'http://mirror/' }] }]
  };
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, { f2: failed.files });
      if (body.method === 'system.multicall') return dashboard({ stopped: [failed] });
      return 'OK';
    }
  });
  env.requests.length = 0;
  cardFor(env.dom.list, 'f2').children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'retry').click();
  await tick(10);
  const add = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.ok(add, 'the task is still retryable');
  assert.equal(add.body.params[1].out, undefined, 'a directory-only path must not become `out`');
  env.close();
}

// ------------------------ a retry whose reply is lost is not a failure
// `rpc.js` documents that a timeout means the request was already on the wire
// (`RpcError.isTimeout`). The popup ignored it and armed its duplicate guard only
// on a successful reply, so a timed-out retry showed "Retry failed" with the
// button still live — and the user's second click queued the file again.
{
  let addCalls = 0;
  let wantedGid = '';
  const failed = {
    gid: 't1', status: 'error', errorCode: '1', totalLength: '0', completedLength: '0',
    files: [{ path: '/dl/movie.mkv', uris: [{ uri: 'http://mirror/movie.mkv' }] }]
  };
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, { t1: failed.files });
      if (body.method === 'aria2.addUri') {
        addCalls++;
        wantedGid = body.params[1].gid;
        // aria2 accepted the task but the reply never arrives.
        return new Promise(() => {});
      }
      if (body.method === 'aria2.tellStatus') {
        // The reconciliation finds the task the client-chosen gid named.
        return { gid: body.params[0], status: 'active' };
      }
      // The re-queued task shows up in the next poll, so the guard stays armed
      // (it only lifts once that gid has been missing for several polls).
      return dashboard({
        active: [task(wantedGid, { status: 'waiting' })],
        stopped: [failed]
      });
    }
  });
  await tick(); await tick();
  const retryBtn = () => cardFor(env.dom.list, 't1').children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'retry');
  retryBtn().click();
  // Wait out the 3.5s RPC timeout plus the reconciliation.
  await tick(4200);
  assert.equal(addCalls, 1, 'the retry was sent once');
  assert.equal(env.dom.toast.className, '',
    'a reconciled retry is not reported as a failure (the request was on the wire)');
  assert.match(String(wantedGid), /^[0-9a-f]{16}$/,
    'the add carries a client-chosen gid, which is what makes the reply reconcilable');
  // The guard is armed, so a second click is a no-op.
  retryBtn().click();
  await tick(50);
  assert.equal(addCalls, 1, 'the second click does not queue the file again');
  env.close();
}

// --------------------------------------------------------------- purge all
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      // listAllStopped() is a plain aria2.tellStopped call (paged), not a
      // multicall: the purge must ask aria2 for *every* stopped record instead of
      // trusting the 20-row page the popup happens to be showing.
      if (body.method === 'aria2.tellStopped') {
        return [
          { gid: 'c1', status: 'complete' },
          { gid: 'r1', status: 'removed' },
          { gid: 'e1', status: 'error' }
        ];
      }
      if (body.method === 'system.multicall') {
        const calls = body.params[0];
        if (calls.every((c) => c.methodName === 'aria2.removeDownloadResult')) {
          return calls.map(() => ['OK']);
        }
        return dashboard({ stopped: [task('c1', { status: 'complete' })] });
      }
      return 'OK';
    }
  });

  env.requests.length = 0;
  env.dom.purgeBtn.click();
  await tick(10);

  const purgeCall = env.requests.find((r) => r.body.method === 'system.multicall'
    && r.body.params[0].every((c) => c.methodName === 'aria2.removeDownloadResult'));
  assert.ok(purgeCall, 'purge removes the stopped records in one multicall per batch');
  const gids = purgeCall.body.params[0].map((c) => c.params[0]);
  assert.deepEqual(gids, ['c1', 'r1'],
    'purge clears completed and removed records but keeps errored ones so they stay retryable');
  env.close();
}

// ------------------------------------------------------- pause-all / resume-all
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') return dashboard({ active: [task('run')] });
      return 'OK';
    }
  });
  assert.equal(env.dom.pauseAllBtn.getAttribute('aria-label'), 'popupPauseAll', 'with a running task the button offers Pause all');
  assert.equal(env.dom.pauseAllBtn.title, 'popupPauseAll', 'Pause all icon button exposes its hover tooltip');
  assert.equal(env.dom.pauseAllBtn.classList.contains('is-resume'), false, 'Pause all shows pause icon');
  env.dom.pauseAllBtn.click();
  await tick(10);
  assert.ok(env.requests.some((r) => r.body.method === 'aria2.pauseAll'), 'Pause all calls aria2.pauseAll');
  env.close();
}
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') return dashboard({ waiting: [task('held', { status: 'paused' })] });
      return 'OK';
    }
  });
  assert.equal(env.dom.pauseAllBtn.getAttribute('aria-label'), 'popupResumeAll',
    'with only paused tasks the button flips to Resume all');
  assert.equal(env.dom.pauseAllBtn.title, 'popupResumeAll',
    'Resume all icon button updates its hover tooltip');
  assert.equal(env.dom.pauseAllBtn.classList.contains('is-resume'), true,
    'Resume all toggles the resume icon class');
  env.dom.pauseAllBtn.click();
  await tick(10);
  assert.ok(env.requests.some((r) => r.body.method === 'aria2.unpauseAll'), 'Resume all calls aria2.unpauseAll');
  env.close();
}

// ------------------------------------------------------- seeding vs stalled
// aria2 keeps a finished torrent at `status: "active"` while it seeds, so without
// `uploadSpeed` a seeding task was indistinguishable from a stalled download and
// rendered as "Downloading · 100% · ↓ 0 B/s".
{
  const seeding = {
    gid: 'seed', status: 'active', totalLength: '4800000', completedLength: '4800000',
    downloadSpeed: '0', uploadSpeed: '894566', bittorrent: { info: { name: 'Show.S01' } }
  };
  const stalled = {
    gid: 'stall', status: 'active', totalLength: '9000000', completedLength: '1200000',
    downloadSpeed: '0', uploadSpeed: '0'
  };
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [seeding, stalled] });
      return 'OK';
    }
  });
  const seedCard = readCard(cardFor(env.dom.list, 'seed'));
  assert.equal(seedCard.badge, 'statusSeeding', 'a completed torrent that is uploading is labelled as seeding');
  assert.equal(seedCard.badgeClass, 'badge seeding', 'and gets its own style');
  assert.equal(seedCard.speed, '↑ 873.6 KB/s', 'the upload rate is shown, not a misleading zero download rate');

  const stalledCard = readCard(cardFor(env.dom.list, 'stall'));
  assert.equal(stalledCard.badge, 'statusActive', 'an incomplete task is still "Downloading"');
  assert.equal(stalledCard.speed, '↓ 0 B/s', 'a stalled download shows its real (zero) speed');
  env.close();
}

// `seeder` is aria2's own answer and must win over the upload-rate heuristic: a
// seeder with no peers right now uploads at 0 B/s but is still seeding.
{
  const mk = (gid, over) => ({
    gid, status: 'active', totalLength: '4800000', completedLength: '4800000',
    downloadSpeed: '0', bittorrent: { info: { name: 'Show' } }, ...over
  });
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') {
        return dashboard({ active: [
          mk('idle', { seeder: 'true', uploadSpeed: '0' }),
          mk('busy', { seeder: 'true', uploadSpeed: '894566' }),
          mk('notseeder', { seeder: 'false', uploadSpeed: '894566' }),
          mk('legacy', { uploadSpeed: '894566' })
        ] });
      }
      return 'OK';
    }
  });
  assert.equal(readCard(cardFor(env.dom.list, 'idle')).badge, 'statusSeeding',
    'an idle seeder (no peers, 0 B/s) is still seeding');
  assert.equal(readCard(cardFor(env.dom.list, 'idle')).speed, '', 'and shows no misleading speed');
  assert.equal(readCard(cardFor(env.dom.list, 'busy')).badge, 'statusSeeding', 'an uploading seeder is seeding');
  assert.equal(readCard(cardFor(env.dom.list, 'notseeder')).badge, 'statusActive',
    'aria2 saying seeder=false wins over upload traffic');
  assert.equal(readCard(cardFor(env.dom.list, 'legacy')).badge, 'statusSeeding',
    'a daemon that omits seeder still falls back to the upload rate');
  env.close();
}

// An unrecognised status must render a translated label, not aria2's raw token,
// and must not remove the pause/resume control.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [task('weird', { status: 'metalink-something' })] });
      return 'OK';
    }
  });
  const card = readCard(cardFor(env.dom.list, 'weird'));
  assert.equal(card.badge, 'statusUnknown', 'an unknown status renders a translated fallback');
  env.close();
}

// The detail-fetch budget must be recoverable: a gid that missed its attempts
// while running must get a fresh budget when its status transitions, otherwise a
// card that becomes retryable still shows no Retry button. The reset has to
// happen *before* the budget is consulted in the same poll.
{
  const isDetail = (body) => body.method === 'system.multicall'
    && body.params[0].every((c) => c.methodName === 'aria2.tellStatus');
  let detailFails = true;
  let status = 'active';
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method !== 'system.multicall') return 'OK';
      if (isDetail(body)) {
        if (detailFails) return body.params[0].map(() => [{ code: 1, message: 'not ready' }]);
        return body.params[0].map(() => [{ files: [{ path: '/dl/m.mkv', uris: [{ uri: 'http://h/m.mkv' }] }] }]);
      }
      return [[
        { numActive: status === 'active' ? '1' : '0', numWaiting: '0', numStopped: status === 'error' ? '1' : '0', downloadSpeed: '0', uploadSpeed: '0' }
      ], [
        status === 'active' ? [{ gid: 'f1', status: 'active', totalLength: '1', completedLength: '0', downloadSpeed: '0' }] : []
      ], [[]], [[]], [
        status === 'error' ? [{ gid: 'f1', status: 'error', errorCode: '1', totalLength: '0', completedLength: '0' }] : []
      ]];
    }
  });
  const retryBtn = () => cardFor(env.dom.list, 'f1').children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'retry');

  // `style.display === 'none'` means explicitly hidden; anything else means the
  // node is in its default (visible) state.
  const retryVisible = () => retryBtn().style.display !== 'none';

  for (let i = 0; i < 5; i++) await env.refresh();
  assert.equal(retryVisible(), false, 'while running and unreadable there is nothing to retry');

  status = 'error';
  detailFails = false;
  await env.refresh();
  assert.equal(retryVisible(), true,
    'a status transition resets the detail budget, so a now-retryable card gets its Retry button');
  env.close();
}

// ---------------------------------------------------------- multi-link paste
// Pasting a list of links used to report "unsupported link protocol" because the
// whole text was validated as one URL.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      // The batch add is a multicall of addUri calls; answer it with gids.
      if (body.method === 'system.multicall'
        && body.params[0].every((c) => c.methodName === 'aria2.addUri')) {
        return body.params[0].map((_, i) => [`gid${i}`]);
      }
      return dashboard({});
    }
  });
  env.requests.length = 0;
  env.dom.uriInput.value = 'https://a.example/1.bin\nhttps://a.example/2.bin';
  env.dom.addBtn.click();
  await tick(10);
  // Each link must be its OWN `aria2.addUri` call. A single call with a
  // multi-element `uris` array declares them as mirrors of one resource — the
  // manual warns that mixing different resources "may fail or be corrupted
  // without aria2 complaining".
  const batch = env.requests.find((r) => r.body.method === 'system.multicall'
    && r.body.params[0].every((c) => c.methodName === 'aria2.addUri'));
  assert.ok(batch, 'a pasted list of links is queued instead of rejected');
  assert.equal(batch.body.params[0].length, 2, 'one sub-call per pasted link');
  for (const call of batch.body.params[0]) {
    assert.equal(call.params[0].length, 1, 'each sub-call carries exactly one URI, not a mirror set');
  }
  assert.deepEqual(batch.body.params[0].map((c) => c.params[0][0]),
    ['https://a.example/1.bin', 'https://a.example/2.bin'], 'every supported link is queued');
  assert.equal(env.dom.uriInput.value, '', 'the input is cleared after the batch add');
  env.close();
}

// A *partial* batch must not destroy the links that did not make it, and it must
// say why. Clearing the box on a partial success destroyed the user's only copy of
// a link aria2 had refused (or of a `file:///` line the extension never sent), and
// the toast reported a flat "Added N links" with no hint that anything failed.
{
  const env = await loadPopup({
    // The toast must carry aria2's own reason, so the real message text (with its
    // placeholder mapping) is installed rather than the default empty catalogue.
    messages: {
      toastAddedManyPartial: {
        message: 'Added $1 link(s); $2 kept in the box — $3',
        placeholders: { 1: { content: '$1' }, 2: { content: '$2' }, 3: { content: '$3' } }
      },
      errUnsupportedUrl: { message: 'Unsupported link protocol' }
    },
    rpcHandler: (body) => {
      if (body.method === 'system.multicall'
        && body.params[0].every((c) => c.methodName === 'aria2.addUri')) {
        // First link accepted, second refused by aria2 with a real message.
        return [[`gid0`], { code: 1, message: 'Duplicate download' }];
      }
      return dashboard({});
    }
  });
  env.requests.length = 0;
  env.dom.uriInput.value = 'https://a.example/1.bin\nhttps://a.example/2.bin\nfile:///etc/passwd';
  env.dom.addBtn.click();
  await tick(10);
  // Only the two supported links are sent; the local path is never handed over.
  const batch = env.requests.find((r) => r.body.method === 'system.multicall'
    && r.body.params[0].every((c) => c.methodName === 'aria2.addUri'));
  assert.equal(batch.body.params[0].length, 2, 'the unsupported local path is not sent to aria2');
  // Both leftovers stay editable in the box, in the order the user pasted them,
  // one per line. The box is a textarea, so the newlines survive and the next
  // submit splits them back into the same two candidates — a single-line input
  // could not: it stripped the newlines, and the two merged into one string that
  // `new URL` still accepted, so pressing Enter queued one bogus download and
  // lost both real links.
  assert.equal(env.dom.uriInput.value, 'https://a.example/2.bin\nfile:///etc/passwd',
    'a rejected and an unsupported link are both kept in the input, in paste order, one per line');
  assert.equal(env.dom.toast.className, 'err', 'a partial add is reported as a problem, not a plain success');
  assert.match(env.dom.toast.textContent, /Duplicate download/,
    'the toast carries aria2\'s own reason for the refused link');
  // Re-submitting the leftovers must not merge them into one download.
  env.requests.length = 0;
  env.dom.addBtn.click();
  await tick(20);
  // One supported candidate left, so this is a plain addUri (the batch path
  // short-circuits for a single link).
  const resubmitted = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.ok(resubmitted, 'the second submit re-queues the leftover link');
  assert.deepEqual(resubmitted.body.params[0], ['https://a.example/2.bin'],
    'and only that link, never a merged "url file:///..." string');
  assert.ok(env.dom.uriInput.value.includes('file:///etc/passwd'),
    'and the unsupported line is still there, on its own line');
  env.close();
}

// When every supported link is accepted the box is cleared, as before.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall'
        && body.params[0].every((c) => c.methodName === 'aria2.addUri')) {
        return body.params[0].map((_, i) => [`gid${i}`]);
      }
      return dashboard({});
    }
  });
  env.requests.length = 0;
  env.dom.uriInput.value = 'https://a.example/1.bin\nhttps://a.example/2.bin';
  env.dom.addBtn.click();
  await tick(10);
  assert.equal(env.dom.uriInput.value, '', 'a fully successful batch still clears the input');
  assert.notEqual(env.dom.toast.className, 'err', 'a fully successful batch is not reported as an error');
  env.close();
}

// A paste with nothing usable still reports the protocol error.
{
  const env = await loadPopup({ rpcHandler: (body) => dashboard({}) });
  env.requests.length = 0;
  env.dom.uriInput.value = 'javascript:alert(1)\nabout:blank';
  env.dom.addBtn.click();
  await tick(10);
  assert.equal(env.requests.filter((r) => r.body.method === 'aria2.addUri').length, 0,
    'a paste of only unsupported schemes never reaches aria2');
  assert.equal(env.dom.toast.className, 'err', 'and it is reported as an error');
  env.close();
}

// ------------------------------------------------------- dragging a plain link
// `getDroppedLink()` documents a `text/plain` fallback, but `dragover` only
// cancelled for `text/uri-list`/`Files`. A URL dragged out of a text editor (which
// offers only `text/plain`) therefore never got its `drop` event: the browser
// handled the drop and navigated the popup away. The overlay already promises a
// download link, so both types must be claimed.
{
  const env = await loadPopup({ rpcHandler: (body) => dashboard({}) });
  const dragEvent = (types) => ({
    type: 'dragover',
    dataTransfer: { types, getData: () => '' }
  });
  let prevented = 0;
  const prevent = () => { prevented++; };
  const fireDrag = (types) => {
    const evt = { ...dragEvent(types), preventDefault: prevent };
    env.document.dispatchEvent(evt);
    return evt;
  };
  fireDrag(['text/plain']);
  assert.equal(prevented, 1, 'a text/plain link drag is claimed, so a drop handler can run');
  fireDrag(['text/uri-list']);
  assert.equal(prevented, 2, 'a text/uri-list drag is still claimed');
  fireDrag(['Files']);
  assert.equal(prevented, 3, 'a file drag is still claimed');
  // An unrelated payload is left to the browser: claiming it would swallow a drag
  // the popup cannot do anything with.
  fireDrag(['application/x-something']);
  assert.equal(prevented, 3, 'an unrelated drag payload is not claimed');
  env.close();
}

// ------------------------------------------------------------- footer count
{
  const env = await loadPopup({
    rpcHandler: sequence([dashboard({
      active: [task('a1')],
      stat: { numActive: '1', numWaiting: '5', numStopped: '3' }
    })])
  });
  const footer = env.dom.list.children.find((c) => c.classList.contains('list-footer'));
  assert.ok(footer, 'hidden tasks produce a footer notice');
  assert.equal(footer.textContent, 'popupMoreTasks', 'the footer explains that more tasks exist');
  env.close();
}

// ------------------------------------------------------------- add a link
{
  const env = await loadPopup({ rpcHandler: sequence([dashboard({})]) });
  env.requests.length = 0;
  env.dom.uriInput.value = 'https://example.com/file.zip';
  env.dom.addBtn.click();
  await tick(10);
  const add = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.ok(add, 'the download button queues the typed link');
  assert.deepEqual(add.body.params[0], ['https://example.com/file.zip'], 'the link is passed as a one-element URI list');
  assert.equal(env.dom.uriInput.value, '', 'the input is cleared after a successful add');
  env.close();
}

// An unsupported scheme must be rejected locally, without an RPC round trip.
{
  const env = await loadPopup({ rpcHandler: sequence([dashboard({})]) });
  env.requests.length = 0;
  env.dom.uriInput.value = 'javascript:alert(1)';
  env.dom.addBtn.click();
  await tick(10);
  assert.equal(env.requests.filter((r) => r.body.method === 'aria2.addUri').length, 0,
    'an unsupported scheme never reaches aria2');
  assert.equal(env.dom.toast.className, 'err', 'the rejection is surfaced as an error toast');
  env.close();
}

// ------------------------------------------------- config change re-points RPC
{
  const env = await loadPopup({
    rpcHandler: (body) => dashboard({ active: [task('a1')] }),
    cfg: { rpcUrl: 'http://127.0.0.1:6800/jsonrpc' }
  });
  assert.equal(env.requests[0].url, 'http://127.0.0.1:6800/jsonrpc', 'the poll uses the configured endpoint');

  env.requests.length = 0;
  env.chrome.setStore({ rpcUrl: 'http://other:6801/jsonrpc' });
  await settle(20);
  assert.ok(env.requests.length >= 1, 'a config change triggers an immediate refresh without waiting out the interval');
  assert.deepEqual([...new Set(env.requests.map((r) => r.url))], ['http://other:6801/jsonrpc'],
    'every request after the change uses the new endpoint, with no reload');
  env.close();
}

// -------------------------------------------------- paused task stays visible
// aria2 moves a just-paused task to the FRONT of the waiting queue ("If the
// download was active, the download is placed in the front of waiting queue").
// A tail-only window hides it as soon as the queue is longer than one page, so
// the card would vanish instead of turning "Paused" — taking Resume/Delete with
// it. The dashboard therefore also asks for the queue head.
{
  const paused = { gid: 'justpaused', status: 'paused', totalLength: '100', completedLength: '40', downloadSpeed: '0' };
  const tailRows = Array.from({ length: 20 }, (_, i) => ({
    gid: `w${i}`, status: 'waiting', totalLength: '100', completedLength: '0', downloadSpeed: '0'
  }));
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method !== 'system.multicall') return 'OK';
      if (isDetailRequest(body)) return detailResponse(body, {});
      const calls = body.params[0];
      if (calls.length === 5) {
        return [
          [{ numActive: '0', numWaiting: '21', numStopped: '0', downloadSpeed: '0', uploadSpeed: '0' }],
          [[]],
          [tailRows],
          [[paused]],   // queue head holds the just-paused task
          [[]]
        ];
      }
      return dashboard({});
    }
  });
  assert.equal(cardGids(env.dom.list).includes('justpaused'), true,
    'a task paused into the front of a long queue stays visible');
  const card = readCard(cardFor(env.dom.list, 'justpaused'));
  assert.equal(card.badge, 'statusPaused', 'and it is shown as paused, not dropped');
  assert.notEqual(card.buttons.find((b) => b.act === 'toggle').display, 'none',
    'its Resume button is reachable');
  env.close();
}

// ------------------------------------------------------------- teardown
// pagehide must stop the polling loop; otherwise a closed popup keeps firing
// RPC requests for as long as its (dead) timer lives.
{
  const env = await loadPopup({ rpcHandler: (body) => dashboard({ active: [task('a1')] }) });
  env.close();
  const countAtClose = env.requests.length;
  await settle(30);
  assert.equal(env.requests.length, countAtClose, 'no poll is issued after pagehide');
  // The timers themselves must be gone too, not merely idle: a still-armed timer
  // would fire against a torn-down page and throw.
  assert.equal(env.pendingTimers(), 0, 'pagehide leaves no armed timer behind');
}

// ------------------------------------------- non-string gids stay actionable
// `taskNodes` is keyed by the gid and the click handler looks it up from
// `card.dataset.gid`, which is always a string. A numeric gid from a misbehaving
// peer rendered a perfectly normal card whose buttons then did nothing at all —
// no RPC, no toast, no error — which is the worst possible failure mode.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') {
        return dashboard({ active: [{ gid: 4711, status: 'active', totalLength: '100', completedLength: '50', downloadSpeed: '0', files: [{ path: '/d/a.bin', uris: [{ uri: 'http://h/a.bin' }] }] }] });
      }
      return 'OK';
    }
  });
  assert.deepEqual(cardGids(env.dom.list), ['4711'], 'a numeric gid still renders a card');

  env.requests.length = 0;
  cardFor(env.dom.list, '4711').children
    .find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'delete').click();
  await tick(10);
  assert.ok(env.requests.some((r) => r.body.method === 'aria2.forceRemove'),
    'a card rendered from a numeric gid still issues its action');
  env.close();
}

// -------------------------------------------------- live regions announce
// A live region only announces content that changes while it is in the
// accessibility tree. Writing the text before revealing the node means nothing is
// ever announced, which silently breaks every toast and the disconnect banner for
// screen-reader users.
{
  // One card must exist: with nothing on screen the popup falls back to the
  // full-page error box instead of the banner (that is the intended behaviour).
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') return dashboard({ active: [task('a1')] });
      return 'OK';
    }
  });
  // An unsupported link produces a toast without any RPC round trip.
  env.dom.uriInput.value = 'javascript:alert(1)';
  env.dom.addBtn.click();
  await tick(10);
  assert.equal(env.dom.toast.style.display, 'block', 'the toast is revealed');
  assert.notEqual(env.dom.toast.textContent, '', 'the toast carries the message');

  // A failing poll must reveal the banner before writing it.
  env.setFetch(() => { throw new Error('down'); });
  await env.refresh();
  assert.equal(env.dom.connBanner.classList.contains('show'), true, 'the connection banner is revealed');
  assert.notEqual(env.dom.connBanner.textContent, '', 'the connection banner carries the message');
  env.close();
}

// ------------------------------------------------ malformed RPC data is survived
// Every task field comes from the RPC peer and may be any type; one bad task must
// degrade its own label, not take down the whole list.
{
  const env = await loadPopup({
    rpcHandler: sequence([dashboard({
      active: [
        { gid: 'good', status: 'active', totalLength: '100', completedLength: '50', files: [{ path: '/d/good.bin', uris: [{ uri: 'http://h/good.bin' }] }] },
        { gid: 'weird', status: 42, totalLength: {}, completedLength: null, downloadSpeed: [], files: 'not-an-array' },
        { gid: 'bad-uri', status: 'active', totalLength: 'x', completedLength: 'y', files: [{ path: 5, uris: [{ uri: { nope: true } }] }] }
      ]
    })])
  });
  assert.deepEqual(cardGids(env.dom.list), ['good', 'weird', 'bad-uri'],
    'malformed tasks still render instead of aborting the poll');
  const weird = readCard(cardFor(env.dom.list, 'weird'));
  assert.equal(weird.name, 'weird', 'a task with no usable name falls back to its gid');
  assert.equal(weird.speed, '', 'a non-string downloadSpeed does not render as a speed');
  env.close();
}

// --------------------------- a late retry explanation still reaches the card
// A failed multi-file torrent is deliberately not retryable (only its per-file web
// seeds are known), so the card must say WHY. That explanation is derived from
// `files`, which arrives one poll after the error card first renders — the detail
// request can fail, fault per gid, or fall beyond DETAIL_BATCH_SIZE. When the
// write was nested inside the progress block, the `retryBlocked` flip came with no
// change to status/lengths/errorMessage, the guard skipped it, and the card kept
// the bare error code: no Retry button and no reason.
{
  const filesByGid = {
    multi: [
      { path: '/d/a.bin', uris: [{ uri: 'http://h/a.bin' }] },
      { path: '/d/b.bin', uris: [{ uri: 'http://h/b.bin' }] }
    ]
  };
  let detailCalls = 0;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        detailCalls++;
        // The first attempt fails at the transport level; the second succeeds.
        if (detailCalls === 1) throw new Error('transport down');
        return detailResponse(body, filesByGid);
      }
      if (body.method === 'system.multicall') {
        return dashboard({ stopped: [task('multi', { status: 'error', errorCode: '1', errorMessage: '' })] });
      }
      return 'ok';
    }
  });

  const sizeElOf = (gid) => {
    const card = cardFor(env.dom.list, gid);
    const meta = card.children.find((c) => c.classList.contains('meta'));
    return meta.children[0];
  };
  assert.equal(sizeElOf('multi').title, 'errCode',
    'before the file detail arrives the card falls back to the error code');

  await env.refresh();
  assert.equal(detailCalls >= 2, true, 'the failed detail request is retried on the next poll');
  assert.equal(sizeElOf('multi').title, 'retryUnavailableMultiFile',
    'once the multi-file detail lands the card explains why Retry is unavailable');
  assert.equal(sizeElOf('multi').textContent, 'errCode',
    'the visible text stays the failure reason; only the title carries the explanation');
  // `title` is hover-only, so the reason a multi-file torrent cannot be retried
  // was invisible to keyboard and screen-reader users: there is no Retry button
  // and no other element carrying the sentence. The card group exposes it as its
  // accessible description instead.
  assert.equal(cardFor(env.dom.list, 'multi').getAttribute('aria-description'), 'retryUnavailableMultiFile',
    'the explanation for the missing Retry button is announced, not just hovered');
  const hint = cardFor(env.dom.list, 'multi').children.find((c) => c.classList.contains('hint'));
  assert.equal(hint.textContent, 'retryUnavailableMultiFile',
    'and it is visible on the card itself, so a sighted user does not have to hover');
  assert.equal(hint.style.display, '', 'the hint line is shown while a reason exists');

  env.close();
}

// ------------------------------------- a reply that is not a gid is not a success
// `addUri()` answers with the gid it chose, or throws — a `result` that is not a
// gid is reconciled against the chosen gid and, when that cannot be confirmed,
// reported as a failure. It used to return '' and the popup then armed the guard
// with a sentinel and toasted "Task re-queued" for a download that might not
// exist, hiding Retry for the grace period.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        return detailResponse(body, { 'err-1': [{ path: '/d/one.bin', uris: [{ uri: 'http://h/one.bin' }] }] });
      }
      if (body.method === 'aria2.addUri') return 424242; // a numeric gid
      if (body.method === 'aria2.tellStatus') return { status: 'active' }; // no gid echoed
      if (body.method === 'system.multicall') {
        return dashboard({ stopped: [task('err-1', { status: 'error', errorCode: '1' })] });
      }
      return 'ok';
    }
  });
  await tick();
  const retryOf = () => readCard(cardFor(env.dom.list, 'err-1')).buttons.find((b) => b.act === 'retry');
  assert.equal(retryOf().display, '', 'a retryable error card shows its Retry button');

  const retryBtn = cardFor(env.dom.list, 'err-1').children
    .find((c) => c.classList.contains('actions')).children.find((b) => b.dataset.act === 'retry');
  retryBtn.dispatchEvent({ type: 'click', target: retryBtn });
  await tick(20);
  assert.equal(env.dom.toast.className, 'err', 'a reply that is not a gid is reported as a failure');
  assert.equal(retryOf().display, '', 'and the guard stays disarmed, so the user can try again');
  env.close();
}

// The guard is armed with the gid the retry really created, and lifts once that
// download is gone from every poll.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        return detailResponse(body, { 'err-1': [{ path: '/d/one.bin', uris: [{ uri: 'http://h/one.bin' }] }] });
      }
      if (body.method === 'aria2.addUri') return 'aaaaaaaaaaaaaaaa';
      if (body.method === 'system.multicall') {
        return dashboard({ stopped: [task('err-1', { status: 'error', errorCode: '1' })] });
      }
      return 'ok';
    }
  });
  await tick();
  const retryOf = () => readCard(cardFor(env.dom.list, 'err-1')).buttons.find((b) => b.act === 'retry');
  const retryBtn = cardFor(env.dom.list, 'err-1').children
    .find((c) => c.classList.contains('actions')).children.find((b) => b.dataset.act === 'retry');
  retryBtn.dispatchEvent({ type: 'click', target: retryBtn });
  await tick(20);
  assert.equal(retryOf().display, 'none', 'the guard hides Retry right after queuing');
  assert.equal(env.dom.toast.className, '', 'a real gid is a success');

  // The queued gid never appears in any poll (it was already dropped by aria2).
  for (let i = 0; i < 6; i++) await env.refresh();
  assert.equal(retryOf().display, '',
    'the guard lifts after RETRY_GRACE_POLLS once the re-queued download is gone');
  env.close();
}

// The grace period is measured in POLLS, not render passes. `renderList()` runs
// twice on any poll whose detail request returns something, so a counter
// incremented inside `updateTaskNode()` advanced two steps per poll and released
// the guard after ~2 polls instead of the documented 4 — re-enabling Retry while
// the re-queued copy still existed.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        // Every detail request succeeds, so EVERY poll renders twice.
        return detailResponse(body, { 'err-g': [{ path: '/d/g.bin', uris: [{ uri: 'http://h/g.bin' }] }] });
      }
      if (body.method === 'aria2.addUri') return 'new-gid-not-in-any-poll';
      if (body.method === 'system.multicall') {
        return dashboard({ stopped: [task('err-g', { status: 'error', errorCode: '1' })] });
      }
      return 'ok';
    }
  });
  await tick();
  const retryOf = () => readCard(cardFor(env.dom.list, 'err-g')).buttons.find((b) => b.act === 'retry');
  const retryBtn = cardFor(env.dom.list, 'err-g').children
    .find((c) => c.classList.contains('actions')).children.find((b) => b.dataset.act === 'retry');
  retryBtn.dispatchEvent({ type: 'click', target: retryBtn });
  await tick(20);
  assert.equal(retryOf().display, 'none', 'the guard hides Retry right after queuing');

  // Two polls is exactly the count at which a twice-per-poll counter would lift.
  await env.refresh();
  await env.refresh();
  assert.equal(retryOf().display, 'none',
    'the guard is still armed after two polls, even though each poll rendered twice');
  // ...and it does lift, so the counter is not simply frozen.
  for (let i = 0; i < 4; i++) await env.refresh();
  assert.equal(retryOf().display, '',
    'the guard still lifts once the full poll grace period has passed');
  env.close();
}

// ------------------------------ an unconfirmed proxy change is not claimed as done
// When `changeOption` misses the worker's deadline the reply is lost, so whether
// aria2 applied the proxy is unknown. The popup used to show "Task proxy applied",
// a positive claim about an operation logged as unknown — if the daemon never
// received it, the task keeps the old proxy and the user was told otherwise.
{
  const env = await loadPopup({
    messages: {
      toastProxyUnconfirmed: { message: 'Proxy change not confirmed' },
      toastProxyApplied: { message: 'Task proxy applied: $1', placeholders: { 1: { content: '$1' } } }
    },
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [task('p1')] });
      return 'OK';
    }
  });
  await tick(); await tick();
  // The worker reports the timeout path.
  env.setSendMessage(async () => ({ ok: true, proxy: 'http://p:1', resumed: true, unconfirmed: true }));
  const card = cardFor(env.dom.list, 'p1');
  const nameEl = card.children.find((c) => c.classList.contains('task-head')).children
    .find((c) => c.classList.contains('name'));
  nameEl.click();
  await tick(10);
  env.dom.proxyInput.value = 'http://p:1';
  env.dom.proxySaveBtn.click();
  await tick(20);
  assert.match(env.dom.toast.textContent, /not confirmed/,
    'an unconfirmed proxy change says so instead of claiming it took effect');
  env.close();
}

// ------------------- an unreadable config never talks to a guessed daemon
// Three failed reads used to fall back to DEFAULT_CONFIG and then *act* on it:
// polling, adding and deleting against 127.0.0.1:6800 with no secret — the
// documented default setup, so a local aria2 would have its queue shown and
// mutated as if it were the user's. The background refuses to act on a guessed
// config; the popup must agree.
{
  // Fail every read the page makes (it retries three times).
  const env = await loadPopup({ rpcHandler: (body) => dashboard({}), storageFails: 99 });
  env.dom.uriInput.value = 'https://example.com/big.iso';
  env.dom.addBtn.click();
  await tick(30);
  assert.equal(env.requests.length, 0,
    'no request is made to the factory endpoint when the config could not be read');
  assert.equal(env.dom.toast.className, 'err', 'the refusal is reported to the user');
  env.close();
}

// ------------------- the batch paths honour the same config refusal
// The single-link path refuses to touch a guessed endpoint, but the two *batch*
// entry points — a pasted list and a dropped .torrent — were left without the
// check. With storage unreadable they queued on `127.0.0.1:6800` (the documented
// default setup) with no secret, and the torrent path even reported success.
{
  const env = await loadPopup({ rpcHandler: () => dashboard({}), storageFails: 99 });
  env.requests.length = 0;
  env.dom.uriInput.value = 'https://example.com/1.bin\nhttps://example.com/2.bin';
  env.dom.addBtn.click();
  await tick(30);
  assert.equal(env.requests.length, 0,
    'a pasted list is not queued on the factory endpoint when the config is unreadable');
  assert.equal(env.dom.toast.className, 'err', 'the batch refusal is reported to the user');
  env.close();
}
{
  const env = await loadPopup({ rpcHandler: () => dashboard({}), storageFails: 99 });
  env.requests.length = 0;
  const file = {
    name: 'linux.torrent',
    type: 'application/x-bittorrent',
    size: 1024,
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
  };
  const drop = { dataTransfer: { types: ['Files'], files: [file] } };
  env.document.dispatchEvent({ type: 'drop', dataTransfer: drop.dataTransfer, preventDefault() {} });
  await tick(30);
  assert.equal(env.requests.length, 0,
    'a dropped .torrent is not sent to the factory endpoint when the config is unreadable');
  env.close();
}

// ------------------- an unreadable config must not latch for the page's life
// The `!configKnown` early return used to sit *before* the try/finally, so it
// never reached `scheduleNext()`: after one unreadable read no poll timer
// existed at all, the "click to retry" box re-ran into an identical memoised
// message, and even a later successful `storage.set` produced no request. A
// transient hiccup pinned the popup on "settings unavailable" until it was closed
// and reopened.
{
  // Five failing reads: the page's own three init attempts, plus the two the
  // first poll's recovery attempt makes. The sixth read (a later poll) succeeds.
  const env = await loadPopup({ rpcHandler: () => dashboard({ active: [task('a1')] }), storageFails: 5 });
  assert.equal(env.requests.length, 0, 'no request is made while the config is unknown');
  assert.equal(env.pendingTimers() > 0, true,
    'the poll timer is still armed, so the popup can recover on its own');
  assert.equal(env.dom.globalStat.textContent !== '',
    true, 'the header says something instead of staying on "Connecting..." for ever');
  // Storage recovers: the next poll re-reads it and starts working.
  await env.refresh();
  assert.equal(env.requests.length >= 1, true,
    'a recovered config resumes polling instead of leaving the popup stuck');
  assert.equal(env.requests[0].url, 'http://127.0.0.1:6800/jsonrpc',
    'the recovered poll uses the endpoint the retried read actually returned');
  env.close();
}

// ------------------- a transient storage failure must not pin the defaults
// A config reader that substituted DEFAULT_CONFIG when storage is unreadable would
// be fine for a one-shot use but fatal for a value the popup then caches for its whole
// life: one rejected `storage.get` repointed the popup at 127.0.0.1:6800 with no
// secret, and `onStorageChanged` could never repair it because it only merges keys
// that change afterwards. The popup must retry, then fall back.
{
  const env = await loadPopup({
    rpcHandler: () => dashboard({ active: [task('a1')] }),
    cfg: { rpcUrl: 'http://user-configured:9999/jsonrpc', rpcSecret: 'sekret' }
  });
  // Let the first load finish, then tear that instance down and re-load with a
  // storage layer whose first read rejects. The harness installs a fresh `chrome`
  // per loadPopup(), so the failure is injected before the module imports.
  env.close();
}
{
  // A dedicated loader whose storage rejects exactly once, during init.
  const { installBrowserEnv, settle: settleEnv } = await import('./helpers/dom.mjs');
  const realEnv = installBrowserEnv({ messages: {}, manifest: { version: '1.0.0' } });
  const { chrome, document } = realEnv;
  const api = chrome.api;
  Object.assign(chrome.store, { rpcUrl: 'http://user-configured:9999/jsonrpc', rpcSecret: 'sekret' });
  let getCalls = 0;
  const realGet = api.storage.local.get;
  api.storage.local.get = async (defaults) => {
    getCalls++;
    if (getCalls === 1) throw new Error('storage unavailable');
    return realGet(defaults);
  };
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined });
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: '2.0', id: '1', result: dashboard({ active: [task('a1')] }) })
    };
  };
  const list = document.createElement('div');
  list.id = 'list';
  document.body.append(list);
  for (const id of ['globalStat', 'toast', 'connBanner', 'uriInput', 'addBtn', 'pauseAllBtn',
    'dropOverlay', 'purgeBtn', 'openOptions', 'proxyDialog', 'proxyTaskName', 'taskProxyInput',
    'proxyDlgErr', 'proxyDlgHint', 'proxyCancelBtn', 'proxySaveBtn', 'pickTorrentBtn',
    'torrentFileInput']) {
    const el = document.createElement(id.includes('Btn') ? 'button' : 'div');
    el.id = id;
    document.body.append(el);
  }
  const url = new URL('../../src/popup.js', new URL('./helpers/popup-harness.mjs', import.meta.url));
  await import(`${url.href}?popupstorage=${Math.random()}`);
  document.dispatchEvent({ type: 'DOMContentLoaded', target: document });
  await settleEnv(20);

  assert.equal(getCalls >= 2, true, 'a failed config read is retried instead of accepted');
  assert.ok(requests.length >= 1, 'the popup polls after the retry');
  assert.equal(requests[0].url, 'http://user-configured:9999/jsonrpc',
    'the popup keeps the configured endpoint rather than pinning the factory default');
  assert.equal(JSON.stringify(requests[0].body).includes('token:sekret'), true,
    'the configured RPC secret survives a transient read failure');
  document.dispatchEvent({ type: 'pagehide', target: document });
  realEnv.teardown();
}

// ------------------- idle polling never shortens the configured interval
// The idle branch exists to *slow* polling down once nothing is running. Without
// an outer max(), a configured interval above the 15s backoff ceiling was clamped
// DOWN to 15s, so a user who asked for 60s got 4x the RPC rate they configured —
// on exactly the path meant to be the quietest.
{
  const delays = [];
  const realSetTimeout = globalThis.setTimeout;
  const env = await loadPopup({
    rpcHandler: () => dashboard({}),
    cfg: { pollIntervalMs: 60000 }
  });
  // Capture what the poll loop asks for. `loadPopup` has already installed its own
  // wrapper, so wrap that one to observe the delay without disturbing teardown.
  const wrapped = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => {
    // >= 4500 excludes the RPC client's own 3500ms timeout timer; only the poll
    // loop schedules anything in the seconds-plus range.
    if (typeof delay === 'number' && delay >= 4500) delays.push(delay);
    return wrapped(fn, delay, ...args);
  };
  // Nothing is running, so the next scheduled poll is the idle one.
  await env.refresh();
  globalThis.setTimeout = wrapped;
  assert.ok(delays.length >= 1, 'an idle poll was scheduled');
  assert.equal(delays.every((d) => d >= 60000), true,
    `idle polling must not be faster than the configured 60000ms (got ${JSON.stringify(delays)})`);
  env.close();
  globalThis.setTimeout = realSetTimeout;
}

// ------------------------------ two links on ONE line are two downloads
// Splitting on line breaks only silently merged a same-line paste into a single
// bogus URI: the WHATWG parser turns the separating space into `%20` and keeps the
// first host, so aria2 received one download whose path contained the second URL.
// The toast still said "added" and the input was cleared.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') {
        const subs = body.params?.[0] ?? [];
        if (subs.length && subs.every((c) => c.methodName === 'aria2.addUri')) {
          return subs.map(() => ['gid']);
        }
        return dashboard({});
      }
      if (body.method === 'aria2.addUri') return 'gid';
      return 'ok';
    }
  });
  await tick();
  const cases = [
    ['http://a.example/1.zip http://b.example/2.zip', 2],
    ['https://a/1.zip ftp://b/2.zip magnet:?xt=urn:btih:abc', 3],
    ['http://a/1.zip\nhttp://b/2.zip', 2]
  ];
  for (const [input, expected] of cases) {
    env.requests.length = 0;
    env.dom.uriInput.value = input;
    env.dom.addBtn.dispatchEvent({ type: 'click', target: env.dom.addBtn });
    await tick(20);
    const singles = env.requests.filter((r) => r.body?.method === 'aria2.addUri');
    const batch = env.requests.find((r) => r.body?.method === 'system.multicall'
      && r.body.params?.[0]?.every?.((c) => c.methodName === 'aria2.addUri'));
    const count = singles.length + (batch ? batch.body.params[0].length : 0);
    assert.equal(count, expected, `${JSON.stringify(input)} queues ${expected} separate downloads`);
  }
  // A space inside a path, and a magnet's dn, must survive untouched.
  for (const [input, expected] of [
    ['http://host/my file.pdf', 'http://host/my file.pdf'],
    ['magnet:?xt=urn:btih:abc&dn=my file name', 'magnet:?xt=urn:btih:abc&dn=my file name']
  ]) {
    env.requests.length = 0;
    env.dom.uriInput.value = input;
    env.dom.addBtn.dispatchEvent({ type: 'click', target: env.dom.addBtn });
    await tick(20);
    const single = env.requests.find((r) => r.body?.method === 'aria2.addUri');
    assert.equal(single.body.params[0][0], expected, `${JSON.stringify(input)} is not split on its internal space`);
  }
  env.close();
}

// --------------------------------- a failed action still re-polls
// The failure is usually *because* the task moved on (aria2 answers "Active
// Download not found for GID#…" for a download that just finished). Without a
// refresh the card kept showing "Downloading · Pause" for a task that had already
// completed, until the next scheduled poll — up to the 60s maximum interval.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, { g1: [{ path: '/d/a.bin', uris: [{ uri: 'http://h/a.bin' }] }] });
      if (body.method === 'aria2.pause') throw new Error('GID cannot be paused now');
      if (body.method === 'system.multicall') return dashboard({ active: [task('g1')] });
      return 'ok';
    }
  });
  await tick();
  const before = env.requests.length;
  const card = cardFor(env.dom.list, 'g1');
  const toggle = card.children.find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'toggle');
  toggle.dispatchEvent({ type: 'click', target: toggle });
  await tick(30);
  const dashboards = env.requests.slice(before).filter((r) => r.body?.method === 'system.multicall'
    && r.body.params?.[0]?.[0]?.methodName === 'aria2.getGlobalStat');
  assert.equal(dashboards.length >= 1, true,
    'a failed action triggers a re-poll instead of leaving the card stale');
  env.close();
}

// ------------------------- error codes are translated, not just numbered
{
  const env = await loadPopup({
    messages: {
      errCode: { message: 'Error code $1', placeholders: { 1: { content: '$1' } } },
      aria2Err9: { message: 'Not enough disk space' },
      aria2Err24: { message: 'HTTP authentication failed' }
    },
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, {
        e9: [{ path: '/d/a.bin', uris: [{ uri: 'http://h/a.bin' }] }],
        e24: [{ path: '/d/b.bin', uris: [{ uri: 'http://h/b.bin' }] }],
        e99: [{ path: '/d/c.bin', uris: [{ uri: 'http://h/c.bin' }] }]
      });
      if (body.method === 'system.multicall') {
        return dashboard({ stopped: [
          task('e9', { status: 'error', errorCode: '9', errorMessage: '' }),
          task('e24', { status: 'error', errorCode: '24', errorMessage: '' }),
          task('e99', { status: 'error', errorCode: '99', errorMessage: '' })
        ] });
      }
      return 'ok';
    }
  });
  await tick(); await tick();
  const sizeOf = (gid) => {
    const meta = cardFor(env.dom.list, gid).children.find((c) => c.classList.contains('meta'));
    return meta.children[0].textContent;
  };
  assert.equal(sizeOf('e9'), 'Not enough disk space (Error code 9)',
    'a known aria2 error code is explained, keeping the number for reference');
  assert.equal(sizeOf('e24'), 'HTTP authentication failed (Error code 24)',
    'a second code maps independently');
  assert.equal(sizeOf('e99'), 'Error code 99',
    'an unknown code still shows the bare number rather than inventing a meaning');
  env.close();
}

// ------------------- focus survives a card disappearing
// A card that drops out of the poll is removed from the DOM. If it held focus, the
// browser resets focus to <body> and a keyboard user deleting several tasks has to
// tab in from the header again after each one.
{
  let phase = 0;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') {
        return phase === 0
          ? dashboard({ active: [task('k1'), task('k2')] })
          : dashboard({ active: [task('k2')] });
      }
      return 'ok';
    }
  });
  await tick();
  const first = cardFor(env.dom.list, 'k1');
  const del = first.children.find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'delete');
  del.focus();
  assert.equal(env.document.activeElement, del, 'the delete button holds focus');
  phase = 1;
  await env.refresh();
  await tick(10);
  assert.notEqual(env.document.activeElement, del,
    'focus leaves the removed button instead of staying on a detached node');
  assert.equal(env.document.activeElement?.classList?.contains('task') ?? false, true,
    'focus lands on the neighbouring card, so the user stays in the list');
  assert.equal(env.document.activeElement.dataset.gid, 'k2', 'the survivor is the one focused');
  env.close();
}

// ------------------- each pasted link carries a reconcilable gid
// `addUriList()` used to be the only add path with no client-chosen gid, so a
// multicall whose reply was lost could not be reconciled: the popup reported a
// flat failure, kept every link in the box, and the retry queued all of them a
// second time. Every sub-call now names its own gid, which is what makes the
// timeout probe in lib/rpc.js (covered by tests/rpc.test.mjs) answerable.
{
  const chosen = [];
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') {
        const batch = body.params[0];
        if (batch.every((c) => c.methodName === 'aria2.addUri')) {
          for (const call of batch) chosen.push(call.params[1]?.gid ?? '');
          return batch.map((_, i) => [`gid${i}`]);
        }
        return dashboard({});
      }
      return 'ok';
    }
  });
  env.requests.length = 0;
  env.dom.uriInput.value = 'https://a.example/1.bin\nhttps://a.example/2.bin';
  env.dom.addBtn.click();
  await tick(30);
  assert.equal(chosen.length, 2, 'each pasted link is its own addUri sub-call');
  assert.equal(chosen.every((gid) => /^[0-9a-f]{16}$/.test(gid)), true,
    'each sub-call carries the 16-hex gid a lost reply can be reconciled against');
  assert.equal(new Set(chosen).size, 2, 'the gids are distinct per link');
  assert.equal(env.dom.uriInput.value, '',
    'a batch that aria2 accepted clears the box instead of inviting a duplicate retry');
  env.close();
}

// ------------------- the proxy dialog performs what its button says
// `editingTask.mode` (captured when the dialog opened) drove only the labels,
// while `saveTaskProxy()` re-derived the action from the live card. A task that
// failed while the dialog was open therefore turned "Save & Apply" into a silent
// re-queue: a brand-new download through the proxy, orphaning the partial file.
{
  let failing = false;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        return detailResponse(body, { g1: [{ path: '/d/a.bin', uris: [{ uri: 'http://h/a.bin' }] }] });
      }
      if (body.method === 'system.multicall') {
        return failing
          ? dashboard({ stopped: [task('g1', { status: 'error', errorCode: '1' })] })
          : dashboard({ active: [task('g1')] });
      }
      return 'ok';
    }
  });
  await tick(); await tick();
  // Open the dialog on the live task ("Save & Apply").
  const name = cardFor(env.dom.list, 'g1').children
    .find((c) => c.classList.contains('task-head')).children
    .find((c) => c.classList.contains('name'));
  name.dispatchEvent({ type: 'click', target: name });
  await tick(10);
  assert.equal(env.dom.proxySaveBtn.textContent, 'proxyDlgSave',
    'the dialog opened in live mode, so its button offers a live change');
  // The task fails while the dialog is open.
  failing = true;
  await env.refresh();
  await tick(10);
  env.requests.length = 0;
  env.dom.proxySaveBtn.dispatchEvent({ type: 'click', target: env.dom.proxySaveBtn });
  await tick(20);
  assert.equal(env.requests.some((r) => r.body?.method === 'aria2.addUri'), false,
    'a stale "Save & Apply" does not silently re-queue the task as a new download');
  assert.equal(env.dom.toast.className, 'err',
    'the mismatch is reported instead of being performed');
  assert.match(env.dom.toast.textContent, /toastProxyTaskChanged/,
    'and the message says the task changed, not that it is "not editable"');
  env.close();
}

// ------------------- a storage read that never settles cannot kill the page
//
// A hung storage.local.get never rejects, so nothing but an explicit timeout ends
// it. Before the bound was added the init loop awaited for ever: rpc stayed null,
// the header sat on "Connecting..." and no timer was ever armed, so the popup was
// dead until it was closed and reopened. The bound turns it into an ordinary
// "config unreadable" state, which at least renders a retryable error box and
// keeps the polling loop alive.
{
  const env = await loadPopup({
    storageHangs: true,
    rpcHandler: sequence([dashboard({ active: [task('a1')] })])
  });
  // Each read is bounded at 3s: the init read, then the first poll's recovery
  // read. Give both enough time to time out and the error state to render.
  await settle(7000);
  assert.equal(env.dom.list.children.length > 0, true,
    'a hung config read still ends in a rendered state instead of an empty, dead popup');
  assert.notEqual(env.dom.globalStat.textContent, '',
    'the header reports the unreadable config instead of staying blank for ever');
  assert.equal(env.requests.length, 0,
    'no RPC is issued against a guessed endpoint while the config is unreadable');
  assert.equal(env.pendingTimers() > 0, true,
    'the polling timer is still armed, so the popup can recover on its own');
  env.close();
}
// ------------------- a commented-out link in a paste is never queued
// `text/uri-list` uses `#` for comments and pasted download lists use the same
// convention. Splitting before dropping the comment line turned
// `# https://off.example/x.zip` into a stray `#` plus a *live* link, so a download
// the user had explicitly commented out was queued. The box must also survive a
// batch that is still in flight when the user starts typing the next link.
{
  let resolveBatch = null;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall'
        && body.params[0].every((c) => c.methodName === 'aria2.addUri')) {
        return new Promise((resolve) => { resolveBatch = () => resolve(body.params[0].map((_, i) => [`gid${i}`])); });
      }
      if (body.method === 'system.multicall') return dashboard({});
      return 'ok';
    }
  });
  await tick();
  env.requests.length = 0;
  env.dom.uriInput.value = '# backup mirror\n# https://off.example/x.zip\nhttps://a/1.bin\nhttps://a/2.bin';
  env.dom.addBtn.click();
  await tick(10);
  const batch = env.requests.find((r) => r.body.method === 'system.multicall'
    && r.body.params[0].every((c) => c.methodName === 'aria2.addUri'));
  assert.deepEqual(batch.body.params[0].map((c) => c.params[0][0]), ['https://a/1.bin', 'https://a/2.bin'],
    'a commented-out link is never handed to aria2');
  // The user types the next link while the batch is still in flight.
  env.dom.uriInput.value = 'https://typed.example/new.bin';
  resolveBatch();
  await tick(20);
  assert.equal(env.dom.uriInput.value, 'https://typed.example/new.bin',
    'text typed during the batch is not overwritten by the leftover write-back');
  env.close();
}

// ------------------- a multi-file drop adds every .torrent
// Only `files[0]` used to be added and the rest were discarded without a word —
// and in a mixed selection the "only .torrent files" message hid the fact that a
// real .torrent beside the .zip had been thrown away.
{
  const env = await loadPopup({
    messages: {
      toastTorrentAddedMany: { message: 'Queued $1 torrent(s).', placeholders: { 1: { content: '$1' } } },
      toastTorrentAddedManyPartial: {
        message: 'Queued $1 torrent(s); $2 could not be added — $3',
        placeholders: { 1: { content: '$1' }, 2: { content: '$2' }, 3: { content: '$3' } }
      },
      errNotTorrent: { message: 'Only .torrent files can be dropped here.' }
    },
    rpcHandler: (body) => (body.method === 'aria2.addTorrent' ? 'tgid' : dashboard({}))
  });
  await tick();
  env.requests.length = 0;
  const mk = (name, type = 'application/x-bittorrent') => ({
    name, type, size: 1024, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
  });
  const files = [mk('a.torrent'), mk('b.torrent'), mk('notes.zip', 'application/zip')];
  env.document.dispatchEvent({ type: 'drop', dataTransfer: { types: ['Files'], files }, preventDefault() {} });
  await tick(30);
  assert.equal(env.requests.filter((r) => r.body.method === 'aria2.addTorrent').length, 2,
    'every .torrent of a multi-file drop is queued, not only the first');
  assert.equal(env.dom.toast.className, 'err', 'the file that could not be added is reported');
  assert.match(env.dom.toast.textContent, /Queued 2 torrent\(s\); 1 could not be added/,
    'one sentence reports the whole selection, with the reason for the odd one out');
  env.close();
}

// ------------------- a drop carrying several links queues them all
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall'
        && body.params[0].every((c) => c.methodName === 'aria2.addUri')) {
        return body.params[0].map((_, i) => [`gid${i}`]);
      }
      if (body.method === 'system.multicall') return dashboard({});
      return 'ok';
    }
  });
  await tick();
  env.requests.length = 0;
  const dataTransfer = {
    types: ['text/uri-list'],
    getData: (type) => (type === 'text/uri-list'
      ? '# mirrors\nhttps://a/1.bin\nhttps://a/2.bin\nhttps://a/3.bin'
      : '')
  };
  env.document.dispatchEvent({ type: 'drop', dataTransfer, preventDefault() {} });
  await tick(20);
  const batch = env.requests.find((r) => r.body.method === 'system.multicall'
    && r.body.params[0].every((c) => c.methodName === 'aria2.addUri'));
  assert.ok(batch, 'a drop carrying several links queues them');
  assert.equal(batch.body.params[0].length, 3, 'all three links are queued and the comment line is not');
  env.close();
}

// ------------------- the .torrent picker is reachable without a mouse
{
  const env = await loadPopup({
    rpcHandler: (body) => (body.method === 'aria2.addTorrent' ? 'tgid' : dashboard({}))
  });
  await tick();
  env.requests.length = 0;
  let opened = 0;
  env.dom.torrentFileInput.click = () => { opened++; };
  env.dom.pickTorrentBtn.click();
  assert.equal(opened, 1, 'the picker button opens the file chooser');
  const file = {
    name: 'a.torrent', type: 'application/x-bittorrent', size: 2048,
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
  };
  env.dom.torrentFileInput.files = [file];
  env.dom.torrentFileInput.dispatchEvent({ type: 'change', target: env.dom.torrentFileInput });
  await tick(20);
  assert.ok(env.requests.find((r) => r.body.method === 'aria2.addTorrent'),
    'a file chosen in the picker is queued, which is the keyboard path to a .torrent');
  assert.equal(env.dom.torrentFileInput.value, '', 'the selection is cleared so the same file can be picked again');
  env.close();
}

// ------------------- a torrent aria2 would drop the connection for is refused
// `--rpc-max-request-size` defaults to 2 MiB and aria2 *drops the connection* on a
// larger request, so a torrent whose base64 payload would exceed it could never
// be added — and the failure surfaced as "cannot connect to Aria2".
{
  const env = await loadPopup({
    messages: { errTorrentTooBig: { message: 'too big' } },
    rpcHandler: () => dashboard({})
  });
  await tick();
  env.requests.length = 0;
  const file = {
    name: 'huge.torrent', type: 'application/x-bittorrent', size: 2 * 1024 * 1024,
    arrayBuffer: async () => new Uint8Array(8).buffer
  };
  env.document.dispatchEvent({ type: 'drop', dataTransfer: { types: ['Files'], files: [file] }, preventDefault() {} });
  await tick(20);
  assert.equal(env.requests.length, 0, 'a torrent that cannot fit aria2\'s default request limit is not sent');
  assert.equal(env.dom.toast.textContent, 'too big', 'and the reason is the size, not a connection failure');
  env.close();
}

// ------------------- an unchanged proxy is not sent to the worker
// `changeOption` on an active download makes aria2 pause the group, swap the
// option and restart it — so re-sending the value the task already has drops every
// live connection for nothing. aria2's own normalisation is applied, so a
// differently spelled but identical proxy counts as unchanged.
{
  const env = await loadPopup({
    messages: { toastProxyUnchanged: { message: 'Proxy unchanged' } },
    rpcHandler: (body) => {
      if (body.method === 'aria2.getOption') return { 'all-proxy': 'http://proxy:8080' };
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [task('p1')] });
      return 'OK';
    }
  });
  await tick(); await tick();
  let sent = 0;
  env.setSendMessage(async () => { sent++; return { ok: true, proxy: 'http://proxy:8080', resumed: true }; });
  const nameEl = cardFor(env.dom.list, 'p1').children
    .find((c) => c.classList.contains('task-head')).children.find((c) => c.classList.contains('name'));
  nameEl.click();
  await tick(10);
  assert.equal(env.dom.proxyInput.value, 'http://proxy:8080', 'the dialog shows the proxy the task already has');
  env.dom.proxyInput.value = 'proxy:8080';
  env.dom.proxySaveBtn.click();
  await tick(20);
  assert.equal(sent, 0, 'an unchanged proxy is never sent, so aria2 does not restart the download');
  assert.match(env.dom.toast.textContent, /unchanged/, 'and the user is told nothing was changed');
  assert.equal(env.dom.toast.className, '', 'not as an error');
  // Control: a real change does go to the worker, so the skip above is a decision
  // and not a dialog that never armed its Save button.
  nameEl.click();
  await tick(10);
  env.dom.proxyInput.value = 'http://other:3128';
  env.dom.proxySaveBtn.click();
  await tick(20);
  assert.equal(sent, 1, 'a changed proxy is sent to the worker');
  env.close();
}

// ------------------- clicking a busy task name explains itself
{
  let hang = false;
  const env = await loadPopup({
    messages: { toastTaskBusy: { message: 'Another action is still running' } },
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [task('p1')] });
      if (hang && body.method === 'aria2.forceRemove') return new Promise(() => {});
      return 'OK';
    }
  });
  await tick(); await tick();
  hang = true;
  const card = cardFor(env.dom.list, 'p1');
  const del = card.children.find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'delete');
  del.dispatchEvent({ type: 'click', target: del });
  await tick(10);
  const nameEl = card.children.find((c) => c.classList.contains('task-head')).children
    .find((c) => c.classList.contains('name'));
  nameEl.dispatchEvent({ type: 'click', target: nameEl });
  await tick(10);
  assert.match(env.dom.toast.textContent, /still running/, 'a click on a busy task says why nothing happened');
  assert.equal(env.dom.proxyDlg.open, false, 'and does not open the dialog');
  env.close();
}

// ------------------- a status transition keeps the name and the retry data
// The poll renders before the detail request it triggers, so deleting the cached
// answer on a transition made every pause and every failure flash a raw gid — and a
// task that had just failed showed a false "no recoverable source" explanation with
// no Retry button, for a whole poll interval.
{
  const bare = (gid, over) => {
    const row = task(gid, over);
    delete row.files;
    return row;
  };
  let status = 'active';
  let detailCalls = 0;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        detailCalls++;
        return detailResponse(body, { t1: [{ path: '/d/report.pdf', uris: [{ uri: 'http://h/report.pdf' }] }] });
      }
      if (body.method === 'system.multicall') return dashboard({ active: [bare('t1', { status })] });
      return 'ok';
    }
  });
  await tick(); await tick();
  assert.equal(readCard(cardFor(env.dom.list, 't1')).name, 'report.pdf', 'the name comes from the cached file detail');
  assert.equal(detailCalls >= 1, true, 'the detail really was fetched for a poll row that carries no files');
  const before = detailCalls;
  status = 'paused';
  await env.refresh();
  assert.equal(detailCalls > before, true, 'the transition re-reads the detail in the same poll');
  assert.equal(readCard(cardFor(env.dom.list, 't1')).name, 'report.pdf',
    'pausing a task does not flash its raw gid while the new detail is in flight');
  status = 'error';
  await env.refresh();
  const failed = readCard(cardFor(env.dom.list, 't1'));
  assert.equal(failed.name, 'report.pdf', 'a task that just failed keeps its name');
  assert.notEqual(failed.buttons.find((b) => b.act === 'retry').display, 'none',
    'and keeps its Retry button');
  assert.equal(cardFor(env.dom.list, 't1').getAttribute('aria-description'), null,
    'without the false "no recoverable source" explanation');
  env.close();
}

// ------------------- a status that is not a string still renders
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [task('weird', { status: 42 })] });
      return 'ok';
    }
  });
  await tick(); await tick();
  const card = readCard(cardFor(env.dom.list, 'weird'));
  assert.equal(card.badge, 'statusUnknown', 'a status that is not a string renders a translated badge');
  assert.equal(card.buttons.find((b) => b.act === 'toggle').display, 'none',
    'and no visible, unlabelled toggle button that would do nothing when clicked');
  env.close();
}

// ------------------- an endpoint swap drops the previous daemon's cards
{
  let swapped = false;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (swapped) throw new TypeError('Failed to fetch');
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [task('a1')] });
      return 'ok';
    }
  });
  await tick(); await tick();
  assert.equal(cardGids(env.dom.list).length, 1, 'a card from the first endpoint is on screen');
  swapped = true;
  await env.chrome.api.storage.local.set({ rpcUrl: 'http://other:6800/jsonrpc' });
  await tick(20);
  assert.equal(cardGids(env.dom.list).length, 0,
    'the previous daemon\'s cards are dropped, so their buttons cannot act on the new endpoint');
  env.close();
}

// ------------------- purge reports what was really cleared
{
  const env = await loadPopup({
    messages: {
      toastPurgedPartial: {
        message: 'Cleared $1; $2 could not be cleared.',
        placeholders: { 1: { content: '$1' }, 2: { content: '$2' } }
      }
    },
    rpcHandler: (body) => {
      if (body.method === 'aria2.tellStopped') {
        return [{ gid: 'done1', status: 'complete' }, { gid: 'gone', status: 'removed' }];
      }
      // (the client turns the pages into {rows, truncated})
      if (body.method === 'system.multicall'
        && body.params[0].every((c) => c.methodName === 'aria2.removeDownloadResult')) {
        return [[0], { code: 1, message: 'GID not found' }];
      }
      if (body.method === 'system.multicall') return dashboard({});
      return 'ok';
    }
  });
  await tick(); await tick();
  env.requests.length = 0;
  env.dom.purgeBtn.click();
  await tick(20);
  assert.equal(env.requests.filter((r) => r.body.method === 'aria2.tellStopped').length, 1,
    'purge lists the stopped records itself instead of trusting the page');
  assert.match(env.dom.toast.textContent, /Cleared 1; 1 could not be cleared/,
    'the toast counts what was really cleared, not what was asked for');
  assert.equal(env.dom.toast.className, 'err', 'a partial purge is reported as a problem');
  env.close();
}

// ------------------- a retry replays the headers the download was intercepted with
// aria2 keeps the `Referer`/`Cookie` an intercepted download was queued with only
// inside the task, and `getOption` does not answer for a stopped gid — so a retry
// used to re-queue the URI without them and a login-gated download failed again
// every time. The headers are remembered per gid (memory-only session storage,
// see lib/headers.js) and carried over to the gid the retry creates.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        return detailResponse(body, { 'err-1': [{ path: '/d/one.bin', uris: [{ uri: 'http://h/one.bin' }] }] });
      }
      if (body.method === 'aria2.addUri') return 'newgid0000000001';
      if (body.method === 'system.multicall') {
        return dashboard({ stopped: [task('err-1', { status: 'error', errorCode: '1' })] });
      }
      return 'ok';
    }
  });
  await tick(); await tick();
  await env.chrome.api.storage.session.set({
    aria2TaskHeaders: {
      'err-1': { h: ['Referer: https://page.example/', 'Cookie: sid=SECRET'], at: Date.now() }
    }
  });
  env.requests.length = 0;
  const retryBtn = cardFor(env.dom.list, 'err-1').children
    .find((c) => c.classList.contains('actions')).children.find((b) => b.dataset.act === 'retry');
  retryBtn.dispatchEvent({ type: 'click', target: retryBtn });
  await tick(20);
  const add = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.ok(add, 'the retry re-queues the failed download');
  assert.deepEqual(add.body.params[1].header, ['Referer: https://page.example/', 'Cookie: sid=SECRET'],
    'and replays the headers it was intercepted with');
  const stored = env.chrome.session.aria2TaskHeaders;
  assert.deepEqual(stored.newgid0000000001?.h, ['Referer: https://page.example/', 'Cookie: sid=SECRET'],
    'the new gid inherits them, so a second failure can be retried too');
  env.close();
}
// ...and a download that was never intercepted retries exactly as before.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        return detailResponse(body, { 'err-2': [{ path: '/d/two.bin', uris: [{ uri: 'http://h/two.bin' }] }] });
      }
      if (body.method === 'aria2.addUri') return 'newgid0000000002';
      if (body.method === 'system.multicall') {
        return dashboard({ stopped: [task('err-2', { status: 'error', errorCode: '1' })] });
      }
      return 'ok';
    }
  });
  await tick(); await tick();
  env.requests.length = 0;
  const retryBtn = cardFor(env.dom.list, 'err-2').children
    .find((c) => c.classList.contains('actions')).children.find((b) => b.dataset.act === 'retry');
  retryBtn.dispatchEvent({ type: 'click', target: retryBtn });
  await tick(20);
  const add = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.equal(add.body.params[1].header, undefined,
    'a task with no remembered headers is re-queued without a header option');
  env.close();
}

// ------------------- the link box keeps pasted line breaks
// The box is a one-row <textarea>. A single-line <input> rewrote a pasted
// multi-line list — Chrome turned the newlines into spaces, other engines
// stripped them — which glued a note onto the previous link, merged two links
// into one bogus URL, and made the `#` comment rule unreachable.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall'
        && body.params[0].every((c) => c.methodName === 'aria2.addUri')) {
        return body.params[0].map((_, i) => [`gid${i}`]);
      }
      if (body.method === 'system.multicall') return dashboard({});
      return 'ok';
    }
  });
  await tick();
  assert.equal(env.dom.uriInput.tagName, 'TEXTAREA',
    'the link box is a textarea, so pasted line breaks survive');
  env.requests.length = 0;
  env.dom.uriInput.value = 'https://a.example/1.bin\n# https://off.example/x.zip\nhttps://a.example/2.bin\nsave it to /tmp please';
  env.dom.addBtn.click();
  await tick(20);
  const batch = env.requests.find((r) => r.body.method === 'system.multicall'
    && r.body.params[0].every((c) => c.methodName === 'aria2.addUri'));
  assert.deepEqual(batch.body.params[0].map((c) => c.params[0][0]),
    ['https://a.example/1.bin', 'https://a.example/2.bin'],
    'both links are queued; the commented-out link and the note line are not');
  assert.equal(env.dom.uriInput.value, 'save it to /tmp please',
    'the note stays in the box on its own line (a comment line is not a link, so it is simply dropped)');
  // Shift+Enter must not submit.
  let submitted = 0;
  const realClick = env.dom.addBtn.click;
  env.dom.addBtn.click = () => { submitted++; realClick(); };
  env.dom.uriInput.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: true, target: env.dom.uriInput, preventDefault() {} });
  await tick(10);
  assert.equal(submitted, 0, 'Shift+Enter inserts a line break instead of submitting');
  env.close();
}

// ------------------- a multi-file drop adds every .torrent
// Only `files[0]` used to be added and the rest were discarded without a word —
// and in a mixed selection the "only .torrent files" message hid the fact that a
// real .torrent beside the .zip had been thrown away.
{
  const env = await loadPopup({
    messages: {
      toastTorrentAddedMany: { message: 'Queued $1 torrent(s).', placeholders: { 1: { content: '$1' } } },
      toastTorrentAddedManyPartial: {
        message: 'Queued $1 torrent(s); $2 could not be added — $3',
        placeholders: { 1: { content: '$1' }, 2: { content: '$2' }, 3: { content: '$3' } }
      },
      errNotTorrent: { message: 'Only .torrent files can be dropped here.' }
    },
    rpcHandler: (body) => (body.method === 'aria2.addTorrent' ? 'tgid' : dashboard({}))
  });
  await tick();
  env.requests.length = 0;
  const mk = (name, type = 'application/x-bittorrent') => ({
    name, type, size: 1024, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
  });
  const files = [mk('a.torrent'), mk('b.torrent'), mk('notes.zip', 'application/zip')];
  env.document.dispatchEvent({ type: 'drop', dataTransfer: { types: ['Files'], files }, preventDefault() {} });
  await tick(30);
  assert.equal(env.requests.filter((r) => r.body.method === 'aria2.addTorrent').length, 2,
    'every .torrent of a multi-file drop is queued, not only the first');
  assert.equal(env.dom.toast.className, 'err', 'the file that could not be added is reported');
  assert.match(env.dom.toast.textContent, /Queued 2 torrent\(s\); 1 could not be added/,
    'one sentence reports the whole selection, with the reason for the odd one out');
  env.close();
}

// ------------------- a drop carrying several links queues them all
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall'
        && body.params[0].every((c) => c.methodName === 'aria2.addUri')) {
        return body.params[0].map((_, i) => [`gid${i}`]);
      }
      if (body.method === 'system.multicall') return dashboard({});
      return 'ok';
    }
  });
  await tick();
  env.requests.length = 0;
  const dataTransfer = {
    types: ['text/uri-list'],
    getData: (type) => (type === 'text/uri-list'
      ? '# mirrors\nhttps://a/1.bin\nhttps://a/2.bin\nhttps://a/3.bin'
      : '')
  };
  env.document.dispatchEvent({ type: 'drop', dataTransfer, preventDefault() {} });
  await tick(20);
  const batch = env.requests.find((r) => r.body.method === 'system.multicall'
    && r.body.params[0].every((c) => c.methodName === 'aria2.addUri'));
  assert.ok(batch, 'a drop carrying several links queues them');
  assert.equal(batch.body.params[0].length, 3, 'all three links are queued and the comment line is not');
  env.close();
}

// ------------------- the .torrent picker is reachable without a mouse
{
  const env = await loadPopup({
    rpcHandler: (body) => (body.method === 'aria2.addTorrent' ? 'tgid' : dashboard({}))
  });
  await tick();
  env.requests.length = 0;
  let opened = 0;
  env.dom.torrentFileInput.click = () => { opened++; };
  env.dom.pickTorrentBtn.click();
  assert.equal(opened, 1, 'the picker button opens the file chooser');
  const file = {
    name: 'a.torrent', type: 'application/x-bittorrent', size: 2048,
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer
  };
  env.dom.torrentFileInput.files = [file];
  env.dom.torrentFileInput.dispatchEvent({ type: 'change', target: env.dom.torrentFileInput });
  await tick(20);
  assert.ok(env.requests.find((r) => r.body.method === 'aria2.addTorrent'),
    'a file chosen in the picker is queued, which is the keyboard path to a .torrent');
  assert.equal(env.dom.torrentFileInput.value, '', 'the selection is cleared so the same file can be picked again');
  env.close();
}

// ------------------- a torrent aria2 would drop the connection for is refused
// `--rpc-max-request-size` defaults to 2 MiB and aria2 *drops the connection* on a
// larger request, so a torrent whose base64 payload would exceed it could never
// be added — and the failure surfaced as "cannot connect to Aria2".
{
  const env = await loadPopup({
    messages: { errTorrentTooBig: { message: 'too big' } },
    rpcHandler: () => dashboard({})
  });
  await tick();
  env.requests.length = 0;
  const file = {
    name: 'huge.torrent', type: 'application/x-bittorrent', size: 2 * 1024 * 1024,
    arrayBuffer: async () => new Uint8Array(8).buffer
  };
  env.document.dispatchEvent({ type: 'drop', dataTransfer: { types: ['Files'], files: [file] }, preventDefault() {} });
  await tick(20);
  assert.equal(env.requests.length, 0, 'a torrent that cannot fit aria2\'s default request limit is not sent');
  assert.equal(env.dom.toast.textContent, 'too big', 'and the reason is the size, not a connection failure');
  env.close();
}

// ------------------- an unchanged proxy is not sent to the worker
// `changeOption` on an active download makes aria2 pause the group, swap the
// option and restart it — so re-sending the value the task already has drops every
// live connection for nothing. aria2's own normalisation is applied, so a
// differently spelled but identical proxy counts as unchanged.
{
  const env = await loadPopup({
    messages: { toastProxyUnchanged: { message: 'Proxy unchanged' } },
    rpcHandler: (body) => {
      if (body.method === 'aria2.getOption') return { 'all-proxy': 'http://proxy:8080' };
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [task('p1')] });
      return 'OK';
    }
  });
  await tick(); await tick();
  let sent = 0;
  env.setSendMessage(async () => { sent++; return { ok: true, proxy: 'http://proxy:8080', resumed: true }; });
  const nameEl = cardFor(env.dom.list, 'p1').children
    .find((c) => c.classList.contains('task-head')).children.find((c) => c.classList.contains('name'));
  nameEl.click();
  await tick(10);
  assert.equal(env.dom.proxyInput.value, 'http://proxy:8080', 'the dialog shows the proxy the task already has');
  env.dom.proxyInput.value = 'proxy:8080';
  env.dom.proxySaveBtn.click();
  await tick(20);
  assert.equal(sent, 0, 'an unchanged proxy is never sent, so aria2 does not restart the download');
  assert.match(env.dom.toast.textContent, /unchanged/, 'and the user is told nothing was changed');
  assert.equal(env.dom.toast.className, '', 'not as an error');
  // Control: a real change does go to the worker, so the skip above is a decision
  // and not a dialog that never armed its Save button.
  nameEl.click();
  await tick(10);
  env.dom.proxyInput.value = 'http://other:3128';
  env.dom.proxySaveBtn.click();
  await tick(20);
  assert.equal(sent, 1, 'a changed proxy is sent to the worker');
  env.close();
}

// ------------------- clicking a busy task name explains itself
{
  let hang = false;
  const env = await loadPopup({
    messages: { toastTaskBusy: { message: 'Another action is still running' } },
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [task('p1')] });
      if (hang && body.method === 'aria2.forceRemove') return new Promise(() => {});
      return 'OK';
    }
  });
  await tick(); await tick();
  hang = true;
  const card = cardFor(env.dom.list, 'p1');
  const del = card.children.find((c) => c.classList.contains('actions')).children
    .find((b) => b.dataset.act === 'delete');
  del.dispatchEvent({ type: 'click', target: del });
  await tick(10);
  const nameEl = card.children.find((c) => c.classList.contains('task-head')).children
    .find((c) => c.classList.contains('name'));
  nameEl.dispatchEvent({ type: 'click', target: nameEl });
  await tick(10);
  assert.match(env.dom.toast.textContent, /still running/, 'a click on a busy task says why nothing happened');
  assert.equal(env.dom.proxyDlg.open, false, 'and does not open the dialog');
  env.close();
}

// ------------------- a status transition keeps the name and the retry data
// The poll renders before the detail request it triggers, so deleting the cached
// answer on a transition made every pause and every failure flash a raw gid — and a
// task that had just failed showed a false "no recoverable source" explanation with
// no Retry button, for a whole poll interval.
{
  const bare = (gid, over) => {
    const row = task(gid, over);
    delete row.files;
    return row;
  };
  let status = 'active';
  let detailCalls = 0;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        detailCalls++;
        return detailResponse(body, { t1: [{ path: '/d/report.pdf', uris: [{ uri: 'http://h/report.pdf' }] }] });
      }
      if (body.method === 'system.multicall') return dashboard({ active: [bare('t1', { status })] });
      return 'ok';
    }
  });
  await tick(); await tick();
  assert.equal(readCard(cardFor(env.dom.list, 't1')).name, 'report.pdf', 'the name comes from the cached file detail');
  assert.equal(detailCalls >= 1, true, 'the detail really was fetched for a poll row that carries no files');
  const before = detailCalls;
  status = 'paused';
  await env.refresh();
  assert.equal(detailCalls > before, true, 'the transition re-reads the detail in the same poll');
  assert.equal(readCard(cardFor(env.dom.list, 't1')).name, 'report.pdf',
    'pausing a task does not flash its raw gid while the new detail is in flight');
  status = 'error';
  await env.refresh();
  const failed = readCard(cardFor(env.dom.list, 't1'));
  assert.equal(failed.name, 'report.pdf', 'a task that just failed keeps its name');
  assert.notEqual(failed.buttons.find((b) => b.act === 'retry').display, 'none',
    'and keeps its Retry button');
  assert.equal(cardFor(env.dom.list, 't1').getAttribute('aria-description'), null,
    'without the false "no recoverable source" explanation');
  env.close();
}

// ------------------- a status that is not a string still renders
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [task('weird', { status: 42 })] });
      return 'ok';
    }
  });
  await tick(); await tick();
  const card = readCard(cardFor(env.dom.list, 'weird'));
  assert.equal(card.badge, 'statusUnknown', 'a status that is not a string renders a translated badge');
  assert.equal(card.buttons.find((b) => b.act === 'toggle').display, 'none',
    'and no visible, unlabelled toggle button that would do nothing when clicked');
  env.close();
}

// ------------------- an endpoint swap drops the previous daemon's cards
{
  let swapped = false;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (swapped) throw new TypeError('Failed to fetch');
      if (isDetailRequest(body)) return detailResponse(body, {});
      if (body.method === 'system.multicall') return dashboard({ active: [task('a1')] });
      return 'ok';
    }
  });
  await tick(); await tick();
  assert.equal(cardGids(env.dom.list).length, 1, 'a card from the first endpoint is on screen');
  swapped = true;
  await env.chrome.api.storage.local.set({ rpcUrl: 'http://other:6800/jsonrpc' });
  await tick(20);
  assert.equal(cardGids(env.dom.list).length, 0,
    'the previous daemon\'s cards are dropped, so their buttons cannot act on the new endpoint');
  env.close();
}

// ------------------- purge reports what was really cleared
{
  const env = await loadPopup({
    messages: {
      toastPurgedPartial: {
        message: 'Cleared $1; $2 could not be cleared.',
        placeholders: { 1: { content: '$1' }, 2: { content: '$2' } }
      }
    },
    rpcHandler: (body) => {
      if (body.method === 'aria2.tellStopped') {
        return [{ gid: 'done1', status: 'complete' }, { gid: 'gone', status: 'removed' }];
      }
      // (the client turns the pages into {rows, truncated})
      if (body.method === 'system.multicall'
        && body.params[0].every((c) => c.methodName === 'aria2.removeDownloadResult')) {
        return [[0], { code: 1, message: 'GID not found' }];
      }
      if (body.method === 'system.multicall') return dashboard({});
      return 'ok';
    }
  });
  await tick(); await tick();
  env.requests.length = 0;
  env.dom.purgeBtn.click();
  await tick(20);
  assert.equal(env.requests.filter((r) => r.body.method === 'aria2.tellStopped').length, 1,
    'purge lists the stopped records itself instead of trusting the page');
  assert.match(env.dom.toast.textContent, /Cleared 1; 1 could not be cleared/,
    'the toast counts what was really cleared, not what was asked for');
  assert.equal(env.dom.toast.className, 'err', 'a partial purge is reported as a problem');
  env.close();
}

// ------------------- a retry replays the headers the download was intercepted with
// aria2 keeps the `Referer`/`Cookie` an intercepted download was queued with only
// inside the task, and `getOption` does not answer for a stopped gid — so a retry
// used to re-queue the URI without them and a login-gated download failed again
// every time. The headers are remembered per gid (memory-only session storage,
// see lib/headers.js) and carried over to the gid the retry creates.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        return detailResponse(body, { 'err-1': [{ path: '/d/one.bin', uris: [{ uri: 'http://h/one.bin' }] }] });
      }
      if (body.method === 'aria2.addUri') return 'newgid0000000001';
      if (body.method === 'system.multicall') {
        return dashboard({ stopped: [task('err-1', { status: 'error', errorCode: '1' })] });
      }
      return 'ok';
    }
  });
  await tick(); await tick();
  await env.chrome.api.storage.session.set({
    aria2TaskHeaders: {
      'err-1': { h: ['Referer: https://page.example/', 'Cookie: sid=SECRET'], at: Date.now() }
    }
  });
  env.requests.length = 0;
  const retryBtn = cardFor(env.dom.list, 'err-1').children
    .find((c) => c.classList.contains('actions')).children.find((b) => b.dataset.act === 'retry');
  retryBtn.dispatchEvent({ type: 'click', target: retryBtn });
  await tick(20);
  const add = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.ok(add, 'the retry re-queues the failed download');
  assert.deepEqual(add.body.params[1].header, ['Referer: https://page.example/', 'Cookie: sid=SECRET'],
    'and replays the headers it was intercepted with');
  const stored = env.chrome.session.aria2TaskHeaders;
  assert.deepEqual(stored.newgid0000000001?.h, ['Referer: https://page.example/', 'Cookie: sid=SECRET'],
    'the new gid inherits them, so a second failure can be retried too');
  env.close();
}
// ...and a download that was never intercepted retries exactly as before.
{
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        return detailResponse(body, { 'err-2': [{ path: '/d/two.bin', uris: [{ uri: 'http://h/two.bin' }] }] });
      }
      if (body.method === 'aria2.addUri') return 'newgid0000000002';
      if (body.method === 'system.multicall') {
        return dashboard({ stopped: [task('err-2', { status: 'error', errorCode: '1' })] });
      }
      return 'ok';
    }
  });
  await tick(); await tick();
  env.requests.length = 0;
  const retryBtn = cardFor(env.dom.list, 'err-2').children
    .find((c) => c.classList.contains('actions')).children.find((b) => b.dataset.act === 'retry');
  retryBtn.dispatchEvent({ type: 'click', target: retryBtn });
  await tick(20);
  const add = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.equal(add.body.params[1].header, undefined,
    'a task with no remembered headers is re-queued without a header option');
  env.close();
}

// ------------------- a detail request that keeps failing is backed off
// Nobody is charged for a whole-request failure (it says nothing about any gid),
// so the request used to be re-issued on every poll for ever — with four torrents
// in the batch that was ~9 MB per poll and the cards never got a Retry button.
{
  const bare = (gid, over) => { const row = task(gid, over); delete row.files; return row; };
  let detailCalls = 0;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        detailCalls++;
        throw new Error('transport down');
      }
      if (body.method === 'system.multicall') return dashboard({ active: [bare('t1')] });
      return 'ok';
    }
  });
  await tick(); await tick();
  assert.equal(detailCalls >= 1, true, 'the first poll asks for the detail');
  const before = detailCalls;
  for (let i = 0; i < 6; i++) await env.refresh();
  assert.ok(detailCalls - before <= 3,
    `six polls must not re-issue a failing detail request six times (saw ${detailCalls - before})`);
  assert.ok(detailCalls - before >= 1, 'but it is still retried, just less often');
  env.close();
}

// ------------------- a stale detail with a spent budget must not supply Retry's `out`
// aria2 keys resumption off `<path>.aria2`, so a basename from before a rename
// starts a second file from zero and orphans the partial one. The URI list is
// unaffected by a rename, so Retry stays available and aria2 names the file again.
{
  const bare = (gid, over) => { const row = task(gid, over); delete row.files; return row; };
  let status = 'active';
  let answerFiles = [{ path: '/d/name-A.bin', uris: [{ uri: 'http://h/a.bin' }] }];
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) return body.params[0].map(() => [{ files: answerFiles }]);
      if (body.method === 'system.multicall') return dashboard({ active: [bare('t1', { status })] });
      if (body.method === 'aria2.addUri') return 'newgid0000000009';
      return 'ok';
    }
  });
  await tick(); await tick();
  assert.equal(readCard(cardFor(env.dom.list, 't1')).name, 'name-A.bin', 'the first detail names the card');
  status = 'error';
  answerFiles = []; // aria2 now answers with nothing usable, three times
  for (let i = 0; i < 5; i++) await env.refresh();
  assert.equal(readCard(cardFor(env.dom.list, 't1')).name, 'name-A.bin',
    'the last known name is still shown rather than a raw gid');
  env.requests.length = 0;
  const retryBtn = cardFor(env.dom.list, 't1').children
    .find((c) => c.classList.contains('actions')).children.find((b) => b.dataset.act === 'retry');
  assert.equal(retryBtn.style.display, '', 'Retry is still offered: the URI list is still valid');
  retryBtn.dispatchEvent({ type: 'click', target: retryBtn });
  await tick(20);
  const add = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.ok(add, 'the retry re-queues the download');
  assert.equal(add.body.params[1].out, undefined,
    'without `out`: a basename from before a rename would start a second file from zero');
  env.close();
}

// ------------------- a key-projected dashboard renders the same cards
// The client now asks each list only for the fields a task of that status can
// show. Emulating aria2's projection in the fixture pins that nothing the card
// reads is missing.
{
  const project = (rows, keys) => rows.map((row) => Object.fromEntries(keys.map((k) => [k, row[k]])));
  const fixtures = {
    active: [task('a1', { downloadSpeed: '2048', uploadSpeed: '0', seeder: 'false' })],
    waiting: [task('w1', { status: 'waiting' }), task('p1', { status: 'paused' })],
    stopped: [
      task('c1', { status: 'complete', completedLength: '1000' }),
      task('e1', { status: 'error', errorCode: '9', errorMessage: '' })
    ]
  };
  const env = await loadPopup({
    // A real catalogue entry, so the assertion proves `errorCode` survived the
    // projection rather than only that a key was printed.
    messages: {
      aria2Err9: { message: 'Not enough disk space' },
      errCode: { message: 'Error code $1', placeholders: { 1: { content: '$1' } } }
    },
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        return body.params[0].map((call) => {
          const gid = call.params[call.params.length - 2];
          const row = [...fixtures.active, ...fixtures.waiting, ...fixtures.stopped].find((t) => t.gid === gid);
          return [{ files: row.files }];
        });
      }
      if (body.method !== 'system.multicall') return 'OK';
      const calls = body.params[0];
      const keysOf = (i) => calls[i].params[calls[i].params.length - 1];
      const stat = { downloadSpeed: '2048', uploadSpeed: '0', numActive: '1', numWaiting: '2', numStopped: '2' };
      const slots = [
        [stat],
        [project(fixtures.active, keysOf(1))],
        [project(fixtures.waiting, keysOf(2))],
        [[]],
        [project(fixtures.stopped, keysOf(4))]
      ];
      // The waiting list may be asked as one window; the harness collapses slots
      // for the four-call form, so answer with the same projection either way.
      return slots;
    }
  });
  await tick(); await tick();
  const read = (gid) => readCard(cardFor(env.dom.list, gid));
  assert.equal(read('a1').badge, 'statusActive', 'an active card still shows its status');
  assert.equal(read('a1').speed, '↓ 2.0 KB/s', 'and its download speed');
  assert.equal(read('a1').size, '500 B / 1000 B (50.0%)', 'and its progress');
  assert.equal(read('w1').badge, 'statusWaiting', 'a queued card still shows its status');
  assert.equal(read('p1').badge, 'statusPaused', 'and a paused one');
  assert.equal(read('c1').badge, 'statusComplete', 'a finished card still shows its status');
  assert.equal(read('c1').size, '1000 B / 1000 B (100.0%)', 'and its final size');
  assert.equal(read('e1').badge, 'statusError', 'a failed card still shows its status');
  assert.equal(read('e1').size, 'Not enough disk space (Error code 9)',
    'and its translated failure reason, which needs errorCode from the stopped projection');
  env.close();
}

// ------------------- a listing that hit its page ceiling says so
{
  const env = await loadPopup({
    messages: {
      toastPurgedTruncated: { message: 'Cleared $1; more remain.', placeholders: { 1: { content: '$1' } } }
    },
    rpcHandler: (body) => {
      if (body.method === 'aria2.tellStopped') {
        // 20 full pages: the ceiling, so records may still be behind it.
        return Array.from({ length: 1000 }, (_, i) => ({ gid: `g${i}`, status: 'complete' }));
      }
      if (body.method === 'system.multicall'
        && body.params[0].every((c) => c.methodName === 'aria2.removeDownloadResult')) {
        return body.params[0].map(() => [0]);
      }
      if (body.method === 'system.multicall') return dashboard({});
      return 'ok';
    }
  });
  await tick(); await tick();
  env.dom.purgeBtn.click();
  await tick(60);
  assert.match(env.dom.toast.textContent, /Cleared 20000; more remain/,
    'a truncated listing is reported instead of claiming a complete clear');
  assert.equal(env.dom.toast.className, 'err', 'and styled as something to act on');
  env.close();
}

// ------------------- a stale name is never used as `out`, even while the re-read fails
// The per-gid budget is not charged for a whole-request failure (it says nothing
// about any gid), so "budget spent" alone never suppressed the stale `out` — and
// Retry re-queued the download under the name it had *before* a rename, which
// aria2 cannot resume (it keys resumption off `<path>.aria2`).
{
  const bare = (gid, over) => { const row = task(gid, over); delete row.files; return row; };
  let status = 'active';
  let answer = [{ path: '/d/RUNNING-name.bin', uris: [{ uri: 'http://h/a.bin' }] }];
  let detailCalls = 0;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        detailCalls++;
        if (status === 'error') throw new Error('detail request timed out');
        return body.params[0].map(() => [{ files: answer }]);
      }
      if (body.method === 'aria2.addUri') return 'newgid0000000011';
      if (body.method === 'system.multicall') return dashboard({ active: [bare('t1', { status })] });
      return 'ok';
    }
  });
  await tick(); await tick();
  assert.equal(readCard(cardFor(env.dom.list, 't1')).name, 'RUNNING-name.bin', 'the first detail names the card');
  status = 'error';
  for (let i = 0; i < 4; i++) await env.refresh();
  assert.equal(detailCalls >= 2, true, 'the transition asks for a fresh detail');
  env.requests.length = 0;
  const retryBtn = cardFor(env.dom.list, 't1').children
    .find((c) => c.classList.contains('actions')).children.find((b) => b.dataset.act === 'retry');
  retryBtn.dispatchEvent({ type: 'click', target: retryBtn });
  await tick(20);
  const add = env.requests.find((r) => r.body.method === 'aria2.addUri');
  assert.ok(add, 'the retry re-queues the download');
  assert.equal(add.body.params[1].out, undefined,
    'without the pre-rename `out`, although the re-read never succeeded');
  env.close();
}

// ------------------- a spent per-gid budget is retried at a low rate, not abandoned
{
  const bare = (gid, over) => { const row = task(gid, over); delete row.files; return row; };
  let detailCalls = 0;
  let ready = false;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        detailCalls++;
        return body.params[0].map(() => [{ files: ready ? [{ path: '/d/one.bin', uris: [{ uri: 'http://h/one.bin' }] }] : [] }]);
      }
      if (body.method === 'system.multicall') return dashboard({ active: [bare('t1')] });
      return 'ok';
    }
  });
  await tick(); await tick();
  for (let i = 0; i < 4; i++) await env.refresh();
  const spent = detailCalls;
  assert.equal(spent, 3, 'three unusable answers spend the per-gid budget');
  assert.equal(readCard(cardFor(env.dom.list, 't1')).name, 't1', 'with no usable name the card shows its gid');
  // The daemon recovers: the card must catch up without reopening the popup.
  ready = true;
  for (let i = 0; i < 12; i++) await env.refresh();
  assert.equal(detailCalls > spent, true, 'a spent budget is retried at a low rate');
  assert.equal(readCard(cardFor(env.dom.list, 't1')).name, 'one.bin',
    'so the card recovers its name once aria2 can answer');
  env.close();
}

// ------------------- the torrent detail cap rotates instead of starving the tail
// When the (expensive) torrent detail request fails as a whole, no gid is charged,
// so the same first few would be picked on every poll and the rest would never get
// a Retry button.
{
  const bare = (gid, over) => { const row = task(gid, over); delete row.files; return row; };
  const torrents = Array.from({ length: 8 }, (_, i) => bare(`t${i}`, {
    status: 'error', errorCode: '1', bittorrent: { info: { name: `set${i}` } }
  }));
  const asked = [];
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (isDetailRequest(body)) {
        asked.push(body.params[0].map((c) => c.params[c.params.length - 2]).join(','));
        throw new Error('detail request timed out');
      }
      if (body.method === 'system.multicall') return dashboard({ stopped: torrents });
      return 'ok';
    }
  });
  await tick(); await tick();
  for (let i = 0; i < 3; i++) await env.refresh();
  const distinct = new Set(asked.flatMap((batch) => batch.split(',')));
  assert.ok(distinct.size > 4,
    `the cap must rotate, not re-ask the same first four (asked: ${JSON.stringify([...distinct])})`);
  assert.equal(distinct.size <= 8, true, 'and never asks for more than exist');
  env.close();
}

// ------------------- one-click global speed limit toggle (live daemon state, presets & fail-closed)
{
  // 1. No preset configured & daemon unlimited -> prompts user to configure in Settings, no changeGlobalOption sent.
  let changeCalls = 0;
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') return dashboard();
      if (body.method === 'aria2.getGlobalOption') {
        return { 'max-overall-download-limit': '0', 'max-overall-upload-limit': '0' };
      }
      if (body.method === 'aria2.changeGlobalOption') {
        changeCalls++;
        return 'OK';
      }
      return 'OK';
    }
  });
  await tick(); await tick();
  assert.equal(env.requests.length, 1, 'no extra getGlobalOption RPC on boot when no preset is configured');
  env.dom.speedLimitBtn.dispatchEvent({ type: 'click', target: env.dom.speedLimitBtn });
  await tick(); await tick();
  assert.equal(changeCalls, 0, 'unconfigured preset never writes a limit to Aria2');
  assert.equal(env.dom.toast.textContent, 'toastSpeedLimitNotConfigured', 'user is told to configure a preset first');
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'false', 'button stays unpressed');
  env.close();
}

{
  // 2. Preset configured -> syncs live state on boot, toggles ON then OFF using live daemon state.
  let liveOpts = { 'max-overall-download-limit': '0', 'max-overall-upload-limit': '0' };
  const applied = [];
  const env = await loadPopup({
    cfg: { maxDownloadLimit: '2M', maxUploadLimit: '512K' },
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') return dashboard();
      if (body.method === 'aria2.getGlobalOption') return { ...liveOpts };
      if (body.method === 'aria2.changeGlobalOption') {
        const next = body.params[0];
        applied.push(next);
        liveOpts = { ...liveOpts, ...next };
        return 'OK';
      }
      return 'OK';
    }
  });
  await tick(); await tick();
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'false', 'synced as off when daemon is unlimited');

  // Toggle ON
  env.dom.speedLimitBtn.dispatchEvent({ type: 'click', target: env.dom.speedLimitBtn });
  await tick(); await tick();
  assert.deepEqual(applied[0], {
    'max-overall-download-limit': '2M',
    'max-overall-upload-limit': '512K'
  }, 'enabling applies configured global download and upload limits');
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'true', 'button reflects active speed limit');
  assert.equal(env.dom.speedLimitBtn.classList.contains('active'), true, 'active class is set');

  // Toggle OFF
  env.dom.speedLimitBtn.dispatchEvent({ type: 'click', target: env.dom.speedLimitBtn });
  await tick(); await tick();
  assert.deepEqual(applied[1], {
    'max-overall-download-limit': '0',
    'max-overall-upload-limit': '0'
  }, 'disabling resets both global limits to 0');
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'false', 'button reflects unlimited state');
  assert.equal(env.dom.speedLimitBtn.classList.contains('active'), false, 'active class is cleared');
  env.close();
}

{
  // 3. Daemon already limited externally even with no preset -> clicking still turns it OFF.
  const applied = [];
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') return dashboard();
      if (body.method === 'aria2.getGlobalOption') {
        return { 'max-overall-download-limit': '1048576', 'max-overall-upload-limit': '0' };
      }
      if (body.method === 'aria2.changeGlobalOption') {
        applied.push(body.params[0]);
        return 'OK';
      }
      return 'OK';
    }
  });
  await tick(); await tick();
  env.dom.speedLimitBtn.dispatchEvent({ type: 'click', target: env.dom.speedLimitBtn });
  await tick(); await tick();
  assert.deepEqual(applied[0], {
    'max-overall-download-limit': '0',
    'max-overall-upload-limit': '0'
  }, 'clicking disables an externally enabled daemon limit even without a local preset');
  assert.equal(env.dom.toast.textContent, 'toastSpeedLimitOff', 'toast confirms speed limit disabled');
  env.close();
}

{
  // 4. Fail-Closed: unreadable config refuses speed limit toggle with zero RPC calls.
  const env = await loadPopup({
    storageFails: 10,
    rpcHandler: () => dashboard()
  });
  await tick(); await tick();
  const before = env.requests.length;
  env.dom.speedLimitBtn.dispatchEvent({ type: 'click', target: env.dom.speedLimitBtn });
  await tick(); await tick();
  assert.equal(env.requests.length, before, 'unreadable config issues no RPC when toggling speed limit');
  assert.equal(env.dom.toast.textContent, 'errConfigUnavailable', 'fail-closed toast is shown');
  env.close();
}

{
  // 5. Offline on boot -> user clicks retry error box (which resets consecutiveFails) ->
  //    reconnects and still syncs live daemon speed-limit state.
  let online = false;
  let getOptCalls = 0;
  const env = await loadPopup({
    cfg: { maxDownloadLimit: '2M', maxUploadLimit: '' },
    rpcHandler: (body) => {
      if (!online) throw new Error('Failed to fetch');
      if (body.method === 'system.multicall') return dashboard();
      if (body.method === 'aria2.getGlobalOption') {
        getOptCalls++;
        return { 'max-overall-download-limit': '2097152', 'max-overall-upload-limit': '0' };
      }
      return 'OK';
    }
  });
  await tick(); await tick();
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'false', 'button stays unpressed while offline');
  assert.equal(getOptCalls, 0, 'initial offline getGlobalOption failed before daemon was reachable');

  online = true;
  const errBox = env.dom.list.children[0];
  errBox.dispatchEvent({ type: 'click', target: errBox });
  await tick(); await tick(); await tick();
  assert.equal(getOptCalls, 1, 'reconnecting via manual retry triggers getGlobalOption once');
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'true', 'button reflects live daemon limit after reconnect');
  assert.equal(env.dom.speedLimitBtn.classList.contains('active'), true, 'active class is set after reconnect');
  env.close();
}

{
  // 6. Bare-byte speed limit preset (e.g. "500000") formats with byte units on toggle
  //    instead of emitting a unitless "500000/s", matching daemon-synced formatting.
  let liveOpts = { 'max-overall-download-limit': '0', 'max-overall-upload-limit': '0' };
  const env = await loadPopup({
    cfg: { maxDownloadLimit: '500000', maxUploadLimit: '512' },
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') return dashboard();
      if (body.method === 'aria2.getGlobalOption') return { ...liveOpts };
      if (body.method === 'aria2.changeGlobalOption') {
        liveOpts = { ...liveOpts, ...body.params[0] };
        return 'OK';
      }
      return 'OK';
    }
  });
  await tick(); await tick();
  const seenSubs = {};
  const origGetMessage = globalThis.chrome.i18n.getMessage;
  globalThis.chrome.i18n.getMessage = (key, subs) => {
    seenSubs[key] = subs;
    return subs ? `${key}:${subs}` : key;
  };
  try {
    env.dom.speedLimitBtn.dispatchEvent({ type: 'click', target: env.dom.speedLimitBtn });
    await tick(); await tick();
    assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(
      seenSubs.popupSpeedLimitActiveTitle,
      '↓ 488.3 KB/s / ↑ 512 B/s',
      'bare-byte presets render with consistent human-readable byte units in button tooltip'
    );
    assert.equal(
      seenSubs.toastSpeedLimitOn,
      '↓ 488.3 KB/s / ↑ 512 B/s',
      'bare-byte presets render with consistent human-readable byte units in toast'
    );
  } finally {
    globalThis.chrome.i18n.getMessage = origGetMessage;
    env.close();
  }
}

{
  // 7. Bare magnet info-hash shorthand (40-hex & 32-Base32) works for single submit,
  //    multi-line batch paste (including partial refusal leftover), and drag-and-drop.
  const hex40 = '0123456789abcdef0123456789abcdef01234567';
  const base32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const addedUris = [];
  const env = await loadPopup({
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') {
        const calls = body.params?.[0] ?? [];
        if (calls[0]?.methodName === 'aria2.addUri') {
          return calls.map((c, idx) => {
            const uri = c.params[0][0];
            addedUris.push(uri);
            return idx === 1 ? { code: 1, message: 'Duplicate' } : [`gid-m-${idx}`];
          });
        }
        return dashboard();
      }
      if (body.method === 'aria2.addUri') {
        addedUris.push(body.params[0][0]);
        return 'gid-single';
      }
      return 'OK';
    }
  });
  await tick(); await tick();

  // Single bare 40-hex hash
  env.dom.uriInput.value = hex40;
  env.dom.addBtn.dispatchEvent({ type: 'click', target: env.dom.addBtn });
  await tick(); await tick();
  assert.equal(addedUris[0], `magnet:?xt=urn:btih:${hex40}`, 'single bare 40-hex hash submits full magnet URI');
  assert.equal(env.dom.uriInput.value, '', 'input clears after successful bare hash submit');

  // Batch paste: 40-hex (ok) + 32-Base32 (refused by Aria2) -> refused raw hash stays in input
  env.dom.uriInput.value = `${hex40}
${base32}`;
  env.dom.addBtn.dispatchEvent({ type: 'click', target: env.dom.addBtn });
  await tick(); await tick();
  assert.equal(addedUris[1], `magnet:?xt=urn:btih:${hex40}`, 'batch expands 40-hex hash');
  assert.equal(addedUris[2], `magnet:?xt=urn:btih:${base32}`, 'batch expands 32-Base32 hash');
  assert.equal(env.dom.uriInput.value, base32, 'refused bare hash is preserved as leftover in input');

  // Drag-and-drop bare hash
  env.document.dispatchEvent({
    type: 'drop',
    preventDefault() {},
    dataTransfer: {
      types: ['text/plain'],
      getData: (t) => (t === 'text/plain' ? base32 : '')
    }
  });
  await tick(); await tick();
  assert.equal(addedUris[3], `magnet:?xt=urn:btih:${base32}`, 'dropped bare hash expands to magnet URI');
  env.close();
}

{
  // 8. Clearing speed limit preset in Options while popup is open force-syncs daemon state
  //    so the speed-limit button does not stay stuck highlighted when limits are cleared to unlimited.
  let liveOpts = { 'max-overall-download-limit': '2097152', 'max-overall-upload-limit': '0' };
  const env = await loadPopup({
    cfg: { maxDownloadLimit: '2M', maxUploadLimit: '' },
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') return dashboard();
      if (body.method === 'aria2.getGlobalOption') return { ...liveOpts };
      return 'OK';
    }
  });
  await tick(); await tick();
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'true', 'starts highlighted while daemon is limited');

  // Options saves empty speed limit and background clears daemon limit to 0.
  liveOpts = { 'max-overall-download-limit': '0', 'max-overall-upload-limit': '0' };
  await env.chrome.api.storage.local.set({ maxDownloadLimit: '' });
  await tick(); await tick();
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'false',
    'clearing preset force-syncs daemon state and turns off active highlight');
  assert.equal(env.dom.speedLimitBtn.classList.contains('active'), false, 'active class is cleared');
  env.close();
}

{
  // 8. Background globalSpeedLimitApplied broadcast updates speed-limit button immediately with zero extra RPC.
  let getOptCalls = 0;
  const env = await loadPopup({
    cfg: { maxDownloadLimit: '', maxUploadLimit: '' },
    rpcHandler: (body) => {
      if (body.method === 'system.multicall') return dashboard();
      if (body.method === 'aria2.getGlobalOption') {
        getOptCalls++;
        return { 'max-overall-download-limit': '0', 'max-overall-upload-limit': '0' };
      }
      return 'OK';
    }
  });
  await tick(); await tick();
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(env.chrome.messageListeners.size, 1, 'popup registers runtime.onMessage listener');
  for (const fn of [...env.chrome.messageListeners]) {
    fn({ type: 'globalSpeedLimitApplied', maxDownloadLimit: '2M', maxUploadLimit: '' }, { id: env.chrome.api.runtime.id });
  }
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'true', 'broadcast activates speed-limit button');
  assert.equal(env.dom.speedLimitBtn.classList.contains('active'), true);
  assert.equal(getOptCalls, 0, 'broadcast sync requires zero extra getGlobalOption RPC');
  for (const fn of [...env.chrome.messageListeners]) {
    fn({ type: 'globalSpeedLimitApplied', maxDownloadLimit: '', maxUploadLimit: '' }, { id: env.chrome.api.runtime.id });
  }
  assert.equal(env.dom.speedLimitBtn.getAttribute('aria-pressed'), 'false', 'clearing broadcast deactivates button');
  env.close();
  assert.equal(env.chrome.messageListeners.size, 0, 'pagehide removes runtime.onMessage listener');
}

console.log('ALL TESTS PASSED: popup-runtime (single-multicall render without the per-file array, on-demand file detail for plain downloads (with aria2 key projection emulated) while torrents need none, active/waiting/stopped ordering with a just-paused task kept visible from the queue head, stable card identity across reorder, card removal, empty and error states, failure banner with list preservation and recovery, in-flight busy guards incl. rebuilt cards, delete paths for running vs stopped tasks, pause/resume, retry URI+out derivation, the retry guard also covering the proxy-dialog re-queue path, directory-only out rejection, purge-all keeping errored records, pause-all/resume-all mode flip, hidden-task footer, seeding vs stalled labelling (seeder flag preferred over upload rate), unknown-status fallback, detail-budget recovery across a status transition, multi-link paste, a partial batch keeping the refused and unsupported links in the input with the aria2 reason, link add + local scheme rejection, live RPC endpoint swap, pagehide teardown with no leaked timers, non-string gid actionability, live-region reveal-before-write ordering, a text/plain link drag being claimed so its drop handler runs, the retry grace period counting polls rather than render passes, the multi-file retry explanation reaching assistive technology, an unconfirmed proxy change being reported as such instead of claimed as applied, a retry whose reply was lost being reconciled rather than reported as failed (so the duplicate guard still arms), a huge file list not being retained in the detail cache while the multi-file and magnet decisions keep working, an unreadable config never talking to a guessed daemon (batch paste and torrent drop included) and recovering on its own once storage works again, a proxy dialog that performs only what its button says after the task changed underneath it, keyboard focus staying in the list when a card disappears, a storage read that never settles being bounded instead of leaving a dead popup with no timer, malformed RPC payload tolerance, the waiting queue rendered in run order, a commented-out link in a paste never being queued and text typed during a batch never being overwritten, a multi-file drop adding every torrent with one sentence for the selection, a multi-link drop queueing them all, the keyboard-reachable .torrent picker, a torrent that cannot fit the daemon request limit being refused as too big rather than failing as a connection error, an unchanged proxy never being sent to the worker, a busy task name saying why it does nothing, a status transition keeping the name and the retry data, a non-string status still rendering, an endpoint swap dropping the previous daemon cards, and purge reporting what was really cleared)');
