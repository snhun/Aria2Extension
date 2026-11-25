import {
  ext,
  getConfig,
  normalizeProxy,
  isHttpUrl,
  parseSupportedUrl,
  isSupportedDownloadUrl,
  applyStorageChanges
} from './lib/ext.js';
import { t } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';

let cachedCfg = null;
let cfgPromise = null;
let cfgVersion = 0;
let cachedRpc = null;
let excludedList = [];
let menuSetupPromise = null;
let notifyIconUrl = '';

const handledIds = new Map();
const HANDLED_TTL_MS = 15000;

function markHandled(id) {
  const now = Date.now();
  if (handledIds.size >= 20) {
    for (const [k, ts] of handledIds) {
      if (now - ts > HANDLED_TTL_MS) handledIds.delete(k);
    }
    while (handledIds.size >= 200) {
      handledIds.delete(handledIds.keys().next().value);
    }
  }
  handledIds.set(id, now);
}

function isHandled(id) {
  const ts = handledIds.get(id);
  if (!ts) return false;
  if (Date.now() - ts > HANDLED_TTL_MS) {
    handledIds.delete(id);
    return false;
  }
  return true;
}

function parseExcluded(text = '') {
  if (typeof text !== 'string' || !text) return [];
  const set = new Set();
  for (const raw of text.split(/\r?\n/)) {
    let s = raw.trim().toLowerCase();
    if (!s) continue;
    if (s.includes('://')) {
      try { s = new URL(s).hostname.toLowerCase(); } catch {}
    } else if (s.startsWith('[')) {
      const m = s.match(/^\[[^\]]+\]/);
      if (m) {
        try { s = new URL(`http://${m[0]}`).hostname.toLowerCase(); } catch { s = m[0]; }
      }
    } else {
      s = s.split('/')[0];
      const firstColon = s.indexOf(':');
      if (firstColon !== -1) {
        if (s.indexOf(':', firstColon + 1) !== -1) {
          try { s = new URL(`http://[${s}]`).hostname.toLowerCase(); } catch {}
        } else {
          s = s.slice(0, firstColon);
        }
      }
    }
    s = s.replace(/^(\*\.)+|\.+$/g, '').replace(/^\.+/, '');
    if (s) set.add(s);
  }
  return [...set];
}

function ensureConfig() {
  if (cachedCfg) return Promise.resolve(cachedCfg);
  if (!cfgPromise) {
    const version = cfgVersion;
    const p = getConfig()
      .then((cfg) => {
        if (version !== cfgVersion) return ensureConfig();
        cachedCfg = cfg;
        excludedList = parseExcluded(cfg.excludedDomains);
        return cfg;
      })
      .finally(() => {
        if (cfgPromise === p) cfgPromise = null;
      });
    cfgPromise = p;
  }
  return cfgPromise;
}

function getRpcClient(cfg) {
  const url = typeof cfg.rpcUrl === 'string' ? cfg.rpcUrl.trim() : '';
  const secret = typeof cfg.rpcSecret === 'string' ? cfg.rpcSecret.trim() : '';
  if (!cachedRpc || cachedRpc.url !== url || cachedRpc.secret !== secret) {
    cachedRpc = new Aria2RPC(url, secret);
  }
  return cachedRpc;
}

ext.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  cfgVersion++;
  if (!cachedCfg) {
    cfgPromise = null;
    return;
  }
  applyStorageChanges(cachedCfg, changes);
  if (changes.excludedDomains) {
    excludedList = parseExcluded(cachedCfg.excludedDomains);
  }
  if (changes.rpcUrl || changes.rpcSecret) {
    cachedRpc = null;
  }
});

ensureConfig().catch(() => {});

function setupContextMenu() {
  if (menuSetupPromise) return menuSetupPromise;
  menuSetupPromise = (async () => {
    try {
      await ext.contextMenus.removeAll();
    } catch {}
    try {
      ext.contextMenus.create(
        {
          id: 'send-to-aria2',
          title: t('contextMenuSend'),
          contexts: ['link']
        },
        () => { void ext.runtime?.lastError; }
      );
    } catch {}
  })().finally(() => {
    menuSetupPromise = null;
  });
  return menuSetupPromise;
}

ext.runtime.onInstalled.addListener(setupContextMenu);
ext.runtime.onStartup?.addListener(setupContextMenu);

function isExcludedHost(hostname) {
  if (!excludedList.length || !hostname) return false;
  const host = hostname.toLowerCase();
  return excludedList.some(domain => host === domain || host.endsWith(`.${domain}`));
}

async function buildHeaders(url, referer, forwardCookies, { incognito = false, cookieStoreId = '' } = {}) {
  const headers = [];
  if (isHttpUrl(url) && isHttpUrl(referer)) headers.push(`Referer: ${referer}`);
  if (forwardCookies && ext.cookies && isHttpUrl(url)) {
    if (incognito && !cookieStoreId) return headers;
    try {
      const hasPerm = await ext.permissions.contains({ permissions: ['cookies'] });
      if (hasPerm) {
        const query = cookieStoreId ? { url, storeId: cookieStoreId } : { url };
        const cookies = await ext.cookies.getAll(query);
        if (cookies.length) {
          headers.push(`Cookie: ${cookies.map(c => `${c.name}=${c.value}`).join('; ')}`);
        }
      }
    } catch {}
  }
  return headers;
}

