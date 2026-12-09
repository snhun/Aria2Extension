/**
 * Build / packaging tests for scripts/build.mjs.
 *
 * The build script is the last thing between a `src/` edit and a store upload,
 * and it is entirely top-level code: importing it *runs* it, and it always
 * writes to `<repo>/dist`. So every case here copies `src/` + `scripts/build.mjs`
 * into a fresh temp directory and runs the CLI there. The script resolves its
 * ROOT from its own location, which makes the copy a complete, isolated repo —
 * the suite can never delete, race, or leave anything in the real `dist/`.
 *
 * The positive cases pin the two manifests the stores will actually receive. The
 * negative cases break exactly one input and assert the build fails with the
 * message that names it: a validator that silently accepts a broken input is the
 * failure mode that costs the most, because by then the artifact is published.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');

/** Temp repo copies are collected and removed on exit, pass or fail. */
const tempDirs = [];
process.on('exit', () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

/**
 * A throwaway copy of everything the build reads: `src/` and the build script
 * itself (whose directory placement relative to `src/` is what it resolves ROOT
 * from).
 */
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aria2-build-'));
  tempDirs.push(dir);
  fs.cpSync(SRC_DIR, path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'build.mjs'), path.join(dir, 'scripts', 'build.mjs'));
  return dir;
}

/**
 * Run the build CLI inside a temp repo and report its exit status plus both
 * output streams. `spawnSync` rather than `execFileSync` because the build's
 * warnings go to stderr on the *success* path too, and those warnings are part of
 * what the suite pins.
 */
function runBuild(repo, { version = '1.4.2' } = {}) {
  const result = spawnSync(process.execPath, [path.join(repo, 'scripts', 'build.mjs')], {
    cwd: repo,
    env: { ...process.env, BUILD_VERSION: version },
    encoding: 'utf8',
    timeout: 120000
  });
  const stderr = result.stderr ?? '';
  return {
    ok: result.status === 0,
    status: typeof result.status === 'number' ? result.status : -1,
    stdout: result.stdout ?? '',
    stderr,
    output: `${result.stdout ?? ''}${stderr}`
  };
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');

/** Every file under `dir` as [posix-relative path, sha256], sorted. */
function snapshotTree(dir) {
  const files = [];
  const walk = (current) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        files.push([path.relative(dir, full).split(path.sep).join('/'), digest]);
      }
    }
  };
  walk(dir);
  return files;
}

/**
 * Break one input, rebuild, and assert the build fails *and* says why. The
 * message is part of the contract: a release engineer has to be able to find the
 * offending file from the CI log alone.
 */
function expectFailure(label, mutate, expected) {
  const repo = makeRepo();
  mutate(repo);
  const result = runBuild(repo);
  assert.equal(result.ok, false, `${label}: the build must fail`);
  assert.match(result.output, expected, `${label}: the failure must name the problem (output: ${result.output.trim().split('\n').slice(0, 6).join(' | ')})`);
  return { repo, result };
}

// --------------------------------------------------------------- the real build
const repo = makeRepo();
const build = runBuild(repo, { version: '1.4.2' });
assert.equal(build.status, 0, `the shipped sources must build (stderr: ${build.stderr.slice(0, 600)})`);
assert.match(build.stdout, /Aria2-Download-Chromium \(v1\.4\.2\)/, 'the build log names the Chromium target and its version');
assert.match(build.stdout, /Aria2-Download-Firefox \(v1\.4\.2\)/, 'the build log names the Firefox target and its version');

const distDir = path.join(repo, 'dist');
assert.deepEqual(
  fs.readdirSync(distDir).sort(),
  ['Aria2-Download-Chromium', 'Aria2-Download-Firefox'],
  'exactly the two store targets are produced and nothing else'
);
const chromiumDir = path.join(distDir, 'Aria2-Download-Chromium');
const firefoxDir = path.join(distDir, 'Aria2-Download-Firefox');
const chromium = readJson(path.join(chromiumDir, 'manifest.json'));
const firefox = readJson(path.join(firefoxDir, 'manifest.json'));

// ---------------------------------------------------------------- Chromium target
assert.equal(chromium.manifest_version, 3, 'Chromium ships a Manifest V3 manifest');
assert.equal(chromium.default_locale, 'en', 'the default locale is declared (extension pages fall back to it)');
assert.equal(chromium.version, '1.4.2', 'the Chromium manifest carries BUILD_VERSION');
assert.equal(Object.keys(chromium.icons ?? {}).length >= 3, true, 'the Chromium manifest declares the icon sizes the store listing needs');
// Chromium runs the background as a module service worker, which is what lets
// background.js use `import`.
assert.equal(chromium.background.service_worker, 'background.js', 'Chromium uses a background service worker');
assert.equal(chromium.background.type, 'module', 'the service worker is loaded as an ES module');
assert.equal(chromium.background.scripts, undefined, 'Chromium does not use the Firefox background.scripts form');
assert.ok(Number(chromium.minimum_chrome_version) >= 109, 'the manifest states the supported Chrome floor (109+)');
assert.equal(chromium.browser_specific_settings, undefined, 'Chromium does not ship the Firefox-only settings block');
assert.equal(chromium.action.default_popup, 'popup.html', 'the toolbar button opens the popup');
assert.equal(chromium.options_ui.page, 'options.html', 'the settings page is declared');
// Permissions are the extension's visible privacy surface: no wildcard host
// access beyond http/https, and cookies stay optional.
for (const permission of ['downloads', 'storage', 'contextMenus', 'notifications']) {
  assert.equal(chromium.permissions.includes(permission), true, `Chromium requests the ${permission} permission it uses`);
}
assert.equal(chromium.optional_permissions.includes('cookies'), true, 'cookie access is optional (requested only when the user opts in)');
assert.equal(chromium.permissions.includes('cookies'), false, 'cookie access is not granted up front');
assert.deepEqual(chromium.host_permissions, ['http://*/*', 'https://*/*'], 'host access covers exactly the protocols the extension fetches');
assert.equal(JSON.stringify(chromium).includes('file://'), false, 'no file:// host access is requested');

// ------------------------------------------------------------------ Firefox target
assert.equal(firefox.manifest_version, 3, 'Firefox ships a Manifest V3 manifest too');
assert.equal(firefox.version, '1.4.2', 'the Firefox manifest carries BUILD_VERSION');
assert.deepEqual(firefox.background.scripts, ['background.js'], 'Firefox uses the background.scripts form');
assert.equal(firefox.background.service_worker, undefined, 'Firefox does not ship the Chromium service-worker form');
assert.equal(firefox.background.type, 'module', 'the Firefox background script is loaded as an ES module');
assert.ok(Number(firefox.browser_specific_settings.gecko.strict_min_version) >= 121, 'the manifest states the supported Firefox floor (121+)');
assert.equal(typeof firefox.browser_specific_settings.gecko.id, 'string', 'the gecko extension id is declared (required for signed updates)');
assert.notEqual(firefox.browser_specific_settings.gecko.id, '', 'the gecko extension id is not empty');
assert.equal(firefox.minimum_chrome_version, undefined, 'Firefox does not ship the Chromium-only version floor');
assert.equal(firefox.default_locale, 'en', 'Firefox also declares the default locale');

