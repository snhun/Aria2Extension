export const ext = globalThis.browser ?? globalThis.chrome;

const MIN_POLL_INTERVAL_MS = 500;
const MAX_POLL_INTERVAL_MS = 60000;
const MAX_MIN_SIZE_MB = 1048576;

export const DEFAULT_CONFIG = Object.freeze({
  rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
  rpcSecret: '',
  globalProxy: '',
  interceptEnabled: true,
  minSizeMB: 10,
  forwardCookies: false,
  pollIntervalMs: 1500,
  excludedDomains: 'localhost\n127.0.0.1'
});

const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:', 'ftp:', 'magnet:']);
const CTRL_CHARS_RE = /[\r\n\0]/;
const CTRL_CHARS_GLOBAL_RE = /[\r\n\0]+/g;
const WHITESPACE_OR_CTRL_RE = /[\s\0]/;
const SOCKS_SCHEME_RE = /^socks\w*:\/\//i;
const STRING_KEYS = new Set(['rpcUrl', 'rpcSecret', 'globalProxy', 'excludedDomains']);
const BOOL_KEYS = new Set(['interceptEnabled', 'forwardCookies']);
const FALSEY_STRINGS_RE = /^(?:false|0|no|off)$/i;
const TRAILING_DOTS_RE = /\.+$/;
const LEADING_DOTS_RE = /^\.+/;
const NON_ASCII_RE = /[^\x00-\x7f]/;
// The only two shapes `isHostExcluded()` can ever match against a URL's
// `hostname`: a bare (optionally `_`/`-`-bearing) DNS name, or a bracketed IPv6
// literal. Anything else — percent-encoding, userinfo, a port, a control
// character — is a rule that silently never matches.
const HOSTNAME_RE = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$/;
// A special scheme spelled without `//` still parses as an absolute URL.
const SCHEME_NO_SLASHES_RE = /^(?:https?|ftp|file):/i;
// A segment that is an absolute URL *with* a path, query or fragment — with or
// without the `//`. Everything after `scheme:host` is that URL's own content, so
// the comma/semicolon split must stop there (see parseExcludedDomains).
const URL_WITH_PATH_RE = /^[a-z][a-z0-9+.-]*:(?:\/\/)?[^/?#]+[/?#]/i;
// Schemes whose content is opaque: there is no host to read, and nothing inside
// them may be mined for one. `data:user@evil.com` would otherwise contribute the
// rule `evil.com`, and `data:text/html,x` the rule `x`.
const OPAQUE_SCHEMES = new Set([
  'data', 'blob', 'magnet', 'javascript', 'about', 'mailto', 'tel', 'urn',
  'view-source', 'chrome', 'chrome-extension', 'moz-extension', 'edge'
]);

export function sanitizeHeaderValue(value) {
  return typeof value === 'string' ? value.replace(CTRL_CHARS_GLOBAL_RE, '').trim() : '';
}

export function extractFilename(pathStr) {
  if (typeof pathStr !== 'string' || !pathStr) return '';
  const cleaned = pathStr.replace(CTRL_CHARS_GLOBAL_RE, '').replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const name = (cleaned.split(/[\\/]/).pop() || '').trim();
  return (name === '.' || name === '..') ? '' : name;
}

export function parseHttpUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || CTRL_CHARS_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname ? parsed : null;
  } catch {
    return null;
  }
}

export function isHttpUrl(url) {
  return parseHttpUrl(url) !== null;
}

export function parseSupportedUrl(url) {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || CTRL_CHARS_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) return null;
    if (parsed.protocol === 'magnet:') {
      return parsed.search.length > 1 ? parsed : null;
    }
    return parsed.hostname ? parsed : null;
  } catch {
    return null;
  }
}

export function isSupportedDownloadUrl(url) {
  return parseSupportedUrl(url) !== null;
}

/**
 * Apply the final normalisations to one already-host-shaped rule: strip wildcard
 * and dot decoration, then IDNA-encode anything non-ASCII.
 *
 * Kept separate so a comma/semicolon-separated paste can be re-processed after
 * the split without re-running the whole URL/port machinery.
 */
