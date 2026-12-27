import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');
const DIST_DIR = path.join(ROOT, 'dist');
// Dot-entries are skipped wholesale below, so only plain names belong here.
const SKIP_NAMES = new Set(['manifest.base.json', 'Thumbs.db']);
const IGNORED_EXTENSIONS = new Set(['.map', '.md', '.txt', '.log', '.bak', '.tmp', '.orig', '.rej']);

// Chrome Web Store and AMO both want 1-4 dot-separated integers in 0..65535 with
// no leading zeros. A looser regex here would pass CI and then fail at upload,
// after the artifacts had already been published.
const VERSION_PART_RE = /^(?:0|[1-9]\d*)$/;
function isValidVersion(version) {
  if (typeof version !== 'string') return false;
  const parts = version.split('.');
  if (parts.length > 4) return false;
  return parts.every((part) => VERSION_PART_RE.test(part) && Number(part) <= 65535);
}

// Trim *first*: ` v1.2.3` used to fail while ` 1.2.3` and `v 1.2.3` passed, purely
// because the prefix strip ran before the whitespace strip.
const rawVersion = String(process.env.BUILD_VERSION || '1.0.0').trim().replace(/^v/i, '').trim();
if (!isValidVersion(rawVersion)) {
  // A rejected version must not leave the *previous* build's dist/ in place: the
  // next hand-rolled `zip` would then package an old version under the impression
  // that this run produced it.
  failBuild();
  throw new Error(`Invalid BUILD_VERSION: ${rawVersion} (expected 1-4 dot-separated integers, each 0-65535, no leading zeros)`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Remove `dist/` so a failed run leaves nothing a hand-rolled `zip` could ship. */
function failBuild() {
  fs.rmSync(path.join(ROOT, 'dist'), { recursive: true, force: true });
  console.error('[build] Failed; dist/ removed so no partial or stale package can be shipped.');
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
  /**
   * Register one icon reference.
   *
   * `declared` is the size from the dictionary key, or `null` for the
   * single-path form (`"default_icon": "icons/icon32.png"`), which Chrome
   * documents as legal. Iterating that form with `Object.entries()` walks the
   * *characters* of the string, so `default_icon: "icons/icon32.png"` was
   * checked as the paths `i`, `c`, `o`, … and the build failed with
   * "Manifest references missing file: i" on a perfectly valid package.
   */
  const addIcon = (declared, value) => {
    if (typeof value === 'string' && value && !value.startsWith('__MSG_')) {
      refs.add(value);
      iconRefs.push({ declared, value });
    }
  };
  const addIconMap = (icons) => {
    if (typeof icons === 'string') {
      addIcon(null, icons);
      return;
    }
    if (!icons || typeof icons !== 'object') return;
    for (const [size, value] of Object.entries(icons)) addIcon(size, value);
  };
  addIconMap(manifest.icons);
  addIconMap(manifest.action?.default_icon);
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
  // The remaining manifest keys whose value is a package path. Each one is a
  // dead reference that only surfaces in the browser — a content script that
  // silently never runs, a sandbox page that cannot load — so a typo has to
  // fail here instead.
  for (const script of manifest.content_scripts ?? []) {
    for (const file of script?.js ?? []) add(file);
    for (const file of script?.css ?? []) add(file);
  }
  for (const page of manifest.sandbox?.pages ?? []) add(page);
  add(manifest.side_panel?.default_path);
  add(manifest.devtools_page);
  for (const resource of manifest.declarative_net_request?.rule_resources ?? []) add(resource?.path);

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
 *
 * `declaredSize` is `null` for the single-path `default_icon` form, where the
 * manifest names no size: the file still has to be a complete PNG, there is
 * simply nothing to compare its dimensions against.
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
  if (declaredSize !== null) {
    const expected = Number(declaredSize);
    if (!Number.isFinite(expected) || width !== expected || height !== expected) {
      throw new Error(`Icon ${ref} is ${width}x${height}, but the manifest declares ${declaredSize}x${declaredSize}`);
    }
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

// `<!-- ... -->` comments are not markup. Scanning them made a commented-out
// reference fail the build, so the only fix was to delete a working comment.
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
function stripHtmlComments(html) {
  return html.replace(HTML_COMMENT_RE, '');
}

/**
 * Every start tag in an HTML document, with its attributes parsed.
 *
 * The previous implementation scanned attributes with regular expressions, and
 * that approach cannot be made correct: `[^>]*?` cannot cross a `>`, yet `>` is
 * legal inside a quoted attribute value. One `>` earlier in the same tag —
 * `<script data-info="1 > 0" src="//evil.example/x.js">`, or a genuine media
 * query like `<link media="(width > 600px)" href="//cdn/x.css">` — made the whole
 * tag invisible to the remote-subresource check, so a package whose script the
 * CSP blocks built cleanly. Four extra characters re-opened exactly the hole the
 * `//` fix had just closed.
 *
 * This is a real (if small) tag tokenizer: it walks the markup, honours quoted
 * attribute values, skips comments and raw-text element bodies, and returns
 * `{ name, attrs }` per start tag. Callers decide which attributes matter instead
 * of relying on one regex covering every tag.
 */
const RAW_TEXT_ELEMENTS = new Set([
  'script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed',
  'noframes', 'plaintext'
]);

function parseStartTags(html) {
  const tags = [];
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    i = lt;
    // Comments, doctypes, CDATA and closing tags are not start tags.
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html[i + 1] === '!' || html[i + 1] === '/' || html[i + 1] === '?') {
      const end = html.indexOf('>', i);
      i = end === -1 ? n : end + 1;
      continue;
    }
    const nameMatch = /^<([a-zA-Z][^\s/>]*)/.exec(html.slice(i, i + 64));
    if (!nameMatch) { i++; continue; }
    const name = nameMatch[1].toLowerCase();
    let j = i + nameMatch[0].length;
    const attrs = Object.create(null);
    // Walk the attributes. A quoted value may contain `>`, `/` and newlines; the
    // tag ends at the first `>` that is *outside* one.
    while (j < n) {
      while (j < n && /[\s/]/.test(html[j])) j++;
      if (j >= n) break;
      if (html[j] === '>') { j++; break; }
      // Attribute name.
      const attrName = /^[^\s=/>]+/.exec(html.slice(j, j + 256));
      if (!attrName) { j++; continue; }
      const attr = attrName[0].toLowerCase();
      j += attrName[0].length;
      while (j < n && /\s/.test(html[j])) j++;
      let value = '';
      if (html[j] === '=') {
        j++;
        while (j < n && /\s/.test(html[j])) j++;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const close = html.indexOf(quote, j + 1);
          value = html.slice(j + 1, close === -1 ? n : close);
          j = close === -1 ? n : close + 1;
        } else {
          const bare = /^[^\s>]*/.exec(html.slice(j, j + 2048));
          value = bare[0];
          j += bare[0].length;
        }
      }
      // The first occurrence wins, matching how a browser resolves a duplicate.
      if (!(attr in attrs)) attrs[attr] = value;
    }
    const tag = { name, attrs, body: '' };
    tags.push(tag);
    i = j;
    if (RAW_TEXT_ELEMENTS.has(name)) {
      // The element's content is text, not markup, so a `<` inside it never opens
      // a tag. Skipping to the close tag is what keeps a CSS comment such as
      // `/* replaced the old <img src="icons/old-logo.png"> markup */` from
      // becoming a phantom start tag that fails the build over a reference the
      // browser never requests. `<style>` bodies are scanned separately, as CSS,
      // further down.
      const close = html.toLowerCase().indexOf(`</${name}`, j);
      if (close === -1) {
        tag.body = html.slice(j);
        i = n;
      } else {
        // The element's text content, kept so a caller can tell an inline
        // `<script>` from an empty one.
        tag.body = html.slice(j, close);
        const gt = html.indexOf('>', close);
        i = gt === -1 ? n : gt + 1;
      }
    }
  }
  return tags;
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
// Which attributes of which element load a *subresource*, i.e. are governed by
// the MV3 CSP. `<a href>` is a navigation (there is no `navigate-to` directive) and
// a `data:` image is legal, so neither may fail the build.
//
// The map is keyed by element so an attribute is only enforced where it really
// fetches: `href` on `<a>` is navigation, `href` on `<link>` is a stylesheet.
// Elements whose subresource attributes the old regex tag list omitted
// (`<object data>`, `<video poster>`, `<input type=image src>`) are included —
// `<object>` in particular is dead under `object-src 'none'`, and the build is the
// only place that can say so.
const SUBRESOURCE_ATTRS = Object.freeze({
  script: ['src'],
  img: ['src', 'srcset'],
  iframe: ['src'],
  frame: ['src'],
  link: ['href'],
  source: ['src', 'srcset'],
  video: ['src', 'poster'],
  audio: ['src'],
  track: ['src'],
  embed: ['src'],
  object: ['data'],
  input: ['src'],
  image: ['href', 'xlink:href'],
  use: ['href', 'xlink:href']
});
// `srcset`-bearing attributes, wherever they appear.
const SRCSET_ATTRS = new Set(['srcset', 'imagesrcset']);
// Every attribute that may name a package file. Used for the existence check,
// which (unlike the CSP check) applies to navigations too: a broken `<a href>`
// inside the popup is just as dead as a broken `<img src>`.
const LOCAL_REF_ATTRS = new Set([
  'src', 'href', 'poster', 'data', 'xlink:href', 'action', 'formaction',
  'manifest', 'background', 'content'
]);

/**
 * Split a `srcset` value into its candidate URLs, per the HTML candidate parser.
 *
 * The algorithm is the spec's own, and the details matter in both directions:
 *
 *   * a candidate's URL is a run of *non-whitespace*, and only a URL that ends
 *     with a comma is a separator. A comma *inside* a URL is therefore ordinary
 *     content: `data:image/png;base64,AAAA` is one URL (splitting it produced a
 *     bogus second candidate `AAAA` that was then reported as a missing file),
 *     and so is `icons/a,b.png`.
 *   * a descriptor run ends at the first comma, so `a.png 1x,b.png 2x` is two
 *     candidates even with no space after the comma — that form used to arrive as
 *     one token and `b.png` was never checked, including its remote form, which
 *     bypassed the `//` rule entirely.
 */
function parseSrcsetCandidates(value) {
  const urls = [];
  let i = 0;
  const n = value.length;
  while (i < n) {
    // 1. Skip separators (whitespace and commas).
    while (i < n && /[\s,]/.test(value[i])) i++;
    if (i >= n) break;
    // 2. The URL is the run up to the next whitespace.
    const start = i;
    while (i < n && !/\s/.test(value[i])) i++;
    let url = value.slice(start, i);
    // 3. A URL ending in a comma is its own candidate, with no descriptors.
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
      if (url) urls.push(url);
      continue;
    }
    if (url) urls.push(url);
    // 4. Otherwise skip the descriptors, up to the comma that ends the candidate.
    let depth = 0;
    while (i < n) {
      const c = value[i];
      if (c === '(') depth++;
      else if (c === ')' && depth > 0) depth--;
      else if (c === ',' && depth === 0) { i++; break; }
      i++;
    }
  }
  return urls;
}
// `url(...)` inside CSS (a packaged .css file, an inline <style>, or a style=""
// attribute) is a subresource too. Relative targets must exist; remote ones are
// dead under the shipped CSP.
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi;
// `@import "x.css"` (the string form, no `url()`) loads a stylesheet exactly like
// `@import url("x.css")`, and it was never scanned: a remote import shipped, and a
// missing local one shipped as a silently unstyled page.
const CSS_IMPORT_RE = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)')/gi;
// `image-set("a.png" 1x, "b.png" 2x)` is the CSS equivalent of `srcset`: the
// strings inside it are subresource URLs, and they are *not* wrapped in `url()`,
// so the scan above never saw them. A missing file there is a silently blank
// background exactly like a broken `url()`.
const CSS_IMAGE_SET_RE = /\b(?:-webkit-)?image-set\(([^)]*)\)/gi;
const CSS_QUOTED_RE = /"([^"]*)"|'([^']*)'/g;
const STYLE_BLOCK_RE = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;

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
    const tags = parseStartTags(html);
    for (const { name, attrs, body } of tags) {
      // 1. Existence: every package-relative reference must resolve, whichever
      //    element carries it (a broken `<a href>` is as dead as a broken `src`).
      for (const [attr, raw] of Object.entries(attrs)) {
        if (!LOCAL_REF_ATTRS.has(attr)) continue;
        const value = String(raw ?? '').trim();
        if (!value) continue;
        // `content` is only a URL for `<meta http-equiv="refresh">`; on any other
        // element it is prose (a description, a viewport) and must not be resolved.
        if (attr === 'content' && name !== 'meta') continue;
        if (attr === 'content') {
          // The refresh target is the `url=` part of the value, not the value
          // itself: `content="30;url=options.html"` was resolved as the literal
          // path "30;url=options.html" and failed the build on a legal page.
          // `content="0; URL='options.html'"` is legal (the quotes are part of the
          // refresh syntax), so strip a matching pair before resolving the path.
          const rawTarget = /;\s*url\s*=\s*(.*)$/i.exec(value)?.[1]?.trim() ?? '';
          const target = /^(["'])(.*)\1$/.exec(rawTarget)?.[2]?.trim() ?? rawTarget;
          if (!/refresh/i.test(String(attrs['http-equiv'] ?? '')) || !target) continue;
          checkRef(page, target);
          continue;
        }
        checkRef(page, value);
      }
      // 2. CSP: only the attributes that actually fetch a subresource.
      for (const attr of SUBRESOURCE_ATTRS[name] ?? []) {
        const value = String(attrs[attr] ?? '').trim();
        if (!value) continue;
        // `script-src 'self'` blocks remote *and* `data:`/`blob:` script sources
        // alike, so anything that is not a package-relative path is a script the
        // browser refuses to run — with no build-time signal at all unless it is
        // rejected here. (Images and stylesheets legitimately accept `data:`,
        // which is why this is keyed on the element.) A `<link>` that preloads a
        // script is the same CSP surface, and a bare `#` names the document
        // itself rather than a subresource, so it is left to checkRef().
        const isScriptSource = (name === 'script' && attr === 'src')
          || (name === 'link' && attr === 'href'
            && (/(?:^|\s)modulepreload(?:\s|$)/i.test(String(attrs.rel ?? ''))
              || /^script$/i.test(String(attrs.as ?? '').trim())));
        if (isScriptSource && ABSOLUTE_REF_RE.test(value) && !value.startsWith('#')) {
          problems.push(`${path.relative(outDir, page)} -> <${name} ${attr}> ${value} (not a package file; blocked by script-src 'self')`);
          continue;
        }
        if (SRCSET_ATTRS.has(attr)) {
          for (const ref of parseSrcsetCandidates(value)) {
            checkRemote(page, ref, `<${name} ${attr}>`);
            checkRef(page, ref, ` (${attr})`);
          }
        } else {
          checkRemote(page, value, `<${name}>`);
        }
      }
      // 3. Any `srcset` on any element, even one not in the map above.
      for (const attr of SRCSET_ATTRS) {
        if (!(attr in attrs)) continue;
        if ((SUBRESOURCE_ATTRS[name] ?? []).includes(attr)) continue;
        for (const ref of parseSrcsetCandidates(String(attrs[attr]))) {
          checkRemote(page, ref, `<${name} ${attr}>`);
          checkRef(page, ref, ` (${attr})`);
        }
      }
      // 4. A remote <base href> silently repoints every relative reference.
      if (name === 'base') {
        const ref = String(attrs.href ?? '').trim();
        if (ref && REMOTE_REF_RE.test(ref)) {
          problems.push(`${path.relative(outDir, page)} -> <base> ${ref} (remote base href would repoint every relative reference)`);
        }
      }
      // 5. CSS in a style="" attribute.
      if ('style' in attrs) checkCssUrls(page, attrs.style, 'style attribute');
      // 6. An inline script is dead under `script-src 'self'` (which carries no
      //    'unsafe-inline'), and nothing else would say so: the page loads and the
      //    code never runs.
      if (name === 'script' && !('src' in attrs) && String(body ?? '').trim()) {
        problems.push(`${path.relative(outDir, page)} -> inline <script> (blocked by script-src 'self'; move it to a package file)`);
      }
    }
    // 6. CSS in an inline <style> block (parsed separately: it is text, not tags).
    for (const match of html.matchAll(STYLE_BLOCK_RE)) {
      checkCssUrls(page, match[1], 'style block');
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
    // `@import "…"` — the string form carries no `url()`, so the loop above never
    // saw it. `url(...)`-wrapped imports are already covered there and are skipped
    // here by requiring the quote to follow the at-rule directly.
    for (const match of css.matchAll(CSS_IMPORT_RE)) {
      const ref = (match[1] ?? match[2] ?? '').trim();
      if (!ref || ref.startsWith('#')) continue;
      checkRemote(owner, ref, `@import in ${label}`);
      checkRef(owner, ref, ` (@import, ${label})`);
    }
    // `image-set()` lists candidate URLs as bare strings, so neither loop above
    // sees them.
    for (const match of css.matchAll(CSS_IMAGE_SET_RE)) {
      for (const candidate of match[1].matchAll(CSS_QUOTED_RE)) {
        const ref = (candidate[1] ?? candidate[2] ?? '').trim();
        if (!ref || ref.startsWith('#')) continue;
        checkRemote(owner, ref, `image-set() in ${label}`);
        checkRef(owner, ref, ` (image-set, ${label})`);
      }
    }
  }
}

const BATCH_SYNTAX_CHECKER = `
import fs from 'node:fs';
import vm from 'node:vm';
if (typeof vm.SourceTextModule !== 'function') process.exit(2);
const entries = JSON.parse(fs.readFileSync(0, 'utf8'));
for (const [file, rel] of entries) {
  try {
    new vm.SourceTextModule(fs.readFileSync(file, 'utf8'), { identifier: rel });
  } catch (err) {
    const msg = String(err?.stack || err?.message || err).trim().split('\\n').slice(0, 4).join('\\n');
    process.stderr.write('Syntax error in ' + rel + ':\\n' + msg + '\\n');
    process.exit(1);
  }
}
`;

/** ES modules are validated in a single V8 batch pass (with per-file `--check` fallback). */
function validateScriptSyntax(outDir) {
  const files = collectFiles(outDir, '.js');
  if (!files.length) return;
  const entries = files.map((file) => [file, path.relative(outDir, file)]);
  try {
    execFileSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '-e', BATCH_SYNTAX_CHECKER], {
      input: JSON.stringify(entries),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    return;
  } catch (err) {
    if (err.status === 1) {
      throw new Error(String(err.stderr || err.message).trim());
    }
  }
  // Fallback if `--experimental-vm-modules` is unavailable in the host Node runtime.
  for (const [file, rel] of entries) {
    const source = fs.readFileSync(file, 'utf8');
    try {
      execFileSync(process.execPath, ['--input-type=module', '--check'], {
        input: source,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      const detail = String(err.stderr || err.message).trim().split('\n').slice(0, 4).join('\n');
      throw new Error(`Syntax error in ${rel}:\n${detail}`);
    }
  }
}

// Static `import`/`export … from`, side-effect `import '…'`, and dynamic `import('…')`.
// The dynamic form is matched separately because it is a call, not a declaration.
//
// Every gap between the keyword, the bindings, `from` and the specifier is `\s*`,
// not `\s+`: `import{a}from'./x.js'`, `export{a}from'./x.js'` and
// `import'./x.js'` are all legal JavaScript, and requiring a space made the whole
// statement invisible to this validator — a missing module or a renamed export in
// such a line shipped without a word, which is exactly the failure this check
// exists to catch. (`import.meta` cannot match: the pattern needs a quote, or the
// word `from`, before one.)
//
// The binding part is spelled out instead of `[^'"]*?`: that loose form crossed
// newlines and matched the `.from` of an ordinary property access
// (`export const x = obj.from\n'./nope.js'`) as an import of `./nope.js`, which
// failed the build on a valid module. The shapes below are the only ones an
// import/export statement can take, and `\{[^}]*\}` still spans the newlines of a
// multi-line named import.
const STATIC_IMPORT_RE = /(?:^|[\s;])(?:import|export)\s*(?:(?:\*\s*as\s+[\w$]+|\{[^}]*\}|[\w$]+)(?:\s*,\s*(?:\*\s*as\s+[\w$]+|\{[^}]*\}))?\s*from\s*)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

// Named-binding forms. `export *` re-exports everything and cannot be checked
// statically, so it is detected separately and skips the binding comparison.
const IMPORT_BINDINGS_RE = /\bimport\s*(?:([\w$]+)\s*,?\s*)?(?:\*\s*as\s+[\w$]+\s*)?(?:\{([^}]*)\})?\s*from\s*['"]([^'"]+)['"]/g;
const REEXPORT_BINDINGS_RE = /\bexport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;
const EXPORT_STAR_RE = /\bexport\s*\*\s*(?:as\s+[\w$]+\s*)?from\s*['"]/;
const EXPORT_NAMES_RE = /\bexport\s+(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s+([\w$]+)/g;
// `export const A = 1, B = 2;` declares more than one name.
const EXPORT_DECL_RE = /\bexport\s+(?:const|let|var)\s+([^;]+)/g;
// `export default function/class/expr` — none of the name patterns above match it.
const EXPORT_DEFAULT_RE = /\bexport\s+default\b/;
const EXPORT_LIST_RE = /\bexport\s*\{([^}]*)\}/g;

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
// Keywords whose `( … )` header is followed by a *statement*, not an operand, so
// a `/` after the closing paren starts a regex literal. Declared here because both
// scanners below (`skipTemplateHole` and `scanModuleSource`) read it.
const STATEMENT_HEAD_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/**
 * Index just past the string/template literal that starts at `start`.
 *
 * A template literal is NOT a plain quoted string: its `${ … }` holes contain
 * real code (including nested templates, strings and regexes), and only the
 * literal segments are text. Treating the whole thing as one quoted run ended the
 * template at the *first* nested backtick, so the rest was re-scanned as code — a
 * closing `</td>` then looked like a regex, swallowed the outer backtick, and the
 * module's later `export`s vanished. The result was a build that failed naming a
 * perfectly valid file.
 *
 * Returns `{ end, holes }`, where `holes` are the `[start, end)` spans of the
 * `${…}` expressions so the caller can scan them as code (a `t('key')` inside one
 * is a real call, not text).
 */
function skipStringLiteral(source, start) {
  const quote = source[start];
  const n = source.length;
  let i = start + 1;
  if (quote !== '`') {
    while (i < n) {
      if (source[i] === '\\') { i += 2; continue; }
      if (source[i] === quote) return { end: i + 1, holes: [] };
      i++;
    }
    return { end: n, holes: [] };
  }
  // Template literal: walk segments, tracking `${ … }` with brace depth so a
  // `}` inside a nested object or template does not close the hole early.
  const holes = [];
  while (i < n) {
    const c = source[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') return { end: i + 1, holes };
    if (c === '$' && source[i + 1] === '{') {
      const holeStart = i + 2;
      const j = skipTemplateHole(source, holeStart);
      holes.push([holeStart, j]);
      i = j + 1;
      continue;
    }
    i++;
  }
  return { end: n, holes };
}

/**
 * Index of the `}` that closes a `${` hole whose contents start at `start`.
 *
 * The hole is real code, so it can contain anything a statement can: comments, a
 * regex literal with an unbalanced brace (`/${/{/`), a nested template. Skipping
 * only quoted strings left a comment or a regex to desynchronise the brace
 * count, which swallowed the rest of the module as "hole" — every import and
 * export after it then silently stopped being validated, in both directions (a
 * renamed export was not caught, and a real one was reported missing). This is
 * the same lexical walk `scanModuleSource()` performs, reduced to what the brace
 * count needs.
 */
function skipTemplateHole(source, start) {
  const n = source.length;
  let depth = 1;
  let i = start;
  let lastSignificant = '';
  let lastWord = '';
  let prevParenIsStatementHead = false;
  const parenStack = [];
  while (i < n) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      i = skipStringLiteral(source, i).end;
      lastSignificant = ']';
      lastWord = '';
      prevParenIsStatementHead = false;
      continue;
    }
    if (c === '/' && regexMayStart(lastSignificant, lastWord, prevParenIsStatementHead)) {
      i = skipRegexLiteral(source, i);
      lastSignificant = ']';
      lastWord = '';
      prevParenIsStatementHead = false;
      continue;
    }
    if (/[\w$]/.test(c)) {
      const wordStart = i;
      while (i < n && /[\w$]/.test(source[i])) i++;
      lastWord = source.slice(wordStart, i);
      lastSignificant = lastWord;
      prevParenIsStatementHead = false;
      continue;
    }
    if (c === '(') {
      parenStack.push(STATEMENT_HEAD_KEYWORDS.has(lastWord));
      prevParenIsStatementHead = false;
      lastSignificant = '(';
      lastWord = '';
      i++;
      continue;
    }
    if (c === ')') {
      prevParenIsStatementHead = parenStack.length ? parenStack.pop() : false;
      lastSignificant = ')';
      lastWord = '';
      i++;
      continue;
    }
    if (c === '{') { depth++; i++; }
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
      i++;
    } else {
      i++;
    }
    if (!/\s/.test(c)) {
      lastSignificant = c;
      lastWord = '';
      prevParenIsStatementHead = false;
    }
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
 * The two scanners below (`stripCommentsAndStrings`, `maskCommentsAndStrings`)
 * used to each walk the text with their own quote handling and no notion of a
 * regex literal. That made `/['"]/` look like the start of a string: everything
 * after it was swallowed as literal content, every later `export` disappeared
 * from `collectExportNames()`, and the build failed naming four innocent
 * importers ("no export named 'ext'"). A quote character inside a regex is
 * ordinary in any text-handling module, so the walk is shared and regex-aware.
 *
 * `kind` is `code` for real code, `comment` for `//` and block comments, and
 * `literal` for string/template/regex contents.
 */
const scannedSourceCache = new Map();

function scanModuleSource(source) {
  const cached = scannedSourceCache.get(source);
  if (cached !== undefined) return cached;
  const parts = [];
  const n = source.length;
  let i = 0;
  let codeStart = 0;
  // The last significant code character, used to decide `/` vs regex.
  let lastSignificant = '';
  let lastWord = '';
  // Stack of open parens: true when the paren belongs to an `if (`/`while (`/`for (`
  // /`with (` header, i.e. the `)` that closes it ends a statement head and a
  // following `/` starts a regex rather than dividing.
  const parenStack = [];
  let prevParenIsStatementHead = false;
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
      const { end, holes } = skipStringLiteral(source, i);
      if (!holes.length) {
        parts.push({ kind: 'literal', start, end });
        codeStart = end;
      } else {
        // A template with `${…}`: the literal segments are text, but the holes are
        // real code — a `t('key')` inside one is a live call that must still be
        // validated, and a `/` inside one must still be classified.
        let cursor = start;
        for (const [holeStart, holeEnd] of holes) {
          parts.push({ kind: 'literal', start: cursor, end: holeStart });
          // A hole's contents are real code — a `t('key')` inside one is a live
          // call that must still be validated — but they are reported as their own
          // kind so the *shape* scanners can blank them. A comma inside a hole
          // (`export const tpl = `${a,b}`, n = 2;`) is otherwise indistinguishable
          // from a declarator separator, and the declarator walk then invented a
          // binding named `b`.
          parts.push({ kind: 'hole', start: holeStart, end: holeEnd });
          cursor = holeEnd;
        }
        parts.push({ kind: 'literal', start: cursor, end });
        codeStart = end;
        // A hole ends in an expression, so a following `/` divides — but the code
        // inside it was not walked here. Resetting to "value seen" is the safe
        // reading for the character that closes the template.
        lastSignificant = ']';
        lastWord = '';
        prevParenIsStatementHead = false;
        i = end;
        continue;
      }
      i = end;
      // A literal is a *value*, so a `/` after it divides. `]` is the sentinel
      // regexMayStart() reads as "a value ends here"; the old `'"'` fell through
      // to "not `]`", i.e. "a regex may start", and turned `"4" / 2` into a regex
      // that swallowed the rest of the line.
      lastSignificant = ']';
      lastWord = '';
      prevParenIsStatementHead = false;
      continue;
    }
    if (c === '/' && regexMayStart(lastSignificant, lastWord, prevParenIsStatementHead)) {
      pushCode(i);
      const start = i;
      i = skipRegexLiteral(source, i);
      parts.push({ kind: 'literal', start, end: i });
      codeStart = i;
      lastSignificant = ']';
      lastWord = '';
      prevParenIsStatementHead = false;
      continue;
    }
    if (/[\w$]/.test(c)) {
      const start = i;
      while (i < n && /[\w$]/.test(source[i])) i++;
      lastWord = source.slice(start, i);
      lastSignificant = lastWord;
      prevParenIsStatementHead = false;
      continue;
    }
    if (c === '(') {
      // The keyword immediately before the `(` decides what kind of paren this is.
      parenStack.push(STATEMENT_HEAD_KEYWORDS.has(lastWord));
      prevParenIsStatementHead = false;
      lastSignificant = '(';
      lastWord = '';
      i++;
      continue;
    }
    if (c === ')') {
      prevParenIsStatementHead = parenStack.length ? parenStack.pop() : false;
      lastSignificant = ')';
      lastWord = '';
      i++;
      continue;
    }
    if (!/\s/.test(c)) {
      // A `)` only ends a *value* when it closes a call or a grouping expression.
      // It ends a *statement head* when it closes an `if (…)` / `while (…)` /
      // `for (…)` / `with (…)` header — and there a `/` starts a regex, not a
      // division: `if (x) /['"]/.test(y)`. Reading that `/` as division left the
      // quote inside the regex to open a "string" that ran to the next apostrophe,
      // which reclassified the rest of the module (spurious "no export named").
      lastSignificant = c;
      lastWord = '';
      prevParenIsStatementHead = false;
    }
    i++;
  }
  pushCode(n);
  scannedSourceCache.set(source, parts);
  return parts;
}