// ------------------------------------------------------- both targets: packaging
for (const [label, dir, manifest] of [['Chromium', chromiumDir, chromium], ['Firefox', firefoxDir, firefox]]) {
  // Store rules: 1-4 dot-separated integers, 0-65535, no leading zeros. The
  // build validates BUILD_VERSION, and the manifest must carry exactly that.
  const parts = manifest.version.split('.');
  assert.ok(parts.length >= 1 && parts.length <= 4, `${label}: the version has 1-4 parts`);
  for (const part of parts) {
    assert.match(part, /^(?:0|[1-9]\d*)$/, `${label}: version part "${part}" has no leading zero`);
    assert.ok(Number(part) <= 65535, `${label}: version part "${part}" fits the store's 65535 ceiling`);
  }
  // Every asset the manifest points at must have shipped.
  for (const [size, file] of Object.entries(manifest.icons)) {
    assert.equal(fs.existsSync(path.join(dir, file)), true, `${label}: icon ${size} (${file}) is packaged`);
  }
  for (const [size, file] of Object.entries(manifest.action.default_icon)) {
    assert.equal(fs.existsSync(path.join(dir, file)), true, `${label}: action icon ${size} (${file}) is packaged`);
  }
  for (const page of [manifest.action.default_popup, manifest.options_ui.page]) {
    assert.equal(fs.existsSync(path.join(dir, page)), true, `${label}: ${page} is packaged`);
  }
  assert.equal(fs.existsSync(path.join(dir, 'background.js')), true, `${label}: the background script is packaged`);
  for (const mod of ['lib/ext.js', 'lib/rpc.js', 'lib/i18n.js']) {
    assert.equal(fs.existsSync(path.join(dir, mod)), true, `${label}: ${mod} is packaged`);
  }
  // The base template must never reach a browser: `manifest.base.json` has no
  // background entry and would load as a broken extension.
  assert.equal(fs.existsSync(path.join(dir, 'manifest.base.json')), false, `${label}: the manifest template is not shipped`);
  // Stray source docs are excluded by extension.
  assert.equal(fs.existsSync(path.join(dir, 'README.md')), false, `${label}: no stray markdown ships`);
  // Both locales, because the store validator requires parity.
  for (const lang of ['en', 'zh_CN']) {
    assert.equal(fs.existsSync(path.join(dir, '_locales', lang, 'messages.json')), true, `${label}: the ${lang} locale is packaged`);
  }
  // Every `__MSG_key__` placeholder must resolve in the shipped default locale,
  // otherwise Chrome renders the raw token as the extension name.
  const messages = readJson(path.join(dir, '_locales', 'en', 'messages.json'));
  const referenced = [...JSON.stringify(manifest).matchAll(/__MSG_([A-Za-z0-9_@]+)__/g)].map((match) => match[1]);
  assert.ok(referenced.length >= 2, `${label}: the manifest really uses localised strings (non-vacuous check)`);
  for (const key of referenced) {
    assert.equal(Object.hasOwn(messages, key), true, `${label}: __MSG_${key}__ resolves in the default locale`);
  }
  // No unresolved placeholder anywhere else in the manifest either.
  assert.equal(/__MSG_[A-Za-z0-9_@]+__/.test(JSON.stringify(manifest.icons)), false, `${label}: no placeholder is left in the icon paths`);
}

// ---------------------------------------------------------------- reproducibility
// A store upload is compared against a previous package, and a nondeterministic
// build makes that diff meaningless. Two runs of the same version must produce
// byte-identical trees, and the second run must start from an empty dist so a
// renamed file cannot survive from the previous build.
const firstSnapshot = snapshotTree(distDir);
assert.ok(firstSnapshot.length > 10, 'the first build really produced a tree to compare');
const stalePath = path.join(chromiumDir, 'stale-left-over.js');
fs.writeFileSync(stalePath, '// left over from an older build\n');
const secondBuild = runBuild(repo, { version: '1.4.2' });
assert.equal(secondBuild.status, 0, 'the second build succeeds');
assert.equal(fs.existsSync(stalePath), false, 'a rebuild starts from an empty dist, so stale files cannot ship');
assert.deepEqual(snapshotTree(distDir), firstSnapshot, 'two builds of the same sources and version are byte-identical');

// ------------------------------------------------------------- version handling
// The version is the one input CI feeds the build, so its validation is the one
// that has to be airtight: a looser rule passes CI and is refused by the stores
// at upload, after the artifact is public.
const versionRepo = makeRepo();
for (const badVersion of ['01.0.0', '00', '70000', '1.2.3.4.5', '1.2.3-rc1', '1.2.3.0.0', '1..2', 'v', '1.65536']) {
  const result = runBuild(versionRepo, { version: badVersion });
  assert.equal(result.ok, false, `BUILD_VERSION=${JSON.stringify(badVersion)} must be rejected`);
  assert.match(result.stderr, /Invalid BUILD_VERSION/, `BUILD_VERSION=${JSON.stringify(badVersion)} is rejected with the version message`);
}
// The accepted forms, including the `v` prefix the release workflow allows, the
// 4-part / 65535 boundaries the stores allow, and an unset variable falling back
// to the default version (which is how a local build runs).
for (const [input, expected] of [['v1.2.3', '1.2.3'], ['0.0.1', '0.0.1'], ['65535.65535.65535.65535', '65535.65535.65535.65535'], [' 1.2.3 ', '1.2.3'], ['', '1.0.0']]) {
  const result = runBuild(versionRepo, { version: input });
  assert.equal(result.status, 0, `BUILD_VERSION=${JSON.stringify(input)} is accepted`);
  const produced = readJson(path.join(versionRepo, 'dist', 'Aria2-Download-Chromium', 'manifest.json')).version;
  assert.equal(produced, expected, `BUILD_VERSION=${JSON.stringify(input)} produces manifest version ${expected}`);
}

// ------------------------------------------------------------------- validators
// 1. Locale parity: a key present in one language but not the other means some
//    users see a raw key token where a label should be.
expectFailure('a locale file with a missing key', (repo) => {
  const file = path.join(repo, 'src', '_locales', 'zh_CN', 'messages.json');
  const messages = readJson(file);
  delete messages[Object.keys(messages)[0]];
  writeJson(file, messages);
}, /Locale mismatch/);
// 2. An empty or non-string message is accepted by JSON but rejected by Chrome.
expectFailure('a locale message with no text', (repo) => {
  const file = path.join(repo, 'src', '_locales', 'en', 'messages.json');
  const messages = readJson(file);
  messages[Object.keys(messages)[0]].message = '   ';
  writeJson(file, messages);
}, /Invalid or empty locale message/);
// 3. A placeholder used in the text but not declared in `placeholders` renders as
//    a literal "$2" (or throws) instead of the value.
expectFailure('a locale message using an undeclared placeholder', (repo) => {
  const file = path.join(repo, 'src', '_locales', 'en', 'messages.json');
  const messages = readJson(file);
  const [key] = Object.keys(messages).filter((name) => Object.keys(messages[name].placeholders ?? {}).length === 1);
  assert.ok(key, 'the default locale has a single-placeholder message to break');
  messages[key].message = 'Broken: $2';
  writeJson(file, messages);
}, /Missing placeholder \$2/);
// 4. A manifest pointing at an icon that was not copied fails at load time with
//    "Could not load icon", so the build has to catch it.
expectFailure('a manifest referencing a missing icon', (repo) => {
  const file = path.join(repo, 'src', 'manifest.base.json');
  const manifest = readJson(file);
  manifest.icons['16'] = 'icons/icon16-missing.png';
  writeJson(file, manifest);
}, /Manifest references missing file: icons\/icon16-missing\.png/);
// 5. A page pointing at a stylesheet that does not exist renders an unstyled (or
//    blank) popup with no error anywhere.
const htmlFailure = expectFailure('an HTML page referencing a missing asset', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  const [, ref] = html.match(/(?:href|src)="(?!https?:|__MSG_)([^"#?]+)"/) ?? [];
  assert.ok(ref, 'the popup references at least one local asset to break');
  const segments = ref.split('/');
  segments[segments.length - 1] = `missing-${segments[segments.length - 1]}`;
  fs.writeFileSync(file, html.replace(ref, segments.join('/')), 'utf8');
}, /HTML references missing assets[\s\S]*missing-/);
// A failed build removes dist/ altogether (see the dist-cleanup cases at the end),
// which subsumes the old invariant here — "a failed target cannot leave a
// manifest.json that claims the package is fine" — so this only pins that nothing
// is left behind at all.
assert.equal(
  fs.existsSync(path.join(htmlFailure.repo, 'dist')),
  false,
  'a failed build leaves no dist/ at all, so nothing can be zipped by hand'
);
// 6. A relative import that does not resolve is only diagnosed by the browser at
//    load time ("Failed to load extension") unless the build checks the specifier.
expectFailure('a JS file with an unresolved relative import', (repo) => {
  fs.writeFileSync(
    path.join(repo, 'src', 'lib', 'broken-import.js'),
    "import { missing } from './missing-module.js';\nexport const value = missing;\n",
    'utf8'
  );
}, /Unresolved module imports[\s\S]*missing-module\.js/);
// 7. A literal t('key') with no locale entry renders the raw key as the label,
//    which is exactly what the i18n scan exists to prevent.
expectFailure('a JS file calling t() with a missing key', (repo) => {
  const file = path.join(repo, 'src', 'options.js');
  fs.appendFileSync(file, "\nvoid t('definitelyMissingKey');\n", 'utf8');
}, /Missing locale keys[\s\S]*definitelyMissingKey/);
// 8. The same scan covers data-i18n attributes in the packaged HTML.
expectFailure('an HTML attribute referencing a missing locale key', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  const [attribute] = html.match(/data-i18n="[A-Za-z0-9_]+"/) ?? [];
  assert.ok(attribute, 'the popup has a data-i18n attribute to break');
  fs.writeFileSync(file, html.replace(attribute, 'data-i18n="missingAttrKey"'), 'utf8');
}, /Missing locale keys[\s\S]*missingAttrKey/);
// 9. A syntax error ships as a dead extension: the background worker never starts
//    and the popup is blank, with nothing in the build log.
expectFailure('a JS file with a syntax error', (repo) => {
  const file = path.join(repo, 'src', 'options.js');
  fs.appendFileSync(file, '\nconst broken = (;\n', 'utf8');
}, /Syntax error in options\.js/);

