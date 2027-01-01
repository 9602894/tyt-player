// tyt万能播放器 UI: Apple-style dark chrome (frosted translucent
// panels, rounded corners, hairlines, restrained blue accent,
// Apple TV / QuickTime restraint) over the proven layout: top
// bar, playlist panel, bottom controls. Style only -- no Apple
// trademark/logo/assets are used.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AUDIO_EXTS, MEDIA_EXTS, VIDEO_EXTS, displayName, isAudioPath, isHttpUrl, isNetworkUrl, prevIndex } from '../shared/media';
import { progressRatio, removeHistory, resumePosition, upsertHistory, type HistoryItem } from '../shared/history';
import { pruneFeedback } from '../shared/prune';
import { remarkOf, remarkTooltip, setRemark, type Remarks } from '../shared/remarks';
import { addToList, createList, deleteList, isChannelItem, itemChannelName, itemGroup,
  itemPath, listContainsItem, migratePlaylists, moveItem, renameList,
  resolveActiveId, setListItems, type NamedPlaylist, type PlaylistItem } from '../shared/playlists';
import { isSubscriptionUrl, subscriptionFeedback, upsertSubscriptionList,
  type ExpandResult, type SubscriptionImport } from '../shared/subscription';
import { searchMedia, type SearchHit } from '../shared/search';
import { PLAY_MODE_LABEL, cyclePlayMode, manualNext, nextOnEnded,
  sanitizePlayMode, type PlayMode } from '../shared/playMode';
import { cueAt, parseSrt, type Cue } from '../shared/srt';
import { FS_BAR_IDLE_MS, fsBarSeekable, restoreLastCandidate, wheelVolume } from '../shared/playerUx';
import { ASPECTS, SPEEDS, clampPos, formatTime, ratioOf } from '../shared/progress';
import appIconUrl from './assets/icon.png';

interface MediaInfo { format: string; videoCodec: string; width: number; height: number;
  audioCodec: string; sampleRate: number; channels: number }
interface PState { started: boolean; ended: boolean; error: string; url: string; audioOnly?: boolean; loading?: boolean;
  position: number; duration: number; seekable: boolean; live: boolean; buffered: number; paused: boolean;
  info?: MediaInfo | null }
interface Prefs { volume: number; muted: boolean; speed: number; aspect: number; subtitleOn: boolean;
  playlistOpen: boolean; playMode: PlayMode; autoplayLast: boolean }
const EMPTY_STATE: PState = { started: false, ended: false, error: '', url: '', position: 0,
  duration: 0, seekable: false, live: false, buffered: 0, paused: false, info: null };
