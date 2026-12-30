// Auto-follow Windows system proxy (winbox-pro4 lesson, 2026-12-30):
// every 3s re-detect via Electron session.resolveProxy (PAC aware)
// with registry Internet Settings fallback. Opening v2ray/Clash
// follows the new address; closing it returns to direct, never a
// stale cached proxy. Local files and LAN targets never proxy.
// Relay traffic rides Electron net with session mode=system; direct
// network video passes the resolved proxy to libav (http_proxy).
import { execFile } from 'node:child_process';

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const NO_PROXY_HOSTS = ['127.0.0.1', 'localhost', '[::1]', '::1'];

export function normalizeProxyUrl(url: string): string {
  const s = (url || '').trim();
  if (!s) return '';
  const socks = /^(socks5|socks):\/\/(.+)$/i.exec(s);
  if (socks) return socks[2].replace(/\/+$/, '') ? `socks5://${socks[2].replace(/\/+$/, '')}` : '';
  const withScheme = SCHEME_RE.test(s) ? s : `http://${s}`;
  try {
    const u = new URL(withScheme);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return '';
    return withScheme.replace(/\/+$/, '');
  } catch { return ''; }
}

/** Registry ProxyServer: single value or http=..;https=..;socks=.. */
export function parseWindowsProxyServer(server: string): string {
  const s = (server || '').trim();
  if (!s) return '';
  if (!s.includes('=')) return normalizeProxyUrl(s);
  const map = new Map<string, string>();
  for (const part of s.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) map.set(part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).trim());
  }
  for (const key of ['https', 'http', 'socks']) {
    const v = map.get(key);
    if (!v) continue;
    const url = key === 'socks' && !SCHEME_RE.test(v) ? `socks5://${v}` : v;
    const n = normalizeProxyUrl(url);
    if (n) return n;
  }
  return '';
}

/** session.resolveProxy result: "PROXY h:p; DIRECT" / "SOCKS5 h:p" / "DIRECT" */
export function parseResolveProxyResult(result: string): string | null {
  const s = (result || '').trim();
  if (!s) return null;
  for (const token of s.split(';')) {
    const t = token.trim();
    if (!t) continue;
    if (/^DIRECT$/i.test(t)) return '';
    const m = /^(PROXY|HTTPS|SOCKS5|SOCKS)\s+(.+)$/i.exec(t);
    if (m) {
      const kind = m[1].toUpperCase();
      const url = kind.startsWith('SOCKS') ? `socks5://${m[2].trim()}` : `http://${m[2].trim()}`;
      return normalizeProxyUrl(url) || null;
    }
  }
  return null;
}

export interface WindowsInternetSettings { enabled: boolean; server: string; autoConfigUrl: string; bypass: string }
export function parseWindowsInternetSettings(output: string): WindowsInternetSettings {
  const get = (name: string): string => {
    const m = new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*)$`, 'im').exec(output || '');
    return m ? m[1].trim() : '';
  };
  const e = get('ProxyEnable');
  return { enabled: /^0x1$/i.test(e) || e === '1', server: get('ProxyServer'),
    autoConfigUrl: get('AutoConfigURL'), bypass: get('ProxyOverride') };
}

export function shouldBypassProxy(targetUrl: string, extraHosts = ''): boolean {
  let host = '';
  try { host = new URL(targetUrl).hostname.toLowerCase(); } catch { return true; }
  if (NO_PROXY_HOSTS.includes(host)) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return extraHosts.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)
    .some((h) => host === h || host.endsWith(`.${h}`));
}

export const SYSTEM_PROXY_REFRESH_MS = 3000;
let systemProxyUrl = ''; let systemPacUrl = ''; let systemBypass = '';
let checkedAt = 0; let inFlight: Promise<void> | null = null;
let resolver: ((probeUrl: string) => Promise<string>) | null = null;
let logger: ((msg: string) => void) | null = null;
const listeners = new Set<(url: string) => void>();

export function setProxyLogger(fn: ((msg: string) => void) | null): void { logger = fn; }
export function setSystemProxyResolver(fn: ((u: string) => Promise<string>) | null): void {
  resolver = fn; checkedAt = 0; void refreshSystemProxy(true);
}
export function onProxyChanged(cb: (url: string) => void): () => void {
  listeners.add(cb); return () => listeners.delete(cb);
}
export function proxyView(): { mode: 'system' | 'direct'; url: string; pacUrl: string } {
  return { mode: systemProxyUrl || systemPacUrl ? 'system' : 'direct', url: systemProxyUrl, pacUrl: systemPacUrl };
}
/** Test hook + detector write path. Returns whether effective changed. */
export function applySystemProxyState(state: { url: string; pacUrl?: string; bypass?: string }): boolean {
  const prev = systemProxyUrl;
  systemProxyUrl = normalizeProxyUrl(state.url || '');
  systemPacUrl = (state.pacUrl || '').trim();
  systemBypass = (state.bypass || '').trim();
  checkedAt = Date.now();
  const changed = systemProxyUrl !== prev;
  if (changed) {
    logger?.(systemProxyUrl ? `网络代理模式：自动跟随系统代理 ${systemProxyUrl}` : '网络代理模式：直连（系统代理未开）');
    for (const cb of listeners) { try { cb(systemProxyUrl); } catch { /* ignore */ } }
  }
  return changed;
}
function readRegistry(): Promise<WindowsInternetSettings | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 2000, windowsHide: true },
      (err, stdout) => resolve(err || !stdout ? null : parseWindowsInternetSettings(stdout)));
  });
}
export function refreshSystemProxy(force = false): Promise<void> {
  if (!force && Date.now() - checkedAt < SYSTEM_PROXY_REFRESH_MS) return Promise.resolve();
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      let resolved: string | null = null;
      if (resolver) { try { resolved = parseResolveProxyResult(await resolver('https://example.com/')); } catch { resolved = null; } }
      const reg = await readRegistry();
      const pacUrl = reg?.autoConfigUrl || ''; const bypass = reg?.bypass || '';
      if (resolved) applySystemProxyState({ url: resolved, pacUrl, bypass });
      else if (reg?.enabled && reg.server) applySystemProxyState({ url: parseWindowsProxyServer(reg.server), pacUrl, bypass });
      else if (reg && pacUrl) applySystemProxyState({ url: '', pacUrl, bypass });
      else applySystemProxyState({ url: '', pacUrl: '', bypass });
    } catch { /* keep last state, retry next poll */ }
    finally { inFlight = null; }
  })();
  return inFlight;
}
export function initProxy(): void {
  void refreshSystemProxy(true);
  const t = setInterval(() => { void refreshSystemProxy(); }, SYSTEM_PROXY_REFRESH_MS);
  (t as unknown as { unref?: () => void }).unref?.();
}
/** Proxy for a direct network target; '' = direct (local/LAN/no proxy). */
export function proxyFor(targetUrl: string): string {
  if (!/^https?:\/\//i.test(targetUrl)) return '';
  if (Date.now() - checkedAt >= SYSTEM_PROXY_REFRESH_MS) void refreshSystemProxy();
  if (!systemProxyUrl || shouldBypassProxy(targetUrl, systemBypass)) return '';
  return systemProxyUrl;
}