/**
 * True when a `/` at this point starts a regex literal rather than dividing.
 *
 * `prevParenIsStatementHead` is supplied by the caller, which tracks whether the
 * most recent `)` closed one of the statement-head keywords above.
 */
function regexMayStart(lastSignificant, lastWord, prevParenIsStatementHead = false) {
  if (!lastSignificant) return true;
  if (/[\w$]/.test(lastSignificant)) return REGEX_PRECEDING_KEYWORDS.has(lastWord);
  if (lastSignificant === ')') return prevParenIsStatementHead;
  // `]` ends a value, so `/` divides. An opening bracket starts an expression.
  return lastSignificant !== ']';
}

/**
 * Comments removed and string/regex/hole contents replaced by an empty literal.
 *
 * Template `${…}` holes are blanked here even though they are real code: this
 * output is only ever scanned for *declaration shape* (export names, binding
 * targets, declarator separators), and a comma or brace inside an interpolation
 * would otherwise be read as syntax. The i18n scan uses `ignoredRanges()` instead,
 * which deliberately keeps holes visible so a `t('key')` inside one is checked.
 */
function stripCommentsAndStrings(source) {
  let out = '';
  for (const part of scanModuleSource(source)) {
    if (part.kind === 'code') out += source.slice(part.start, part.end);
    // A literal collapses to one empty string. Doubling its first character (the
    // old shape) only worked while that character was a quote: a template's
    // trailing segment starts at the `}` that closed a hole, so it emitted `}}`
    // and unbalanced the braces the declarator walk counts.
    else if (part.kind === 'literal') out += '""';
    else if (part.kind === 'hole') out += source.slice(part.start, part.end).replace(/[^\n]/g, ' ');
  }
  return out;
}

