/**
 * Behavioural tests for src/lib/rpc.js — the aria2 JSON-RPC client — against a
 * mocked `globalThis.fetch`.
 *
 * rpc.js reads the *global* `fetch` at request time (no captured reference), so
 * swapping `globalThis.fetch` is enough to intercept every call. Each section
 * installs its own mock, which also resets the capture list; the real fetch is
 * put back at the very end.
 *
 * There is no `chrome.i18n` under Node, so `t()` falls back to its key
 * (src/lib/i18n.js: `getMessage(key) || key`). The assertions below therefore
 * compare error messages against those keys ('errTimeout', 'errBadRpcResponse',
 * ...): that pins *which* user-facing message the client chose, without
 * depending on the locale files or on the browser.
 */
import assert from 'node:assert/strict';
import { Aria2RPC } from '../src/lib/rpc.js';

const RPC_URL = 'http://127.0.0.1:6800/jsonrpc';

// --------------------------------------------------------------- fetch harness
const realFetch = globalThis.fetch;
let captured = [];

/**
 * Install a fetch stand-in. `handler(entry)` receives the parsed request and
 * returns (or resolves to) a fetch-like response object.
 */
function installFetch(handler) {
  captured = [];
  globalThis.fetch = async (url, init = {}) => {
    const entry = {
      url: String(url),
      init,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body))
    };
    captured.push(entry);
    return handler(entry);
  };
}
function uninstallFetch() {
  globalThis.fetch = realFetch;
}
/** A successful transport response carrying a JSON-RPC envelope. */
const jsonResponse = (payload, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => payload });
/** A response whose body is not JSON at all (an HTML error page, a proxy splash). */
const nonJsonResponse = ({ ok = true, status = 200 } = {}) => ({
  ok,
  status,
  json: async () => { throw new SyntaxError('Unexpected token < in JSON at position 0'); }
});
/** A JSON-RPC success envelope around `result`. */
const resultResponse = (result) => jsonResponse({ jsonrpc: '2.0', id: '1', result });
/** Await a promise without letting a rejection abort the script. */
async function capture(promise) {
  try {
    return { value: await promise, error: null };
  } catch (error) {
    return { value: undefined, error };
  }
}
/** The five calls merged into one system.multicall request. */
const batchOf = (entry) => entry.body.params[0];

// -------------------------------------------------------- request shape / token
// aria2 needs `method` + `params`; the secret is a *positional* parameter
// ("token:<secret>"), which is why it has to be prepended on every method call
// rather than set once on the client.
installFetch(() => resultResponse({ version: '1.37.0' }));
const plain = new Aria2RPC(RPC_URL);
const version = await plain.getVersion();
assert.equal(version.version, '1.37.0', 'the JSON-RPC result object is handed back to the caller');
assert.equal(captured.length, 1, 'one method call is one HTTP request');
assert.equal(captured[0].url, RPC_URL, 'the request goes to the configured endpoint');
assert.equal(captured[0].init.method, 'POST', 'aria2 JSON-RPC is POST-only');
assert.equal(captured[0].init.cache, 'no-store', 'a polled RPC response must not be served from the HTTP cache');
assert.equal(captured[0].init.credentials, 'omit', 'the extension never sends ambient cookies to the RPC host');
assert.equal(captured[0].init.headers['Content-Type'], 'application/json', 'the body is announced as JSON');
assert.equal(captured[0].init.headers.Authorization, undefined, 'a credential-free endpoint gets no Authorization header');
assert.equal(captured[0].body.jsonrpc, '2.0', 'the envelope is JSON-RPC 2.0');
assert.equal(captured[0].body.method, 'aria2.getVersion', 'the method name is passed through');
assert.equal(typeof captured[0].body.id, 'string', 'the request id is a string (aria2 rejects numeric ids in some builds)');
assert.deepEqual(captured[0].body.params, [], 'no token parameter when the secret is empty');
assert.ok(captured[0].init.signal instanceof AbortSignal, 'every request carries an abort signal');
// Ids increase so a late reply can never be mistaken for the current one.
await plain.getVersion();
assert.notEqual(captured[1].body.id, captured[0].body.id, 'successive requests carry different ids');

// The token is added by the client, not by the caller, and it must be the first
// parameter — aria2 reads it positionally.
installFetch(() => resultResponse('ok'));
const withSecret = new Aria2RPC(RPC_URL, 's3cret');
await withSecret.getVersion();
assert.deepEqual(captured[0].body.params, ['token:s3cret'], 'a configured secret is prepended as token:<secret>');
await withSecret.addUri('https://example.com/f.zip', { out: 'f.zip' });
assert.equal(captured[1].body.params[0], 'token:s3cret', 'the token does not replace the real parameters');
assert.deepEqual(captured[1].body.params[1], ['https://example.com/f.zip'], 'the URI list follows the token');
assert.equal(captured[1].body.params[2].out, 'f.zip', 'the caller options follow the URI list');
assert.match(String(captured[1].body.params[2].gid), /^[0-9a-f]{16}$/,
  'the add also carries the client-chosen gid a lost reply is reconciled against');
// Adding a task takes a *list* of URIs (mirrors are one task); a single string is
// wrapped, and a list is passed through.
await withSecret.addUri(['https://a.example/f.zip', 'https://b.example/f.zip']);
assert.deepEqual(captured[2].body.params[1], ['https://a.example/f.zip', 'https://b.example/f.zip'], 'an array of mirrors is passed through unchanged');
// An empty or whitespace-only secret must not produce a bare "token:" parameter:
// aria2 would treat it as a secret mismatch and every call would fail.
installFetch(() => resultResponse('ok'));
const emptySecret = new Aria2RPC(RPC_URL, '   ');
assert.equal(emptySecret.secret, '', 'a whitespace-only secret normalises to empty');
await emptySecret.getVersion();
assert.deepEqual(captured[0].body.params, [], 'a whitespace-only secret sends no token parameter');
assert.equal(JSON.stringify(captured[0].body).includes('token'), false, 'no token: parameter leaks into the request when the secret is empty');
const noSecret = new Aria2RPC(RPC_URL);
assert.equal(noSecret.secret, '', 'the default secret is empty');
assert.equal(JSON.stringify(noSecret._withToken(['x'])), JSON.stringify(['x']), 'the token helper is a no-op without a secret');

