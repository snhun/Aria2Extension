import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');
const DIST_DIR = path.join(ROOT, 'dist');
// Dot-entries are skipped wholesale below, so only plain names belong here.
const SKIP_NAMES = new Set(['manifest.base.json', 'Thumbs.db']);
const IGNORED_EXTENSIONS = new Set(['.map', '.md', '.log', '.bak', '.tmp', '.orig', '.rej']);

// Chrome Web Store and AMO both want 1-4 dot-separated integers in 0..65535 with
// no leading zeros. A looser regex here would pass CI and then fail at upload,
// after the artifacts had already been published.
const VERSION_PART_RE = /^(?:0|[1-9]\d*)$/;
function isValidVersion(version) {
  if (typeof version !== 'string') return false;
  const parts = version.split('.');
  if (parts.length < 1 || parts.length > 4) return false;
  return parts.every((part) => VERSION_PART_RE.test(part) && Number(part) <= 65535);
}

// Trim *first*: ` v1.2.3` used to fail while ` 1.2.3` and `v 1.2.3` passed, purely
// because the prefix strip ran before the whitespace strip.
const rawVersion = String(process.env.BUILD_VERSION || '1.0.0').trim().replace(/^v/i, '').trim();
if (!isValidVersion(rawVersion)) {
  throw new Error(`Invalid BUILD_VERSION: ${rawVersion} (expected 1-4 dot-separated integers, each 0-65535, no leading zeros)`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * The placeholder shape of a locale file, per key.
 *
 * `declared` is the placeholder index set; `used` is the `$n` references in the
 * message. Both are compared across locales so a translation that drops an
 * argument is caught at build time instead of shipping silently.
 */
function placeholderShape(messages) {
  const shape = new Map();
  for (const [key, entry] of Object.entries(messages)) {
    // The mapping, not just the key set: Chrome substitutes `$n` from
    // `placeholders[n].content`, so a translation that *swaps* two entries (rather
    // than dropping one) renders the wrong value — e.g. upload speed in the
    // download-speed slot — while the key sets still match exactly.
    const placeholders = entry?.placeholders ?? {};
    const declared = Object.keys(placeholders)
      .sort()
      .map((name) => `${name}=${String(placeholders[name]?.content ?? '')}`)
      .join(',');
    const used = [...new Set([...String(entry?.message ?? '').matchAll(/\$(\d+)/g)].map((m) => m[1]))].sort().join(',');
    shape.set(key, { declared, used });
  }
  return shape;
}

function validateLocales(localesDir, defaultLocale) {
  const langs = fs.readdirSync(localesDir, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name);
  if (!langs.length) throw new Error('No locale directories found');
  if (defaultLocale && !langs.includes(defaultLocale)) {
    throw new Error(`Missing default_locale directory: ${defaultLocale}`);
  }

  let baseLang = '';
  let baseKeys = null;
  let basePlaceholders = null;
  for (const lang of langs) {
    const file = path.join(localesDir, lang, 'messages.json');
    const data = readJson(file);
    const keys = new Set(Object.keys(data));
    for (const [key, entry] of Object.entries(data)) {
      if (!entry || typeof entry.message !== 'string' || !entry.message.trim()) {
        throw new Error(`Invalid or empty locale message: ${lang}.${key}`);
      }
      for (const match of entry.message.matchAll(/\$(\d+)/g)) {
        const idx = match[1];
        if (!entry.placeholders || !Object.hasOwn(entry.placeholders, idx)) {
          throw new Error(`Missing placeholder $${idx} in ${lang}.${key}`);
        }
      }
    }
    if (!baseKeys) {
      baseLang = lang;
      baseKeys = keys;
      basePlaceholders = placeholderShape(data);
    } else {
      const missing = [...baseKeys].filter(k => !keys.has(k));
      const extra = [...keys].filter(k => !baseKeys.has(k));
      if (missing.length || extra.length) {
        throw new Error(`Locale mismatch (${lang} vs ${baseLang}): missing=[${missing}] extra=[${extra}]`);
      }
      // Same keys is not the same message. A translator that drops `$3` from a
      // three-argument string silently loses data for that whole language, and
      // the key-set comparison above cannot see it.
      const shape = placeholderShape(data);
      const shapeProblems = [];
      for (const key of baseKeys) {
        const base = basePlaceholders.get(key);
        const mine = shape.get(key);
        if (!base || !mine) continue;
        if (base.declared !== mine.declared || base.used !== mine.used) {
          shapeProblems.push(`${key}: ${baseLang}=${base.declared} used=${base.used} / ${lang}=${mine.declared} used=${mine.used}`);
        }
      }
      if (shapeProblems.length) {
        throw new Error(`Locale placeholder mismatch (${lang} vs ${baseLang}):\n  ${shapeProblems.join('\n  ')}`);
      }
    }
  }
}

/** Every `__MSG_key__` in the manifest must resolve in the default locale. */
function validateManifestMessages(manifest, localesDir, defaultLocale) {
  const messages = readJson(path.join(localesDir, defaultLocale, 'messages.json'));
  const raw = JSON.stringify(manifest);
  for (const match of raw.matchAll(/__MSG_([A-Za-z0-9_@]+)__/g)) {
    if (!Object.hasOwn(messages, match[1])) {
      throw new Error(`Manifest references unknown locale message: ${match[1]}`);
    }
  }
}

/** Every file the manifest points at must actually exist in the packaged dir. */
function validateManifestAssets(outDir, manifest) {
  const refs = new Set();
  const iconRefs = [];
  const add = (value) => {
    if (typeof value === 'string' && value && !value.startsWith('__MSG_')) refs.add(value);
  };
  const addIcon = (declared, value) => {
    if (typeof value === 'string' && value && !value.startsWith('__MSG_')) {
      refs.add(value);
      iconRefs.push({ declared, value });
    }
  };
  for (const [size, value] of Object.entries(manifest.icons ?? {})) addIcon(size, value);
  for (const [size, value] of Object.entries(manifest.action?.default_icon ?? {})) addIcon(size, value);
  add(manifest.action?.default_popup);
  add(manifest.options_ui?.page);
  add(manifest.background?.service_worker);
  for (const script of manifest.background?.scripts ?? []) add(script);
  // `web_accessible_resources` entries are package paths the page hands to other
  // origins; a typo 404s at runtime with no build-time signal. Glob patterns
  // (`icons/*`) cannot be checked by existence, so they are skipped.
  for (const entry of manifest.web_accessible_resources ?? []) {
    for (const resource of entry?.resources ?? []) {
      if (typeof resource === 'string' && !/[*?]/.test(resource)) add(resource);
    }
  }

  for (const ref of refs) {
    // A manifest path is package-relative. `../../x.png` happens to exist on the
    // build machine, so a bare existsSync() would happily accept a reference the
    // browser can never load.
    if (path.isAbsolute(ref) || /^[a-z][a-z0-9+.-]*:/i.test(ref)) {
      throw new Error(`Manifest reference must be package-relative: ${ref}`);
    }
    const target = path.join(outDir, ref);
    if (!target.startsWith(outDir + path.sep)) {
      throw new Error(`Manifest reference escapes the package: ${ref}`);
    }
    if (!fs.existsSync(target)) {
      throw new Error(`Manifest references missing file: ${ref}`);
    }
  }

  for (const { declared, value } of iconRefs) {
    validatePngIcon(path.join(outDir, value), declared, value);
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// A complete PNG ends with a zero-length IEND chunk and its CRC.
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/**
 * A declared icon must be a real PNG of the declared size.
 *
 * `existsSync()` alone accepts a truncated or ASCII-corrupted file, and Chrome
 * refuses to load the whole extension with "Could not load icon" — a failure
 * that only surfaces on a user's machine, after the store accepted the upload.
 */
function validatePngIcon(file, declaredSize, ref) {
  const data = fs.readFileSync(file);
  const head = data.subarray(0, 24);
  if (head.length < 24 || !head.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`Icon ${ref} is not a PNG (bad signature)`);
  }
  // IHDR is always the first chunk: width and height are big-endian at 16/20.
  if (head.subarray(12, 16).toString('latin1') !== 'IHDR') {
    throw new Error(`Icon ${ref} has no leading IHDR chunk`);
  }
  const width = head.readUInt32BE(16);
  const height = head.readUInt32BE(20);
  const expected = Number(declaredSize);
  if (!Number.isFinite(expected) || width !== expected || height !== expected) {
    throw new Error(`Icon ${ref} is ${width}x${height}, but the manifest declares ${declaredSize}x${declaredSize}`);
  }
  // Reading only the header accepts a *truncated* file — signature and IHDR intact,
  // IDAT/CRC/IEND gone — which Chrome refuses with "Could not load icon" and which
  // is exactly the failure this validator documents itself as preventing.
  const hasIend = data.length >= 8 + 25 + PNG_IEND.length
    && data.subarray(data.length - PNG_IEND.length).equals(PNG_IEND);
  if (!hasIend) {
    throw new Error(`Icon ${ref} is truncated (no terminating IEND chunk)`);
  }
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name) || entry.name.startsWith('.')) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      if (IGNORED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        console.warn(`[build] Skipping stray file: ${path.relative(SRC_DIR, srcPath)}`);
        continue;
      }
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/** Recursively collect files with the given extension. */
function collectFiles(dir, extension, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, extension, out);
    } else if (path.extname(entry.name).toLowerCase() === extension) {
      out.push(full);
    }
  }
  return out;
}

