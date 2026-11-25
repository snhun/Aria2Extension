import { ext, getConfig, normalizeProxy } from './lib/ext.js';
import { t } from './lib/i18n.js';
import { Aria2RPC } from './lib/rpc.js';

let cachedCfg = null;
let cfgPromise = null;
let cachedRpc = null;
let excludedList = [];

const handledIds = new Map();
const HANDLED_TTL_MS = 15000;

function markHandled(id) {
  const now = Date.now();
  if (handledIds.size >= 20) {
    for (const [k, ts] of handledIds) {
      if (now - ts > HANDLED_TTL_MS) handledIds.delete(k);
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
  return text.split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(Boolean);
}

function ensureConfig() {
  if (cachedCfg) return Promise.resolve(cachedCfg);
  if (!cfgPromise) {
    cfgPromise = getConfig()
      .then((cfg) => {
        cachedCfg = cfg;
        excludedList = parseExcluded(cfg.excludedDomains);
        return cfg;
      })
      .finally(() => {
        cfgPromise = null;
      });
  }
  return cfgPromise;
}

function getRpcClient(cfg) {
  if (!cachedRpc || cachedRpc.url !== (cfg.rpcUrl || '').trim() || cachedRpc.secret !== (cfg.rpcSecret || '').trim()) {
    cachedRpc = new Aria2RPC(cfg.rpcUrl, cfg.rpcSecret);
  }
  return cachedRpc;
}

ext.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (!cachedCfg) {
    cfgPromise = null;
    return;
  }
  for (const [k, { newValue }] of Object.entries(changes)) {
    cachedCfg[k] = newValue;
  }
  if (changes.excludedDomains) {
    excludedList = parseExcluded(cachedCfg.excludedDomains);
  }
  if (changes.rpcUrl || changes.rpcSecret) {
    cachedRpc = null;
  }
});

ensureConfig().catch(() => {});

async function setupContextMenu() {
  try {
    await ext.contextMenus.removeAll();
  } catch {}
  try {
    ext.contextMenus.create({
      id: 'send-to-aria2',
      title: t('contextMenuSend'),
      contexts: ['link']
    });
  } catch {}
}

ext.runtime.onInstalled.addListener(setupContextMenu);
ext.runtime.onStartup?.addListener(setupContextMenu);

function isExcludedUrl(urlStr) {
  try {
    const { protocol, hostname } = new URL(urlStr);
    if (!['http:', 'https:', 'ftp:', 'magnet:'].includes(protocol)) return true;
    const host = hostname.toLowerCase();
    return excludedList.some(domain => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return true;
  }
}

async function buildHeaders(url, referer, forwardCookies) {
  const headers = [];
  if (referer) headers.push(`Referer: ${referer}`);
  if (forwardCookies && ext.cookies && /^https?:\/\//i.test(url)) {
    try {
      const hasPerm = await ext.permissions.contains({ permissions: ['cookies'] });
      if (hasPerm) {
        const cookies = await ext.cookies.getAll({ url });
        if (cookies.length) {
          headers.push(`Cookie: ${cookies.map(c => `${c.name}=${c.value}`).join('; ')}`);
        }
      }
    } catch {}
  }
  return headers;
}

function notify(title, message) {
  ext.notifications.create({
    type: 'basic',
    iconUrl: ext.runtime.getURL('icons/icon128.png'),
    title,
    message
  });
}

async function dispatchToAria2(url, { filename = '', referer = '' } = {}) {
  const cfg = await ensureConfig();
  const rpc = getRpcClient(cfg);
  const options = {};
  if (filename) options.out = filename;

  const globalProxy = normalizeProxy(cfg.globalProxy);
  if (globalProxy) options['all-proxy'] = globalProxy;

  const headers = await buildHeaders(url, referer, cfg.forwardCookies);
  if (headers.length) options.header = headers;

  await rpc.addUri(url, options);
  notify(t('extName'), t('notifyAdded', filename || url.slice(0, 60)));
}

ext.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'send-to-aria2' || !info.linkUrl) return;
  try {
    await dispatchToAria2(info.linkUrl, { referer: tab?.url || '' });
  } catch (err) {
    notify(t('notifyConnectFailed'), err.message);
  }
});

function extractFilename(pathStr) {
  if (!pathStr) return '';
  return pathStr.split(/[\\/]/).pop() || '';
}

function shouldInterceptSync(item, cfg) {
  if (!item || !cfg?.interceptEnabled || isHandled(item.id)) return false;
  if (item.state && item.state !== 'in_progress') return false;
  const targetUrl = item.finalUrl || item.url;
  if (!targetUrl || isExcludedUrl(targetUrl)) return false;
  const minBytes = (Number(cfg.minSizeMB) || 0) * 1024 * 1024;
  return !(item.fileSize > 0 && item.fileSize < minBytes);
}

async function interceptDownload(item, suggestedName = '', holdSuggest = false) {
  if (!item || isHandled(item.id)) return;
  if (item.state && item.state !== 'in_progress') return;

  const cfg = await ensureConfig();
  if (!shouldInterceptSync(item, cfg)) return;

  markHandled(item.id);
  const targetUrl = item.finalUrl || item.url;

  if (!holdSuggest) {
    try {
      await ext.downloads.pause(item.id);
    } catch {}
  }

  try {
    const filename = extractFilename(suggestedName || item.filename);
    await dispatchToAria2(targetUrl, {
      filename,
      referer: item.referrer || ''
    });
    await ext.downloads.cancel(item.id).catch(() => {});
    await ext.downloads.erase({ id: item.id }).catch(() => {});
  } catch (err) {
    if (!holdSuggest) {
      await ext.downloads.resume(item.id).catch(() => {});
    }
    notify(t('notifyFallbackTitle'), t('notifyFallbackBody', err.message));
  }
}

// Chromium：利用 return true 暂挂 suggest() 直至 RPC 确认并取消原生下载，
// 有效阻断“另存为”对话框与下载气泡闪现；不满足拦截条件时同步放行零延迟。
if (ext.downloads.onDeterminingFilename) {
  ext.downloads.onDeterminingFilename.addListener((item, suggest) => {
    if (cachedCfg && !shouldInterceptSync(item, cachedCfg)) {
      suggest();
      return;
    }
    interceptDownload(item, item.filename, true).finally(() => {
      try { suggest(); } catch {}
    });
    return true;
  });
} else {
  ext.downloads.onCreated.addListener((item) => {
    interceptDownload(item, '', false);
  });
}