// ------------------------------------------------------------- multicall shape
// The popup's poll is one HTTP round trip: five aria2 methods merged with the
// token prepended per call, not once at the top level.
installFetch(() => resultResponse([[], [], [], [], []]));
const dashboardClient = new Aria2RPC(RPC_URL);
await dashboardClient.fetchDashboard();
assert.equal(captured[0].body.method, 'system.multicall', 'the dashboard poll uses system.multicall');
assert.equal(captured[0].body.params.length, 1, 'system.multicall takes exactly one argument: the call list');
const batch = batchOf(captured[0]);
assert.equal(Array.isArray(batch), true, 'the multicall argument is an array of calls');
assert.equal(batch.length, 5, 'the global stat, three task lists and the queue head are merged into one request');
assert.deepEqual(batch.map((call) => call.methodName), ['aria2.getGlobalStat', 'aria2.tellActive', 'aria2.tellWaiting', 'aria2.tellWaiting', 'aria2.tellStopped'], 'the batch asks for the global stat, the three task lists and the queue head');
assert.deepEqual(batch[0].params, [], 'getGlobalStat takes no parameters and gets no token without a secret');
assert.equal(batch[1].params.length, 1, 'tellActive is called with a single argument: the key list');
assert.equal(Array.isArray(batch[1].params[0]), true, 'the key list is an array, which is what aria2 expects');
// A *positive* offset counts from the front of the queue (the manual:
// `tellWaiting(0, 1)` returns the first entry — the one that runs next), so a
// poll of the oldest 20 would never show a newly queued download. The waiting
// list must be windowed from the back, exactly like the stopped list.
// Two windows over the waiting queue: the tail (newest) and the head. aria2 moves
// a just-paused task to the FRONT of the queue, so a tail-only window would hide
// it entirely once the queue is longer than one page.
assert.deepEqual(batch[2].params.slice(0, 2), [-1, 20], 'tellWaiting tail uses offset -1 so the newest queued tasks are shown');
assert.deepEqual(batch[3].params.slice(0, 2), [0, 20], 'tellWaiting head uses offset 0 so a just-paused task stays visible');
assert.deepEqual(batch[4].params.slice(0, 2), [-1, 20], 'tellStopped uses offset -1, i.e. the newest N records');
// Each list asks only for the fields a task of that status can show. The popup
// reads `dir`/`errorCode`/`errorMessage` for a stopped task only (Retry's
// `out`/`dir` and the failure sentence) and `uploadSpeed`/`seeder` only while
// `status === 'active'`, so the other lists must not carry them — and must still
// carry everything they do read.
const activeKeys = batch[1].params[0];
const waitingKeys = batch[2].params[2];
const stoppedKeys = batch[4].params[2];
assert.deepEqual(batch[2].params[2], batch[3].params[2], 'both waiting windows ask for the same task fields');
for (const field of ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'uploadSpeed', 'seeder', 'bittorrent']) {
  assert.equal(activeKeys.includes(field), true, `the active list asks for ${field}, which an active card renders`);
}
for (const field of ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'bittorrent']) {
  assert.equal(waitingKeys.includes(field), true, `the waiting list asks for ${field}, which a queued card renders`);
}
for (const field of ['gid', 'status', 'totalLength', 'completedLength', 'dir', 'bittorrent', 'errorCode', 'errorMessage']) {
  assert.equal(stoppedKeys.includes(field), true, `the stopped list asks for ${field}, which a finished card renders`);
}
for (const field of ['dir', 'errorCode', 'errorMessage']) {
  assert.equal(activeKeys.includes(field), false, `the active list does not carry ${field}, which no active card reads`);
  assert.equal(waitingKeys.includes(field), false, `the waiting list does not carry ${field}, which no queued card reads`);
}
for (const field of ['uploadSpeed', 'seeder']) {
  assert.equal(waitingKeys.includes(field), false, `the waiting list does not carry ${field}, which only a seeding card reads`);
  assert.equal(stoppedKeys.includes(field), false, `the stopped list does not carry ${field}, which only a seeding card reads`);
}
// The union must still cover every key the popup can read for any status.
assert.deepEqual(
  [...new Set([...activeKeys, ...waitingKeys, ...stoppedKeys])].sort(),
  ['bittorrent', 'completedLength', 'dir', 'downloadSpeed', 'errorCode', 'errorMessage', 'gid', 'seeder', 'status', 'totalLength', 'uploadSpeed'],
  'the three projections together cover every field the popup reads'
);
// `files` is deliberately NOT in the poll. aria2 re-serialises every file entry
// of every task on each poll while the popup only ever reads `files[0]`: a
// 5,000-file torrent made the dashboard response ~450 KB (~1 GB/h of loopback
// traffic at the default interval) to render one card. It is fetched on demand
// through fetchFileDetails() instead.
for (const call of [batch[1], batch[2], batch[3], batch[4]]) {
  assert.equal(call.params[call.params.length - 1].includes('files'), false,
    `${call.methodName} must not ask for the per-file array on every poll`);
}
// With a secret the token goes into *each* call, not once around the batch.
installFetch(() => resultResponse([[], [], [], [], []]));
await new Aria2RPC(RPC_URL, 's3cret').fetchDashboard();
const secureBatch = batchOf(captured[0]);
assert.deepEqual(secureBatch.map((call) => call.params[0]), ['token:s3cret', 'token:s3cret', 'token:s3cret', 'token:s3cret', 'token:s3cret'], 'every merged call carries the token');
assert.deepEqual(secureBatch[2].params.slice(1, 3), [-1, 20], 'the token is prepended, it does not replace the waiting offset');

// --------------------------------------------- adding several independent links
// `addUri(uris)` means "mirrors of ONE resource" (manual: mixing different
// resources "may fail or be corrupted without aria2 complaining"), so adding
// several independent downloads must be one addUri per link.
installFetch(() => resultResponse([['g1'], ['g2'], { code: 2, message: 'bad' }]));
const batchAdd = await new Aria2RPC(RPC_URL).addUriList(['https://a/1', 'https://a/2', 'https://a/3']);
assert.deepEqual(batchAdd.gids, ['g1', 'g2'],
  'each accepted link yields its own gid, and a rejected sub-call is skipped');
// The refusal must not vanish: the popup needs it to tell the user *which* link
// failed and why, instead of reporting "Added 2 links" and clearing the box.
assert.deepEqual(batchAdd.failures, [{ uri: 'https://a/3', error: 'bad' }],
  'a rejected link keeps its aria2 error message so the UI can name it');
const addBatch = batchOf(captured[0]);
assert.equal(captured[0].body.method, 'system.multicall', 'the batch is one HTTP request');
assert.equal(addBatch.length, 3, 'one sub-call per link');
for (const call of addBatch) {
  assert.equal(call.methodName, 'aria2.addUri', 'each sub-call is an addUri');
  assert.equal(call.params[0].length, 1,
    'each sub-call passes a SINGLE-element uris array, so aria2 does not treat them as mirrors');
}
assert.deepEqual(addBatch.map((c) => c.params[0][0]), ['https://a/1', 'https://a/2', 'https://a/3'],
  'the links stay in input order');
// A single link short-circuits to a plain call (no multicall overhead).
installFetch(() => resultResponse('only-gid'));
const single = await new Aria2RPC(RPC_URL).addUriList(['https://a/only']);
assert.deepEqual(single, { gids: ['only-gid'], failures: [] }, 'a single link returns its gid');
assert.equal(captured[0].body.method, 'aria2.addUri', 'a single link does not use a multicall');
assert.deepEqual(captured[0].body.params[0], ['https://a/only'], 'and still passes a one-element array');
// Nothing to add means no request at all.
installFetch(() => resultResponse([]));
assert.deepEqual(await new Aria2RPC(RPC_URL).addUriList([]), { gids: [], failures: [] }, 'an empty list issues no request');
assert.deepEqual(await new Aria2RPC(RPC_URL).addUriList(['', null, 5]), { gids: [], failures: [] }, 'junk links issue no request');
assert.equal(captured.length, 0, 'no request is made when there is nothing to add');

// ------------------------------------------------- batched file-detail lookup
// `fetchFileDetails()` is the on-demand replacement for putting `files` in the
// dashboard poll. It must resolve only the gids that actually answered, so a
// vanished gid (or a failed sub-call) is left for the caller to retry instead of
// being cached as a permanently nameless task.
installFetch(() => resultResponse([
  { code: 1, message: 'GID not found' },
  [{ files: [{ path: '/dl/ok.bin' }] }],
  'not-an-object'
]));
const details = await new Aria2RPC(RPC_URL).fetchFileDetails(['gone', 'ok', 'weird']);
assert.deepEqual([...details.keys()], ['ok'],
  'a failed sub-call, a non-array slot and a non-object payload are all skipped');
assert.deepEqual(details.get('ok').files, [{ path: '/dl/ok.bin' }], 'the resolved detail is handed back');
// The request is one multicall of tellStatus calls asking only for the detail keys.
const detailBatch = batchOf(captured[0]);
assert.equal(detailBatch.length, 3, 'one sub-call per requested gid');
assert.equal(detailBatch.every((c) => c.methodName === 'aria2.tellStatus'), true, 'each sub-call is a tellStatus');
assert.deepEqual(detailBatch[0].params, ['gone', ['files']],
  'the detail request asks only for files: the poll already carries the torrent name, and re-asking for '
  + 'the whole bittorrent struct doubled the payload for a value nothing read');
// Empty / junk input must not issue a request at all.
installFetch(() => resultResponse([]));
assert.equal((await new Aria2RPC(RPC_URL).fetchFileDetails([])).size, 0, 'an empty list issues no request');
assert.equal((await new Aria2RPC(RPC_URL).fetchFileDetails(['', null, 5])).size, 0, 'junk gids issue no request');
assert.equal(captured.length, 0, 'no request is made when there is nothing to ask for');

