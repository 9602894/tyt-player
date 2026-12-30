// Media kinds + playlist ordering (pure logic, unit-tested).
export const VIDEO_EXTS = ['mp4','mkv','avi','mov','flv','ts','m2ts','mts','wmv','rmvb','rm','webm','mpg','mpeg','m4v','3gp','3g2','f4v','vob','ogv','divx','asf','swf','m3u8'];
export const AUDIO_EXTS = ['mp3','flac','aac','wav','ogg','oga','m4a','wma','ape','opus','aiff','amr','mid','midi'];
export const MEDIA_EXTS = [...VIDEO_EXTS, ...AUDIO_EXTS];

export function extOf(pathOrUrl: string): string {
  const clean = String(pathOrUrl || '').split(/[?#]/)[0];
  const m = /\.([a-z0-9]+)$/i.exec(clean.trim());
  return m ? m[1].toLowerCase() : '';
}
export function isMediaPath(p: string): boolean { return MEDIA_EXTS.includes(extOf(p)); }
export function isAudioPath(p: string): boolean { return AUDIO_EXTS.includes(extOf(p)); }
export function isHttpUrl(p: string): boolean { return /^https?:\/\//i.test(String(p || '').trim()); }
export function isHlsUrl(p: string): boolean { return isHttpUrl(p) && extOf(p) === 'm3u8'; }
export function isTsUrl(p: string): boolean { return isHttpUrl(p) && (extOf(p) === 'ts' || extOf(p) === 'm2ts'); }

export function displayName(p: string): string {
  const s = String(p || '').trim();
  if (isHttpUrl(s)) {
    try { const u = new URL(s); return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname); }
    catch { return s; }
  }
  return s.split(/[\\/]/).filter(Boolean).pop() || s;
}

/** Natural sort: ep2 < ep10, Chinese locale aware, case-insensitive. */
export function naturalCompare(a: string, b: string): number {
  const ax = displayName(a).toLowerCase().split(/(\d+)/);
  const bx = displayName(b).toLowerCase().split(/(\d+)/);
  for (let i = 0; i < Math.max(ax.length, bx.length); i++) {
    const x = ax[i] ?? ''; const y = bx[i] ?? '';
    if (x === y) continue;
    const xn = /^\d+$/.test(x); const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) - Number(y);
    return x.localeCompare(y, 'zh-Hans-CN');
  }
  return a.localeCompare(b, 'zh-Hans-CN');
}
export function sortPlaylist(items: string[]): string[] {
  return [...new Set(items)].sort(naturalCompare);
}
/** Next index for auto-play; -1 when at end (no wrap). */
export function nextIndex(current: number, length: number): number {
  return current >= 0 && current + 1 < length ? current + 1 : -1;
}
export function prevIndex(current: number): number { return current > 0 ? current - 1 : -1; }
