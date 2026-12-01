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
    } else {
      const missing = [...baseKeys].filter(k => !keys.has(k));
      const extra = [...keys].filter(k => !baseKeys.has(k));
      if (missing.length || extra.length) {
        throw new Error(`Locale mismatch (${lang} vs ${baseLang}): missing=[${missing}] extra=[${extra}]`);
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
  const add = (value) => {
    if (typeof value === 'string' && value && !value.startsWith('__MSG_')) refs.add(value);
  };
  for (const size of Object.values(manifest.icons ?? {})) add(size);
  for (const size of Object.values(manifest.action?.default_icon ?? {})) add(size);
  add(manifest.action?.default_popup);
  add(manifest.options_ui?.page);
  add(manifest.background?.service_worker);
  for (const script of manifest.background?.scripts ?? []) add(script);

  for (const ref of refs) {
    if (!fs.existsSync(path.join(outDir, ref))) {
      throw new Error(`Manifest references missing file: ${ref}`);
    }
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

const LOCAL_REF_RE = /(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const ABSOLUTE_REF_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

/**
 * Every relative asset a packaged page points at must actually ship next to it.
 * A typo here is invisible in review and only shows up as a blank popup.
 */
function validateHtmlAssets(outDir) {
  const problems = [];
  for (const page of collectFiles(outDir, '.html')) {
    const html = fs.readFileSync(page, 'utf8');
    for (const match of html.matchAll(LOCAL_REF_RE)) {
      const ref = (match[1] ?? match[2] ?? '').trim();
      if (!ref || ABSOLUTE_REF_RE.test(ref)) continue;
      // A leading "/" in an extension page means the *package* root (the page is
      // served from the extension origin), so it must not be resolved against
      // the filesystem root — doing that reported a perfectly valid
      // `src="/icons/icon32.png"` as escaping the package.
      const clean = ref.split(/[?#]/)[0];
      const target = clean.startsWith('/')
        ? path.join(outDir, clean.replace(/^\/+/, ''))
        : path.resolve(path.dirname(page), clean);
      if (target !== outDir && !target.startsWith(outDir + path.sep)) {
        problems.push(`${path.relative(outDir, page)} -> ${ref} (escapes the package)`);
      } else if (!fs.existsSync(target)) {
        problems.push(`${path.relative(outDir, page)} -> ${ref}`);
      }
    }
  }
  if (problems.length) {
    throw new Error(`HTML references missing assets:\n  ${problems.join('\n  ')}`);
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
    const source = fs.readFileSync(file, 'utf8');
    const specs = new Set();
    for (const re of [STATIC_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
      for (const match of source.matchAll(re)) specs.add(match[1]);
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
    const source = fs.readFileSync(file, 'utf8');
    for (const re of [LITERAL_T_CALL_RE, I18N_ATTR_RE]) {
      for (const match of source.matchAll(re)) {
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

const baseManifest = readJson(path.join(SRC_DIR, 'manifest.base.json'));
validateLocales(path.join(SRC_DIR, '_locales'), baseManifest.default_locale);
validateManifestMessages(baseManifest, path.join(SRC_DIR, '_locales'), baseManifest.default_locale);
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