/**
 * Blank out comments *and* literal contents while preserving every offset.
 *
 * `validateModuleImports` needs this rather than a comment-only strip: it scans for
 * `import … from '<spec>'`, so the specifier must be read back out of the original
 * text — but a string that merely *contains* import-shaped text
 * (`const HELP = " import { x } from './old.js' "`) is not a dependency and used to
 * fail the build for a valid file. Masking in place keeps offsets aligned, so a
 * match on the masked copy can be re-read from the source at the same index.
 *
 * Comments and literal contents both become spaces, and newlines are preserved so
 * line numbers stay meaningful in any error message derived from the result.
 */
const maskedSourceCache = new Map();

function maskCommentsAndStrings(source) {
  const cached = maskedSourceCache.get(source);
  if (cached !== undefined) return cached;
  const chars = source.split('');
  for (const part of scanModuleSource(source)) {
    if (part.kind === 'code') continue;
    // Keep a literal's delimiters (they are syntactic), blank everything inside;
    // a comment is blanked whole, and so is a template hole.
    const from = part.kind === 'literal' ? part.start + 1 : part.start;
    const to = part.kind === 'literal' ? part.end - 1 : part.end;
    for (let k = from; k < to && k < chars.length; k++) {
      if (chars[k] !== '\n') chars[k] = ' ';
    }
  }
  // The same file is masked several times per target (the specifier scan, the
  // binding scan, the export scan) and for both targets, and the walk is the
  // build's own largest cost. Keyed by the source text, so a changed file is never
  // served from the cache.
  const masked = chars.join('');
  maskedSourceCache.set(source, masked);
  return masked;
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
    // A `hole` is deliberately absent: a `t('key')` inside a template's `${…}` is
    // a real call and must still be validated.
    else if (part.kind === 'literal') ranges.push([part.start + 1, part.end - 1]);
  }
  return ranges;
}

