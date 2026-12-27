/**
 * Behavioural tests for src/lib/ext.js — the pure helper layer shared by the
 * background worker, the popup and the options page.
 *
 * Plain script, top-level asserts, one PASSED line: no runner, no dependencies,
 * `node tests/ext.test.mjs` is the whole harness. Every assertion carries a
 * message that names the behaviour, so a failure reads as a bug report instead
 * of a line number.
 *
 * The module is imported with no browser globals installed, so `ext` is
 * `undefined`. That is deliberate: every helper tested here is pure and must
 * stay usable (and testable) outside a browser. The three wrappers that *do*
 * touch `ext` (readConfig / saveConfig / hasCookiePermission) are covered at the
 * bottom against a second module instance with a fake `chrome` global.
 */
import assert from 'node:assert/strict';
import {
  ext,
  DEFAULT_CONFIG,
  extractFilename,
  parseHttpUrl,
  isHttpUrl,
  parseSupportedUrl,
  isSupportedDownloadUrl,
  normalizeDownloadUrl,
  parseExcludedDomains,
  isHostExcluded,
  validateProxy,
  getSafeProxy,
  validateSpeedLimit,
  getSafeSpeedLimit,
  parseSpeedLimitBytes,
  isSpeedLimitActive,
  clampPollInterval,
  clampMinSizeMB,
  isValidMinSize,
  isValidPollInterval,
  proxyIdentity,
  normalizeConfig,
  applyStorageChanges,
  sanitizeHeaderValue,
  getErrorMessage,
  hasConfigChanges,
  readConfig
} from '../src/lib/ext.js';
import { t } from '../src/lib/i18n.js';

assert.equal(ext, undefined, 'the suite runs without a browser global, so `ext` must be undefined here');

// ---------------------------------------------------------------- URL parsing
// `parseHttpUrl` gates everything the extension will fetch itself (the RPC
// endpoint, the referer it forwards) and `parseSupportedUrl` gates everything it
// hands to aria2. Both must reject far more than they accept: a javascript: or
// data: URL that slips through becomes either an SSRF or a script injection.
const HTTP_URLS = [
  'http://example.com/file.zip',
  'https://example.com/file.zip',
  'HTTPS://EXAMPLE.COM/a.bin',
  'http://127.0.0.1:6800/jsonrpc',
  'https://user:pass@example.com:8443/f.zip',
  'http://example.com'
];
for (const url of HTTP_URLS) {
  assert.equal(isHttpUrl(url), true, `isHttpUrl accepts ${url}`);
  assert.equal(parseHttpUrl(url) !== null, true, `parseHttpUrl returns a URL object for ${url}`);
}
const NOT_HTTP_URLS = [
  'ftp://example.com/f.zip',
  'magnet:?xt=urn:btih:abcdef',
  'javascript:alert(document.cookie)',
  'data:text/html,<script>x</script>',
  'file:///etc/passwd',
  'chrome://settings',
  'about:blank',
  'ws://example.com/socket',
  'blob:http://example.com/1234'
];
for (const url of NOT_HTTP_URLS) {
  assert.equal(parseHttpUrl(url), null, `parseHttpUrl rejects ${url}`);
  assert.equal(isHttpUrl(url), false, `isHttpUrl rejects ${url}`);
}
// A scheme with no host cannot be fetched. The WHATWG parser already throws for
// "http://" and for an empty host of a special scheme, and the guard in ext.js
// has to turn that throw into `null` rather than letting it escape.
assert.equal(parseHttpUrl('http://'), null, 'a scheme with no authority is not an HTTP URL');
assert.equal(parseHttpUrl('http://@/path'), null, 'a URL the parser itself rejects is reported as invalid, not thrown');
assert.equal(parseHttpUrl('http://:8080/path'), null, 'a port with no host is not an HTTP URL');

// The same URLs are checked by the download gate, which additionally allows ftp
// and magnet — the two protocols aria2 can actually download.
for (const url of ['http://example.com/f', 'https://example.com/f', 'ftp://example.com/f', 'magnet:?xt=urn:btih:abcdef&dn=name']) {
  assert.equal(isSupportedDownloadUrl(url), true, `isSupportedDownloadUrl accepts ${url}`);
  assert.equal(parseSupportedUrl(url) !== null, true, `parseSupportedUrl returns a URL object for ${url}`);
}
for (const url of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'chrome://settings', 'about:blank', 'ws://example.com/']) {
  assert.equal(parseSupportedUrl(url), null, `parseSupportedUrl rejects the non-download scheme in ${url}`);
  assert.equal(isSupportedDownloadUrl(url), false, `isSupportedDownloadUrl rejects ${url}`);
}
// A magnet without a query string carries no infohash at all, so aria2 would
// reject it (or download nothing) — it must not reach the queue.
assert.equal(parseSupportedUrl('magnet:'), null, 'a magnet with no query string is rejected');
assert.equal(parseSupportedUrl('magnet:?'), null, 'a magnet with an empty query string is rejected');
assert.equal(parseSupportedUrl('magnet:?xt=urn:btih:abcdef').searchParams.get('xt'), 'urn:btih:abcdef', 'a magnet with a real query string keeps its parameters');
// `ftp:` also needs a host; the parser throws when there is none, which must
// surface as "unsupported" rather than as an exception.
assert.equal(parseSupportedUrl('ftp://@/path'), null, 'an ftp URL the parser rejects is unsupported, not thrown');

// Control characters are the classic way to smuggle a second value past a check
// (header/option injection, or a "URL" that the consumer re-parses differently).
// The check runs after trim(), so the cases that must be rejected are the ones
// that survive trimming: anything *inside* the string, plus a NUL at either end
// (NUL is not whitespace, so trim() leaves it in place).
for (const bad of ['http://exa\r\nmple.com/f.zip', 'https://example.com/f\rzip', 'https://example.com/f\nzip', 'https://example.com/f\0zip', '\0http://example.com/f', 'http://example.com/f\0', 'http://ex\rample.com/f', 'http://example.com/\nf']) {
  assert.equal(parseHttpUrl(bad), null, `parseHttpUrl rejects a control character in ${JSON.stringify(bad)}`);
  assert.equal(parseSupportedUrl(bad), null, `parseSupportedUrl rejects a control character in ${JSON.stringify(bad)}`);
  assert.equal(isSupportedDownloadUrl(bad), false, `isSupportedDownloadUrl rejects a control character in ${JSON.stringify(bad)}`);
}
// Surrounding CR/LF is trimmed away rather than rejected: a URL pasted from a
// terminal or from a text file carries one, and the trimmed value is clean. The
// property that matters downstream is that *no* control character can reach the
// parsed result — that is what would forge a header or an aria2 option.
assert.equal(parseHttpUrl('\r\nhttp://example.com/f.zip\n').href, 'http://example.com/f.zip', 'surrounding CR/LF is trimmed off before parsing');
for (const controlFree of ['\r\nhttp://example.com/f.zip\n', '  https://example.com/f  ', 'magnet:?xt=urn:btih:abcdef\n']) {
  const parsed = parseSupportedUrl(controlFree);
  assert.ok(parsed, `a URL that only carried surrounding whitespace still parses (${JSON.stringify(controlFree)})`);
  assert.equal(/[\r\n\0]/.test(parsed.href), false, `the parsed URL carries no control character (${JSON.stringify(controlFree)})`);
}

// Empty, blank and non-string input: every call site passes values straight out
// of storage or the DOM, where "undefined" and "42" really do happen.
for (const bad of ['', '   ', '\t\n', null, undefined, 42, 0, true, {}, [], ['http://example.com/f']]) {
  assert.equal(parseHttpUrl(bad), null, `parseHttpUrl rejects non-URL input ${JSON.stringify(bad)}`);
  assert.equal(parseSupportedUrl(bad), null, `parseSupportedUrl rejects non-URL input ${JSON.stringify(bad)}`);
  assert.equal(isHttpUrl(bad), false, `isHttpUrl rejects non-URL input ${JSON.stringify(bad)}`);
  assert.equal(isSupportedDownloadUrl(bad), false, `isSupportedDownloadUrl rejects non-URL input ${JSON.stringify(bad)}`);
}
// A String *object* is not a string: `typeof` is what the guards use, and the
// distinction matters because the value came from JSON/storage, not from a literal.
assert.equal(parseHttpUrl(new String('http://example.com/f')), null, 'a boxed String is not accepted as a URL');

// Surrounding whitespace is trimmed (clipboard/newline noise), the URL itself is
// normalised by the parser rather than by hand.
const trimmed = parseHttpUrl('  https://example.com/f.zip  ');
assert.equal(trimmed?.href, 'https://example.com/f.zip', 'surrounding whitespace is trimmed before parsing');
assert.equal(parseSupportedUrl(' magnet:?xt=urn:btih:abcdef ').href, 'magnet:?xt=urn:btih:abcdef', 'a magnet link is trimmed before parsing');

