// CI ijkplayer addon test: load the PACKAGED ijkplayer-live.node in
// the packaged Electron exe (ELECTRON_RUN_AS_NODE=1; the addon links
// Electron node.lib and crashes under plain node.exe), init against
// a real HWND, and play CI-generated local mp4/mkv/ts/avi/mp3/flac
// samples plus an extension-less .dat (mp4 content) sample.
// Asserts: started + firstFrameMs, frames advance, position grows
// from ~0, seekable+duration, pause freezes frames/position, seek
// lands, 2x speed advances faster, audio-only mp3 starts and ends
// (ended event, no replay), stop leaves no advancing frames.
// CI has no GPU/sound: TYT_NULL_AUDIO=1 paces the audio clock;
// hardware decode is NOT asserted here (real machine only).
const path = require('node:path');
console.log(`[ci-player] host execPath=${process.execPath} electron=${process.versions.electron || 'none'}`);
if (/node\.exe$/i.test(process.execPath)) { console.error('[ci-player] refusing plain node.exe host'); process.exit(2); }
const addonPath = process.env.CI_NODE;
const files = { mp4: process.env.CI_MP4, mkv: process.env.CI_MKV, ts: process.env.CI_TS, mp3: process.env.CI_MP3, avi: process.env.CI_AVI, flac: process.env.CI_FLAC, dat: process.env.CI_DAT, longname: process.env.CI_LONGNAME, bigmp4: process.env.CI_BIGMP4, fragmp4: process.env.CI_FRAGMP4, fragnomfra: process.env.CI_FRAGNOMFRA, fragaudiofirst: process.env.CI_FRAGAUDIOFIRST, fragsepmoof: process.env.CI_FRAGSEPMOOF };
if (!addonPath || !files.mp4 || !files.mkv || !files.ts || !files.mp3 || !files.avi || !files.flac || !files.dat || !files.longname || !files.bigmp4 || !files.fragmp4 || !files.fragnomfra || !files.fragaudiofirst || !files.fragsepmoof) {
  console.error('CI_NODE/CI_MP4/CI_MKV/CI_TS/CI_MP3/CI_AVI/CI_FLAC/CI_DAT/CI_LONGNAME/CI_BIGMP4 missing'); process.exit(2);
}
process.env.PATH = `${path.dirname(addonPath)};${process.env.PATH || ''}`;

