import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');
const DIST_DIR = path.join(ROOT, 'dist');
const SKIP_NAMES = new Set(['manifest.base.json', '.DS_Store', 'Thumbs.db']);
const IGNORED_EXTENSIONS = new Set(['.map', '.md', '.log', '.bak', '.tmp', '.orig', '.rej']);

const rawVersion = (process.env.BUILD_VERSION || '1.0.0').replace(/^v/i, '').trim();
if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(rawVersion)) {
  throw new Error(`Invalid BUILD_VERSION: ${rawVersion}`);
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

const baseManifest = readJson(path.join(SRC_DIR, 'manifest.base.json'));
validateLocales(path.join(SRC_DIR, '_locales'), baseManifest.default_locale);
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
  validateManifestMessages(manifest, path.join(SRC_DIR, '_locales'), manifest.default_locale);
  validateManifestAssets(outDir, manifest);
  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8'
  );
  console.log(`[build] Generated ${folderName} (v${manifest.version}) -> ${outDir}`);
}