// Credentials embedded in the RPC URL are legal (README documents them) and must
// still parse; rpc.js is what turns them into an Authorization header.
const withCreds = parseHttpUrl('http://user:pw@example.com:8080/f.zip');
assert.ok(withCreds, 'a URL with embedded credentials still parses');
assert.equal(withCreds.username, 'user', 'the username is exposed to the caller');
assert.equal(withCreds.password, 'pw', 'the password is exposed to the caller');
assert.equal(withCreds.hostname, 'example.com', 'the hostname excludes the credentials');
assert.equal(withCreds.port, '8080', 'the port survives credential parsing');
assert.equal(withCreds.origin, 'http://example.com:8080', 'the origin strips the credentials so it is safe to compare');

// ------------------------------------------------------------- extractFilename
// Chrome hands a full filesystem path in DownloadItem.filename (both separators,
// depending on the OS) and the result is fed back to aria2 as `out`. A name that
// still contains a separator, a control character or surrounding whitespace
// would split or forge an aria2 option value.
assert.equal(extractFilename('/home/u/Downloads/ubuntu.iso'), 'ubuntu.iso', 'POSIX path yields the last segment');
assert.equal(extractFilename('C:\\Users\\u\\Downloads\\file.txt'), 'file.txt', 'Windows path yields the last segment');
assert.equal(extractFilename('C:/Users/u/Downloads/file.txt'), 'file.txt', 'mixed separators are handled in one path');
assert.equal(extractFilename('file.txt'), 'file.txt', 'a bare name is returned unchanged');
assert.equal(extractFilename('sub/dir/file.tar.gz'), 'file.tar.gz', 'only the last extension group belongs to the name');
// A trailing separator is never the file name. Known sharp edge: the last *real*
// segment is returned, so `extractFilename('/downloads/')` is 'downloads' — a
// directory name. Callers that must reject a directory check the raw value first
// (popup.js does exactly that before using the result as a task title).
assert.equal(extractFilename('/home/u/Downloads/dir/'), 'dir', 'a trailing separator does not become the name');
assert.equal(extractFilename('/home/u/Downloads/dir///'), 'dir', 'repeated trailing separators are ignored');
assert.equal(extractFilename('C:\\Users\\u\\Downloads\\'), 'Downloads', 'a trailing Windows separator does not become the name');
// `.` and `..` are path segments, not names.
assert.equal(extractFilename('/home/u/Documents/.'), '', 'a trailing "." is not a file name');
assert.equal(extractFilename('/home/u/Documents/..'), '', 'a trailing ".." is not a file name');
assert.equal(extractFilename('.'), '', 'a bare "." is not a file name');
assert.equal(extractFilename('..'), '', 'a bare ".." is not a file name');
// Degenerate input: nothing to return, and never the string 'undefined'.
for (const bad of ['', '   ', '/', '///', '\\', null, undefined, 42, {}, []]) {
  assert.equal(extractFilename(bad), '', `extractFilename returns "" for ${JSON.stringify(bad)}`);
}
// Control characters would end the aria2 option value early or corrupt the RPC
// payload; they are stripped, not escaped.
assert.equal(extractFilename('file\r\n.zip'), 'file.zip', 'CR/LF are stripped from the name');
assert.equal(extractFilename('fi\0le.zip'), 'file.zip', 'a NUL byte is stripped from the name');
assert.equal(extractFilename('/tmp/a\rb.zip'), 'ab.zip', 'a CR inside the name is stripped, not turned into a separator');
// Whitespace around the name is not part of it (a Windows-style path may carry it).
assert.equal(extractFilename(' file.zip '), 'file.zip', 'surrounding whitespace is trimmed');
assert.equal(extractFilename('/tmp/ file.zip '), 'file.zip', 'whitespace around the last segment is trimmed');
assert.equal(extractFilename('/tmp/two words.zip'), 'two words.zip', 'inner spaces stay: they are legal in a file name');

