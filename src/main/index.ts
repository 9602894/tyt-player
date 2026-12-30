// tyt万能播放器 main process: one window, ijkplayer kernel in-process.
import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { stat as statAsync } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { PlayerController, type PlayerRect } from './player/PlayerController';
import { initDataDir, logsDir } from './util/paths';
import { loadStore, saveStore } from './store';
import { initProxy, proxyView, setProxyLogger, setSystemProxyResolver } from './net/proxy';
import { extOf, isNetworkUrl, isPlaylistPath, isScannableMediaPath, isSubtitlePath,
  parsePlaylistEntries, shouldAttemptPath, sortPlaylist,
  AUDIO_EXTS, MEDIA_EXTS, PLAYLIST_EXTS, VIDEO_EXTS } from '../shared/media';
import { subtitleCandidates } from '../shared/srt';
import { pruneDeadHistory, pruneDeadPaths } from '../shared/prune';
import type { HistoryItem } from '../shared/history';

declare const BUILD_SHA: string;
const SHA = typeof BUILD_SHA !== 'undefined' && BUILD_SHA ? BUILD_SHA : 'dev';
const RELEASE_URL = 'https://github.com/9602894/tyt-player/releases';

initDataDir();
const controller = new PlayerController();
// Kernel DLL warm-up starts at process start, in a worker thread,
// overlapping Electron startup + renderer load. It used to start
// 600ms AFTER ready-to-show, so a user opening a file right away
// (or argv double-click open) serialized preload (3.9s) + plugin
// load (1.0s) + init (1.4s) before loadCall even fired (user log
// 2026-12-30 13:28: click -> loadCall 4.1s). Worker-thread
// LoadLibrary does not block the UI or first paint.
controller.preload();
let win: BrowserWindow | null = null;
let pendingOpen: string[] = [];

function argvMedia(argv: string[]): string[] {
  // Explicitly passed files are attempted whatever their extension
  // (or none): libav probes content. Only the exe/app path itself,
  // flags and subtitle files are excluded.
  return argv.filter((a) => a && !a.startsWith('-') && a !== process.execPath
    && a !== app.getAppPath() && !isSubtitlePath(a)
    && (isNetworkUrl(a) || existsSync(a)));
}
function expandPaths(paths: string[]): string[] {
  const out: string[] = [];
  const walk = (p: string, depth: number, direct: boolean) => {
    if (depth > 6) return;
    if (isNetworkUrl(p)) { out.push(p); return; }
    try {
      const st = statSync(p);
      if (st.isDirectory()) {
        // Folder scan: listed media only, no junk, no playlists
        // (their entries duplicate the same files).
        for (const name of readdirSync(p)) walk(join(p, name), depth + 1, false);
      } else if (direct && isPlaylistPath(p)) {
        // .m3u/.pls/.asx/.ram/.strm/...: expand to entries,
        // resolved relative to the playlist file.
        const entries = parsePlaylistEntries(readFileSync(p, 'utf8'), extOf(p));
        for (const e of entries) {
          walk(isNetworkUrl(e) || isAbsolute(e) ? e : resolve(dirname(p), e), depth + 1, true);
        }
      } else if (direct ? shouldAttemptPath(p) : isScannableMediaPath(p)) {
        out.push(p);
      }
    } catch { if (direct && shouldAttemptPath(p)) out.push(p); }
  };
  for (const p of paths) walk(p, 0, true);
  return sortPlaylist(out);
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1180, height: 720, minWidth: 760, minHeight: 480,
    title: 'tyt万能播放器', backgroundColor: '#14161a', show: false,
    autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false },
  });
  win.once('ready-to-show', () => {
    win?.show();
    // Window is visible first; prewarm (plugin require + hidden
    // native window) runs immediately after, no idle delay -- the
    // DLL worker has been running since process start, so by now
    // it is usually done and ensure() is just require+init.
    if (win) void controller.prewarm(win, { x: 0, y: 0, w: 640, h: 360 }).catch(() => undefined);
    if (pendingOpen.length) { win?.webContents.send('app:openPaths', expandPaths(pendingOpen)); pendingOpen = []; }
    void runSelfTest();
  });
  win.on('enter-full-screen', () => win?.webContents.send('win:fullscreenChanged', true));
  win.on('leave-full-screen', () => win?.webContents.send('win:fullscreenChanged', false));
  win.on('closed', () => { win = null; });
  if (process.env.TYT_DEV_URL) void win.loadURL(process.env.TYT_DEV_URL);
  else void win.loadFile(join(__dirname, 'renderer', 'index.html'));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  app.on('second-instance', (_e, argv) => {
    const media = argvMedia(argv);
    if (win) { if (win.isMinimized()) win.restore(); win.focus();
      if (media.length) win.webContents.send('app:openPaths', expandPaths(media)); }
  });
  app.on('open-file', (e, path) => { e.preventDefault();
    if (win) win.webContents.send('app:openPaths', expandPaths([path])); else pendingOpen.push(path); });
  void app.whenReady().then(() => {
    // Chromium net (relay upstream) follows the system proxy.
    void session.defaultSession.setProxy({ mode: 'system' });
    setSystemProxyResolver((u) => session.defaultSession.resolveProxy(u));
    setProxyLogger((m) => controller.logLine(m));
    initProxy();
    pendingOpen = expandPaths(argvMedia(process.argv.slice(1)));
    createWindow();
  });
  app.on('window-all-closed', () => { controller.dispose(); app.quit(); });
  app.on('before-quit', () => controller.dispose());
}