let addon = null;
const lines = [];
const waiters = [];
function onLine(line) {
  console.log(`[ci-player] cb ${line}`);
  // Mimic PlayerController's started handling: picture hidden
  // until started, shown synchronously on started (audio-only
  // stays hidden). Without this the harness never shows the
  // window and cannot catch the stale-async-hide race (user
  // 2027-01-02: sound, no picture, watchdog re-show).
  if (addon && line.startsWith('started ')) {
    try { if (line.startsWith('started 0x0')) addon.hide(); else addon.show(); } catch { /* ignore */ }
  }
  lines.push(line);
  const idx = lines.length - 1;
  for (let i = waiters.length - 1; i >= 0; i--) {
    // A waiter must only resolve on lines at/after its mark:
    // lines from the previous load can still be in flight in
    // the tsfn queue when the next mark is taken.
    if (idx >= waiters[i].fromIndex && waiters[i].pred(line)) { const w = waiters.splice(i, 1)[0]; clearTimeout(w.timer); w.resolve(line); }
  }
}
function waitFor(pred, ms, label, fromIndex = 0) {
  const hit = lines.slice(fromIndex).find(pred);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve, reject) => {
    const w = { pred, resolve, fromIndex, timer: setTimeout(() => {
      const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1);
      reject(new Error(`timeout ${label}`));
    }, ms) };
    waiters.push(w);
  });
}
// Index of an exact line at/after a mark. The native side emits
// 'step timing' immediately after 'started' for the same load,
// so timing assertions anchor on the started line: a timing
// line from the PREVIOUS load (seekSec=0, splicePreBytes=0)
// can be delivered after the next mark is taken and was
// mistaken for the splice load's timing (CI 53288268054:
// splicePreBytes=0 total=58 avioReads=2 was the prewarm
// reopen's timing, not fragaudiofirst's).
function lineIndexFrom(fromIndex, exact) {
  for (let i = fromIndex; i < lines.length; i++) if (lines[i] === exact) return i;
  return fromIndex;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function parseKv(line) {
  const o = {};
  for (const m of line.matchAll(/(\w+)=(-?[\d.]+|nan)/g)) o[m[1]] = Number(m[2]);
  return o;
}
const lastPerf = () => {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].startsWith('perf ')) return parseKv(lines[i]);
  return null;
};
async function waitPerf(pred, ms, label) {
  const t0 = Date.now();
  for (;;) {
    const p = lastPerf();
    if (p && pred(p)) return p;
    if (Date.now() - t0 > ms) throw new Error(`timeout ${label} lastPerf=${JSON.stringify(p)}`);
    await sleep(200);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

async function main() {
  const hwnd = Number(process.env.CI_HWND || 0);
  assert(hwnd, 'CI_HWND missing');
  addon = require(addonPath);
  console.log(`[ci-player] addon keys=${Object.keys(addon).join(',')}`);
  for (const fn of ['init', 'load', 'pause', 'speed', 'aspect', 'subtitle', 'seek', 'position', 'mute', 'volume', 'stop', 'dispose', 'prewarmIndex'])
    assert(typeof addon[fn] === 'function', `export ${fn} missing`);
  addon.init(hwnd, false, onLine);
  addon.rect(0, 0, 800, 450);
  addon.mute(false); addon.volume(0.8); addon.speed(1); addon.aspect(0);
  addon.subtitle('CI 字幕测试');

  // --- mp4: start from 0, advance, seekable ---
  let mark = lines.length;
  const t0 = Date.now();
  addon.load(files.mp4, 'ijkplayer', 0, '');
  const started = await waitFor((l) => l.startsWith('started '), 20000, 'mp4 started', mark);
  assert(/firstFrameMs=\d+/.test(started), `firstFrameMs missing: ${started}`);
  console.log(`[ci-player] mp4 started in ${Date.now() - t0}ms: ${started}`);
  const si = await waitFor((l) => l.startsWith('seekinfo '), 10000, 'mp4 seekinfo', mark);
  assert(/seekable=1/.test(si) && Number(/duration=([\d.]+)/.exec(si)[1]) > 10, `mp4 seekinfo ${si}`);
  let perf = await waitPerf((p) => p.frames >= 30 && p.pos >= 1, 20000, 'mp4 advance');
  assert(perf.pos < 6, `mp4 position should start near 0, pos=${perf.pos}`);
  assert(perf.fps >= 10, `mp4 fps=${perf.fps}`);
  console.log(`[ci-player] mp4 advance PASS frames=${perf.frames} pos=${perf.pos} fps=${perf.fps} drops=${perf.drops} hwdec-logged`);
  // Picture must actually be visible after started, without the
  // perf watchdog having to re-show it (stale async HIDE race:
  // sound, no picture, vis=0 hidden=0 until re-show).
  perf = await waitPerf((p) => p.vis === 1 && p.hidden === 0, 10000, 'mp4 picture visible');
  assert(!lines.slice(mark).some((l) => l.includes('window hidden while playing')),
    'watchdog re-show fired after started (stale hide race)');
  console.log(`[ci-player] mp4 visible PASS vis=${perf.vis} hidden=${perf.hidden}`);

  // --- pause freezes ---
  // Baseline must be a perf line emitted AFTER pause() returned
  // (pause is a synchronous freeze: render/audio threads ack they
  // parked before it returns). The old baseline read lastPerf()
  // up to 2s stale, so frames presented before the pause counted
  // against it (CI 2026-12-30: 34->39). With a fresh paused
  // baseline, frames/position must be exactly frozen.
  const perfCount = () => lines.filter((l) => l.startsWith('perf ')).length;
  addon.pause(true);
  const pc0 = perfCount();
  const perfA = await waitPerf((p) => p.paused === 1 && perfCount() > pc0, 10000, 'paused perf baseline');
  const posA = addon.position().position;
  const framesA = perfA.frames;
  const pc1 = perfCount();
  await sleep(2200);
  const perfB = await waitPerf((p) => p.paused === 1 && perfCount() > pc1, 10000, 'paused perf after');
  const posB = addon.position().position;
  const framesB = perfB.frames;
  assert(Math.abs(posB - posA) <= 0.05, `pause position moved ${posA}->${posB}`);
  assert(framesB === framesA, `pause frames advanced ${framesA}->${framesB}`);
  console.log(`[ci-player] pause freeze PASS pos=${posA.toFixed(2)}->${posB.toFixed(2)} frames=${framesA}->${framesB}`);
  addon.pause(false);

  // --- seek lands ---
  assert(addon.seek(8) === true, 'seek(8) rejected');
  perf = await waitPerf((p) => p.pos >= 6.5 && p.pos <= 11 && p.frames >= 10, 20000, 'seek land');
  console.log(`[ci-player] seek PASS pos=${perf.pos}`);

  // --- mute toggle + 2x speed ---
  addon.mute(true); await sleep(300); addon.mute(false);
  addon.speed(2);
  await sleep(500);
  const s1 = addon.position().position; const w1 = Date.now();
  await sleep(2500);
  const s2 = addon.position().position; const rate = (s2 - s1) / ((Date.now() - w1) / 1000);
  assert(rate > 1.5, `2x speed rate=${rate.toFixed(2)}`);
  console.log(`[ci-player] speed 2x PASS rate=${rate.toFixed(2)}`);
  addon.speed(1);

  // --- mkv + ts + avi + extension-less dat switch (all formats) ---
  for (const kind of ['mkv', 'ts', 'avi', 'dat']) {
    mark = lines.length;
    addon.load(files[kind], 'ijkplayer', 0, '');
    await waitFor((l) => l.startsWith('started '), 20000, `${kind} started`, mark);
    perf = await waitPerf((p) => p.frames >= 20, 20000, `${kind} advance`);
    console.log(`[ci-player] ${kind} PASS frames=${perf.frames} pos=${perf.pos} fps=${perf.fps}`);
  }

  // --- mp3 audio-only + ended (no replay) ---
  mark = lines.length;
  addon.load(files.mp3, 'ijkplayer', 0, '');
  const aStarted = await waitFor((l) => l.startsWith('started 0x0'), 20000, 'mp3 started', mark);
  console.log(`[ci-player] mp3 audio-only PASS ${aStarted}`);
  await waitFor((l) => l.startsWith('ended '), 30000, 'mp3 ended', mark);
  console.log('[ci-player] mp3 ended PASS (no replay loop)');

  // --- flac audio-only + ended ---
  mark = lines.length;
  addon.load(files.flac, 'ijkplayer', 0, '');
  const fStarted = await waitFor((l) => l.startsWith('started 0x0'), 20000, 'flac started', mark);
  console.log(`[ci-player] flac audio-only PASS ${fStarted}`);
  await waitFor((l) => l.startsWith('ended '), 30000, 'flac ended', mark);
  console.log('[ci-player] flac ended PASS');

  // --- long Chinese+Japanese filename plays (user 打不开 log) ---
  mark = lines.length;
  addon.load(files.longname, 'ijkplayer', 0, '');
  await waitFor((l) => l.startsWith('started '), 20000, 'longname started', mark);
  const openLine = lines.slice(mark).find((l) => l.startsWith('step open ext='));
  assert(openLine && openLine.includes('ext=mp4'), 'longname step open ext line: ' + openLine);
  perf = await waitPerf((p) => p.frames >= 20, 20000, 'longname advance');
  console.log('[ci-player] longname PASS ' + openLine + ' frames=' + perf.frames);

  // --- big moov-at-tail mp4: mmap AVIO open gate ---
  // User cold open: 32KB AVIO openMs=8478, then 1MB buffer +
  // SEQUENTIAL_SCAN made it 20291 (seek discards buffer, refill
  // amplification). mmap + 64KB buffer was STILL 20008 with
  // bytesRead=211MB = 3223 seeks x 64KB refill: buffer size is
  // the amplification factor. AVIO buffer is now 4KB (one
  // page), expected bytesRead ~13MB on that file. CI disk is
  // fast/warm so absolute cold speed is NOT proven here; this
  // asserts avio=mmap is really used, open IO volume stays
  // under a cap tight enough to catch a 64KB-buffer regression
  // (this 30s sample: 1MB head probe + small moov, so >2MB or
  // >5% of file means refill amplification is back), open
  // stays under a ceiling, frame advance/fps hold with the
  // small buffer, and seek + ended work through the mapping.
  mark = lines.length;
  const bigT0 = Date.now();
  const bigSize = require('node:fs').statSync(files.bigmp4).size;
  addon.load(files.bigmp4, 'ijkplayer', 0, '');
  const bigStarted = await waitFor((l) => l.startsWith('started '), 20000, 'bigmp4 started', mark);
  const bigOpen = lines.slice(mark).find((l) => l.startsWith('step open ext='));
  assert(bigOpen && bigOpen.includes('avio=mmap'), 'bigmp4 must open via mmap AVIO: ' + bigOpen);
  const bigOpenDone = lines.slice(mark).find((l) => l.startsWith('step open_input done'));
  const bigOpenMs = Number(/openMs=(\d+)/.exec(bigOpenDone || '')?.[1]);
  const bigBytes = Number(/bytesRead=(\d+)/.exec(bigOpenDone || '')?.[1]);
  const bigSeeks = Number(/seekCount=(\d+)/.exec(bigOpenDone || '')?.[1]);
  const bigFirstMs = Number(/firstFrameMs=(\d+)/.exec(bigStarted)?.[1]);
  assert(bigOpenMs >= 0 && bigOpenMs < 3000, `bigmp4 openMs=${bigOpenMs} (${bigOpenDone})`);
  assert(bigFirstMs >= 0 && bigFirstMs < 6000, `bigmp4 firstFrameMs=${bigFirstMs}`);
  assert(bigBytes > 0 && bigBytes <= Math.max(bigSize * 0.05, 2 * 1024 * 1024),
    `bigmp4 open bytesRead=${bigBytes} fileSize=${bigSize} (${bigOpenDone})`);
  assert(bigSeeks > 0, `bigmp4 seekCount=${bigSeeks} (${bigOpenDone})`);
  // Sequential moov prefetch (user 15:37: bytesRead down to
  // 14.6MB but 3544 scattered faults still took 41s cold).
  // CI disk is warm so cold speed is NOT proven here; assert
  // moov was located, prefetch ran bounded, and real/query
  // seek split is logged for the real-machine verdict.
  const moovOff = Number(/moovOff=(-?\d+)/.exec(bigOpenDone || '')?.[1]);
  const moovSize = Number(/moovSize=(\d+)/.exec(bigOpenDone || '')?.[1]);
  const prefetchMs = Number(/prefetchMs=(\d+)/.exec(bigOpenDone || '')?.[1]);
  const prefetchBytes = Number(/prefetchBytes=(\d+)/.exec(bigOpenDone || '')?.[1]);
  const realSeek = Number(/realSeek=(\d+)/.exec(bigOpenDone || '')?.[1]);
  assert(moovOff >= 0 && moovSize > 4096, `bigmp4 moov not located: ${bigOpenDone}`);
  // moov-at-tail sample: moov must end at EOF (a head box
  // misread as moov would fail this) and boxes log must show it.
  assert(moovOff + moovSize >= bigSize - 4096,
    `bigmp4 moov not at tail moovOff=${moovOff} moovSize=${moovSize} fileSize=${bigSize}`);
  assert(bigOpen && bigOpen.includes('boxes=') && bigOpen.includes('moov@'),
    'bigmp4 boxes log missing: ' + bigOpen);
  assert(prefetchBytes > 0 && prefetchBytes < bigSize,
    `bigmp4 prefetchBytes=${prefetchBytes} fileSize=${bigSize} (must be bounded, not whole file)`);
  assert(prefetchMs >= 0 && realSeek > 0,
    `bigmp4 prefetchMs=${prefetchMs} realSeek=${realSeek} (${bigOpenDone})`);
  console.log(`[ci-player] bigmp4 prefetch moovOff=${moovOff} moovSize=${moovSize} prefetchMs=${prefetchMs} prefetchBytes=${prefetchBytes} realSeek=${realSeek}`);
  perf = await waitPerf((p) => p.frames >= 20, 20000, 'bigmp4 advance');
  console.log(`[ci-player] bigmp4 PASS openMs=${bigOpenMs} firstFrameMs=${bigFirstMs} bytesRead=${bigBytes}/${bigSize} seekCount=${bigSeeks} loadToStartedMs=${Date.now() - bigT0} frames=${perf.frames}`);
  // Seek near the end through the mapping and play to ended.
  assert(addon.seek(27) === true, 'bigmp4 seek(27) rejected');
  perf = await waitPerf((p) => p.pos >= 25, 20000, 'bigmp4 seek land');
  await waitFor((l) => l.startsWith('ended '), 20000, 'bigmp4 ended', mark);
  console.log(`[ci-player] bigmp4 seek+ended PASS pos=${perf.pos}`);

  // --- fragmented mp4: mfra index stops moof scan at open ---
  // User file B: moovOff=24 moovSize=1114 (empty_moov) but
  // seekCount=3724 openMs=24670 cold -- demuxer scanned every
  // moof. With mfra + use_mfra_for=pts seeks collapse to a
  // handful; duration must come from tfra (~60s), NOT the
  // first fragment (~1s) libav reports in that mode.
  mark = lines.length;
  addon.load(files.fragmp4, 'ijkplayer', 0, '');
  await waitFor((l) => l.startsWith('started '), 20000, 'fragmp4 started', mark);
  const fragOpen = lines.slice(mark).find((l) => l.startsWith('step open ext='));
  assert(fragOpen && fragOpen.includes('frag=1') && fragOpen.includes('mfra=1'),
    'fragmp4 not detected fragmented+mfra: ' + fragOpen);
  assert(fragOpen.includes('moof@'), 'fragmp4 boxes missing moof: ' + fragOpen);
  const fragDone = lines.slice(mark).find((l) => l.startsWith('step open_input done'));
  const fragSeeks = Number(/seekCount=(\d+)/.exec(fragDone || '')?.[1]);
  assert(fragSeeks >= 0 && fragSeeks < 40,
    `fragmp4 seekCount=${fragSeeks} (moof scan not stopped) ${fragDone}`);
  const fragSeekinfo = lines.slice(mark).find((l) => l.startsWith('seekinfo '));
  const fragDur = Number(/duration=([\d.]+)/.exec(fragSeekinfo || '')?.[1]);
  assert(fragDur > 55 && fragDur < 65,
    `fragmp4 duration=${fragDur} (tfra override failed) ${fragSeekinfo}`);
  perf = await waitPerf((p) => p.frames >= 20, 20000, 'fragmp4 advance');
  console.log(`[ci-player] fragmp4 PASS seekCount=${fragSeeks} duration=${fragDur} frames=${perf.frames}`);
  assert(addon.seek(57) === true, 'fragmp4 seek(57) rejected');
  perf = await waitPerf((p) => p.pos >= 55, 20000, 'fragmp4 seek land');
  await waitFor((l) => l.startsWith('ended '), 20000, 'fragmp4 ended', mark);
  console.log(`[ci-player] fragmp4 seek+ended PASS pos=${perf.pos}`);

  // --- fragmented mp4 WITHOUT mfra: no scan, estimate, splice seek ---
  // User 2026-12-30 18:20: frag=1 mfra=0 openMs=36281
  // seekCount=3606 cold. Non-seekable-at-open must collapse
  // seeks, duration must be the estimate (~60s, not first
  // fragment ~1s), seek(57) must land via splice (libav seek
  // silently clamps to fragment 1 in this mode), and the
  // background index cache must hit on the second open.
  const fragCacheDir = path.join(require('node:os').tmpdir(), 'tyt-frag-cache-ci');
  require('node:fs').rmSync(fragCacheDir, { recursive: true, force: true });
  mark = lines.length;
  addon.load(files.fragnomfra, 'ijkplayer', 0, '', false, fragCacheDir);
  const fnStarted = await waitFor((l) => l.startsWith('started '), 20000, 'fragnomfra started', mark);
  // Background index must not starve startup (user 2027-01-01:
  // openMs=0, firstFrameMs=22559, index done == first frame).
  // First frame in time, indexer deferred, and its walk starts
  // only after the started line.
  const fnFirstMs = Number(/firstFrameMs=(\d+)/.exec(fnStarted || '')?.[1]);
  assert(fnFirstMs >= 0 && fnFirstMs < 3000,
    `fragnomfra firstFrameMs=${fnFirstMs} (index starved startup) ${fnStarted}`);
  // 极速 timing breakdown: one line naming every segment
  // (stopOld/prefetch/openStartAt/find/codecs/firstVPkt/
  // firstAPkt/aPktsBeforeV/firstVFrame/firstRenderTry).
  const fnTiming = await waitFor((l) => l.startsWith('step timing '),
    10000, 'fragnomfra timing breakdown', lineIndexFrom(mark, fnStarted));
  assert(fnTiming && /stopOld=\d+/.test(fnTiming) && /firstVPkt=\d+/.test(fnTiming)
    && /aPktsBeforeV=\d+/.test(fnTiming) && /firstVFrame=\d+/.test(fnTiming)
    && /aGateMs=\d+/.test(fnTiming) && /readBlockMs=\d+/.test(fnTiming)
    && /aDropBeforeV=\d+/.test(fnTiming),
    'fragnomfra timing breakdown missing: ' + fnTiming);
  // Audio gate is a TOTAL 700ms cap, never per packet (user
  // 2027-01-02: aPktsBeforeV=188, aq drained 3 packets/2s,
  // aclock +0.68s in 23s wall, firstFrameMs=25473).
  const fnGateMs = Number(/aGateMs=(\d+)/.exec(fnTiming)?.[1]);
  assert(fnGateMs >= 0 && fnGateMs <= 750,
    `fragnomfra aGateMs=${fnGateMs} (gate wait not total-capped) ${fnTiming}`);
  assert(lines.slice(mark).some((l) => l.startsWith('frag index deferred')),
    'fragnomfra indexer not deferred until first frame');
  const fnOpen = lines.slice(mark).find((l) => l.startsWith('step open ext='));
  assert(fnOpen && fnOpen.includes('frag=1') && fnOpen.includes('mfra=0'),
    'fragnomfra not detected fragmented no-mfra: ' + fnOpen);
  const fnDone = lines.slice(mark).find((l) => l.startsWith('step open_input done'));
  const fnSeeks = Number(/seekCount=(\d+)/.exec(fnDone || '')?.[1]);
  assert(fnSeeks >= 0 && fnSeeks < 40,
    `fragnomfra seekCount=${fnSeeks} (moof scan not stopped) ${fnDone}`);
  const fnSeekinfo = lines.slice(mark).find((l) => l.startsWith('seekinfo '));
  const fnDur = Number(/duration=([\d.]+)/.exec(fnSeekinfo || '')?.[1]);
  assert(fnDur > 45 && fnDur < 80,
    `fragnomfra duration=${fnDur} (estimate failed, first-fragment leak?) ${fnSeekinfo}`);
  assert(/seekable=1/.test(fnSeekinfo), `fragnomfra not seekable ${fnSeekinfo}`);
  perf = await waitPerf((p) => p.frames >= 20 && p.pos < 6, 20000, 'fragnomfra advance');
  console.log(`[ci-player] fragnomfra PASS seekCount=${fnSeeks} duration=${fnDur} frames=${perf.frames} pos=${perf.pos}`);
  assert(addon.seek(57) === true, 'fragnomfra seek(57) rejected');
  perf = await waitPerf((p) => p.pos >= 55 && p.pos <= 62, 20000, 'fragnomfra splice seek land');
  await waitFor((l) => l.startsWith('ended '), 20000, 'fragnomfra ended', mark);
  const fnSeekLine = lines.slice(mark).find((l) => l.startsWith('frag seek '));
  assert(fnSeekLine, 'fragnomfra splice seek line missing');
  console.log(`[ci-player] fragnomfra seek+ended PASS pos=${perf.pos} ${fnSeekLine}`);
  // Background index must have landed on disk (cache=1 is the
  // actual save result; a missing cache dir once made the
  // save silently fail while the log claimed cache=1).
  const fnIdxDone = await waitFor((l) => l.startsWith('frag index done '),
    20000, 'fragnomfra index done', 0);
  assert(/cache=1/.test(fnIdxDone), 'fragnomfra index not cached: ' + fnIdxDone);
  const fnIdxStartAt = lines.slice(mark).findIndex((l) => l.startsWith('frag index start '));
  const fnStartedAt = lines.slice(mark).findIndex((l) => l.startsWith('started '));
  assert(fnIdxStartAt > fnStartedAt && fnStartedAt >= 0,
    `fragnomfra index start order start=${fnIdxStartAt} started=${fnStartedAt}`);
  const fnCacheFiles = require('node:fs').readdirSync(path.join(fragCacheDir, 'frag-index'))
    .filter((f) => f.endsWith('.idx'));
  assert(fnCacheFiles.length === 1,
    'fragnomfra cache file missing on disk: ' + fnCacheFiles.join(','));
  // Second open: background index cache must hit with exact duration.
  mark = lines.length;
  addon.load(files.fragnomfra, 'ijkplayer', 0, '', false, fragCacheDir);
  await waitFor((l) => l.startsWith('started '), 20000, 'fragnomfra reopen started', mark);
  const fnCache = lines.slice(mark).find((l) => l.startsWith('frag index cache hit'));
  assert(fnCache, 'fragnomfra index cache did not hit on second open');
  const fnOpen2 = lines.slice(mark).find((l) => l.startsWith('step open ext='));
  assert(fnOpen2 && fnOpen2.includes('fragExact=1'), 'fragnomfra reopen not exact: ' + fnOpen2);
  const fnSeekinfo2 = lines.slice(mark).find((l) => l.startsWith('seekinfo '));
  const fnDur2 = Number(/duration=([\d.]+)/.exec(fnSeekinfo2 || '')?.[1]);
  assert(fnDur2 > 55 && fnDur2 < 65, `fragnomfra cached duration=${fnDur2} ${fnSeekinfo2}`);
  console.log(`[ci-player] fragnomfra cache PASS ${fnCache} duration=${fnDur2}`);

  // --- idle playlist prewarm: build index cache before click ---
  // Fresh cache dir, prewarm while stopped, then the click-open
  // must hit the cache with exact duration and fast first frame.
  addon.stop();
  await sleep(600);
  const prewarmDir = path.join(require('node:os').tmpdir(), 'tyt-frag-prewarm-ci');
  require('node:fs').rmSync(prewarmDir, { recursive: true, force: true });
  mark = lines.length;
  assert(addon.prewarmIndex(files.fragnomfra, prewarmDir) === true,
    'prewarmIndex rejected');
  const pwDone = await waitFor((l) => l.startsWith('frag index done ') && l.includes('prewarm=1'),
    30000, 'prewarm index done', mark);
  assert(/cache=1/.test(pwDone), 'prewarm index not cached: ' + pwDone);
  mark = lines.length;
  addon.load(files.fragnomfra, 'ijkplayer', 0, '', false, prewarmDir);
  const pwStarted = await waitFor((l) => l.startsWith('started '), 20000, 'prewarm reopen started', mark);
  const pwFirstMs = Number(/firstFrameMs=(\d+)/.exec(pwStarted || '')?.[1]);
  assert(pwFirstMs >= 0 && pwFirstMs < 3000,
    `prewarm reopen firstFrameMs=${pwFirstMs} ${pwStarted}`);
  assert(lines.slice(mark).some((l) => l.startsWith('frag index cache hit')),
    'prewarm cache did not hit on open');
  console.log(`[ci-player] prewarm PASS firstFrameMs=${pwFirstMs} ${pwDone}`);

  // --- fragmented mp4, audio packets before first video packet ---
  // User 2027-01-02 resume splice: aPktsBeforeV=188 (a whole 4s
  // audio segment queued before the first video packet),
  // firstFrameMs=25473. Sample shape: every moof carries the
  // audio traf + mdat segment ahead of video (box surgery, see
  // make-audiofirst-sample.cjs); opened with startAt=8 so the
  // splice presentation starts at the 8s fragment exactly like
  // the user resume (a separate audio-only moof ahead did NOT
  // reproduce on CI 53285331277: aPktsBeforeV=0). The estimate
  // seek may land on an earlier fragment within its accept
  // tolerance (CI 53286156278: spliceBase=4.017 for startAt=8,
  // spliceOff>0 -- splice taken, just one fragment early);
  // every fragment has the same audio-first shape, so assert
  // splice really taken + pos consistent, not an exact base.
  // First frame must land fast and the audio gate wait must
  // stay within its total 700ms cap on this real splice path.
  // aPktsBeforeV is recorded, not asserted: the CI demuxer
  // interleaves/reorders packets and will not reproduce the
  // user's audio-first queue shape (CI 53286670280: splice ok
  // yet aPktsBeforeV=0, firstVPkt=firstAPkt=66, total=73;
  // local ffmpeg 9.1 reads the same sample audio-first).
  // Three layers cover the regression instead: (1) fake-clock
  // unit test tests/audioGate.spec.ts simulates 188 audio
  // packets before the first frame against the gate logic
  // mirror and proves the old per-packet wait fails it,
  // (2) static locks in tests/package.spec.ts bind the native
  // header cap + set-once guard to that mirror, (3) this run
  // asserts firstFrameMs<3000 + aGateMs<=750 + splice taken +
  // frames advancing on the real packaged player.
  mark = lines.length;
  addon.load(files.fragaudiofirst, 'ijkplayer', 8, '');
  const afStarted = await waitFor((l) => l.startsWith('started '), 20000, 'fragaudiofirst started', mark);
  const afOpen = lines.slice(mark).find((l) => l.startsWith('step open ext='));
  const afSpliceBase = Number(/spliceBase=([\d.]+)/.exec(afOpen || '')?.[1]);
  const afSpliceOff = Number(/spliceOff=(-?\d+)/.exec(afOpen || '')?.[1]);
  assert(afSpliceOff > 0 && afSpliceBase > 0 && afSpliceBase < 9,
    `fragaudiofirst spliceOff=${afSpliceOff} spliceBase=${afSpliceBase} (resume splice not taken) ${afOpen}`);
  const afFirstMs = Number(/firstFrameMs=(\d+)/.exec(afStarted || '')?.[1]);
  assert(afFirstMs >= 0 && afFirstMs < 3000,
    `fragaudiofirst firstFrameMs=${afFirstMs} ${afStarted}`);
  const afTiming = await waitFor((l) => l.startsWith('step timing '),
    10000, 'fragaudiofirst timing breakdown', lineIndexFrom(mark, afStarted));
  const afPkts = Number(/aPktsBeforeV=(\d+)/.exec(afTiming)?.[1]);
  const afGateMs = Number(/aGateMs=(\d+)/.exec(afTiming)?.[1]);
  assert(afGateMs >= 0 && afGateMs <= 750,
    `fragaudiofirst aGateMs=${afGateMs} (gate wait not total-capped) ${afTiming}`);
  // Splice pre-read must really cover the target fragment
  // (sequential ReadFile, not page touch) and the timing line
  // must carry the AVIO read-range stats that name where the
  // demuxer read before the first video packet.
  const afSplicePre = Number(/splicePreBytes=(\d+)/.exec(afTiming)?.[1]);
  assert(afSplicePre > 0 && /avioReads=\d+/.test(afTiming)
    && /avioJumps=\d+/.test(afTiming) && /avioMaxMs=\d+/.test(afTiming)
    && /avioRangeMB=\d+/.test(afTiming),
    `fragaudiofirst splicePreBytes=${afSplicePre} (splice pre-read missing) ${afTiming}`);
  perf = await waitPerf((p) => p.frames >= 20 && p.pos >= 7 && p.pos >= afSpliceBase, 20000, 'fragaudiofirst advance');
  console.log(`[ci-player] fragaudiofirst PASS firstFrameMs=${afFirstMs} aPktsBeforeV=${afPkts} aGateMs=${afGateMs} spliceBase=${afSpliceBase} frames=${perf.frames} pos=${perf.pos}`);

  // --- fragmented mp4, separate moof per track, audio first ---
  // User 2027-01-02 19:29: splice resume queued 188 audio
  // packets, then ONE av_read_frame blocked 15072ms scanning
  // 2414 fragment headers across 3.1GB (avioJumps=2414;
  // hot-cache repeat 98ms with avioJumps=3150 -- the scan
  // always ran, cold disk made it 15s). Cause: seekable was
  // restored after open, so the first root switch inside
  // av_read_frame (first video sample lives in a later moof
  // than the queued audio) made mov_read_default parse every
  // remaining moof to complete the fragment index. Fix:
  // frag-no-mfra stays non-seekable for the whole playback
  // (seek is splice-reopen), fragments parse lazily.
  // Local proof on this sample shape: seekable restored ->
  // jumps to EOF before first video packet; kept 0 -> 1 jump.
  // Assert the jump count, not just first-frame time: CI disk
  // is hot, so the scan would be fast here and a time-only
  // assert could not catch it. Old code jumps ~25 (remaining
  // moofs from the 8s splice point in a 60s file).
  mark = lines.length;
  addon.load(files.fragsepmoof, 'ijkplayer', 8, '');
  const smStarted = await waitFor((l) => l.startsWith('started '), 20000, 'fragsepmoof started', mark);
  const smOpen = lines.slice(mark).find((l) => l.startsWith('step open ext='));
  const smSpliceBase = Number(/spliceBase=([\d.]+)/.exec(smOpen || '')?.[1]);
  const smSpliceOff = Number(/spliceOff=(-?\d+)/.exec(smOpen || '')?.[1]);
  assert(smSpliceOff > 0 && smSpliceBase > 0 && smSpliceBase < 9,
    `fragsepmoof spliceOff=${smSpliceOff} spliceBase=${smSpliceBase} (resume splice not taken) ${smOpen}`);
  const smFirstMs = Number(/firstFrameMs=(\d+)/.exec(smStarted || '')?.[1]);
  assert(smFirstMs >= 0 && smFirstMs < 3000,
    `fragsepmoof firstFrameMs=${smFirstMs} ${smStarted}`);
  const smTiming = await waitFor((l) => l.startsWith('step timing '),
    10000, 'fragsepmoof timing breakdown', lineIndexFrom(mark, smStarted));
  const smJumps = Number(/avioJumps=(\d+)/.exec(smTiming)?.[1]);
  assert(smJumps >= 0 && smJumps <= 8,
    `fragsepmoof avioJumps=${smJumps} (demuxer scanned fragments before first video packet) ${smTiming}`);
  perf = await waitPerf((p) => p.frames >= 20 && p.pos >= smSpliceBase, 20000, 'fragsepmoof advance');
  console.log(`[ci-player] fragsepmoof PASS firstFrameMs=${smFirstMs} avioJumps=${smJumps} spliceBase=${smSpliceBase} frames=${perf.frames} pos=${perf.pos}`);

  // --- nonexistent file: fast error-final, never hangs in open ---
  mark = lines.length;
  const nfT0 = Date.now();
  addon.load(files.mp4 + '.does-not-exist.mp4', 'ijkplayer', 0, '');
  const nfErr = await waitFor((l) => l.startsWith('error-final '), 15000, 'nonexistent error-final', mark);
  const nfMs = Date.now() - nfT0;
  assert(nfMs < 15000, 'nonexistent took ' + nfMs + 'ms');
  console.log('[ci-player] nonexistent PASS in ' + nfMs + 'ms: ' + nfErr);

  // --- stop: no residual advance ---
  addon.load(files.mp4, 'ijkplayer', 0, '');
  await waitPerf((p) => p.frames >= 20, 20000, 'mp4 restart');
  addon.stop();
  await sleep(600);
  const f1 = (lastPerf() || {}).frames || 0;
  await sleep(2200);
  const f2 = (lastPerf() || {}).frames || 0;
  assert(f2 - f1 <= 3, `frames advanced after stop ${f1}->${f2}`);
  console.log(`[ci-player] stop PASS frames=${f1}->${f2}`);
  // Whole run: the picture must never need the watchdog re-show.
  assert(!lines.some((l) => l.includes('window hidden while playing')),
    'watchdog re-show fired during run (stale hide race)');
  addon.dispose();
  console.log('[ci-player] ALL PASS');
}

const killer = setTimeout(() => { console.error('[ci-player] global timeout'); process.exit(2); }, 240000);
main().then(() => { clearTimeout(killer); process.exit(0); })
  .catch((e) => { console.error(`[ci-player] FAIL ${e && e.message}`); try { addon && addon.dispose(); } catch { /* ignore */ } process.exit(1); });