// The detail request must honour an external abort signal. The popup awaits it as
// the poll's *second* network round trip, and `abortInFlightPoll()` is what the
// endpoint swap relies on: without the signal the old poll stayed in flight for a
// full RPC timeout, keeping `isPolling` true and delaying the first poll against
// the new endpoint.
{
  const controller = new AbortController();
  installFetch((entry) => new Promise((_, reject) => {
    entry.init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  const pending = new Aria2RPC(RPC_URL).fetchFileDetails(['a', 'b'], controller.signal);
  controller.abort();
  const aborted = await capture(pending);
  assert.equal(aborted.error?.name, 'AbortError', 'fetchFileDetails honours an external abort signal');
  assert.equal(captured.length, 1, 'the detail request was actually issued before it was aborted');
}

// ------------------------------------------------------------- result shaping
// aria2 answers a multicall with one `[result]` array per call. Anything missing
// must degrade to an empty value: the popup renders every field itself.
installFetch(() => resultResponse([[], [], [], [], []]));
const emptyDash = await new Aria2RPC(RPC_URL).fetchDashboard();
assert.deepEqual(emptyDash, { stat: {}, active: [], waiting: [], stopped: [] }, 'a missing stat degrades to {} and missing lists to []');
const stat = { downloadSpeed: '1024', numActive: '1' };
// Results are: stat, active, waiting-tail, waiting-head, stopped.
installFetch(() => resultResponse([[stat], [[{ gid: 'a' }]], [[{ gid: 'tail' }]], [[{ gid: 'head' }]], [[{ gid: 'done' }]]]));
const filledDash = await new Aria2RPC(RPC_URL).fetchDashboard();
assert.deepEqual(filledDash.stat, stat, 'the global stat object is returned as-is');
assert.equal(filledDash.active[0].gid, 'a', 'active tasks come from the second call');
assert.deepEqual(filledDash.waiting.map((t) => t.gid), ['head', 'tail'],
  'the queue head is listed before the tail window, so a just-paused task is visible');
assert.equal(filledDash.stopped[0].gid, 'done', 'stopped tasks come from the last call');
// A second poll on the same client knows `numWaiting`, and a short queue is then
// covered by ONE window instead of two overlapping ones — the daemon used to
// serialise every waiting row twice per poll.
{
  const client = new Aria2RPC(RPC_URL);
  // The first poll has no history and asks for both windows (five slots); the
  // second one knows the queue is short and asks for a single window (four).
  let call = 0;
  installFetch(() => resultResponse(call++ === 0
    ? [[{ numWaiting: '7' }], [[]], [[{ gid: 'w1' }, { gid: 'w2' }]], [[]], []]
    : [[{ numWaiting: '7' }], [[]], [[{ gid: 'w1' }, { gid: 'w2' }]], []]));
  const first = await client.fetchDashboard();
  assert.equal(first.waiting.length, 2, 'the first poll asks for both windows and merges them');
  const secondResult = await client.fetchDashboard();
  const second = batchOf(captured[1]);
  assert.deepEqual(second.map((c) => c.methodName),
    ['aria2.getGlobalStat', 'aria2.tellActive', 'aria2.tellWaiting', 'aria2.tellStopped'],
    'a short queue needs one waiting window, so the batch drops to four calls');
  assert.deepEqual(second[2].params.slice(0, 2), [0, 40], 'the single window covers the whole queue (2 x the page size)');
  assert.deepEqual(second[2].params[2], waitingKeys, 'and still asks for the waiting projection');
  assert.deepEqual(secondResult.waiting.map((t) => t.gid), ['w1', 'w2'],
    'a positive offset already answers in queue order, so nothing is reversed');
}
// A long queue keeps both windows, so a just-paused task at the front and a
// just-added one at the back are both visible.
{
  const client = new Aria2RPC(RPC_URL);
  installFetch(() => resultResponse([[{ numWaiting: '80' }], [[]], [[{ gid: 'tail' }]], [[{ gid: 'head' }]], []]));
  await client.fetchDashboard();
  const long = await client.fetchDashboard();
  const next = batchOf(captured[1]);
  assert.deepEqual(long.waiting.map((t) => t.gid), ['head', 'tail'],
    'the long-queue poll still merges the head window before the reversed tail');
  assert.deepEqual(next.map((c) => c.methodName),
    ['aria2.getGlobalStat', 'aria2.tellActive', 'aria2.tellWaiting', 'aria2.tellWaiting', 'aria2.tellStopped'],
    'a queue longer than one window keeps the head and tail windows');
  assert.deepEqual(next[2].params.slice(0, 2), [-1, 20], 'the tail window still uses a negative offset');
  assert.deepEqual(next[3].params.slice(0, 2), [0, 20], 'and the head window a zero offset');
}
// The two waiting windows overlap when the queue is short; a gid must not repeat.
installFetch(() => resultResponse([[], [], [[{ gid: 'x' }, { gid: 'y' }]], [[{ gid: 'x' }]], []]));
const dedupedDash = await new Aria2RPC(RPC_URL).fetchDashboard();
assert.deepEqual(dedupedDash.waiting.map((t) => t.gid), ['x', 'y'],
  'an overlapping queue head/tail window lists each task once');
// A negative offset answers its window *reversed* (manual: `tellWaiting(-1, 2)`
// returns ["C", "B"]), so the tail has to be flipped before it is merged with the
// head — otherwise queue positions past the first page render backwards and the
// block re-shuffles every time the queue length crosses a page boundary.
installFetch(() => resultResponse([[], [], [[{ gid: 'q24' }, { gid: 'q23' }, { gid: 'q20' }]], [[{ gid: 'q0' }, { gid: 'q1' }]], []]));
const longQueue = await new Aria2RPC(RPC_URL).fetchDashboard();
assert.deepEqual(longQueue.waiting.map((t) => t.gid), ['q0', 'q1', 'q20', 'q23', 'q24'],
  'both waiting windows are listed in queue order (head ascending, tail reversed back to ascending)');
// A single "gid" string result (aria2.addUri) is returned untouched.
installFetch(() => resultResponse('gid123'));
assert.equal(await new Aria2RPC(RPC_URL).addUri('https://example.com/f.zip'), 'gid123', 'addUri hands back the gid string');

// ------------------------------------------------------------ error reporting
// aria2 reports a *per-call* failure inside system.multicall as an object
// ({code, message}) in the slot where the array would be. Reading that slot as
// a task list is how a broken (or unauthenticated) aria2 ends up rendering as an
// empty, healthy popup.
installFetch(() => resultResponse([{ code: 1, message: 'No such method' }, [], [], [], []]));
const perCallError = await capture(new Aria2RPC(RPC_URL).fetchDashboard());
assert.ok(perCallError.error, 'a per-call error object rejects the dashboard request');
assert.equal(perCallError.error.message, 'No such method', 'the per-call error message is surfaced verbatim');
assert.equal(perCallError.error.name, 'RpcError', 'errors are RpcError instances so callers can recognise them');
// The error can appear in any slot, not only in the first one.
installFetch(() => resultResponse([[], [], { code: 3, message: 'Resource not found' }, [], []]));
const laterSlotError = await capture(new Aria2RPC(RPC_URL).fetchDashboard());
assert.equal(laterSlotError.error?.message, 'Resource not found', 'a per-call error in any slot rejects the dashboard request');
// A code with no message still has to produce an error, not an empty list. The
// message text is the i18n key for "Error code $1" (t() falls back to the key
// under Node), so what this pins is that the code path is taken at all.
installFetch(() => resultResponse([{ code: 9 }, [], [], [], []]));
const codeOnlyError = await capture(new Aria2RPC(RPC_URL).fetchDashboard());
assert.ok(codeOnlyError.error, 'a per-call error carrying only a code still rejects');
assert.equal(codeOnlyError.error.message, 'errCode', 'a code-only error is reported through the errCode message');

// -------------------------------------------------------- envelope-level errors
// A top-level `error` object (bad method, bad params, auth failure) must reject.
// The message deliberately avoids "unauthorized"/"failed to fetch" so this test
// pins the plumbing, not the message remapping covered further down.
installFetch(() => jsonResponse({ jsonrpc: '2.0', id: '1', error: { code: -32601, message: 'No such method.' } }));
const envelopeError = await capture(new Aria2RPC(RPC_URL).getVersion());
assert.equal(envelopeError.error?.message, 'No such method.', 'a top-level error object rejects with its message');
// A response with neither `result` nor `error` is not a JSON-RPC response.
installFetch(() => jsonResponse({ jsonrpc: '2.0', id: '1' }));
assert.equal((await capture(new Aria2RPC(RPC_URL).getVersion())).error?.message, 'errBadRpcResponse', 'a response with no result key is rejected as a bad response');
// A body that is not JSON at all (a reverse proxy's HTML error page) is the same
// class of failure and must not escape as a raw SyntaxError.
installFetch(() => nonJsonResponse());
assert.equal((await capture(new Aria2RPC(RPC_URL).getVersion())).error?.message, 'errBadRpcResponse', 'a non-JSON body is reported as a bad RPC response');
// JSON, but not an object.
for (const payload of [null, 'ok', 42]) {
  installFetch(() => jsonResponse(payload));
  assert.equal((await capture(new Aria2RPC(RPC_URL).getVersion())).error?.message, 'errBadRpcResponse', `a JSON body of ${JSON.stringify(payload)} is reported as a bad RPC response`);
}
// `result` for a multicall must be an array; anything else is unusable.
for (const badResult of [{}, 'nope', 42, null]) {
  installFetch(() => resultResponse(badResult));
  assert.equal((await capture(new Aria2RPC(RPC_URL).fetchDashboard())).error?.message, 'errBadRpcResponse', `a non-array multicall result (${JSON.stringify(badResult)}) is rejected`);
}
// Fewer slots than calls means the batch was truncated: partial data would show
// a wrong task list, so it is rejected as a whole.
for (const shortResult of [[], [[{}]], [[{}], [], []]]) {
  installFetch(() => resultResponse(shortResult));
  assert.equal((await capture(new Aria2RPC(RPC_URL).fetchDashboard())).error?.message, 'errBadRpcResponse', `a multicall result with ${shortResult.length} of 5 slots is rejected`);
}

// ------------------------------------------------------------------ HTTP status
// A 401 almost always means "wrong rpc-secret or wrong Basic credentials", which
// deserves its own message instead of a generic HTTP failure.
installFetch(() => nonJsonResponse({ ok: false, status: 401 }));
assert.equal((await capture(new Aria2RPC(RPC_URL).getVersion())).error?.message, 'errUnauthorized', 'HTTP 401 without a JSON body reports the unauthorized message');
installFetch(() => jsonResponse({ error: { code: 1, message: 'Unauthorized' } }, { ok: false, status: 401 }));
assert.equal((await capture(new Aria2RPC(RPC_URL).getVersion())).error?.message, 'errUnauthorized', 'HTTP 401 with a JSON body still reports the unauthorized message');
// A reverse proxy's own 5xx body is NOT aria2's answer: it may have forwarded the
// request first, so the outcome is unknown and an add must be reconciled. Only a
// real JSON-RPC envelope (`jsonrpc: "2.0"` plus an error object) proves a refusal.
installFetch(() => jsonResponse({ error: 'upstream timeout' }, { ok: false, status: 502 }));
const proxyBodyAdd = await capture(new Aria2RPC(RPC_URL).addUri('https://a/1'));
assert.equal(proxyBodyAdd.error?.isRefusal, false, "a proxy's 5xx JSON body is not a refusal");
assert.equal(captured.length, 2, 'so the add is reconciled instead of being reported as refused');
installFetch(() => jsonResponse({ jsonrpc: '2.0', id: '1', error: { code: 1, message: 'Unauthorized' } }, { ok: false, status: 400 }));
const ariaBodyAdd = await capture(new Aria2RPC(RPC_URL).addUri('https://a/1'));
assert.equal(ariaBodyAdd.error?.isRefusal, true, "aria2's own JSON-RPC error object is a refusal");
assert.equal(captured.length, 1, 'and is never probed');
// For any other status the JSON error detail from the reverse proxy wins, because
// that is the only text that says *why* ("no route to host", ...).
installFetch(() => jsonResponse({ error: { message: 'aria2 is not running' } }, { ok: false, status: 502 }));
assert.equal((await capture(new Aria2RPC(RPC_URL).getVersion())).error?.message, 'aria2 is not running', 'a non-ok status with a JSON error body uses that detail');
installFetch(() => jsonResponse({ error: { code: 7 } }, { ok: false, status: 403 }));
assert.equal((await capture(new Aria2RPC(RPC_URL).getVersion())).error?.message, 'errCode', 'a JSON error body with only a code is reported through errCode');
// Without a JSON body the status itself is all we have.
installFetch(() => nonJsonResponse({ ok: false, status: 500 }));
assert.equal((await capture(new Aria2RPC(RPC_URL).getVersion())).error?.message, 'HTTP 500', 'a non-ok status without a JSON body keeps the status in the message');

// ---------------------------------------------------------------------- timeout
// A hung socket (or a proxy accepting the connection and never answering) must
// end in the timeout message, not in a promise that never settles: the popup's
// poll loop awaits this call. 500 ms is the constructor's floor, so this is as
// fast as the client will ever give up.
installFetch((entry) => new Promise((_, reject) => {
  entry.init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
}));
const slowClient = new Aria2RPC(RPC_URL, '', 500);
assert.equal(slowClient.timeoutMs, 500, 'a custom timeout is honoured down to the 500 ms floor');
const startedAt = Date.now();
const timedOut = await capture(slowClient.getVersion());
const elapsed = Date.now() - startedAt;
assert.ok(timedOut.error, 'a request that never settles must reject instead of hanging');
assert.equal(timedOut.error?.message, 'errTimeout', 'a timed-out request reports the timeout message, not an abort');
assert.ok(elapsed >= 400, `the timeout fired after roughly the configured 500 ms (saw ${elapsed} ms)`);
assert.ok(elapsed < 3000, `the timeout does not fall back to the default 3500 ms (saw ${elapsed} ms)`);
// The constructor clamps its own timeout so a bad config value cannot disable it.
assert.equal(new Aria2RPC(RPC_URL, '', 100).timeoutMs, 3500, 'a timeout below the 500 ms floor falls back to the default');
assert.equal(new Aria2RPC(RPC_URL, '', 999999).timeoutMs, 30000, 'a huge timeout is clamped to 30 s');
assert.equal(new Aria2RPC(RPC_URL, '', 'abc').timeoutMs, 3500, 'an unparsable timeout falls back to the default');

// --------------------------------------------------------------- abort handling
// Cancelling the poll must cancel the request. An AbortError is control flow for
// the caller (the popup stops polling on it), so it must never be rewritten into
// a user-visible "request failed" message.
installFetch(() => resultResponse('never reached'));
const preAborted = new AbortController();
preAborted.abort();
const preAbortedResult = await capture(new Aria2RPC(RPC_URL).call('aria2.getVersion', [], preAborted.signal));
assert.ok(preAbortedResult.error, 'an already-aborted signal rejects');
assert.equal(preAbortedResult.error.name, 'AbortError', 'an already-aborted signal rejects with AbortError, not an RpcError');
assert.equal(captured.length, 0, 'an already-aborted signal does not send a request at all');
// Mid-flight abort: the signal is handed to fetch, so the socket is torn down.
installFetch((entry) => new Promise((_, reject) => {
  entry.init.signal.addEventListener('abort', () => reject(new DOMException('The user aborted a request.', 'AbortError')), { once: true });
}));
const inflight = new AbortController();
const pendingCall = new Aria2RPC(RPC_URL).call('aria2.getVersion', [], inflight.signal);
assert.equal(captured.length, 1, 'the request is in flight before the abort');
inflight.abort();
const abortedResult = await capture(pendingCall);
assert.ok(abortedResult.error, 'aborting mid-flight rejects the call');
assert.equal(abortedResult.error.name, 'AbortError', 'a mid-flight abort propagates AbortError, not a generic error');
assert.notEqual(abortedResult.error.message, 'errTimeout', 'a caller abort is not reported as a timeout');
assert.notEqual(abortedResult.error.name, 'RpcError', 'a caller abort is not wrapped in an RpcError');
// An abort after a successful response has no effect on the resolved value.
installFetch(() => resultResponse({ version: '1' }));
const lateAbort = new AbortController();
assert.equal((await new Aria2RPC(RPC_URL).call('aria2.getVersion', [], lateAbort.signal)).version, '1', 'a signal that aborts later does not affect a completed call');
lateAbort.abort();

// ------------------------------------------------------- endpoint credentials
// `fetch()` refuses a URL that carries userinfo, so credentials embedded in the
// RPC URL (documented in the README) have to become an Authorization header on a
// credential-free endpoint.
installFetch(() => resultResponse({ version: '1' }));
await new Aria2RPC('http://user:pw@127.0.0.1:6800/jsonrpc').getVersion();
assert.equal(captured[0].url, 'http://127.0.0.1:6800/jsonrpc', 'the request URL carries no userinfo');
assert.equal(captured[0].init.headers.Authorization?.startsWith('Basic '), true, 'embedded credentials become a Basic Authorization header');
assert.equal(atob(captured[0].init.headers.Authorization.slice('Basic '.length)), 'user:pw', 'the Basic header decodes to user:pw');
// Percent-encoded credentials are decoded before encoding, otherwise a password
// containing ":" or "@" would arrive mangled (basic auth splits on the first ":").
installFetch(() => resultResponse({ version: '1' }));
await new Aria2RPC('http://us%40er:p%3Aw@127.0.0.1:6800/jsonrpc').getVersion();
assert.equal(atob(captured[0].init.headers.Authorization.slice('Basic '.length)), 'us@er:p:w', 'percent-encoded credentials are decoded before base64 encoding');
// Non-ASCII credentials must be UTF-8 encoded; btoa alone would throw on them.
installFetch(() => resultResponse({ version: '1' }));
await new Aria2RPC('http://us%C3%A9r:p%C3%A4%3Ass@127.0.0.1:6800/jsonrpc').getVersion();
const utf8Header = atob(captured[0].init.headers.Authorization.slice('Basic '.length));
const utf8Decoded = new TextDecoder().decode(Uint8Array.from(utf8Header, (ch) => ch.charCodeAt(0)));
assert.equal(utf8Decoded, 'usér:pä:ss', 'non-ASCII credentials are base64-encoded as UTF-8');
// A username without a password still authenticates.
installFetch(() => resultResponse({ version: '1' }));
await new Aria2RPC('http://user@127.0.0.1:6800/jsonrpc').getVersion();
assert.equal(atob(captured[0].init.headers.Authorization.slice('Basic '.length)), 'user:', 'a username without a password becomes "user:"');
// If base64 is unavailable the request must still go out unauthenticated rather
// than throwing from the constructor.
const realBtoa = globalThis.btoa;
globalThis.btoa = () => { throw new Error('btoa unavailable'); };
try {
  installFetch(() => resultResponse({ version: '1' }));
  const degraded = await capture(new Aria2RPC('http://user:pw@127.0.0.1:6800/jsonrpc').getVersion());
  assert.equal(degraded.error, null, 'a missing base64 implementation cannot break the RPC client');
  assert.equal(captured[0].init.headers.Authorization, undefined, 'without base64 the request is sent unauthenticated');
  assert.equal(captured[0].url, 'http://127.0.0.1:6800/jsonrpc', 'the endpoint is still credential-free when base64 fails');
} finally {
  globalThis.btoa = realBtoa;
}

// ------------------------------------------------------------------ invalid URL
// An invalid endpoint must fail before any network activity: the RPC host is a
// user-supplied string and a nonsense one has to be an instant, named error.
for (const badUrl of ['', '   ', 'ftp://127.0.0.1/jsonrpc', 'not a url', 'javascript:alert(1)', 'file:///tmp/socket', undefined, null, 42]) {
  installFetch(() => resultResponse('unreachable'));
  const badClient = new Aria2RPC(badUrl);
  const invalid = await capture(badClient.getVersion());
  assert.ok(invalid.error, `an invalid RPC URL (${JSON.stringify(badUrl)}) is rejected`);
  assert.equal(invalid.error?.message, 'errInvalidRpcUrl', `an invalid RPC URL (${JSON.stringify(badUrl)}) reports the invalid-URL message`);
  assert.equal(invalid.error?.isUnsent, true, 'and says nothing was sent, so no caller tries to reconcile or repair it');
  assert.equal(captured.length, 0, `an invalid RPC URL (${JSON.stringify(badUrl)}) never reaches fetch`);
}
// A whitespace-padded but valid URL is accepted (the options page trims, storage
// may not).
installFetch(() => resultResponse({ version: '1' }));
await new Aria2RPC('  http://127.0.0.1:6800/jsonrpc  ').getVersion();
assert.equal(captured[0].url, RPC_URL, 'a padded endpoint is trimmed before the request');

// ------------------------------------------------------- dashboard page clamping
// The page sizes come from the popup, but the client is the last line of defence:
// aria2 would happily be asked for 5000 records, and a 0/negative/NaN limit would
// come back as "everything" or as an error.
// Call order: 0 stat, 1 active, 2 waiting-tail, 3 waiting-head, 4 stopped.
async function dashboardParams(maxWaiting, maxStopped) {
  installFetch(() => resultResponse([[], [], [], [], []]));
  await new Aria2RPC(RPC_URL).fetchDashboard(maxWaiting, maxStopped);
  const calls = batchOf(captured[0]);
  return {
    tail: calls[2].params.slice(0, 2),
    head: calls[3].params.slice(0, 2),
    stopped: calls[4].params.slice(0, 2)
  };
}
// Both waiting windows share the page size and must clamp identically.
assert.deepEqual(await dashboardParams(5, 3),
  { tail: [-1, 5], head: [0, 5], stopped: [-1, 3] }, 'explicit page sizes reach every window');
assert.deepEqual(await dashboardParams(0, 5),
  { tail: [-1, 20], head: [0, 20], stopped: [-1, 5] }, 'a zero waiting limit falls back to the default, not to 0');
assert.deepEqual(await dashboardParams(5000, 5000),
  { tail: [-1, 1000], head: [0, 1000], stopped: [-1, 1000] }, 'a huge page size is clamped to 1000');
assert.deepEqual(await dashboardParams(-5, -5),
  { tail: [-1, 20], head: [0, 20], stopped: [-1, 20] }, 'a negative page size falls back to the default');
assert.deepEqual(await dashboardParams('7', '9'),
  { tail: [-1, 7], head: [0, 7], stopped: [-1, 9] }, 'numeric strings are accepted (values may come from storage)');
assert.deepEqual(await dashboardParams('abc', undefined), { tail: [-1, 20], head: [0, 20], stopped: [-1, 20] }, 'an unparsable page size falls back to the default');
assert.deepEqual(await dashboardParams(0.4, 0.4), { tail: [-1, 20], head: [0, 20], stopped: [-1, 20] },
  'a fractional page size below 1 rounds to 0 and falls back to the default instead of asking aria2 for 0 rows');

// ------------------------------------------------------------- bulk operations
// Removing stopped records is one multicall per bounded batch, and the caller is
// told how many were really cleared: a record that vanished between the poll and
// the click is not an error, but a batch whose reply never arrived must not be
// counted as cleared.
installFetch(() => resultResponse([[0], [0]]));
const removed = await new Aria2RPC(RPC_URL).removeResults(['g1', '', null, 42, 'g2']);
assert.equal(captured.length, 1, 'all gids are removed in a single request');
assert.equal(captured[0].body.method, 'system.multicall', 'bulk removal uses system.multicall');
const removalBatch = batchOf(captured[0]);
assert.equal(removalBatch.length, 2, 'empty and non-string gids are ignored');
assert.deepEqual(removalBatch.map((call) => call.methodName), ['aria2.removeDownloadResult', 'aria2.removeDownloadResult'], 'each gid becomes one removeDownloadResult call');
assert.deepEqual(removalBatch[0].params, ['g1'], 'the first gid is passed as the only parameter');
assert.deepEqual(removalBatch[1].params, ['g2'], 'the last gid is passed even though invalid entries came before it');
assert.deepEqual(removed, { removed: 2, failed: 0 }, 'the caller is told how many records were really cleared');
// Per-call failures are *not* errors here: a record that is already gone is the
// desired end state.
installFetch(() => resultResponse([{ code: 3, message: 'Resource not found' }]));
const partialRemoval = await capture(new Aria2RPC(RPC_URL).removeResults(['gone']));
assert.equal(partialRemoval.error, null, 'a failed per-record removal does not reject the batch');
assert.deepEqual(partialRemoval.value, { removed: 0, failed: 1 }, 'a refused per-record removal is counted as not cleared');
// A record another client already removed is *cleared*, not a failure: "it is not
// there any more" is the state the button asks for.
installFetch(() => resultResponse([{ code: 1, message: 'Could not remove download result of GID#gone' }, [0]]));
assert.deepEqual(await new Aria2RPC(RPC_URL).removeResults(['gone', 'here']),
  { removed: 2, failed: 0 }, 'an already-removed record counts as cleared');
// A batch whose reply never arrived is unknown, not cleared — and the batches
// behind it are still attempted.
{
  let call = 0;
  installFetch((entry) => {
    call++;
    if (call === 1) throw new TypeError('Failed to fetch');
    return resultResponse([[0], [0]]);
  });
  const acrossBatches = await new Aria2RPC(RPC_URL).removeResults(['a', 'b', 'c', 'd'], { batchSize: 2 });
  assert.equal(captured.length, 2, 'a failed batch does not abandon the batches behind it');
  assert.deepEqual(acrossBatches, { removed: 2, failed: 2 },
    'the batch that never answered is counted as not cleared, the one that did is counted');
}
// Nothing to remove means no request at all.
installFetch(() => resultResponse('unreachable'));
assert.deepEqual(await new Aria2RPC(RPC_URL).removeResults([]), { removed: 0, failed: 0 }, 'an empty gid list removes nothing and sends nothing');
assert.deepEqual(await new Aria2RPC(RPC_URL).removeResults(['', null, 7]), { removed: 0, failed: 0 }, 'a list of only invalid gids sends nothing');
assert.deepEqual(await new Aria2RPC(RPC_URL).removeResults(null), { removed: 0, failed: 0 }, 'a non-array gid list is treated as empty');
assert.equal(captured.length, 0, 'an empty removal list never reaches fetch');
// With a secret the token has to be prepended per call as usual.
installFetch(() => resultResponse([[0]]));
await new Aria2RPC(RPC_URL, 's3cret').removeResults(['g1']);
assert.deepEqual(batchOf(captured[0])[0].params, ['token:s3cret', 'g1'], 'a bulk removal call carries the token when a secret is set');

// The purge flow first lists *every* stopped record, then removes the
// failures-safe subset; both halves are pinned here. `tellStopped` answers at most
// 1000 rows per call, so a single call would leave a daemon with a raised
// `--max-download-result` only partly cleared while the toast claimed success.
installFetch(() => resultResponse([{ gid: 'a', status: 'complete' }, { gid: 'b', status: 'error' }]));
const stopped = await new Aria2RPC(RPC_URL).listAllStopped();
assert.equal(captured[0].body.method, 'aria2.tellStopped', 'listAllStopped is a plain tellStopped call, not a multicall');
assert.deepEqual(captured[0].body.params.slice(0, 2), [0, 1000], 'the first page starts at the oldest record');
assert.deepEqual(captured[0].body.params[2], ['gid', 'status'], 'listAllStopped asks only for the two fields the purge decision needs');
assert.equal(stopped.rows.length, 2, 'the stopped records are returned');
assert.equal(stopped.truncated, false, 'and a short page means the listing was complete');
{
  // A full page means there may be more: the next page is requested at offset
  // 1000, and a short page ends the walk.
  const fullPage = Array.from({ length: 1000 }, (_, i) => ({ gid: `p1-${i}`, status: 'complete' }));
  const secondPage = [{ gid: 'p2-0', status: 'complete' }];
  let page = 0;
  installFetch(() => resultResponse(page++ === 0 ? fullPage : secondPage));
  const paged = await new Aria2RPC(RPC_URL).listAllStopped();
  assert.equal(captured.length, 2, 'a full page is followed by a second request');
  assert.deepEqual(captured[1].body.params.slice(0, 2), [1000, 1000], 'the second page starts where the first ended');
  assert.equal(paged.rows.length, 1001, 'both pages are returned, so nothing beyond 1000 records is left behind');
  assert.equal(paged.truncated, false, 'a short last page means nothing was cut off');
  // An empty page ends the walk too (a daemon may report fewer rows than asked).
  installFetch(() => resultResponse([]));
  assert.deepEqual(await new Aria2RPC(RPC_URL).listAllStopped(), { rows: [], truncated: false },
    'an empty first page returns no records');
  // Hitting the page ceiling with a full last page is reported, not hidden.
  installFetch(() => resultResponse(Array.from({ length: 1000 }, (_, i) => ({ gid: `g${i}`, status: 'complete' }))));
  const capped = await new Aria2RPC(RPC_URL).listAllStopped();
  assert.equal(capped.rows.length, 20000, 'the ceiling bounds the listing at 20 pages');
  assert.equal(capped.truncated, true, 'and says so, so the caller cannot claim a complete clear');
}
installFetch(() => resultResponse('not a list'));
assert.deepEqual(await new Aria2RPC(RPC_URL).listAllStopped(), { rows: [], truncated: false },
  'a non-array stopped result degrades to an empty list');
// Task-level methods keep their argument shapes stable: these are the ones the
// popup calls per row.
installFetch(() => resultResponse({}));
await new Aria2RPC(RPC_URL).getStatus('g1');
assert.deepEqual(captured[0].body.params, ['g1', ['status']], 'getStatus asks only for the status field (used in a tight resume poll)');
installFetch(() => resultResponse({}));
await new Aria2RPC(RPC_URL).pause('g1');
assert.deepEqual(captured[0].body.params, ['g1'], 'pause takes the gid');
installFetch(() => resultResponse({}));
await new Aria2RPC(RPC_URL).remove('g1');
assert.equal(captured[0].body.method, 'aria2.forceRemove', 'removing a task forces the removal (a normal remove can refuse an active task)');
installFetch(() => resultResponse({}));
await new Aria2RPC(RPC_URL).pauseAll();
assert.deepEqual(captured[0].body.params, [], 'pauseAll sends no parameters');
installFetch(() => resultResponse({}));
await new Aria2RPC(RPC_URL).getOption('g1');
assert.deepEqual(captured[0].body.params, ['g1'], 'getOption takes the gid');
installFetch(() => resultResponse({}));
await new Aria2RPC(RPC_URL).changeOption('g1', { 'all-proxy': 'http://127.0.0.1:7890' });
assert.deepEqual(captured[0].body.params, ['g1', { 'all-proxy': 'http://127.0.0.1:7890' }], 'changeOption takes the gid and the option patch');
installFetch(() => resultResponse('torrent-gid'));
await new Aria2RPC(RPC_URL).addTorrent('BASE64', ['https://example.com/a.torrent']);
assert.deepEqual(captured[0].body.params.slice(0, 2), ['BASE64', ['https://example.com/a.torrent']],
  'addTorrent takes the raw torrent and the web seeds');
assert.match(String(captured[0].body.params[2].gid), /^[0-9a-f]{16}$/,
  'addTorrent also carries a client-chosen gid, so a lost reply is reconcilable');

// ------------------------------------------------- reconciled add paths
// A lost reply is not a refusal: the request was on the wire, so aria2 may have
// created the task. Every add path therefore chooses its gid up front and asks
// aria2 about it before reporting a failure — otherwise the natural retry queues
// the same download twice.
{
  const client = new Aria2RPC(RPC_URL, '', 500);
  // 1. The reply is lost, and the probe finds the task: the add is a success.
  let addCalls = 0;
  installFetch((entry) => {
    const body = entry.body;
    if (body.method === 'aria2.addUri') {
      addCalls++;
      const chosen = body.params[1]?.gid;
      return new Promise((_, reject) => {
        entry.init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    }
    // The probe: answer with the gid that was asked about.
    return resultResponse({ gid: body.params[0], status: 'active' });
  });
  const landed = await client.addUri('https://a/1', { out: 'a.bin' });
  assert.match(landed, /^[0-9a-f]{16}$/, 'a timed-out add whose task exists resolves with that gid');
  assert.equal(addCalls, 1, 'the add is not retried, which is what would create the duplicate');
  const addParams = captured.find((c) => c.body.method === 'aria2.addUri').body.params;
  assert.equal(addParams[1].gid, landed, 'the gid reported back is the one the add was given');
  assert.equal(addParams[1].out, 'a.bin', 'the caller options still travel with the add');

  // 2. The reply is lost and the probe says the task does not exist: a failure.
  installFetch((entry) => {
    const body = entry.body;
    if (body.method === 'aria2.addUri') {
      return new Promise((_, reject) => {
        entry.init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    }
    return jsonResponse({ jsonrpc: '2.0', id: '1', error: { code: 1, message: 'GID not found' } });
  });
  const lost = await capture(client.addUri('https://a/1'));
  // The add's own timeout is what is reported: the probe answered "no such task",
  // so the failure really happened, and the message the user sees stays the one
  // for a request that never came back.
  assert.equal(lost.error?.message, 'errTimeout', 'a task aria2 confirms does not exist is reported as a failure');

  // 3. The probe itself cannot answer: nothing is known, so the original
  //    timeout is reported rather than a gid that may not exist.
  installFetch((entry) => new Promise((_, reject) => {
    entry.init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  const unknown = await capture(client.addUri('https://a/1'));
  assert.equal(unknown.error?.message, 'errTimeout', 'an unanswerable probe keeps the timeout reading, never an invented gid');

  // 4. A refusal is not ambiguous and must not be probed at all.
  installFetch(() => jsonResponse({ jsonrpc: '2.0', id: '1', error: { code: 28, message: 'Bad option' } }));
  const refused = await capture(client.addUri('https://a/1'));
  assert.equal(refused.error?.message, 'Bad option', 'a refused add reports aria2\'s own message');
  assert.equal(captured.length, 1, 'a refusal is not reconciled: nothing was created');

  // 5. A *transport* failure is just as ambiguous as a timeout: the request was
  //    on the wire, so the daemon may have created the task before the
  //    connection was dropped. It must be probed, not reported as a failure.
  installFetch((entry) => {
    const body = entry.body;
    if (body.method === 'aria2.addUri') throw new TypeError('Failed to fetch');
    return resultResponse({ gid: body.params[0], status: 'active' });
  });
  const landedAfterDrop = await client.addUri('https://a/1');
  assert.match(landedAfterDrop, /^[0-9a-f]{16}$/,
    'an add whose connection was dropped but whose task exists resolves with that gid');
  assert.equal(captured.length, 2, 'a dropped connection is reconciled with exactly one probe');

  // 6. The same transport failure, but the probe proves nothing landed: the
  //    original network error is what the user sees.
  installFetch((entry) => {
    const body = entry.body;
    if (body.method === 'aria2.addUri') throw new TypeError('Failed to fetch');
    return jsonResponse({ jsonrpc: '2.0', id: '1', error: { code: 1, message: 'GID not found' } });
  });
  const droppedAndLost = await capture(client.addUri('https://a/1'));
  assert.equal(droppedAndLost.error?.message, 'errNetwork',
    'a dropped connection aria2 confirms never landed reports the network failure');

  // 7. A body that is not JSON at all (a proxy splash page) is no answer either.
  installFetch((entry) => (entry.body.method === 'aria2.addUri'
    ? nonJsonResponse()
    : resultResponse({ gid: entry.body.params[0], status: 'active' })));
  const landedAfterGarbage = await client.addUri('https://a/1');
  assert.match(landedAfterGarbage, /^[0-9a-f]{16}$/, 'a garbled reply is reconciled like a lost one');

  // 8. A `result` that is not a gid is not an answer: it must never be reported
  //    as an empty success the caller would act on.
  installFetch((entry) => (entry.body.method === 'aria2.addUri'
    ? resultResponse({ notAGid: true })
    : resultResponse({ gid: entry.body.params[0], status: 'active' })));
  const landedAfterBadResult = await client.addUri('https://a/1');
  assert.match(landedAfterBadResult, /^[0-9a-f]{16}$/, 'a non-gid result falls through to the probe');
  installFetch((entry) => (entry.body.method === 'aria2.addUri'
    ? resultResponse({ notAGid: true })
    : jsonResponse({ jsonrpc: '2.0', id: '1', error: { code: 1, message: 'GID not found' } })));
  const badResultLost = await capture(client.addUri('https://a/1'));
  assert.equal(badResultLost.error?.message, 'errBadRpcResponse',
    'a non-gid result aria2 confirms never landed reports a bad response, never an empty success');

  // 9. HTTP 401 is the RPC layer refusing before dispatch: nothing can have
  //    landed, so it is not probed either.
  installFetch(() => nonJsonResponse({ ok: false, status: 401 }));
  const unauthorized = await capture(client.addUri('https://a/1'));
  assert.equal(unauthorized.error?.message, 'errUnauthorized', 'a 401 reports the unauthorized message');
  assert.equal(captured.length, 1, 'a 401 is a refusal and is not reconciled');

  // 10. findAddedGid() itself: '' means "aria2 says it does not exist", while a
  //     probe that could not be answered must throw rather than read as absence.
  installFetch(() => jsonResponse({ jsonrpc: '2.0', id: '1', error: { code: 1, message: 'GID not found' } }));
  assert.equal(await client.findAddedGid('deadbeefdeadbeef'), '', 'a conclusive "no such download" answers with an empty gid');
  installFetch(() => { throw new TypeError('Failed to fetch'); });
  const unanswerable = await capture(client.findAddedGid('deadbeefdeadbeef'));
  assert.ok(unanswerable.error, 'a probe that could not be answered rejects instead of answering "absent"');
  installFetch(() => resultResponse({ status: 'active' }));
  const noGid = await capture(client.findAddedGid('deadbeefdeadbeef'));
  assert.equal(noGid.error?.message, 'errBadRpcResponse', 'a result without a gid is not evidence of absence');

  // 11. findAddedGids(): a row that does not echo the gid proves nothing and must
  //     not be counted as landed.
  installFetch(() => resultResponse([[{ gid: 'g1', status: 'active' }], [{}], { code: 1, message: 'GID not found' }]));
  const probed = await client.findAddedGids(['g1', 'g2', 'g3']);
  assert.deepEqual([...probed], ['g1'], 'only a row that echoes its gid counts as landed');
}

{
  // The batch path names one gid per link, and a lost multicall is reconciled
  // with a single probe instead of being reported as a flat failure.
  const client = new Aria2RPC(RPC_URL, '', 500);
  const chosen = [];
  installFetch((entry) => {
    const body = entry.body;
    if (body.method === 'system.multicall') {
      const batch = body.params[0];
      if (batch.every((c) => c.methodName === 'aria2.addUri')) {
        for (const call of batch) chosen.push(call.params[1].gid);
        return new Promise((_, reject) => {
          entry.init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      // The probe: the first link landed, the second did not.
      return resultResponse(batch.map((c, i) => (i === 0
        ? [{ gid: c.params[0], status: 'active' }]
        : { code: 1, message: 'GID not found' })));
    }
    return resultResponse('OK');
  });
  const batch = await client.addUriList(['https://a/1', 'https://a/2']);
  assert.equal(chosen.length, 2, 'every sub-call carries a client-chosen gid');
  assert.equal(new Set(chosen).size, 2, 'the gids are distinct per link');
  assert.deepEqual(batch.gids, [chosen[0]], 'the link the probe found is reported as added');
  assert.deepEqual(batch.failures.map((f) => f.uri), ['https://a/2'],
    'the link that really did not land is the only one kept in the box');
  assert.notEqual(batch.failures[0].error, 'errUnknown',
    'a link the probe proves never landed reports the timeout that lost it, not "Unknown error"');
}

{
  // A probe that cannot answer must not replace the original timeout with its own
  // error. The situation that produced the timeout (an unresponsive daemon)
  // usually makes the probe fail too, and surfacing the probe's transport error
  // ("Cannot connect to Aria2 RPC URL") hides what actually happened to the add.
  const client = new Aria2RPC(RPC_URL, '', 500);
  let probeCount = 0;
  installFetch((entry) => {
    const body = entry.body;
    if (body.method === 'system.multicall') {
      const batch = body.params[0];
      if (batch.every((c) => c.methodName === 'aria2.addUri')) {
        return new Promise((_, reject) => {
          entry.init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      // The probe itself fails.
      probeCount++;
      return new Promise((_, reject) => {
        entry.init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    }
    return resultResponse('OK');
  });
  const unknownBatch = await capture(client.addUriList(['https://a/1', 'https://a/2']));
  assert.equal(probeCount, 1, 'the batch add still probes once');
  assert.equal(unknownBatch.error?.message, 'errTimeout',
    'an unanswerable probe keeps the add\'s own timeout instead of reporting the probe\'s failure');
}

{
  // A batch whose connection was dropped is reconciled exactly like a lost
  // timeout, and a refused batch is still not probed.
  const client = new Aria2RPC(RPC_URL, '', 500);
  const chosen = [];
  installFetch((entry) => {
    const body = entry.body;
    if (body.method !== 'system.multicall') return resultResponse('OK');
    const batch = body.params[0];
    if (batch.every((c) => c.methodName === 'aria2.addUri')) {
      for (const call of batch) chosen.push(call.params[1].gid);
      throw new TypeError('Failed to fetch');
    }
    return resultResponse(batch.map((c) => [{ gid: c.params[0], status: 'active' }]));
  });
  const recovered = await client.addUriList(['https://a/1', 'https://a/2']);
  assert.deepEqual(recovered.gids, chosen, 'both links of a dropped batch are recovered from the probe');
  installFetch(() => jsonResponse({ jsonrpc: '2.0', id: '1', error: { code: 28, message: 'Bad option' } }));
  const refusedBatch = await capture(client.addUriList(['https://a/1', 'https://a/2']));
  assert.equal(refusedBatch.error?.message, 'Bad option', 'a refused batch reports aria2\'s own message');
  assert.equal(captured.length, 1, 'a refused batch is not reconciled');
}

{
  // A torrent upload is reconciled the same way.
  const client = new Aria2RPC(RPC_URL, '', 500);
  installFetch((entry) => {
    const body = entry.body;
    if (body.method === 'aria2.addTorrent') {
      const chosen = body.params[2]?.gid;
      return new Promise((_, reject) => {
        entry.init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    }
    return resultResponse({ gid: body.params[0], status: 'active' });
  });
  const torrentGid = await client.addTorrent('BASE64', [], {});
  assert.match(torrentGid, /^[0-9a-f]{16}$/, 'a timed-out torrent upload whose task exists resolves with that gid');
  const torrentParams = captured.find((c) => c.body.method === 'aria2.addTorrent').body.params;
  assert.equal(torrentParams[2].gid, torrentGid, 'the torrent add also carries the gid it is reconciled against');
}

{
  // Missing stat.numWaiting must not assume 0 waiting tasks and collapse to single-window mode.
  const client = new Aria2RPC(RPC_URL, '', 1000);
  installFetch((entry) => {
    const calls = entry.body.params[0];
    return resultResponse(calls.map((c) => {
      if (c.methodName === 'aria2.getGlobalStat') return [{}];
      return [[]];
    }));
  });
  await client.fetchDashboard(20, 20);
  await client.fetchDashboard(20, 20);
  assert.equal(captured[1].body.params[0].length, 5,
    'missing numWaiting keeps dual-window mode on the next poll');
}

{
  // An externally aborted addUri must not waste a follow-up tellStatus probe.
  const client = new Aria2RPC(RPC_URL, '', 1000);
  const ac = new AbortController();
  installFetch((entry) => new Promise((_, reject) => {
    entry.init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    queueMicrotask(() => ac.abort());
  }));
  await assert.rejects(client.addUri('https://example.com/a.bin', {}, ac.signal), { name: 'AbortError' });
  assert.equal(captured.length, 1, 'external abort does not issue a reconciliation tellStatus probe');
}
{
  // Global option read/write for the speed-limit toggle.
  const client = new Aria2RPC(RPC_URL, 'tok', 1000);
  installFetch((entry) => {
    if (entry.body.method === 'aria2.getGlobalOption') {
      return resultResponse({ 'max-overall-download-limit': '0', 'max-overall-upload-limit': '0' });
    }
    return resultResponse('OK');
  });
  const opts = await client.getGlobalOption();
  assert.equal(opts['max-overall-download-limit'], '0', 'getGlobalOption returns the daemon option map');
  assert.deepEqual(captured[0].body.params, ['token:tok'], 'getGlobalOption sends the secret token');
  const res = await client.changeGlobalOption({
    'max-overall-download-limit': '2M',
    'max-overall-upload-limit': '512K'
  });
  assert.equal(res, 'OK', 'changeGlobalOption resolves with Aria2 OK');
  assert.deepEqual(captured[1].body.params, [
    'token:tok',
    { 'max-overall-download-limit': '2M', 'max-overall-upload-limit': '512K' }
  ], 'changeGlobalOption forwards token and option map');
}
{
  // Batch live-task listing, option read/write, status polling, and batch unpause.
  const client = new Aria2RPC(RPC_URL, 'tok', 1000);
  let liveTaskRequests = 0;
  let statusKeysRequested = null;
  installFetch((entry) => {
    if (entry.body.method === 'system.multicall') {
      const calls = entry.body.params[0];
      const first = calls[0]?.methodName;
      if (first === 'aria2.tellActive') {
        liveTaskRequests++;
        return resultResponse([
          [[
            { gid: 'g-active', status: 'active' },
            { gid: 'g-overlap', status: 'active' }
          ]],
          [[
            { gid: 'g-overlap', status: 'waiting' },
            { gid: 'g-paused', status: 'paused' }
          ]]
        ]);
      }
      if (first === 'aria2.getOption') {
        return resultResponse([
          [{ 'all-proxy': 'http://127.0.0.1:7890' }],
          { code: 1, message: 'Not found' }
        ]);
      }
      if (first === 'aria2.changeOption') {
        return resultResponse([
          ['OK'],
          { code: 1, message: 'Cannot change option' }
        ]);
      }
      if (first === 'aria2.tellStatus') {
        statusKeysRequested = calls[0]?.params?.[2];
        return resultResponse([
          [{ status: 'paused' }],
          [{ status: 'active' }]
        ]);
      }
      if (first === 'aria2.unpause') {
        return resultResponse([['g-active']]);
      }
    }
    return resultResponse('OK');
  });

  const live = await client.listAllLiveTasks();
  assert.equal(liveTaskRequests, 1, 'listAllLiveTasks fetches active + first waiting page in a single multicall');
  assert.deepEqual(live, {
    rows: [
      { gid: 'g-active', status: 'active' },
      { gid: 'g-overlap', status: 'active' },
      { gid: 'g-paused', status: 'paused' }
    ],
    truncated: false
  }, 'listAllLiveTasks merges tellActive + tellWaiting and deduplicates overlapping gids');

  const opts = await client.getOptions(['g-active', 'g-paused']);
  assert.equal(opts.size, 1, 'getOptions keeps valid option maps and ignores per-item errors');
  assert.equal(opts.get('g-active')['all-proxy'], 'http://127.0.0.1:7890');

  const changed = await client.changeOptions(['g-active', 'g-paused'], { 'all-proxy': 'http://127.0.0.1:8080' });
  assert.deepEqual(changed, {
    updated: 1,
    failed: 1,
    unconfirmed: false,
    affectedGids: ['g-active']
  }, 'changeOptions counts succeeded vs refused calls accurately');

  const statuses = await client.getStatuses(['g-active', 'g-overlap']);
  assert.deepEqual(statusKeysRequested, ['status'], 'getStatuses requests only the status key');
  assert.equal(statuses.get('g-active'), 'paused');
  assert.equal(statuses.get('g-overlap'), 'active');

  const unpaused = await client.unpauseMany(['g-active']);
  assert.deepEqual(unpaused, { resumed: 1, failed: 0 }, 'unpauseMany counts resumed tasks');

  // Network error on changeOptions marks unconfirmed and includes batch in affectedGids for resume repair.
  installFetch(() => Promise.reject(new TypeError('Failed to fetch')));
  const lost = await client.changeOptions(['g1', 'g2'], { 'all-proxy': '' });
  assert.deepEqual(lost, {
    updated: 0,
    failed: 0,
    unconfirmed: true,
    affectedGids: ['g1', 'g2']
  }, 'dropped changeOptions batch marks unconfirmed and preserves affectedGids');

  // Aborting unpauseMany / removeResults mid-way counts all unattempted items as failed.
  const ac = new AbortController();
  let batchSeen = 0;
  installFetch(() => {
    batchSeen++;
    ac.abort();
    return resultResponse([['g1']]);
  });
  const partialUnpause = await client.unpauseMany(['g1', 'g2', 'g3'], { batchSize: 1, signal: ac.signal });
  assert.deepEqual(partialUnpause, { resumed: 1, failed: 2 },
    'unpauseMany counts unattempted items as failed when aborted mid-way');
  assert.equal(batchSeen, 1, 'unpauseMany stops issuing batches after abort');

  const ac2 = new AbortController();
  installFetch(() => {
    ac2.abort();
    return resultResponse([['OK']]);
  });
  const partialRemove = await client.removeResults(['r1', 'r2', 'r3'], { batchSize: 1, signal: ac2.signal });
  assert.deepEqual(partialRemove, { removed: 1, failed: 2 },
    'removeResults counts unattempted items as failed when aborted mid-way');
}
uninstallFetch();
assert.equal(globalThis.fetch, realFetch, 'the global fetch is restored when the suite finishes');

console.log('ALL TESTS PASSED: rpc (JSON-RPC request shape and ids, positional token handling incl. no token: leak for an empty secret, five-call multicall payload with shared task field list and both waiting windows merged in queue order, result shaping and missing-stat degradation, per-call and envelope error surfacing, bad/non-JSON/truncated responses, HTTP 401 vs proxy error detail, timeouts that fire and constructor clamping, external abort before and during a request, URL credentials to a Basic header (percent-encoded and UTF-8, and a missing btoa), invalid endpoint rejection before any fetch, dashboard page-size clamping, independent multi-link add as one addUri per link with each refused link reason preserved, batched on-demand file-detail lookup with per-call fault tolerance, batched bulk removal that reports what was really cleared (a batch whose reply never arrived is not counted), paged listing of every stopped record, a fractional page size falling back instead of asking for 0 rows, the remaining task-level method parameter shapes, and the reconciled add paths — a lost reply resolved by probing the chosen gid, a lost reply aria2 confirms never landed reported as a failure, an unanswerable probe that invents nothing, a refusal that is never probed, the batch path naming one gid per link and reconciling a lost multicall with a single probe, a link the probe proves never landed reporting the timeout that lost it rather than \"Unknown error\", an unanswerable probe keeping the add\u2019s own timeout instead of the probe\u2019s failure, a torrent upload reconciled the same way, and every ambiguous add outcome — a dropped connection, a garbled body, a non-gid result — being probed rather than reported as a failure while a refusal and a 401 are never probed)');