// App icon (user 2026-12-30 20:28: 换一个好看的图标。不要绿色。
// 苹果化; picked candidate #2, dark graphite-glass squircle +
// glowing blue play triangle): same artwork everywhere --
// build/icon.ico (exe/installer/file associations),
// resources/icon.png (window/taskbar), and this asset for the
// top bar, empty state and About logo. Source + processing:
// build/icon-source.webp + scripts/make-icon.py.
function AppIcon(props: { size: number; className?: string }) {
  return <img className={props.className} src={appIconUrl} alt=""
    width={props.size} height={props.size} draggable={false} />;
}
function formatBytes(n: number): string {
  if (!(n > 0)) return '未知';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

// Custom popover dropdown (user 2026-12-30 19:12): the native
// <select> popup rendered white option text on a white list --
// unreadable -- and its open/close behaviour was the OS's, not
// ours. This is a macOS-style popover menu instead: click the
// button to open, it stays open while the mouse moves down into
// it (no hover-to-keep-alive), clicking anywhere else or Esc
// closes it, and choosing an item closes the whole menu. It
// lives inside the panel, so the native picture popup (stage
// rect only) never covers it, even while playing.
function PopSelect(props: { value: string; title?: string; className?: string;
  options: { value: string; label: string; title?: string }[];
  onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key); };
  }, [open]);
  const cur = props.options.find((o) => o.value === props.value);
  return (
    <div className={`pop-select ${props.className || ''}`} ref={ref}>
      <button type="button" className={`pop-select-btn${open ? ' open' : ''}`}
        title={props.title} aria-haspopup="listbox" aria-expanded={open}
        onClick={() => setOpen((o) => !o)}>
        <span className="pop-select-label">{cur?.label || ''}</span>
        <span className="pop-chevron">⌄</span>
      </button>
      {open && (
        <div className="pop-menu" role="listbox">
          {props.options.map((o) => (
            <button type="button" key={o.value} role="option"
              aria-selected={o.value === props.value}
              className={`pop-item${o.value === props.value ? ' selected' : ''}`}
              title={o.title || o.label}
              onClick={() => { props.onChange(o.value); setOpen(false); }}>
              <span className="pop-check">{o.value === props.value ? '✓' : ''}</span>
              <span className="pop-item-label">{o.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function App() {
  // 多播放列表: named lists, same video may be in many. The
  // panel shows the active list; `playlist` below is its items.
  const [playlists, setPlaylists] = useState<NamedPlaylist[]>(
    [{ id: 'default', name: '默认列表', items: [] }]);
  const [activeListId, setActiveListId] = useState('default');
  const playlist = useMemo(
    () => playlists.find((l) => l.id === activeListId)?.items || [],
    [playlists, activeListId]);
  const [listEdit, setListEdit] = useState<null | { mode: 'create' | 'rename'; id?: string }>(null);
  const [listNameText, setListNameText] = useState('');
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [prefs, setPrefs] = useState<Prefs>({ volume: 0.8, muted: false, speed: 1, aspect: 0, subtitleOn: true, playlistOpen: true, playMode: 'order', autoplayLast: true });
  const [current, setCurrent] = useState<string>('');
  // Channel name when playing from a subscription list: shown
  // instead of the address everywhere (title/history/search).
  const [currentName, setCurrentName] = useState('');
  const currentNameRef = useRef('');
  // 待播 (user 2027-01-01 18:43): on startup the last video is
  // restored PAUSED -- name/cover + remembered position shown,
  // nothing loaded, no picture/sound -- until the user presses
  // play, which loads it at the remembered position.
  const [pending, setPending] = useState<null |
    { path: string; name: string; position: number; duration: number }>(null);
  const pendingRef = useRef<typeof pending>(null);
  pendingRef.current = pending;
  const [st, setSt] = useState<PState>(EMPTY_STATE);
  const [displayPos, setDisplayPos] = useState(0);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [restoreVisible, setRestoreVisible] = useState(false);
  // Fullscreen progress bar + cursor (user 2027-01-01): moving
  // the mouse in fullscreen shows a translucent bottom progress
  // bar (draggable) and the cursor; both fade after idle so
  // they never block watching. The bar is a layout strip below
  // the stage (stage shrinks), never an overlay -- the native
  // picture popup sits above renderer DOM and would cover it.
  const [fsBarVisible, setFsBarVisible] = useState(false);
  const fsBarTimer = useRef<number | null>(null);
  const seekDragRef = useRef<number | null>(null);
  const [panelTab, setPanelTab] = useState<'list' | 'history'>('list');
  const [urlOpen, setUrlOpen] = useState(false);
  const [urlText, setUrlText] = useState('');
  const [about, setAbout] = useState<null | Record<string, string>>(null);
  const [proxyInfo, setProxyInfo] = useState('');
  const [cues, setCues] = useState<Cue[]>([]);
  const [subtitleName, setSubtitleName] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [seekDrag, setSeekDrag] = useState<number | null>(null);
  const [loadElapsed, setLoadElapsed] = useState(0);
  const [pruneMsg, setPruneMsg] = useState('');
  // 备注: per-path display names shown only in this program
  // (original file never renamed); no remark -> original name.
  const [remarks, setRemarks] = useState<Remarks>({});
  const [ctxMenu, setCtxMenu] = useState<null | { path: string; item: PlaylistItem; x: number; y: number }>(null);
  const [remarkEdit, setRemarkEdit] = useState<null | { path: string }>(null);
  // 截图 feedback toast (path + open-folder). It lives between
  // stage and controls, NOT over the stage: the native picture
  // popup would cover anything drawn over the video.
  const [toast, setToast] = useState<null | { text: string; path: string; ok: boolean }>(null);
  const toastTimer = useRef<number | null>(null);
  const [remarkText, setRemarkText] = useState('');
  // 搜索 (user 19:14): top-bar search over every list + history.
  // Results drop below the top bar, over the stage, so while
  // playing they would sit UNDER the native picture popup --
  // searchOpen therefore joins the modal gate (picture hides,
  // sound continues, restore on close), same as 打开网址.
  const [searchQuery, setSearchQuery] = useState('');
  const [searchDebounced, setSearchDebounced] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [searchActive, setSearchActive] = useState(0);
  const searchRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchOpen = searchFocused && searchQuery.trim() !== '';
  const searchHits = useMemo(
    () => searchMedia(searchDebounced, playlists, history, remarks),
    [searchDebounced, playlists, history, remarks]);
  // Render cap for huge subscription lists （几千频道）: render
  // in pages so importing/switching never janks; 显示更多 grows it.
  const [visibleCount, setVisibleCount] = useState(300);
  useEffect(() => { setVisibleCount(300); }, [activeListId, panelTab]);
  // 拖拽排序 state for the active playlist panel.
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  // 媒体信息 sheet (right-click / control button), modal-gated.
  const [infoSheet, setInfoSheet] = useState<null |
    { path: string; size: number; mtimeMs: number }>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number | null>(null);
  const restoreTimer = useRef<number | null>(null);
  const basePos = useRef({ pos: 0, at: Date.now() });
  const stateRef = useRef({ current, playlist, playlists, activeListId, history, prefs, st, fullscreen, remarks });
  stateRef.current = { current, playlist, playlists, activeListId, history, prefs, st, fullscreen, remarks };
  // List the current playback came from: auto-next follows it
  // even if the user switches the panel to another list.
  const playingListId = useRef('default');
  const prevVolume = useRef(0.8);
  const lastSubText = useRef('');
  const lastHistorySave = useRef(0);
  // Path pruned by 保活 while it is still playing: periodic
  // history saves must not resurrect it until playback moves on.
  const prunedPlaying = useRef('');

  const rectOf = useCallback(() => {
    const el = stageRef.current;
    if (!el) return { x: 0, y: 0, w: 640, h: 360 };
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.max(2, Math.round(r.width)), h: Math.max(2, Math.round(r.height)) };
  }, []);
  const reportRect = useCallback(() => { void window.tyt.rect(rectOf()); }, [rectOf]);

  const savePrefs = useCallback((p: Partial<Prefs>) => {
    setPrefs((old) => { const next = { ...old, ...p }; void window.tyt.saveStore({ prefs: next }); return next; });
  }, []);
  const savePlaylists = useCallback((lists: NamedPlaylist[], activeId?: string) => {
    setPlaylists(lists);
    const nextActive = resolveActiveId(lists, activeId ?? stateRef.current.activeListId);
    setActiveListId(nextActive);
    stateRef.current = { ...stateRef.current, playlists: lists, activeListId: nextActive,
      playlist: lists.find((l) => l.id === nextActive)?.items || [] };
    void window.tyt.saveStore({ playlists: lists, activePlaylistId: nextActive });
  }, []);
  // Items of the ACTIVE list only; other lists untouched.
  const savePlaylist = useCallback((list: PlaylistItem[]) => {
    savePlaylists(setListItems(stateRef.current.playlists,
      stateRef.current.activeListId, list));
  }, [savePlaylists]);
  const saveHistory = useCallback((list: HistoryItem[]) => {
    setHistory(list); void window.tyt.saveStore({ history: list });
  }, []);
  const saveRemarks = useCallback((next: Remarks) => {
    setRemarks(next); void window.tyt.saveStore({ remarks: next });
  }, []);

  const recordHistory = useCallback((path: string, position: number, duration: number) => {
    if (!path || path === prunedPlaying.current) return;
    const name = path === stateRef.current.current && currentNameRef.current
      ? currentNameRef.current : displayName(path);
    const item: HistoryItem = { path, name, position, duration, updatedAt: Date.now() };
    saveHistory(upsertHistory(stateRef.current.history, item));
  }, [saveHistory]);

  const loadSubtitleFor = useCallback(async (path: string) => {
    setCues([]); setSubtitleName(''); lastSubText.current = '';
    void window.tyt.subtitle('');
    if (isHttpUrl(path)) return;
    const sub = await window.tyt.findSubtitle(path) as string;
    if (sub) {
      const text = await window.tyt.readSubtitle(sub) as string;
      const parsed = parseSrt(text);
      if (parsed.length) { setCues(parsed); setSubtitleName(displayName(sub)); }
    }
  }, []);

  const play = useCallback(async (path: string, opts?: { resume?: boolean; name?: string; startAt?: number }) => {
    const { history: hist, prefs: pf } = stateRef.current;
    if (stateRef.current.current && stateRef.current.current !== path) {
      recordHistory(stateRef.current.current, stateRef.current.st.position, stateRef.current.st.duration);
    }
    if (path !== prunedPlaying.current) prunedPlaying.current = '';
    setPending(null); pendingRef.current = null;
    currentNameRef.current = opts?.name || '';
    setCurrentName(opts?.name || '');
    setCurrent(path); setSt({ ...EMPTY_STATE, url: path }); setDisplayPos(0);
    basePos.current = { pos: 0, at: Date.now() };
    const resume = opts?.startAt !== undefined ? Math.max(0, opts.startAt)
      : opts?.resume === false ? 0 : resumePosition(hist.find((h) => h.path === path));
    if (resume > 0) { setDisplayPos(resume); basePos.current = { pos: resume, at: Date.now() }; }
    await loadSubtitleFor(path);
    await window.tyt.play(path, rectOf(), resume);
    void window.tyt.volume(pf.muted ? 0 : pf.volume);
    void window.tyt.mute(pf.muted);
    void window.tyt.speed(pf.speed);
    void window.tyt.aspect(pf.aspect);
    setControlsVisible(true);
  }, [loadSubtitleFor, recordHistory, rectOf]);

  const playIndex = useCallback((idx: number) => {
    const list = stateRef.current.playlist;
    if (idx >= 0 && idx < list.length) {
      playingListId.current = stateRef.current.activeListId;
      void play(itemPath(list[idx]), { name: itemChannelName(list[idx]) });
    }
  }, [play]);
  const currentIndex = useMemo(
    () => playlist.findIndex((x) => itemPath(x) === current), [playlist, current]);

  const showToast = useCallback((text: string, ok = true, path = '') => {
    setToast({ text, path, ok });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 8000);
  }, []);

  // 直播订阅源导入 (user 2026-12-30 19:45): subscriptions in
  // an expand result become/update a list named after the
  // source file (groups + channel names kept, addresses only
  // on hover); the panel switches to the imported list and
  // nothing auto-plays -- the user clicks a channel name.
  // Plain media paths append to the active list (existing
  // order, channels included, is never re-sorted) and the
  // first one plays when playMedia is set. Subscription URLs
  // among the paths are fetched+parsed by the main process.
  const importSubscriptions = useCallback((subs: SubscriptionImport[]): string[] => {
    if (!subs.length) return [];
    let lists = stateRef.current.playlists;
    let activeId = stateRef.current.activeListId;
    const notes: string[] = [];
    for (const sub of subs) {
      const r = upsertSubscriptionList(lists, sub);
      lists = r.playlists; activeId = r.id;
      notes.push(subscriptionFeedback(sub, r.updated));
    }
    savePlaylists(lists, activeId);
    setPanelTab('list');
    if (!stateRef.current.prefs.playlistOpen) savePrefs({ playlistOpen: true });
    return notes;
  }, [savePlaylists, savePrefs]);

  const handleExpand = useCallback(async (result: ExpandResult, playMedia = true) => {
    const r: ExpandResult = result && Array.isArray(result.paths)
      ? result : { paths: [], subscriptions: [], errors: [] };
    // Media files belong to the list that was active before a
    // subscription import switches the panel to the new list.
    const targetListId = stateRef.current.activeListId;
    const notes: string[] = [];
    const errors: string[] = [...(r.errors || [])];
    if (r.subscriptions?.length) notes.push(...importSubscriptions(r.subscriptions));
    const subUrls = (r.paths || []).filter((x) => isSubscriptionUrl(x));
    const media = (r.paths || []).filter((x) => !isSubscriptionUrl(x));
    for (const url of subUrls) {
      const res = await window.tyt.importSubscriptionUrl(url) as
        { ok: boolean; subscription?: SubscriptionImport; error?: string };
      if (res.ok && res.subscription) notes.push(...importSubscriptions([res.subscription]));
      else errors.push(res.error || '订阅链接导入失败');
    }
    if (notes.length || errors.length)
      showToast([...notes, ...errors].join('；'), errors.length === 0);
    if (!media.length) return;
    const target = stateRef.current.playlists.find((l) => l.id === targetListId);
    const existing = target?.items || [];
    const fresh = media.filter((x) => !existing.some((y) => itemPath(y) === x));
    if (fresh.length) savePlaylists(setListItems(
      stateRef.current.playlists, targetListId, [...existing, ...fresh]));
    if (playMedia) {
      playingListId.current = targetListId;
      void play(media[0]);
    }
  }, [importSubscriptions, play, savePlaylists, showToast]);

  const addAndPlay = useCallback((paths: string[]) => {
    void handleExpand({ paths, subscriptions: [], errors: [] }, true);
  }, [handleExpand]);

  // 「保活」: ask the main process to drop playlist/history
  // entries whose file was deleted or moved (network kept).
  // A currently-playing dead entry leaves the lists but keeps
  // playing; prunedPlaying stops history saves re-adding it.
  const pruneAlive = useCallback(async () => {
    const { playlist: pl, history: hi, current: cur } = stateRef.current;
    if (!pl.length && !hi.length) { setPruneMsg(pruneFeedback(0, 0)); return; }
    const r = await window.tyt.pruneDead(
      { playlist: pl.map(itemPath), history: hi }) as {
      playlist: string[]; history: HistoryItem[];
      removedPlaylist: number; removedHistory: number; removedPaths: string[] };
    // 保活作用于当前列表 only; other lists/备注库 untouched.
    // Network channels are kept by the main process (never
    // probed); channel objects survive via removedPaths filter.
    const removed = new Set(r.removedPaths);
    savePlaylists(setListItems(stateRef.current.playlists,
      stateRef.current.activeListId,
      pl.filter((x) => !removed.has(itemPath(x)))));
    setHistory(r.history);
    if (cur && r.removedPaths.includes(cur)) prunedPlaying.current = cur;
    if (pendingRef.current && r.removedPaths.includes(pendingRef.current.path)) {
      setPending(null); pendingRef.current = null;
      currentNameRef.current = ''; setCurrentName('');
      setCurrent(''); setSt(EMPTY_STATE); setDisplayPos(0);
    }
    setPruneMsg(pruneFeedback(r.removedPlaylist, r.removedHistory));
  }, [savePlaylists]);

  const stop = useCallback(() => {
    if (!pendingRef.current)
      recordHistory(stateRef.current.current, stateRef.current.st.position, stateRef.current.st.duration);
    setPending(null); pendingRef.current = null;
    void window.tyt.stop(); void window.tyt.subtitle('');
    currentNameRef.current = ''; setCurrentName('');
    setCurrent(''); setSt(EMPTY_STATE); setDisplayPos(0);
  }, [recordHistory]);

  const togglePause = useCallback(() => {
    const pend = pendingRef.current;
    if (pend) { void play(pend.path, { name: pend.name, startAt: pend.position }); return; }
    if (!stateRef.current.current) return;
    // Still opening: pause must not latch before first frame
    // (controller also ignores it); loading UI stays truthful.
    if (!stateRef.current.st.started) return;
    void window.tyt.pause(!stateRef.current.st.paused);
    setSt((s) => ({ ...s, paused: !s.paused }));
  }, [play]);

  const seekTo = useCallback(async (sec: number) => {
    const pend = pendingRef.current;
    if (pend) {
      const target = clampPos(sec, pend.duration);
      const next = { ...pend, position: target };
      setPending(next); pendingRef.current = next;
      setDisplayPos(target); basePos.current = { pos: target, at: Date.now() };
      setSt((s) => ({ ...s, position: target }));
      return;
    }
    const dur = stateRef.current.st.duration;
    const target = clampPos(sec, dur);
    setDisplayPos(target); basePos.current = { pos: target, at: Date.now() };
    await window.tyt.seek(target);
  }, []);

  const pokeFsBar = useCallback(() => {
    setFsBarVisible(true);
    if (fsBarTimer.current) window.clearTimeout(fsBarTimer.current);
    fsBarTimer.current = window.setTimeout(() => {
      // Stay while paused or mid-seek-drag; fade only when the
      // mouse has been still during playback.
      if (!stateRef.current.st.paused && seekDragRef.current === null) setFsBarVisible(false);
    }, FS_BAR_IDLE_MS);
  }, []);
  const setFullscreenUi = useCallback((on: boolean) => {
    if (on) { setSearchQuery(''); setSearchDebounced(''); setSearchFocused(false); }
    setFullscreen(on); setRestoreVisible(false);
    if (on) pokeFsBar(); else setFsBarVisible(false);
    void window.tyt.setFullscreen(on);
    window.setTimeout(reportRect, 80);
  }, [pokeFsBar, reportRect]);

  // ---- init: store, state events, open-paths, fullscreen sync ----
  // Open-paths (argv double-click) can arrive before getStore
  // resolves; applying the store afterwards used to wipe the
  // just-added playlist entry (CI remark test: no .panel-item,
  // and real users could lose the argv file from the list).
  // Queue open-paths until the store is in, then flush merged.
  const storeLoaded = useRef(false);
  const pendingOpen = useRef<ExpandResult[]>([]);
  const openPathsSeen = useRef(false);
  useEffect(() => {
    void (async () => {
      const store = await window.tyt.getStore() as { history: HistoryItem[]; playlist: string[];
        prefs: Prefs; remarks?: Remarks; playlists?: NamedPlaylist[]; activePlaylistId?: string };
      const migrated = migratePlaylists(store.playlists, store.playlist);
      const activeId = resolveActiveId(migrated.playlists, store.activePlaylistId);
      setHistory(store.history || []); setPlaylists(migrated.playlists);
      setActiveListId(activeId); playingListId.current = activeId;
      setRemarks(store.remarks || {});
      const loadedPrefs = store.prefs ? { ...store.prefs,
          playMode: sanitizePlayMode(store.prefs.playMode),
          autoplayLast: store.prefs.autoplayLast !== false }
        : stateRef.current.prefs;
      if (store.prefs) { setPrefs(loadedPrefs);
        prevVolume.current = store.prefs.volume || 0.8; }
      stateRef.current = { ...stateRef.current, history: store.history || [],
        playlists: migrated.playlists, activeListId: activeId,
        playlist: migrated.playlists.find((l) => l.id === activeId)?.items || [],
        remarks: store.remarks || {},
        prefs: loadedPrefs };
      storeLoaded.current = true;
      const queued = pendingOpen.current.splice(0);
      for (const q of queued) void handleExpand(q, true);
      // 恢复上一次待播 (user 2027-01-01 18:43): no explicit
      // file was opened -> restore the most recent history
      // entry (local file or live channel) PAUSED at its
      // remembered position; nothing loads or plays until the
      // user presses play. argv double-click always wins
      // (queued non-empty) and still plays directly. A dead
      // local file just toasts once and lands on the empty
      // state -- never blocks startup.
      const cand = restoreLastCandidate(store.history || [],
        loadedPrefs.autoplayLast,
        queued.some((q) => q.paths?.length || q.subscriptions?.length));
      if (cand) {
        void (async () => {
          // argv open-paths is sent on ready-to-show, which can
          // land AFTER getStore resolves: give it a grace window
          // so a double-clicked file always wins, never raced
          // by the restore landing first.
          await new Promise((r) => window.setTimeout(r, 600));
          if (openPathsSeen.current || stateRef.current.current) return;
          if (!isNetworkUrl(cand.path)) {
            const stat = await window.tyt.statFile(cand.path) as
              { size: number } | null;
            if (!stat) {
              if (!stateRef.current.current)
                showToast(`上次播放的视频已失效（已删除或移动），未恢复：${cand.name || displayName(cand.path)}`, false);
              return;
            }
          }
          if (openPathsSeen.current || stateRef.current.current) return; // user opened something meanwhile
          const owner = migrated.playlists.find((l) => l.items.some(
            (x) => itemPath(x) === cand.path
              && itemChannelName(x) === (cand.name !== displayName(cand.path) ? cand.name : '')))
            || migrated.playlists.find((l) => l.items.some(
              (x) => itemPath(x) === cand.path));
          if (owner) playingListId.current = owner.id;
          const name = cand.name !== displayName(cand.path) ? cand.name : '';
          const position = cand.duration > 0
            ? clampPos(cand.position, cand.duration) : Math.max(0, cand.position);
          currentNameRef.current = name; setCurrentName(name);
          setCurrent(cand.path);
          const pend = { path: cand.path, name, position,
            duration: Math.max(0, cand.duration) };
          setPending(pend); pendingRef.current = pend;
          setSt({ ...EMPTY_STATE, url: cand.path, position,
            duration: pend.duration, seekable: pend.duration > 0,
            live: pend.duration <= 0 && isNetworkUrl(cand.path),
            paused: true });
          setDisplayPos(position);
          basePos.current = { pos: position, at: Date.now() };
        })();
      }
    })();
    const offState = window.tyt.onState((s) => {
      const next = s as PState;
      setSt(next);
      basePos.current = { pos: next.position, at: Date.now() };
      setDisplayPos(next.position);
    });
    const offOpen = window.tyt.onOpenPaths((result) => {
      const r = result as ExpandResult;
      // An empty expand result is not an explicit open; it must
      // not cancel the startup restore （恢复上一次待播）.
      if (!r?.paths?.length && !r?.subscriptions?.length
        && !r?.errors?.length) return;
      openPathsSeen.current = true;
      if (!storeLoaded.current) { pendingOpen.current.push(result as ExpandResult); return; }
      void handleExpand(result as ExpandResult, true);
    });
    const offFs = window.tyt.onFullscreen((on) => { setFullscreen(!!on); if (on) pokeFsBar(); else setFsBarVisible(false); window.setTimeout(reportRect, 80); });
    return () => { offState(); offOpen(); offFs(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ended -> auto next by 播放模式 (顺序/列表循环/单曲循环/随机;
  // shuffle never repeats the just-finished item).
  useEffect(() => {
    if (!st.ended || !current) return;
    recordHistory(current, st.duration, st.duration);
    const mode = sanitizePlayMode(stateRef.current.prefs.playMode);
    if (mode === 'loop-one') { void play(current,
      { resume: false, name: currentNameRef.current }); return; }
    const playList = playlists.find((l) => l.id === playingListId.current)?.items || [];
    const idx = playList.findIndex((x) => itemPath(x) === current);
    // Played from search/history and in no list: nothing to
    // advance to -- stop instead of jumping into a stale list.
    const n = idx < 0 ? -1 : nextOnEnded(mode, idx, playList.length);
    if (n >= 0) void play(itemPath(playList[n]),
      { resume: false, name: itemChannelName(playList[n]) });
    else { setCurrent(''); void window.tyt.stop(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st.ended]);

  // Loading elapsed ticker: a slow open (big file / slow disk /
  // incomplete download) must show progress, not a silent black
  // screen (user 2026-12-30: 打不开的样子).
  useEffect(() => {
    if (!current || st.started || st.error) { setLoadElapsed(0); return; }
    const t0 = Date.now(); setLoadElapsed(0);
    const t = window.setInterval(() => setLoadElapsed(Math.floor((Date.now() - t0) / 1000)), 500);
    return () => window.clearInterval(t);
  }, [current, st.started, st.error]);

  // smooth display position + subtitle cue + periodic history save
  useEffect(() => {
    const t = window.setInterval(() => {
      const { st: s, prefs: pf, current: cur } = stateRef.current;
      if (!cur) return;
      let pos = basePos.current.pos;
      if (s.started && !s.paused && !s.ended) pos += ((Date.now() - basePos.current.at) / 1000) * pf.speed;
      pos = clampPos(pos, s.duration);
      if (seekDrag === null) setDisplayPos(pos);
      const text = pf.subtitleOn ? cueAt(cues, pos) : '';
      if (text !== lastSubText.current) { lastSubText.current = text; void window.tyt.subtitle(text); }
      if (s.started && Date.now() - lastHistorySave.current > 5000) {
        lastHistorySave.current = Date.now();
        recordHistory(cur, pos, s.duration);
      }
    }, 250);
    return () => window.clearInterval(t);
  }, [cues, recordHistory, seekDrag]);

  // rect reporting on stage resize
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => reportRect());
    ro.observe(el);
    return () => ro.disconnect();
  }, [reportRect]);
  useEffect(() => { window.setTimeout(reportRect, 60); }, [controlsVisible, fullscreen, restoreVisible, fsBarVisible, prefs.playlistOpen, reportRect]);

  // CI hooks (real host path self-test)
  useEffect(() => {
    (window as unknown as { __tyt: unknown }).__tyt = {
      state: () => ({ ...stateRef.current.st, position: displayPos, current: stateRef.current.current }),
      pause: () => { void window.tyt.pause(true); setSt((s) => ({ ...s, paused: true })); },
      seek: (sec: number) => seekTo(sec),
      setSpeed: (x: number) => { savePrefs({ speed: x }); void window.tyt.speed(x); },
      playIndex,
      remarks: () => stateRef.current.remarks,
      playlists: () => stateRef.current.playlists,
      activeListId: () => stateRef.current.activeListId,
      playMode: () => sanitizePlayMode(stateRef.current.prefs.playMode),
      volume: () => stateRef.current.prefs.volume,
      restoreLast: () => stateRef.current.prefs.autoplayLast !== false,
      pending: () => pendingRef.current,
      history: () => stateRef.current.history,
      fsBarVisible: () => fsBarVisible,
      // CI scroll test: pad the active list + add many lists so
      // panel / ctx-menu / dropdown overflow must scroll.
      seedManyLists: (extraLists: number, padItems: number) => {
        const cur = stateRef.current.playlists;
        const lists = cur.map((l) => l.id === stateRef.current.activeListId
          ? { ...l, items: [...l.items,
              ...Array.from({ length: padItems },
                (_, i) => `C:\\ci-scroll\\item-${i}.mp4`)] }
          : l);
        for (let i = 0; i < extraLists; i++)
          lists.push({ id: `ci-scroll-list-${i}`,
            name: `CI滚动列表${i}`, items: [] });
        savePlaylists(lists, stateRef.current.activeListId);
      },
    };
  }, [displayPos, fsBarVisible, playIndex, savePrefs, savePlaylists, seekTo]);

  const pokeControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      if (stateRef.current.current && stateRef.current.st.started && !stateRef.current.st.paused) setControlsVisible(false);
    }, 3000);
  }, []);

  const onStageMouseMove = (e: React.MouseEvent) => {
    if (fullscreen) {
      pokeFsBar();
      const nearCorner = e.clientX > window.innerWidth - 180 && e.clientY > window.innerHeight - 90;
      if (nearCorner) {
        setRestoreVisible(true);
        if (restoreTimer.current) window.clearTimeout(restoreTimer.current);
        restoreTimer.current = window.setTimeout(() => setRestoreVisible(false), 1600);
      }
      return;
    }
    pokeControls();
  };

  const takeScreenshot = useCallback(async () => {
    const { current: cur, st: s, remarks: rm } = stateRef.current;
    if (!cur || !s.started || s.audioOnly || isAudioPath(cur)) {
      setToast({ text: '还没有画面，先播放视频再截图', path: '', ok: false });
      return;
    }
    const r = await window.tyt.screenshot(remarkOf(rm, cur) || currentNameRef.current || displayName(cur)) as {
      ok: boolean; path: string; width: number; height: number; error: string };
    setToast(r.ok
      ? { text: `截图已保存 ${r.width}x${r.height}：${r.path}`, path: r.path, ok: true }
      : { text: r.error || '截图失败', path: '', ok: false });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 8000);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
        e.preventDefault(); void takeScreenshot(); }
      else if (e.code === 'Space') { e.preventDefault(); togglePause(); }
      else if (e.key === 'ArrowRight') void seekTo(displayPos + 10);
      else if (e.key === 'ArrowLeft') void seekTo(displayPos - 10);
      else if (e.key === 'ArrowUp') { e.preventDefault(); changeVolume(Math.min(1, prefs.volume + 0.1)); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); changeVolume(Math.max(0, prefs.volume - 0.1)); }
      else if (e.key === 'Escape' && fullscreen) setFullscreenUi(false);
      else if (e.key === 'f' || e.key === 'F') setFullscreenUi(!fullscreen);
      else if (e.key === 'm' || e.key === 'M') toggleMute();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayPos, fullscreen, prefs.volume, togglePause, seekTo, setFullscreenUi, takeScreenshot]);

  // 滚轮改音量 (user 2027-01-01): wheel over the picture in
  // BOTH windowed and fullscreen. Only the stage / fullscreen
  // bar carry this handler, so wheeling over the playlist
  // still scrolls the list. Feedback: controls (windowed) or
  // the fullscreen bar poke visible with the volume % shown.
  const onWheelVolume = (e: React.WheelEvent) => {
    if (!stateRef.current.current) return;
    const next = wheelVolume(prefs.volume, e.deltaY);
    if (next === prefs.volume) return;
    changeVolume(next);
    if (fullscreen) pokeFsBar(); else pokeControls();
  };
  const changeVolume = (v: number) => {
    if (v > 0) prevVolume.current = v;
    savePrefs({ volume: v, muted: v === 0 });
    void window.tyt.volume(v); void window.tyt.mute(v === 0);
  };
  const toggleMute = () => {
    if (prefs.muted || prefs.volume === 0) changeVolume(prevVolume.current || 0.8);
    else { prevVolume.current = prefs.volume; savePrefs({ muted: true }); void window.tyt.mute(true); }
  };

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault(); setDragOver(false);
    const paths = [...e.dataTransfer.files].map((f) => window.tyt.pathForFile(f)).filter(Boolean) as string[];
    if (!paths.length) return;
    const expanded = await window.tyt.expandPaths(paths) as ExpandResult;
    if (!expanded.paths.length && !expanded.subscriptions.length
        && !expanded.errors.length) {
      if (!stateRef.current.current)
        setSt({ ...EMPTY_STATE, error: '拖入的文件里没有可播放的媒体（字幕文件请用「加载字幕」，文件夹里只收视频/音频格式和直播订阅源）' });
      return;
    }
    void handleExpand(expanded, true);
  };

  // Renderer modals （打开网址/设置/关于） sit over the stage, so
  // the native picture popup would cover them while playing
  // (user 2026-12-30 15:53). Report open/close to the main
  // process, which hides/restores the picture; every close path
  // (mask click, cancel, Enter, close button) changes the same
  // state, so the effect below always restores. Click handlers
  // additionally pre-hide before showing the modal so there is
  // not even a one-frame covered flash.
  useEffect(() => { void window.tyt.setModal(urlOpen || !!about || !!remarkEdit || !!listEdit || searchOpen || !!infoSheet); }, [urlOpen, about, remarkEdit, listEdit, searchOpen, infoSheet]);
  const openUrlModal = async () => { await window.tyt.setModal(true); setUrlOpen(true); };
  const openAbout = async () => {
    const a = await window.tyt.about() as Record<string, string>;
    const p = await window.tyt.proxyView() as { mode: string; url: string; pacUrl: string };
    setProxyInfo(p.mode === 'system' ? `自动跟随系统代理 ${p.url || `(PAC ${p.pacUrl})`}` : '直连（系统代理未开）');
    await window.tyt.setModal(true);
    setAbout(a);
  };

  // 搜索 input: typing searches (150ms debounce); pre-hide the
  // picture before the results panel renders so it is never
  // covered for a frame. Esc/clear/click-outside/select close.
  useEffect(() => {
    const t = window.setTimeout(() => {
      setSearchDebounced(searchQuery); setSearchActive(0);
    }, 150);
    return () => window.clearTimeout(t);
  }, [searchQuery]);
  useEffect(() => {
    if (!searchOpen) return;
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (searchRef.current?.contains(t)) return;
      // Right-click menu / modal over the results: interacting
      // with them must not collapse the search underneath.
      if (t.closest?.('.ctx-menu, .modal-mask')) return;
      setSearchFocused(false);
    };
    window.addEventListener('pointerdown', down, true);
    return () => window.removeEventListener('pointerdown', down, true);
  }, [searchOpen]);
  const closeSearch = useCallback((clear: boolean) => {
    if (clear) { setSearchQuery(''); setSearchDebounced(''); }
    setSearchFocused(false);
    searchInputRef.current?.blur();
  }, []);
  const playSearchHit = useCallback((hit: SearchHit) => {
    // Auto-next follows the first list containing the video;
    // searching itself never switches or mutates any list.
    const owner = stateRef.current.playlists.find(
      (l) => l.items.some((x) => itemPath(x) === hit.path));
    if (owner) playingListId.current = owner.id;
    closeSearch(true);
    void play(hit.path, { name: hit.isChannel ? hit.originalName : '' });
  }, [closeSearch, play]);
  // 显示所在目录 (user 2026-12-30 19:19): click opens the
  // video's folder in Explorer with the file selected. Only
  // feedback-worthy outcomes toast (file gone -> folder opened,
  // folder gone / network -> why not); a clean open needs no
  // toast, Explorer itself is the feedback. Playback untouched.
  const showFolder = async (path: string) => {
    setCtxMenu(null);
    const r = await window.tyt.showInFolder(path) as
      { ok: boolean; message: string };
    if (r && r.message) {
      setToast({ text: r.message, path: '', ok: r.ok });
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
      toastTimer.current = window.setTimeout(() => setToast(null), 8000);
    }
  };
  const openInfoSheet = async (path: string) => {
    setCtxMenu(null);
    const stat = await window.tyt.statFile(path) as
      { size: number; mtimeMs: number } | null;
    await window.tyt.setModal(true); // pre-hide picture
    setInfoSheet({ path, size: stat?.size || 0, mtimeMs: stat?.mtimeMs || 0 });
  };

  // 备注 right-click menu: clamped to the right edge so it
  // always sits over the panel, never under the native picture
  // popup (which only covers the stage). Right-click must not
  // start playback -- it only opens this menu.
  const openCtxMenu = (e: React.MouseEvent, item: PlaylistItem) => {
    e.preventDefault(); e.stopPropagation();
    // Clamp by the menu's real estimated height: with many
    // lists （添加到列表 rows) it reaches 70vh, and the old
    // fixed 360px clamp let its bottom (and scrollbar) fall
    // off-screen so the tail lists were unreachable.
    const estH = Math.min(window.innerHeight * 0.7,
      200 + stateRef.current.playlists.length * 37);
    setCtxMenu({ path: itemPath(item), item,
      x: Math.max(8, Math.min(e.clientX, window.innerWidth - 288)),
      y: Math.max(8, Math.min(e.clientY, window.innerHeight - estH - 8)) });
  };
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('click', close);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onEsc);
    return () => { window.removeEventListener('click', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onEsc); };
  }, [ctxMenu]);
  const openRemarkEditor = async (path: string) => {
    setCtxMenu(null);
    setRemarkText(remarkOf(stateRef.current.remarks, path));
    await window.tyt.setModal(true); // pre-hide picture, no covered flash
    setRemarkEdit({ path });
  };
  const openListEditor = async (mode: 'create' | 'rename') => {
    setListNameText(mode === 'rename'
      ? (playlists.find((l) => l.id === activeListId)?.name || '') : '');
    await window.tyt.setModal(true);
    setListEdit({ mode, id: activeListId });
  };
  const saveListEdit = () => {
    if (!listEdit) return;
    if (listEdit.mode === 'create') {
      const next = createList(stateRef.current.playlists, listNameText);
      savePlaylists(next, next[next.length - 1].id);
    } else if (listEdit.id) {
      savePlaylists(renameList(stateRef.current.playlists, listEdit.id, listNameText));
    }
    setListEdit(null);
  };
  const saveRemarkEdit = () => {
    if (!remarkEdit) return;
    // Empty input clears the remark (falls back to original name).
    saveRemarks(setRemark(stateRef.current.remarks, remarkEdit.path, remarkText));
    setRemarkEdit(null);
  };

  const duration = st.duration;
  const ratio = ratioOf(seekDrag ?? displayPos, duration);
  const bufferedRatio = duration > 0 ? Math.min(1, (displayPos + st.buffered) / duration) : 0;
  const playing = !!current;
  const showControls = !fullscreen && (controlsVisible || !playing || st.paused);
  // Display name: remark wins, then channel name, then file
  // name -- a channel address is never shown as the name.
  const labelFor = (path: string, fallback = '') =>
    remarkOf(remarks, path) || fallback || displayName(path);
  const itemLabel = (item: PlaylistItem) =>
    labelFor(itemPath(item), itemChannelName(item));
  const itemTooltip = (item: PlaylistItem) => {
    const path = itemPath(item);
    if (!isChannelItem(item)) return remarkTooltip(path, remarks);
    const remark = remarkOf(remarks, path);
    return [remark ? `备注：${remark}` : '', `频道：${item.name}`,
      item.group ? `分组：${item.group}` : '', path].filter(Boolean).join('\n');
  };

  const onSeekPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    seekDragRef.current = 0;
    if (!st.seekable || !(duration > 0)) return;
    const el = e.currentTarget; const r = el.getBoundingClientRect();
    const ratioAt = (x: number) => Math.max(0, Math.min(1, (x - r.left) / r.width));
    setSeekDrag(ratioAt(e.clientX) * duration);
    const move = (ev: PointerEvent) => setSeekDrag(ratioAt(ev.clientX) * duration);
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      const target = ratioAt(ev.clientX) * duration; setSeekDrag(null); seekDragRef.current = null; void seekTo(target);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };

  return (
    <div className={`app${fullscreen ? ' fs' : ''}${fullscreen && !fsBarVisible && !restoreVisible ? ' fs-idle' : ''}`}
      onDragOver={(e) => { e.preventDefault();
        if (e.dataTransfer.types.includes('Files')) setDragOver(true); }}
      onDragLeave={() => setDragOver(false)} onDrop={onDrop}>
      {!fullscreen && (
        <header className="topbar">
          <div className="logo"><AppIcon size={24} className="logo-icon" /> tyt万能播放器</div>
          <div className="search-wrap" ref={searchRef}>
            <div className={`search-box${searchFocused ? ' focused' : ''}`}>
              <span className="search-icon">⌕</span>
              <input ref={searchInputRef} className="search-input" type="text"
                placeholder="搜索视频 / 频道（备注 / 名称 / 分组）"
                value={searchQuery}
                onFocus={() => { setSearchFocused(true);
                  if (searchQuery.trim()) void window.tyt.setModal(true); }}
                onChange={(e) => { const v = e.target.value;
                  if (v.trim() && !searchOpen) void window.tyt.setModal(true);
                  setSearchQuery(v); }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') closeSearch(true);
                  else if (e.key === 'Enter') {
                    const hit = searchHits[searchActive] || searchHits[0];
                    if (hit) playSearchHit(hit);
                  } else if (e.key === 'ArrowDown') { e.preventDefault();
                    setSearchActive((a) => Math.min(a + 1, searchHits.length - 1)); }
                  else if (e.key === 'ArrowUp') { e.preventDefault();
                    setSearchActive((a) => Math.max(a - 1, 0)); }
                }} />
              {searchQuery && (
                <button className="search-clear" title="清除搜索"
                  onClick={() => { setSearchQuery(''); setSearchDebounced('');
                    searchInputRef.current?.focus(); }}>✕</button>
              )}
            </div>
            {searchOpen && (
              <div className="search-results" role="listbox">
                {searchHits.length === 0 ? (
                  <div className="search-empty">没有找到「{searchDebounced.trim()}」相关的视频</div>
                ) : (
                  <>
                    <div className="search-head">找到 {searchHits.length} 个视频/频道{searchHits.length > 100 ? '（只显示前 100 个）' : ''}</div>
                    {searchHits.slice(0, 100).map((hit, i) => (
                      <div key={`${hit.path}-${hit.originalName}-${i}`} role="option" aria-selected={i === searchActive}
                        className={`search-item${i === searchActive ? ' active' : ''}${hit.path === current ? ' current' : ''}`}
                        title={hit.isChannel
                          ? `${hit.originalName}${hit.group ? `\n分组：${hit.group}` : ''}\n${hit.path}`
                          : remarkTooltip(hit.path, remarks)}
                        onMouseEnter={() => setSearchActive(i)}
                        onClick={() => playSearchHit(hit)}
                        onContextMenu={(e) => openCtxMenu(e, hit.isChannel
                          ? { path: hit.path, name: hit.originalName,
                              ...(hit.group ? { group: hit.group } : {}) }
                          : hit.path)}>
                        <span className="search-item-main">
                          <span className="search-item-name">{hit.label}</span>
                          <span className="search-item-sub">
                            {hit.isChannel
                              ? (hit.remark ? hit.originalName
                                : (hit.group || '直播频道'))
                              : (hit.remark ? hit.originalName : hit.path)}</span>
                        </span>
                        <span className="search-badges">
                          {hit.listNames.map((n) => (
                            <span key={n} className="search-badge" title={n}>{n}</span>))}
                          {hit.group && <span className="search-badge dim" title={hit.group}>{hit.group}</span>}
                          {hit.inHistory && <span className="search-badge dim">历史</span>}
                        </span>
                      </div>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
          <div className="top-actions">
            <button onClick={async () => void handleExpand(await window.tyt.openFiles() as ExpandResult, true)}>打开文件</button>
            <button onClick={async () => void handleExpand(await window.tyt.openFolder() as ExpandResult, true)}>打开文件夹</button>
            <button onClick={() => void openUrlModal()}>打开网址</button>
            <button onClick={() => void openAbout()}>设置 / 关于</button>
          </div>
        </header>
      )}
      <div className="main">
        <section className="stage-wrap">
          <div ref={stageRef} className={`stage${dragOver ? ' drag' : ''}`}
            onMouseMove={onStageMouseMove}
            onDoubleClick={() => setFullscreenUi(!fullscreen)}
            onClick={() => { if (playing && !fullscreen) togglePause(); }}
            onWheel={onWheelVolume}
            style={fullscreen && restoreVisible && !fsBarVisible ? { marginBottom: 44 } : undefined}>
            {!playing && (
              <div className="empty">
                <AppIcon size={96} className="empty-icon" />
                <div className="empty-title">tyt万能播放器</div>
                <p>支持全部视频/音频格式：{VIDEO_EXTS.length} 种视频 + {AUDIO_EXTS.length} 种音频扩展名（MP4 / MKV / AVI / RMVB / TS / MP3 / FLAC / APE / DSD 等），及网络视频 / m3u8 / rtsp；清单外或无扩展名的文件也会尝试播放</p>
                <button className="primary" onClick={async () => void handleExpand(await window.tyt.openFiles() as ExpandResult, true)}>打开文件</button>
                <p className="hint">或把视频文件 / 文件夹拖到窗口里直接播放</p>
                {history.length > 0 && (
                  <div className="recent">
                    <div className="recent-head"><span>最近播放</span>
                      <span><button className="link" onClick={() => saveHistory([])}>清空</button>
                      <button className="link" title="删掉已删除或移动位置的失效条目"
                        onClick={() => void pruneAlive()}>保活</button></span></div>
                    {pruneMsg && <div className="prune-msg">{pruneMsg}</div>}
                    {history.slice(0, 6).map((h) => (
                      <div key={h.path} className="recent-item" onDoubleClick={() => void play(h.path, { name: h.name !== displayName(h.path) ? h.name : '' })}
                        onContextMenu={(e) => openCtxMenu(e, h.path)}>
                        <span className="recent-name" title={remarkTooltip(h.path, remarks)}>{labelFor(h.path, h.name !== displayName(h.path) ? h.name : '')}</span>
                        <span className="recent-pos">{formatTime(h.position)}{h.duration > 0 ? ` / ${formatTime(h.duration)}` : ''}</span>
                        <span className="recent-bar"><i style={{ width: `${progressRatio(h) * 100}%` }} /></span>
                        <button className="link" onClick={() => void play(h.path, { name: h.name !== displayName(h.path) ? h.name : '' })}>续播</button>
                        <button className="link" onClick={() => saveHistory(removeHistory(history, h.path))}>删除</button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {playing && pending && (
              <div className="pending-cover">
                <AppIcon size={96} className="empty-icon" />
                <div className="pending-name" title={remarkTooltip(current, remarks)}>{labelFor(current, currentName)}</div>
                <div className="hint">{pending.duration > 0
                  ? `上次播放到 ${formatTime(pending.position)} / ${formatTime(pending.duration)}，点播放从这里继续`
                  : '上次播放的频道，点播放开始'}</div>
                <button className="primary pending-play" title="播放 (空格)"
                  onClick={(e) => { e.stopPropagation(); togglePause(); }}>▶ 播放</button>
              </div>
            )}
            {playing && !pending && !st.started && !st.error && (
              <div className="loading">
                <div>正在打开…{loadElapsed > 0 ? ' 已等待 ' + loadElapsed + ' 秒' : ''}</div>
                <div className="loading-name" title={remarkTooltip(current, remarks)}>{labelFor(current, currentName)}</div>
                {loadElapsed >= 8 && <div className="hint">文件较大或磁盘较慢时需要多等一会；超过 65 秒无画面会自动报错</div>}
              </div>
            )}
            {playing && (isAudioPath(current) || st.audioOnly) && st.started && (
              <div className="audio-cover"><div className="empty-icon">♪</div><div title={remarkTooltip(current, remarks)}>{labelFor(current, currentName)}</div></div>
            )}
            {st.error && (
              <div className="error-box">播放失败：{st.error}
                <div className="error-actions">
                  <button className="primary" onClick={() => void play(current, { resume: false })}>重试</button>
                  <button onClick={async () => void handleExpand(await window.tyt.openFiles() as ExpandResult, true)}>打开其他文件</button>
                </div>
              </div>
            )}
          </div>
          {toast && !fullscreen && (
            <div className={`toast${toast.ok ? '' : ' err'}`} role="status">
              <span className="toast-text" title={toast.text}>{toast.text}</span>
              {toast.path && <button className="link"
                onClick={() => void window.tyt.showInFolder(toast.path)}>打开所在文件夹</button>}
              <button className="link" onClick={() => setToast(null)}>关闭</button>
            </div>
          )}
          {fullscreen && restoreVisible && !fsBarVisible && (
            <button className="restore" onClick={() => setFullscreenUi(false)}>⛶ 退出全屏</button>
          )}
          {fullscreen && fsBarVisible && (
            <div className="fs-bar" onMouseMove={pokeFsBar} onWheel={onWheelVolume}>
              <button className="fs-play" title="播放/暂停 (空格)" onClick={togglePause}>
                {st.paused || !st.started ? '▶' : '⏸'}</button>
              <span className="time">{formatTime(seekDrag ?? displayPos)}</span>
              {fsBarSeekable(st.seekable, duration, st.live) ? (
                <div className="seek fs-seek" onPointerDown={(e) => {
                    pokeFsBar(); onSeekPointer(e); }}>
                  <div className="seek-buffered" style={{ width: `${bufferedRatio * 100}%` }} />
                  <div className="seek-played" style={{ width: `${ratio * 100}%` }} />
                  <div className="seek-thumb" style={{ left: `${ratio * 100}%` }} />
                </div>
              ) : (
                <div className="seek fs-seek disabled">
                  <span className="fs-live">{st.live ? '直播' : '不可拖动'}</span>
                </div>
              )}
              <span className="time">{duration > 0 ? formatTime(duration) : (st.live ? '直播' : '--:--')}</span>
              <span className="fs-vol" title="滚轮调整音量">
                {prefs.muted || prefs.volume === 0 ? '🔇' : '🔊'} {Math.round((prefs.muted ? 0 : prefs.volume) * 100)}%</span>
              <button title="退出全屏 (Esc)" onClick={() => setFullscreenUi(false)}>⛶</button>
            </div>
          )}
          {showControls && (
            <div className="controls" onMouseMove={pokeControls}>
              <div className={`seek${st.seekable && duration > 0 ? '' : ' disabled'}`} onPointerDown={onSeekPointer}>
                <div className="seek-buffered" style={{ width: `${bufferedRatio * 100}%` }} />
                <div className="seek-played" style={{ width: `${ratio * 100}%` }} />
                <div className="seek-thumb" style={{ left: `${ratio * 100}%` }} />
              </div>
              <div className="control-row">
                <button title="上一集" disabled={prevIndex(currentIndex) < 0}
                  onClick={() => playIndex(prevIndex(currentIndex))}>⏮</button>
                <button className="play-btn" title="播放/暂停 (空格)" onClick={togglePause} disabled={!playing}>
                  {st.paused || !st.started ? '▶' : '⏸'}</button>
                <button title="下一集"
                  disabled={manualNext(sanitizePlayMode(prefs.playMode), currentIndex, playlist.length) < 0}
                  onClick={() => playIndex(manualNext(
                    sanitizePlayMode(prefs.playMode), currentIndex, playlist.length))}>⏭</button>
                <button title={`播放模式：${PLAY_MODE_LABEL[sanitizePlayMode(prefs.playMode)]}（点击切换）`}
                  onClick={() => savePrefs({
                    playMode: cyclePlayMode(sanitizePlayMode(prefs.playMode)) })}>
                  {PLAY_MODE_LABEL[sanitizePlayMode(prefs.playMode)]}</button>
                <button title="停止" onClick={stop} disabled={!playing}>⏹</button>
                <span className="time">{formatTime(seekDrag ?? displayPos)} / {duration > 0 ? formatTime(duration) : (st.live ? '直播' : '--:--')}</span>
                <span className="now-name" title={playing ? remarkTooltip(current, remarks) : ''}
                  onContextMenu={(e) => { if (playing) openCtxMenu(e,
                    currentName ? { path: current, name: currentName } : current); }}>{playing ? labelFor(current, currentName) : ''}</span>
                <span className="spacer" />
                <button title={prefs.muted ? '恢复声音' : '静音'} onClick={toggleMute}>{prefs.muted || prefs.volume === 0 ? '🔇' : '🔊'}</button>
                <input className="volume" type="range" min={0} max={1} step={0.01}
                  value={prefs.muted ? 0 : prefs.volume} onChange={(e) => changeVolume(Number(e.target.value))} />
                <span className="vol-pct">{Math.round((prefs.muted ? 0 : prefs.volume) * 100)}%</span>
                <select title="倍速" value={prefs.speed} onChange={(e) => {
                  const x = Number(e.target.value); savePrefs({ speed: x }); void window.tyt.speed(x);
                }}>{SPEEDS.map((x) => <option key={x} value={x}>{x}x</option>)}</select>
                <select title="画面比例" value={prefs.aspect} onChange={(e) => {
                  const m = Number(e.target.value); savePrefs({ aspect: m }); void window.tyt.aspect(m);
                }}>{ASPECTS.map((a) => <option key={a.mode} value={a.mode}>{a.label}</option>)}</select>
                <button title={subtitleName ? `字幕：${subtitleName}` : '字幕（同名 .srt 自动加载）'}
                  className={prefs.subtitleOn && cues.length ? 'active' : ''}
                  onClick={() => savePrefs({ subtitleOn: !prefs.subtitleOn })}>字幕</button>
                <button title="手动加载字幕文件" onClick={async () => {
                  const p = await window.tyt.openSubtitle() as string;
                  if (!p) return;
                  const text = await window.tyt.readSubtitle(p) as string;
                  const parsed = parseSrt(text);
                  if (parsed.length) { setCues(parsed); setSubtitleName(displayName(p)); savePrefs({ subtitleOn: true }); }
                }}>加载字幕</button>
                <button title="播放列表" className={prefs.playlistOpen ? 'active' : ''}
                  onClick={() => savePrefs({ playlistOpen: !prefs.playlistOpen })}>☰ 列表</button>
                <button title="截图 (Ctrl+S)：保存当前画面到图片/tyt-player，带字幕"
                  disabled={!playing || !st.started || !!st.audioOnly || (playing && isAudioPath(current))}
                  onClick={() => void takeScreenshot()}>📷 截图</button>
                <button title="媒体信息" disabled={!playing}
                  onClick={() => void openInfoSheet(current)}>ⓘ 信息</button>
                <button title="全屏 (F / 双击画面)" onClick={() => setFullscreenUi(true)}>⛶</button>
              </div>
            </div>
          )}
        </section>
        {!fullscreen && prefs.playlistOpen && (
          <aside className="panel">
            <div className="panel-tabs">
              <button className={panelTab === 'list' ? 'active' : ''} onClick={() => setPanelTab('list')}>播放列表 ({playlist.length})</button>
              <button className={panelTab === 'history' ? 'active' : ''} onClick={() => setPanelTab('history')}>历史 ({history.length})</button>
            </div>
            {panelTab === 'list' ? (
              <>
                <div className="list-switcher">
                  <PopSelect className="list-select"
                    title={playlists.find((l) => l.id === activeListId)?.name || ''}
                    value={activeListId}
                    options={playlists.map((l) => ({
                      value: l.id, label: `${l.name} (${l.items.length})`, title: l.name }))}
                    onChange={(id) => savePlaylists(stateRef.current.playlists, id)} />
                  <button title="新建列表" onClick={() => void openListEditor('create')}>＋新建</button>
                  <button title="重命名当前列表" onClick={() => void openListEditor('rename')}>重命名</button>
                  <button title={playlists.length <= 1 ? '至少保留一个列表' : '删除当前列表（不删视频文件和备注）'}
                    disabled={playlists.length <= 1}
                    onClick={() => {
                      const r = deleteList(stateRef.current.playlists,
                        stateRef.current.activeListId, stateRef.current.activeListId);
                      savePlaylists(r.playlists, r.activeId);
                    }}>删除列表</button>
                </div>
                <div className="panel-actions">
                  <button onClick={async () => {
                    void handleExpand(await window.tyt.openFiles() as ExpandResult, false);
                  }}>添加文件</button>
                  <button onClick={async () => {
                    void handleExpand(await window.tyt.openFolder() as ExpandResult, false);
                  }}>添加文件夹</button>
                  <button onClick={() => savePlaylist([])}>清空</button>
                  <button title="删掉已删除或移动位置的失效条目"
                    onClick={() => void pruneAlive()}>保活</button>
                </div>
                {pruneMsg && <div className="prune-msg">{pruneMsg}</div>}
                <div className="panel-list"
                  onScroll={(e) => {
                    // Wheel/scrollbar through a long list: grow
                    // the render page as the bottom nears instead
                    // of forcing a 显示更多 click mid-scroll.
                    const el = e.currentTarget;
                    if (el.scrollTop + el.clientHeight > el.scrollHeight - 240)
                      setVisibleCount((c) => Math.min(playlist.length, c + 500));
                  }}
                  onDragOver={(e) => {
                    // Drag-reorder near the edges auto-scrolls
                    // the list, so sorting and scrolling compose.
                    if (dragIndex === null) return;
                    const el = e.currentTarget;
                    const r = el.getBoundingClientRect();
                    if (e.clientY < r.top + 36) el.scrollTop -= 14;
                    else if (e.clientY > r.bottom - 36) el.scrollTop += 14;
                  }}>
                  {playlist.slice(0, visibleCount).map((item, i) => {
                    const path = itemPath(item);
                    const group = itemGroup(item);
                    const prevGroup = i > 0 ? itemGroup(playlist[i - 1]) : '';
                    const showGroup = group !== prevGroup
                      && playlist.some((x) => itemGroup(x));
                    return (
                      <div key={`${path}-${itemChannelName(item)}-${i}`}>
                        {showGroup && (
                          <div className="panel-group">{group || '未分组'}</div>
                        )}
                        <div
                          className={`panel-item${path === current && itemChannelName(item) === currentName ? ' current' : ''}${dragIndex === i ? ' dragging' : ''}${dragOverIndex === i && dragIndex !== null && dragIndex !== i ? ' drag-over' : ''}`}
                          draggable
                          onDragStart={(e) => { setDragIndex(i);
                            e.dataTransfer.setData('text/plain', String(i));
                            e.dataTransfer.effectAllowed = 'move'; }}
                          onDragOver={(e) => { e.preventDefault(); e.stopPropagation();
                            setDragOverIndex(i); }}
                          onDrop={(e) => { e.preventDefault(); e.stopPropagation();
                            if (dragIndex !== null)
                              savePlaylist(moveItem(playlist, dragIndex, i));
                            setDragIndex(null); setDragOverIndex(null); }}
                          onDragEnd={() => { setDragIndex(null); setDragOverIndex(null); }}
                          onClick={() => { if (isChannelItem(item)) playIndex(i); }}
                          onDoubleClick={() => { if (!isChannelItem(item)) playIndex(i); }}
                          onContextMenu={(e) => openCtxMenu(e, item)}
                          title={`${itemTooltip(item)}\n（${isChannelItem(item) ? '点击播放频道' : '双击播放'}，拖拽可排序）`}>
                          <span className="idx">{path === current && itemChannelName(item) === currentName ? '▶' : i + 1}</span>
                          <span className="pname">{itemLabel(item)}</span>
                          <button className="link" onClick={(e) => { e.stopPropagation();
                            savePlaylist(playlist.filter((_, j) => j !== i)); }}>删除</button>
                        </div>
                      </div>
                    );
                  })}
                  {playlist.length > visibleCount && (
                    <button className="panel-more"
                      onClick={() => setVisibleCount((c) => c + 500)}>
                      显示更多（已显示 {visibleCount} / {playlist.length}）
                    </button>
                  )}
                  {playlist.length === 0 && <p className="panel-empty">暂无文件，打开文件或拖入文件夹添加；m3u/txt 直播订阅源会自动新建列表</p>}
                </div>
              </>
            ) : (
              <>
                <div className="panel-actions"><button onClick={() => saveHistory([])}>清空历史</button>
                  <button title="删掉已删除或移动位置的失效条目"
                    onClick={() => void pruneAlive()}>保活</button></div>
                {pruneMsg && <div className="prune-msg">{pruneMsg}</div>}
                <div className="panel-list">
                  {history.map((h) => (
                    <div key={h.path} className="panel-item" onDoubleClick={() => void play(h.path, { name: h.name !== displayName(h.path) ? h.name : '' })}
                      onContextMenu={(e) => openCtxMenu(e, h.name !== displayName(h.path) ? { path: h.path, name: h.name } : h.path)} title={remarkTooltip(h.path, remarks)}>
                      <span className="pname">{labelFor(h.path, h.name !== displayName(h.path) ? h.name : '')}</span>
                      <span className="recent-pos">{formatTime(h.position)}</span>
                      <button className="link" onClick={() => void play(h.path, { name: h.name !== displayName(h.path) ? h.name : '' })}>续播</button>
                      <button className="link" onClick={() => saveHistory(removeHistory(history, h.path))}>删除</button>
                    </div>
                  ))}
                  {history.length === 0 && <p className="panel-empty">暂无播放历史</p>}
                </div>
              </>
            )}
          </aside>
        )}
      </div>

      {ctxMenu && (
        <div className="ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
          <button onClick={() => void openRemarkEditor(ctxMenu.path)}>
            <span className="ctx-icon">✎</span>
            <span className="ctx-label">{remarkOf(remarks, ctxMenu.path) ? '修改备注…' : '备注…'}</span></button>
          {remarkOf(remarks, ctxMenu.path) && (
            <button onClick={() => {
              saveRemarks(setRemark(stateRef.current.remarks, ctxMenu.path, ''));
              setCtxMenu(null);
            }}><span className="ctx-icon">✕</span>
              <span className="ctx-label">清除备注</span></button>
          )}
          <button onClick={() => void openInfoSheet(ctxMenu.path)}>
            <span className="ctx-icon">ⓘ</span>
            <span className="ctx-label">媒体信息</span></button>
          <button disabled={isNetworkUrl(ctxMenu.path)}
            title={isNetworkUrl(ctxMenu.path) ? '网络视频没有本地目录'
              : '在资源管理器中打开所在文件夹并选中该文件'}
            onClick={() => void showFolder(ctxMenu.path)}>
            <span className="ctx-icon">↗</span>
            <span className="ctx-label">显示所在目录</span></button>
          <div className="ctx-sep" />
          <div className="ctx-head">添加到列表</div>
          {playlists.map((l) => {
            const has = listContainsItem(playlists, l.id, ctxMenu.item);
            return (
              <button key={l.id} disabled={has} title={l.name}
                onClick={() => {
                  savePlaylists(addToList(stateRef.current.playlists, l.id, ctxMenu.item));
                  setCtxMenu(null);
                }}><span className="ctx-check">{has ? '✓' : ''}</span>
                  <span className="ctx-list-name">{l.name}</span></button>
            );
          })}
        </div>
      )}
      {listEdit && (
        <div className="modal-mask" onClick={() => setListEdit(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{listEdit.mode === 'create' ? '新建列表' : '重命名列表'}</h3>
            <input autoFocus placeholder="列表名（无长度限制）"
              value={listNameText} onChange={(e) => setListNameText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') saveListEdit();
                else if (e.key === 'Escape') setListEdit(null); }} />
            <div className="modal-actions">
              <button onClick={() => setListEdit(null)}>取消</button>
              <button className="primary" onClick={saveListEdit}>保存</button>
            </div>
          </div>
        </div>
      )}
      {remarkEdit && (
        <div className="modal-mask" onClick={() => setRemarkEdit(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>备注</h3>
            <p className="remark-original" title={remarkEdit.path}>原名称：{itemChannelName(ctxMenu?.item || remarkEdit.path) || displayName(remarkEdit.path)}</p>
            <input autoFocus placeholder="输入备注名（只在程序里显示，不改原文件；留空保存则清除备注）"
              value={remarkText} onChange={(e) => setRemarkText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') saveRemarkEdit();
                else if (e.key === 'Escape') setRemarkEdit(null); }} />
            <div className="modal-actions">
              <button onClick={() => setRemarkEdit(null)}>取消</button>
              <button className="primary" onClick={saveRemarkEdit}>保存</button>
            </div>
          </div>
        </div>
      )}
      {infoSheet && (() => {
        const isCurrent = infoSheet.path === current;
        const info = isCurrent ? st.info : null;
        const dur = isCurrent ? duration
          : (history.find((h) => h.path === infoSheet.path)?.duration || 0);
        const bitrate = infoSheet.size > 0 && dur > 0
          ? `${(infoSheet.size * 8 / dur / 1e6).toFixed(2)} Mbps` : '';
        const inLists = playlists.filter((l) => l.items.some((x) => itemPath(x) === infoSheet.path))
          .map((l) => l.name);
        const rows: [string, string][] = [
          ['名称', labelFor(infoSheet.path,
            infoSheet.path === current ? currentName : '')],
          ...(remarkOf(remarks, infoSheet.path)
            ? [['原名称', (infoSheet.path === current && currentName)
              || displayName(infoSheet.path)] as [string, string]] : []),
          ['路径', infoSheet.path],
          ...(inLists.length ? [['所在列表', inLists.join('、')] as [string, string]] : []),
          ['文件大小', infoSheet.size > 0 ? formatBytes(infoSheet.size) : '网络资源 / 未知'],
          ...(dur > 0 ? [['时长', formatTime(dur)] as [string, string]] : []),
          ...(bitrate ? [['平均码率', bitrate] as [string, string]] : []),
          ...(info ? [
            ['容器格式', info.format] as [string, string],
            ...(info.width > 0 ? [['分辨率', `${info.width} × ${info.height}`] as [string, string],
              ['视频编码', info.videoCodec] as [string, string]] : []),
            ...(info.audioCodec && info.audioCodec !== '-'
              ? [['音频编码', `${info.audioCodec}${info.sampleRate ? ` · ${info.sampleRate} Hz` : ''}${info.channels ? ` · ${info.channels} 声道` : ''}`] as [string, string]] : []),
          ] : [['编码信息', isCurrent ? '正在打开，稍后再看' : '播放这个视频后可查看分辨率/编码'] as [string, string]]),
        ];
        return (
          <div className="modal-mask" onClick={() => setInfoSheet(null)}>
            <div className="modal info-sheet" onClick={(e) => e.stopPropagation()}>
              <h3>媒体信息</h3>
              <div className="info-rows">
                {rows.map(([k, v]) => (
                  <div key={k} className="info-row">
                    <span className="info-key">{k}</span>
                    <span className="info-value" title={v}>{v}</span>
                  </div>
                ))}
              </div>
              <div className="modal-actions">
                <button className="primary" onClick={() => setInfoSheet(null)}>关闭</button>
              </div>
            </div>
          </div>
        );
      })()}
      {urlOpen && (
        <div className="modal-mask" onClick={() => setUrlOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>打开网址</h3>
            <input autoFocus placeholder="http(s)://…/video.mp4、.m3u8、rtsp://… 或 m3u/txt 直播订阅链接" value={urlText}
              onChange={(e) => setUrlText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && urlText.trim()) { setUrlOpen(false); addAndPlay([urlText.trim()]); } }} />
            <div className="modal-actions">
              <button onClick={() => setUrlOpen(false)}>取消</button>
              <button className="primary" disabled={!urlText.trim()}
                onClick={() => { setUrlOpen(false); addAndPlay([urlText.trim()]); }}>播放</button>
            </div>
          </div>
        </div>
      )}
      {about && (
        <div className="modal-mask" onClick={() => setAbout(null)}>
          <div className="modal about" onClick={(e) => e.stopPropagation()}>
            <div className="about-head"><AppIcon size={56} className="about-icon" />
              <h3>tyt万能播放器</h3></div>
            <p>版本提交：<code>{about.sha}</code>（{about.version}）</p>
            <p>发布页：{about.releaseUrl}</p>
            <p>内核：ijkplayer（程序内 libav 管线，硬解优先）。Windows 没有官方 ijkplayer 内核，本程序不是官方 ijkplayer，而是按 ijkplayer 方式实现的内置管线。</p>
            <p>支持格式：全部视频/音频，共 {MEDIA_EXTS.length} 种扩展名（视频 {VIDEO_EXTS.length} 种、音频 {AUDIO_EXTS.length} 种、播放列表 {MEDIA_EXTS.length - VIDEO_EXTS.length - AUDIO_EXTS.length} 种）；清单外或无扩展名的文件也会按内容探测尝试播放，播不了会明确提示。文件夹扫描只收清单内媒体。</p>
            <p>网络：{proxyInfo}（自动跟随 Windows 系统代理，本地文件不走代理）</p>
            <p>数据目录：{about.dataDir}（卸载保留历史/播放列表）</p>
            <p>诊断日志：{about.logsDir}\player.log（播放卡顿时可直接回传）</p>
            <p>截图：播放中点「📷 截图」或按 Ctrl+S，当前画面按视频原始分辨率存为 PNG 到图片/tyt-player，文件名带片名（备注优先）和时间；外挂字幕正在显示时会一并截入。</p>
            <p>直播订阅源：打开/添加/拖入 m3u 或 txt 直播订阅文件（或在打开网址里粘贴 m3u/txt 订阅链接），会自动新建一个以文件原名命名的列表，保留分组，只显示频道名称，点击频道名播放；同名列表再次导入会更新内容。本地 m3u8 若是单条直播流直接播放，若是频道清单按订阅导入。</p>
            <p>搜索：顶栏搜索框按备注名/文件名/频道名/分组找所有列表与历史里的视频和频道，点击直接播放。播放模式：控制栏切换顺序/列表循环/单曲循环/随机。播放列表条目可拖拽排序，右键可看媒体信息、显示所在目录（打开文件夹并选中视频）。</p>
            <h3 className="about-sub">设置</h3>
            <label className="setting-row">
              <input type="checkbox" checked={prefs.autoplayLast}
                onChange={(e) => savePrefs({ autoplayLast: e.target.checked })} />
              <span>打开程序恢复上一次的视频（暂停待播，点播放从记忆位置续播）</span>
            </label>
            <h3 className="about-sub">快捷键一览</h3>
            <div className="shortcut-rows">
              {([
                ['空格', '播放 / 暂停'], ['← / →', '快退 / 快进 10 秒'],
                ['↑ / ↓', '音量增 / 减'], ['滚轮（画面上）', '音量（全屏同样可用）'],
                ['F 或双击画面', '全屏 / 退出全屏'], ['Esc', '退出全屏 / 关闭弹窗与搜索'],
                ['M', '静音 / 恢复声音'], ['Ctrl+S', '截图'],
                ['搜索框内 ↑↓ + 回车', '选择并播放搜索结果'],
              ] as [string, string][]).map(([k, v]) => (
                <div key={k} className="info-row">
                  <span className="info-key">{k}</span>
                  <span className="info-value">{v}</span>
                </div>
              ))}
            </div>
            <div className="modal-actions">
              <button onClick={() => void window.tyt.openLogDir()}>打开日志目录</button>
              <button className="primary" onClick={() => setAbout(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