function normalizeRule(raw) {
  // A hostname never begins with `*` or `.`, so any leading run of them is
  // decoration: this covers `*.`, `**.` and `*.*.` in one step (the old
  // `(?:\*\.)+` pattern only matched the exact `*.` spelling and left
  // `**.example.com` with a `*` that then failed the check below).
  let s = String(raw ?? '').toLowerCase()
    .replace(/^[*.]+/, '')
    .replace(TRAILING_DOTS_RE, '')
    .replace(LEADING_DOTS_RE, '');
  // Only the leading `*.` form has a faithful hostname equivalent. Any other
  // wildcard position has no single domain to map to: stripping it would turn
  // "a.*.com" into "a.com" and start excluding a host the user never named,
  // which is worse than ignoring the rule. Drop it instead.
  if (s.includes('*')) return '';
  if (!s || /\s/.test(s)) return '';
  if (NON_ASCII_RE.test(s) || !HOSTNAME_RE.test(s)) {
    // Either an IDN that still needs punycode, or something no hostname can
    // contain: percent-encoding (`h%41st.com`, which the browser reports
    // decoded as `hast.com`), userinfo (`user@host`), a port that survived the
    // split, a control character. One URL parse resolves all of them, and a
    // rule it cannot turn into a plain hostname can never match
    // `isHostExcluded()` — keeping it would tell the user a host is excluded
    // while nothing ever is, so it is dropped instead.
    try {
      s = new URL(`http://${s}`).hostname.toLowerCase();
    } catch {
      return '';
    }
    if (!HOSTNAME_RE.test(s)) return '';
  }
  s = s.replace(TRAILING_DOTS_RE, '').replace(LEADING_DOTS_RE, '');
  // Round trip through the URL parser: it is what the browser reports as
  // `hostname`, so a rule it would rewrite (`010.1.1.1` -> `8.1.1.1`,
  // `0x7f.0.0.1` -> `127.0.0.1`) or reject (`1.2.3.4.5`) can never match and must
  // not be stored as a silent no-op. Every pinned rule survives this.
  try {
    if (new URL(`http://${s}`).hostname.toLowerCase() !== s) return '';
  } catch {
    return '';
  }
  return s;
}

/** True when a segment could be a rule of its own: an absolute URL or a dotted host. */
function looksLikeRule(segment) {
  if (!segment) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(segment)) return true;
  return /^[a-z0-9_](?:[a-z0-9_-]*\.)+[a-z0-9_-]+(?::\d+)?$/i.test(segment);
}

/**
 * One already-split segment reduced to a bare lowercase hostname, or `''` when it
 * cannot name a host (see the branches below).
 */