// The lookbehind keeps `data-src=`/`data-href=` (lazy-loading and router
// attributes) out: without it the regex matched the *tail* of any attribute name
// ending in src/href and failed the build over a path that is never fetched by
// the page itself. The third alternative accepts the unquoted form, which is
// legal HTML and was previously invisible to this check.
const LOCAL_REF_RE = /(?<![\w-])(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
// `<!-- ... -->` comments are not markup. Scanning them made a commented-out
// reference fail the build, so the only fix was to delete a working comment.
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
function stripHtmlComments(html) {
  return html.replace(HTML_COMMENT_RE, '');
}
const ABSOLUTE_REF_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;
// A *network* URL in an extension page is not "absolute, therefore fine": MV3
// blocks remote script, and a remote stylesheet/image silently breaks the page
// (or leaks a request) instead of failing the build.
//
// `//` (protocol-relative) belongs here. It is a *network* reference — the page
// resolves it against the extension's own scheme and fetches it from another
// host — but `ABSOLUTE_REF_RE` treats it as "absolute, therefore local", so the
// two checks used to cancel each other out: `src="//cdn.example/x.js"` was
// skipped by checkRef() and not recognised by checkRemote(), and the build
// shipped a popup whose only script was blocked by `script-src 'self'`. One
// deleted character (`https:` -> `//`) was enough to turn a working package into
// a dead one, so the `//` form is rejected exactly like the scheme form.
const REMOTE_REF_RE = /^(?:(?:https?|wss?|ftp):|\/\/)/i;
// Only these tag/attribute pairs load a *subresource*, which is what the MV3 CSP
// governs. `<a href>` is a navigation (there is no `navigate-to` directive) and a
// `data:` image is perfectly legal, so neither may fail the build.
const SUBRESOURCE_REF_RE = /<(script|img|iframe|link|source|video|audio|track|embed|object)\b[^>]*?(?<![\w-])(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
// `srcset`/`imagesrcset` take a comma-separated candidate list, each a URL plus an
// optional descriptor. A remote candidate is blocked by the CSP exactly like a
// plain `src`, but the attribute name does not match `src`, so it needs its own
// scan.
const SRCSET_ATTR_RE = /(?<![\w-])(?:srcset|imagesrcset)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

/**
 * Split a `srcset` value into its candidate URLs, per the HTML candidate parser.
 *
 * The candidates are separated by commas, but a URL may itself contain one — a
 * `data:` URI always does (`data:image/png;base64,iVBORw0…`). Splitting on commas
 * therefore cut every inline image in half and then reported the tail
 * (`iVBORw0KGgo=`) as a missing relative asset, so a perfectly legal 1x/2x inline
 * icon failed the build. The spec's own algorithm collects *whitespace*-delimited
 * runs and only treats a trailing comma as the separator, which is what this does:
 *
 *   `a.png 1x, b.png 2x`        -> a.png, b.png
 *   `a.png, b.png`              -> a.png, b.png
 *   `data:image/png;base64,AA= 2x` -> data:image/png;base64,AA=   (comma kept)
 */
function parseSrcsetCandidates(value) {
  const urls = [];
  let expectUrl = true;
  for (const token of value.split(/\s+/)) {
    if (!token) continue;
    if (expectUrl) {
      let url = token;
      let terminated = false;
      while (url.endsWith(',')) {
        url = url.slice(0, -1);
        terminated = true;
      }
      if (url) urls.push(url);
      // A URL that carried its own separator comma has no descriptor, so the next
      // token starts the next candidate.
      expectUrl = terminated;
    } else if (token.endsWith(',')) {
      expectUrl = true;
    }
  }
  return urls;
}
// `url(...)` inside CSS (a packaged .css file, an inline <style>, or a style=""
// attribute) is a subresource too. Relative targets must exist; remote ones are
// dead under the shipped CSP.
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi;
const STYLE_BLOCK_RE = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
const STYLE_ATTR_RE = /(?<![\w-])style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
// `<base href>` retargets *every* relative reference on the page, so a remote base
// makes the whole page load from another origin even though each individual `src`
// still looks package-relative.
const BASE_HREF_RE = /<base\b[^>]*?(?<![\w-])href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

/**
 * Every relative asset a packaged page points at must actually ship next to it.
 * A typo here is invisible in review and only shows up as a blank popup.
 */
function validateHtmlAssets(outDir) {
  const problems = [];
  /** Resolve one reference the way the *page* would, then require it to exist. */
  const checkRef = (page, ref, label = '') => {
    if (!ref || ABSOLUTE_REF_RE.test(ref)) return;
    // A `data:` URI is self-contained: it is not a package path, and it is legal
    // under the MV3 CSP for images. `ABSOLUTE_REF_RE` already skips it on the
    // `src` path, but the srcset candidate parser hands the raw URL over directly,
    // so it must be excluded here too or an inline icon is reported as a missing
    // asset.
    if (/^data:/i.test(ref)) return;
    // A leading "/" in an extension page means the *package* root (the page is
    // served from the extension origin), so it must not be resolved against
    // the filesystem root — doing that reported a perfectly valid
    // `src="/icons/icon32.png"` as escaping the package.
    const clean = ref.split(/[?#]/)[0];
    if (!clean) return;
    const target = clean.startsWith('/')
      ? path.join(outDir, clean.replace(/^\/+/, ''))
      : path.resolve(path.dirname(page), clean);
    if (target !== outDir && !target.startsWith(outDir + path.sep)) {
      problems.push(`${path.relative(outDir, page)} -> ${ref}${label} (escapes the package)`);
    } else if (!fs.existsSync(target)) {
      problems.push(`${path.relative(outDir, page)} -> ${ref}${label}`);
    }
  };
  /** A remote subresource is blocked by the MV3 CSP; report it by owner tag. */
  const checkRemote = (page, ref, label) => {
    if (ref && REMOTE_REF_RE.test(ref)) {
      problems.push(`${path.relative(outDir, page)} -> ${label} ${ref} (remote subresource blocked by the MV3 CSP)`);
    }
  };

  for (const page of collectFiles(outDir, '.html')) {
    // Comments are not markup: scanning them failed the build over a reference
    // the browser never requests.
    const html = stripHtmlComments(fs.readFileSync(page, 'utf8'));
    for (const match of html.matchAll(LOCAL_REF_RE)) {
      checkRef(page, (match[1] ?? match[2] ?? match[3] ?? '').trim());
    }
    // A remote *subresource* is silently blocked by the MV3 CSP and leaves the page
    // broken with nothing in the console a reviewer would notice. Check only the
    // tag/attribute pairs that load one: a plain `<a href>` is a navigation and is
    // allowed, and `data:`/`blob:` sources are legal.
    for (const match of html.matchAll(SUBRESOURCE_REF_RE)) {
      checkRemote(page, (match[2] ?? match[3] ?? match[4] ?? '').trim(), `<${match[1].toLowerCase()}>`);
    }
    // Every srcset candidate, not just the first.
    for (const match of html.matchAll(SRCSET_ATTR_RE)) {
      for (const ref of parseSrcsetCandidates(match[1] ?? match[2] ?? '')) {
        checkRemote(page, ref, '<srcset>');
        checkRef(page, ref, ' (srcset)');
      }
    }
    // A remote <base href> silently repoints every relative reference.
    for (const match of html.matchAll(BASE_HREF_RE)) {
      const ref = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (ref && REMOTE_REF_RE.test(ref)) {
        problems.push(`${path.relative(outDir, page)} -> <base> ${ref} (remote base href would repoint every relative reference)`);
      }
    }
    // CSS references: inline <style> blocks and style="" attributes.
    for (const match of html.matchAll(STYLE_BLOCK_RE)) {
      checkCssUrls(page, match[1], 'style block');
    }
    for (const match of html.matchAll(STYLE_ATTR_RE)) {
      checkCssUrls(page, match[1] ?? match[2] ?? '', 'style attribute');
    }
  }
  // Packaged stylesheets carry `url(...)` too, and a missing font or a remote
  // image is just as dead there.
  for (const css of collectFiles(outDir, '.css')) {
    checkCssUrls(css, fs.readFileSync(css, 'utf8'), 'css');
  }
  if (problems.length) {
    throw new Error(`HTML references missing assets:\n  ${problems.join('\n  ')}`);
  }

  function checkCssUrls(owner, css, label) {
    if (!css) return;
    for (const match of css.matchAll(CSS_URL_RE)) {
      const ref = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      // `data:`/`blob:`/`#fragment` are self-contained or local, and a bare
      // `url(#grad)` is an SVG reference.
      if (!ref || ref.startsWith('#')) continue;
      checkRemote(owner, ref, `url() in ${label}`);
      checkRef(owner, ref, ` (${label})`);
    }
  }
}

/** ES modules are validated by piping the source through `node --check`. */
function validateScriptSyntax(outDir) {
  for (const file of collectFiles(outDir, '.js')) {
    try {
      execFileSync(process.execPath, ['--input-type=module', '--check'], {
        input: fs.readFileSync(file, 'utf8'),
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      const detail = String(err.stderr || err.message).trim().split('\n').slice(0, 4).join('\n');
      throw new Error(`Syntax error in ${path.relative(outDir, file)}:\n${detail}`);
    }
  }
}

// Static `import`/`export … from`, side-effect `import '…'`, and dynamic `import('…')`.
// The dynamic form is matched separately because it is a call, not a declaration.
const STATIC_IMPORT_RE = /(?:^|[\s;])(?:import|export)\s+(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

// Named-binding forms. `export *` re-exports everything and cannot be checked
// statically, so it is detected separately and skips the binding comparison.
const IMPORT_BINDINGS_RE = /\bimport\s+(?:([\w$]+)\s*,?\s*)?(?:\*\s*as\s+[\w$]+\s*)?(?:\{([^}]*)\})?\s*from\s*['"]([^'"]+)['"]/g;
const REEXPORT_BINDINGS_RE = /\bexport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;
const EXPORT_STAR_RE = /\bexport\s*\*\s*(?:as\s+[\w$]+\s*)?from\s*['"]/;
const EXPORT_NAMES_RE = /\bexport\s+(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s+([\w$]+)/g;
// `export const A = 1, B = 2;` declares more than one name.
const EXPORT_DECL_RE = /\bexport\s+(?:const|let|var)\s+([^;]+)/g;
// `export default function/class/expr` — none of the name patterns above match it.
const EXPORT_DEFAULT_RE = /\bexport\s+default\b/;
const EXPORT_LIST_RE = /\bexport\s*\{([^}]*)\}/g;

/**
 * Strip comments and string/template literals before scanning for imports and
 * exports.
 *
 * Without this, a commented-out or merely *quoted* example
 * (`// import { old } from './lib/ext.js'`) is treated as a real binding and
 * fails the build for a file that is perfectly fine.
 */
/**
 * Where a `/` may start a regex literal rather than a division.
 *
 * JavaScript's own lexer decides this from the previous *token*: after a value
 * (identifier, literal, `)`, `]`) a `/` divides, and after an operator, a keyword
 * or an opening bracket it starts a regex. These are the keywords after which a
 * regex may begin; every other identifier counts as a value.
 */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await'
]);

/** Index just past the string/template literal that starts at `start`. */
function skipStringLiteral(source, start) {
  const quote = source[start];
  let i = start + 1;
  const n = source.length;
  while (i < n) {
    if (source[i] === '\\') { i += 2; continue; }
    if (source[i] === quote) return i + 1;
    i++;
  }
  return n;
}

/** Index just past the regex literal that starts at `start`. */
function skipRegexLiteral(source, start) {
  let i = start + 1;
  const n = source.length;
  let inClass = false;
  while (i < n) {
    const c = source[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '\n') return i; // unterminated: a regex cannot span lines
    if (inClass) {
      if (c === ']') inClass = false;
    } else if (c === '[') {
      inClass = true;
    } else if (c === '/') {
      i++;
      while (i < n && /[a-z]/i.test(source[i])) i++;
      return i;
    }
    i++;
  }
  return n;
}

/**
 * Split a module source into the parts the validators must treat differently.
 *
 * The three scanners below (`stripComments`, `stripCommentsAndStrings`,
 * `maskCommentsAndStrings`) used to each walk the text with their own quote
 * handling and no notion of a regex literal. That made `/['"]/` look like the
 * start of a string: everything after it was swallowed as literal content, every
 * later `export` disappeared from `collectExportNames()`, and the build failed
 * naming four innocent importers ("no export named 'ext'"). A quote character
 * inside a regex is ordinary in any text-handling module, so the walk is shared
 * and regex-aware.
 *
 * `kind` is `code` for real code, `comment` for `//` and block comments, and
 * `literal` for string/template/regex contents.
 */
function scanModuleSource(source) {
  const parts = [];
  const n = source.length;
  let i = 0;
  let codeStart = 0;
  // The last significant code character, used to decide `/` vs regex.
  let lastSignificant = '';
  let lastWord = '';
  const pushCode = (end) => {
    if (end > codeStart) parts.push({ kind: 'code', start: codeStart, end });
  };
  while (i < n) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      pushCode(i);
      const start = i;
      while (i < n && source[i] !== '\n') i++;
      parts.push({ kind: 'comment', start, end: i });
      codeStart = i;
      continue;
    }
    if (c === '/' && next === '*') {
      pushCode(i);
      const start = i;
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      parts.push({ kind: 'comment', start, end: i });
      codeStart = i;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      pushCode(i);
      const start = i;
      i = skipStringLiteral(source, i);
      parts.push({ kind: 'literal', start, end: i });
      codeStart = i;
      lastSignificant = '"';
      lastWord = '';
      continue;
    }
    if (c === '/' && regexMayStart(lastSignificant, lastWord)) {
      pushCode(i);
      const start = i;
      i = skipRegexLiteral(source, i);
      parts.push({ kind: 'literal', start, end: i });
      codeStart = i;
      lastSignificant = '"';
      lastWord = '';
      continue;
    }
    if (/[\w$]/.test(c)) {
      const start = i;
      while (i < n && /[\w$]/.test(source[i])) i++;
      lastWord = source.slice(start, i);
      lastSignificant = lastWord;
      continue;
    }
    if (!/\s/.test(c)) {
      lastSignificant = c;
      lastWord = '';
    }
    i++;
  }
  pushCode(n);
  return parts;
}

/** True when a `/` at this point starts a regex literal rather than dividing. */
function regexMayStart(lastSignificant, lastWord) {
  if (!lastSignificant) return true;
  if (/[\w$]/.test(lastSignificant)) return REGEX_PRECEDING_KEYWORDS.has(lastWord);
  // A closing bracket ends a value, so `/` divides. An opening one starts an
  // expression, so `/` is a regex.
  return lastSignificant !== ')' && lastSignificant !== ']';
}

/** Concatenate the parts of the given kinds, in source order. */
function joinParts(source, parts, kinds, { mask = false } = {}) {
  let out = '';
  for (const part of parts) {
    const text = source.slice(part.start, part.end);
    if (kinds.has(part.kind)) {
      out += mask ? text.replace(/[^\n]/g, ' ') : text;
    } else if (mask && part.kind === 'literal') {
      // Keep the delimiters so the result stays shape-parseable, blank the rest.
      out += text[0] + text.slice(1, -1).replace(/[^\n]/g, ' ') + (text.length > 1 ? text[text.length - 1] : '');
    }
  }
  return out;
}

/** Comments removed, string and regex literals kept. */
function stripComments(source) {
  return joinParts(source, scanModuleSource(source), new Set(['code', 'literal']));
}

/** Comments removed and string/regex contents replaced by an empty literal. */
function stripCommentsAndStrings(source) {
  let out = '';
  for (const part of scanModuleSource(source)) {
    if (part.kind === 'code') out += source.slice(part.start, part.end);
    else if (part.kind === 'literal') out += `${source[part.start]}${source[part.start]}`;
  }
  return out;
}

/**
 * Blank out comments *and* literal contents while preserving every offset.
 *
 * `validateModuleImports` needs this rather than `stripComments`: it scans for
 * `import … from '<spec>'`, so the specifier must be read back out of the original
 * text — but a string that merely *contains* import-shaped text
 * (`const HELP = " import { x } from './old.js' "`) is not a dependency and used to
 * fail the build for a valid file. Masking in place keeps offsets aligned, so a
 * match on the masked copy can be re-read from the source at the same index.
 *
 * Comments and literal contents both become spaces, and newlines are preserved so
 * line numbers stay meaningful in any error message derived from the result.
 */
function maskCommentsAndStrings(source) {
  const chars = source.split('');
  for (const part of scanModuleSource(source)) {
    if (part.kind === 'code') continue;
    // Keep a literal's delimiters (they are syntactic), blank everything inside;
    // a comment is blanked whole.
    const from = part.kind === 'literal' ? part.start + 1 : part.start;
    const to = part.kind === 'literal' ? part.end - 1 : part.end;
    for (let k = from; k < to && k < chars.length; k++) {
      if (chars[k] !== '\n') chars[k] = ' ';
    }
  }
  return chars.join('');
}

/**
 * The offsets covered by comments and by string/regex *contents*.
 *
 * `maskCommentsAndStrings` answers "is this text code?" by blanking, which is
 * right for the import/export scanners (their syntax lives in code and the
 * specifier is read back out of the raw source). It is wrong for the i18n scan:
 * a `t('key')` call's argument *is* a string literal, so blanking literal
 * contents erases the very key being checked. There the question is only "does
 * this match start outside a comment or another literal?", which needs ranges
 * rather than a rewritten string.
 */
function ignoredRanges(source) {
  const ranges = [];
  for (const part of scanModuleSource(source)) {
    if (part.kind === 'comment') ranges.push([part.start, part.end]);
    else if (part.kind === 'literal') ranges.push([part.start + 1, part.end - 1]);
  }
  return ranges;
}

/** True when `index` falls inside one of the `[start, end)` ranges. */
function inRanges(ranges, index) {
  // The ranges are produced in source order, so a linear scan from the end is
  // cheap and correct for the handful a module contains.
  for (let i = ranges.length - 1; i >= 0; i--) {
    const [start, end] = ranges[i];
    if (index >= start && index < end) return true;
    if (index >= end) break;
  }
  return false;
}

/**
 * The set of names a module actually exports.
 *
 * `export * from` makes the names unknowable without resolving the whole
 * re-export graph, so it is reported as `hasStar` and the caller skips the
 * comparison rather than risking a false positive that blocks every build.
 */
function collectExportNames(source) {
  const code = stripCommentsAndStrings(source);
  const names = new Set();
  for (const match of code.matchAll(EXPORT_NAMES_RE)) names.add(match[1]);
  // `export const A = 1, B = 2;` — collect every top-level declarator name.
  for (const match of code.matchAll(EXPORT_DECL_RE)) {
    for (const part of match[1].split(',')) {
      const id = /^\s*([\w$]+)\s*(?:=|$)/.exec(part);
      if (id) names.add(id[1]);
    }
  }
  if (EXPORT_DEFAULT_RE.test(code)) names.add('default');
  // `export { a, b as c }` — the *exported* name is the one after `as`.
  for (const match of code.matchAll(EXPORT_LIST_RE)) {
    for (const entry of match[1].split(',')) {
      const part = entry.trim();
      if (!part) continue;
      const alias = /\bas\s+([\w$]+)$/.exec(part);
      names.add(alias ? alias[1] : part.replace(/\s+/g, ''));
    }
  }
  return { names, hasStar: EXPORT_STAR_RE.test(code) };
}

/** The named bindings one module imports from `specifier`. */
function collectImportBindings(rawSource, specifier) {
  // Only *real* import statements count. Matching against the raw text (comments
  // stripped) treated a string that merely quotes an example as a dependency —
  // `const HELP = "import { oldHelper } from './lib/ext.js';"` failed the build
  // naming an export nobody imports. The masked copy blanks comments and literal
  // contents while preserving offsets, so an `import` keyword inside a string is
  // gone but every real statement stays at the same index. The specifier itself
  // is read back from `rawSource` at the matched position, because the mask has
  // blanked it out.
  const source = maskCommentsAndStrings(rawSource);
  const names = new Set();
  let hasDefault = false;
  const realSpecifier = (match) => {
    const original = rawSource.slice(match.index, match.index + match[0].length);
    // The last quoted run in the statement is the module specifier.
    const quoted = [...original.matchAll(/['"]([^'"]*)['"]/g)];
    return quoted.length ? quoted[quoted.length - 1][1] : '';
  };
  for (const match of source.matchAll(IMPORT_BINDINGS_RE)) {
    if (realSpecifier(match) !== specifier) continue;
    if (match[1]) hasDefault = true;
    for (const entry of (match[2] ?? '').split(',')) {
      const part = entry.trim();
      if (!part) continue;
      // `a as b` imports the *exported* name `a`.
      const alias = /^([\w$]+)\s+as\s+[\w$]+$/.exec(part);
      names.add(alias ? alias[1] : part);
    }
  }
  for (const match of source.matchAll(REEXPORT_BINDINGS_RE)) {
    if (realSpecifier(match) !== specifier) continue;
    for (const entry of match[1].split(',')) {
      const part = entry.trim();
      if (!part) continue;
      const alias = /^([\w$]+)\s+as\s+[\w$]+$/.exec(part);
      names.add(alias ? alias[1] : part);
    }
  }
  return { names, hasDefault };
}

/**
 * Syntax checking does not resolve module specifiers, so a renamed file would
 * only fail later as "Failed to load extension" inside the browser.
 *
 * Two shapes are easy to miss and both are fatal at runtime:
 *   * a **bare** specifier (`'lib/i18n.js'`) — there is no import map in an
 *     extension page, so it throws "Failed to resolve module specifier" the
 *     moment the page loads;
 *   * a **dynamic** import, which only fails when that line runs — possibly
 *     months after release, on a code path nobody exercised.
 */
function validateModuleImports(outDir) {
  const problems = [];
  for (const file of collectFiles(outDir, '.js')) {
    const raw = fs.readFileSync(file, 'utf8');
    // Comments *and* string-literal contents are masked first: neither a
    // commented-out example nor one merely *quoted* in a string
    // (`const HELP = " import { x } from './old.js' "`) is a real dependency, and
    // treating it as one failed the build for a valid file while "checking" a
    // module the page never loads. The mask preserves offsets, so the real
    // specifier is read back out of `raw` at the matched position.
    const source = maskCommentsAndStrings(raw);
    const specs = new Set();
    for (const re of [STATIC_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
      for (const match of source.matchAll(re)) {
        // Re-run the same pattern on the *original* slice so the blanked contents
        // are replaced by the real specifier text.
        const original = raw.slice(match.index, match.index + match[0].length);
        const real = re.exec(original);
        const spec = real?.[1] ?? '';
        // An empty specifier is not resolvable; let the browser reject it rather
        // than reporting a misleading path.
        if (spec) specs.add(spec);
        re.lastIndex = 0;
      }
    }
    for (const spec of specs) {
      // A scheme (http:, data:, chrome:) is not ours to resolve.
      if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) continue;
      if (!spec.startsWith('.') && !spec.startsWith('/')) {
        problems.push(`${path.relative(outDir, file)} -> ${spec} (bare specifier, no import map)`);
        continue;
      }
      const target = spec.startsWith('/')
        ? path.join(outDir, spec.replace(/^\/+/, ''))
        : path.resolve(path.dirname(file), spec);
      if (!target.startsWith(outDir + path.sep) || !fs.existsSync(target)) {
        problems.push(`${path.relative(outDir, file)} -> ${spec}`);
        continue;
      }
      // Resolving the file is not enough. A *renamed export* leaves every
      // importer throwing "does not provide an export named ..." the moment the
      // page loads, while the build stays green because the file still exists.
      const exported = collectExportNames(fs.readFileSync(target, 'utf8'));
      if (exported.hasStar) continue;
      // `raw`, not the masked `source`: collectImportBindings matches the real
      // specifier text, which the mask has blanked out. It strips comments itself.
      const imported = collectImportBindings(raw, spec);
      if (imported.hasDefault && !exported.names.has('default')) {
        problems.push(`${path.relative(outDir, file)} -> ${spec} (no default export)`);
      }
      for (const name of imported.names) {
        if (!exported.names.has(name)) {
          problems.push(`${path.relative(outDir, file)} -> ${spec} (no export named '${name}')`);
        }
      }
    }
  }
  if (problems.length) {
    throw new Error(`Unresolved module imports:\n  ${problems.join('\n  ')}`);
  }
}

// Literal `t('key')` calls and data-i18n attributes are the statically
// checkable subset of locale lookups.
const LITERAL_T_CALL_RE = /\bt\(\s*['"]([A-Za-z0-9_]+)['"]/g;
const I18N_ATTR_RE = /data-i18n(?:-placeholder|-title)?="([A-Za-z0-9_]+)"/g;

/**
 * Every locale key used from JS or HTML must exist, otherwise `t()` silently
 * renders the raw key ("toastFooBar") to the user. Only literal keys can be
 * checked statically; computed keys (`t(errorKey)`) are covered by the locale
 * parity check in validateLocales().
 */
function validateI18nKeys(outDir, localesDir, defaultLocale) {
  const messages = readJson(path.join(localesDir, defaultLocale, 'messages.json'));
  const missing = new Set();
  const files = [...collectFiles(outDir, '.js'), ...collectFiles(outDir, '.html')];
  for (const file of files) {
    const raw = fs.readFileSync(file, 'utf8');
    // Comments are not code. A `// TODO: replace t('oldKey')` note used to fail
    // the build naming a key nobody calls, and the only fix was to delete the
    // comment — the same class of false positive `validateModuleImports` already
    // guards against.
    //
    // A *string* that documents a call (`"call t('someKey') to render"`) is not
    // a lookup either, but its contents cannot simply be blanked the way the
    // import scanner blanks them: the key in a real `t('key')` call is itself a
    // string literal. So the match is kept and only its *start* is tested — a
    // real call begins in code, a documented one begins inside another literal.
    const source = file.endsWith('.html') ? stripHtmlComments(raw) : raw;
    const ranges = file.endsWith('.html') ? [] : ignoredRanges(raw);
    for (const re of [LITERAL_T_CALL_RE, I18N_ATTR_RE]) {
      for (const match of source.matchAll(re)) {
        // `#define`-style lookbehind is not available on the match object, so
        // check the character before the match: `t` must not itself be inside a
        // string. The regex anchors on `\bt(`, so testing its index is enough.
        if (ranges.length && inRanges(ranges, match.index)) continue;
        if (!Object.hasOwn(messages, match[1])) {
          missing.add(`${match[1]} (${path.relative(outDir, file)})`);
        }
      }
    }
  }
  if (missing.size) {
    throw new Error(`Missing locale keys:\n  ${[...missing].join('\n  ')}`);
  }
}

/**
 * Manifest fields Chrome rejects at load time, checked before packaging.
 *
 * These are the failures a store review catches *after* upload: the artifact is
 * accepted by the packaging step, then refused by the browser.
 */
function validateManifestSemantics(manifest, label) {
  if (manifest.manifest_version !== 3) {
    throw new Error(`${label}: manifest_version must be 3 (got ${manifest.manifest_version})`);
  }
  const csp = manifest.content_security_policy?.extension_pages;
  if (typeof csp !== 'string' || !csp.trim()) {
    throw new Error(`${label}: content_security_policy.extension_pages is required for MV3`);
  }
  // Chrome validates only a few directives for remote/inline code
  // (csp_validator.cc: script-src, object-src, worker-src; `default-src` is
  // explicitly ignored). Applying the allowlist to *every* directive rejects
  // perfectly legal policies such as `style-src 'self' 'unsafe-inline'`, which
  // is the normal way to keep an inline <style> block working.
  const VALIDATED_DIRECTIVES = new Set(['script-src', 'object-src', 'worker-src']);
  for (const directive of csp.split(';')) {
    const parts = directive.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const name = parts[0].toLowerCase();
    if (!VALIDATED_DIRECTIVES.has(name)) continue;
    for (const source of parts.slice(1)) {
      const lower = source.toLowerCase();
      const allowed = lower === "'self'" || lower === "'none'" || lower === "'wasm-unsafe-eval'"
        || /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/?$/.test(lower);
      if (!allowed) {
        throw new Error(`${label}: CSP directive ${name} contains a source MV3 rejects: ${source}`);
      }
    }
  }
  if (manifest.background?.service_worker && manifest.background?.scripts) {
    throw new Error(`${label}: background must not declare both service_worker and scripts`);
  }
}

const baseManifest = readJson(path.join(SRC_DIR, 'manifest.base.json'));
validateLocales(path.join(SRC_DIR, '_locales'), baseManifest.default_locale);
validateManifestMessages(baseManifest, path.join(SRC_DIR, '_locales'), baseManifest.default_locale);
// `background` is owned by each target below (Chromium needs a service_worker,
// Firefox needs scripts), so a declaration in the base template is silently
// discarded by the spread. Fail loudly instead: it is either a leftover or a
// contradiction, and both mean the author's intent is not what ships.
if (Object.hasOwn(baseManifest, 'background')) {
  throw new Error('manifest.base.json must not declare `background`: each build target defines its own');
}
baseManifest.version = rawVersion;

const TARGETS = {
  'Aria2-Download-Chromium': {
    ...baseManifest,
    minimum_chrome_version: '109',
    background: {
      service_worker: 'background.js',
      type: 'module'
    }
  },
  'Aria2-Download-Firefox': {
    ...baseManifest,
    background: {
      scripts: ['background.js'],
      type: 'module'
    },
    browser_specific_settings: {
      gecko: {
        id: 'aria2-download@local.extension',
        strict_min_version: '121.0',
        data_collection_permissions: {
          required: ['none']
        }
      }
    }
  }
};

fs.rmSync(DIST_DIR, { recursive: true, force: true });

for (const [folderName, manifest] of Object.entries(TARGETS)) {
  const outDir = path.join(DIST_DIR, folderName);
  copyDir(SRC_DIR, outDir);
  validateManifestSemantics(manifest, folderName);
  validateManifestAssets(outDir, manifest);
  validateHtmlAssets(outDir);
  validateScriptSyntax(outDir);
  validateModuleImports(outDir);
  validateI18nKeys(outDir, path.join(SRC_DIR, '_locales'), manifest.default_locale);
  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8'
  );
  console.log(`[build] Generated ${folderName} (v${manifest.version}) -> ${outDir}`);
}