// -------------------------------------------------- excluded domains (textarea)
// The textarea is free text typed by the user. Every accepted rule must end up as
// a bare lowercase hostname, because that is what it is compared against
// (URL.hostname, already lowercased and punycoded by the browser).
const RULE_TEXT = [
  'Example.COM',                        // case is normalised
  'example.com.',                       // a trailing dot is the same host
  '*.wild.com',                         // the wildcard marker is not part of the host
  '*.*.deepwild.com',                   // repeated wildcards collapse too
  'Port.com:8080',                      // a port is not part of the host
  '[::1]',                              // bracketed IPv6 literal
  '[::1]:6800',                         // ... with a port
  'https://Full.example/path?q=1#frag', // full URL form
  'http://user:pw@creds.example/x',     // userinfo goes away with the scheme
  'trail.example # note',               // trailing "#" comment
  'trail2.example // note',             // trailing "//" comment
  '# a whole comment line',
  '// another whole comment line',
  '   spaced.example   ',               // surrounding whitespace
  'localhost',                          // single-label host
  '例え.com',                            // IDN -> punycode, as the browser reports it
  '',                                   // blank lines are not rules
  'bad rule.example'                    // a rule with a space inside is dropped
].join('\n');
const rules = parseExcludedDomains(RULE_TEXT);
assert.ok(rules instanceof Set, 'parseExcludedDomains returns a Set, not an array of lines');
assert.deepEqual([...rules].sort(), [
  '[::1]',
  'creds.example',
  'deepwild.com',
  'example.com',
  'full.example',
  'localhost',
  'port.com',
  'spaced.example',
  'trail.example',
  'trail2.example',
  'wild.com',
  'xn--r8jz45g.com'
].sort(), 'every accepted rule form normalises to a bare hostname');
// Structural guarantees for every rule, so a future normalisation step cannot
// silently start storing '\n', '*.' or 'host:port'.
for (const rule of rules) {
  assert.equal(rule, rule.toLowerCase(), `a stored rule is lowercase (${rule})`);
  assert.equal(/[#*/?@\s]/.test(rule), false, `a stored rule has no comment, wildcard, path or userinfo (${rule})`);
  if (!rule.startsWith('[')) assert.equal(rule.includes(':'), false, `a stored rule has no port (${rule})`);
  else assert.equal(rule.endsWith(']'), true, `a bracketed IPv6 rule keeps its brackets (${rule})`);
}
// Degenerate input must yield an empty set, never a rule that matches everything.
for (const bad of ['', '   \n\n  ', '# only a comment', '// only a comment', null, undefined, 42, {}]) {
  assert.equal(parseExcludedDomains(bad).size, 0, `no rule is produced from ${JSON.stringify(bad)}`);
}
assert.equal(parseExcludedDomains().size, 0, 'the default argument is an empty rule set');
// Two spellings of the same host must not double up (the Set is the dedupe).
assert.equal(parseExcludedDomains('Example.com\n*.example.com\nexample.com.\nhttps://example.com/x').size, 1, 'all spellings of one host collapse to a single rule');
// A hostname never begins with `*` or `.`, so a leading run of them is pure
// decoration and is stripped: `*example.com` and `**.example.com` both mean
// "example.com and its subdomains", exactly like `*.example.com`.
assert.deepEqual([...parseExcludedDomains('*example.com')], ['example.com'],
  'a leading wildcard without a dot still names the domain');
// A wildcard anywhere ELSE has no faithful hostname equivalent and is dropped
// rather than "repaired": stripping the `*` from "a.*.com" would yield "a.com"
// and start excluding a host the user never named, which is a worse failure than
// ignoring a rule that can never match anyway (isHostExcluded() compares bare
// labels, so it never would).
for (const input of ['example.com*', 'a.*.com']) {
  assert.deepEqual([...parseExcludedDomains(input)], [], `${input} is dropped, not silently widened to a real domain`);
}
// The forms that DO have a meaning keep working.
assert.deepEqual([...parseExcludedDomains('*.example.com')], ['example.com'],
  'a leading wildcard means "this domain and its subdomains"');
assert.deepEqual([...parseExcludedDomains('**.example.com')], ['example.com'],
  'repeated leading wildcards collapse');
assert.deepEqual([...parseExcludedDomains('*.*.wild.com')], ['wild.com'],
  'a leading wildcard chain still names one domain');
// A list pasted with commas or semicolons is the most common way to enter several
// hosts at once. It used to become one rule containing a comma, which matches
// nothing at all — a silent no-op for the whole list.
for (const input of ['a.com,b.com', 'a.com;b.com', 'a.com, b.com; c.com', 'https://a.com,https://b.com', 'a.com:8080, b.com']) {
  const set = parseExcludedDomains(input);
  assert.ok(set.size >= 2, `${JSON.stringify(input)} splits into separate rules`);
  for (const host of set) {
    assert.equal(/[,;]/.test(host), false, `a split rule contains no separator (${host})`);
    assert.equal(isHostExcluded(set, host), true, `the split rule ${host} matches itself`);
  }
}
assert.deepEqual([...parseExcludedDomains('a.com,b.com')].sort(), ['a.com', 'b.com'],
  'a comma-separated list excludes every host it names');

// A comment is dropped WHOLE, before the comma/semicolon split. Splitting first
// turned the tail of a prose comment into a live rule: `# Blocked: a.com, b.com`
// added `b.com`, so a host the user never named stopped being intercepted — and
// nothing in the UI showed it, because the textarea still read like a comment.
assert.deepEqual([...parseExcludedDomains('# Blocked: a.com, b.com')], [],
  'a comma inside a whole-line comment does not create a rule');
assert.deepEqual([...parseExcludedDomains('// note: x.com, y.com')], [],
  'a "//" comment with commas creates no rule either');
assert.deepEqual([...parseExcludedDomains('localhost\n127.0.0.1\n# internal: nas.local, printer.local')].sort(),
  ['127.0.0.1', 'localhost'],
  'a trailing comment line does not add the hosts it mentions');
assert.deepEqual([...parseExcludedDomains('# note\nreal.com, # tail note')].sort(), ['real.com'],
  'a real rule on its own line still splits, and its trailing comment is stripped');
// A *trailing* comment is stripped BEFORE the comma/semicolon split, not after.
// Stripping afterwards turned the tail of the comment into a live rule: the line
// reads as one host plus a note, yet `b.com` was added and silently stopped being
// intercepted.
assert.deepEqual([...parseExcludedDomains('example.com # work, b.com')], ['example.com'],
  'a comma inside a trailing comment creates no rule');
assert.deepEqual([...parseExcludedDomains('example.com // note; other.com')], ['example.com'],
  'a semicolon inside a "//" trailing comment creates no rule either');
assert.deepEqual([...parseExcludedDomains('a.com ; # tail, c.com')], ['a.com'],
  'the rule before the comment survives, and nothing inside the comment becomes a rule');

// A comma inside a URL's own path or query is content, not a separator. Splitting
// it produced a live rule out of the tail, so a host the user never named silently
// stopped being intercepted — the same defect the comment strip above fixes,
// reached through a different door.
assert.deepEqual([...parseExcludedDomains('https://tracker.example/report?ids=a,b.example.com')],
  ['tracker.example'],
  'a comma inside a URL query adds no rule for the text after it');
assert.deepEqual([...parseExcludedDomains('https://a.com/x?y=1,2')], ['a.com'],
  'a comma in a URL query does not become a numeric "host" rule');
assert.deepEqual([...parseExcludedDomains('https://a.com/x,y')], ['a.com'],
  'a comma in a URL path does not split the line either');
// ...while a comma between two plain hosts or two bare URLs is still a separator.
assert.deepEqual([...parseExcludedDomains('a.com,b.com')], ['a.com', 'b.com'],
  'a comma between two bare hosts is still a separator');
assert.deepEqual([...parseExcludedDomains('https://a.com,https://b.com')], ['a.com', 'b.com'],
  'a comma between two scheme-only URLs is still a separator');
// The stop must be evaluated per segment, not only on the first one: a URL that
// comes *after* a bare host still owns every comma behind it. With the old
// first-segment-only guard the query tail became a live rule, so a host the user
// never wrote silently stopped being intercepted.
assert.deepEqual([...parseExcludedDomains('a.com, https://t.example/r?ids=a,b.example.net')].sort(),
  ['a.com', 't.example'],
  'a URL after a bare host keeps its own query tail out of the rule set');
assert.deepEqual([...parseExcludedDomains('https://t.example/r?ids=a,b.example.net, c.com')],
  ['t.example'],
  'everything behind an absolute URL with a path belongs to that URL');

// A rule that can never match a hostname is worse than no rule: the user believes
// the host is excluded while every download from it is still intercepted. Each of
// these used to be stored verbatim (or cut down to a meaningless fragment).
assert.deepEqual([...parseExcludedDomains('h%41st.com')], ['hast.com'],
  'a percent-encoded host is stored decoded, which is what URL.hostname reports');
assert.deepEqual([...parseExcludedDomains('user@evil.com')], ['evil.com'],
  'a pasted userinfo is dropped and the host behind it becomes the rule');
assert.deepEqual([...parseExcludedDomains('user:pw@host.example')], ['host.example'],
  'a pasted user:password@host is not cut at its first colon into the rule "user"');
assert.deepEqual([...parseExcludedDomains('http:example.com')], ['example.com'],
  'a special scheme spelled without // still parses as an absolute URL');
assert.deepEqual([...parseExcludedDomains('a.com\u0001b.com')], [],
  'a rule containing a control character is dropped rather than kept as a silent no-op');
assert.deepEqual([...parseExcludedDomains('a.com:8080')], ['a.com'],
  'a host:port pair still reduces to the host');
// An opaque scheme has no host, and nothing inside it may become a rule:
// `data:user@evil.com` must not contribute `evil.com` (a host the user never
// named), and a magnet's parameters are not domains either.
for (const input of ['data:user@evil.com', 'data:text/html,x', 'magnet:?xt=urn:btih:abc',
  'javascript:alert(1)', 'blob:https://a.com/uuid']) {
  assert.deepEqual([...parseExcludedDomains(input)], [],
    `${input} contributes no rule at all`);
}
// ...and the same line cannot leak its tail either: a URL with a path owns every
// comma behind it, with or without the `//`.
assert.deepEqual([...parseExcludedDomains('data:text/html,x,y.example.com')], [],
  'the tail of an opaque-scheme URL does not become a rule');
assert.deepEqual([...parseExcludedDomains('http:a.com/p?ids=1,b.example.net')], ['a.com'],
  'a scheme spelled without // also owns the rest of the line');
// A query or fragment makes everything after it content; a bare path only
// swallows what cannot be a rule of its own. So a real host written after a
// URL-with-a-path still counts, while the path's own tail does not.
assert.deepEqual([...parseExcludedDomains('a.com, https://b.com/x, c.com')], ['a.com', 'b.com', 'c.com'],
  'a host after a URL with a path is still a rule');
assert.deepEqual([...parseExcludedDomains('https://b.com/x, c.com, d.com')], ['b.com', 'c.com', 'd.com'],
  'and so is everything after it');
assert.deepEqual([...parseExcludedDomains('https://b.com/x,y')], ['b.com'],
  'while a single-label tail is still that URL\'s path');
assert.deepEqual([...parseExcludedDomains('a.com, https://b.com/x?ids=1,c.example.net')], ['a.com', 'b.com'],
  'but a query keeps owning the rest of the line');
// A special scheme spelled without `//` is recognised before the path split, so a
// single missing slash no longer loses the rule.
assert.deepEqual([...parseExcludedDomains('https:/example.com')], ['example.com'],
  'https:/host (one slash) still names the host');
for (const input of ['https:8080', 'https:', 'http:']) {
  assert.deepEqual([...parseExcludedDomains(input)], [],
    `${input} names no host and must not become an invented rule`);
}
// A rule the URL parser would rewrite or reject can never match a hostname.
for (const input of ['010.1.1.1', '0x7f.0.0.1', '1.2.3.4.5', '8080']) {
  assert.deepEqual([...parseExcludedDomains(input)], [],
    `${input} is not a hostname the browser would report, so it is dropped`);
}
// ...and the pinned legitimate forms survive that round trip.
for (const [input, expected] of [
  ['example.com', 'example.com'], ['xn--r8jz45g.com', 'xn--r8jz45g.com'],
  ['my_host.example.com', 'my_host.example.com'], ['[::1]', '[::1]'],
  ['127.0.0.1', '127.0.0.1'], ['a-.com', 'a-.com'], ['a.com.', 'a.com']
]) {
  assert.deepEqual([...parseExcludedDomains(input)], [expected], `${input} still resolves to ${expected}`);
}
// The lines that produced no rule at all are reported to a caller that asks.
{
  const dropped = [];
  parseExcludedDomains('good.example\na.*.com\n# a comment\ndata:text/html,x\n*.wild.example', dropped);
  assert.deepEqual(dropped, ['a.*.com', 'data:text/html,x'],
    'only the lines that yielded no rule are reported; comments and good rules are not');
  const none = [];
  parseExcludedDomains('good.example', none);
  assert.deepEqual(none, [], 'a clean list reports nothing');
}
for (const rule of parseExcludedDomains('h%41st.com\nuser@evil.com\nuser:pw@host.example\nhttp:example.com')) {
  assert.equal(/[#*/?@%\s:]/.test(rule), false, `a stored rule is a plain hostname (${rule})`);
}

// ------------------------------------------------------ excluded host matching
const excl = parseExcludedDomains('example.com\nsub.test.com\n127.0.0.1');
assert.equal(isHostExcluded(excl, 'example.com'), true, 'an excluded host is excluded');
assert.equal(isHostExcluded(excl, 'a.b.example.com'), true, 'a subdomain of an excluded host is excluded');
assert.equal(isHostExcluded(excl, 'EXAMPLE.COM'), true, 'matching is case-insensitive (hostnames arrive either way)');
assert.equal(isHostExcluded(excl, 'example.com.'), true, 'a trailing dot still matches (absolute-form names)');
assert.equal(isHostExcluded(excl, 'sub.test.com'), true, 'a subdomain rule matches itself');
assert.equal(isHostExcluded(excl, 'deep.sub.test.com'), true, 'a subdomain rule matches deeper descendants');
assert.equal(isHostExcluded(excl, '127.0.0.1'), true, 'an IP literal rule matches that literal');
// The three ways a suffix match goes wrong:
assert.equal(isHostExcluded(excl, 'notexample.com'), false, 'a rule never matches a different host that merely ends with it');
assert.equal(isHostExcluded(excl, 'test.com'), false, 'a rule matches its subdomains, never its parent');
assert.equal(isHostExcluded(excl, 'sub.test.com.evil.example'), false, 'a rule never matches a longer host that merely starts with it');
assert.equal(isHostExcluded(excl, '127.0.0.1.evil.example'), false, 'an IP rule does not leak into a hostname that prefixes it');
assert.equal(isHostExcluded(excl, 'example.co'), false, 'a one-letter-shorter TLD is a different host');
// A wildcard rule degrades to the bare host, which then also covers the parent —
// that is the documented "excluded domain or a subdomain of one" semantics.
const wildcard = parseExcludedDomains('*.wild.com');
assert.equal(isHostExcluded(wildcard, 'anything.wild.com'), true, 'a wildcard rule excludes subdomains');
assert.equal(isHostExcluded(wildcard, 'wild.com'), true, 'a wildcard rule also excludes the bare domain');
assert.equal(isHostExcluded(wildcard, 'notwild.com'), false, 'a wildcard rule does not exclude a lookalike');
// An IDN rule must match the punycode hostname the browser actually reports.
const idn = parseExcludedDomains('例え.com');
assert.equal(isHostExcluded(idn, 'xn--r8jz45g.com'), true, 'an IDN rule is stored as punycode so it matches the browser hostname');
assert.equal(isHostExcluded(idn, '例え.com'), false, 'an IDN rule is not compared in its unicode form');
// IPv6 rules are stored with brackets, which is what URL.hostname returns.
const v6 = parseExcludedDomains('[::1]');
assert.equal(isHostExcluded(v6, '[::1]'), true, 'a bracketed IPv6 rule matches the bracketed hostname');
// Degenerate input never throws and never matches.
assert.equal(isHostExcluded(new Set(), 'example.com'), false, 'an empty rule set excludes nothing');
assert.equal(isHostExcluded(null, 'example.com'), false, 'a missing rule set excludes nothing');
assert.equal(isHostExcluded(undefined, 'example.com'), false, 'an undefined rule set excludes nothing');
assert.equal(isHostExcluded(excl, ''), false, 'an empty hostname is never excluded');
assert.equal(isHostExcluded(excl, null), false, 'a non-string hostname is never excluded');
assert.equal(isHostExcluded(excl, 42), false, 'a numeric hostname is never excluded');

// --------------------------------------------------------------------- proxies
// aria2 rewrites http://, https:// and ftp:// proxy prefixes to a plain-HTTP
// proxy and rejects socks for --all-proxy, so the validator must accept the two
// HTTP schemes, reject socks loudly, and never let a path/query/hash or a
// control character through into an RPC option.
for (const [input, expected] of [['', ''], ['   ', ''], ['none', ''], ['NONE', ''], ['direct', ''], [' Direct ', '']]) {
  assert.deepEqual(validateProxy(input), { ok: true, value: '' }, `an unset/direct proxy (${JSON.stringify(input)}) is valid and normalises to ""`);
}
for (const input of ['http://127.0.0.1:7890', 'https://127.0.0.1:7890', '127.0.0.1:7890', 'http://proxy.example:3128', '  http://127.0.0.1:7890  ']) {
  const check = validateProxy(input);
  assert.equal(check.ok, true, `validateProxy accepts ${input}`);
  assert.equal(check.value, input.trim(), `validateProxy returns the trimmed input for ${input}`);
  assert.equal(check.errorKey, undefined, `a valid proxy carries no error key (${input})`);
  assert.equal(getSafeProxy(input), input.trim(), `getSafeProxy returns the normalised proxy for ${input}`);
}
// A missing port is not an error: aria2 fills in the scheme's default port, so
// both the bare host and the bare scheme form stay accepted. A trailing slash is
// likewise the same address (the URL parser adds an empty path all by itself).
assert.deepEqual(validateProxy('proxy.example'), { ok: true, value: 'proxy.example' }, 'a bare host without a port is accepted');
assert.deepEqual(validateProxy('http://proxy.example'), { ok: true, value: 'http://proxy.example' }, 'a host without a port is accepted');
assert.deepEqual(validateProxy('http://127.0.0.1:7890/'), { ok: true, value: 'http://127.0.0.1:7890' }, 'a trailing slash alone is still the same proxy address (and is normalised away)');
// aria2 copies the proxy host byte-for-byte into USR_HOST and hands it to
// getaddrinfo: no IDNA, no case folding, no percent-decoding. A value the URL
// parser accepts but aria2 cannot resolve passes validation, fails the task, and
// the browser copy has already been cancelled — the download is lost. So the
// returned value is rebuilt from the parsed URL, which is already IDNA-encoded,
// lower-cased and port-bearing.
assert.deepEqual(validateProxy('http://例え.com:8080'), { ok: true, value: 'http://xn--r8jz45g.com:8080' },
  'a non-ASCII proxy host is converted to the punycode aria2 can resolve');
assert.deepEqual(validateProxy('http://ＨＯＳＴ.example:1'), { ok: true, value: 'http://host.example:1' },
  'a full-width proxy host is normalised to ASCII');
assert.deepEqual(validateProxy('http://h%41st.com:1'), { ok: true, value: 'http://hast.com:1' },
  'a percent-encoded proxy host is decoded before aria2 sees it');
assert.deepEqual(validateProxy('http://user:pw@例え.com:8080'), { ok: true, value: 'http://user:pw@xn--r8jz45g.com:8080' },
  'userinfo survives the rebuild while the host is normalised');
// The userinfo stays percent-ENCODED. aria2 decodes it itself (`uri::parse` runs
// `util::percentDecode` over username and password, and `uri::construct`
// re-encodes on store), so `p%40ss` reaches the proxy as `p@ss`. Writing the
// decoded bytes back would be worse, not better: the URI grammar ends the
// userinfo at the first `/ ? # [`, so a password containing one of those — only
// expressible as `%2F` etc. — would produce "unrecognized proxy format" and fail
// every download that carries the proxy.
assert.deepEqual(validateProxy('http://user:p%40ss@proxy.example:3128'),
  { ok: true, value: 'http://user:p%40ss@proxy.example:3128' },
  'a percent-encoded @ in the proxy password stays encoded for aria2 to decode');
assert.deepEqual(validateProxy('http://user:p%2Fss@proxy.example:3128'),
  { ok: true, value: 'http://user:p%2Fss@proxy.example:3128' },
  'an encoded / is never written out raw (that would end the userinfo early)');
assert.deepEqual(validateProxy('http://user:p%23ss@proxy.example:3128'),
  { ok: true, value: 'http://user:p%23ss@proxy.example:3128' },
  'an encoded # is never written out raw (the authority would be truncated)');
// `URL` drops a scheme's default port when it serialises, so `https://host:443`
// came back portless and aria2 then used its own default instead of 443 — while
// the same endpoint typed without a scheme kept its port.
assert.deepEqual(validateProxy('https://proxy.example:443'),
  { ok: true, value: 'https://proxy.example:443' },
  'an explicit default port survives the rebuild');
assert.deepEqual(validateProxy('HTTP://Proxy.Example:443'),
  { ok: true, value: 'http://proxy.example:443' },
  'the scheme is lower-cased while an explicit default port is kept');
assert.deepEqual(validateProxy('http://[2001:db8::1]:3128'),
  { ok: true, value: 'http://[2001:db8::1]:3128' },
  'a bracketed IPv6 proxy keeps its brackets and port');
// A scheme typed in capitals is the same scheme; rejecting it would fail a user
// for a cosmetic difference. aria2 compares the prefix byte-wise on its side, so
// whatever this returns must still name the http scheme in a form aria2 accepts.
const upperScheme = validateProxy('HTTP://127.0.0.1:7890');
assert.equal(upperScheme.ok, true, 'an uppercase proxy scheme is accepted, not rejected');
assert.equal(/^http:\/\//i.test(upperScheme.value), true, 'the accepted proxy value still names the http scheme');
for (const input of ['socks5://127.0.0.1:1080', 'socks4://127.0.0.1:1080', 'SOCKS://127.0.0.1:1080', 'socks5h://127.0.0.1:1080']) {
  const check = validateProxy(input);
  assert.equal(check.ok, false, `validateProxy rejects the socks proxy ${input}`);
  assert.equal(check.errorKey, 'errSocksProxyUnsupported', `a socks proxy is rejected with the dedicated message (${input})`);
  assert.equal(getSafeProxy(input), '', `getSafeProxy drops the socks proxy ${input}`);
}
for (const input of [
  'http://127.0.0.1:7890/proxy',      // a path is an aria2 option injection vector
  'http://127.0.0.1:7890?x=1',        // a query string
  'http://127.0.0.1:7890#frag',       // a fragment
  'http://127.0.0.1:99999',           // port out of range
  'http://127.0.0.1:-1',              // negative port
  'http://127.0.0.1:7890 extra',      // inner whitespace
  'http://127.0.0.1:7890\r\nX: 1',    // header injection attempt
  'ftp://127.0.0.1:21',               // not an HTTP proxy scheme
  'http://'                           // no host
]) {
  const check = validateProxy(input);
  const label = JSON.stringify(input);
  assert.equal(check.ok, false, `validateProxy rejects ${label}`);
  assert.equal(check.errorKey === 'errInvalidProxy' || check.errorKey === 'errSocksProxyUnsupported', true, `a rejected proxy carries an error key (${label})`);
  assert.equal(getSafeProxy(input), '', `getSafeProxy returns "" for the invalid proxy ${label}`);
}
// proxyIdentity() answers "is this the same proxy aria2 is already using?" — aria2
// rewrites the scheme to plain http and stores `http://[user:pass@]host[:port]`, so
// the three spellings below are one setting. Re-sending changeOption for a value the
// task already has is at best a wasted round trip and at worst a restart of a running
// download, so the popup must be able to tell them apart.
for (const [a, b] of [
  ['proxy:8080', 'http://proxy:8080'],
  ['http://proxy:8080', 'https://proxy:8080'],
  ['HTTP://Proxy:8080', 'proxy:8080'],
  ['http://user:pw@proxy:8080', 'user:pw@proxy:8080'],
  ['', '   '],
  // aria2 takes the default port from the scheme that was written, so an explicit
  // default is the same setting as an omitted one...
  ['http://proxy', 'http://proxy:80'],
  ['https://proxy:443', 'http://proxy:443'],
  // ...and it percent-decodes the userinfo before re-encoding it, so two
  // spellings of one credential are one setting.
  ['http://u:p!ss@proxy:1', 'http://u:p%21ss@proxy:1'],
  ['http://u:a&b@proxy:1', 'http://u:a%26b@proxy:1'],
  ['http://u:p+ss@proxy:1', 'http://u:p%2Bss@proxy:1']
]) {
  assert.equal(proxyIdentity(a), proxyIdentity(b), `${JSON.stringify(a)} and ${JSON.stringify(b)} are the same aria2 proxy setting`);
}
assert.notEqual(proxyIdentity('proxy:8080'), proxyIdentity('proxy:8081'), 'a different port is a different proxy');
assert.notEqual(proxyIdentity('proxy:8080'), proxyIdentity('other:8080'), 'a different host is a different proxy');
// `https://proxy` dials 443 and `http://proxy` dials 80: skipping that change would
// tell the user "unchanged" while the task kept the old proxy.
assert.notEqual(proxyIdentity('http://proxy'), proxyIdentity('https://proxy'),
  'the default port follows the scheme that was written, so http and https are different settings');
assert.equal(proxyIdentity('https://proxy'), proxyIdentity('https://proxy:443'),
  'an explicit default port is the same setting as an omitted one');
assert.notEqual(proxyIdentity('http://u:pw@proxy:1'), proxyIdentity('http://u:px@proxy:1'),
  'a different password is a different proxy');
assert.equal(proxyIdentity(''), '', 'no proxy has the empty identity');
assert.equal(proxyIdentity('socks5://127.0.0.1:1080'), null, 'a value that cannot be read as an HTTP proxy is not comparable');
assert.equal(proxyIdentity('http://'), null, 'an unparseable value is not comparable');
assert.equal(proxyIdentity(null), null, 'a non-string value is not comparable');
// The popup must never treat "cannot be compared" as "unchanged": a stored SOCKS
// proxy set in the daemon's own configuration has to be overwritable.
assert.notEqual(proxyIdentity('socks5://127.0.0.1:1080'), proxyIdentity(''), 'an unreadable proxy is never equal to "no proxy"');
// A NUL is a control character too, and it survives trim().
assert.equal(validateProxy('http://127.0.0.1:7890\0').ok, false, 'a NUL byte in the proxy is rejected');
// Non-string input is treated as "not configured" rather than crashing the save.
for (const bad of [null, undefined, 42, {}, []]) {
  assert.deepEqual(validateProxy(bad), { ok: true, value: '' }, `a non-string proxy (${JSON.stringify(bad)}) counts as unset`);
  assert.equal(getSafeProxy(bad), '', `getSafeProxy returns "" for a non-string proxy (${JSON.stringify(bad)})`);
}

// ---------------------------------------------------------------- clamp: poll
// The popup polls on this interval: 0 would busy-loop, a huge value would freeze
// the UI, so both ends are clamped to the range the options page advertises
// (500-60000 ms) and anything unparsable falls back to the default.
assert.equal(clampPollInterval(''), DEFAULT_CONFIG.pollIntervalMs, 'an empty interval field means "unset", not zero');
assert.equal(clampPollInterval('   '), DEFAULT_CONFIG.pollIntervalMs, 'a whitespace-only interval means "unset"');
assert.equal(clampPollInterval(null), DEFAULT_CONFIG.pollIntervalMs, 'a null interval means "unset"');
assert.equal(clampPollInterval(undefined), DEFAULT_CONFIG.pollIntervalMs, 'an undefined interval means "unset"');
assert.equal(clampPollInterval('abc'), DEFAULT_CONFIG.pollIntervalMs, 'a non-numeric interval falls back to the default');
assert.equal(clampPollInterval(NaN), DEFAULT_CONFIG.pollIntervalMs, 'NaN falls back to the default');
assert.equal(clampPollInterval(Infinity), DEFAULT_CONFIG.pollIntervalMs, 'an infinite interval falls back to the default');
assert.equal(clampPollInterval(0), DEFAULT_CONFIG.pollIntervalMs, 'a zero interval falls back to the default (0 ms is not a poll rate)');
assert.equal(clampPollInterval(-5), DEFAULT_CONFIG.pollIntervalMs, 'a negative interval falls back to the default');
assert.equal(clampPollInterval(1), 500, 'an interval below the floor is raised to 500 ms');
assert.equal(clampPollInterval(499), 500, 'the floor is exactly 500 ms');
assert.equal(clampPollInterval(500), 500, 'the floor itself is kept');
assert.equal(clampPollInterval('1500'), 1500, 'a numeric string is accepted (form values are strings)');
assert.equal(clampPollInterval(1234.6), 1235, 'a fractional interval is rounded to an integer');
assert.equal(clampPollInterval(59999), 59999, 'anything inside the range is kept');
assert.equal(clampPollInterval(60000), 60000, 'the ceiling itself is kept');
assert.equal(clampPollInterval(60001), 60000, 'an interval above the ceiling is clamped to 60000 ms');
assert.equal(clampPollInterval(1e9), 60000, 'a huge interval is clamped to 60000 ms');
// `Number()` maps several non-numbers to a number they are not: `true` becomes 1,
// which would clamp to the 500 ms floor — three times the default RPC rate, from
// one corrupted or hand-edited storage value. The size clamp already guarded
// against exactly this; the interval must too.
assert.equal(clampPollInterval(true), DEFAULT_CONFIG.pollIntervalMs, 'a stored boolean true is not an interval');
assert.equal(clampPollInterval(false), DEFAULT_CONFIG.pollIntervalMs, 'a stored boolean false is not an interval');
assert.equal(clampPollInterval([]), DEFAULT_CONFIG.pollIntervalMs, 'a stored array is not an interval');
// The options page refuses a zero/negative interval with a message instead of
// silently storing the default, but still accepts an empty field ("not filled
// in") and an out-of-range positive value (clamped, and shown clamped).
assert.equal(isValidPollInterval(''), true, 'an empty interval field means "not filled in", which is allowed');
assert.equal(isValidPollInterval(null), true, 'a null interval is "not filled in"');
assert.equal(isValidPollInterval(0), false, 'a zero interval is invalid');
assert.equal(isValidPollInterval('-1'), false, 'a negative interval typed into the field is invalid');
assert.equal(isValidPollInterval('abc'), false, 'a non-numeric interval is invalid');
assert.equal(isValidPollInterval(true), false, 'a boolean is not an interval');
assert.equal(isValidPollInterval(300), true, 'an interval below the floor is valid (it is clamped to 500 ms and shown clamped)');
assert.equal(isValidPollInterval('1500'), true, 'a numeric string interval is valid');

// ------------------------------------------------------------- clamp: min size
// "Minimum intercept file size". An empty number input reads as "" and means
// "not filled in", not zero — falling back to default is what stops clearing the
// field from silently intercepting every tiny file. "Intercept everything" has to
// be typed as 0.
assert.equal(clampMinSizeMB(''), DEFAULT_CONFIG.minSizeMB, 'an empty size field falls back to the default, not to 0');
assert.equal(clampMinSizeMB(null), DEFAULT_CONFIG.minSizeMB, 'a null size falls back to the default');
assert.equal(clampMinSizeMB(undefined), DEFAULT_CONFIG.minSizeMB, 'an undefined size falls back to the default');
assert.equal(clampMinSizeMB('abc'), DEFAULT_CONFIG.minSizeMB, 'a non-numeric size falls back to the default');
assert.equal(clampMinSizeMB(NaN), DEFAULT_CONFIG.minSizeMB, 'NaN falls back to the default');
assert.equal(clampMinSizeMB(Infinity), DEFAULT_CONFIG.minSizeMB, 'an infinite size falls back to the default');
assert.equal(clampMinSizeMB(0), 0, '0 means "intercept everything" and must not be coerced to the default');
assert.equal(clampMinSizeMB('0'), 0, 'a "0" typed into the number input also means "intercept everything"');
// A negative size must NOT become 0. "0" means "intercept everything", so
// coercing -5 to 0 would hijack every download for a user who meant the
// opposite. It falls back to the default instead, and the options page refuses
// to save it (isValidMinSize) rather than silently rewriting the field.
assert.equal(clampMinSizeMB(-1), DEFAULT_CONFIG.minSizeMB, 'a negative size falls back to the default, not to "intercept all"');
assert.equal(clampMinSizeMB(-1e9), DEFAULT_CONFIG.minSizeMB, 'a hugely negative size falls back to the default');
assert.equal(clampMinSizeMB('-5'), DEFAULT_CONFIG.minSizeMB, 'a negative size typed into the number input falls back too');
assert.equal(isValidMinSize(-5), false, 'a negative size is reported as invalid so the options page can refuse it');
assert.equal(isValidMinSize('-5'), false, 'a negative numeric string is invalid too');
assert.equal(isValidMinSize(0), true, '0 is the documented "intercept everything" value');
assert.equal(isValidMinSize('0'), true, '"0" typed in is valid');
assert.equal(isValidMinSize(''), true, 'an empty field means "not filled in", which is allowed');
assert.equal(isValidMinSize(10), true, 'a positive size is valid');
assert.equal(isValidMinSize('abc'), false, 'a non-numeric size is invalid');
assert.equal(clampMinSizeMB(25), 25, 'a size inside the range is kept');
assert.equal(clampMinSizeMB('25'), 25, 'a numeric string size is accepted');
assert.equal(clampMinSizeMB(0.5), 0.5, 'a fractional size is kept (0.5 MB is a real threshold)');
assert.equal(clampMinSizeMB(1048576), 1048576, 'the ceiling itself is kept');
assert.equal(clampMinSizeMB(999999999), 1048576, 'a huge size is clamped to 1 TiB in MB');
assert.equal(clampMinSizeMB(Infinity), DEFAULT_CONFIG.minSizeMB, 'Infinity is not clamped to the ceiling but treated as unparsable');
// `Number()` maps several non-numbers to 0, and 0 is the one value that means the
// *opposite* of "not filled in": it intercepts every download. A stored `false`
// (from a hand-edited or foreign storage area) must not turn into "intercept
// everything" while the user believes the threshold is the default.
assert.equal(clampMinSizeMB(false), DEFAULT_CONFIG.minSizeMB, 'a stored boolean false is "not a size", not "intercept everything"');
assert.equal(clampMinSizeMB(true), DEFAULT_CONFIG.minSizeMB, 'a stored boolean true is not a size either');
assert.equal(clampMinSizeMB(' '), DEFAULT_CONFIG.minSizeMB, 'a whitespace-only size field is empty, not zero');
assert.equal(clampMinSizeMB([]), DEFAULT_CONFIG.minSizeMB, 'an array is not a size');
assert.equal(clampMinSizeMB({}), DEFAULT_CONFIG.minSizeMB, 'an object is not a size');
assert.equal(normalizeConfig({ minSizeMB: false }).minSizeMB, DEFAULT_CONFIG.minSizeMB,
  'a corrupted stored config cannot flip the threshold to "intercept all"');

// ------------------------------------------------------------ normalizeConfig
// Every consumer is allowed to assume `cfg.interceptEnabled` is a boolean and
// `cfg.pollIntervalMs` a clamped integer: storage content is hand-editable, so a
// corrupted fragment must never escape with the wrong type.
assert.deepEqual(normalizeConfig(undefined), { ...DEFAULT_CONFIG }, 'a missing config normalises to the defaults');
assert.deepEqual(normalizeConfig(null), { ...DEFAULT_CONFIG }, 'a null config normalises to the defaults');
assert.deepEqual(normalizeConfig('not an object'), { ...DEFAULT_CONFIG }, 'a string config normalises to the defaults');
assert.deepEqual(normalizeConfig(42), { ...DEFAULT_CONFIG }, 'a numeric config normalises to the defaults');
assert.deepEqual(normalizeConfig({}), { ...DEFAULT_CONFIG }, 'an empty config is filled with the defaults');
assert.deepEqual(normalizeConfig({ bogus: 1, nested: { rpcUrl: 'http://evil.example/' } }), { ...DEFAULT_CONFIG }, 'unknown keys are ignored, including nested ones');
const normalized = normalizeConfig({ rpcUrl: 42, rpcSecret: null, excludedDomains: ['a.example'], interceptEnabled: 'no', forwardCookies: 'ON', minSizeMB: '999999999', pollIntervalMs: 70000 });
assert.equal(normalized.rpcUrl, '42', 'a numeric rpcUrl is stringified rather than dropped');
assert.equal(normalized.rpcSecret, '', 'a null secret becomes an empty string');
assert.equal(normalized.excludedDomains, 'a.example', 'an array excludedDomains is stringified (one element)');
assert.equal(normalized.interceptEnabled, false, 'the string "no" is coerced to false');
assert.equal(normalized.forwardCookies, true, 'the string "ON" is coerced to true');
assert.equal(normalized.minSizeMB, 1048576, 'a huge minSizeMB is clamped');
assert.equal(normalized.pollIntervalMs, 60000, 'a huge pollIntervalMs is clamped');
// Type-level contract: this is what every consumer relies on.
for (const key of ['rpcUrl', 'rpcSecret', 'globalProxy', 'excludedDomains']) {
  assert.equal(typeof normalized[key], 'string', `normalizeConfig always yields a string for ${key}`);
}
for (const key of ['interceptEnabled', 'forwardCookies']) {
  assert.equal(typeof normalized[key], 'boolean', `normalizeConfig always yields a boolean for ${key}`);
}
assert.equal(normalizeConfig({ minSizeMB: 2.5 }).minSizeMB, 2.5, 'a fractional threshold survives normalisation (0.5 MB is a real value)');
assert.equal(typeof normalizeConfig({ minSizeMB: 'x' }).minSizeMB, 'number', 'a corrupted minSizeMB still yields a number');
assert.equal(Number.isInteger(normalizeConfig({ pollIntervalMs: 'x' }).pollIntervalMs), true, 'a corrupted pollIntervalMs still yields an integer');
// Boolean coercion table, one row per accepted spelling.
for (const [value, expected] of [['false', false], ['0', false], ['no', false], ['off', false], ['OFF', false], ['', DEFAULT_CONFIG.interceptEnabled], ['  ', DEFAULT_CONFIG.interceptEnabled], ['yes', true], ['1', true], ['true', true], [0, false], [1, true], [-1, true], [null, DEFAULT_CONFIG.interceptEnabled], [undefined, DEFAULT_CONFIG.interceptEnabled], [{}, DEFAULT_CONFIG.interceptEnabled], [[], DEFAULT_CONFIG.interceptEnabled]]) {
  assert.equal(normalizeConfig({ interceptEnabled: value }).interceptEnabled, expected, `interceptEnabled=${JSON.stringify(value)} normalises to ${expected}`);
}
// The shared default object is frozen and never returned by reference.
assert.equal(Object.isFrozen(DEFAULT_CONFIG), true, 'DEFAULT_CONFIG is frozen so no consumer can corrupt every other one');
const fresh = normalizeConfig({});
assert.notEqual(fresh, DEFAULT_CONFIG, 'normalizeConfig returns a fresh object, not the frozen default');
fresh.rpcUrl = 'http://mutated.example/';
assert.equal(DEFAULT_CONFIG.rpcUrl, 'http://127.0.0.1:6800/jsonrpc', 'mutating a normalised config cannot touch DEFAULT_CONFIG');
assert.equal(normalizeConfig({}).rpcUrl, DEFAULT_CONFIG.rpcUrl, 'a later normalization still starts from the defaults');

// --------------------------------------------------------- applyStorageChanges
// The background worker and the popup both cache a config object and patch it in
// place from storage.onChanged. The patch must merge (never drop the other
// fields), must restore the default when a key is deleted, and must re-normalise
// so a corrupted value cannot reach a consumer as the wrong type.
const target = normalizeConfig({ rpcUrl: 'http://keep.example/jsonrpc', interceptEnabled: false, minSizeMB: 3 });
applyStorageChanges(target, { rpcUrl: { oldValue: 'http://keep.example/jsonrpc', newValue: 'http://new.example/jsonrpc' } });
assert.equal(target.rpcUrl, 'http://new.example/jsonrpc', 'a changed key is applied');
assert.equal(target.interceptEnabled, false, 'a merge preserves the fields that did not change');
assert.equal(target.minSizeMB, 3, 'a merge preserves numeric fields too');
assert.equal(target.pollIntervalMs, DEFAULT_CONFIG.pollIntervalMs, 'a merge preserves untouched default fields');
// `storage.local.remove()` and `clear()` report `newValue: undefined`: the key is
// gone, so the cached object must fall back to the default instead of keeping a
// stale value or becoming "undefined".
const removed = normalizeConfig({ rpcUrl: 'http://stale.example/jsonrpc', minSizeMB: 7 });
applyStorageChanges(removed, { rpcUrl: { oldValue: 'http://stale.example/jsonrpc', newValue: undefined }, minSizeMB: { oldValue: 7, newValue: undefined } });
assert.equal(removed.rpcUrl, DEFAULT_CONFIG.rpcUrl, 'a deleted key falls back to its default');
assert.equal(removed.minSizeMB, DEFAULT_CONFIG.minSizeMB, 'a deleted numeric key falls back to its default');
// Corrupted values are re-normalised on the way in.
const corrupted = normalizeConfig({});
applyStorageChanges(corrupted, { pollIntervalMs: { newValue: {} }, interceptEnabled: { newValue: 'maybe' }, rpcUrl: { newValue: 7 }, minSizeMB: { newValue: 'oops' } });
assert.equal(Number.isInteger(corrupted.pollIntervalMs), true, 'a corrupted patch cannot leave pollIntervalMs non-numeric');
assert.equal(corrupted.pollIntervalMs, DEFAULT_CONFIG.pollIntervalMs, 'a corrupted pollIntervalMs is replaced by the default');
assert.equal(typeof corrupted.interceptEnabled, 'boolean', 'a corrupted patch cannot leave interceptEnabled non-boolean');
assert.equal(corrupted.interceptEnabled, DEFAULT_CONFIG.interceptEnabled, 'an unparsable boolean is replaced by the default');
assert.equal(corrupted.rpcUrl, '7', 'a corrupted rpcUrl is stringified, not left as a number');
assert.equal(corrupted.minSizeMB, DEFAULT_CONFIG.minSizeMB, 'a corrupted minSizeMB is replaced by the default');
assert.equal(corrupted.minSizeMB, DEFAULT_CONFIG.minSizeMB, 'a corrupted minSizeMB still yields the default, not NaN');
// Unknown keys and malformed change objects are ignored, never fatal.
const untouched = normalizeConfig({ rpcUrl: 'http://keep.example/jsonrpc' });
applyStorageChanges(untouched, { bogusKey: { newValue: 1 }, rpcSecret2: { newValue: 'x' } });
assert.equal(untouched.rpcUrl, 'http://keep.example/jsonrpc', 'an unknown key does not disturb the known ones');
assert.deepEqual(untouched, normalizeConfig({ rpcUrl: 'http://keep.example/jsonrpc' }), 'a change set with no known key leaves the config untouched');
applyStorageChanges(untouched, { rpcUrl: null });
assert.equal(untouched.rpcUrl, DEFAULT_CONFIG.rpcUrl, 'a malformed change entry (null) is treated as a deletion, not a crash');
applyStorageChanges(untouched, {});
assert.equal(untouched.rpcUrl, DEFAULT_CONFIG.rpcUrl, 'an empty change set is a no-op');

// --------------------------------------------------- sanitizeHeaderValue et al
// Header values are built from cookie names/values and from a Referer URL, all
// of which come from the web. A surviving CR/LF would let a download URL forge
// extra aria2 options or headers.
assert.equal(sanitizeHeaderValue('plain-value'), 'plain-value', 'a plain header value is unchanged');
assert.equal(sanitizeHeaderValue('  padded  '), 'padded', 'surrounding whitespace is trimmed');
assert.equal(/[\r\n\0]/.test(sanitizeHeaderValue('value\r\nX-Injected: 1')), false, 'CR/LF cannot survive into a header value');
assert.equal(sanitizeHeaderValue('value\r\nX-Injected: 1'), 'valueX-Injected: 1', 'the injected line is defused, not silently truncated into a second header');
assert.equal(sanitizeHeaderValue('a\0b'), 'ab', 'a NUL byte is removed');
assert.equal(sanitizeHeaderValue('a\r\r\n\nb'), 'ab', 'runs of control characters are removed');
for (const bad of [null, undefined, 42, {}, [], true]) {
  assert.equal(sanitizeHeaderValue(bad), '', `a non-string header value (${JSON.stringify(bad)}) sanitises to ""`);
}

assert.equal(getErrorMessage('a message', 'fallback'), 'a message', 'a string error is used as the message');
assert.equal(getErrorMessage(new Error('boom'), 'fallback'), 'boom', 'an Error is used via its message');
assert.equal(getErrorMessage({ message: 'from object' }, 'fallback'), 'from object', 'an error-like object is used via its message');
assert.equal(getErrorMessage('', 'fallback'), 'fallback', 'an empty string error falls back');
assert.equal(getErrorMessage(null, 'fallback'), 'fallback', 'a null error falls back');
assert.equal(getErrorMessage(undefined, 'fallback'), 'fallback', 'an undefined error falls back');
assert.equal(getErrorMessage({}, 'fallback'), 'fallback', 'an object with no message falls back');
assert.equal(getErrorMessage({ message: '' }, 'fallback'), 'fallback', 'an empty message falls back');
assert.equal(getErrorMessage({ message: 42 }, 'fallback'), 'fallback', 'a non-string message falls back');
assert.equal(getErrorMessage(42, 'fallback'), 'fallback', 'a numeric error falls back');
assert.equal(getErrorMessage(new Error(''), 'fallback'), 'fallback', 'an Error with an empty message falls back');

assert.equal(hasConfigChanges({}), false, 'an empty change set has no config changes');
assert.equal(hasConfigChanges({ unknown: { newValue: 1 } }), false, 'an unknown key is not a config change (the popup must not reload for it)');
assert.equal(hasConfigChanges({ rpcUrl: { newValue: 'x' } }), true, 'a changed rpcUrl is a config change');
for (const key of Object.keys(DEFAULT_CONFIG)) {
  assert.equal(hasConfigChanges({ [key]: { newValue: null } }), true, `a change to ${key} is a config change`);
}
assert.equal(hasConfigChanges({ rpcUrl: {}, other: {} }), true, 'one known key among unknowns still counts');

// ------------------------------------------------- browser-API wrappers + i18n
// With no `ext`, `t()` falls back to the key. That is the contract rpc.js relies
// on for its error messages, and it is what makes the RPC assertions able to name
// exactly which message was chosen.
assert.equal(t('extName'), 'extName', 't() falls back to the key when chrome.i18n is unavailable');
assert.equal(t('errTimeout', 'x'), 'errTimeout', 't() falls back to the key even with substitutions');

// There is exactly one config reader, and it must *propagate* a storage failure:
// substituting the defaults here is what made a transient read failure pin the
// factory endpoint (or overwrite real settings on the next Save). Every caller
// decides for itself what "unknown" means.
await assert.rejects(readConfig(), 'readConfig() propagates a storage failure instead of inventing defaults');

// The remaining wrappers need a browser API surface, so they get their own module
// instance imported while a fake `chrome` is installed. The instance imported at
// the top of this file stays `ext === undefined` and is unaffected.
globalThis.chrome = {
  storage: {
    local: {
      get: async (defaults) => ({ ...defaults }),
      set: async () => {}
    }
  },
  permissions: {
    contains: async () => true
  }
};
const browserBound = await import(new URL('../src/lib/ext.js?browser-stub=1', import.meta.url).href);
assert.ok(browserBound.ext, 'the second module instance sees the installed browser global');

// Whatever storage returns is passed through normalizeConfig, so a stale or
// hand-edited entry cannot hand the worker an un-clamped number.
globalThis.chrome.storage.local.get = async (defaults) => ({ ...defaults, interceptEnabled: 'yes', minSizeMB: '999999999', pollIntervalMs: 1, rpcUrl: 42, bogus: true });
const fromStorage = await browserBound.readConfig();
assert.equal(fromStorage.interceptEnabled, true, 'readConfig() normalises a stored boolean-like value');
assert.equal(fromStorage.minSizeMB, 1048576, 'readConfig() clamps a stored minSizeMB');
assert.equal(fromStorage.pollIntervalMs, 500, 'readConfig() clamps a stored pollIntervalMs');
assert.equal(fromStorage.rpcUrl, '42', 'readConfig() stringifies a stored rpcUrl');
assert.equal(Object.hasOwn(fromStorage, 'bogus'), false, 'readConfig() drops stored keys it does not know');
// A storage read that rejects must reject readConfig() so the caller can fail closed.
globalThis.chrome.storage.local.get = async () => { throw new Error('storage unavailable'); };
await assert.rejects(browserBound.readConfig(), 'readConfig() propagates a storage failure');
// saveConfig() writes the patch it was given, unchanged.
let saved = null;
globalThis.chrome.storage.local.set = async (patch) => { saved = patch; };
await browserBound.saveConfig({ rpcUrl: 'http://saved.example/jsonrpc' });
assert.deepEqual(saved, { rpcUrl: 'http://saved.example/jsonrpc' }, 'saveConfig() forwards the patch to storage.local.set');
// hasCookiePermission() must degrade to false, never throw: it gates cookie
// forwarding, and a throw here would break every dispatch.
globalThis.chrome.permissions.contains = async () => true;
assert.equal(await browserBound.hasCookiePermission(), true, 'hasCookiePermission() reports a granted permission');
globalThis.chrome.permissions.contains = async () => false;
assert.equal(await browserBound.hasCookiePermission(), false, 'hasCookiePermission() reports a missing permission');
globalThis.chrome.permissions.contains = async () => { throw new Error('permission API unavailable'); };
assert.equal(await browserBound.hasCookiePermission(), false, 'hasCookiePermission() treats a throwing permission check as "not granted"');
globalThis.chrome.permissions = undefined;
assert.equal(await browserBound.hasCookiePermission(), false, 'hasCookiePermission() returns false when the API does not exist');
// Port 0 is never a valid proxy port, even though WHATWG URL parses it.
assert.equal(validateProxy('http://proxy:0').ok, false, 'validateProxy rejects port 0');
assert.equal(validateProxy('proxy:0').ok, false, 'validateProxy rejects schemeless port 0');
assert.equal(proxyIdentity('http://proxy:0'), null, 'proxyIdentity rejects port 0');
// Global speed limit validation, normalisation, and live-option detection.
assert.deepEqual(validateSpeedLimit(''), { ok: true, value: '' }, 'empty speed limit means unlimited');
assert.deepEqual(validateSpeedLimit('   '), { ok: true, value: '' }, 'whitespace speed limit means unlimited');
assert.deepEqual(validateSpeedLimit('0'), { ok: true, value: '' }, '0 speed limit normalises to empty (unlimited)');
assert.deepEqual(validateSpeedLimit('0K'), { ok: true, value: '' }, '0K speed limit normalises to empty (unlimited)');
assert.deepEqual(validateSpeedLimit('0m'), { ok: true, value: '' }, '0m speed limit normalises to empty (unlimited)');
assert.deepEqual(validateSpeedLimit('500k'), { ok: true, value: '500K' }, 'lowercase K suffix is normalised to uppercase');
assert.deepEqual(validateSpeedLimit(' 02m '), { ok: true, value: '2M' }, 'leading zeros and whitespace are stripped');
assert.deepEqual(validateSpeedLimit('1048576'), { ok: true, value: '1048576' }, 'raw integer bytes/s is accepted');
for (const bad of ['-1', '-500K', '1.5M', '2G', '500KB', '2 M', 'abc', '9999999999999999M']) {
  const res = validateSpeedLimit(bad);
  assert.equal(res.ok, false, `validateSpeedLimit rejects ${JSON.stringify(bad)}`);
  assert.equal(res.errorKey, 'errInvalidSpeedLimit', `validateSpeedLimit reports errInvalidSpeedLimit for ${JSON.stringify(bad)}`);
  assert.equal(getSafeSpeedLimit(bad), '', `getSafeSpeedLimit degrades ${JSON.stringify(bad)} to empty`);
}
assert.equal(parseSpeedLimitBytes('0'), 0, 'parseSpeedLimitBytes returns 0 for unlimited');
assert.equal(parseSpeedLimitBytes('500K'), 512000, 'parseSpeedLimitBytes converts K using 1024');
assert.equal(parseSpeedLimitBytes('2M'), 2097152, 'parseSpeedLimitBytes converts M using 1024*1024');
assert.equal(parseSpeedLimitBytes('12345'), 12345, 'parseSpeedLimitBytes preserves raw bytes');
assert.equal(isSpeedLimitActive({ 'max-overall-download-limit': '0', 'max-overall-upload-limit': '0' }), false,
  'both limits at 0 means not active');
assert.equal(isSpeedLimitActive({ 'max-overall-download-limit': '2097152', 'max-overall-upload-limit': '0' }), true,
  'non-zero download limit means active');
assert.equal(isSpeedLimitActive({ 'max-overall-download-limit': '0', 'max-overall-upload-limit': '512K' }), true,
  'non-zero upload limit means active');
assert.equal(isSpeedLimitActive(null), false, 'null options object means not active');
const normSpeed = normalizeConfig({ maxDownloadLimit: '2M', maxUploadLimit: 512 });
assert.equal(normSpeed.maxDownloadLimit, '2M', 'normalizeConfig preserves maxDownloadLimit');
assert.equal(normSpeed.maxUploadLimit, '512', 'normalizeConfig stringifies maxUploadLimit');
delete globalThis.chrome;

// ------------------------- normalizeDownloadUrl (bare BTIH magnet shorthand)
{
  const hex40 = '0123456789abcdef0123456789abcdef01234567';
  const upperHex40 = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01';
  const base32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  assert.equal(normalizeDownloadUrl(hex40), `magnet:?xt=urn:btih:${hex40}`, '40-char hex hash expands to magnet URI');
  assert.equal(normalizeDownloadUrl(`  ${upperHex40}  `), `magnet:?xt=urn:btih:${upperHex40}`, 'whitespace trimmed and uppercase hex accepted');
  assert.equal(normalizeDownloadUrl(base32), `magnet:?xt=urn:btih:${base32}`, '32-char Base32 hash expands to magnet URI');
  assert.equal(
    normalizeDownloadUrl(`${hex40}&dn=Ubuntu&tr=udp://tracker.example:80`),
    `magnet:?xt=urn:btih:${hex40}&dn=Ubuntu&tr=udp://tracker.example:80`,
    'bare hash with trailing magnet query params expands cleanly'
  );
  assert.equal(normalizeDownloadUrl('magnet:?xt=urn:btih:' + hex40), 'magnet:?xt=urn:btih:' + hex40, 'full magnet URI unchanged');
  assert.equal(normalizeDownloadUrl('https://example.com/a.iso'), 'https://example.com/a.iso', 'HTTP URL unchanged');
  // Non-BTIH inputs must remain unchanged so isSupportedDownloadUrl rejects them.
  assert.equal(normalizeDownloadUrl(hex40.slice(0, 39)), hex40.slice(0, 39), '39-char hex is not expanded');
  assert.equal(normalizeDownloadUrl(hex40 + 'a'), hex40 + 'a', '41-char hex is not expanded');
  assert.equal(normalizeDownloadUrl('ABCDEFGHIJKLMNOPQRSTUVWXYZ0189AB'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0189AB', 'invalid Base32 digits (0,1,8,9) not expanded');
  assert.equal(normalizeDownloadUrl(`${hex40} extra`), `${hex40} extra`, 'hash with spaces not expanded');
  assert.equal(normalizeDownloadUrl(null), '', 'non-string degrades to empty');
}

console.log('ALL TESTS PASSED: ext (URL gates for http/https/ftp/magnet, control-character and non-string rejection, credential parsing, path-to-filename extraction incl. separators and dot segments, excluded-domain textarea normalisation to bare lowercase hostnames with wildcard/port/IPv6/URL/comment/IDN/pasted-list forms and unmatchable-wildcard recovery, label-boundary host matching, proxy validation (http/https accepted, socks and path/query/fragment/whitespace/port rejected, percent-encoded passwords preserved for aria2 to decode, explicit default ports kept, IPv6 brackets kept), poll-interval and min-size clamping at every documented boundary (with negatives and non-numeric values rejected rather than coerced to "intercept all"), config normalisation and storage-change merging with type safety and deletion fallback, header sanitisation, error-message extraction, config-change detection, a comma inside a trailing comment or inside a URL\u2019s own path/query never becoming a live rule (while a comma between two bare hosts or two scheme-only URLs still separates them), a comma inside a URL that follows a bare host never becoming a live rule either, percent-encoded/userinfo/scheme-without-slashes/control-character rules being normalised or dropped instead of stored as silent no-ops, a proxy identity comparison that mirrors the daemon normalisation, a zero/negative poll interval being refused by the options page while an empty one still means the default, and the single config reader propagating a storage failure instead of substituting defaults, browser-storage/permission wrappers and the i18n key fallback)');
