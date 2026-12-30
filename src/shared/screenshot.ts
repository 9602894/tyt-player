// 截图 filename: <片名>-<YYYYMMDD-HHmmss>.png in
// <用户图片>/tyt-player. 片名 is the remark when set, else the
// original display name (extension stripped). Windows-illegal
// characters and control chars become '_', trailing dots/spaces
// are trimmed (Windows silently strips them), length capped so
// the full path stays sane. Empty after cleaning -> '截图'.
export function sanitizeShotName(name: string): string {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 80)
    .replace(/[. ]+$/, '');
  return cleaned || '截图';
}

export function stripExtension(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(0, i) : name;
}

export function shotFileName(label: string, when: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${when.getFullYear()}${p(when.getMonth() + 1)}${p(when.getDate())}` +
    `-${p(when.getHours())}${p(when.getMinutes())}${p(when.getSeconds())}`;
  return `${sanitizeShotName(stripExtension(label))}-${stamp}.png`;
}
