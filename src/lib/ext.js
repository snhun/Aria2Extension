export const ext = globalThis.browser ?? globalThis.chrome;

export const DEFAULT_CONFIG = {
  rpcUrl: 'http://127.0.0.1:6800/jsonrpc',
  rpcSecret: '',
  globalProxy: '',
  interceptEnabled: true,
  minSizeMB: 10,
  forwardCookies: false,
  pollIntervalMs: 1500,
  excludedDomains: 'localhost\n127.0.0.1'
};

const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:', 'ftp:', 'magnet:']);

export function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

export function parseSupportedUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const parsed = new URL(url);
    return SUPPORTED_PROTOCOLS.has(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

export function isSupportedDownloadUrl(url) {
  return parseSupportedUrl(url) !== null;
}

export function isSocksProxy(raw) {
  return typeof raw === 'string' && /^socks/i.test(raw.trim());
}

export function normalizeProxy(raw) {
  if (typeof raw !== 'string') return '';
  const val = raw.trim();
  if (!val) return '';
  const lower = val.toLowerCase();
  return (lower === 'none' || lower === 'direct') ? '' : val;
}

export function clampPollInterval(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0
    ? Math.max(500, Math.round(n))
    : DEFAULT_CONFIG.pollIntervalMs;
}

export function applyStorageChanges(targetCfg, changes) {
  for (const [k, { newValue }] of Object.entries(changes)) {
    if (newValue !== undefined) {
      targetCfg[k] = newValue;
    } else if (Object.hasOwn(DEFAULT_CONFIG, k)) {
      targetCfg[k] = DEFAULT_CONFIG[k];
    } else {
      delete targetCfg[k];
    }
  }
}

export async function getConfig() {
  try {
    const data = await ext.storage.local.get(DEFAULT_CONFIG);
    return { ...DEFAULT_CONFIG, ...(data && typeof data === 'object' ? data : null) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export async function saveConfig(partial) {
  await ext.storage.local.set(partial);
}
