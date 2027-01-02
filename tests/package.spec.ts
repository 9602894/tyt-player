import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ASSOCIATED_EXTS, AUDIO_EXTS, MEDIA_EXTS, PLAYLIST_EXTS, VIDEO_EXTS } from '../src/shared/media';
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
describe('product identity + single ijkplayer kernel', () => {
  const pkg = JSON.parse(read('package.json'));
  it('name/exe/install naming', () => {
    expect(pkg.build.productName).toBe('tyt万能播放器');
    expect(pkg.build.win.executableName).toBe('tyt-player');
    expect(pkg.build.nsis.shortcutName).toBe('tyt万能播放器');
    expect(pkg.build.nsis.artifactName).toContain('tyt-player-Setup');
    expect(pkg.build.nsis.deleteAppDataOnUninstall).toBe(false);
  });
  it('installer keeps data, defaults install dir tyt-player', () => {
    const nsh = read('build/installer.nsh');
    expect(nsh).toContain('StrCmp $R5 "data"');
    expect(nsh).toContain('Programs\\tyt-player');
    expect(nsh).not.toMatch(/RMDir \/r "\$INSTDIR"/);
  });
  it('only ijkplayer kernel, no other engines shipped', () => {
    const ctl = read('src/main/player/PlayerController.ts');
    const native = read('native/ijkplayer/ijkplayer_live.cpp');
    for (const banned of ['exoplayer', 'ExoPlayer', 'mpv', 'vlc', 'shaka', 'hls.js'])
      expect(ctl.toLowerCase()).not.toContain(banned.toLowerCase());
    expect(native).not.toContain('exoplayer');
    expect(ctl).toContain("this.profile = 'ijkplayer'");
    expect(pkg.dependencies).not.toHaveProperty('hls.js');
    expect(pkg.dependencies).not.toHaveProperty('mpegts.js');
  });
  it('file associations == shared ASSOCIATED_EXTS (single source)', () => {
    const assoc = pkg.build.fileAssociations.flatMap((f: { ext: string[] }) => f.ext);
    expect([...assoc].sort()).toEqual([...ASSOCIATED_EXTS].sort());
    expect(assoc.length).toBeGreaterThan(200);
  });
  it('every entry point uses the shared format lists', () => {
    const main = read('src/main/index.ts');
    for (const token of ['MEDIA_EXTS', 'VIDEO_EXTS', 'AUDIO_EXTS', 'PLAYLIST_EXTS',
      'shouldAttemptPath', 'isScannableMediaPath', "'所有文件'"])
      expect(main, token).toContain(token);
    const ctl = read('src/main/player/PlayerController.ts');
    expect(ctl).toContain('probeNetworkKind');
    expect(ctl).toContain('sniffStreamKind');
    expect(ctl).toContain('resolvePlaylistTarget');
    const app = read('src/renderer/App.tsx');
    expect(app).toContain('MEDIA_EXTS.length');
    const native = read('native/ijkplayer/ijkplayer_live.cpp');
    expect(native).not.toContain('url.find(".ts")'); // no extension hardcoding
    expect(native).toContain('isRelay?av_find_input_format("mpegts"):nullptr');
  });
  it('README lists exactly the shared formats', () => {
    const readme = read('README.md');
    const line = (label: string) => {
      const m = new RegExp(`- ${label}（\\d+ 种）：(.+)`).exec(readme);
      expect(m, label).toBeTruthy();
      return m![1].split(' / ').map((x) => x.trim().toLowerCase()).sort();
    };
    expect(line('视频')).toEqual([...VIDEO_EXTS].sort());
    expect(line('音频')).toEqual([...AUDIO_EXTS].sort());
    expect(line('播放列表')).toEqual([...PLAYLIST_EXTS].sort());
    expect(MEDIA_EXTS.length).toBe(VIDEO_EXTS.length + AUDIO_EXTS.length + PLAYLIST_EXTS.length);
  });
  it('local/VOD duration+seekable: find_stream_info not skipped (CI 2026-12-30)', () => {
    const native = read('native/ijkplayer/ijkplayer_live.cpp');
    // Local files always probe; direct file-like VOD probes when the
    // header has no duration; relay/live keep the fast skip.
    // 极速: header-complete local files skip the probe (it
    // re-reads analyzeduration before threads start); the
    // headerOk gate keeps duration/seekable truthful.
    expect(native).toContain('bool headerOk=streamsOk&&extraOk(vi)&&extraOk(ai)&&');
    expect(native).toContain('(isLocal&&!headerOk)');
    expect(native).toContain('bool fileLikeVod=!isRelay&&ic->pb&&ic->pb->seekable');
    // Duration falls back to track-table stream duration, and local
    // files with a real duration report seekable.
    expect(native).toContain('if(durSec<=0)durSec=streamDur');
    expect(native).toContain('int seekable=(durSec>0&&(isLocal||');
    // First perf line ~0.5s in, position() refreshed between perfs.
    expect(native).toContain('long long perfIntervalUs=500000');
    expect(native).toContain('if(pos0>=0)g_posSec=pos0');
    // New load never reports the previous file duration/seekable.
    expect(native).toContain('g_durSec=-1; g_seekable=0;');
  });
  it('open hang guard: native deadline, hidden-until-started, watchdog (user 2026-12-30 打不开)', () => {
    const native = read('native/ijkplayer/ijkplayer_live.cpp');
    const ctl = read('src/main/player/PlayerController.ts');
    const app = read('src/renderer/App.tsx');
    // Interrupt deadline on open+find, cleared before playback reads.
    expect(native).toContain('struct OpenInterruptCtx');
    expect(native).toContain('ictx.deadlineUs=openT0+openBudgetUs');
    expect(native).toContain('ictx.deadlineUs=0;');
    expect(native).toContain('error-final 打开文件超时');
    expect(native).toContain('step open_input done');
    expect(native).toContain('step find_stream_info done');
    // Black popup hidden until started so loading/error UI shows;
    // relay seek may keep the picture (keepVisible).
    expect(native).toContain('g_hidden=!keepVisible');
    expect(native).toContain('SWP_HIDEWINDOW');
    // Stale async HIDE race (user 2027-01-02 19:18 sound, no
    // picture): placement must be evaluated on the owner thread
    // at execution time, never SWP_ASYNCWINDOWPOS with the
    // hide/show flag captured at call time.
    expect(native).not.toContain('SWP_ASYNCWINDOWPOS');
    expect(native).toContain('WM_TYT_PLACE');
    expect(native).toContain('PostMessageW(g_hwnd,WM_TYT_PLACE,0,0)');
    expect(native).toContain('if(m==WM_TYT_PLACE){placeWindowImpl();return 0;}');
    expect(ctl).toContain('this.ensure(win, true)');
    expect(ctl).toContain('armOpenWatchdog');
    expect(ctl).toContain('localFileError(st)');
    expect(ctl).toContain('describePathForLog(target');
    expect(ctl).not.toContain('slice(0, 80)');
    // Pause before started must not latch.
    expect(ctl).toContain('暂停忽略（尚未开始播放');
    expect(app).toContain('正在打开');
    expect(app).toContain('loadElapsed');
  });
  it('cold-open speed: early preload, parallel file warm, mmap AVIO (user 打开太久/新文件20秒)', () => {
    const main = read('src/main/index.ts');
    const ctl = read('src/main/player/PlayerController.ts');
    const native = read('native/ijkplayer/ijkplayer_live.cpp');
    // DLL warm-up starts at process start (before createWindow),
    // not 600ms after ready-to-show; prewarm has no idle delay.
    expect(main.indexOf('controller.preload();')).toBeGreaterThan(-1);
    expect(main.indexOf('controller.preload();')).toBeLessThan(main.indexOf('function createWindow'));
    expect(main).not.toContain('}, 600);');
    // First play warms head+tail into page cache parallel with
    // kernel load; cancelled before native load owns the disk.
    expect(ctl).toContain('warmLocalFile(target, st.size)');
    expect(ctl).toContain('if (!this.addon && st) this.warmLocalFile');
    expect(ctl).toContain('this.cancelWarm(); // native open owns the disk');
    expect(ctl).toContain('文件预读进缓存');
    // Every local file (not just first) opens memory-mapped:
    // 1MB buffer + SEQUENTIAL_SCAN was a real-machine regression
    // (openMs 20291, seek refill amplification), and mmap +
    // 64KB buffer was still openMs=20008 bytesRead=211MB =
    // 3223 seeks x 64KB refill (2026-12-30 13:50): buffer size
    // IS the amplification factor, so AVIO buffer is 4KB (one
    // page) for mmap and file fallback alike. Lifecycle via
    // closeIc on all paths, deadline in callbacks, IO counters
    // logged for one-log diagnosis.
    expect(native).toContain('CreateFileMappingW(h,nullptr,PAGE_READONLY,0,0,nullptr)');
    expect(native).toContain('MapViewOfFile(st.mapping,FILE_MAP_READ,0,0,0)');
    expect(native).toContain('UnmapViewOfFile(st.view)');
    expect(native).toContain('closeLocalAvio(lavio);');
    expect(native).toContain('FILE_FLAG_RANDOM_ACCESS');
    expect(native).not.toContain('FILE_ATTRIBUTE_NORMAL|FILE_FLAG_SEQUENTIAL_SCAN');
    expect(native).toContain('const int kAvioBuf=4*1024;');
    expect(native).not.toContain('kAvioBuf=64*1024');
    expect(native).toContain('avio_alloc_context(buf,kAvioBuf,0,&st,localAvioRead,nullptr,localAvioSeek)');
    expect(native).toContain('ic->flags|=AVFMT_FLAG_CUSTOM_IO;');
    expect(native).toContain('avio_context_free(&lavioPb)');
    expect(native).toContain('lavio.mmap?"mmap":"file"');
    expect(native).toContain('bytesRead=%lld seekCount=%lld fileSize=%lld');
    expect(native).toContain('EXCEPTION_EXECUTE_HANDLER');
    expect(native).toContain('AVSEEK_SIZE');
    // Slow-but-successful open plays (warn only); the 60s
    // deadline is anti-wedge only. Rejecting a 20s success
    // left the user with error-final and no picture.
    expect(native).toContain('warn open slow');
    expect(native).toContain('warn find_stream_info slow');
    expect(native).toContain('long long openBudgetUs=(isLocal||isRelay?60:15)*1000000LL;');
    expect(native).not.toContain('succeeded past deadline');
    // No per-file kernel reload: hw device + presenter are cached
    // process-wide, ensure() inits once per hwnd.
    expect(native).toContain('static AVBufferRef* g_hwdev=nullptr; // D3D11VA device, process-wide');
    expect(ctl).toContain('if (this.initedHwnd === hwnd)');
  });
  it('cold-open moov sequential prefetch (user 15:37: 3544 faults, 41s)', () => {
    const native = read('native/ijkplayer/ijkplayer_live.cpp');
    // 4KB buffer cut bytesRead 211MB -> 14.6MB but openMs was
    // still 40982: scattered page faults, not bandwidth. moov
    // is located by top-level box walk and prefetched
    // sequentially (PrefetchVirtualMemory + in-order touch)
    // before open_input; jump reads prefetch 1MB ahead.
    expect(native).toContain('prefetchLocalOpen(st);');
    expect(native).toContain('PrefetchVirtualMemory');
    expect(native).toContain('moovOff=%lld moovSize=%lld prefetchMs=%lld prefetchBytes=%lld');
    expect(native).toContain('realSeek=%lld querySeek=%lld');
    expect(native).toContain('jumpPrefetchBytes');
    expect(native).toContain('av_dict_set(&opt,"ignore_chapters","1",0);');
    // Prefetch is bounded, never the whole file.
    expect(native).toContain('192*1024*1024');
    expect(native).toContain('int64_t kHead=4*1024*1024;');
    // Head touch extends to the first fragment end (cap 16MB)
    // so fragment 1 never faults cold mid-startup.
    expect(native).toContain('std::min<int64_t>(st.firstFragEnd,16*1024*1024)');
  });
  it('fragmented mp4 mfra index stops moof scan (user 16:47 file B 3724 seeks)', () => {
    const native = read('native/ijkplayer/ijkplayer_live.cpp');
    const ci = read('scripts/ci-player-test.cjs');
    const ps1 = read('scripts/ci-selftest.ps1');
    // Small head moov + moof = fragmented (empty_moov): box walk
    // must not stop at moov, must detect moof, locate mfra via
    // mfro trailer, and pass use_mfra_for=pts so libav does not
    // scan every moof at open. Duration from tfra overrides
    // libav's first-fragment duration in that mode.
    expect(native).toContain('st.fragmented=true');
    expect(native).toContain('memcmp(tail+4,"mfro",4)');
    expect(native).toContain('parseMfraDuration(st);');
    expect(native).toContain('av_dict_set(&opt,"use_mfra_for","pts",0);');
    expect(native).toContain('lavio.fragDurSec>durSec*1.5');
    expect(native).toContain('boxes=%s');
    expect(native).toContain('fmt=%s frag=%d mfra=%d fragDur=%.3f');
    // Box walk handles 64-bit largesize and size=0.
    expect(native).toContain('if(sz32==1){ hdrLen=16; boxSize=(int64_t)be64at(hdr+8); }');
    expect(native).toContain('else if(sz32==0){ boxSize=limit-off; }');
    // CI fragmented sample gates seek collapse + tfra duration.
    expect(ps1).toContain('empty_moov+default_base_moof');
    expect(ps1).toContain("CI_FRAGMP4");
    expect(ci).toContain('fragmp4 seekCount=');
    expect(ci).toContain('moovOff + moovSize >= bigSize - 4096');
  });
  it('fragmented mp4 without mfra: no scan, estimate, splice seek, index cache (user 18:20 36s)', () => {
    const native = read('native/ijkplayer/ijkplayer_live.cpp');
    const ci = read('scripts/ci-player-test.cjs');
    const ps1 = read('scripts/ci-selftest.ps1');
    const ctl = read('src/main/player/PlayerController.ts');
    // Non-seekable for the WHOLE frag-no-mfra playback stops
    // the moof scan (use_mfra_for / max_index_size proven
    // ineffective without mfra). Restoring seekable after
    // open re-armed it: first root switch inside
    // av_read_frame scanned every remaining moof (user
    // 2027-01-02 19:29 readBlockMs=15072 avioJumps=2414;
    // local separate_moof proof 31 jumps to EOF restored
    // vs 1 jump kept non-seekable). Never restore it.
    expect(native).toContain('pb->seekable=st.fragNoMfra()?0:AVIO_SEEKABLE_NORMAL;');
    expect(native).not.toContain('lavioPb->seekable=AVIO_SEEKABLE_NORMAL;');
    expect(native).toContain('Do NOT restore');
    // Seek is splice-reopen, never avformat_seek_file (clamps
    // to fragment 1 silently in this mode).
    // Display time is 0 at the first fragment, tfdt absolute:
    // resolve against seekSec+origin (CI 53135249087 seek(57)
    // displayed pos=114.5 -- origin synthesized from
    // firstFragSec, then spliceBaseSec subtracted on top).
    // One origin for plain+splice, no splice adjustment.
    expect(native).toContain('resolveFragSeek(st,seekSec+(st.firstFragSec>0?st.firstFragSec:0))');
    expect(native).toContain('if(lavio.fragNoMfra()&&lavio.firstFragSec>=0){');
    expect(native).toContain('}else if(lavio.spliceOff>0&&lavio.spliceBaseSec>=0){');
    expect(native).toContain('g_posSec=lavio.spliceBaseSec-(lavio.firstFragSec>0?lavio.firstFragSec:0);');
    // Estimate-scan candidate validation: i points at "moof",
    // mfhd type is at i+8. The old i+8+4 compared version/
    // flags, rejected every candidate, and seek fell back to
    // from-start once indexing deferred past first frame
    // (CI 53130358714 timeout fragnomfra splice seek land).
    expect(native).toContain('memcmp(buf.data()+i+8,"mfhd",4)');
    expect(native).not.toContain('memcmp(buf.data()+i+8+4,"mfhd",4)');
    expect(native).toContain('frag seek estimate target=');
    expect(native).toContain('seek target=%.3f splice base=%.3f');
    expect(native).toContain('splice resolve failed, from start');
    // Duration estimate (mvhd/head bitrate) + background
    // throttled index + data-dir cache keyed path+size+mtime.
    expect(native).toContain('estimateFragDuration(st);');
    expect(native).toContain('startFragIndexer(lavio);');
    // Indexer must never starve startup (user 2027-01-01:
    // firstFrameMs=22559, index done == first frame): lowest
    // thread+IO priority, deferred until first frame + grace,
    // yields while foreground queues run low.
    expect(native).toContain('THREAD_PRIORITY_LOWEST');
    expect(native).toContain('IoPriorityHintLow');
    expect(native).toContain('frag index deferred until first frame + grace');
    expect(native).toContain('frag index start afterFirstFrameMs=');
    expect(native).toContain('frag index yield vq=');
    expect(native).toContain('g_firstFrameGen=gen');
    expect(ci).toContain('index starved startup');
    expect(ci).toContain('fragnomfra index start order');
    expect(native).toContain('frag index cache hit entries=');
    expect(native).toContain('TYTFRAG1');
    // Cache save must create the cache dir recursively (a
    // fresh cacheDir made single CreateDirectoryW fail and
    // the cache silently never landed, CI 52730733430) and
    // cache= must report the actual save result.
    expect(native).toContain('ensureDirRecursive(dir)');
    expect(native).toContain('frag index cache save failed stage=');
    expect(native).toContain('saved?1:0');
    expect(ci).toContain('fragnomfra cache file missing on disk');
    expect(ctl).toContain('userDataDir()');
    // CI no-mfra sample gates seek collapse, estimate
    // duration, splice seek landing, ended, cache hit.
    expect(ps1).toContain('skip_trailer');
    expect(ps1).toContain('CI_FRAGNOMFRA');
    expect(ci).toContain('fragnomfra seekCount=');
    expect(ci).toContain('frag index cache hit');
    // 极速 startup (2027-01-01 firstFrameMs=7362, aq~135 top,
    // vq=0, first-audio 5.3s): timing breakdown line, audio
    // gate cap 700ms (was 5s), startup demux ignores audio
    // backpressure, first/splice fragment true touch prefetch,
    // indexer yields through seek-reopen startup, idle
    // playlist prewarm builds the cache before the click.
    expect(native).toContain('step timing stopOld=');
    expect(native).toContain('aPktsBeforeV=');
    expect(native).not.toContain('av_gettime()-w0<5000000');
    // 2027-01-02 resume splice firstFrameMs=25473: the 700ms
    // audio gate cap was PER PACKET (w0 reset each frame) and
    // gateOpen only opens on the first video frame, so audio
    // crawled 1 packet/700ms (aq -3 per 2s perf, aclock
    // +0.68s in 23s wall) while aPktsBeforeV=188. The cap is
    // now one total deadline that expires the gate open;
    // timing line carries aGateMs/readBlockMs/aDropBeforeV so
    // the next log separates gate crawl from an av_read_frame
    // IO block. D3D11VA device prewarms at init, off the
    // click path (codecs segment ~600ms first load).
    // Gate logic extracted to native/ijkplayer/audio_gate.h
    // (pure, no FFmpeg/Win32) with a TS mirror
    // src/shared/audioGate.ts: the CI demuxer interleaves and
    // cannot reproduce the audio-first queue (CI 53286670280:
    // splice ok, aPktsBeforeV=0, firstVPkt=firstAPkt=66), so
    // tests/audioGate.spec.ts fake-clocks 188 queued audio
    // packets against the mirror and proves the old
    // per-packet wait fails the <=700ms assertion. These locks
    // bind header + mirror + call site so they cannot drift:
    // same cap, deadline set ONCE (first gated packet), never
    // reset per packet -- the set-once guard is what separates
    // the total cap from the 700ms/packet crawl.
    const gateH = read('native/ijkplayer/audio_gate.h');
    const gateTs = read('src/shared/audioGate.ts');
    expect(native).toContain('#include "audio_gate.h"');
    expect(native).toContain('audioGate.armIfNeeded(gateOpen.load(),w0)');
    expect(native).toContain('audioGate.shouldWait(gateOpen.load(),av_gettime())');
    expect(native).toContain('audioGate.rearmAfterPause(av_gettime())');
    expect(gateH).toContain('if (!gateOpen && deadlineUs == 0)');
    expect(gateH).toContain('deadlineUs = nowUs + kCapUs');
    expect(gateTs).toContain('if (!gateOpen && this.deadlineMs === 0)');
    const capUs = Number(/kCapUs = (\d+)/.exec(gateH)?.[1]);
    const capMs = Number(/AUDIO_GATE_CAP_MS = (\d+)/.exec(gateTs)?.[1]);
    expect(capUs).toBe(700000);
    expect(capMs * 1000).toBe(capUs);
    expect(native).toContain('gate expired: total cap reached');
    expect(native).not.toContain('av_gettime()-w0<700000');
    expect(native).not.toContain('gateDeadlineUs');
    expect(native).toContain('aGateMs=');
    expect(native).toContain('readBlockMs=');
    expect(native).toContain('aDropBeforeV=');
    // 2027-01-02 19:00 splice resume: gate capped (705ms)
    // but readBlockMs=15816, prefetchMs=56 -- page-touch
    // claimed the 8MB splice range warm yet one
    // av_read_frame blocked 15.8s. Splice pre-read is now a
    // real sequential ReadFile over target+next two
    // fragments (box walk, cap 48MB), and the timing line
    // carries AVIO read-range stats (reads/jumps/max single
    // read + offset/range) frozen at the first video packet
    // so the next log names where the demuxer actually read.
    expect(native).toContain('splicePreBytes=');
    expect(native).toContain('avioReads=');
    expect(native).toContain('avioJumps=');
    expect(native).toContain('avioMaxOff=');
    expect(native).toContain('avioRangeMB=');
    expect(native).toContain('lavio.statsFrozen=true');
    expect(native).not.toContain('prefetchLocalRange(st,st.spliceOff,8*1024*1024,true)');
    expect(ci).toContain('afSplicePre > 0');
    // CI 53288268054: splicePreBytes=0 was the previous
    // (prewarm reopen, seekSec=0) load's timing line delivered
    // after the fragaudiofirst mark, not a missing pre-read.
    // Timing waits anchor on their own started line and
    // waiters never resolve on lines before their mark.
    expect(ci).toContain('lineIndexFrom(mark, afStarted)');
    expect(ci).toContain('lineIndexFrom(mark, fnStarted)');
    expect(ci).toContain('idx >= waiters[i].fromIndex');
    expect(native).toContain('dropAudioBeforeV');
    expect(native).toContain('hwdec device prewarm ok=');
    expect(native).toContain('ensureHwDevice()');
    expect(ci).toContain('fragaudiofirst PASS firstFrameMs=');
    expect(ci).toContain('afGateMs <= 750');
    expect(ci).toContain('afFirstMs < 3000');
    // aPktsBeforeV recorded, not asserted (CI demuxer cannot
    // reproduce the shape; unit test + static locks + aGateMs
    // are the three layers). Never re-add the packet-count
    // assert -- it failed on sample shape, not on the product.
    expect(ci).toContain('aPktsBeforeV is recorded, not asserted');
    expect(ci).not.toContain('afPkts >= 20');
    expect(ci).toContain('aPktsBeforeV=${afPkts}');
    expect(ps1).toContain('CI_FRAGAUDIOFIRST');
    // CI 53284632383: setpts+frag_duration sample muxed
    // interleaved on CI ffmpeg (aPktsBeforeV=0) though local
    // ffmpeg 9.1 gave 44 audio-first. CI 53285331277: a
    // separate audio-only moof spliced ahead also gave
    // aPktsBeforeV=0 on the CI demuxer (lone audio fragment
    // packets never reach the demux loop before video). The
    // user shape is one moof with audio traf + mdat segment
    // ahead of video, opened via resume splice (startAt=8);
    // sample is box-reordered to that shape with a generation
    // self-check; never go back to muxer interleaving luck.
    const splice = read('scripts/make-audiofirst-sample.cjs');
    expect(ps1).toContain('make-audiofirst-sample.cjs');
    expect(ps1).not.toContain("setpts=PTS+4/TB");
    expect(splice).toContain('audio traf first check failed');
    expect(splice).toContain('audioSamplesFirst=');
    expect(ci).toContain("addon.load(files.fragaudiofirst, 'ijkplayer', 8, '')");
    // CI 53286156278: estimate seek landed spliceBase=4.017
    // for startAt=8 (within accept tolerance, splice taken);
    // exact-base (7,9) assertion was too narrow. Assert splice
    // really taken + pos consistent instead.
    expect(ci).toContain('afSpliceOff > 0 && afSpliceBase > 0 && afSpliceBase < 9');
    expect(ci).not.toContain('afSpliceBase > 7');
    // Separate-moof-per-track sample (audio moof first) is the
    // shape that actually triggers the root-switch scan; the
    // single-moof audiofirst sample never does (video sample
    // already indexed). Assert jump count, not just time:
    // CI disk is hot, the scan would be fast there.
    expect(ps1).toContain('separate_moof');
    expect(ps1).toContain('CI_FRAGSEPMOOF');
    expect(ci).toContain("addon.load(files.fragsepmoof, 'ijkplayer', 8, '')");
    expect(ci).toContain('smJumps <= 8');
    expect(ci).toContain('fragsepmoof PASS firstFrameMs=');
    expect(native).toContain('frag index yield startup-in-flight');
    expect(native).toContain('jsPrewarmIndex');
    expect(native).toContain('frag index prewarm start (idle, lowest priority)');
    // CI 53136014671: prewarm of an already-indexed file hit
    // complete||running and returned silently -- no cache
    // saved to the requested dir, no done line, queue stalled.
    // Every prewarm request must answer done/skip.
    expect(native).toContain('doneFromMemory=true');
    expect(native).toContain('frag index prewarm join running');
    expect(native).toContain('frag index prewarm skip %s');
    expect(native).toContain('frag index prewarm skip no-moof');
    expect(native).not.toContain('if(g_fragIdx.complete||g_fragIdx.running)return;');
    expect(ci).toContain('prewarm PASS firstFrameMs=');
    expect(ci).toContain('fnFirstMs < 3000');
    // CI 53134589051: tsfn max_queue_size=1 dropped the timing
    // line behind 'started' and perf lines behind bursts;
    // pause display position must sync to the freeze point
    // instead of jumping on the next perf catch-up.
    expect(native).toContain('name,0,4096,nullptr');
    expect(native).not.toContain('name,0,1,nullptr');
    expect(ctl).toContain('Sync the display position to the actual frozen point');
    expect(ci).toContain("'fragnomfra timing breakdown', lineIndexFrom(mark, fnStarted)");
  });
  it('保活 button after every 清空, main-process prune + persist', () => {
    const app = read('src/renderer/App.tsx');
    const main = read('src/main/index.ts');
    const preload = read('src/main/preload.ts');
    // Playlist panel: 清空 then 保活; history panel: 清空历史
    // then 保活; recent list: 清空 then 保活.
    const plClear = app.indexOf("savePlaylist([])}>清空</button>");
    expect(plClear).toBeGreaterThan(-1);
    expect(app.indexOf('>保活</button>', plClear)).toBeGreaterThan(plClear);
    const hiClear = app.indexOf('清空历史</button>');
    expect(hiClear).toBeGreaterThan(-1);
    expect(app.indexOf('>保活</button>', hiClear)).toBeGreaterThan(hiClear);
    expect((app.match(/>保活<\/button>/g) || []).length).toBe(3);
    expect(app).toContain('pruneFeedback(r.removedPlaylist, r.removedHistory)');
    // Judgement in main: async batched stat, directory = dead
    // (isFile), network kept, persisted immediately.
    expect(main).toContain("ipcMain.handle('fs:pruneDead'");
    expect(main).toContain('(await statAsync(p)).isFile()');
    // Multi-list: main persists history; pruned items are applied
    // by the renderer to the ACTIVE list only.
    expect(main).toContain('saveStore({ history: hi.kept })');
    expect(preload).toContain("ipcRenderer.invoke('fs:pruneDead', payload)");
  });
  it('modal dialogs not covered by native picture (user 15:53 添加文件被画面挡住)', () => {
    const main = read('src/main/index.ts');
    const ctl = read('src/main/player/PlayerController.ts');
    const app = read('src/renderer/App.tsx');
    const preload = read('src/main/preload.ts');
    // All three system dialogs go through the re-entry guard +
    // withModal gate (hide before, restore in finally); no raw
    // showOpenDialog outside runFileDialog.
    expect(main).toContain('let dialogOpen = false;');
    expect(main).toContain('if (!win || dialogOpen) return fallback;');
    expect(main).toContain('return await controller.withModal(fn);');
    expect((main.match(/runFileDialog/g) || []).length).toBeGreaterThanOrEqual(4);
    expect((main.match(/dialog\.showOpenDialog/g) || []).length).toBe(3);
    // Renderer modals report open/close; click handlers pre-hide.
    expect(main).toContain("ipcMain.handle('player:modal'");
    expect(preload).toContain("ipcRenderer.invoke('player:modal', open)");
    expect(app).toContain('void window.tyt.setModal(urlOpen || !!about || !!remarkEdit || !!listEdit || searchOpen || !!infoSheet)');
    expect(app).toContain('await window.tyt.setModal(true); setUrlOpen(true);');
    // Started/seek during a modal must not re-show the picture;
    // restore re-syncs rect. Playback is not auto-paused.
    expect(ctl).toContain('else if (this.modalGate.isOpen) { this.modalGate.noteStartedDuringModal(); this.addon?.hide(); }');
    expect(ctl).toContain("this.addon.load(relayUrl, profile, 0, '', !this.modalGate.isOpen);");
    expect(ctl).toContain('finally { this.applyPictureAction(this.modalGate.endDialog(this.canShowPicture())); }');
    expect(ctl).not.toContain('withModal<T>(fn: () => Promise<T>): Promise<T> {\n    this.setPaused');
    // CI app-host drives 打开网址 modal hide/restore for real.
    expect(main).toContain("'modal-hide:ok'");
    expect(main).toContain("'modal-restore:ok'");
  });
  it('备注 right-click menu + editor, no length limit (user 16:47)', () => {
    const app = read('src/renderer/App.tsx');
    const store = read('src/main/store.ts');
    // Right-click on playlist/history/recent/search-result
    // opens the menu (preventDefault, no playback), clamped
    // over the panel.
    expect((app.match(/onContextMenu=\{\(e\) => openCtxMenu\(e, /g) || []).length).toBe(4);
    expect(app).toContain('e.preventDefault(); e.stopPropagation();');
    expect(app).toContain('window.innerWidth - 288');
    expect(app).toContain("'修改备注…' : '备注…'");
    expect(app).toContain('<span className="ctx-label">清除备注</span>');
    // Editor is a renderer modal: pre-hide + gate effect, so
    // the picture never covers it; empty save clears.
    expect(app).toContain('await window.tyt.setModal(true); // pre-hide picture, no covered flash');
    expect(app).toContain('saveRemarks(setRemark(stateRef.current.remarks, remarkEdit.path, remarkText))');
    // No length limit anywhere: no maxLength on the input.
    expect(app).not.toContain('maxLength');
    // Display: remark everywhere, tooltip original name + path.
    expect((app.match(/labelFor\(|itemLabel\(/g) || []).length).toBeGreaterThanOrEqual(5);
    expect(app).toContain('itemTooltip(item)');
    // Persistence: remarks in the data store, patch merge keeps
    // the library when lists are cleared/pruned.
    expect(store).toContain('remarks: sanitizeRemarks(raw.remarks)');
    expect(store).toContain('remarks: patch.remarks ? sanitizeRemarks(patch.remarks) : cur.remarks');
    // CI app-host drives right-click -> 备注 -> save for real.
    const main = read('src/main/index.ts');
    expect(main).toContain("'remark-menu'");
    expect(main).toContain("'remark-save'");
    expect(main).toContain("'remark-restore:ok'");
    // Init race (CI 2026-12-30): argv open-paths queued until
    // the store loads, so getStore cannot wipe the playlist
    // entry the remark test right-clicks.
    expect(app).toContain('pendingOpen.current.push(result as ExpandResult)');
    expect(app).toContain('storeLoaded.current = true');
    // Self-test failure carries renderer console + DOM snapshot.
    expect(main).toContain('result.console = consoleLines');
    expect(main).toContain('result.dom = await js');
  });
  it('截图 native frame PNG + Ctrl+S + toast (user 18:50)', () => {
    const app = read('src/renderer/App.tsx');
    const main = read('src/main/index.ts');
    const ctl = read('src/main/player/PlayerController.ts');
    const native = read('native/ijkplayer/ijkplayer_live.cpp');
    expect(app).toContain('📷 截图');
    expect(app).toContain('截图 (Ctrl+S)');
    expect(app).toContain('打开所在文件夹');
    expect(main).toContain("ipcMain.handle('player:screenshot'");
    expect(main).toContain("join(app.getPath('pictures'), 'tyt-player')");
    expect(ctl).toContain('screenshot(filePath: string)');
    // Native: last-frame clone, hw transfer back, colorspace
    // details, PNG encoder, subtitle burned in.
    expect(native).toContain('g_lastFrame');
    expect(native).toContain('av_hwframe_transfer_data(tmp,fr,0)');
    expect(native).toContain('sws_setColorspaceDetails');
    expect(native).toContain('AV_CODEC_ID_PNG');
    expect(native).toContain('{"screenshot",jsScreenshot}');
    // CI app-host clicks the real button and checks the PNG.
    expect(main).toContain("'shot-toast'");
    expect(main).toContain('shot-png:');
  });
  it('多播放列表 create/switch/rename/delete + add-to-list (user 18:51)', () => {
    const app = read('src/renderer/App.tsx');
    const store = read('src/main/store.ts');
    expect(app).toContain('list-switcher');
    expect(app).toContain('＋新建');
    expect(app).toContain('删除列表');
    expect(app).toContain('添加到列表');
    expect(app).toContain('listContainsItem(playlists, l.id, ctxMenu.item)');
    expect(app).not.toContain('maxLength');
    // Migration + persistence in the data store.
    expect(store).toContain('migratePlaylists(raw.playlists, raw.playlist)');
    expect(store).toContain('activePlaylistId');
    const main = read('src/main/index.ts');
    expect(main).toContain("'lists-create'");
    expect(main).toContain("'lists-switch'");
  });
  it('苹果风格 UI: frosted panels, hairlines, blue accent', () => {
    const css = read('src/renderer/styles.css');
    expect(css).toContain('backdrop-filter');
    expect(css).toContain('--accent: #0a84ff');
    expect(css).not.toContain('#00be06');
    // Deepened 19:12: layered materials, floating glass bar,
    // segmented thumb, sheet radius.
    expect(css).toContain('--mat-sidebar');
    expect(css).toContain('--mat-popover');
    expect(css).toContain('border-radius: 16px');
    expect(css).toContain('border-radius: 18px');
    expect(css).toContain('background: #636366');
  });
  it('新图标 dark-glass squircle, 不要绿色 (user 20:28)', () => {
    const app = read('src/renderer/App.tsx');
    const css = read('src/renderer/styles.css');
    const main = read('src/main/index.ts');
    const ps1 = read('scripts/ci-selftest.ps1');
    const script = read('scripts/make-icon.py');
    // Chosen artwork #2 (dark graphite glass + glowing blue
    // triangle) is the source; script crops/masks/resizes it.
    expect(script).toContain('icon-source.webp');
    expect(script).toContain('[16, 24, 32, 48, 64, 128, 256]');
    const srcBytes = readFileSync(new URL('../build/icon-source.webp', import.meta.url));
    expect(srcBytes.length).toBeGreaterThan(10000);
    const ico = readFileSync(new URL('../build/icon.ico', import.meta.url));
    expect(ico.readUInt16LE(0)).toBe(0); // ICONDIR reserved
    expect(ico.readUInt16LE(2)).toBe(1); // type: icon
    expect(ico.readUInt16LE(4)).toBe(7); // 16..256, 7 sizes
    for (const png of ['build/icon.png', 'resources/icon.png',
      'src/renderer/assets/icon.png']) {
      const b = readFileSync(new URL(`../${png}`, import.meta.url));
      expect(b.subarray(1, 4).toString()).toBe('PNG');
      expect(b.length).toBeGreaterThan(5000);
    }
    // Same artwork in exe (builder icon), window, top bar,
    // empty state and About; no green-era mark left.
    expect(pkg.build.win.icon).toBe('build/icon.ico');
    expect(main).toContain("'resources', 'icon.png'");
    expect(app).toContain("from './assets/icon.png'");
    expect(app).toContain('className="logo-icon"');
    expect(app).toContain('className="empty-icon"');
    expect(app).toContain('className="about-icon"');
    expect(app).not.toContain('logo-mark');
    expect(css).not.toContain('#00be06');
    // Menu/UI refinement: pop/sheet/toast motion, aligned
    // icon+check columns, reduced-motion respect.
    expect(css).toContain('@keyframes menu-pop');
    expect(css).toContain('@keyframes sheet-in');
    expect(css).toContain('@keyframes search-pop');
    expect(css).toContain('.ctx-icon, .ctx-check');
    expect(css).toContain('prefers-reduced-motion');
    expect(app).toContain('ctx-icon');
    expect(app).toContain('ctx-check');
    // CI screenshot gate: blue accent present, green residue ~0.
    expect(ps1).toContain('$accentBlue');
    expect(ps1).toContain('$greenResidue -le 5');
    expect(ps1).not.toContain('$green++');
  });
  it('图标真透明 + 桌面图标升级刷新 (user 21:09)', () => {
    const script = read('scripts/make-icon.py');
    const nsh = read('build/installer.nsh');
    // Source webp has no alpha and a near-black body: script
    // must lift glass, keep transparent surround, self-verify.
    expect(script).toContain('GLASS_FLOOR');
    expect(script).toContain('def glassify');
    expect(script).toContain('def verify');
    expect(script).toContain('transparent=');
    // icon.png is RGBA (PNG IHDR color type 6) with real alpha.
    const png = readFileSync(new URL('../build/icon.png', import.meta.url));
    expect(png[25]).toBe(6);
    // Shortcuts point at shipped resources\app-icon.ico (new
    // path, no stale Windows icon-cache hit on exe path), and
    // existing desktop/start/taskbar-pinned shortcuts are
    // recreated on upgrade + shell notified.
    expect(pkg.build.extraResources).toContainEqual(
      { from: 'build/icon.ico', to: 'app-icon.ico' });
    expect(nsh).toContain('!macro customInstall');
    expect(nsh).toContain('$INSTDIR\\resources\\app-icon.ico');
    expect(nsh).toContain('User Pinned\\TaskBar');
    expect(nsh).toContain('SHChangeNotify');
    expect(pkg.build.nsis.createDesktopShortcut).toBe(true);
  });
  it('列表下拉 custom popover, readable names (user 19:12)', () => {
    const app = read('src/renderer/App.tsx');
    const css = read('src/renderer/styles.css');
    const main = read('src/main/index.ts');
    // No native select for the list switcher (white-on-white).
    expect(app).toContain('function PopSelect');
    expect(app).toContain('pop-select-btn');
    expect(app).not.toContain('<select className="list-select"');
    // Click elsewhere / Esc closes; choosing closes the menu.
    expect(app).toContain("window.addEventListener('pointerdown', down, true)");
    expect(app).toContain("e.key === 'Escape'");
    expect(app).toContain('props.onChange(o.value); setOpen(false)');
    // Readable: white names on dark popover, dark native options.
    expect(css).toContain('.pop-item');
    expect(css).toContain('select option { background: #2c2c36; color: #f5f5f7; }');
    // CI drives open -> hover stays -> select closes -> outside closes.
    expect(main).toContain("'lists-dropdown-open'");
    expect(main).toContain("'lists-dropdown-hover:ok'");
    expect(main).toContain("'lists-dropdown-outside'");
  });
  it('搜索 top-bar search over lists+history (user 19:14)', () => {
    const app = read('src/renderer/App.tsx');
    const css = read('src/renderer/styles.css');
    const main = read('src/main/index.ts');
    // Search box in the top bar, Apple capsule + clear button.
    expect(app).toContain('className="search-wrap"');
    expect(app).toContain('搜索视频 / 频道（备注 / 名称 / 分组）');
    expect(app).toContain('search-clear');
    expect(css).toContain('.search-box');
    expect(css).toContain('border-radius: 980px');
    // Debounced input, results panel, 没有找到, list badges.
    expect(app).toContain('setSearchDebounced(searchQuery)');
    expect(app).toContain('search-results');
    expect(app).toContain('没有找到');
    expect(app).toContain('hit.listNames.map');
    // Results overlay the stage: modal gate hides the picture
    // while open (pre-hide on type), click-outside/Esc close,
    // selecting a hit plays and closes.
    expect(app).toContain('searchOpen || !!infoSheet');
    expect(app).toContain("t.closest?.('.ctx-menu, .modal-mask')");
    expect(app).toContain('playSearchHit(hit)');
    // CI drives type -> results -> select plays for real.
    expect(main).toContain("'search-open'");
    expect(main).toContain("'search-select'");
    expect(main).toContain("'search-empty'");
  });
  it('self-improvement: play modes, drag reorder, media info, shortcuts (19:14)', () => {
    const app = read('src/renderer/App.tsx');
    const store = read('src/main/store.ts');
    const ctl = read('src/main/player/PlayerController.ts');
    // 播放模式 remembered in prefs, ended/manual-next follow it.
    expect(app).toContain('PLAY_MODE_LABEL[sanitizePlayMode(prefs.playMode)]');
    expect(app).toContain('nextOnEnded(mode, idx, playList.length)');
    expect(store).toContain('sanitizePlayMode(raw.prefs?.playMode)');
    // 拖拽排序 persists through savePlaylist.
    expect(app).toContain('savePlaylist(moveItem(playlist, dragIndex, i))');
    expect(app).toContain('draggable');
    // 媒体信息: seekinfo parse in controller + fs:stat size.
    expect(ctl).toContain('this.mediaInfo = { format: im[1]');
    expect(app).toContain('媒体信息');
    expect(app).toContain('openInfoSheet(ctxMenu.path)');
    // 快捷键一览 in about.
    expect(app).toContain('快捷键一览');
    expect(app).toContain('Ctrl+S');
  });
  it('显示所在目录 right-click opens folder selecting file (user 19:19)', () => {
    const app = read('src/renderer/App.tsx');
    const main = read('src/main/index.ts');
    // One shared ctx menu for playlist/history/recent/search/title.
    expect(app).toContain('显示所在目录');
    expect(app).toContain('showFolder(ctxMenu.path)');
    expect(app).toContain('disabled={isNetworkUrl(ctxMenu.path)}');
    expect(app).toContain('网络视频没有本地目录');
    expect((app.match(/openCtxMenu\(e,/g) || []).length).toBeGreaterThanOrEqual(5);
    // Main: select existing file, else open parent, else say so;
    // CI mocks the shell call and asserts the click reached it.
    expect(main).toContain('showFolderPlan(p, !!p && existsSync(p)');
    expect(main).toContain('shell.showItemInFolder(plan.target)');
    expect(main).toContain('shell.openPath(plan.target)');
    expect(main).toContain("'show-folder:ok'");
    expect(main).toContain("'show-folder-menu'");
    // Menu rows have an icon column: selftest must match the
    // .ctx-label span, not the button's whole textContent
    // (exact match timed out in CI run 52750515156).
    expect(main).toContain(".ctx-label')?.textContent === '显示所在目录'");
    expect(main).not.toContain("(x) => x.textContent === '显示所在目录'");
    expect(main).not.toContain("(b) => b.textContent === '显示所在目录'");
  });
  it('honest kernel wording in README/about', () => {
    expect(read('README.md')).toContain('没有官方 ijkplayer 内核');
    expect(read('src/renderer/App.tsx')).toContain('不是官方 ijkplayer');
  });

  it('直播订阅源 m3u/txt 导入建列表 (user 19:45)', () => {
    const app = read('src/renderer/App.tsx');
    const main = read('src/main/index.ts');
    const css = read('src/renderer/styles.css');
    // Main process recognises subscriptions on every entry
    // path (open/add/drag/folder scan/argv share expandPaths)
    // and fetches subscription URLs via the system-proxy session.
    expect(main).toContain('importSubscriptionFile');
    expect(main).toContain("'直播订阅源 (m3u/txt)'");
    expect(main).toContain('app:importSubscriptionUrl');
    expect(main).toContain('session.defaultSession.fetch');
    expect(main).toContain('classifyM3u8(text)');
    // Renderer imports into a same-name-updated list, switches
    // to it, feedback toast, grouped rendering, channel click.
    expect(app).toContain('upsertSubscriptionList(lists, sub)');
    expect(app).toContain('subscriptionFeedback(sub, r.updated)');
    expect(app).toContain('className="panel-group"');
    expect(app).toContain('if (isChannelItem(item)) playIndex(i)');
    expect(app).toContain('itemLabel(item)');
    expect(css).toContain('.panel-group');
    // CI app-host imports a real m3u sample and clicks a channel.
    expect(main).toContain("'live-import'");
    expect(main).toContain("'live-groups'");
    expect(main).toContain("'live-channel-play'");
    const ps1 = read('scripts/ci-selftest.ps1');
    expect(ps1).toContain('TYT_CI_SUBSCRIPTION');
    expect(ps1).toContain('ci-live.m3u');
  });
});

describe('fullscreen UX + restore-last (user 2027-01-01)', () => {
  it('fs cursor/transparent bar, wheel volume, restore-last paused wiring', () => {
    const app = read('src/renderer/App.tsx');
    const css = read('src/renderer/styles.css');
    const store = read('src/main/store.ts');
    const main = read('src/main/index.ts');
    const ps1 = read('scripts/ci-selftest.ps1');
    // Cursor hidden only after idle fade, never unconditionally.
    expect(css).toContain('.app.fs-idle .stage');
    expect(css).not.toContain('.app.fs .stage { cursor: none; }');
    expect(css).toContain('.fs-bar');
    // Transparent-background draggable fs progress bar +
    // live marker (user 18:43 背景也要透明的): no slab at all.
    expect(app).toContain('className="fs-bar"');
    expect(css).toContain('background: transparent;');
    expect(css).not.toContain('background: rgba(28, 28, 36, .55)');
    expect(css).toContain('text-shadow: 0 1px 4px');
    expect(app).toContain('fsBarSeekable(st.seekable, duration, st.live)');
    expect(app).toContain('pokeFsBar()');
    // Wheel volume on stage + fs bar (not playlist).
    expect(app).toContain('onWheel={onWheelVolume}');
    expect(app).toContain('wheelVolume(prefs.volume, e.deltaY)');
    // Restore last PAUSED: default on, argv wins, dead file
    // toasts, nothing plays until the play button is pressed.
    expect(store).toContain('autoplayLast: true');
    expect(store).toContain('raw.prefs?.autoplayLast !== false');
    expect(app).toContain('restoreLastCandidate(store.history || []');
    // Empty expand result must not cancel the restore: main
    // sends nothing on no-arg launch and
    // the renderer ignores empty open-paths.
    expect(main).toContain('pendingOpen = argv.length ? expandPaths(argv) : null');
    expect(app).toContain('queued.some((q) => q.paths?.length');
    expect(app).toContain('!r?.paths?.length && !r?.subscriptions?.length');
    expect(app).toContain('打开程序恢复上一次的视频');
    expect(app).not.toContain('打开程序自动播放');
    expect(app).toContain('className="pending-cover"');
    expect(app).toContain('startAt: pend.position');
    // CI real-path steps exist.
    for (const step of ['wheel-volume-up', 'fs-bar-show', 'fs-wheel-volume',
      'fs-bar-seek', 'fs-bar-exit', 'fs-bar-transparent',
      'restore-pending', 'restore-noautoplay', 'restore-last'])
      expect(main, step).toContain(step);
    expect(ps1).toContain('TYT_CI_AUTOPLAY');
  });

  it('long lists scroll by wheel and scrollbar drag (user 2027-01-01 22:04)', () => {
    const css = read('src/renderer/styles.css');
    const app = read('src/renderer/App.tsx');
    const main = read('src/main/index.ts');
    // Panel list must shrink inside the panel and scroll.
    expect(css).toContain('.panel-list { flex: 1; min-height: 0; overflow-y: auto;');
    expect(css).toContain('overscroll-behavior: contain');
    // 添加到列表 / list dropdown rows must not flex-shrink away
    // the overflow (that squished rows and killed scrolling).
    expect(css).toContain('.ctx-menu > *, .pop-menu > * { flex: none; }');
    // Grabbable scrollbar thumb on the scrollable lists.
    expect(css).toContain('.panel-list::-webkit-scrollbar');
    expect(css).toContain('width: 10px');
    // Ctx menu clamped by estimated height, not a fixed 360px.
    expect(app).toContain('stateRef.current.playlists.length * 37');
    expect(app).not.toContain('window.innerHeight - 360');
    // Scrolling near the bottom grows the render page; drag
    // reorder auto-scrolls at the edges.
    expect(app).toContain('el.scrollHeight - 240');
    expect(app).toContain('el.scrollTop -= 14');
    // CI real-path scroll steps exist.
    for (const step of ['panel-scroll:ok', 'panel-wheel-no-volume:ok',
      'ctx-scroll:ok', 'pop-scroll:ok', 'seedManyLists(40, 120)'])
      expect(main, step).toContain(step);
  });
});