// 10. A *bare* specifier ("lib/i18n.js") has no import map to resolve it in an
//     extension page, so it throws "Failed to resolve module specifier" at load.
expectFailure('a JS file with a bare (non-relative) import specifier', (repo) => {
  const file = path.join(repo, 'src', 'options.js');
  const source = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, source.replace(/from '\.\/lib\/rpc\.js'/, "from 'lib/rpc.js'"), 'utf8');
}, /Unresolved module imports[\s\S]*bare specifier/);
// 11. A dynamic import() only fails when that line runs — possibly long after
//     release, on a path nobody exercised — so it must be checked statically.
expectFailure('a JS file with a dynamic import() of a missing module', (repo) => {
  fs.writeFileSync(
    path.join(repo, 'src', 'lib', 'lazy.js'),
    "export const load = () => import('./never-shipped.js');\n",
    'utf8'
  );
}, /Unresolved module imports[\s\S]*never-shipped\.js/);
// 12. A root-absolute reference ("/icons/x.png") means the *package* root in an
//     extension page. Resolving it against the filesystem root used to report a
//     perfectly valid asset as escaping the package — a false failure, so this
//     asserts it is accepted rather than rejected.
const rootRefRepo = makeRepo();
{
  const file = path.join(rootRefRepo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  const [, rel] = html.match(/src="(icons\/[^"]+)"/) ?? [];
  assert.ok(rel, 'the popup references a relative icon path to make absolute');
  fs.writeFileSync(file, html.replace(`src="${rel}"`, `src="/${rel}"`), 'utf8');
}
const rootRefBuild = runBuild(rootRefRepo);
assert.equal(rootRefBuild.status, 0,
  `a root-absolute reference to a shipped asset must build (output: ${rootRefBuild.output.trim().split('\n').slice(0, 6).join(' | ')})`);
// ...and it must still catch a root-absolute reference that points nowhere.
expectFailure('a root-absolute HTML reference to a missing asset', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace(/(src=")(icons\/[^"]+)"/, '$1/missing-dir/icon.png"'), 'utf8');
}, /HTML references missing assets[\s\S]*missing-dir/);

