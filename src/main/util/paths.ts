import { app, type BrowserWindow } from 'electron';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

// User data (history/playlist/prefs/logs) lives in <installDir>/data
// so uninstall/upgrade keep it (installer.nsh only removes program
// files). If the install dir is not writable, fall back to
// %APPDATA%/tyt-player (deleteAppDataOnUninstall=false keeps that too).
let dataDirCache = '';
export function initDataDir(): string {
  if (dataDirCache) return dataDirCache;
  const installDir = app.isPackaged ? dirname(app.getPath('exe')) : app.getAppPath();
  const planned = join(installDir, 'data');
  try {
    mkdirSync(planned, { recursive: true });
    const probe = join(planned, '.write-probe');
    writeFileSync(probe, 'ok');
    dataDirCache = planned;
  } catch {
    dataDirCache = join(app.getPath('appData'), 'tyt-player');
    try { mkdirSync(dataDirCache, { recursive: true }); } catch { /* ignore */ }
  }
  try { app.setPath('userData', dataDirCache); } catch { /* ignore */ }
  return dataDirCache;
}
export function userDataDir(): string { return dataDirCache || initDataDir(); }
export function logsDir(): string { return join(userDataDir(), 'logs'); }
export function resourcesDir(): string {
  if (app.isPackaged) {
    const cands = [join(process.resourcesPath, 'app.asar.unpacked', 'resources'),
      join(process.resourcesPath, 'resources'), process.resourcesPath,
      join(dirname(app.getPath('exe')), 'resources')];
    for (const c of cands) if (existsSync(join(c, 'ijkplayer'))) return c;
    return cands[0];
  }
  return join(app.getAppPath(), 'resources');
}
export function hwndOf(win: BrowserWindow): string {
  try {
    const buf = win.getNativeWindowHandle();
    if (buf.length >= 8) return buf.readBigUInt64LE(0).toString();
    return String(buf.readUInt32LE(0));
  } catch { return ''; }
}
