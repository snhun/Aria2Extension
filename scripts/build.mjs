import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');
const DIST_DIR = path.join(ROOT, 'dist');
const SKIP_NAMES = new Set(['manifest.base.json', '.DS_Store', 'Thumbs.db']);

const rawVersion = (process.env.BUILD_VERSION || '1.0.0').replace(/^v/i, '').trim();
if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(rawVersion)) {
  throw new Error(`Invalid BUILD_VERSION: ${rawVersion}`);
}

const baseManifest = JSON.parse(fs.readFileSync(path.join(SRC_DIR, 'manifest.base.json'), 'utf8'));
baseManifest.version = rawVersion;

const TARGETS = {
  'Aria2-Download-Chromium': {
    ...baseManifest,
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

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

fs.rmSync(DIST_DIR, { recursive: true, force: true });

for (const [folderName, manifest] of Object.entries(TARGETS)) {
  const outDir = path.join(DIST_DIR, folderName);
  copyDir(SRC_DIR, outDir);
  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8'
  );
  console.log(`[build] Generated ${folderName} (v${manifest.version}) -> ${outDir}`);
}