// 13. Resolving the *file* is not enough: a renamed export leaves every importer
//     throwing "does not provide an export named ..." the moment the page loads,
//     while the build stays green because the file still exists. This is the
//     failure that motivated the binding check, and it kills the background
//     worker, the popup and the options page at once.
expectFailure('a module whose export was renamed away from its importer', (repo) => {
  const file = path.join(repo, 'src', 'lib', 'ext.js');
  const source = fs.readFileSync(file, 'utf8');
  assert.match(source, /^export function validateProxy\(/m, 'ext.js still exports validateProxy to rename');
  fs.writeFileSync(file, source.replace(/^export function validateProxy\(/m, 'function validateProxy('), 'utf8');
}, /Unresolved module imports[\s\S]*no export named 'validateProxy'/);
// 14. A default import of a module that has no default export is the same class
//     of breakage and must be caught too.
expectFailure('a default import from a module with no default export', (repo) => {
  const file = path.join(repo, 'src', 'options.js');
  const source = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, `import rpcDefault from './lib/rpc.js';\n${source}`, 'utf8');
}, /Unresolved module imports[\s\S]*no default export/);
// 15. A corrupt icon is refused by Chrome with "Could not load icon" and the
//     whole extension fails to load, even though the file exists and has a size.
expectFailure('a manifest icon that is not a real PNG', (repo) => {
  fs.writeFileSync(path.join(repo, 'src', 'icons', 'icon16.png'), 'A'.repeat(64), 'utf8');
}, /Icon icons\/icon16\.png is not a PNG/);
// 16. A PNG of the wrong dimensions is a store-listing mismatch that Chrome
//     tolerates but the store validator flags, so the declared size must match.
expectFailure('a manifest icon whose PNG size does not match its declared size', (repo) => {
  fs.copyFileSync(
    path.join(repo, 'src', 'icons', 'icon128.png'),
    path.join(repo, 'src', 'icons', 'icon16.png')
  );
}, /Icon icons\/icon16\.png is 128x128, but the manifest declares 16x16/);
// 17. A manifest path is package-relative. `../../x` happens to resolve on the
//     build machine, so a bare existsSync() accepted a reference the browser can
//     never load.
expectFailure('a manifest reference that escapes the package', (repo) => {
  const file = path.join(repo, 'src', 'manifest.base.json');
  const manifest = readJson(file);
  manifest.icons['16'] = '../../src/icons/icon16.png';
  writeJson(file, manifest);
}, /Manifest reference escapes the package/);
// 18. MV3 only accepts a narrow CSP; 'unsafe-inline' is rejected by Chrome at
//     load time with "Insecure CSP value".
expectFailure('a CSP source that MV3 rejects', (repo) => {
  const file = path.join(repo, 'src', 'manifest.base.json');
  const manifest = readJson(file);
  manifest.content_security_policy.extension_pages = "script-src 'self' 'unsafe-inline'; object-src 'none';";
  writeJson(file, manifest);
}, /CSP directive script-src contains a source MV3 rejects: 'unsafe-inline'/);
// 19. A remote script tag is silently blocked by the MV3 CSP and leaves the page
//     dead, so it must fail the build instead of shipping.
expectFailure('an HTML page loading a remote script', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('src="popup.js"', 'src="https://cdn.example.com/x.js"'), 'utf8');
}, /<script src> https:\/\/cdn\.example\.com\/x\.js \(not a package file; blocked by script-src 'self'\)/);
// 19b. `data:` and `blob:` script sources are blocked by `script-src 'self'` exactly
//      like a remote URL, and they used to slip through because the remote check
//      only recognised network schemes. A `data:` *image* stays legal (below).
for (const [label, src] of [
  ['a data: script source', 'data:text/javascript,alert(1)'],
  ['a blob: script source', 'blob:chrome-extension://abc/x.js'],
  ['a chrome-extension: script source', 'chrome-extension://other/x.js']
]) {
  expectFailure(label, (repo) => {
    const file = path.join(repo, 'src', 'popup.html');
    const html = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, html.replace('src="popup.js"', `src="${src}"`), 'utf8');
  }, /<script src> .* \(not a package file; blocked by script-src 'self'\)/);
}
// 19c. A `data:` stylesheet and a `data:` image are still accepted: only scripts
//      are restricted to package files.
{
  const okRepo = makeRepo();
  const file = path.join(okRepo, 'src', 'options.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('</body>',
    '<img src="data:image/png;base64,iVBORw0KGgo=" alt="" />'
    + '<link rel="stylesheet" href="data:text/css,body{color:red}" /></body>'), 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `a data: image and a data: stylesheet must build (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}
// 20. A translator dropping an argument silently loses data for that language,
//     which the key-set parity check cannot see.
expectFailure('a locale that drops a placeholder the other language uses', (repo) => {
  const file = path.join(repo, 'src', '_locales', 'zh_CN', 'messages.json');
  const messages = readJson(file);
  assert.ok(messages.popupGlobalStat?.placeholders?.['3'], 'zh_CN still has the third placeholder to drop');
  delete messages.popupGlobalStat.placeholders['3'];
  messages.popupGlobalStat.message = messages.popupGlobalStat.message.replace(/\s*\$3/, '');
  writeJson(file, messages);
}, /Locale placeholder mismatch[\s\S]*popupGlobalStat/);
// 22. The remote-subresource check must not reject things the MV3 CSP allows:
//     a plain navigation link and a `data:` image are both legal, and rejecting
//     them would make a legitimate page unshippable.
{
  const okRepo = makeRepo();
  const file = path.join(okRepo, 'src', 'options.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('</body>',
    '<a href="https://example.com/privacy">privacy</a>'
    + '<img src="data:image/png;base64,iVBORw0KGgo=" alt="" /></body>'), 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `a navigation link and a data: image must build (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}
// 23. Chrome only validates script-src/object-src/worker-src for remote code, so
//     the usual inline-style allowance must not fail the build.
{
  const okRepo = makeRepo();
  const file = path.join(okRepo, 'src', 'manifest.base.json');
  const manifest = readJson(file);
  manifest.content_security_policy.extension_pages =
    "script-src 'self'; object-src 'none'; style-src 'self' 'unsafe-inline';";
  writeJson(file, manifest);
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `a style-src 'unsafe-inline' policy must build (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}
// 24. A commented-out import is not a binding: the export check must ignore it,
//     or a stray comment blocks every release.
{
  const okRepo = makeRepo();
  const file = path.join(okRepo, 'src', 'options.js');
  const source = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file,
    `// import { legacyHelper } from './lib/ext.js'\n/* import { alsoGone } from './lib/nope.js' */\n${source}`, 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `a commented-out import must build (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}
// 25. `export default` and multi-declarator exports are real exports and must be
//     recognised, otherwise adding one breaks every importer's build.
{
  const okRepo = makeRepo();
  fs.writeFileSync(path.join(okRepo, 'src', 'lib', 'fmt.js'),
    'export default function fmt(v) { return String(v); }\nexport const A = 1, B = 2;\n', 'utf8');
  const file = path.join(okRepo, 'src', 'options.js');
  const source = fs.readFileSync(file, 'utf8');
  const lines = source.split('\n');
  const at = lines.findIndex((l) => l.startsWith('import '));
  lines.splice(at, 0, "import fmt from './lib/fmt.js';", "import { A, B } from './lib/fmt.js';");
  const body = lines.findIndex((l) => l.startsWith('const fields'));
  lines.splice(body, 0, 'void fmt; void A; void B;');
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `default and multi-declarator exports must resolve (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}

// 21. A manifest that is not MV3 is refused outright by every current browser.
expectFailure('a manifest that declares Manifest V2', (repo) => {
  const file = path.join(repo, 'src', 'manifest.base.json');
  const manifest = readJson(file);
  manifest.manifest_version = 2;
  writeJson(file, manifest);
}, /manifest_version must be 3/);

// 22. A truncated PNG passes every header check but is refused by Chrome with
//     "Could not load icon" — the exact failure the validator documents itself as
//     preventing, so the terminating IEND chunk must be required.
expectFailure('a PNG icon truncated after its header', (repo) => {
  const file = path.join(repo, 'src', 'icons', 'icon16.png');
  const bytes = fs.readFileSync(file);
  // Signature + IHDR are intact; IDAT/CRC/IEND are gone.
  fs.writeFileSync(file, bytes.subarray(0, 60));
}, /truncated \(no terminating IEND chunk\)/);

// 23. A translation that *swaps* two placeholder mappings renders the wrong value
//     in the wrong slot (e.g. upload speed where download speed belongs) while the
//     key sets still match, so the mapping itself must be compared.
expectFailure('a locale that swaps two placeholder mappings', (repo) => {
  const file = path.join(repo, 'src', '_locales', 'zh_CN', 'messages.json');
  const messages = readJson(file);
  const placeholders = messages.popupGlobalStat.placeholders;
  const one = placeholders['1'].content;
  placeholders['1'].content = placeholders['2'].content;
  placeholders['2'].content = one;
  writeJson(file, messages);
}, /Locale placeholder mismatch[\s\S]*popupGlobalStat/);

// 24. `web_accessible_resources` names package paths handed to other origins; a
//     typo 404s at runtime with nothing in the build to catch it.
expectFailure('a web_accessible_resources entry that does not exist', (repo) => {
  const file = path.join(repo, 'src', 'manifest.base.json');
  const manifest = readJson(file);
  manifest.web_accessible_resources = [
    { resources: ['icons/missing.png'], matches: ['<all_urls>'] }
  ];
  writeJson(file, manifest);
}, /Manifest references missing file: icons\/missing\.png/);

// 25. An unquoted attribute is legal HTML and used to be invisible to the asset
//     check, so a missing unquoted `src` shipped as a blank image.
expectFailure('an unquoted src pointing at a missing asset', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>', '<body>\n  <img src=icons/missing32.png alt="">'), 'utf8');
}, /popup\.html -> icons\/missing32\.png/);

// 26. A remote `srcset` candidate and a remote `<base href>` are blocked by the
//     CSP / silently repoint every relative reference, and neither matched the
//     old `src|href` scan.
expectFailure('a remote srcset candidate', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>',
    '<body>\n  <img src="icons/icon32.png" srcset="https://cdn.example.com/i.png 2x" alt="">'), 'utf8');
}, /<img srcset> https:\/\/cdn\.example\.com\/i\.png/);

expectFailure('a remote <base href>', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>', '<body>\n  <base href="https://cdn.example.com/">'), 'utf8');
}, /<base> https:\/\/cdn\.example\.com\//);

// 27. A `url(...)` in a packaged stylesheet is a subresource too; a missing font
//     silently breaks the page's typography.
expectFailure('a packaged stylesheet referencing a missing font', (repo) => {
  const file = path.join(repo, 'src', 'theme.css');
  fs.appendFileSync(file, '\n@font-face { src: url("fonts/missing.woff2"); }\n', 'utf8');
}, /theme\.css -> fonts\/missing\.woff2/);

// 28. A manifest `__MSG_` key with no locale entry leaves the store listing (and
//     the toolbar tooltip) showing a raw placeholder token.
expectFailure('a manifest referencing an unknown locale message', (repo) => {
  const file = path.join(repo, 'src', 'manifest.base.json');
  const manifest = readJson(file);
  manifest.description = '__MSG_notARealKey__';
  writeJson(file, manifest);
}, /Manifest references unknown locale message: notARealKey/);

// 29. `background` must declare exactly one of service_worker / scripts: both is
//     rejected by the browser, and each target here adds one to a base with neither.
expectFailure('a base manifest declaring its own background', (repo) => {
  const file = path.join(repo, 'src', 'manifest.base.json');
  const manifest = readJson(file);
  manifest.background = { service_worker: 'background.js', scripts: ['background.js'] };
  writeJson(file, manifest);
}, /manifest\.base\.json must not declare `background`/);

// --------------------------------------------------- comments are not markup
// A commented-out reference or a `// TODO: t('oldKey')` note used to fail the
// build naming a file that is perfectly fine; the only workaround was to delete a
// working comment. Both must be ignored, while a *real* reference is still caught.
{
  const commented = makeRepo();
  const htmlFile = path.join(commented, 'src', 'popup.html');
  const html = fs.readFileSync(htmlFile, 'utf8');
  fs.writeFileSync(htmlFile, html.replace('<body>',
    '<body>\n  <!-- <img src="icons/old.png" alt=""> -->\n  <!-- <script src="https://cdn.example.com/x.js"></script> -->'), 'utf8');
  const optionsFile = path.join(commented, 'src', 'options.js');
  fs.appendFileSync(optionsFile,
    "\n// NOTE: replace t('placeholderKeyTodo') once the copy lands\n"
    + "const HELP = \" import { legacy } from './lib/old.js' \";\n"
    + "const TPL = `import { x } from './lib/gone.js'`;\n", 'utf8');
  const result = runBuild(commented);
  assert.equal(result.ok, true,
    `comments and quoted examples are not references (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
}
// A `data-src` lazy-loading attribute is not fetched by the page, so it must not be
// enforced as a real reference.
{
  const lazy = makeRepo();
  const file = path.join(lazy, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>', '<body>\n  <img data-src="lazy/never.png" alt="">'), 'utf8');
  const result = runBuild(lazy);
  assert.equal(result.ok, true, 'a data-src attribute is not a real asset reference');
}

// ------------------------------- a `>` inside an attribute does not blind the scan
// `[^>]*?` cannot cross a `>`, yet `>` is legal inside a quoted attribute value.
// One `>` earlier in the tag — `<script data-info="1 > 0" src="//host/x.js">`, or a
// genuine media query like `<link media="(width > 600px)">` — hid the whole tag from
// the remote-subresource check, so a package whose script the CSP blocks built
// cleanly. The scanner now parses tags instead of regex-matching them.
expectFailure('a remote script behind an attribute containing >', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>',
    '<body>\n  <script data-info="1 > 0" src="//cdn.example.com/x.js"></script>'), 'utf8');
}, /<script src> \/\/cdn\.example\.com\/x\.js \(not a package file; blocked by script-src 'self'\)/);

expectFailure('a remote stylesheet behind a media query containing >', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('</head>',
    '  <link media="(width > 600px)" rel="stylesheet" href="//cdn.example.com/x.css">\n</head>'), 'utf8');
}, /<link> \/\/cdn\.example\.com\/x\.css/);

// `<object data>` fetches a subresource too, and is dead under `object-src 'none'`.
expectFailure('a remote object data attribute', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>',
    '<body>\n  <object data="//cdn.example.com/x.svg"></object>'), 'utf8');
}, /<object> \/\/cdn\.example\.com\/x\.svg/);

// A CSS `@import "…"` carries no `url()`, so the url() scan never saw it.
expectFailure('a remote css @import in string form', (repo) => {
  const file = path.join(repo, 'src', 'theme.css');
  fs.appendFileSync(file, '\n@import "//cdn.example.com/theme.css";\n', 'utf8');
}, /@import in css \/\/cdn\.example\.com\/theme\.css/);

// ------------------------------------------ srcset separates on a bare comma
// HTML's candidate parser treats a comma as a separator with no whitespace
// required, so `1x,b.png` is two candidates and the browser fetches both.
expectFailure('a srcset candidate after a comma with no space', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>',
    '<body>\n  <img src="icons/icon16.png" srcset="icons/icon16.png 1x,icons/nope2x.png 2x" alt="">'), 'utf8');
}, /icons\/nope2x\.png \(srcset\)/);

// -------------------------------------- JS tokenizing: templates and regexes
// A template literal's `${…}` holes are code, and a nested template must not end
// the outer one. Treating the first nested backtick as the terminator re-scanned
// the remainder as code, so a closing `</td>` looked like a regex and swallowed the
// outer backtick — every later `export` vanished and the build named the importer.
{
  const nested = makeRepo();
  fs.writeFileSync(path.join(nested, 'src', 'lib', 'row.js'),
    'export const row = (items) => `<td>${items.map((it) => `<b>${it}</b>`).join(\'\')}</td>`;\n'
    + 'export const after = 1;\n', 'utf8');
  const file = path.join(nested, 'src', 'popup.js');
  fs.writeFileSync(file, "import { after } from './lib/row.js';\nvoid after;\n" + fs.readFileSync(file, 'utf8'), 'utf8');
  const result = runBuild(nested);
  assert.equal(result.ok, true,
    `a nested template literal does not desync the tokenizer (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
}
// A `t('key')` inside a `${…}` hole is a live call, not template text.
expectFailure('a t() call inside a template interpolation', (repo) => {
  const file = path.join(repo, 'src', 'options.js');
  fs.appendFileSync(file, '\nvoid `${t(\'definitelyMissingKey\')}`;\n', 'utf8');
}, /Missing locale keys[\s\S]*definitelyMissingKey/);
// `if (x) /re/` — the `/` after a statement-head `)` starts a regex, not a
// division; reading it as division let the quote inside the regex open a string.
{
  const regexAfterParen = makeRepo();
  const file = path.join(regexAfterParen, 'src', 'lib', 'ext.js');
  const source = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file,
    "export function unquote(token) {\n  if (token) /^['\"]/.test(token) && (token = token.slice(1, -1));\n  return token;\n}\n"
    + source, 'utf8');
  const result = runBuild(regexAfterParen);
  assert.equal(result.ok, true,
    `a regex after an if-head paren does not open a string (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
}
// An apostrophe inside a comment must not shift the specifier pairing and silently
// disable the export check for the whole statement.
expectFailure('an apostrophe in a comment inside an import statement', (repo) => {
  const file = path.join(repo, 'src', 'popup.js');
  fs.writeFileSync(file,
    "import {\n  noSuchExport, // it's not exported\n} from './lib/rpc.js';\n" + fs.readFileSync(file, 'utf8'), 'utf8');
}, /no export named 'noSuchExport'/);
// A destructured `export const { a, b } = …` declares `a` and `b`.
{
  const destructured = makeRepo();
  fs.writeFileSync(path.join(destructured, 'src', 'lib', 'pair.js'),
    'export const { alpha, beta } = { alpha: 1, beta: 2 };\n', 'utf8');
  const file = path.join(destructured, 'src', 'popup.js');
  fs.writeFileSync(file, "import { alpha } from './lib/pair.js';\nvoid alpha;\n" + fs.readFileSync(file, 'utf8'), 'utf8');
  const result = runBuild(destructured);
  assert.equal(result.ok, true,
    `a destructured export is recognised (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
}

// ---------------------------------------------------- stray files are skipped
// A stray note in src/ must not ship, and must not fail the build: the copy step
// warns instead, which is the difference between noise and a broken release.
const strayRepo = makeRepo();
fs.writeFileSync(path.join(strayRepo, 'src', 'notes.md'), '# scratch\n', 'utf8');
const strayBuild = runBuild(strayRepo);
assert.equal(strayBuild.status, 0, 'a stray markdown file in src/ does not fail the build');
assert.match(strayBuild.output, /Skipping stray file: notes\.md/, 'the build warns about the stray file it skipped');
assert.equal(fs.existsSync(path.join(strayRepo, 'dist', 'Aria2-Download-Chromium', 'notes.md')), false, 'the stray file is not packaged');

// ------------------------------------- protocol-relative refs are remote refs
// A protocol-relative URL (`//cdn.example/x.js`) is a *network* reference: the
// page resolves it against the extension's own scheme and fetches another host.
// `checkRef()` treated the leading `//` as "absolute, therefore local" and
// `checkRemote()` only knew the scheme form, so the two checks cancelled out and
// one deleted character (`https:` -> `//`) shipped a popup whose only script the
// CSP blocks. Every subresource position must reject it.
expectFailure('a protocol-relative remote script', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('src="popup.js"', 'src="//cdn.example.com/popup.js"'), 'utf8');
}, /<script src> \/\/cdn\.example\.com\/popup\.js \(not a package file; blocked by script-src 'self'\)/);

expectFailure('a protocol-relative srcset candidate', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>',
    '<body>\n  <img src="icons/icon32.png" srcset="//cdn.example.com/i.png 2x" alt="">'), 'utf8');
}, /<img srcset> \/\/cdn\.example\.com\/i\.png/);

expectFailure('a protocol-relative url() in a stylesheet', (repo) => {
  const file = path.join(repo, 'src', 'theme.css');
  fs.appendFileSync(file, '\nbody { background: url("//cdn.example.com/bg.png"); }\n', 'utf8');
}, /theme\.css -> url\(\) in css \/\/cdn\.example\.com\/bg\.png/);

// ------------------------------------------------- srcset is parsed like HTML
// `srcset` candidates are comma-separated, but a `data:` URI contains commas of
// its own. Splitting on every comma cut an inline image in half and reported the
// tail as a missing relative asset, so a legal 1x/2x inline icon failed the
// build. The candidate list must follow the HTML parser instead.
{
  const inline = makeRepo();
  const file = path.join(inline, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>',
    '<body>\n  <img src="icons/icon16.png" imagesrcset="data:image/png;base64,iVBORw0KGgo= 2x" alt="">'), 'utf8');
  const result = runBuild(inline);
  assert.equal(result.ok, true,
    `a data: URI in srcset is self-contained, not a package path (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
}
// ...while a genuine relative srcset candidate is still resolved.
expectFailure('a relative srcset candidate pointing at a missing file', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>',
    '<body>\n  <img src="icons/icon16.png" srcset="icons/nope.png 2x" alt="">'), 'utf8');
}, /icons\/nope\.png \(srcset\)/);

// A comma *inside* a URL is ordinary content, not a candidate separator: only a
// URL that ends with a comma is its own candidate. Splitting at any comma cut
// `icons/a,b.png` in half and then reported `b.png` as a missing file.
{
  const commaInUrl = makeRepo();
  const file = path.join(commaInUrl, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>',
    '<body>\n  <img src="icons/icon16.png" srcset="icons/icon16.png 1x,icons/a,b.png 2x" alt="">'), 'utf8');
  // `icons/a,b.png` does not exist, so the failure must name the whole URL rather
  // than the fragment after the comma.
  const result = runBuild(commaInUrl);
  assert.equal(result.ok, false, 'a srcset URL containing a comma is still resolved');
  assert.match(result.output, /icons\/a,b\.png \(srcset\)/,
    'the comma stays part of the URL instead of splitting it into two candidates');
}

// ---------------------------------- regex literals are not string delimiters
// `/['"]/` is ordinary in a text-handling module, but the old scanners had no
// notion of regex literals: the quote inside one opened a "string" that never
// closed, every later `export` vanished, and the build failed naming four
// innocent importers instead of the file that contains the regex.
{
  const regexRepo = makeRepo();
  const file = path.join(regexRepo, 'src', 'lib', 'ext.js');
  const source = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, `const QUOTE_RE = /['"]/g;\nvoid QUOTE_RE;\n${source}`, 'utf8');
  const result = runBuild(regexRepo);
  assert.equal(result.ok, true,
    `a quote inside a regex literal does not open a string (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
}

// ------------------------------ a quoted example is not a real dependency
// The mask that protects the import scanner from string contents is not enough
// for the i18n scan: a real `t('key')` argument *is* a string literal. Both must
// keep working — the documented call is ignored, the real one is still checked.
{
  const quoted = makeRepo();
  const file = path.join(quoted, 'src', 'options.js');
  const source = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file,
    'const HELP = "import { oldHelper } from \'./lib/ext.js\';";\n'
    + 'const HINT = "call t(\'definitelyMissingKey\') to render";\n'
    + 'void HELP; void HINT;\n' + source, 'utf8');
  const result = runBuild(quoted);
  assert.equal(result.ok, true,
    `a string that quotes an import or a t() call is not code (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
}
// The same scan must still catch a real call in that same file.
expectFailure('a real t() call with a missing key next to a quoted one', (repo) => {
  const file = path.join(repo, 'src', 'options.js');
  fs.appendFileSync(file,
    '\nconst DOC = "call t(\'alsoMissing\') to render";\n'
    + "void DOC;\nvoid t('definitelyMissingKey');\n", 'utf8');
}, /Missing locale keys[\s\S]*definitelyMissingKey/);

// --------------------------- raw-text element bodies are not markup
// A `<` inside a `<style>` block (or a `<script>`, a `<textarea>`, the `<title>`)
// is text, not a tag. Treating it as markup turned a CSS comment such as
// `/* replaced the old <img src="icons/old-logo.png"> markup *&#47;` into a phantom
// start tag and failed the build for a reference the browser never requests.
{
  const rawText = makeRepo();
  const file = path.join(rawText, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('  </style>',
    '    /* replaced the old <img src="icons/old-logo.png"> markup */\n  </style>'), 'utf8');
  const result = runBuild(rawText);
  assert.equal(result.ok, true,
    `a tag-shaped string inside a style block is not a reference (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
}

// -------------------------------------- a meta refresh target is the url= part
// `<meta http-equiv="refresh" content="30;url=options.html">` is a legal page;
// the whole `content` value is not a path, so resolving it literally rejected the
// very form the branch exists to support.
{
  const refresh = makeRepo();
  const file = path.join(refresh, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<meta charset="UTF-8">',
    '<meta charset="UTF-8">\n  <meta http-equiv="refresh" content="30;url=options.html">'), 'utf8');
  const result = runBuild(refresh);
  assert.equal(result.ok, true,
    `a meta refresh with a delay resolves its url= target (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
}
expectFailure('a meta refresh pointing at a missing page', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<meta charset="UTF-8">',
    '<meta charset="UTF-8">\n  <meta http-equiv="refresh" content="5;url=missing-page.html">'), 'utf8');
}, /missing-page\.html/);

// --------------------------------------------- the single-path icon form
// Chrome accepts `"default_icon": "icons/icon32.png"` as well as the dictionary.
// Iterating the string with Object.entries walked its *characters*, so a valid
// package failed with "Manifest references missing file: i".
{
  const singleIcon = makeRepo();
  const file = path.join(singleIcon, 'src', 'manifest.base.json');
  const manifest = readJson(file);
  manifest.action.default_icon = 'icons/icon32.png';
  writeJson(file, manifest);
  const result = runBuild(singleIcon);
  assert.equal(result.ok, true,
    `the single-path default_icon form is accepted (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
  // ...and the file it names is still validated as a real PNG.
  const broken = makeRepo();
  const brokenManifest = path.join(broken, 'src', 'manifest.base.json');
  const brokenJson = readJson(brokenManifest);
  brokenJson.action.default_icon = 'icons/missing.png';
  writeJson(brokenManifest, brokenJson);
  const brokenResult = runBuild(broken);
  assert.equal(brokenResult.ok, false, 'a single-path icon that does not exist still fails');
  assert.match(brokenResult.output, /Manifest references missing file: icons\/missing\.png/);
}

// ------------------------------ manifest paths beyond icons/pages/background
// A content script or sandbox page that was never packaged is a dead reference
// the browser only reports at load time, so it has to fail here.
for (const [label, mutate, expected] of [
  ['a content script that was never packaged', (manifest) => {
    manifest.content_scripts = [{ matches: ['<all_urls>'], js: ['content/missing.js'] }];
  }, /content\/missing\.js/],
  ['a content script stylesheet that was never packaged', (manifest) => {
    manifest.content_scripts = [{ matches: ['<all_urls>'], css: ['content/missing.css'] }];
  }, /content\/missing\.css/],
  ['a sandbox page that was never packaged', (manifest) => {
    manifest.sandbox = { pages: ['sandbox/missing.html'] };
  }, /sandbox\/missing\.html/],
  ['a DNR ruleset that was never packaged', (manifest) => {
    manifest.declarative_net_request = { rule_resources: [{ id: 'r', enabled: true, path: 'rules/missing.json' }] };
  }, /rules\/missing\.json/]
]) {
  expectFailure(label, (repo) => {
    const file = path.join(repo, 'src', 'manifest.base.json');
    const manifest = readJson(file);
    mutate(manifest);
    writeJson(file, manifest);
  }, expected);
}

// ---------------------------------------- image-set() carries subresources
// The strings inside `image-set()` are not wrapped in `url()`, so the CSS scan
// never saw them: a missing file there is a silently blank background.
expectFailure('a CSS image-set() pointing at a missing file', (repo) => {
  const file = path.join(repo, 'src', 'theme.css');
  fs.appendFileSync(file, '\n.brand img { background-image: image-set("icons/nope.png" 1x); }\n', 'utf8');
}, /icons\/nope\.png \(image-set, css\)/);

// ------------------------------------ i18n attributes in every quoting form
// `data-i18n='key'` and `data-i18n=key` are legal HTML. A regex that only
// accepted double quotes skipped them, so a key that does not exist rendered as
// its raw token in the page.
for (const [label, replacement] of [
  ['single-quoted', "data-i18n='missingAttrKey'"],
  ['unquoted', 'data-i18n=missingAttrKey']
]) {
  expectFailure(`a ${label} data-i18n attribute referencing a missing key`, (repo) => {
    const file = path.join(repo, 'src', 'popup.html');
    const html = fs.readFileSync(file, 'utf8');
    const [attribute] = html.match(/data-i18n="[A-Za-z0-9_]+"/) ?? [];
    assert.ok(attribute, 'the popup has a data-i18n attribute to break');
    fs.writeFileSync(file, html.replace(attribute, replacement), 'utf8');
  }, /Missing locale keys[\s\S]*missingAttrKey/);
}

// -------------------- a comma inside a literal is not a declarator separator
// The declarator walk splits on commas at brace depth zero, so a literal that
// contributes a comma or a brace to the masked text invents a binding. A template
// with a `${…}` hole used to emit `}}` (the trailing segment starts at the `}`
// that closed the hole), which unbalanced the walk entirely.
{
  const tricky = makeRepo();
  const file = path.join(tricky, 'src', 'lib', 'shapes.js');
  fs.writeFileSync(file, [
    'export const re = /a,b/g, re2 = /c,d/g;',
    'export const tpl = `${re.source},${re2.source}`, n = 2;',
    'export const obj = { a: 1, b: 2 }, m = 3;',
    'export const str = "x,y", k = 4;',
    ''
  ].join('\n'), 'utf8');
  const importer = path.join(tricky, 'src', 'options.js');
  const source = fs.readFileSync(importer, 'utf8');
  fs.writeFileSync(importer,
    "import { re, re2, tpl, n, obj, m, str, k } from './lib/shapes.js';\n"
    + 'void [re, re2, tpl, n, obj, m, str, k];\n' + source, 'utf8');
  const result = runBuild(tricky);
  assert.equal(result.ok, true,
    `a comma or brace inside a literal does not invent or hide a binding (output: ${result.output.trim().split('\n').slice(0, 5).join(' | ')})`);
}

// ---------------------------- nested destructuring exports bind the leaf
// `export const { a: { b } } = …` binds `b`, not `a`. Decoding one level deep
// reported the key, so it both rejected a correct `import { b }` and accepted an
// `import { a }` that throws at runtime.
{
  const nested = makeRepo();
  fs.writeFileSync(path.join(nested, 'src', 'lib', 'deep.js'),
    'export const { a: { b } } = { a: { b: 1 } };\n', 'utf8');
  const file = path.join(nested, 'src', 'options.js');
  const source = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, "import { b } from './lib/deep.js';\nvoid b;\n" + source, 'utf8');
  const ok = runBuild(nested);
  assert.equal(ok.ok, true,
    `the leaf binding of a nested pattern is recognised (output: ${ok.output.trim().split('\n').slice(0, 5).join(' | ')})`);

  const wrong = makeRepo();
  fs.writeFileSync(path.join(wrong, 'src', 'lib', 'deep.js'),
    'export const { a: { b } } = { a: { b: 1 } };\n', 'utf8');
  const wrongFile = path.join(wrong, 'src', 'options.js');
  const wrongSource = fs.readFileSync(wrongFile, 'utf8');
  fs.writeFileSync(wrongFile, "import { a } from './lib/deep.js';\nvoid a;\n" + wrongSource, 'utf8');
  const bad = runBuild(wrong);
  assert.equal(bad.ok, false, 'the pattern key is not an exported binding');
  assert.match(bad.output, /no export named 'a'/);
}

// ---------------------------------- import/export scans are whitespace-agnostic
// `import{a}from'./x.js'`, `export{a}from'./x.js'` and `import'./x.js'` are all
// legal JavaScript. Requiring a space after the keyword made the whole statement
// invisible to the validator, so a missing module or a renamed export in such a
// line shipped without a word — the last line of defence silently switched off.
for (const [label, importer] of [
  ['a no-space named import of a missing module', "import{noSuchThing}from'./lib/does-not-exist.js';\n"],
  ['a no-space side-effect import of a missing module', "import'./lib/does-not-exist.js';\n"],
  ['a no-space re-export from a missing module', "export{thing}from'./lib/does-not-exist.js';\n"],
  ['a no-space named import of a renamed export', "import{noSuchThing}from'./ext.js';\n"]
]) {
  // The specifier must resolve (the file lives in src/lib/), so the failure can
  // only come from the binding check — an earlier version pointed it at
  // './lib/ext.js', which does not exist from there, and the assertion passed for
  // the wrong reason.
  const expected = importer.includes('noSuchThing') && importer.includes("'./ext.js'")
    ? /Unresolved module imports[\s\S]*no export named 'noSuchThing'/
    : /Unresolved module imports/;
  expectFailure(label, (repo) => {
    const file = path.join(repo, 'src', 'lib', 'nospace.js');
    fs.writeFileSync(file, importer, 'utf8');
  }, expected);
}
// ...and a no-space import of a real module is still accepted.
{
  const okRepo = makeRepo();
  fs.writeFileSync(path.join(okRepo, 'src', 'lib', 'nospace.js'),
    "import{extractFilename}from'./ext.js';\nexport const use = (p) => extractFilename(p);\n", 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `a no-space import of a real export must build (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}

// ------------------------- a template hole containing a regex or a comment
// The hole walker used to skip only quoted strings, so a regex or a comment with
// an unbalanced brace desynchronised the brace count and swallowed the rest of the
// module as "hole" — every import and export after it stopped being validated in
// both directions (a renamed export was not caught, and a real one was reported
// missing).
expectFailure('an import after a template hole containing a regex with a brace', (repo) => {
  fs.writeFileSync(path.join(repo, 'src', 'lib', 'hole.js'),
    "export const pad = (x) => `${/{/.test(x) ? 'a' : 'b'}`;\n"
    + "import { noSuchThing } from './ext.js';\n"
    + "export const after = 1;\n", 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'lib', 'hole-user.js'),
    "import { after } from './hole.js';\nexport const use = after;\n", 'utf8');
}, /Unresolved module imports[\s\S]*no export named 'noSuchThing'/);
expectFailure('an import after a template hole containing a comment with a brace', (repo) => {
  fs.writeFileSync(path.join(repo, 'src', 'lib', 'hole2.js'),
    "export const pad = (x) => `${x /* { */}`;\n"
    + "import { noSuchThing } from './ext.js';\n"
    + "export const after = 1;\n", 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'lib', 'hole2-user.js'),
    "import { after } from './hole2.js';\nexport const use = after;\n", 'utf8');
}, /Unresolved module imports[\s\S]*no export named 'noSuchThing'/);
// ...and the export declared after such a hole is still visible to its importer.
{
  const okRepo = makeRepo();
  fs.writeFileSync(path.join(okRepo, 'src', 'lib', 'hole3.js'),
    "export const pad = (x) => `${/{/.test(x) ? 'a' : 'b'}`;\n"
    + "export const after = 1;\n", 'utf8');
  fs.writeFileSync(path.join(okRepo, 'src', 'lib', 'hole3-user.js'),
    "import { after } from './hole3.js';\nexport const use = after;\n", 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `an export after a regex-bearing hole must still resolve (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}

// ------------------------- a literal followed by a division is not a regex
// `"4" / 2` used to be read as the start of a regex, which swallowed the rest of
// the line as literal text — an `export` on that line vanished from the export set
// and its importer was reported as importing a name that does not exist.
{
  const okRepo = makeRepo();
  fs.writeFileSync(path.join(okRepo, 'src', 'lib', 'div.js'),
    "export const q = '4' / 2; export const after = 1;\n", 'utf8');
  fs.writeFileSync(path.join(okRepo, 'src', 'lib', 'div-user.js'),
    "import { after } from './div.js';\nexport const use = after;\n", 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `a division after a string literal must not hide the rest of the line (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}

// ---------------------------------------------- a quoted meta-refresh target
{
  const okRepo = makeRepo();
  const file = path.join(okRepo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<head>',
    '<head>\n  <meta http-equiv="refresh" content="0; URL=\'options.html\'">'), 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `a quoted meta-refresh target must build (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}

// ------------------------------------------------------- a JSON module import
{
  const okRepo = makeRepo();
  fs.writeFileSync(path.join(okRepo, 'src', 'lib', 'data.json'), '{"a":1}\n', 'utf8');
  fs.writeFileSync(path.join(okRepo, 'src', 'lib', 'json-user.js'),
    "import data from './data.json' with { type: 'json' };\nexport const use = data;\n", 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `a JSON module import must build (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}

// ----------------------------------- data-i18n-aria-label keys are validated too
expectFailure('an aria-label i18n attribute referencing a missing key', (repo) => {
  const file = path.join(repo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('data-i18n-aria-label="popupUriLabel"', 'data-i18n-aria-label="missingAriaKey"'), 'utf8');
}, /Missing locale keys[\s\S]*missingAriaKey/);

// ------------------------------------ a failed build leaves no half-built dist
// A Chromium folder without manifest.json (or only one of the two targets) is
// exactly what a hand-rolled `zip` would pick up.
{
  const brokenRepo = makeRepo();
  fs.writeFileSync(path.join(brokenRepo, 'src', 'options.js'), 'const broken = (;\n', 'utf8');
  const failed = runBuild(brokenRepo);
  assert.equal(failed.ok, false, 'the broken build fails');
  assert.equal(fs.existsSync(path.join(brokenRepo, 'dist')), false,
    'and dist/ is removed, so no partial package can be zipped by hand');
  assert.match(failed.output, /dist\/ removed/, 'the removal is announced');
}
{
  const staleRepo = makeRepo();
  assert.equal(runBuild(staleRepo, { version: '2.0.0' }).ok, true, 'a first good build');
  assert.equal(fs.existsSync(path.join(staleRepo, 'dist')), true, 'produced a dist/');
  const rejected = runBuild(staleRepo, { version: '2.0.0.0.0' });
  assert.equal(rejected.ok, false, 'an invalid version is rejected');
  assert.equal(fs.existsSync(path.join(staleRepo, 'dist')), false,
    'and the previous version is not left behind to be packaged by mistake');
}

// ------------------- the loosened import scan must not read ordinary code as an import
// `[^'"]*?` crossed newlines, so the `.from` of a property access followed by a
// string statement looked like an import of that string and failed a valid module.
{
  const okRepo = makeRepo();
  fs.writeFileSync(path.join(okRepo, 'src', 'lib', 'asi.js'),
    "const obj = { from: 1 };\nexport const x = obj.from\n'./nope-not-real.js'\nexport const keep = 1;\n", 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `a property named "from" followed by a string statement is not an import (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}
// ...while a real multi-line named import is still validated.
expectFailure('a multi-line named import of a renamed export', (repo) => {
  fs.writeFileSync(path.join(repo, 'src', 'lib', 'multiline.js'),
    "import {\n  noSuchThing\n} from './ext.js';\nexport const use = noSuchThing;\n", 'utf8');
}, /Unresolved module imports[\s\S]*no export named 'noSuchThing'/);

// ------------------- a dynamic import inside a template hole is real code
// The mask blanks a `${…}` hole wholesale (the shape scanners need that), which
// silently hid an `import()` inside one from the module validator.
expectFailure('a dynamic import inside a template hole', (repo) => {
  fs.writeFileSync(path.join(repo, 'src', 'lib', 'hole-import.js'),
    "export const load = async (x) => `${await import('./missing-in-hole.js')}`;\n", 'utf8');
}, /Unresolved module imports[\s\S]*missing-in-hole\.js/);
// ...and an import-shaped *string* inside a hole is still not a dependency.
{
  const okRepo = makeRepo();
  fs.writeFileSync(path.join(okRepo, 'src', 'lib', 'hole-string.js'),
    "export const help = (x) => `${\"import { y } from './never-imported.js'\"}`;\n", 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `a quoted import example inside a hole must not fail the build (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}

// ------------------- inline scripts and script preloads are blocked by the CSP
for (const [label, markup, expected] of [
  ['an inline script', '<script>alert(document.cookie)</script>', /inline <script> \(blocked by script-src 'self'/],
  ['an inline module script', '<script type="module">import { x } from "./x.js";</script>', /inline <script>/],
  ['a data: modulepreload', '<link rel="modulepreload" href="data:text/javascript,alert(1)">', /<link href> data:text\/javascript,alert\(1\) \(not a package file/],
  ['a data: script preload', '<link rel="preload" as="script" href="data:text/javascript,alert(1)">', /<link href> data:text\/javascript,alert\(1\) \(not a package file/]
]) {
  expectFailure(label, (repo) => {
    const file = path.join(repo, 'src', 'popup.html');
    const html = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, html.replace('<body>', `<body>\n  ${markup}`), 'utf8');
  }, expected);
}
// ...and a script tag with no body (an empty inline script) is not flagged.
{
  const okRepo = makeRepo();
  const file = path.join(okRepo, 'src', 'popup.html');
  const html = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, html.replace('<body>', '<body>\n  <script></script>'), 'utf8');
  const built = runBuild(okRepo);
  assert.equal(built.status, 0,
    `an empty inline script must build (output: ${built.output.trim().split('\n').slice(0, 4).join(' | ')})`);
}

// ------------------- a failure before the target loop clears dist/ too
// The locale/manifest checks run before the per-target loop, so they used to leave
// the previous run's complete package behind.
{
  const staleRepo = makeRepo();
  assert.equal(runBuild(staleRepo, { version: '3.3.3' }).ok, true, 'a first good build');
  const file = path.join(staleRepo, 'src', '_locales', 'zh_CN', 'messages.json');
  const messages = readJson(file);
  assert.ok(messages.popupGlobalStat?.placeholders?.['3'], 'zh_CN still has the third placeholder to drop');
  delete messages.popupGlobalStat.placeholders['3'];
  messages.popupGlobalStat.message = messages.popupGlobalStat.message.replace(/\s*\$3/, '');
  writeJson(file, messages);
  const failed = runBuild(staleRepo, { version: '4.4.4' });
  assert.equal(failed.ok, false, 'a locale placeholder mismatch fails the build');
  assert.equal(fs.existsSync(path.join(staleRepo, 'dist')), false,
    'and the previous version is not left behind');
}

// ------------------- a stray .txt is skipped like a stray .md
{
  const txtRepo = makeRepo();
  fs.writeFileSync(path.join(txtRepo, 'src', 'notes.txt'), 'scratch\n', 'utf8');
  const built = runBuild(txtRepo);
  assert.equal(built.ok, true, 'a stray text file does not fail the build');
  assert.match(built.output, /Skipping stray file: notes\.txt/, 'and is reported as skipped');
  assert.equal(fs.existsSync(path.join(txtRepo, 'dist', 'Aria2-Download-Chromium', 'notes.txt')), false,
    'and is not packaged');
}

console.log('ALL TESTS PASSED: build (real build into a throwaway repo copy, Chromium service-worker and Firefox background.scripts manifests with their version floors, store-legal version numbers, packaged icons/pages/modules/locales, no manifest template or stray markdown shipped, every __MSG_ key resolved, byte-identical rebuilds from an empty dist, BUILD_VERSION acceptance (v-prefix, 4 parts, 65535) and rejection (leading zero, >65535, 5 parts, prerelease, empty), and each validator failing loudly on the input it exists to catch: locale key parity, empty messages, undeclared placeholders, missing manifest icons, missing HTML assets, unresolved relative imports, literal t() keys, data-i18n keys and JS syntax errors, plus stray-file skipping, bare and dynamic import specifiers, root-absolute HTML references both accepted and rejected, renamed/missing export bindings and missing default exports, corrupt and mis-sized PNG icons, manifest references escaping the package, MV3-rejected CSP sources, remote script references, non-MV3 manifests, cross-locale placeholder parity, protocol-relative remote references in src, srcset and CSS url(), a `>` inside a quoted attribute or a media query not hiding a remote subresource, `<object data>` and CSS `@import` string form, srcset candidate splitting that keeps a data: URI whole and separates on a bare comma, nested template literals with `${}` holes, a t() call inside an interpolation, regex literals containing quote characters, a regex after a statement-head paren, an apostrophe inside an import comment not disabling the binding check, and destructured export names, and that the remote-subresource, CSP and export checks do not reject navigation links, data: images, inline styles, commented-out imports, quoted import/t() examples, default/multi-declarator exports, or a comma/brace inside a literal — plus raw-text element bodies, meta-refresh targets, the single-path default_icon form, content_scripts/sandbox/DNR paths, image-set() and single-quoted or unquoted i18n attributes)');
