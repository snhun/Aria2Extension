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

export function normalizeProxy(raw) {
  const val = (raw || '').trim();
  if (!val || ['none', 'direct'].includes(val.toLowerCase())) return '';
  return val;
}

export async function getConfig() {
  const data = await ext.storage.local.get(DEFAULT_CONFIG);
  return { ...DEFAULT_CONFIG, ...data };
}

export async function saveConfig(partial) {
  await ext.storage.local.set(partial);
}
