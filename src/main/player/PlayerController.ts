// tyt万能播放器 controller: single ijkplayer kernel (in-process
// libav pipeline from winbox-pro4; Windows has no official
// ijkplayer kernel). Local files open directly in libav -- no
// relay, fastest start. Network .ts/.m3u8 go through the local
// relay (Chromium net upstream, head-priority part scheduler,
// deep stock) because libav's own HTTP stack gets throttled by
// those sources; direct network video passes the system proxy
// to libav. No separate process, picture embedded in the window.
import { appendFile, appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { createServer, type Server as HttpServer, type ServerResponse } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { net, type BrowserWindow } from 'electron';
import { logsDir, resourcesDir, hwndOf, userDataDir } from '../util/paths';
import { proxyFor } from '../net/proxy';
import { OPEN_WATCHDOG_MS, describePathForLog, extOf, isHttpUrl, isHlsUrl, isMediaPath, isNetworkUrl, isPlaylistPath, isTsUrl,
  localFileError, parsePlaylistEntries, sniffStreamKind, warmRanges } from '../../shared/media';
import { parseHlsWindow, hlsSeekSeq, hlsSeqBaseSec, hlsStartSeq, slideWindowAnchor, nativeEpochBase, tsRangeTotal, NO_SEEK, type LiveSeekState, type HlsWindow, type HlsWindowAnchor } from './liveSeek';
import { PartScheduler, hlsDeliveryAction, hlsPrefetchAhead } from './relaySchedule';
import { ModalPictureGate, type PictureAction } from '../../shared/modalGate';
export interface PlayerRect { x: number; y: number; w: number; h: number }


// Electron's IncomingMessage implements the Node Readable Stream
// interface at runtime (pause/resume exist), but electron.d.ts
// (33.x) does not declare them -- TS2339. Declare them optional so
// backpressure calls stay guarded if a build lacks them.
type PausableIncomingMessage = Electron.IncomingMessage & {
  pause?: () => void;
  resume?: () => void;
};

// Relay session: upstream starts PREFETCHING the moment the channel
// is chosen (startRelay), buffering while the native side stops the
// old channel and opens the relay URL. Before this, upstream only
// connected when native opened the URL, so open_input probe
// (512KB) waited on live source speed -- seconds of black on every
// switch (user: 换台太慢/加载慢). With prefetch the probe is served
// from buffer at localhost speed.
interface RelaySession {
  seq: number; source: string; kind: 'ts' | 'hls';
  // Seek (2026-12-30): HLS DVR restart at segment seq / TS file
  // restart at byte offset; baseSec = in-window seconds at start.
  seekSeq?: number; baseSec: number; rangeStart: number;
  chunks: Buffer[]; bufferedBytes: number;
  sink: ((d: Buffer) => void) | null;
  sinkEnd: (() => void) | null; // EOF to native for VOD relay end
  vodEnded: boolean; endList: boolean;
  totalBytes: number; lastGrowth: number; lastCheck: number; lastBytes: number;
  connId: number; stallReconnects: number; paused: boolean; closed: boolean;
  attached: boolean;
  up: { abort: () => void; pause: () => void; resume: () => void } | null;
  watchdog: NodeJS.Timeout | null;
}

interface LibavAddon {
  init(parentHwnd: number, hidden: boolean, cb: (line: string) => void): void;
  load(url: string, profile?: string, seekSec?: number, proxy?: string, keepVisible?: boolean, cacheDir?: string): void;
  seek?(sec: number): boolean;
  position?(): { position: number; duration: number; seekable: boolean };
  rect(x: number, y: number, w: number, h: number): void;
  show(): void; hide(): void; mute(muted: boolean): void; volume(v: number): void;
  pause?(paused: boolean): void; speed?(x: number): void;
  aspect?(mode: number): void; subtitle?(text: string): void;
  screenshot?(path: string): string;
  prewarmIndex?(path: string, cacheDir: string): boolean;
  stop(): void; dispose(): void;
}
// 媒体信息 (self-improvement 19:14): parsed from the native
// seekinfo line (container format, video/audio codec,
// resolution, sample rate, channels) for the info sheet.
export interface MediaInfo {
  format: string; videoCodec: string; width: number; height: number;
  audioCodec: string; sampleRate: number; channels: number;
}
export interface PlayerState {
  started: boolean; ended: boolean; error: string; url: string; audioOnly: boolean;
  loading: boolean;
  position: number; duration: number; seekable: boolean; live: boolean;
  buffered: number; paused: boolean; info: MediaInfo | null;
}

export class PlayerController {
  private addon: LibavAddon | null = null;
  private session = 0;
  private url = '';
  private rect: PlayerRect = { x: 0, y: 0, w: 640, h: 360 };
  private started = false;
  private win: BrowserWindow | null = null;
  private diag: string[] = [];
  private lastRect = '';
  private initedHwnd = 0;
  private profile = 'ijkplayer';
  private paused = false;
  private buffered = 0;
  private endedFlag = false;
  private errorMsg = '';
  private audioOnly = false;
  private mediaInfo: MediaInfo | null = null;
  private openWatchdog: NodeJS.Timeout | null = null;
  // Modal gate: native picture popup sits ABOVE the Electron
  // window and system dialogs, so opening 添加/打开文件 while
  // playing put the video in front of the file dialog and it
  // could not be operated (user 2026-12-30 15:53). Hide the
  // picture for any modal, restore it when the last one closes.
  // Playback itself is untouched: no auto-pause, sound continues.
  private modalGate = new ModalPictureGate();
  private canHidePicture(): boolean {
    return !!this.addon && !!this.url && this.started && !this.audioOnly;
  }
  private canShowPicture(): boolean {
    return this.canHidePicture() && !this.errorMsg && !this.endedFlag;
  }
  private applyPictureAction(action: PictureAction): void {
    if (action === 'hide') {
      try { this.addon?.hide(); } catch { /* ignore */ }
      this.L('模态打开：隐藏画面（对话框不被画面盖住，播放继续）');
    } else if (action === 'show') {
      // Rect may have moved while hidden; force re-sync (bypass
      // dedupe) so the picture comes back exactly on the stage.
      this.lastRect = '';
      this.syncNativeRect();
      try { this.addon?.show(); } catch { /* ignore */ }
      this.L('模态关闭：恢复画面');
    }
  }
  // Wrap a system dialog: hide before it opens, restore in
  // finally -- cancel, Esc, choose-file and dialog errors all
  // restore, never a leftover hidden/black picture.
  async withModal<T>(fn: () => Promise<T>): Promise<T> {
    this.applyPictureAction(this.modalGate.beginDialog(this.canHidePicture()));
    try { return await fn(); }
    finally { this.applyPictureAction(this.modalGate.endDialog(this.canShowPicture())); }
  }
  // Renderer modals (打开网址 / 设置/关于) report open/close;
  // every close path funnels through the same state change.
  setRendererModal(open: boolean): void {
    this.applyPictureAction(this.modalGate.setRendererModal(open, this.canHidePicture(), this.canShowPicture()));
  }
  modalPictureState(): { open: boolean; hidForModal: boolean } {
    return { open: this.modalGate.isOpen, hidForModal: this.modalGate.hidForModal };
  }
  private warmToken: { cancelled: boolean } | null = null;
  // Idle playlist fragment-index prewarm (极速): while nothing
  // is playing (or paused/ended), build frag-index caches for
  // playlist local files one at a time at native lowest
  // priority, so clicking one later hits exact duration/seek
  // immediately. Native indexer yields to startup/playback;
  // queue advances on its done/skip log lines.
  private prewarmQueue: string[] = [];
  private prewarmActive = '';
  private prewarmTimer: NodeJS.Timeout | null = null;
  setPrewarmQueue(paths: string[]): void {
    const seen = new Set<string>();
    this.prewarmQueue = paths.filter((p) => {
      if (!p || isNetworkUrl(p) || seen.has(p)) return false;
      seen.add(p); return true;
    }).slice(0, 50);
    if (this.prewarmQueue.length)
      this.L(`列表索引预热队列 ${this.prewarmQueue.length} 个本地文件（空闲时低优先级建缓存）`);
    this.pumpPrewarm();
  }
  private pumpPrewarm(): void {
    if (this.prewarmActive || !this.prewarmQueue.length) return;
    // Only when idle: no url, paused, or ended. During playback
    // the native yield gate protects the disk, but starting a
    // new prewarm mid-playback is still needless contention.
    if (this.url && this.started && !this.paused && !this.endedFlag) return;
    if (!this.addon?.prewarmIndex) return; // kernel not loaded yet; prewarm() retries
    const next = this.prewarmQueue.shift()!;
    this.prewarmActive = next;
    try { this.addon.prewarmIndex(next, userDataDir()); }
    catch { this.prewarmActive = ''; this.pumpPrewarm(); return; }
    // Safety: a wedged indexer must not stall the queue forever.
    if (this.prewarmTimer) clearTimeout(this.prewarmTimer);
    this.prewarmTimer = setTimeout(() => {
      this.L('列表索引预热超时，跳过当前文件继续队列');
      this.prewarmActive = ''; this.pumpPrewarm();
    }, 15 * 60 * 1000);
    if (typeof this.prewarmTimer.unref === 'function') this.prewarmTimer.unref();
  }
  private onPrewarmLine(line: string): void {
    if (!this.prewarmActive) return;
    if (line.startsWith('frag index done ') && line.includes('prewarm=1')
        || line.startsWith('frag index prewarm skip')
        || line.startsWith('frag index prewarm cache-hit')) {
      this.L(`列表索引预热完成一个，剩余 ${this.prewarmQueue.length} 个`);
      this.prewarmActive = '';
      if (this.prewarmTimer) { clearTimeout(this.prewarmTimer); this.prewarmTimer = null; }
      // Brief gap between files so idle prewarm never feels busy.
      setTimeout(() => this.pumpPrewarm(), 1000).unref?.();
    }
  }
  private preloadState: 'idle'|'running'|'done' = 'idle';
  private preloadPromise: Promise<void> | null = null;
  private preloadResolve: (() => void) | null = null;
  // Wait for the DLL warm-up instead of racing it on the main thread
  // (concurrent AV scans made first live click take ~9s, log 20:08).
  // Cap the wait: a hung worker must not block playback forever.
  private async awaitPreload(): Promise<void> {
    if (!this.preloadPromise || this.preloadState === 'done' || this.addon) return;
    const t0 = Date.now();
    await Promise.race([this.preloadPromise, new Promise((r) => setTimeout(r, 6000))]); // cap 6s: log 08:25 preload scan 18.7s first run; waiting it all out is the slow kernel load itself, require contends per-DLL instead
    if (Date.now() - t0 > 100) this.L(`等待内核预热 ${Date.now() - t0}ms（中继已并行预拉）`);
  }
  // First-play file cache warming, parallel with kernel load.
  // User log 2026-12-30 13:28: click -> loadCall waited 4.1s
  // (preload+plugin load+init serial), THEN cold open_input of a
  // 3.4GB moov-at-tail mp4 took another 8.5s; warm-cache reopen
  // was 276ms. During the kernel-load window the disk is idle, so
  // pre-read head (probe/first packets) + tail (moov) into the OS
  // page cache then; the native open afterwards hits cache.
  // Only when the kernel is not ready yet: once the addon is
  // loaded, native opens immediately and warming would just
  // contend for the same disk. Cancelled right before addon.load
  // so warming never fights the native open for HDD seeks; pages
  // already read stay cached.
  private warmLocalFile(target: string, size: number): void {
    this.cancelWarm();
    const ranges = warmRanges(size);
    if (!ranges.length) return;
    const token = { cancelled: false };
    this.warmToken = token;
    const t0 = Date.now();
    void (async () => {
      let bytes = 0;
      let fh: Awaited<ReturnType<typeof openFile>> | null = null;
      try {
        fh = await openFile(target, 'r');
        const buf = Buffer.alloc(1024 * 1024);
        for (const r of ranges) {
          let done = 0;
          while (done < r.length && !token.cancelled) {
            const want = Math.min(buf.length, r.length - done);
            const { bytesRead } = await fh.read(buf, 0, want, r.offset + done);
            if (bytesRead <= 0) break;
            done += bytesRead; bytes += bytesRead;
          }
          if (token.cancelled) break;
        }
      } catch { /* warming is best-effort; native open reports real errors */ }
      finally { try { await fh?.close(); } catch { /* ignore */ } }
      if (bytes > 0) this.L(`文件预读进缓存 bytes=${bytes} 用时${Date.now() - t0}ms${token.cancelled ? '（load 前取消）' : ''}（与内核加载并行）`);
      if (this.warmToken === token) this.warmToken = null;
    })();
  }
  private cancelWarm(): void {
    if (this.warmToken) { this.warmToken.cancelled = true; this.warmToken = null; }
  }
  // TS relay state (see startRelay): local HTTP server + Chromium-net
  // upstream racing. relaySeq invalidates stale upstream callbacks.
  private relayServer: HttpServer | null = null;
  private relayPort = 0;
  private relaySeq = 0;
  private relayToken = '';
  private relaySource = '';
  private relayAborts: Array<() => void> = [];
  private relayFailCount = 0;
  private relaySession: RelaySession | null = null;
  // Seek state for the progress bar (both ijkplayer/exo profiles).
  private seekState: LiveSeekState = { ...NO_SEEK };
  private nativePos = 0;
  // Progress from 0 (user 2026-12-30): sliding-window anchor and
  // native PTS epoch base, see liveSeek.normalizeSeekRange et al.
  private hlsAnchor: HlsWindowAnchor | null = null;
  private posEpochBase: number | null = null;
  private posDisplayAtFirst = 0;
  private tsTotalBytes = 0;
  constructor() {}
  private addonPath(): string { return join(resourcesDir(), 'ijkplayer', 'ijkplayer-live.node'); }
  private liveQueue: string[] = [];
  private liveTimer: NodeJS.Timeout | null = null;
  private L(msg: string): void {
    const bj = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
    const line = `[player ${bj.slice(11, 23)}] ${msg}`;
    this.diag.push(line); if (this.diag.length > 200) this.diag.shift();
    this.liveQueue.push(`${bj} ${msg}`);
    if (this.liveQueue.length > 2000) this.liveQueue.splice(0, this.liveQueue.length - 2000);
    if (!this.liveTimer) this.liveTimer = setTimeout(() => this.flushLive(), 500);
  }
  private flushLive(): void {
    this.liveTimer = null;
    if (!this.liveQueue.length) return;
    const lines = this.liveQueue.splice(0, this.liveQueue.length);
    try {
      mkdirSync(logsDir(), { recursive: true });
      const file = join(logsDir(), 'player.log');
      try { if (statSync(file).size > 5 * 1024 * 1024) renameSync(file, join(logsDir(), 'player.old.log')); } catch { /* new file */ }
      appendFile(file, lines.join('\n') + '\n', () => { /* ignore */ });
    } catch { /* logging never blocks playback */ }
  }
  logLine(msg: string): void { this.L(msg); }
  getDiag(): string { return this.diag.slice(-120).join('\n'); }
  // Synchronous live.log write around native load/init: if the addon
  // crashes the process, the last line on disk names the exact step
  // (async queue would lose it -- user crash left no libav lines).
  private LSync(msg: string): void {
    this.L(msg);
    try {
      mkdirSync(logsDir(), { recursive: true });
      const bj = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
      appendFileSync(join(logsDir(), 'player.log'), `${bj} ${msg}\n`);
      this.liveQueue = this.liveQueue.filter((l) => !l.endsWith(msg));
    } catch { /* ignore */ }
  }
  state(): PlayerState {
    return { started: this.started, ended: this.endedFlag, error: this.errorMsg, url: this.url, audioOnly: this.audioOnly,
      loading: !!this.url && !this.started && !this.errorMsg && !this.endedFlag,
      position: this.seekState.position, duration: this.seekState.duration,
      seekable: this.seekState.seekable, live: this.seekState.live,
      buffered: this.buffered, paused: this.paused, info: this.mediaInfo };
  }
  private emit(): void { try { this.win?.webContents.send('player:state', this.state()); } catch { /* ignore */ } }
  // Open watchdog: native open/find_stream_info has its own 60s
  // anti-wedge deadline, but if the kernel ever wedges somewhere the
  // interrupt callback cannot reach (blocked disk read, driver),
  // the UI must still get an error instead of a black screen with
  // no feedback (user log 2026-12-30 13:18: step open, then
  // silence; pause ack with no player thread). Armed on every
  // load/seek, cleared on started/error/ended/stop.
  private armOpenWatchdog(target: string): void {
    this.clearOpenWatchdog();
    this.openWatchdog = setTimeout(() => {
      this.openWatchdog = null;
      if (this.url !== target || this.started || this.errorMsg || this.endedFlag) return;
      this.errorMsg = `打开超时（${Math.round(OPEN_WATCHDOG_MS / 1000)} 秒无画面）：文件可能未下载完整、被其他程序占用，或磁盘太慢。可重试，或换一个文件`;
      this.L(`打开看门狗触发：${OPEN_WATCHDOG_MS}ms 无 started/error，中断内核 ${describePathForLog(target)}`);
      try { this.addon?.hide(); this.addon?.stop(); } catch { /* ignore */ }
      this.emit();
    }, OPEN_WATCHDOG_MS);
    if (typeof this.openWatchdog.unref === 'function') this.openWatchdog.unref();
  }
  private clearOpenWatchdog(): void {
    if (this.openWatchdog) { clearTimeout(this.openWatchdog); this.openWatchdog = null; }
  }
  private setSeek(patch: Partial<LiveSeekState>): void {
    this.seekState = { ...this.seekState, ...patch };
    // Bar value must stay inside [0, duration]: an unnormalized
    // absolute position clamps the thumb to the far end (jump).
    if (this.seekState.duration > 0) {
      this.seekState.position = Math.max(0, Math.min(this.seekState.duration, this.seekState.position));
    }
    this.emit();
  }
  // Native picture is an owned popup positioned from the host
  // window's client origin. Moving the host window does not change
  // the renderer rect, so the 100ms renderer poll saw no change
  // and dedupe swallowed it; the picture only caught up on the
  // native 2s perf placeWindow (user: 移动窗口画面一会才跟过来).
  // Sync immediately on host move/resize events.
  private syncNativeRect(): void {
    if (!this.addon || !this.url) return;
    try { this.addon.rect(this.rect.x, this.rect.y, this.rect.w, this.rect.h); } catch { /* ignore */ }
  }
  private bindWindowMove(win: BrowserWindow): void {
    if ((win as any).__playerMoveBound === this) return;
    (win as any).__playerMoveBound = this;
    const sync = () => { if (this.win === win) this.syncNativeRect(); };
    win.on('move', sync);
    win.on('resize', sync);
    win.on('will-move', sync);
    win.on('enter-full-screen', sync);
    win.on('leave-full-screen', sync);
    win.on('maximize', sync);
    win.on('unmaximize', sync);
    win.on('restore', sync);
  }
  // Background DLL warm-up: first require() took 13.6s on user machine
  // (AV scan + mapping 5 FFmpeg DLLs) freezing main. LoadLibrary them
  // in a worker thread at app idle; DLLs map process-wide, so the
  // later main-thread require reuses them and returns fast.
  preload(): void {
    // Relay server up front: on first live click its listen callback
    // is a macrotask, but sync plugin ensure() ran in a microtask
    // first and blocked the loop 5-8s, so upstream prefetch only
    // started AFTER kernel load (log 08:15:00 load -> 08:15:09 relay).
    void this.ensureRelayServer().catch(() => { /* start() retries */ });
    if (this.addon || this.preloadState !== 'idle' || process.platform !== 'win32') return;
    this.preloadState = 'running';
    this.preloadPromise = new Promise<void>((resolve) => { this.preloadResolve = resolve; });
    try {
      const dir = join(resourcesDir(), 'ijkplayer');
      const dlls = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.dll')).map((f) => join(dir, f));
      // Warm the .node itself too: first require spent ~7s in the
      // loader/AV scan (user log 20:08:16-23) while this worker was
      // still scanning DLLs -- the two scans contended and every
      // main-thread step took 0.2-0.8s. start() now awaits this
      // preload (relay prefetch overlaps) instead of racing it.
      dlls.push(this.addonPath());
      if (dlls.length <= 1) { this.preloadState = 'done'; this.preloadResolve?.(); return; }
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { Worker } = require('node:worker_threads') as typeof import('node:worker_threads');
      const koffiPath = require.resolve('koffi');
      // LoadLibraryExW with LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR|
      // LOAD_LIBRARY_SEARCH_DEFAULT_DIRS (0x1100): plain
      // LoadLibraryW does NOT search AddDllDirectory dirs, so
      // avcodec/avformat (deps beside them) and the .node itself
      // failed in the worker every time -- log ok 3/6 on every
      // launch, and the big DLLs were scanned on the main thread
      // at live click instead (plugin load 4.0-5.0s, init 0.7-3.4s).
      const code = `const {workerData,parentPort}=require('worker_threads');
        try{const koffi=require(workerData.koffiPath);const k=koffi.load('kernel32.dll');
        const load=k.func('void* LoadLibraryExW(string16 p, void* f, uint32 flags)');
        let ok=0;const bad=[];for(const d of workerData.dlls){if(load(d,null,0x1100))ok++;else bad.push(d.split(/[\\/]/).pop());}
        parentPort.postMessage('ok '+ok+'/'+workerData.dlls.length+(bad.length?' fail='+bad.join(','):''));}
        catch(e){parentPort.postMessage('fail '+(e&&e.message));}`;
      const t0 = Date.now();
      const w = new Worker(code, { eval: true, workerData: { dlls, dir, koffiPath } });
      w.once('message', (m: string) => { this.preloadState = 'done'; this.L(`内核 DLL 后台预热完成 ${m} 用时${Date.now() - t0}ms`); this.preloadResolve?.(); void w.terminate(); });
      w.once('error', () => { this.preloadState = 'done'; this.preloadResolve?.(); });
    } catch { this.preloadState = 'done'; this.preloadResolve?.(); }
  }
  private ensure(win: BrowserWindow, hidden: boolean): LibavAddon {
    if (!this.addon) {
      const p = this.addonPath();
      if (!existsSync(p)) throw new Error(`ijkplayer 内核插件缺失: ${p}`);
      // FFmpeg DLLs sit beside the .node. Register the directory with
      // the Windows loader (AddDllDirectory) AND prepend PATH: relying
      // on process.env.PATH alone is not a documented DLL search path
      // update for an already-running process.
      const dir = join(resourcesDir(), 'ijkplayer');
      let dlls: string[] = [];
      try { dlls = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.dll')); } catch { /* ignore */ }
      process.env.TYT_PLAYER_LOG = join(logsDir(), 'player-native.log');
      const loadT0 = Date.now();
      this.LSync(`插件加载开始 path=${p} dlls=${dlls.join(',') || 'NONE'}`);
      if (!dlls.length) throw new Error(`ijkplayer 内核 FFmpeg DLL 缺失: ${dir}`);
      if (process.platform === 'win32') {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const koffi = require('koffi');
          const kernel32 = koffi.load('kernel32.dll');
          const addDllDirectory = kernel32.func('void* AddDllDirectory(string16 lpPathName)');
          addDllDirectory(dir);
        } catch (e) { this.L(`AddDllDirectory 失败（继续靠 PATH）: ${e instanceof Error ? e.message : e}`); }
        if (!(process.env.PATH || '').includes(dir)) {
          process.env.PATH = `${dir};${process.env.PATH || ''}`;
        }
      }
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        this.addon = require(p) as LibavAddon;
      } catch (e) {
        this.LSync(`插件加载失败: ${e instanceof Error ? e.message : e}`);
        throw e;
      }
      this.session += 1;
      this.LSync(`内置内核插件已加载 session=${this.session}（程序内线程，无单独进程）用时${Date.now() - loadT0}ms`);
    }
    const hwnd = Number(hwndOf(win));
    if (!hwnd) throw new Error('无法取得播放器窗口句柄（内核无法嵌入）');
    // init (tsfn+window) took 1.2-2.1s sync on main EVERY channel
    // switch in user log. Once per hwnd is enough; rect/show reuse.
    if (this.initedHwnd === hwnd) {
      if (hidden || this.modalGate.isOpen) { this.addon.hide(); if (this.modalGate.isOpen) this.modalGate.noteStartedDuringModal(); }
      else this.addon.show();
      return this.addon;
    }
    const initT0 = Date.now();
    this.LSync(`插件 init 开始 hwnd=${hwnd} hidden=${hidden}`);
    try {
      this.addon.init(hwnd, hidden, (line) => {
        this.L(line);
        this.onPrewarmLine(line);
        if (line.startsWith('started ')) { this.started = true; this.endedFlag = false; this.errorMsg = ''; this.clearOpenWatchdog();
          this.audioOnly = line.startsWith('started 0x0');
          // Audio-only: hide native black picture so renderer cover shows.
          // Modal open (file dialog / 打开网址 / 关于): started must
          // not show the picture over the modal; restore is owed
          // when the modal closes.
          try {
            if (line.startsWith('started 0x0')) this.addon?.hide();
            else if (this.modalGate.isOpen) { this.modalGate.noteStartedDuringModal(); this.addon?.hide(); }
            else this.addon?.show();
          } catch { /* ignore */ }
          this.emit(); }
        if (line.startsWith('ended ')) { this.endedFlag = true; this.started = false; this.paused = false; this.clearOpenWatchdog(); this.emit(); this.pumpPrewarm(); }
        if (line.startsWith('error-final ')) { this.errorMsg = line.slice('error-final '.length); this.started = false; this.clearOpenWatchdog();
          // Native picture popup sits ABOVE the renderer: hide it or
          // the error box (and its retry button) stays covered by a
          // black rectangle -- exactly the user's 打不开 screen.
          try { this.addon?.hide(); } catch { /* ignore */ }
          this.emit(); }
        if (line.startsWith('error stream ended') && this.relaySession?.vodEnded) {
          this.endedFlag = true; this.started = false; this.paused = false;
          try { this.addon?.stop(); } catch { /* ignore */ }
          this.L('网络视频播放结束（ended）'); this.emit();
        }
        const si = line.match(/^seekinfo seekable=(\d) duration=(-?[\d.]+)/);
        if (si) {
          // 媒体信息 fields ride the same seekinfo line:
          // fmt=... v=<codec> <w>x<h> nbFrames=.. a=<codec> sr=.. ch=..
          const im = line.match(/ fmt=(\S+).* v=(\S+) (\d+)x(\d+) nbFrames=-?\d+ a=(\S+) sr=(\d+) ch=(\d+)/);
          if (im) this.mediaInfo = { format: im[1], videoCodec: im[2],
            width: Number(im[3]), height: Number(im[4]),
            audioCodec: im[5], sampleRate: Number(im[6]), channels: Number(im[7]) };
          if (this.seekState.kind === 'direct') {
            const dur = Number(si[2]);
            this.setSeek({ seekable: si[1] === '1' && dur > 0, duration: dur > 0 ? dur : 0, live: false });
          } else this.emit();
        }
        if (line.startsWith('perf ')) {
          // Duration correction: fragmented-no-mfra opens with an
          // estimated duration; the background index makes it
          // exact and native perf dur= carries the correction.
          const dm = line.match(/ dur=(-?[\d.]+)/);
          if (dm && this.seekState.kind === 'direct') {
            const d = Number(dm[1]);
            if (d > 0 && Math.abs(d - this.seekState.duration) > 0.5)
              this.setSeek({ duration: d, seekable: true });
          }
          const bm = line.match(/ bufSec=(-?[\d.]+)/);
          if (bm) this.buffered = Math.max(0, Number(bm[1]));
          const pm = line.match(/ pos=(-?[\d.]+)/);
          if (pm) {
            const rawPos = Math.max(0, Number(pm[1]));
            if (this.posEpochBase === null && this.seekState.duration > 0) {
              // HLS nativePos is elapsed since relay start (~0 at
              // first frame; baseSec is added separately), direct
              // nativePos is the absolute display position.
              const expected = this.seekState.kind === 'hls' ? 0 : this.posDisplayAtFirst;
              this.posEpochBase = nativeEpochBase(rawPos, this.seekState.duration, expected);
              if (this.posEpochBase > 0) this.L(`进度归一化 nativePos epoch base=${this.posEpochBase.toFixed(1)}s raw=${rawPos.toFixed(1)}s`);
            }
            this.nativePos = Math.max(0, rawPos - (this.posEpochBase || 0));
            const base = (this.relaySession?.baseSec || 0) - (this.hlsAnchor?.offsetSec || 0);
            if (this.seekState.kind === 'hls') this.setSeek({ position: base + this.nativePos });
            else if (this.seekState.kind === 'direct') this.setSeek({ position: this.nativePos });
            else if (this.seekState.kind === 'ts-bytes' && this.tsTotalBytes > 0 && this.relaySession) {
              const done = this.relaySession.rangeStart + this.relaySession.totalBytes;
              this.setSeek({ position: Math.min(100, (done / this.tsTotalBytes) * 100) });
            }
          }
        }
      });
    } catch (e) {
      this.LSync(`插件 init 失败: ${e instanceof Error ? e.message : e}`);
      throw e;
    }
    this.initedHwnd = hwnd;
    this.LSync(`插件 init 完成 用时${Date.now() - initT0}ms`);
    return this.addon;
  }
  async start(win: BrowserWindow, url: string, rect: PlayerRect, seekSec = 0): Promise<{ session: number }> {
    let target = String(url || '').trim();
    if (!target) throw new Error('播放地址为空');
    if (/^file:\/\//i.test(target)) {
      try { target = decodeURIComponent(new URL(target).pathname).replace(/^\/(?=[a-zA-Z]:)/, ''); } catch { /* keep as-is */ }
    }
    if (this.prewarmActive && this.prewarmActive !== target) {
      // Native indexer is single-current: playback of another
      // file supersedes the prewarm walk (token abort, no done
      // line). Requeue it for the next idle window instead of
      // stalling the queue on the safety timeout.
      this.prewarmQueue.unshift(this.prewarmActive);
      this.prewarmActive = '';
      if (this.prewarmTimer) { clearTimeout(this.prewarmTimer); this.prewarmTimer = null; }
    }
    this.win = win; this.rect = rect; this.url = target; this.started = false;
    this.nativePos = 0; this.tsTotalBytes = 0; this.paused = false; this.buffered = 0;
    this.endedFlag = false; this.errorMsg = ''; this.audioOnly = false; this.mediaInfo = null; this.posDisplayAtFirst = seekSec;
    this.hlsAnchor = null; this.posEpochBase = null; // posDisplayAtFirst=seekSec above (resume epoch guard)
    this.bindWindowMove(win);
    this.seekState = { ...NO_SEEK };
    // Bind kernel to live window in MAIN: closing the route window
    // destroys renderer before its unmount park/stop IPC can arrive,
    // leaving sound playing (user 2026-12-29). Main-side closed hook
    // stops native immediately regardless of renderer.
    if ((win as any).__playerBound !== this) { (win as any).__playerBound = this;
      win.once('closed', () => { if (this.win === win) { this.L('窗口关闭，主进程停内核'); this.stop(); } });
      win.webContents.once('destroyed', () => { if (this.win === win && this.url) { this.L('渲染进程销毁，主进程停内核'); this.stop(); } });
    }
    const startT0 = Date.now();
    this.clearOpenWatchdog();
    // describePathForLog keeps the extension + length; the old
    // 80-char slice cut long CJK filenames at the extension, hiding
    // what format was opening. Full path still goes to native.
    this.L(`load rect=${rect.x},${rect.y} ${rect.w}x${rect.h} → ${describePathForLog(target.replace(/live\/[^/]+\/[^/]+\//, 'live/***/***/'))}`);
    // TS sources throttle libavformat's HTTP stack to 17-52KB/s
    // (user live.log 4cca863: readKBps=17-28, fps 0-5, black) while
    // the same source pulls 250KB/s+ through Chromium (html5).
    // Route .ts through a local relay fed by Electron net (Chromium
    // network stack). m3u8 also relays: user log 16:35 1012_1.m3u8
    // direct via libavformat starved (readKBps 60-500, queues 0,
    // fps 1.5-15, apad=0) because this source throttles each
    // connection (~66KB/s measured) and libav HLS fetches segments
    // sequentially on one connection; the browser was smooth because it
    // downloads segments in parallel. HLS relay fetches 5 segments
    // in parallel and serves concatenated TS to the plugin.
    // Playlist/metafile (.m3u/.pls/.asx/.ram/.strm/...): resolve to
    // its first entry (local files are normally expanded to the
    // full playlist earlier; this covers network playlists and
    // stored-history entries). .m3u8 is HLS, handled below.
    const requestedTarget = target;
    target = await this.resolvePlaylistTarget(target);
    if (this.url !== requestedTarget) return { session: this.session }; // superseded
    this.url = target;
    // Local pre-flight: missing/empty/directory fails fast with a
    // clear UI error instead of entering the native kernel, where
    // a locked/incomplete download can sit in avformat_open_input
    // with no feedback. Stat is metadata only (no content read),
    // so it does not slow normal opens; size goes to the log so a
    // truncated download is visible in diagnostics.
    if (!isNetworkUrl(target)) {
      let st: { isFile: boolean; size: number } | null = null;
      try { const s = statSync(target); st = { isFile: s.isFile(), size: s.size }; } catch { st = null; }
      const fileErr = localFileError(st);
      this.L(`本地文件预检 size=${st ? st.size : -1} ext=${extOf(target) || 'none'} chars=${target.length}${fileErr ? ` 错误=${fileErr}` : ''}`);
      if (fileErr) {
        this.errorMsg = fileErr; this.started = false;
        try { this.addon?.hide(); } catch { /* ignore */ }
        this.emit();
        return { session: this.session };
      }
      // Kernel not loaded yet = first play: warm head+tail into
      // page cache while preload/ensure runs (see warmLocalFile).
      if (!this.addon && st) this.warmLocalFile(target, st.size);
    }
    let playTarget = target;
    let relayPromise: Promise<string> | null = null;
    // Local files: direct libav open (fastest start, no relay),
    // whatever the extension -- libav probes content.
    // Network ts/m3u8: relay. Other network video: direct + proxy.
    // Network URL with no/unknown extension: sniff Content-Type +
    // first bytes so extension-less HLS/TS still gets the relay;
    // anything else probes fine in libav directly.
    let relayKind: 'hls' | 'ts' | null = isHlsUrl(target) ? 'hls' : isTsUrl(target) ? 'ts' : null;
    if (!relayKind && isHttpUrl(target) && !isMediaPath(target)) {
      relayKind = await this.probeNetworkKind(target);
      if (relayKind) this.L(`无扩展名网络流探测为 ${relayKind}，走中继`);
      if (this.url !== target) return { session: this.session };
    }
    if (relayKind) {
      const kind = relayKind;
      // Prefetch the new channel BEFORE stopping the old one: the
      // old kernel keeps playing its ~8s of queued packets while
      // the relay pre-buffers (startRelay aborts the old upstream
      // first, so the source still sees one connection), then we
      // stop+load. Before this the old channel was stopped first
      // and the screen sat frozen/black for the whole prefetch +
      // probe (user: 换台有点慢, log load->started 2.7-3.8s TS,
      // 10.9s on a slow first byte).
      // Relay prefetch also overlaps the kernel DLL preload/ensure:
      // first live click used to serialize plugin load (~7s) + init
      // (~2s) BEFORE the relay even started (log 20:08:16-27).
      relayPromise = (async () => {
        // HLS resume: restart relay at the segment for seekSec
        // (native seek cannot work on the relay TS stream).
        if (kind === 'hls' && seekSec > 0) {
          try {
            const text = (await this.fetchBuffer(target)).toString('utf8');
            const win = parseHlsWindow(text, target);
            if (win) { const { seq, baseSec } = hlsSeekSeq(win, seekSec);
              this.L(`m3u8 续播 seek=${seekSec}s seq=${seq} base=${baseSec.toFixed(1)}s`);
              return this.startRelay(target, 'hls', { seq, baseSec }); }
          } catch { /* fall through to normal start */ }
        }
        return this.startRelay(target, kind);
      })().catch((e) => {
        this.L(`中继启动失败，回退直连: ${e instanceof Error ? e.message : e}`);
        return target;
      });
      if (kind === 'ts') void this.probeTsSeekable(target);
    } else {
      this.stopRelay();
      // Direct source (mp4/file/etc): native seekinfo decides.
      this.seekState = { seekable: false, duration: 0, position: 0, live: false, kind: 'direct' };
    }
    await this.awaitPreload();
    if (this.url !== target) return { session: this.session }; // superseded while waiting
    // Yield once so the relay upstream connect (macrotask) fires
    // before sync ensure() can block the loop on first kernel load;
    // prefetch then overlaps plugin load instead of starting after.
    if (relayPromise && !this.addon) await new Promise((r) => setImmediate(r));
    const ensureT0 = Date.now();
    // Hidden until "started": the native picture is an owned popup
    // ABOVE the renderer, so showing it at load covers the
    // 正在打开 loading UI (and any error box) with a black
    // rectangle for the whole open -- user 2026-12-30 打不开.
    // The started callback shows it (audio-only keeps it hidden).
    const addon = this.ensure(win, true);
    const ensureMs = Date.now() - ensureT0;
    addon.rect(rect.x, rect.y, rect.w, rect.h);
    this.lastRect = `${rect.x},${rect.y},${rect.w},${rect.h}`;
    addon.mute(false);
    const relayWaitT0 = Date.now();
    if (relayPromise) playTarget = await relayPromise;
    this.L(`分段耗时 ensure=${ensureMs}ms relayWait=${Date.now() - relayWaitT0}ms loadCallAt=${Date.now() - startT0}ms`);
    if (this.url !== target) return { session: this.session }; // superseded while relay started
    // No addon.stop() here: jsLoad itself mutes, bumps generation
    // and async-stops the old player on its loader thread. The
    // extra stop() hid the window (black flash) and queued a
    // second stop ahead of the load on every switch.
    this.profile = 'ijkplayer' + (relayKind === 'hls' ? '-hls' : '');
    const proxy = isHttpUrl(target) && !relayPromise ? proxyFor(target) : '';
    this.L(`内核=ijkplayer profile=${this.profile} seek=${seekSec} proxy=${proxy ? 'system' : 'direct'}`);
    this.cancelWarm(); // native open owns the disk from here
    // cacheDir: fragment-index cache (fragmented-no-mfra exact
    // duration/seek map on second open) lives in the data dir.
    addon.load(playTarget, this.profile, relayPromise ? 0 : seekSec, proxy, false, userDataDir()); // native thread; returns immediately
    this.armOpenWatchdog(target);
    this.emit();
    return { session: this.session };
  }

  // Fetch at most maxBytes of a URL head (Range request, abort
  // past the cap so a server ignoring Range cannot stream a whole
  // movie into memory). Used for playlist + stream sniffing.
  private fetchHead(target: string, maxBytes: number, timeoutMs: number):
      Promise<{ buf: Buffer; contentType: string }> {
    return new Promise((resolve) => {
      const parts: Buffer[] = []; let total = 0; let contentType = ''; let done = false;
      let up: { abort: () => void } | null = null;
      const finish = () => { if (!done) { done = true; resolve({ buf: Buffer.concat(parts), contentType }); } };
      up = this.upstream(target, (d) => {
        parts.push(d); total += d.length;
        if (total >= maxBytes) { try { up?.abort(); } catch { /* ignore */ } finish(); }
      }, finish, {
        headers: { Range: `bytes=0-${maxBytes - 1}` },
        onResponse: (_st, hdrs) => { contentType = String(hdrs['content-type'] || ''); },
      });
      setTimeout(() => { try { up?.abort(); } catch { /* ignore */ } finish(); }, timeoutMs);
    });
  }
  private async probeNetworkKind(target: string): Promise<'hls' | 'ts' | null> {
    try {
      const { buf, contentType } = await this.fetchHead(target, 8192, 2500);
      return sniffStreamKind(contentType, buf);
    } catch { return null; }
  }
  private async resolvePlaylistTarget(target: string, depth = 0): Promise<string> {
    if (depth > 3 || !isPlaylistPath(target)) return target;
    try {
      let text = '';
      if (isHttpUrl(target)) {
        text = (await this.fetchHead(target, 512 * 1024, 8000)).buf.toString('utf8');
      } else if (!isNetworkUrl(target) && existsSync(target)) {
        text = readFileSync(target, 'utf8');
      } else return target;
      const entries = parsePlaylistEntries(text, extOf(target));
      if (!entries.length) return target;
      const first = entries[0];
      const resolved = isNetworkUrl(first) || isAbsolute(first) ? first
        : isHttpUrl(target) ? new URL(first, target).href
        : join(target.replace(/[\\/][^\\/]*$/, ''), first);
      this.L(`播放列表 ${extOf(target)} 解析到条目: ${describePathForLog(resolved)}`);
      return this.resolvePlaylistTarget(resolved, depth + 1);
    } catch (e) {
      this.L(`播放列表解析失败，按原地址尝试: ${e instanceof Error ? e.message : e}`);
      return target;
    }
  }
  private ensureRelayServer(): Promise<number> {
    if (this.relayServer && this.relayPort > 0) return Promise.resolve(this.relayPort);
    return new Promise((resolve, reject) => {
      const srv = createServer((req, res) => this.serveRelay(req.url || '', res));
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        this.relayPort = addr && typeof addr === 'object' ? addr.port : 0;
        this.relayServer = srv;
        resolve(this.relayPort);
      });
    });
  }
  private async startRelay(source: string, kind: 'ts' | 'hls' = 'ts', seek?: { seq?: number; baseSec?: number; rangeStart?: number }): Promise<string> {
    const port = await this.ensureRelayServer();
    // No fixed source-release sleep: old upstream is aborted below and
    // prefetch overlaps native stop/open. The 300ms sleep was pure
    // added switch latency; per-account limit only bit with parallel
    // racing/double upstream, which single-flight connId prevents.
    this.closeRelaySession();
    this.relaySeq += 1;
    this.relayFailCount = 0;
    this.relaySource = source;
    this.relayToken = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();
    const session: RelaySession = {
      seq: this.relaySeq, source, kind, chunks: [], bufferedBytes: 0, sink: null, sinkEnd: null, vodEnded: false, endList: false,
      totalBytes: 0, lastGrowth: now, lastCheck: now, lastBytes: 0,
      connId: 0, stallReconnects: 0, paused: false, closed: false,
      attached: false, up: null, watchdog: null,
      seekSeq: seek?.seq, baseSec: seek?.baseSec || 0, rangeStart: seek?.rangeStart || 0,
    };
    this.relaySession = session;
    this.hlsAnchor = null; this.posEpochBase = null; this.posDisplayAtFirst = session.baseSec;
    if (kind === 'hls') {
      this.L('m3u8 中继已启动（分片 Range 并行、首分片流式喂插件）');
      void this.hlsPump(session);
      // Native open timed out (-138 x3, ~12s) opening the relay
      // before any segment arrived (user log 18:32). Wait only for
      // first bytes (64KB / 1.8s cap): waiting 128KB took 1.8-3.7s
      // per m3u8 switch (log 20:09-20:10, user: exo/ijk 换台慢)
      // while the native 256KB probe keeps reading the live relay
      // stream anyway -- prebuffer wait and probe were serialized
      // copies of the same bytes. Range-parallel parts now deliver
      // first bytes fast.
      const t0 = Date.now();
      // cap 900ms/32KB: log m3u8 prebuffer burned full 1800ms at 0KB repeatedly; native open waits on relay socket anyway
      while (!session.closed && session.bufferedBytes < 32 * 1024 && Date.now() - t0 < 900) await new Promise((r) => setTimeout(r, 10));
      this.L(`m3u8 预缓冲 ${Math.round(session.bufferedBytes / 1024)}KB 用时${Date.now() - t0}ms`);
    } else {
      this.L('TS 中继已启动（Chromium 网络栈单连接预拉流喂插件）');
      this.relayConnect(session); // prefetch NOW, buffer until native attaches
      // Wait only for first bytes (32KB / 700ms cap): log 20:10
      // every TS switch burned the full 1.2s cap at 0KB then data
      // arrived during native open anyway (预缓冲命中 605-833KB).
      // Native probe overlaps the stream; old channel keeps
      // playing its queue during this short wait.
      const t0 = Date.now();
      // cap 300ms: every TS switch burned full 700ms at 0KB (log 07:51-08:24), data arrived during native open regardless
      while (!session.closed && session.bufferedBytes < 32 * 1024 && Date.now() - t0 < 300) await new Promise((r) => setTimeout(r, 10));
      this.L(`TS 预缓冲 ${Math.round(session.bufferedBytes / 1024)}KB 用时${Date.now() - t0}ms`);
    }
    session.watchdog = setInterval(() => this.relayWatchdog(session), 1000);
    return `http://127.0.0.1:${port}/ts/${this.relayToken}.ts`;
  }
  private closeRelaySession(): void {
    const s = this.relaySession; this.relaySession = null;
    if (!s) return;
    s.closed = true; s.sink = null; s.chunks = []; s.bufferedBytes = 0;
    if (s.watchdog) { clearInterval(s.watchdog); s.watchdog = null; }
    try { s.up?.abort(); } catch { /* ignore */ }
    s.up = null;
    // Abort in-flight HLS part downloads too: they kept competing
    // for the throttled source after a channel switch.
    this.stopRelayUpstreams();
  }
  private stopRelayUpstreams(): void {
    const aborts = this.relayAborts; this.relayAborts = [];
    for (const a of aborts) { try { a(); } catch { /* ignore */ } }
  }
  private stopRelay(): void {
    this.relaySeq += 1;
    this.relayToken = ''; this.relaySource = '';
    this.closeRelaySession();
    this.stopRelayUpstreams();
  }
  // Single upstream connection for a session; data goes to the sink
  // (native response) when attached, else into the prefetch buffer
  // (cap 8MB, then pause upstream). Reconnects splice at a TS sync
  // byte so the decoder resyncs cleanly.
  private relayConnect(s: RelaySession): void {
    if (s.closed || s.seq !== this.relaySeq) return;
    const id = ++s.connId; s.paused = false;
    let aligned = s.totalBytes === 0;
    let pending = Buffer.alloc(0);
    const deliver = (d: Buffer) => this.relayDeliver(s, d);
    s.up = this.upstream(s.source, (d) => {
      if (s.closed || s.seq !== this.relaySeq || id !== s.connId) return;
      if (aligned) { deliver(d); return; }
      pending = Buffer.concat([pending, d]);
      for (let i = 0; i + 376 < pending.length; i++) {
        if (pending[i] === 0x47 && pending[i + 188] === 0x47 && pending[i + 376] === 0x47) {
          aligned = true; deliver(pending.subarray(i)); pending = Buffer.alloc(0); return;
        }
      }
      if (pending.length > 64 * 1024) { aligned = true; deliver(pending); pending = Buffer.alloc(0); }
    }, () => {
      // Single-flight: watchdog abort also fires this onEnd; only the
      // current connection may schedule a reconnect, else two
      // upstreams race and hit the source per-account limit (0KB).
      if (s.closed || s.seq !== this.relaySeq || id !== s.connId) return;
      s.connId += 1; s.up = null;
      if (s.totalBytes === 0) { this.relayZeroByte(s.seq); setTimeout(() => this.relayConnect(s), 400); return; }
      if (this.tsTotalBytes > 0 && s.rangeStart + s.totalBytes >= this.tsTotalBytes - 188) {
        s.vodEnded = true; this.L('TS 文件中继交付完成，EOF'); s.sinkEnd?.(); return;
      }
      this.L('TS 中继上游结束，内部重连（插件不断流）');
      setTimeout(() => this.relayConnect(s), 300); // brief release wait
    }, s.rangeStart > 0 ? { headers: { Range: `bytes=${s.rangeStart}-` } } : undefined);
  }
  private relayDeliver(s: RelaySession, d: Buffer): void {
    s.totalBytes += d.length; s.lastGrowth = Date.now(); s.stallReconnects = 0;
    if (s.sink) { s.sink(d); return; }
    s.chunks.push(d); s.bufferedBytes += d.length;
    // Deep stock like browser MSE (90-120s): absorb burst/throttle variance.
    if (!s.paused && s.bufferedBytes > 32 * 1024 * 1024) { s.paused = true; s.up?.pause(); }
  }
  private fetchBuffer(url: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const parts: Buffer[] = []; let done = false;
      const up = this.upstream(url, (d) => parts.push(d), () => {
        if (done) return; done = true;
        const buf = Buffer.concat(parts);
        if (buf.length === 0) reject(new Error('empty')); else resolve(buf);
      });
      setTimeout(() => { if (!done) { done = true; try { up.abort(); } catch { /* ignore */ } reject(new Error('timeout')); } }, 12000);
    });
  }
  // HLS relay: poll playlist, download up to 5 segments in parallel
  // (source throttles per connection), deliver in sequence order as
  // one continuous TS stream. Start 3 segments behind live edge.
  private async hlsPump(s: RelaySession): Promise<void> {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let nextSeq = -1;
    type Part = { chunks: Buffer[]; done: boolean; bytes: number };
    type Seg = { chunks: Buffer[]; done: boolean; failed: boolean; waiters: Array<() => void>;
      parts: Map<number, Part>; nextPart: number; totalParts: number; bytes: number };
    const inflight = new Map<number, Seg>();
    const segUrl = new Map<number, string>();
    let fails = 0;
    // Range-split segment download: this source throttles EACH
    // connection (~100KB/s) and a segment is ~5.5MB, so in-order
    // delivery was capped by the head segment's single connection
    // (~300KB/s delivered vs ~1100KB/s bitrate: ijk m3u8 fps 3-10,
    // vq/aq=0, log 20:09). Splitting each segment into 512KB Range
    // parts fetched in parallel (global cap 16 connections) lifts
    // head-segment throughput past bitrate. Parts emit strictly in
    // order; if the server ignores Range (200), fall back to the
    // old single-connection stream for the whole session.
    // 256KB parts + 24 connections: website CDNs throttle per
    // connection, smaller parts finish sooner and head priority
    // (PartScheduler) keeps the playing segment ahead of prefetch.
    const PART_BYTES = 256 * 1024;
    let rangeMode: 'unknown' | 'on' | 'off' = 'unknown';
    const scheduler = new PartScheduler(24);
    const acquirePart = (seq: number, idx: number, run: () => void) => scheduler.acquire(seq, idx, run);
    const releasePart = () => scheduler.release();
    const launch = (q: number) => {
      const url = segUrl.get(q)!;
      const seg: Seg = { chunks: [], done: false, failed: false, waiters: [],
        parts: new Map(), nextPart: 0, totalParts: -1, bytes: 0 };
      inflight.set(q, seg);
      const wake = () => { const w = seg.waiters; seg.waiters = []; for (const f of w) f(); };
      const emitReady = () => {
        for (;;) {
          const part = seg.parts.get(seg.nextPart);
          if (!part) break;
          while (part.chunks.length) seg.chunks.push(part.chunks.shift()!);
          if (!part.done) break;
          seg.parts.delete(seg.nextPart);
          seg.nextPart += 1;
        }
        if (seg.totalParts > 0 && seg.nextPart >= seg.totalParts && !seg.done) {
          seg.done = true; seg.failed = seg.bytes === 0;
        }
        wake();
      };
      const downloadPart = (idx: number, retry: boolean) => {
        if (s.closed || s.seq !== this.relaySeq) return;
        acquirePart(q, idx, () => {
          if (s.closed || s.seq !== this.relaySeq) { releasePart(); return; }
          const part: Part = { chunks: [], done: false, bytes: 0 };
          seg.parts.set(idx, part);
          let status = 0; let finished = false;
          const finish = () => {
            if (finished) return; finished = true;
            releasePart();
            if (part.bytes === 0 && retry && !s.closed && s.seq === this.relaySeq) { downloadPart(idx, false); return; }
            part.done = true;
            // Range ignored and this was part 0 streaming the whole
            // segment: it is the only part.
            if (status === 200 && seg.totalParts < 0) seg.totalParts = 1;
            if (status === 206 && seg.totalParts < 0) {
              // No total in Content-Range: full part means more may
              // follow, short part is the last one.
              if (part.bytes >= PART_BYTES) downloadPart(idx + 1, true);
              else seg.totalParts = idx + 1;
            }
            if (status === 0 && seg.totalParts < 0) seg.totalParts = idx + 1; // failed: end segment
            emitReady();
          };
          const headers = rangeMode === 'off' ? undefined
            : { Range: `bytes=${idx * PART_BYTES}-${(idx + 1) * PART_BYTES - 1}` };
          const up = this.upstream(url, (d) => {
            part.bytes += d.length; seg.bytes += d.length;
            part.chunks.push(d); emitReady();
          }, finish, {
            headers,
            onResponse: (st, hdrs) => {
              status = st;
              if (st === 206) {
                if (rangeMode === 'unknown') { rangeMode = 'on'; this.L('m3u8 分片 Range 并行下载（256KB/块，上限24连接，队头优先）'); }
                const cr = String(hdrs['content-range'] || '');
                const m = cr.match(/\/(\d+)\s*$/);
                if (m && seg.totalParts < 0) {
                  seg.totalParts = Math.max(1, Math.ceil(Number(m[1]) / PART_BYTES));
                  for (let i = 1; i < seg.totalParts; i++) downloadPart(i, true);
                }
              } else if (st === 200 && headers) {
                if (rangeMode === 'unknown') { rangeMode = 'off'; this.L('m3u8 源不支持 Range，回退单连接分片下载'); }
                if (idx > 0) { try { up.abort(); } catch { /* ignore */ } }
              }
            },
          });
          setTimeout(() => { if (!finished) { try { up.abort(); } catch { /* ignore */ } finish(); } }, 30000);
        });
      };
      downloadPart(0, true);
    };
    let knownEdge = -1;
    const launchPrefetch = () => {
      const ahead = hlsPrefetchAhead(s.bufferedBytes);
      for (let q = nextSeq; q <= Math.min(knownEdge, nextSeq + ahead); q++) {
        if (!inflight.has(q) && segUrl.has(q)) launch(q);
      }
    };
    while (!s.closed && s.seq === this.relaySeq) {
      try {
        // Deliver an already-launched head segment BEFORE refetching
        // the playlist: the old loop fetched the playlist first on
        // every segment, so downloaded segments sat undelivered for
        // the whole fetch on slow sites (browser players poll independently).
        if (hlsDeliveryAction(nextSeq, inflight) === 'deliver') {
          launchPrefetch();
          const head = inflight.get(nextSeq)!;
          while (!s.closed && s.seq === this.relaySeq) {
            while (head.chunks.length) this.relayDeliver(s, head.chunks.shift()!);
            if (head.done) break;
            await new Promise<void>((r) => { head.waiters.push(r); setTimeout(r, 500); });
          }
          inflight.delete(nextSeq); segUrl.delete(nextSeq);
          if (s.closed || s.seq !== this.relaySeq) return;
          if (head.failed) this.L(`m3u8 分片 ${nextSeq} 下载失败，跳过`);
          nextSeq += 1;
          if (s.endList && nextSeq > knownEdge) { s.vodEnded = true; s.sinkEnd?.(); return; }
          continue;
        }
        if (nextSeq > knownEdge && knownEdge >= 0) {
          // VOD (ENDLIST) fully delivered: EOF the relay so native
          // ends instead of waiting for segments that never come.
          if (s.vodEnded) return;
          await sleep(700); // live edge wait
        }
        const text = (await this.fetchBuffer(s.source)).toString('utf8');
        const lines = text.split(/\r?\n/);
        if (text.includes('#EXT-X-STREAM-INF')) {
          let best = ''; let bestBw = -1;
          for (let i = 0; i < lines.length; i++) {
            const m = lines[i].match(/BANDWIDTH=(\d+)/);
            if (lines[i].startsWith('#EXT-X-STREAM-INF') && lines[i + 1] && !lines[i + 1].startsWith('#')) {
              const bw = m ? Number(m[1]) : 0;
              if (bw > bestBw) { bestBw = bw; best = lines[i + 1].trim(); }
            }
          }
          if (!best) throw new Error('no variant');
          s.source = new URL(best, s.source).href;
          continue;
        }
        const win = parseHlsWindow(text, s.source);
        if (!win) throw new Error('no segments');
        if (win.endList) s.endList = true;
        const mediaSeq = win.mediaSeq; const segs = win.urls;
        fails = 0;
        const edge = mediaSeq + segs.length - 1;
        if (nextSeq < 0) {
          // Seek restart lands on the requested segment; ENDLIST
          // (VOD/website video) starts at the beginning so progress
          // starts at 0; live DVR joins near the live edge. Always
          // joining at edge-2 started VOD near its end (bar jumped).
          nextSeq = hlsStartSeq(win, s.seekSeq);
          s.baseSec = hlsSeqBaseSec(win, nextSeq);
          this.posDisplayAtFirst = s.baseSec;
        }
        this.hlsAnchor = slideWindowAnchor(this.hlsAnchor, win);
        if (this.relaySession === s) {
          const pos = s.baseSec + this.nativePos - this.hlsAnchor.offsetSec;
          this.seekState = {
            seekable: win.seekable, duration: win.windowDur,
            position: Math.max(0, Math.min(win.windowDur, pos)), live: !win.endList, kind: 'hls',
          };
          this.emit();
        }
        if (nextSeq < mediaSeq) nextSeq = mediaSeq;
        knownEdge = edge;
        for (let i = 0; i < segs.length; i++) segUrl.set(mediaSeq + i, segs[i]);
        // Parallel prefetch ahead (depth by stock); head segment
        // streams chunk-by-chunk and its parts preempt queued
        // prefetch parts in the scheduler.
        launchPrefetch();
      } catch (e) {
        if (s.closed || s.seq !== this.relaySeq) return;
        fails += 1;
        this.L(`m3u8 中继拉取失败（第${fails}次）: ${e instanceof Error ? e.message : e}`);
        if (fails >= 3 && s.totalBytes === 0) { this.relayZeroByte(s.seq); }
        await sleep(1000);
      }
    }
  }
  private relayWatchdog(s: RelaySession): void {
    if (s.closed || s.seq !== this.relaySeq) return;
    const now = Date.now();
    if (now - s.lastCheck >= 5000) {
      this.L(`TS 中继速度 ${Math.round((s.totalBytes - s.lastBytes) / (now - s.lastCheck))}KB/s 累计${Math.round(s.totalBytes / 1024)}KB 预缓冲${Math.round(s.bufferedBytes / 1024)}KB`);
      s.lastBytes = s.totalBytes; s.lastCheck = now;
    }
    // Not a stall while we paused upstream for backpressure/prefetch cap.
    if (s.paused) s.lastGrowth = now;
    // 15s, not 5s: these TS sources burst ~30s of content then pause
    // >5s on the SAME connection (curl capture: continuous, no PTS
    // jumps). Reconnecting at 5s splices live-edge content ~20-37s
    // back, and each splice's A/V jump difference became permanent
    // desync (user log 09:19:05/09:19:15 reconnects, epoch
    // 11.150->11.416 after splice). Native queues hold ~8s; a real
    // stall still recovers, just without splicing healthy pauses.
    if (s.kind === 'ts' && now - s.lastGrowth > 15000 && s.stallReconnects < 10) {
      s.stallReconnects += 1; s.lastGrowth = now;
      this.L(`TS 中继卡速15s无数据，内部重连（第${s.stallReconnects}次）`);
      s.connId += 1; // invalidate aborted connection's onEnd
      try { s.up?.abort(); } catch { /* ignore */ }
      s.up = null;
      setTimeout(() => this.relayConnect(s), 300);
    }
  }
  // One upstream connection via Electron net (Chromium stack, same
  // path the browser pulls fast through). onData receives Buffers.
  private upstream(source: string, onData: (d: Buffer) => void, onEnd: () => void,
    opts?: { headers?: Record<string, string>; onResponse?: (status: number, headers: Record<string, string | string[]>) => void },
  ): { abort: () => void; pause: () => void; resume: () => void } {
    let referer = '';
    try { referer = new URL(source).origin + '/'; } catch { /* ignore */ }
    const req = net.request({ url: source, redirect: 'follow' });
    req.setHeader('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
    if (referer) req.setHeader('Referer', referer);
    req.setHeader('Accept', '*/*');
    req.setHeader('Connection', 'keep-alive');
    req.setHeader('Icy-MetaData', '0');
    if (opts?.headers) for (const [k, v] of Object.entries(opts.headers)) req.setHeader(k, v);
    let ended = false;
    let respRef: PausableIncomingMessage | null = null;
    const end = () => { if (!ended) { ended = true; onEnd(); } };
    req.on('response', (resp) => {
      respRef = resp;
      try { opts?.onResponse?.(resp.statusCode, resp.headers as Record<string, string | string[]>); } catch { /* ignore */ }
      if (resp.statusCode >= 400) { end(); return; }
      resp.on('data', (d: Buffer) => onData(d));
      resp.on('end', end);
      resp.on('error', end);
    });
    req.on('error', end);
    req.end();
    const abort = () => { try { req.abort(); } catch { /* ignore */ } };
    this.relayAborts.push(abort);
    const prune = () => { const i = this.relayAborts.indexOf(abort); if (i >= 0) this.relayAborts.splice(i, 1); };
    req.on('close', prune);
    return { abort, pause: () => { try { respRef?.pause?.(); } catch { /* ignore */ } },
      resume: () => { try { respRef?.resume?.(); } catch { /* ignore */ } } };
  }
  private serveRelay(reqUrl: string, res: ServerResponse): void {
    const session = this.relaySession;
    if (!this.relayToken || !reqUrl.includes(`/ts/${this.relayToken}.ts`) || !session || session.closed) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' });
    session.attached = true;
    // Backpressure: pause upstream only on real local backlog (>4MB).
    // Pausing on write()===false (16KB highWaterMark) stalls upstream
    // constantly and the watchdog mistook our own pause for a source
    // stall (live.log 76d40714: fps28-29 drops0, then reconnect x3).
    const writeOut = (d: Buffer) => {
      if (res.destroyed) return;
      res.write(d);
      if (!session.paused && res.writableLength > 16 * 1024 * 1024) { session.paused = true; session.up?.pause(); }
    };
    res.on('drain', () => {
      if (session.paused && res.writableLength < 4 * 1024 * 1024) {
        session.paused = false; session.lastGrowth = Date.now(); session.up?.resume();
      }
    });
    // Flush prefetch buffer at localhost speed: native probe/open
    // completes immediately instead of waiting on source throughput.
    const buffered = session.chunks; session.chunks = [];
    const bufferedBytes = session.bufferedBytes; session.bufferedBytes = 0;
    session.sink = writeOut;
    session.sinkEnd = () => { try { res.end(); } catch { /* ignore */ } };
    for (const c of buffered) writeOut(c);
    if (bufferedBytes > 0) this.L(`TS 中继预缓冲命中 ${Math.round(bufferedBytes / 1024)}KB，起播不等源速`);
    if (session.paused && res.writableLength <= 16 * 1024 * 1024) {
      session.paused = false; session.up?.resume();
    }
    // Native may close + reopen (open retry): keep upstream buffering
    // for the next attach instead of aborting (reconnect = 0KB risk).
    // Channel switch/stop closes the session explicitly.
    res.on('close', () => { if (session.sink === writeOut) { session.sink = null; session.sinkEnd = null; } });
  }
  private relayZeroByte(seq: number): void {
    this.relayFailCount += 1;
    this.L(`TS 中继上游无数据（第${this.relayFailCount}次）`);
    // Only fall back once native actually attached; during prefetch
    // the controller is about to load the relay URL itself.
    if (this.relayFailCount >= 3 && seq === this.relaySeq && this.relaySession?.attached && this.url && this.addon) {
      this.L('TS 中继连续失败，回退直连');
      const target = this.url;
      this.stopRelay();
      try { this.addon.load(target, this.profile); } catch { /* ignore */ }
    }
  }
  // File-like TS probe (background, never delays switch): 206 +
  // finite total = byte-seekable; live TS answers 200/chunked.
  private async probeTsSeekable(target: string): Promise<void> {
    try {
      const total = await new Promise<number | null>((resolve) => {
        const req = net.request({ url: target, redirect: 'follow' });
        req.setHeader('Range', 'bytes=0-0');
        req.setHeader('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
        let done = false;
        const fin = (v: number | null) => { if (!done) { done = true; try { req.abort(); } catch { /* ignore */ } resolve(v); } };
        req.on('response', (resp) => fin(tsRangeTotal(resp.statusCode, String(resp.headers['content-range'] || ''))));
        req.on('error', () => fin(null));
        setTimeout(() => fin(null), 4000);
        req.end();
      });
      if (total && this.url === target) {
        this.tsTotalBytes = total;
        this.L(`TS 源可拖拽（Range 文件型 total=${Math.round(total / 1024 / 1024)}MB）`);
        this.setSeek({ seekable: true, duration: 100, position: 0, live: false, kind: 'ts-bytes' });
      }
    } catch { /* not seekable */ }
  }
  // Draggable progress (both profiles): HLS DVR restarts the relay
  // at the target segment, file TS restarts at a byte offset,
  // direct sources use native seek. Pure live returns false.
  async seek(targetSec: number): Promise<{ ok: boolean }> {
    const st = this.seekState;
    if (!st.seekable || !this.url || !this.addon) { this.L(`seek 拒绝：源不可拖拽 kind=${st.kind}`); return { ok: false }; }
    const profile = this.profile;
    this.paused = false; this.endedFlag = false;
    this.started = false; this.nativePos = 0; this.posEpochBase = null; this.posDisplayAtFirst = targetSec;
    if (st.kind === 'hls') {
      const text = (await this.fetchBuffer(this.url)).toString('utf8');
      let win: HlsWindow | null = parseHlsWindow(text, this.url);
      if (!win) { // master playlist: resolve variant like the pump
        const lines = text.split(/\r?\n/); let best = ''; let bw = -1;
        for (let i = 0; i < lines.length; i++) {
          const m = lines[i].match(/BANDWIDTH=(\d+)/);
          if (lines[i].startsWith('#EXT-X-STREAM-INF') && lines[i + 1] && !lines[i + 1].startsWith('#')) {
            const b = m ? Number(m[1]) : 0; if (b > bw) { bw = b; best = lines[i + 1].trim(); }
          }
        }
        if (best) win = parseHlsWindow((await this.fetchBuffer(new URL(best, this.url).href)).toString('utf8'), new URL(best, this.url).href);
      }
      if (!win) return { ok: false };
      const { seq, baseSec } = hlsSeekSeq(win, targetSec);
      this.L(`seek hls target=${targetSec.toFixed(1)}s seq=${seq} base=${baseSec.toFixed(1)}s window=${win.windowDur.toFixed(1)}s`);
      const relayUrl = await this.startRelay(this.url, 'hls', { seq, baseSec });
      this.addon.mute(false);
      this.addon.load(relayUrl, profile, 0, '', !this.modalGate.isOpen); this.armOpenWatchdog(this.url);
      this.setSeek({ position: baseSec, duration: win.windowDur });
      return { ok: true };
    }
    if (st.kind === 'ts-bytes' && this.tsTotalBytes > 0) {
      const frac = Math.max(0, Math.min(0.999, targetSec / 100));
      const rangeStart = Math.floor(frac * this.tsTotalBytes);
      this.L(`seek ts-bytes target=${targetSec.toFixed(1)}% byte=${rangeStart}/${this.tsTotalBytes}`);
      const relayUrl = await this.startRelay(this.url, 'ts', { rangeStart });
      this.addon.mute(false);
      this.addon.load(relayUrl, profile, 0, '', !this.modalGate.isOpen); this.armOpenWatchdog(this.url);
      this.setSeek({ position: targetSec });
      return { ok: true };
    }
    if (st.kind === 'direct') {
      this.L(`seek direct target=${targetSec.toFixed(1)}s`);
      const ok = this.addon.seek ? this.addon.seek(targetSec) : false;
      if (ok) { this.armOpenWatchdog(this.url); this.setSeek({ position: targetSec }); }
      return { ok };
    }
    return { ok: false };
  }
  async prewarm(win: BrowserWindow, rect: PlayerRect): Promise<void> {
    // Prewarm raced start() in user log: init(hidden) ran AFTER load,
    // re-creating tsfn/window mid-play. Never prewarm over playback.
    if (this.addon && this.url) return;
    this.win = win; this.rect = rect; this.bindWindowMove(win);
    await this.awaitPreload();
    if (this.addon && this.url) return;
    this.ensure(win, true);
    this.L('预热完成（隐藏待命，程序内）');
    this.pumpPrewarm();
  }
  park(): void {
    this.clearOpenWatchdog();
    this.cancelWarm();
    this.modalGate.reset(); // stop hides the picture itself; no modal restore owed
    // Stop threads synchronously (mute+interrupt+join+WASAPI reset in
    // native), keep addon/window for reuse. No sound can remain.
    this.stopRelay();
    try { this.addon?.mute(true); this.addon?.stop(); } catch { /* ignore */ }
    this.url = ''; this.started = false; this.paused = false; this.buffered = 0; this.mediaInfo = null; this.seekState = { ...NO_SEEK }; this.emit();
    this.L('停播待命（线程已停、已静音清缓冲）');
    this.pumpPrewarm();
  }
  setMuted(muted: boolean): void { try { this.addon?.mute(muted); } catch { /* ignore */ } }
  setVolume(v: number): void { try { this.addon?.volume?.(Math.max(0, Math.min(1, v))); } catch { /* ignore */ } }
  setPaused(paused: boolean): void {
    // Pause before "started" (still opening) must not latch: the
    // user log shows pause acked with no player thread, then the
    // state said paused while nothing had ever played. Ignore it;
    // loading UI stays truthful and playback starts unpaused.
    if (!this.started) { this.L('暂停忽略（尚未开始播放，正在打开）'); return; }
    this.paused = paused;
    try { this.addon?.pause?.(paused); } catch { /* ignore */ }
    if (paused) {
      // Sync the display position to the actual frozen point
      // now: seekState.position only refreshes on perf lines
      // (2s cadence), so pausing between perfs left the UI at a
      // stale position and the next perf made it jump forward
      // while paused (CI 53134589051 pause 0.467->1.467).
      // Native pause() returns only after render+audio ack the
      // freeze, and position() is refreshed every 100ms from
      // lastRenderPts, so this is the true freeze point.
      try {
        const p = this.addon?.position?.();
        if (p && this.seekState.kind === 'direct' && p.position >= 0) {
          const pos = Math.max(0, p.position - (this.posEpochBase || 0));
          this.nativePos = pos;
          this.setSeek({ position: pos });
        }
      } catch { /* ignore */ }
      this.pumpPrewarm();
    }
    this.L(paused ? '暂停' : '继续播放'); this.emit();
  }
  setSpeed(x: number): void { try { this.addon?.speed?.(x); } catch { /* ignore */ } this.L(`倍速 ${x}`); }
  setAspect(mode: number): void { try { this.addon?.aspect?.(mode); } catch { /* ignore */ } }
  setSubtitle(text: string): void { try { this.addon?.subtitle?.(text); } catch { /* ignore */ } }
  // 截图: native encodes the last presented frame (video
  // resolution, subtitle burned in when showing) to PNG at
  // filePath. Synchronous on the main thread but only a frame
  // clone + one PNG encode; render/playback threads untouched,
  // picture never flashes. Returns size or a plain reason.
  screenshot(filePath: string): { ok: boolean; width: number; height: number; error: string } {
    if (!this.addon?.screenshot) return { ok: false, width: 0, height: 0, error: '内核未加载' };
    if (!this.url || !this.started) return { ok: false, width: 0, height: 0, error: '还没有画面，先播放视频' };
    if (this.audioOnly) return { ok: false, width: 0, height: 0, error: '纯音频没有画面可截' };
    try {
      const r = String(this.addon.screenshot(filePath) || '');
      const m = /^ok (\d+)x(\d+)$/.exec(r);
      if (m) { this.L(`截图已保存 ${filePath} ${m[1]}x${m[2]}`);
        return { ok: true, width: Number(m[1]), height: Number(m[2]), error: '' }; }
      const reasons: Record<string, string> = {
        'err no-frame': '还没有画面，先播放视频',
        'err hw-transfer': '硬解画面拷回失败',
        'err create-file': '保存路径无法创建文件',
        'err write': '写入截图文件失败',
      };
      const error = reasons[r] || `截图失败（${r || '无返回'}）`;
      this.L(`截图失败 ${r} -> ${filePath}`);
      return { ok: false, width: 0, height: 0, error };
    } catch (e) {
      return { ok: false, width: 0, height: 0, error: `截图失败（${e instanceof Error ? e.message : String(e)}）` };
    }
  }
  setRect(rect: PlayerRect): void {
    this.rect = rect;
    // Immediate (deduped): the 200ms throttle made fullscreen
    // restore-strip show/hide and window resize lag visibly.
    const key = `${rect.x},${rect.y},${rect.w},${rect.h}`;
    if (key === this.lastRect) return;
    this.lastRect = key;
    try { this.addon?.rect(rect.x, rect.y, rect.w, rect.h); } catch { /* ignore */ }
  }
  stop(): void {
    this.clearOpenWatchdog();
    this.cancelWarm();
    this.modalGate.reset(); // stop hides the picture itself; no modal restore owed
    // Close live: synchronously stop native threads + hide window.
    this.stopRelay();
    try { this.addon?.mute(true); this.addon?.stop(); } catch { /* ignore */ }
    this.url = ''; this.started = false; this.paused = false; this.buffered = 0; this.mediaInfo = null; this.seekState = { ...NO_SEEK }; this.emit();
    this.L('停止播放（内核线程已同步停止）');
  }
  dispose(): void {
    this.clearOpenWatchdog();
    this.cancelWarm();
    this.modalGate.reset(); // stop hides the picture itself; no modal restore owed
    // App quit: native dispose joins all threads, releases WASAPI,
    // destroys child window. Kernel is in-process, so nothing can
    // survive the app still playing sound.
    this.stopRelay();
    try { this.addon?.mute(true); this.addon?.dispose(); } catch { /* ignore */ }
    this.addon = null; this.initedHwnd = 0; this.url = '';
    this.L('退出完成（内置内核线程/WASAPI/窗口已释放）');
    if (this.liveTimer) { clearTimeout(this.liveTimer); this.liveTimer = null; }
    if (this.liveQueue.length) { try { mkdirSync(logsDir(), { recursive: true }); appendFileSync(join(logsDir(), 'player.log'), this.liveQueue.splice(0).join('\n') + '\n'); } catch { /* ignore */ } }
  }
}
