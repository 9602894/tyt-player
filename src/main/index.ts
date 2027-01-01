// tyt万能播放器 main process: one window, ijkplayer kernel in-process.
import { app, BrowserWindow, dialog, ipcMain, nativeImage, session, shell } from 'electron';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
import { shotFileName } from '../shared/screenshot';
import { showFolderPlan } from '../shared/showFolder';
import { classifyM3u8, decodeSubscriptionText, isSubscriptionUrl,
  looksLikeTxtSubscription, parseSubscription, subscriptionNameForSource,
  type ExpandResult, type SubscriptionImport } from '../shared/subscription';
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
let pendingOpen: ExpandResult | null = null;

function argvMedia(argv: string[]): string[] {
  // Explicitly passed files are attempted whatever their extension
  // (or none): libav probes content. Only the exe/app path itself,
  // flags and subtitle files are excluded.
  return argv.filter((a) => a && !a.startsWith('-') && a !== process.execPath
    && a !== app.getAppPath() && !isSubtitlePath(a)
    && (isNetworkUrl(a) || existsSync(a)));
}
// 直播订阅源 (user 2026-12-30 19:45): adding an .m3u / live
// .txt file (open, add, drag, folder scan, argv) imports it
// as a NEW playlist named after the file, groups kept,
// channel names shown instead of addresses. A local .m3u8
// that is a channel list imports the same way; a single HLS
// stream .m3u8 plays directly. Other playlist formats
// (.pls/.asx/...) keep expanding to their entries. Parsing
// happens here (bytes -> GBK/UTF-8 decode -> channels) so a
// several-thousand-channel source never blocks the renderer
// beyond receiving the parsed list; files over the cap are
// refused with a message instead of being read whole.
const SUBSCRIPTION_MAX_BYTES = 32 * 1024 * 1024;
function importSubscriptionFile(p: string, direct: boolean,
  out: ExpandResult): boolean {
  // Returns true when the file was handled as a subscription
  // (imported or refused with an error), false to fall through
  // to plain-media handling.
  const ext = extOf(p);
  try {
    const st = statSync(p);
    if (st.size > SUBSCRIPTION_MAX_BYTES) {
      if (direct) out.errors.push(
        `订阅源文件太大（${Math.round(st.size / 1048576)}MB），无法导入：${p}`);
      return true;
    }
    const text = decodeSubscriptionText(readFileSync(p));
    if (ext === 'm3u8' && classifyM3u8(text) === 'stream') return false;
    if (ext === 'txt' && !direct && !looksLikeTxtSubscription(text))
      return true; // folder scan: random .txt is not a list
    const resolveEntry = (e: string) =>
      isNetworkUrl(e) || isAbsolute(e) ? e : resolve(dirname(p), e);
    const parsed = parseSubscription(text, ext, resolveEntry);
    if (!parsed.channels.length) {
      if (direct) out.errors.push(ext === 'txt'
        ? `这个 txt 里没有找到直播频道（需要「分组,#genre#」或「频道名,地址」格式）：${p}`
        : `这个 ${ext} 里没有找到可播放的频道：${p}`);
      return true;
    }
    out.subscriptions.push({
      name: subscriptionNameForSource(p), items: parsed.channels,
      groups: parsed.groups, skipped: parsed.skipped, source: p,
    });
    controller.logLine(
      `订阅源导入 ${p} -> 列表「${subscriptionNameForSource(p)}」`
      + ` ${parsed.groups} 分组 ${parsed.channels.length} 频道 跳过 ${parsed.skipped} 行`);
    return true;
  } catch (e) {
    if (direct) out.errors.push(
      `订阅源读取失败：${e instanceof Error ? e.message : String(e)}`);
    return true;
  }
}
function expandPaths(paths: string[]): ExpandResult {
  const out: ExpandResult = { paths: [], subscriptions: [], errors: [] };
  const walk = (p: string, depth: number, direct: boolean) => {
    if (depth > 6) return;
    if (isNetworkUrl(p)) { out.paths.push(p); return; }
    try {
      const st = statSync(p);
      if (st.isDirectory()) {
        // Folder scan: listed media + subscription files
        // (.m3u / live .txt / channel-list .m3u8 import as
        // lists); other playlists skipped (entries duplicate).
        for (const name of readdirSync(p)) walk(join(p, name), depth + 1, false);
      } else if (['m3u', 'txt', 'm3u8'].includes(extOf(p))
          && importSubscriptionFile(p, direct, out)) {
        // handled as subscription (or single-stream m3u8 fell
        // through to media below via the false return)
      } else if (direct && isPlaylistPath(p)) {
        // .pls/.asx/.ram/.strm/...: expand to entries,
        // resolved relative to the playlist file.
        const entries = parsePlaylistEntries(
          decodeSubscriptionText(readFileSync(p)), extOf(p));
        for (const e of entries) {
          walk(isNetworkUrl(e) || isAbsolute(e) ? e : resolve(dirname(p), e), depth + 1, true);
        }
      } else if (direct ? shouldAttemptPath(p) : isScannableMediaPath(p)) {
        out.paths.push(p);
      }
    } catch { if (direct && shouldAttemptPath(p)) out.paths.push(p); }
  };
  for (const p of paths) walk(p, 0, true);
  out.paths = sortPlaylist(out.paths);
  return out;
}
function createWindow(): void {
  win = new BrowserWindow({
    width: 1180, height: 720, minWidth: 760, minHeight: 480,
    title: 'tyt万能播放器', backgroundColor: '#0b0b0f', show: false,
    // Window/taskbar icon: the dark-glass squircle the user
    // picked (20:28, 不要绿色); exe/installer/file-association
    // icons come from build/icon.ico via electron-builder.
    icon: join(__dirname, '..', 'resources', 'icon.png'),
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
    // Idle playlist index prewarm (极速): 8s after the window is
    // up (never competing with startup/first click), queue local
    // playlist+history files for fragment-index cache building.
    // Native side skips non-fragmented/cached files cheaply and
    // yields to playback; user sees no UI for this.
    setTimeout(() => {
      try {
        const store = loadStore();
        const paths: string[] = [];
        for (const list of store.playlists)
          for (const item of list.items)
            paths.push(typeof item === 'string' ? item : item.path);
        for (const h of store.history) paths.push(h.path);
        controller.setPrewarmQueue(paths);
      } catch { /* prewarm is best-effort */ }
    }, 8000).unref?.();
    if (pendingOpen) { win?.webContents.send('app:openPaths', pendingOpen); pendingOpen = null; }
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
    if (win) win.webContents.send('app:openPaths', expandPaths([path]));
    else pendingOpen = expandPaths([path]); });
  void app.whenReady().then(() => {
    // Chromium net (relay upstream) follows the system proxy.
    void session.defaultSession.setProxy({ mode: 'system' });
    setSystemProxyResolver((u) => session.defaultSession.resolveProxy(u));
    setProxyLogger((m) => controller.logLine(m));
    initProxy();
    // Only a real argv file counts as an explicit open. Sending
    // an empty expand result on every no-arg launch made the
    // renderer mark open-paths as seen and cancel the startup
    // restore （恢复上一次待播）.
    const argv = argvMedia(process.argv.slice(1));
    pendingOpen = argv.length ? expandPaths(argv) : null;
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
  { name: '直播订阅源 (m3u/txt)', extensions: ['m3u', 'txt', 'm3u8'] },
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
ipcMain.handle('dialog:openFiles', () => runFileDialog<ExpandResult>({ paths: [], subscriptions: [], errors: [] }, async () => {
  const r = await dialog.showOpenDialog(win!, { properties: ['openFile', 'multiSelections'], filters: mediaFilter });
  return r.canceled ? { paths: [], subscriptions: [], errors: [] } : expandPaths(r.filePaths);
}));
ipcMain.handle('dialog:openFolder', () => runFileDialog<ExpandResult>({ paths: [], subscriptions: [], errors: [] }, async () => {
  const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory'] });
  return r.canceled ? { paths: [], subscriptions: [], errors: [] } : expandPaths(r.filePaths);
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
// 打开网址添加 m3u/txt 订阅链接: fetch through the default
// session so the system proxy applies (same 口径 as network
// playback), decode UTF-8/GBK, parse to channels. List name:
// URL file name, else host name. A .m3u8 link is a live
// stream address and never comes here (isSubscriptionUrl).
ipcMain.handle('app:importSubscriptionUrl', async (_e, url: string) => {
  const target = String(url || '').trim();
  if (!isSubscriptionUrl(target))
    return { ok: false, error: '这不是 m3u/txt 订阅链接' };
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    let buf: Buffer;
    try {
      const resp = await session.defaultSession.fetch(target, {
        signal: ctl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 tyt-player' },
      });
      if (!resp.ok) return { ok: false, error: `订阅链接打开失败（HTTP ${resp.status}）` };
      buf = Buffer.from(await resp.arrayBuffer());
    } finally { clearTimeout(timer); }
    if (buf.length > SUBSCRIPTION_MAX_BYTES)
      return { ok: false, error: '订阅内容太大，无法导入' };
    const text = decodeSubscriptionText(buf);
    const resolveEntry = (e: string) => {
      try { return new URL(e, target).href; } catch { return e; }
    };
    const parsed = parseSubscription(text, extOf(target), resolveEntry);
    if (!parsed.channels.length)
      return { ok: false, error: '这个链接里没有找到直播频道' };
    const subscription: SubscriptionImport = {
      name: subscriptionNameForSource(target), items: parsed.channels,
      groups: parsed.groups, skipped: parsed.skipped, source: target,
    };
    controller.logLine(
      `订阅链接导入 ${target} -> 列表「${subscription.name}」`
      + ` ${parsed.groups} 分组 ${parsed.channels.length} 频道 跳过 ${parsed.skipped} 行`);
    return { ok: true, subscription };
  } catch (e) {
    return { ok: false,
      error: `订阅链接导入失败：${e instanceof Error ? e.message : String(e)}` };
  }
});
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
  // History persists here; the pruned playlist is applied by
  // the renderer to the ACTIVE list only (多播放列表: 保活 must
  // not touch other lists), which then saves playlists.
  saveStore({ history: hi.kept });
  controller.logLine(`保活：播放列表删 ${pl.removed.length} 条，历史删 ${hi.removed.length} 条（共查 ${locals.length} 个本地路径）`);
  return { playlist: pl.kept, history: hi.kept,
    removedPlaylist: pl.removed.length, removedHistory: hi.removed.length,
    removedPaths: [...new Set([...pl.removed, ...hi.removed.map((h) => h.path)])] };
});
// 媒体信息 sheet: file size/mtime for a local path (metadata
// only, no content read). Network URLs return null.
ipcMain.handle('fs:stat', async (_e, path: string) => {
  const p = String(path || '');
  if (!p || isNetworkUrl(p)) return null;
  try { const st = await statAsync(p);
    return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null;
  } catch { return null; }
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
// 截图: save the native frame as PNG under <用户图片>/tyt-player
// (auto-created), named <备注/片名>-<时间戳>.png. The renderer
// passes the display label (remark first); sanitising and the
// timestamp live in shared/screenshot. Same-second repeats get
// a numeric suffix instead of overwriting.
ipcMain.handle('player:screenshot', (_e, label: string) => {
  try {
    const dir = process.env.TYT_SCREENSHOT_DIR
      || join(app.getPath('pictures'), 'tyt-player');
    mkdirSync(dir, { recursive: true });
    let file = join(dir, shotFileName(String(label || '截图'), new Date()));
    for (let n = 2; existsSync(file); n++) {
      file = join(dir, shotFileName(String(label || '截图'), new Date())
        .replace(/\.png$/, `-${n}.png`));
    }
    const r = controller.screenshot(file);
    return { ...r, path: r.ok ? file : '', dir };
  } catch (e) {
    return { ok: false, width: 0, height: 0, path: '', dir: '',
      error: `截图失败（${e instanceof Error ? e.message : String(e)}）` };
  }
});
// 显示所在目录 (user 2026-12-30 19:19): right-click a video,
// click, and Explorer opens its folder with the file selected
// (not just path text). File deleted/moved -> open the parent
// folder and say so; folder gone too / network URL -> explicit
// message, never a silent no-op. Also used by the screenshot
// toast's 打开所在文件夹 (existing PNG -> show-item, as before).
// CI self-test mocks the shell call itself (no real Explorer
// window) and asserts the click reached this layer.
const ciShowFolderCalls: string[] = [];
ipcMain.handle('app:showInFolder', async (_e, path: string) => {
  const p = String(path || '');
  const plan = showFolderPlan(p, !!p && existsSync(p),
    (d) => !!d && existsSync(d));
  if (plan.action === 'network' || plan.action === 'missing')
    return { ok: false, action: plan.action, message: plan.message };
  if (process.env.TYT_CI_SELFTEST) {
    ciShowFolderCalls.push(plan.target);
    return { ok: true, action: plan.action, message: plan.message, ciMock: true };
  }
  if (plan.action === 'show-item') shell.showItemInFolder(plan.target);
  else {
    const err = await shell.openPath(plan.target);
    if (err) return { ok: false, action: plan.action,
      message: `打开目录失败：${err}` };
  }
  return { ok: true, action: plan.action, message: plan.message };
});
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
    // 恢复上一次待播 (user 2027-01-01 18:43): second launch
    // with NO argv file must restore the last video PAUSED --
    // not started, position frozen -- and only pressing play
    // starts it, advancing from the remembered position.
    if (process.env.TYT_CI_AUTOPLAY) {
      if (!(await js(`window.__tyt.restoreLast()`)))
        throw new Error('restoreLast pref not default-on');
      steps.push('restore-pref:ok');
      await waitFor(`window.__tyt.history().length > 0`,
        15000, 'restore-history-ready');
      steps.push(`restore-history:${await js(
        `window.__tyt.history().slice(0, 3).map((h) =>
          h.path.split(/[\\/]/).pop() + '@' + h.position.toFixed(1)
          + '/' + h.duration.toFixed(1)).join(',')`)}`);
      await waitFor(`!!window.__tyt.pending() &&
        window.__tyt.pending().path.includes('ci-sample') &&
        !window.__tyt.state().started &&
        !!document.querySelector('.pending-cover')`,
        15000, 'restore-pending');
      const pos0 = (await js(`window.__tyt.state().position`)) as number;
      await new Promise((r) => setTimeout(r, 2500));
      const pos1 = (await js(`window.__tyt.state().position`)) as number;
      if (await js(`window.__tyt.state().started`))
        throw new Error('restore auto-played without pressing play');
      if (Math.abs(pos1 - pos0) > 0.05)
        throw new Error(`restore position advanced ${pos0}->${pos1} unprompted`);
      steps.push('restore-noautoplay:ok');
      await js(`document.querySelector('.play-btn')?.click()`);
      await waitFor(`window.__tyt.state().started &&
        !window.__tyt.pending() &&
        window.__tyt.state().current.includes('ci-sample')`,
        30000, 'restore-play-started');
      const playPos0 = (await js(`window.__tyt.state().position`)) as number;
      await waitFor(`window.__tyt.state().position > ${playPos0} + 0.2 ||
        window.__tyt.state().ended`,
        15000, 'restore-advance');
      steps.push('restore-last:ok');
      result.ok = true;
      try { writeFileSync(out, JSON.stringify(result, null, 2)); } catch { /* ignore */ }
      controller.dispose();
      app.exit(0);
      return;
    }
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
    // 滚轮改音量 (user 2027-01-01): wheel up over the stage
    // raises volume, wheel down lowers it (windowed here;
    // fullscreen shares the same handler, asserted below).
    {
      const v0 = (await js(`window.__tyt.volume()`)) as number;
      await js(`document.querySelector('.stage')?.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: -100 }))`);
      await waitFor(`window.__tyt.volume() > ${v0}`, 10000, 'wheel-volume-up');
      const v1 = (await js(`window.__tyt.volume()`)) as number;
      await js(`document.querySelector('.stage')?.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: 100 }))`);
      await waitFor(`window.__tyt.volume() < ${v1}`, 10000, 'wheel-volume-down');
    }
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
      .find((b) => ['备注…', '修改备注…'].includes(
        b.querySelector('.ctx-label')?.textContent))?.click()`);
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
    // 显示所在目录 (user 2026-12-30 19:19): right-click the
    // playlist item again, the menu must offer 显示所在目录
    // (enabled for a local file); clicking it must reach the
    // main-process shell layer (mocked in CI -- no real
    // Explorer window) with the video path, close the menu,
    // and not interrupt playback.
    await js(`(() => { const item = document.querySelector('.panel-item');
      const r = item.getBoundingClientRect();
      item.dispatchEvent(new MouseEvent('contextmenu',
        { bubbles: true, clientX: r.right - 10, clientY: r.top + 10 })); })()`);
    // Menu rows carry an icon column (.ctx-icon) + label span
    // since the Apple-style menu polish, so the button's
    // textContent is "↗ 显示所在目录", never the bare label:
    // match the .ctx-label text exactly instead.
    await waitFor(`(() => { const b = [...document.querySelectorAll('.ctx-menu button')]
      .find((x) => x.querySelector('.ctx-label')?.textContent === '显示所在目录');
      return !!b && !b.disabled; })()`, 10000, 'show-folder-menu');
    await js(`[...document.querySelectorAll('.ctx-menu button')]
      .find((b) => b.querySelector('.ctx-label')?.textContent === '显示所在目录')?.click()`);
    {
      const t0 = Date.now();
      while (ciShowFolderCalls.length === 0) {
        if (Date.now() - t0 > 5000)
          throw new Error('show-folder click never reached main process');
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!/\.(mp4|mkv|ts|avi)$/i.test(ciShowFolderCalls[0]))
        throw new Error(`show-folder target=${ciShowFolderCalls[0]}`);
      steps.push('show-folder:ok');
    }
    await waitFor(`!document.querySelector('.ctx-menu') &&
      window.__tyt.state().started`, 10000, 'show-folder-close');
    // 多播放列表 (user 2026-12-30 18:51): create a list via the
    // real UI (panel switches to it, empty), switch back to the
    // first list (item returns), then right-click the item and
    // 添加到列表 the new list -- same video now in two lists.
    await js(`[...document.querySelectorAll('button')]
      .find((b) => b.textContent === '＋新建')?.click()`);
    await waitFor(`!!document.querySelector('.modal input')`, 10000, 'lists-editor');
    await js(`(() => { const input = document.querySelector('.modal input');
      const desc = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(input, 'CI列表');
      else input.value = 'CI列表';
      input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await js(`[...document.querySelectorAll('.modal button')]
      .find((b) => b.textContent === '保存')?.click()`);
    await waitFor(`!document.querySelector('.modal') &&
      window.__tyt.playlists().some((l) => l.name === 'CI列表') &&
      window.__tyt.activeListId() ===
        window.__tyt.playlists().find((l) => l.name === 'CI列表').id &&
      !document.querySelector('.panel-item')`, 10000, 'lists-create');
    // List dropdown behaviour (user 2026-12-30 19:12): click
    // the switcher to open the popover, moving the mouse down
    // into it must NOT close it, choosing a list closes the
    // whole menu and switches, reopening then clicking
    // elsewhere closes it without switching.
    await js(`document.querySelector('.list-select .pop-select-btn')?.click()`);
    await waitFor(`!!document.querySelector('.pop-menu') &&
      document.querySelectorAll('.pop-menu .pop-item').length ===
        window.__tyt.playlists().length`, 10000, 'lists-dropdown-open');
    await js(`(() => { const item = document.querySelector('.pop-menu .pop-item');
      const r = item.getBoundingClientRect();
      for (const type of ['mouseover', 'mousemove']) item.dispatchEvent(
        new MouseEvent(type, { bubbles: true,
          clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 })); })()`);
    await new Promise((r) => setTimeout(r, 600));
    if (!(await js(`!!document.querySelector('.pop-menu')`)))
      throw new Error('list dropdown closed on mouse move into it');
    steps.push('lists-dropdown-hover:ok');
    await js(`document.querySelector('.pop-menu .pop-item')?.click()`);
    await waitFor(`!document.querySelector('.pop-menu') &&
      !!document.querySelector('.panel-item') &&
      window.__tyt.activeListId() === window.__tyt.playlists()[0].id`,
      10000, 'lists-switch');
    await js(`document.querySelector('.list-select .pop-select-btn')?.click()`);
    await waitFor(`!!document.querySelector('.pop-menu')`, 10000, 'lists-dropdown-reopen');
    await js(`document.querySelector('.panel-tabs')
      .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
    await waitFor(`!document.querySelector('.pop-menu') &&
      window.__tyt.activeListId() === window.__tyt.playlists()[0].id`,
      10000, 'lists-dropdown-outside');
    await js(`(() => { const item = document.querySelector('.panel-item');
      const r = item.getBoundingClientRect();
      item.dispatchEvent(new MouseEvent('contextmenu',
        { bubbles: true, clientX: r.right - 10, clientY: r.top + 10 })); })()`);
    await waitFor(`!!document.querySelector('.ctx-menu')`, 10000, 'lists-menu');
    await js(`[...document.querySelectorAll('.ctx-menu button')]
      .find((b) => b.textContent.includes('CI列表'))?.click()`);
    await waitFor(`(() => { const lists = window.__tyt.playlists();
      const ci = lists.find((l) => l.name === 'CI列表');
      return ci && ci.items.length === 1 && lists[0].items.length >= 1 &&
        ci.items[0] === lists[0].items[0]; })()`, 10000, 'lists-add');
    // 截图 feature (user 2026-12-30 18:50): click the real
    // 截图 button while playing; a PNG of the native frame must
    // land in TYT_SCREENSHOT_DIR at the video's own resolution
    // (CI sample is 640x360 testsrc2) and not be black. Toast
    // feedback must show the saved path.
    await js(`document.querySelector('button[title*="截图"]')?.click()`);
    await waitFor(`!!document.querySelector('.toast')`, 10000, 'shot-toast');
    {
      const dir = process.env.TYT_SCREENSHOT_DIR || '';
      const files = dir && existsSync(dir)
        ? readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.png')) : [];
      if (files.length !== 1) throw new Error(`shot files=${files.join(',')}`);
      const img = nativeImage.createFromPath(join(dir, files[0]));
      const size = img.getSize();
      if (size.width !== 640 || size.height !== 360)
        throw new Error(`shot size=${size.width}x${size.height} want 640x360`);
      const bmp = img.toBitmap();
      let nonBlack = 0, sampled = 0;
      for (let i = 0; i + 3 < bmp.length; i += 4 * 97) {
        sampled++;
        if (bmp[i] > 24 || bmp[i + 1] > 24 || bmp[i + 2] > 24) nonBlack++;
      }
      if (!(sampled > 0 && nonBlack / sampled > 0.3))
        throw new Error(`shot mostly black ${nonBlack}/${sampled}`);
      steps.push(`shot-png:${size.width}x${size.height}`);
    }
    // 搜索 (user 2026-12-30 19:14): type the remark name in
    // the top-bar search; one deduped result must show with
    // BOTH list badges （默认列表 + CI列表）, the native picture
    // must hide while results are open (they overlay the
    // stage), clicking the result plays it and closes search
    // with the picture restored. Then a no-match query shows
    // 没有找到 and Esc closes.
    await js(`(() => { const input = document.querySelector('.search-input');
      input.focus();
      const desc = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(input, 'CI备注');
      else input.value = 'CI备注';
      input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await waitFor(`document.querySelectorAll('.search-item').length === 1 &&
      document.querySelector('.search-item-name')?.textContent === 'CI备注名' &&
      document.querySelector('.search-results')?.textContent.includes('默认列表') &&
      document.querySelector('.search-results')?.textContent.includes('CI列表')`,
      10000, 'search-open');
    {
      const t0 = Date.now();
      while (!controller.modalPictureState().hidForModal) {
        if (Date.now() - t0 > 5000) throw new Error('search picture not hidden');
        await new Promise((r) => setTimeout(r, 200));
      }
      steps.push('search-hide:ok');
    }
    await js(`document.querySelector('.search-item')?.click()`);
    await waitFor(`!document.querySelector('.search-results') &&
      window.__tyt.state().started`, 20000, 'search-select');
    {
      const t0 = Date.now();
      while (controller.modalPictureState().open || controller.modalPictureState().hidForModal) {
        if (Date.now() - t0 > 5000) throw new Error('search picture not restored');
        await new Promise((r) => setTimeout(r, 200));
      }
      steps.push('search-restore:ok');
    }
    await js(`(() => { const input = document.querySelector('.search-input');
      input.focus();
      const desc = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'value');
      if (desc && desc.set) desc.set.call(input, '不存在的视频xyz');
      else input.value = '不存在的视频xyz';
      input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await waitFor(`!!document.querySelector('.search-empty')`, 10000, 'search-empty');
    await js(`document.querySelector('.search-input').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(`!document.querySelector('.search-results')`, 10000, 'search-esc');
    // Controls auto-hide while playing: poke them back first.
    await js(`document.querySelector('.stage')?.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true }))`);
    await waitFor(`!!document.querySelector('.controls')`, 10000, 'controls-poke');
    // 播放模式 (self-improvement): cycle the control button
    // 顺序播放 -> 列表循环 -> 单曲循环 -> 随机播放 -> 顺序播放.
    for (const want of ['loop-all', 'loop-one', 'shuffle', 'order']) {
      await js(`[...document.querySelectorAll('button')]
        .find((b) => (b.title || '').startsWith('播放模式'))?.click()`);
      await waitFor(`window.__tyt.playMode() === '${want}'`, 10000, `playmode-${want}`);
    }
    // 媒体信息 (self-improvement): info sheet shows the CI
    // sample's real resolution/codec from native seekinfo.
    await js(`[...document.querySelectorAll('button')]
      .find((b) => b.textContent.includes('信息'))?.click()`);
    await waitFor(`!!document.querySelector('.info-sheet') &&
      document.querySelector('.info-sheet').textContent.includes('640 × 360')`,
      10000, 'media-info');
    await js(`[...document.querySelectorAll('.info-sheet button')]
      .find((b) => b.textContent === '关闭')?.click()`);
    await waitFor(`!document.querySelector('.info-sheet')`, 10000, 'media-info-close');
    // 直播订阅源 (user 2026-12-30 19:45): import the CI .m3u
    // through the real open-paths route; a new list named
    // after the file (ci-live) must appear and become active,
    // group headers + channel names show (addresses do not),
    // import feedback toasts, and clicking a channel name
    // plays its address (local CI sample as the live URL).
    if (process.env.TYT_CI_SUBSCRIPTION) {
      win.webContents.send('app:openPaths',
        expandPaths([process.env.TYT_CI_SUBSCRIPTION]));
      await waitFor(`(() => { const lists = window.__tyt.playlists();
        const live = lists.find((l) => l.name === 'ci-live');
        return live && window.__tyt.activeListId() === live.id &&
          live.items.length === 2; })()`, 10000, 'live-import');
      await waitFor(`(() => { const groups =
          [...document.querySelectorAll('.panel-group')]
            .map((g) => g.textContent);
        const names = [...document.querySelectorAll('.panel-item .pname')]
          .map((n) => n.textContent);
        return groups.includes('央视') && groups.includes('卫视') &&
          names.includes('CI频道一') &&
          !names.some((n) => n.includes('ci-sample') || n.includes('.mkv')); })()`,
        10000, 'live-groups');
      await waitFor(`document.querySelector('.toast')?.textContent
        .includes('ci-live')`, 10000, 'live-feedback');
      await js(`[...document.querySelectorAll('.panel-item')]
        .find((el) => el.querySelector('.pname')?.textContent === 'CI频道一')
        ?.click()`);
      await waitFor(`window.__tyt.state().started &&
        window.__tyt.state().current.includes('ci-sample.mkv')`,
        20000, 'live-channel-play');
    }
    // 全屏进度条+鼠标 (user 2027-01-01): entering fullscreen
    // shows the transparent-background bottom progress bar
    // (not cursor:none); moving the mouse keeps it; clicking
    // the bar seeks; Esc exits fullscreen and the bar is gone.
    await js(`document.querySelector('.stage')?.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true }))`);
    await waitFor(`!!document.querySelector('.controls')`, 10000, 'fs-controls-poke');
    await js(`[...document.querySelectorAll('button')]
      .find((b) => (b.title || '').startsWith('全屏'))?.click()`);
    await waitFor(`!!document.querySelector('.app.fs .fs-bar') &&
      window.__tyt.fsBarVisible() &&
      getComputedStyle(document.querySelector('.stage')).cursor !== 'none'`,
      15000, 'fs-bar-show');
    await js(`document.querySelector('.stage')?.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true,
        clientX: 200, clientY: 200 }))`);
    await new Promise((r) => setTimeout(r, 600));
    if (!(await js(`!!document.querySelector('.fs-bar')`)))
      throw new Error('fs bar vanished on mouse move');
    steps.push('fs-bar-mousemove:ok');
    // 背景也要透明的 (user 18:43): computed fs-bar background
    // alpha must be (near) zero -- no frosted/black slab.
    {
      const bg = (await js(`getComputedStyle(
        document.querySelector('.fs-bar')).backgroundColor`)) as string;
      const m = String(bg).match(/rgba?\(([^)]+)\)/);
      const alpha = m && m[1].split(',').length > 3
        ? parseFloat(m[1].split(',')[3]) : 1;
      if (!(alpha <= 0.05))
        throw new Error(`fs-bar background not transparent: ${bg}`);
      steps.push(`fs-bar-transparent:${bg}`);
    }
    {
      const v0 = (await js(`window.__tyt.volume()`)) as number;
      await js(`document.querySelector('.stage')?.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: -100 }))`);
      await waitFor(`window.__tyt.volume() > ${v0} &&
        document.querySelector('.fs-vol')?.textContent.includes('%')`,
        10000, 'fs-wheel-volume');
    }
    await js(`(() => { const el = document.querySelector('.fs-seek');
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent('pointerdown',
        { bubbles: true, clientX: r.left + r.width * 0.7,
          clientY: r.top + r.height / 2 }));
      window.dispatchEvent(new PointerEvent('pointerup',
        { bubbles: true, clientX: r.left + r.width * 0.7,
          clientY: r.top + r.height / 2 })); })()`);
    await waitFor(`window.__tyt.state().position > 8 &&
      window.__tyt.state().position < 13.5`, 20000, 'fs-bar-seek');
    await js(`window.dispatchEvent(new KeyboardEvent('keydown',
      { key: 'Escape', bubbles: true }))`);
    await waitFor(`!document.querySelector('.app.fs') &&
      !document.querySelector('.fs-bar')`, 15000, 'fs-bar-exit');
    // 列表滚动 (user 2027-01-01 22:04 把视频添加到列表时列表
    // 足够多要能滑轮/拖动): seed 120 extra items + 40 extra
    // lists, then the panel list, the right-click 添加到列表
    // menu and the list dropdown must all overflow AND scroll
    // (scrollHeight > clientHeight, scrollTop moves, visible
    // rows change, tail row reachable). Wheel over the panel
    // must not change volume (that handler is stage-only).
    await js(`window.__tyt.seedManyLists(40, 120)`);
    await waitFor(`document.querySelectorAll('.panel-item').length > 100`,
      10000, 'scroll-seed');
    {
      const r = (await js(`(() => {
        const el = document.querySelector('.panel-list');
        const firstTop = el.querySelector('.panel-item')
          .getBoundingClientRect().top;
        const out = { scrollH: el.scrollHeight, clientH: el.clientHeight,
          overflowY: getComputedStyle(el).overflowY };
        el.scrollTop = el.scrollHeight;
        out.scrolled = el.scrollTop;
        out.firstMoved = el.querySelector('.panel-item')
          .getBoundingClientRect().top < firstTop - 100;
        const items = el.querySelectorAll('.panel-item');
        const last = items[items.length - 1].getBoundingClientRect();
        const box = el.getBoundingClientRect();
        out.lastVisible = last.bottom <= box.bottom + 2
          && last.top >= box.top - 2;
        el.scrollTop = 0;
        return out; })()`)) as { scrollH: number; clientH: number;
          overflowY: string; scrolled: number; firstMoved: boolean;
          lastVisible: boolean };
      if (!(r.scrollH > r.clientH && r.overflowY === 'auto'
          && r.scrolled > 100 && r.firstMoved && r.lastVisible))
        throw new Error(`panel-list not scrollable ${JSON.stringify(r)}`);
      steps.push('panel-scroll:ok');
    }
    {
      const v0 = (await js(`window.__tyt.volume()`)) as number;
      await js(`document.querySelector('.panel-list')?.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, deltaY: 300 }))`);
      await new Promise((r) => setTimeout(r, 400));
      const v1 = (await js(`window.__tyt.volume()`)) as number;
      if (v1 !== v0)
        throw new Error(`wheel over playlist changed volume ${v0}->${v1}`);
      steps.push('panel-wheel-no-volume:ok');
    }
    await js(`(() => { const item = document.querySelector('.panel-item');
      const r = item.getBoundingClientRect();
      item.dispatchEvent(new MouseEvent('contextmenu',
        { bubbles: true, clientX: r.right - 10, clientY: r.top + 10 })); })()`);
    await waitFor(`!!document.querySelector('.ctx-menu')`, 10000, 'scroll-ctx-open');
    {
      const r = (await js(`(() => {
        const el = document.querySelector('.ctx-menu');
        const out = { scrollH: el.scrollHeight, clientH: el.clientHeight,
          rows: el.querySelectorAll('button').length,
          bottom: el.getBoundingClientRect().bottom,
          vh: window.innerHeight };
        el.scrollTop = el.scrollHeight;
        out.scrolled = el.scrollTop;
        const btns = el.querySelectorAll('button');
        const last = btns[btns.length - 1].getBoundingClientRect();
        const box = el.getBoundingClientRect();
        out.lastVisible = last.bottom <= box.bottom + 2
          && last.top >= box.top - 2;
        out.lastName = btns[btns.length - 1].textContent;
        return out; })()`)) as { scrollH: number; clientH: number;
          rows: number; bottom: number; vh: number; scrolled: number;
          lastVisible: boolean; lastName: string };
      if (!(r.rows > 40 && r.scrollH > r.clientH && r.scrolled > 100
          && r.lastVisible && r.bottom <= r.vh + 2
          && String(r.lastName).includes('CI滚动列表39')))
        throw new Error(`ctx-menu not scrollable ${JSON.stringify(r)}`);
      steps.push('ctx-scroll:ok');
    }
    await js(`document.querySelector('.panel-tabs')
      .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await waitFor(`!document.querySelector('.ctx-menu')`, 10000, 'scroll-ctx-close');
    await js(`document.querySelector('.list-select .pop-select-btn')?.click()`);
    await waitFor(`!!document.querySelector('.pop-menu')`, 10000, 'scroll-pop-open');
    {
      const r = (await js(`(() => {
        const el = document.querySelector('.pop-menu');
        const out = { scrollH: el.scrollHeight, clientH: el.clientHeight,
          rows: el.querySelectorAll('.pop-item').length };
        el.scrollTop = el.scrollHeight;
        out.scrolled = el.scrollTop;
        const items = el.querySelectorAll('.pop-item');
        const last = items[items.length - 1].getBoundingClientRect();
        const box = el.getBoundingClientRect();
        out.lastVisible = last.bottom <= box.bottom + 2
          && last.top >= box.top - 2;
        return out; })()`)) as { scrollH: number; clientH: number;
          rows: number; scrolled: number; lastVisible: boolean };
      if (!(r.rows > 40 && r.scrollH > r.clientH && r.scrolled > 100
          && r.lastVisible))
        throw new Error(`pop-menu not scrollable ${JSON.stringify(r)}`);
      steps.push('pop-scroll:ok');
    }
    await js(`document.querySelector('.panel-tabs')
      .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
    await waitFor(`!document.querySelector('.pop-menu')`, 10000, 'scroll-pop-close');
    // Screenshot with controls forced visible: pause (controls stay
    // shown while paused) + mousemove poke. capturePage cannot see
    // the native owned-popup picture (that area is black), so the
    // CI check judges the renderer chrome: top bar, controls,
    // panel, blue accent, text. Capturing mid-playback with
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