function ruleFromSegment(raw) {
  let s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s.includes('://')) {
    try {
      s = new URL(s).hostname.toLowerCase();
    } catch {
      return '';
    }
  } else if (s.startsWith('[')) {
    const m = s.match(/^\[[^\]]+\]/);
    if (!m) return '';
    try {
      s = new URL(`http://${m[0]}`).hostname.toLowerCase();
    } catch {
      return '';
    }
  } else {
    // A special scheme spelled without `//` (`http:example.com`, `https:/example.com`)
    // must be recognised before the path split below cuts it at its first slash.
    // `https:8080` names no host at all — the URL parser would read the number as
    // an IPv4 address and invent a rule for it.
    if (SCHEME_NO_SLASHES_RE.test(s)) {
      const authority = s.slice(s.indexOf(':') + 1).replace(/^\/+/, '').split(/[/?#]/)[0];
      let parsed;
      try {
        parsed = new URL(s);
      } catch {
        return '';
      }
      if (!parsed.hostname || !authority || /^\d+$/.test(authority)) return '';
      return normalizeRule(parsed.hostname.toLowerCase());
    }
    s = s.split(/[/?#]/)[0];
    // An opaque scheme is not a domain rule at all, and its content must not
    // become one: `data:user@evil.com` would otherwise yield `evil.com`, and
    // `magnet:?xt=…` a rule made of its parameters.
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s)?.[1]?.toLowerCase() ?? '';
    if (scheme && OPAQUE_SCHEMES.has(scheme)) return '';
    // A pasted `user:pw@host` (no scheme) must lose its userinfo *before* the
    // port logic below, or the first colon cuts it down to the rule "user" and
    // the host the user actually named is never excluded.
    const at = s.lastIndexOf('@');
    if (at !== -1) s = s.slice(at + 1);
    const firstColon = s.indexOf(':');
    if (firstColon !== -1) {
      if (s.indexOf(':', firstColon + 1) !== -1) {
        try {
          s = new URL(`http://[${s}]`).hostname.toLowerCase();
        } catch {
          return '';
        }
      } else if (SCHEME_NO_SLASHES_RE.test(s)) {
        // `http:example.com` / `https:/example.com` parse as absolute URLs;
        // cutting them at the colon would leave the rule "http".
        try {
          s = new URL(s).hostname.toLowerCase();
        } catch {
          return '';
        }
      } else {
        s = s.slice(0, firstColon);
      }
    }
  }
  // Everything below is shared with the comma/semicolon split above: strip the
  // wildcard/dot decoration, IDNA-encode, and reject anything that is not a plain
  // hostname. A wildcard that is not the leading `*.` form ("example.com*",
  // "a.*.com") can never match a hostname, because isHostExcluded() compares bare
  // labels — silently keeping it means the user believes the host is excluded
  // while nothing ever is. A *leading* wildcard run is decoration and is
  // stripped, so "*example.com" and "**.example.com" both mean "example.com and
  // its subdomains".
  return normalizeRule(s);
}

/**
 * Parse the "excluded domains" textarea into a Set of bare lowercase hostnames.
 * Accepts bare hosts, wildcards (`*.example.com`), host:port pairs, bracketed
 * IPv6 literals and full URLs; `#` and `//` start a comment.
 *
 * A line that yields no rule at all is *silently* ignored: a rule that can never
 * match (an interior wildcard, an opaque scheme, a control character) would
 * otherwise tell the user a host is excluded while every download from it is still
 * intercepted. Callers that can show a message pass an array as the second
 * argument and find the original text of those lines in it.
 */
export function parseExcludedDomains(text = '', dropped = null) {
  const set = new Set();
  if (typeof text !== 'string' || !text) return set;
  // A list pasted with commas or semicolons is the most common way to enter
  // several hosts at once. Expanding it into separate lines *before* the
  // URL/port machinery is what makes "https://a.com,https://b.com" work: the
  // split used to run after it, so the second URL lost its scheme and "https"
  // itself became a rule.
  for (const raw of text.split(/\r?\n/)) {
    // Comments are stripped *before* the comma/semicolon split, not after.
    // Splitting first turned the tail of a prose comment into a live rule:
    // `# Blocked: a.com, b.com` added `b.com`, and `example.com # work, b.com`
    // added `b.com` even though the line reads as one host plus a note —
    // silently un-excluding a host the user never named. A trailing comment is
    // recognised only where a comment may legally start: at the beginning of
    // the text or after whitespace, so a `#` inside a host is left alone.
    const trimmedLine = raw.trim();
    if (!trimmedLine) continue;
    const withoutComment = trimmedLine
      .replace(/(^|\s)(?:#|\/\/).*$/, '')
      .trim();
    if (!withoutComment) continue;
    // Bracketed IPv6 literals contain no comma, so a plain split is safe for
    // them — but a comma inside a URL's path or query is ordinary content, not a
    // separator. Splitting it produced a live rule out of the tail:
    // `https://tracker.example/report?ids=a,b.example.com` silently added
    // `b.example.com`, and `https://a.com/x?y=1,2` added `2`, so hosts the user
    // never named stopped being intercepted. That is the same defect the comment
    // strip above fixes, reached through a different door.
    //
    // A segment that is an absolute URL *with a path, query or fragment* therefore
    // owns the commas inside it, and the split stops at that URL's own tail — how
    // far that tail reaches is decided below. The pinned cases are unaffected —
    // `a.com,b.com` and `https://a.com,https://b.com` both have no `/ ? #` after
    // the authority, so they still split into separate rules.
    //
    // The stop must be evaluated per segment, not on `parts[0]` alone: with
    // `a.com, https://t.example/r?ids=a,b.example.net` the URL is the *second*
    // segment, so the old first-segment-only guard let the split continue and
    // turned the query tail `b.example.net` into a live rule the user never
    // wrote.
    const segments = [];
    let produced = 0;
    // A URL with a path owns the commas *inside* its own path or query, so the
    // split has to stop there — but only for the URL's own tail, not for the rest
    // of the line: `a.com, https://b.com/x, c.com` is three rules the user wrote,
    // and `https://b.com/x, c.com` alone must not lose `c.com`.
    //   * a query or fragment makes everything after it content (a comma inside
    //     `?ids=a,b.example.net` is ordinary list syntax);
    //   * a bare path keeps swallowing segments only while they cannot be read as
    //     a rule of their own (a single label like the `y` of `/x,y` cannot; a
    //     dotted host can).
    let urlTail = '';
    for (const part of withoutComment.split(/[,;]/)) {
      const trimmed = part.trim();
      if (urlTail === 'content') break;
      if (urlTail === 'path' && !looksLikeRule(trimmed)) {
        segments[segments.length - 1] += `,${part}`;
        continue;
      }
      segments.push(part);
      urlTail = '';
      if (URL_WITH_PATH_RE.test(trimmed)) {
        // An opaque scheme has no host, so its "path" is all content as well.
        const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1]?.toLowerCase() ?? '';
        urlTail = /[?#]/.test(trimmed) || OPAQUE_SCHEMES.has(scheme) ? 'content' : 'path';
      }
    }
    for (const part of segments) {
      const rule = ruleFromSegment(part);
      if (rule) {
        set.add(rule);
        produced++;
      }
    }
    // A line that produced nothing is reported to a caller that asked for it.
    if (dropped && !produced) dropped.push(trimmedLine);
  }
  return set;
}

/** True when `hostname` is an excluded domain or a subdomain of one. */
export function isHostExcluded(excludedSet, hostname) {
  if (!excludedSet?.size || typeof hostname !== 'string') return false;
  let host = hostname.toLowerCase().replace(TRAILING_DOTS_RE, '');
  if (!host) return false;
  for (;;) {
    if (excludedSet.has(host)) return true;
    const dot = host.indexOf('.');
    if (dot === -1) return false;
    host = host.slice(dot + 1);
  }
}

function normalizeProxy(raw) {
  if (typeof raw !== 'string') return '';
  const val = raw.trim();
  if (!val) return '';
  const lower = val.toLowerCase();
  return (lower === 'none' || lower === 'direct') ? '' : val;
}

/**
 * Validate an `all-proxy` value.
 *
 * Aria2 normalises the proxy itself (OptionHandlerImpl.cc): it accepts an
 * `http://` or `https://` prefix, rewrites the scheme to `http` and stores the
 * result as a plain-HTTP proxy. So `https://` here means "an HTTP proxy reached
 * over plain TCP" — it must stay accepted, and rejecting it would break
 * configurations aria2 handles fine. An `ftp://` prefix is accepted by aria2 as
 * well, but this UI only offers HTTP/HTTPS and `parseHttpUrl` is what keeps a
 * `javascript:`-style value out, so ftp is rejected here deliberately.
 * SOCKS is rejected because aria2 cannot use it for `--all-proxy` at all.
 */
export function validateProxy(raw) {
  const normalized = normalizeProxy(raw);
  if (!normalized) return { ok: true, value: '' };
  if (SOCKS_SCHEME_RE.test(normalized)) {
    return { ok: false, value: normalized, errorKey: 'errSocksProxyUnsupported' };
  }
  if (WHITESPACE_OR_CTRL_RE.test(normalized)) {
    return { ok: false, value: normalized, errorKey: 'errInvalidProxy' };
  }
  const probe = normalized.includes('://') ? normalized : `http://${normalized}`;
  const parsed = parseHttpUrl(probe);
  if (!parsed || (parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return { ok: false, value: normalized, errorKey: 'errInvalidProxy' };
  }
  // Rebuild the value from the parsed URL instead of passing the raw string
  // through. aria2 copies the proxy host byte-for-byte into `USR_HOST` and hands
  // it straight to getaddrinfo — no IDNA, no case folding, no percent-decoding.
  // So `http://例え.com:8080`, `http://ＨＯＳＴ.example:1` and `http://h%41st.com:1`
  // all *validate* (the URL parser resolves them) yet aria2 cannot resolve them,
  // the task fails, and the browser copy has already been cancelled and erased:
  // the download is simply lost. `parsed.host` is already IDNA-encoded, lower-
  // cased and port-bearing, which is exactly what aria2 needs.
  //
  // The scheme must be lower-cased because aria2 matches it with a byte-wise,
  // case-sensitive prefix test (`util::startsWith(optarg, "http://")`), so
  // "HTTP://host" would be stored verbatim and then read back as host "HTTP".
  // Userinfo keeps its case.
  //
  // The port must be taken from the *parsed* URL only when it survived
  // serialisation: `URL` drops a port that is the scheme's default, so
  // `https://proxy.example:443` parsed back as `https://proxy.example` and the
  // explicit 443 was silently replaced by aria2's own default. The same endpoint
  // spelled without a scheme kept its port, so the function was not even
  // self-consistent. When the input named a port, it is carried over verbatim.
  const scheme = normalized.includes('://') ? normalized.slice(0, normalized.indexOf('://')).toLowerCase() : '';
  const explicitPort = explicitPortOf(normalized);
  const port = parsed.port ? `:${parsed.port}` : (explicitPort ? `:${explicitPort}` : '');
  // Keep the userinfo percent-ENCODED, which is exactly what `URL` gives us.
  //
  // aria2 decodes it itself: `uri::parse` runs `util::percentDecode` over both
  // `username` and `password`, and `uri::construct` re-encodes them when the option
  // is stored (src/uri.cc). So `user:p%40ss@host` reaches the proxy as `p@ss` —
  // the credential the user typed — and a raw `@` in the value would be
  // *ambiguous* to `uri_split`, which only tolerates it because it tracks the last
  // `@`.
  //
  // Decoding here is therefore a regression, not a fix: the URI grammar ends the
  // userinfo at the first `/ ? # [` (src/uri_split.c), so a password containing any
  // of those — only expressible as `%2F`, `%3F`, `%23`, `%5B` — would be written
  // out raw and make the whole proxy value "unrecognized proxy format", failing
  // every download that carries it.
  const userinfo = parsed.username || parsed.password
    ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
    : '';
  return { ok: true, value: `${scheme ? `${scheme}://` : ''}${userinfo}${parsed.hostname}${port}` };
}

/**
 * The port an authority names explicitly, or '' when it names none.
 *
 * `URL` normalises a scheme's default port away, so the only way to keep
 * `https://host:443` intact is to read it from the original text. IPv6 literals
 * are bracketed (`[::1]:8080`), so the port is the run of digits after the last
 * `:` *outside* the brackets.
 */
function explicitPortOf(value) {
  // Everything after the scheme and before any path/query/fragment.
  const afterScheme = value.includes('://') ? value.slice(value.indexOf('://') + 3) : value;
  const authority = afterScheme.split(/[/?#]/)[0];
  // Drop the userinfo: aria2 splits it on the last `@`.
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  const match = /:(\d{1,5})$/.exec(hostPort);
  if (!match) return '';
  const port = Number(match[1]);
  return port > 0 && port <= 65535 ? String(port) : '';
}

export function getSafeProxy(raw) {
  const check = validateProxy(raw);
  return check.ok ? check.value : '';
}

/**
 * The part of a proxy value aria2 keys its behaviour on, or `null` when the
 * value cannot be read as a proxy at all.
 *
 * aria2 normalises `--all-proxy` itself (`HttpProxyOptionHandler::parseArg`): it
 * takes the default port from the scheme that was written, rewrites the scheme to
 * plain `http`, and stores `http://[user:pass@]host[:port]` with the port printed
 * only when it is not 80. So `proxy:8080`, `http://proxy:8080` and
 * `https://proxy:8080` are the *same* setting, while `http://proxy` (port 80) and
 * `https://proxy` (port 443) are not. The popup needs exactly that equivalence to
 * tell "the user changed nothing" from "the user typed the same proxy
 * differently": re-sending `changeOption` for a value the task already has is at
 * best a wasted round trip and at worst restarts a running download, which drops
 * every live connection — and skipping a *real* change is worse, because the user
 * is told nothing happened.
 *
 * `''` means "no proxy"; `null` means "cannot be compared" (an unparseable or
 * non-HTTP value such as a SOCKS proxy set in the daemon's own configuration),
 * and callers must then never treat the change as a no-op.
 */
export function proxyIdentity(raw) {
  if (typeof raw !== 'string') return null;
  const val = raw.trim();
  if (!val) return '';
  const scheme = val.includes('://') ? val.slice(0, val.indexOf('://')).toLowerCase() : '';
  if (scheme && scheme !== 'http' && scheme !== 'https') return null;
  let parsed;
  try {
    parsed = new URL(scheme ? val : `http://${val}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  // The port is what aria2 actually dials, and it takes the default from the
  // scheme the user *wrote* before folding it to plain http
  // (`HttpProxyOptionHandler::parseArg`): `https://proxy` is `proxy:443`, while
  // `http://proxy` is `proxy:80`. Comparing `URL.host` — which normalises each
  // scheme against its own default — therefore called those two settings
  // identical and skipped a real change. `URL` drops a port equal to the scheme's
  // default, so an explicitly written default lands on the same value as an
  // omitted one, which is what aria2 does too (`construct()` prints the port only
  // when it is not 80).
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  // aria2 percent-decodes the userinfo and re-encodes it when it stores the
  // option, so `u:p!ss` and `u:p%21ss` are one credential. The stored value keeps
  // the encoding (see validateProxy); only the comparison decodes.
  const user = decodeForCompare(parsed.username);
  const pass = decodeForCompare(parsed.password);
  const userinfo = user || pass ? `${user}${pass ? `:${pass}` : ''}@` : '';
  return `http://${userinfo}${parsed.hostname}:${port}`;
}

/** `decodeURIComponent`, falling back to the raw value for a malformed escape. */
function decodeForCompare(value) {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * True for values `Number()` would quietly turn into a number it is not:
 * `true` becomes 1, `[]` and `' '` become 0. Both clamps must fall back to the
 * default for these instead of honouring the coerced value, or a hand-edited or
 * corrupted storage entry silently flips a setting to its most aggressive
 * reading (500 ms polling / "intercept everything").
 */
function isCoercibleNonNumber(val) {
  return typeof val === 'boolean' || Array.isArray(val) || (typeof val === 'string' && !val.trim());
}

export function clampPollInterval(val) {
  if (isCoercibleNonNumber(val)) return DEFAULT_CONFIG.pollIntervalMs;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CONFIG.pollIntervalMs;
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.round(n)));
}

export function clampMinSizeMB(val) {
  // An empty number input reads as "" — that means "not filled in", not "zero".
  // Fall back to the default so clearing the field cannot silently start
  // intercepting every tiny file; "intercept everything" must be typed as 0.
  if (val === '' || val === null || val === undefined) return DEFAULT_CONFIG.minSizeMB;
  // `Number()` maps more than numbers to 0: `false`, `' '` and `[]` all become 0,
  // and 0 is the one value that means the *opposite* of "not filled in" — it
  // intercepts every download. Only a real number or a numeric string may reach
  // the zero branch, so anything else falls back to the default instead of
  // flipping the setting.
  if (isCoercibleNonNumber(val)) return DEFAULT_CONFIG.minSizeMB;
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_CONFIG.minSizeMB;
  // A negative size is nonsense and must not silently become "intercept
  // everything": a user typing -5 to mean "never intercept" would get every
  // download hijacked. 0 stays the single documented spelling of "all".
  if (n < 0) return DEFAULT_CONFIG.minSizeMB;
  if (n === 0) return 0;
  return Math.min(MAX_MIN_SIZE_MB, n);
}

/** True when a raw min-size input is a usable value (used to reject before saving). */
export function isValidMinSize(val) {
  if (val === '' || val === null || val === undefined) return true;
  // `clampMinSizeMB()` falls back to the default for these, so accepting them here
  // would let the options page report "saved" while storing something else.
  if (isCoercibleNonNumber(val)) return false;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0;
}

/**
 * True when a raw poll-interval input is usable (used to reject before saving).
 *
 * An empty field still means "not filled in" (the default is stored), but a
 * zero or negative interval is nonsense and is refused with a message rather
 * than silently becoming the 1500 ms default — the same rule `isValidMinSize`
 * applies to a negative size.
 */
export function isValidPollInterval(val) {
  if (val === '' || val === null || val === undefined) return true;
  if (isCoercibleNonNumber(val)) return false;
  const n = Number(val);
  return Number.isFinite(n) && n > 0;
}

export function hasConfigChanges(changes) {
  for (const k of Object.keys(changes)) {
    if (Object.hasOwn(DEFAULT_CONFIG, k)) return true;
  }
  return false;
}

function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? !FALSEY_STRINGS_RE.test(trimmed) : fallback;
  }
  return fallback;
}

/**
 * Coerce an arbitrary (possibly corrupted or hand-edited) config fragment into
 * a fully populated, type-safe config object. Every consumer can then trust
 * `cfg.interceptEnabled` to be a boolean and `cfg.pollIntervalMs` to be a
 * clamped integer instead of re-validating at each call site.
 */
export function normalizeConfig(source) {
  const cfg = { ...DEFAULT_CONFIG };
  if (!source || typeof source !== 'object') return cfg;
  for (const [k, value] of Object.entries(source)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, k)) continue;
    if (STRING_KEYS.has(k)) {
      cfg[k] = typeof value === 'string' ? value : (value == null ? '' : String(value));
    } else if (BOOL_KEYS.has(k)) {
      cfg[k] = toBool(value, DEFAULT_CONFIG[k]);
    } else if (k === 'minSizeMB') {
      cfg[k] = clampMinSizeMB(value);
    } else if (k === 'pollIntervalMs') {
      cfg[k] = clampPollInterval(value);
    }
  }
  return cfg;
}

/** Merge a `storage.onChanged` patch into an already-normalized config object. */
export function applyStorageChanges(targetCfg, changes) {
  const patch = {};
  for (const [k, change] of Object.entries(changes)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, k)) continue;
    patch[k] = change?.newValue !== undefined ? change.newValue : DEFAULT_CONFIG[k];
  }
  // Re-normalize the merged object so a hand-edited or corrupted value can
  // never leak past this point as the wrong type.
  Object.assign(targetCfg, normalizeConfig({ ...targetCfg, ...patch }));
}

export function getErrorMessage(err, fallback) {
  if (typeof err === 'string' && err) return err;
  if (err && typeof err.message === 'string' && err.message) return err.message;
  return fallback;
}

export async function hasCookiePermission() {
  if (!ext.permissions?.contains) return false;
  try {
    return await ext.permissions.contains({ permissions: ['cookies'] });
  } catch {
    return false;
  }
}

/**
 * Read and normalise the config, propagating a storage failure to the caller.
 *
 * Deliberately the *only* config reader. There used to be a second one,
 * `getConfig()`, that substituted `DEFAULT_CONFIG` on failure; every production
 * caller had already migrated away from it because a substituted default is
 * destructive in both directions — cached, it pins the factory endpoint for the
 * life of the worker; used for one Save, it overwrites the user's real settings.
 * Leaving it exported invited a new caller to make that mistake, so it is gone:
 * callers that cannot read the config must decide what "unknown" means for them
 * (`background.js` and `popup.js` fail closed, `options.js` disables the form).
 */
export async function readConfig() {
  return normalizeConfig(await ext.storage.local.get(DEFAULT_CONFIG));
}

export async function saveConfig(partial) {
  await ext.storage.local.set(partial);
}
