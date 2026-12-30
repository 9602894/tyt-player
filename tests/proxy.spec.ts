import { describe, expect, it } from 'vitest';
import { applySystemProxyState, parseResolveProxyResult, parseWindowsInternetSettings, parseWindowsProxyServer, proxyFor, shouldBypassProxy } from '../src/main/net/proxy';

describe('system proxy parsing', () => {
  it('registry ProxyServer forms', () => {
    expect(parseWindowsProxyServer('127.0.0.1:10809')).toBe('http://127.0.0.1:10809');
    expect(parseWindowsProxyServer('http=127.0.0.1:1;https=127.0.0.1:2;socks=127.0.0.1:3')).toBe('http://127.0.0.1:2');
    expect(parseWindowsProxyServer('socks=127.0.0.1:10808')).toBe('socks5://127.0.0.1:10808');
    expect(parseWindowsProxyServer('')).toBe('');
  });
  it('resolveProxy forms', () => {
    expect(parseResolveProxyResult('PROXY 127.0.0.1:10809; DIRECT')).toBe('http://127.0.0.1:10809');
    expect(parseResolveProxyResult('SOCKS5 127.0.0.1:10808')).toBe('socks5://127.0.0.1:10808');
    expect(parseResolveProxyResult('DIRECT')).toBe('');
  });
  it('registry dump', () => {
    const out = '    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    127.0.0.1:7890\n';
    const s = parseWindowsInternetSettings(out);
    expect(s.enabled).toBe(true); expect(s.server).toBe('127.0.0.1:7890');
  });
  it('bypass local/LAN, local files never proxy', () => {
    expect(shouldBypassProxy('http://127.0.0.1:8080/v.mp4')).toBe(true);
    expect(shouldBypassProxy('http://192.168.1.5/v.mp4')).toBe(true);
    expect(shouldBypassProxy('https://example.com/v.mp4')).toBe(false);
    applySystemProxyState({ url: 'http://127.0.0.1:10809' });
    expect(proxyFor('https://example.com/v.mp4')).toBe('http://127.0.0.1:10809');
    expect(proxyFor('D:\\video\\a.mp4')).toBe('');
    expect(proxyFor('http://192.168.1.5/v.mp4')).toBe('');
    // closing the proxy returns to direct, no stale cache
    applySystemProxyState({ url: '' });
    expect(proxyFor('https://example.com/v.mp4')).toBe('');
  });
});