function notify(title, message) {
  try {
    if (!notifyIconUrl) notifyIconUrl = ext.runtime.getURL('icons/icon128.png');
    const res = ext.notifications.create({
      type: 'basic',
      iconUrl: notifyIconUrl,
      title: String(title || t('extName')),
      message: String(message || t('errUnknown'))
    });
    res?.catch?.(() => {});
  } catch {}
}

async function dispatchToAria2(url, { filename = '', referer = '', incognito = false, cookieStoreId = '' } = {}) {
  const cfg = await ensureConfig();
  const rpc = getRpcClient(cfg);
  const options = {};
  if (filename) options.out = filename;

  const globalProxy = normalizeProxy(cfg.globalProxy);
  if (globalProxy) options['all-proxy'] = globalProxy;

  const headers = await buildHeaders(url, referer, cfg.forwardCookies, { incognito, cookieStoreId });
  if (headers.length) options.header = headers;

  await rpc.addUri(url, options);
  const label = filename || (url.length > 60 ? `${url.slice(0, 59)}…` : url);
  notify(t('extName'), t('notifyAdded', label));
}

ext.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'send-to-aria2' || !info.linkUrl) return;
  if (!isSupportedDownloadUrl(info.linkUrl)) {
    notify(t('notifyConnectFailed'), t('errUnsupportedUrl'));
    return;
  }
  try {
    await dispatchToAria2(info.linkUrl, {
      referer: tab?.url || '',
      incognito: Boolean(tab?.incognito),
      cookieStoreId: tab?.cookieStoreId || ''
    });
  } catch (err) {
    notify(t('notifyConnectFailed'), err.message);
  }
});

function extractFilename(pathStr) {
  if (!pathStr) return '';
  const name = (pathStr.split(/[\\/]/).pop() || '').trim();
  return (name === '.' || name === '..') ? '' : name;
}

function getCandidateUrl(item) {
  if (!item || isHandled(item.id)) return null;
  if (item.state && item.state !== 'in_progress') return null;
  return parseSupportedUrl(item.finalUrl || item.url);
}

function shouldInterceptSync(item, parsedUrl, cfg) {
  if (!cfg?.interceptEnabled || !parsedUrl || isExcludedHost(parsedUrl.hostname)) return false;
  const minBytes = (Number(cfg.minSizeMB) || 0) * 1024 * 1024;
  if (minBytes <= 0) return true;
  const size = item.fileSize > 0 ? item.fileSize : (item.totalBytes > 0 ? item.totalBytes : -1);
  return !(size > 0 && size < minBytes);
}

async function interceptDownload(item, parsedUrl, holdSuggest = false, prechecked = false) {
  if (!prechecked) {
    let cfg;
    try {
      cfg = await ensureConfig();
    } catch {
      return false;
    }
    if (isHandled(item.id) || !shouldInterceptSync(item, parsedUrl, cfg)) return false;
  }

  markHandled(item.id);
  const targetUrl = item.finalUrl || item.url;

  if (!holdSuggest) {
    try {
      await ext.downloads.pause(item.id);
    } catch {}
  }

  try {
    const filename = extractFilename(item.filename);
    await dispatchToAria2(targetUrl, {
      filename,
      referer: item.referrer || '',
      incognito: Boolean(item.incognito),
      cookieStoreId: item.cookieStoreId || ''
    });
    const canceled = await ext.downloads.cancel(item.id).then(() => true, () => false);
    if (canceled) {
      await ext.downloads.erase({ id: item.id }).catch(() => {});
    }
    return canceled;
  } catch (err) {
    if (!holdSuggest) {
      await ext.downloads.resume(item.id).catch(() => {});
    }
    notify(t('notifyFallbackTitle'), t('notifyFallbackBody', err.message));
    return false;
  }
}

if (ext.downloads.onDeterminingFilename) {
  ext.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const safeSuggest = () => {
      try { suggest(); } catch {}
    };
    if (cachedCfg && !cachedCfg.interceptEnabled) {
      safeSuggest();
      return;
    }
    const parsedUrl = getCandidateUrl(item);
    if (!parsedUrl) {
      safeSuggest();
      return;
    }
    const warmChecked = Boolean(cachedCfg);
    if (warmChecked && !shouldInterceptSync(item, parsedUrl, cachedCfg)) {
      safeSuggest();
      return;
    }
    interceptDownload(item, parsedUrl, true, warmChecked)
      .then((canceled) => { if (!canceled) safeSuggest(); }, safeSuggest);
    return true;
  });
} else {
  ext.downloads.onCreated.addListener((item) => {
    if (cachedCfg && !cachedCfg.interceptEnabled) return;
    const parsedUrl = getCandidateUrl(item);
    if (!parsedUrl) return;
    interceptDownload(item, parsedUrl, false, false).catch(() => {});
  });
}