/** True when `index` falls inside one of the `[start, end)` ranges. */
function inRanges(ranges, index) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [start, end] = ranges[mid];
    if (index < start) hi = mid - 1;
    else if (index >= end) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * Split `text` on a one-character separator that appears at nesting depth zero.
 *
 * The input is already comment- and string-masked, so braces and brackets are
 * the only nesting that can hide a separator.
 */
function splitTopLevel(text, separator) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') depth--;
    else if (c === separator && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

/** The text of a declarator before its top-level `=`, i.e. the binding target. */
function bindingTargetOf(declarator) {
  return splitTopLevel(declarator, '=')[0].trim();
}

/**
 * The names a destructuring *pattern* binds, in declaration order.
 *
 * `export const { a: { b } } = …` binds `b`, not `a`: the key on the left of the
 * colon is a property name, and only the pattern on the right binds anything. The
 * previous one-level-deep decoder reported the key, so it both rejected a correct
 * `import { b }` and accepted an `import { a }` that throws at runtime. A default
 * value (`a = 1`) and a rest element (`...rest`) bind the name before them.
 */
function patternBindings(pattern) {
  const names = [];
  const text = pattern.trim();
  if (!text) return names;
  if (text.startsWith('{') || text.startsWith('[')) {
    const open = text[0];
    const close = open === '{' ? '}' : ']';
    const end = text.lastIndexOf(close);
    const inner = end > 0 ? text.slice(1, end) : text.slice(1);
    for (const entry of splitTopLevel(inner, ',')) {
      const part = entry.trim();
      if (!part) continue;
      // `...rest` collects the remainder under `rest`.
      if (part.startsWith('...')) {
        const rest = /^\.\.\.\s*([\w$]+)/.exec(part);
        if (rest) names.push(rest[1]);
        continue;
      }
      // `key: pattern` — only the right-hand side binds.
      const colon = splitTopLevel(part, ':');
      if (colon.length > 1) {
        names.push(...patternBindings(colon.slice(1).join(':')));
        continue;
      }
      // `name` or `name = default`.
      const bare = /^([\w$]+)/.exec(part);
      if (bare) names.push(bare[1]);
    }
    return names;
  }
  // A plain identifier, optionally followed by a default.
  const bare = /^([\w$]+)/.exec(text);
  if (bare) names.push(bare[1]);
  return names;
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
  // `export const A = 1, B = 2;` and every destructuring form declare their
  // bindings here, so the declaration list is split at top level and each
  // declarator is decoded by its own binding target.
  for (const match of code.matchAll(EXPORT_DECL_RE)) {
    for (const declarator of splitTopLevel(match[1], ',')) {
      const target = bindingTargetOf(declarator);
      if (!target) continue;
      if (target.startsWith('{') || target.startsWith('[')) {
        for (const name of patternBindings(target)) names.add(name);
        continue;
      }
      const id = /^([\w$]+)/.exec(target);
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
  /**
   * The module specifier of a matched statement, read from the raw source.
   *
   * The statement ends with the specifier's closing quote, so the specifier is
   * found by scanning *backwards* from the last character for the matching quote.
   * Pairing quotes forwards (`/['"]([^'"]*)['"]/g` and taking the last pair) broke
   * on the first apostrophe inside the statement — an ordinary comment like
   * `// it's not exported` shifted every pairing, so the "last quoted run" was
   * prose, `realSpecifier()` no longer matched, and the whole statement silently
   * stopped being validated in either direction.
   */
  const realSpecifier = (match) => {
    const original = rawSource.slice(match.index, match.index + match[0].length);
    const last = original[original.length - 1];
    if (last !== '"' && last !== "'") return '';
    // Walk back to the opening quote of the specifier.
    for (let k = original.length - 2; k >= 0; k--) {
      if (original[k] === '\\') { k--; continue; }
      if (original[k] === last) return original.slice(k + 1, original.length - 1);
    }
    return '';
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
  const exportNamesCache = new Map();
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
    // The mask blanks a template's `${…}` holes wholesale, so a dynamic import
    // inside one was invisible above — while it is real code that runs. Scan the
    // raw text for that form and skip only the matches that start inside a comment
    // or a string literal (a hole is neither, which is exactly why it is kept).
    const ranges = ignoredRanges(raw);
    for (const match of raw.matchAll(DYNAMIC_IMPORT_RE)) {
      if (ranges.length && inRanges(ranges, match.index)) continue;
      if (match[1]) specs.add(match[1]);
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
      //
      // A JSON module (`import data from './x.json' with { type: 'json' }`) has no
      // source text to scan and always provides `default`, so there is nothing to
      // compare; its existence was already checked above.
      if (/\.json$/i.test(spec)) continue;
      let exported = exportNamesCache.get(target);
      if (!exported) {
        exported = collectExportNames(fs.readFileSync(target, 'utf8'));
        exportNamesCache.set(target, exported);
      }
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

/**
 * Every locale key used from JS or HTML must exist, otherwise `t()` silently
 * renders the raw key ("toastFooBar") to the user. Only literal keys can be
 * checked statically; computed keys (`t(errorKey)`) are covered by the locale
 * parity check in validateLocales().
 */
function validateI18nKeys(outDir, localesDir, defaultLocale) {
  const messages = readJson(path.join(localesDir, defaultLocale, 'messages.json'));
  const missing = new Set();
  const record = (key, file) => {
    if (!Object.hasOwn(messages, key)) missing.add(`${key} (${path.relative(outDir, file)})`);
  };
  for (const file of collectFiles(outDir, '.js')) {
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
    const ranges = ignoredRanges(raw);
    for (const match of raw.matchAll(LITERAL_T_CALL_RE)) {
      // `#define`-style lookbehind is not available on the match object, so
      // check the character before the match: `t` must not itself be inside a
      // string. The regex anchors on `\bt`, so testing its index is enough.
      if (ranges.length && inRanges(ranges, match.index)) continue;
      record(match[1], file);
    }
  }
  // HTML attributes are read through the tag tokenizer rather than a quoted
  // regex: `data-i18n='key'` and `data-i18n=key` are legal HTML, and a regex that
  // only accepts double quotes skipped them entirely, so a key that does not
  // exist rendered as its raw token in the page.
  for (const file of collectFiles(outDir, '.html')) {
    const html = stripHtmlComments(fs.readFileSync(file, 'utf8'));
    for (const { attrs } of parseStartTags(html)) {
      for (const name of ['data-i18n', 'data-i18n-placeholder', 'data-i18n-title', 'data-i18n-aria-label']) {
        if (!(name in attrs)) continue;
        const key = String(attrs[name]).trim();
        if (key) record(key, file);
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
    // MV3 itself allows omitting it (the default is `script-src 'self';
    // object-src 'self'`), but this project requires the stricter policy to be
    // written out explicitly so a future edit has to think about it.
    throw new Error(`${label}: content_security_policy.extension_pages must be declared explicitly `
      + `(MV3 would default to "script-src 'self'; object-src 'self'")`);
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
// Everything from here on runs inside one try/catch that removes `dist/` on
// failure: a validation error before the target loop used to leave the previous
// run's complete package in place, and a hand-rolled `zip` would then ship an old
// version under the impression that this run produced it.
try {
  validateLocales(path.join(SRC_DIR, '_locales'), baseManifest.default_locale);
  validateManifestMessages(baseManifest, path.join(SRC_DIR, '_locales'), baseManifest.default_locale);
  // `background` is owned by each target below (Chromium needs a service_worker,
  // Firefox needs scripts), so a declaration in the base template is silently
  // discarded by the spread. Fail loudly instead: it is either a leftover or a
  // contradiction, and both mean the author's intent is not what ships.
  if (Object.hasOwn(baseManifest, 'background')) {
    throw new Error('manifest.base.json must not declare `background`: each build target defines its own');
  }
} catch (err) {
  failBuild();
  throw err;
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

try {
  // All targets copy byte-identical source files from `SRC_DIR` and share the same
  // `default_locale`; manifest-independent source validators therefore only need to
  // run once per build, halving file I/O, HTML/JS scanning, and `node --check` spawns.
  let sharedSourceValidated = false;
  for (const [folderName, manifest] of Object.entries(TARGETS)) {
    const outDir = path.join(DIST_DIR, folderName);
    copyDir(SRC_DIR, outDir);
    validateManifestSemantics(manifest, folderName);
    validateManifestAssets(outDir, manifest);
    if (!sharedSourceValidated) {
      validateHtmlAssets(outDir);
      validateScriptSyntax(outDir);
      validateModuleImports(outDir);
      validateI18nKeys(outDir, path.join(SRC_DIR, '_locales'), manifest.default_locale);
      sharedSourceValidated = true;
    }
    fs.writeFileSync(
      path.join(outDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2) + '\n',
      'utf8'
    );
    console.log(`[build] Generated ${folderName} (v${manifest.version}) -> ${outDir}`);
  }
} catch (err) {
  // A failed validation must not leave a half-built package behind — a Chromium
  // folder with no manifest.json (or only one of the two targets) is exactly what
  // a hand-rolled `zip` would pick up.
  failBuild();
  throw err;
}