// ---- IPC ----
ipcMain.handle('store:get', () => loadStore());
ipcMain.handle('store:save', (_e, patch) => saveStore(patch || {}));
ipcMain.handle('app:about', () => ({ name: 'tyt万能播放器', sha: SHA.slice(0, 6), shaFull: SHA,
  releaseUrl: RELEASE_URL, version: app.getVersion(), dataDir: initDataDir(), logsDir: logsDir() }));
ipcMain.handle('app:proxy', () => proxyView());
ipcMain.handle('app:openLogDir', () => { void shell.openPath(logsDir()); });
const mediaFilter = [
  { name: `全部视频/音频文件 (${MEDIA_EXTS.length} 种格式)`, extensions: MEDIA_EXTS },
  { name: `视频文件 (${VIDEO_EXTS.length} 种)`, extensions: VIDEO_EXTS },
  { name: `音频文件 (${AUDIO_EXTS.length} 种)`, extensions: AUDIO_EXTS },
  { name: '播放列表', extensions: PLAYLIST_EXTS },
  { name: '所有文件', extensions: ['*'] },
];
// System dialogs vs native picture: the picture is an owned
// popup ABOVE the Electron window, so a file dialog opened while
// playing rendered UNDER the video and could not be operated
// (user 2026-12-30 15:53: 播放时点添加文件, 画面在弹出的界面前).
// Every dialog runs inside controller.withModal (hide picture
// before, restore after on cancel/Esc/choose/error alike), and
// a re-entry guard stops repeat clicks stacking dialogs.
let dialogOpen = false;
async function runFileDialog<T>(fallback: T, fn: () => Promise<T>): Promise<T> {
  if (!win || dialogOpen) return fallback;
  dialogOpen = true;
  try { return await controller.withModal(fn); }
  finally { dialogOpen = false; }
}
ipcMain.handle('dialog:openFiles', () => runFileDialog<string[]>([], async () => {
  const r = await dialog.showOpenDialog(win!, { properties: ['openFile', 'multiSelections'], filters: mediaFilter });
  return r.canceled ? [] : expandPaths(r.filePaths);
}));
ipcMain.handle('dialog:openFolder', () => runFileDialog<string[]>([], async () => {
  const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory'] });
  return r.canceled ? [] : expandPaths(r.filePaths);
}));
ipcMain.handle('dialog:openSubtitle', () => runFileDialog('', async () => {
  const r = await dialog.showOpenDialog(win!, { properties: ['openFile'],
    filters: [{ name: '字幕文件', extensions: ['srt'] }] });
  return r.canceled ? '' : (r.filePaths[0] || '');
}));
// Renderer modals (打开网址 / 设置/关于) are fixed-position masks
// over the stage, so the native picture covers them the same
// way; the renderer reports open/close and the controller hides
// /restores the picture. Playlist/history panel sits beside the
// stage (outside the picture rect) and needs no hiding.
ipcMain.handle('player:modal', (_e, open: boolean) => controller.setRendererModal(!!open));
ipcMain.handle('fs:expand', (_e, paths: string[]) => expandPaths(Array.isArray(paths) ? paths : []));
// 「保活」: remove playlist/history entries whose local file was
// deleted or moved. Existence is checked here in the main
// process with async stat in batches (a directory counts as
// dead; network URLs are kept without probing), so even a
// thousand-entry list never blocks the UI. The pruned lists
// are persisted immediately -- a restart must not resurrect
// dead entries. Currently-playing entry: removed from the
// lists like any other, playback itself is not touched.
ipcMain.handle('fs:pruneDead', async (_e, payload: { playlist?: unknown; history?: unknown }) => {
  const playlist = Array.isArray(payload?.playlist)
    ? payload.playlist.filter((x): x is string => typeof x === 'string') : [];
  const history = Array.isArray(payload?.history)
    ? payload.history.filter((x): x is HistoryItem =>
      !!x && typeof x === 'object' && typeof (x as HistoryItem).path === 'string') : [];
  const locals = [...new Set([...playlist, ...history.map((h) => h.path)]
    .filter((p) => p.trim() && !isNetworkUrl(p)))];
  const aliveSet = new Set<string>();
  const BATCH = 64;
  for (let i = 0; i < locals.length; i += BATCH) {
    await Promise.all(locals.slice(i, i + BATCH).map(async (p) => {
      try { if ((await statAsync(p)).isFile()) aliveSet.add(p); } catch { /* gone/moved */ }
    }));
  }
  const alive = (p: string) => aliveSet.has(p);
  const pl = pruneDeadPaths(playlist, alive);
  const hi = pruneDeadHistory(history, alive);
  saveStore({ playlist: pl.kept, history: hi.kept });
  controller.logLine(`保活：播放列表删 ${pl.removed.length} 条，历史删 ${hi.removed.length} 条（共查 ${locals.length} 个本地路径）`);
  return { playlist: pl.kept, history: hi.kept,
    removedPlaylist: pl.removed.length, removedHistory: hi.removed.length,
    removedPaths: [...new Set([...pl.removed, ...hi.removed.map((h) => h.path)])] };
});
ipcMain.handle('fs:findSubtitle', (_e, mediaPath: string) => {
  if (!mediaPath || /^https?:\/\//i.test(mediaPath)) return '';
  for (const c of subtitleCandidates(mediaPath)) if (existsSync(c)) return c;
  return '';
});
ipcMain.handle('fs:readSubtitle', (_e, path: string) => {
  try {
    if (extname(path).toLowerCase() !== '.srt') return '';
    const buf = readFileSync(path);
    // UTF-8 first; GBK fallback for common Chinese subtitle files.
    const utf8 = buf.toString('utf8');
    if (!utf8.includes('\uFFFD')) return utf8;
    return new TextDecoder('gbk').decode(buf);
  } catch { return ''; }
});
ipcMain.handle('player:play', async (_e, url: string, rect: PlayerRect, seekSec: number) => {
  if (!win) throw new Error('窗口未就绪');
  return controller.start(win, String(url || ''), rect, Number(seekSec) || 0);
});
ipcMain.handle('player:rect', (_e, rect: PlayerRect) => controller.setRect(rect));
ipcMain.handle('player:pause', (_e, paused: boolean) => controller.setPaused(!!paused));
ipcMain.handle('player:stop', () => controller.stop());
ipcMain.handle('player:seek', (_e, sec: number) => controller.seek(Number(sec) || 0));
ipcMain.handle('player:volume', (_e, v: number) => controller.setVolume(Number(v)));
ipcMain.handle('player:mute', (_e, m: boolean) => controller.setMuted(!!m));
ipcMain.handle('player:speed', (_e, x: number) => controller.setSpeed(Number(x) || 1));
ipcMain.handle('player:aspect', (_e, mode: number) => controller.setAspect(Number(mode) || 0));
ipcMain.handle('player:subtitle', (_e, text: string) => controller.setSubtitle(String(text || '')));
ipcMain.handle('win:fullscreen', (_e, on: boolean) => { win?.setFullScreen(!!on); });

// ---- CI self-test (TYT_CI_SELFTEST=1): drive the REAL packaged app
// through renderer hooks: argv file plays, position advances from 0,
// pause freezes, seek lands, speed applies, playlist next, fullscreen
// toggles, screenshot captured. Writes JSON result, then quits.
// Native-level format/sync assertions live in ci-player-test.cjs.
async function runSelfTest(): Promise<void> {
  if (!process.env.TYT_CI_SELFTEST || !win) return;
  const out = process.env.TYT_CI_RESULT || join(logsDir(), 'ci-selftest.json');
  const shot = process.env.TYT_CI_SHOT || join(logsDir(), 'ci-smoke.png');
  const result: Record<string, unknown> = { ok: false, steps: [] as string[] };
  const steps = result.steps as string[];
  // Renderer console capture: a bare "Script failed to execute"
  // from executeJavaScript says nothing (CI 2026-12-30 remark
  // step); keep the last console lines + a DOM snapshot on
  // failure so the next failure is locatable from the result.
  const consoleLines: string[] = [];
  win.webContents.on('console-message', (_e, level, message) => {
    consoleLines.push(`[${level}] ${String(message).slice(0, 300)}`);
    if (consoleLines.length > 30) consoleLines.shift();
  });
  const js = async (code: string) => win!.webContents.executeJavaScript(code);
  const waitFor = async (code: string, ms: number, label: string) => {
    const t0 = Date.now();
    for (;;) {
      try { if (await js(code)) { steps.push(`${label}:ok`); return; } } catch { /* retry */ }
      if (Date.now() - t0 > ms) throw new Error(`timeout ${label}`);
      await new Promise((r) => setTimeout(r, 300));
    }
  };
  try {
    await waitFor(`!!window.__tyt`, 15000, 'renderer-ready');
    const title = await js(`document.title`);
    if (!String(title).includes('tyt万能播放器')) throw new Error(`title=${title}`);
    steps.push('title:ok');
    await waitFor(`window.__tyt.state().started && window.__tyt.state().position > 1`, 30000, 'argv-play-advance');
    const st = await js(`window.__tyt.state()`) as { position: number; duration: number };
    if (!(st.duration > 5)) throw new Error(`duration=${st.duration}`);
    steps.push(`duration:${st.duration.toFixed(1)}`);
    await js(`window.__tyt.pause()`);
    await new Promise((r) => setTimeout(r, 600));
    const p1 = (await js(`window.__tyt.state().position`)) as number;
    await new Promise((r) => setTimeout(r, 1500));
    const p2 = (await js(`window.__tyt.state().position`)) as number;
    if (Math.abs(p2 - p1) > 0.35) throw new Error(`pause not frozen ${p1}->${p2}`);
    steps.push('pause-freeze:ok');
    await js(`window.__tyt.seek(6)`);
    await waitFor(`window.__tyt.state().position > 4.5 && window.__tyt.state().position < 9`, 20000, 'seek-land');
    await js(`window.__tyt.setSpeed(2)`);
    const s1 = (await js(`window.__tyt.state().position`)) as number;
    await new Promise((r) => setTimeout(r, 2000));
    const s2 = (await js(`window.__tyt.state().position`)) as number;
    if (!(s2 - s1 > 2.6)) throw new Error(`speed2x advance=${(s2 - s1).toFixed(2)}`);
    steps.push('speed:ok');
    await js(`window.__tyt.setSpeed(1)`);
    // Modal vs native picture (user 2026-12-30 15:53): while
    // playing, opening 打开网址 must hide the native picture
    // popup (it sits above the renderer and covered dialogs),
    // and cancelling must restore it. The system file dialog
    // itself cannot be driven in CI; it shares the same gate
    // (controller.withModal + dialog re-entry guard, unit/static
    // locked), so this drives the renderer-modal path for real.
    await js(`[...document.querySelectorAll('button')].find((b) => b.textContent === '打开网址')?.click()`);
    await waitFor(`!!document.querySelector('.modal')`, 10000, 'modal-open');
    {
      const t0 = Date.now();
      while (!controller.modalPictureState().hidForModal) {
        if (Date.now() - t0 > 5000) throw new Error(`modal picture not hidden ${JSON.stringify(controller.modalPictureState())}`);
        await new Promise((r) => setTimeout(r, 200));
      }
      steps.push('modal-hide:ok');
    }
    await js(`[...document.querySelectorAll('.modal button')].find((b) => b.textContent === '取消')?.click()`);
    await waitFor(`!document.querySelector('.modal')`, 10000, 'modal-close');
    {
      const t0 = Date.now();
      while (controller.modalPictureState().open || controller.modalPictureState().hidForModal) {
        if (Date.now() - t0 > 5000) throw new Error(`modal picture not restored ${JSON.stringify(controller.modalPictureState())}`);
        await new Promise((r) => setTimeout(r, 200));
      }
      steps.push('modal-restore:ok');
    }
    // 备注 (user 2026-12-30 16:47): right-click the playlist
    // item (must not start playback / not be covered), choose
    // 备注…, type a name, save; playlist + now-playing title
    // show the remark, modal closes and picture restores.
    // Playlist panel may be closed by stored prefs: open it,
    // then wait for the item instead of throwing on first look.
    await waitFor(`(() => { if (document.querySelector('.panel-item')) return true;
      const t = [...document.querySelectorAll('button')]
        .find((b) => b.textContent.includes('列表'));
      if (t && !document.querySelector('.panel')) t.click();
      return false; })()`, 10000, 'remark-item');
    await js(`(() => { const item = document.querySelector('.panel-item');
      const r = item.getBoundingClientRect();
      item.dispatchEvent(new MouseEvent('contextmenu',
        { bubbles: true, clientX: r.right - 10, clientY: r.top + 10 })); })()`);
    await waitFor(`!!document.querySelector('.ctx-menu')`, 10000, 'remark-menu');
    await js(`[...document.querySelectorAll('.ctx-menu button')]
      .find((b) => b.textContent.includes('备注'))?.click()`);
    await waitFor(`!!document.querySelector('.modal input')`, 10000, 'remark-editor');
    await js(`(() => { const input = document.querySelector('.modal input');
      const desc = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(input, 'CI备注名');
      else input.value = 'CI备注名';
      input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await js(`[...document.querySelectorAll('.modal button')]
      .find((b) => b.textContent === '保存')?.click()`);
    await waitFor(`!document.querySelector('.modal') &&
      document.querySelector('.panel-item .pname')?.textContent === 'CI备注名'`,
      10000, 'remark-save');
    {
      const t0 = Date.now();
      while (controller.modalPictureState().open || controller.modalPictureState().hidForModal) {
        if (Date.now() - t0 > 5000) throw new Error(`remark picture not restored ${JSON.stringify(controller.modalPictureState())}`);
        await new Promise((r) => setTimeout(r, 200));
      }
      steps.push('remark-restore:ok');
    }
    // Screenshot with controls forced visible: pause (controls stay
    // shown while paused) + mousemove poke. capturePage cannot see
    // the native owned-popup picture (that area is black), so the
    // CI check judges the renderer chrome: top bar, controls,
    // panel, green accent, text. Capturing mid-playback with
    // auto-hidden controls left almost only black + dark bars
    // (CI 2026-12-30: colors=8 at coarse sampling).
    await js(`window.__tyt.pause(); window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))`);
    await new Promise((r) => setTimeout(r, 500));
    const img = await win.webContents.capturePage();
    writeFileSync(shot, img.toPNG());
    steps.push(`screenshot:${img.getSize().width}x${img.getSize().height}`);
    result.ok = true;
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
    result.console = consoleLines;
    try {
      result.dom = await js(`(() => ({
        panelItems: document.querySelectorAll('.panel-item').length,
        panel: !!document.querySelector('.panel'),
        ctxMenu: !!document.querySelector('.ctx-menu'),
        modal: !!document.querySelector('.modal'),
        modalInput: !!document.querySelector('.modal input'),
        buttons: [...document.querySelectorAll('button')].map((b) => b.textContent).slice(0, 30),
        state: window.__tyt ? window.__tyt.state() : null,
        body: document.body.innerText.slice(0, 500),
      }))()`);
    } catch { /* renderer gone; console lines still recorded */ }
  }
  try { writeFileSync(out, JSON.stringify(result, null, 2)); } catch { /* ignore */ }
  controller.dispose();
  app.exit(result.ok ? 0 : 1);
}
