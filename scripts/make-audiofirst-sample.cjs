// Build the fragaudiofirst CI sample deterministically by box
// surgery, independent of the ffmpeg muxer's interleaving:
//   node make-audiofirst-sample.cjs <avFrag.mp4> <out.mp4>
// Input: fragmented AV mp4, ~4s fragments (frag_keyframe +
// empty_moov + default_base_moof, keyframe interval = fragment
// length). Output: same file with every moof's trafs reordered
// audio-first and the mdat payload segments reordered to match
// (trun data-offsets rewritten, moof-relative under
// default_base_moof). Each fragment then carries ~4s of AAC
// samples physically ahead of the video samples -- the user
// 2027-01-02 resume-splice shape (splice open at tfdt~1896,
// aPktsBeforeV=188, firstFrameMs=25473, audio gate crawling
// 700ms per packet). CI opens it with startAt=8 (splice
// presentation: head + target moof), like the user resume.
//
// Why not a separate audio-only moof spliced ahead (previous
// version): CI run 53285331277 splice self-check passed
// (first moof pure audio, 174 samples) yet playback timing
// was firstVPkt=49 firstAPkt=49 aPktsBeforeV=0 -- the CI
// mov demuxer did not hand the lone audio fragment's packets
// to the demux loop before the first video packet (fragment
// queue / pts interleave across moofs erases the shape at
// demux level). The user's file has audio and video trafs in
// ONE moof with the audio segment first; that is the shape
// reproduced here. Local proof (ffmpeg 9.1): reordered sample
// splice presentation gives 43 audio packets before the first
// video packet, first audio pts at the splice base.
'use strict';
const fs = require('node:fs');

const [, , avPath, outPath] = process.argv;
if (!avPath || !outPath) {
  console.error('usage: make-audiofirst-sample.cjs <avFrag.mp4> <out.mp4>');
  process.exit(2);
}

function fail(msg) { console.error('[audiofirst] FAIL ' + msg); process.exit(1); }

// Top-level / nested box walker. Returns [{type, off, size, hdr}].
function boxes(buf, start, end) {
  const out = [];
  let i = start;
  while (i + 8 <= end) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    let hdr = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(i + 8)); hdr = 16; }
    else if (size === 0) size = end - i;
    if (size < hdr || i + size > end) fail(`bad box ${type} at ${i} size=${size}`);
    out.push({ type, off: i, size, hdr });
    i += size;
  }
  if (i !== end) fail(`box walk ended at ${i}, expected ${end}`);
  return out;
}
const kids = (buf, b) => boxes(buf, b.off + b.hdr, b.off + b.size);
const find = (list, type) => list.find((b) => b.type === type);

// Track table from moov: trackId -> {timescale, handler}
function trackTable(buf, moov) {
  const tracks = new Map();
  for (const trak of kids(buf, moov).filter((b) => b.type === 'trak')) {
    let trackId = 0, timescale = 0, handler = '';
    for (const b of kids(buf, trak)) {
      if (b.type === 'tkhd') {
        const v = buf[b.off + b.hdr];
        trackId = buf.readUInt32BE(b.off + b.hdr + (v === 1 ? 20 : 12));
      } else if (b.type === 'mdia') {
        for (const m of kids(buf, b)) {
          if (m.type === 'mdhd') {
            const v = buf[m.off + m.hdr];
            timescale = buf.readUInt32BE(m.off + m.hdr + (v === 1 ? 20 : 12));
          } else if (m.type === 'hdlr') {
            handler = buf.toString('latin1', m.off + m.hdr + 8, m.off + m.hdr + 12);
          }
        }
      }
    }
    if (!trackId || !timescale) fail(`trak parse id=${trackId} timescale=${timescale}`);
    tracks.set(trackId, { timescale, handler });
  }
  return tracks;
}

// One traf: track id, sample count, and its mdat segment
// (trun data-offset is moof-relative under default_base_moof;
// segment length = sum of trun sample sizes). Multiple truns
// per traf are not produced by the CI muxer settings and are
// rejected rather than silently mis-spliced.
function trafInfo(buf, traf) {
  const parts = kids(buf, traf);
  const tfhd = find(parts, 'tfhd');
  if (!tfhd) fail('traf without tfhd');
  const tfhdFlags = buf.readUInt32BE(tfhd.off + tfhd.hdr) & 0xffffff;
  if (!(tfhdFlags & 0x020000)) fail('tfhd without default_base_moof');
  if (tfhdFlags & 0x000001) fail('tfhd with base-data-offset not supported');
  const trackId = buf.readUInt32BE(tfhd.off + tfhd.hdr + 4);
  const truns = parts.filter((x) => x.type === 'trun');
  if (truns.length !== 1) fail(`traf trun count=${truns.length}, want 1`);
  const trun = truns[0];
  const flags = buf.readUInt32BE(trun.off + trun.hdr) & 0xffffff;
  if (!(flags & 0x000001)) fail('trun without data-offset');
  if (!(flags & 0x000200)) fail('trun without sample sizes');
  const samples = buf.readUInt32BE(trun.off + trun.hdr + 4);
  let p = trun.off + trun.hdr + 8;
  const dataOffset = buf.readInt32BE(p); p += 4;
  if (flags & 0x000004) p += 4; // first-sample-flags
  let segLen = 0;
  for (let s = 0; s < samples; s++) {
    if (flags & 0x000100) p += 4; // sample-duration
    segLen += buf.readUInt32BE(p); p += 4; // sample-size
    if (flags & 0x000400) p += 4; // sample-flags
    if (flags & 0x000800) p += 4; // sample-cto
  }
  return { traf, trackId, samples, dataOffset, segLen };
}

const av = fs.readFileSync(avPath);
const top = boxes(av, 0, av.length);
const moov = find(top, 'moov');
if (!moov || top[0].type !== 'ftyp') fail('av input missing ftyp/moov');
const tracks = trackTable(av, moov);
const audioTrack = [...tracks].find(([, t]) => t.handler === 'soun');
const videoTrack = [...tracks].find(([, t]) => t.handler === 'vide');
if (!audioTrack || !videoTrack) fail('av input must have one vide + one soun track');
const [audioId] = audioTrack;
const [videoId] = videoTrack;

const out = [];
let moofCount = 0;
let audioSamplesFirst = 0;
for (let idx = 0; idx < top.length; idx++) {
  const b = top[idx];
  if (b.type !== 'moof') { out.push(av.subarray(b.off, b.off + b.size)); continue; }
  const mdat = top[idx + 1];
  if (!mdat || mdat.type !== 'mdat') fail('moof not followed by mdat');
  moofCount++;
  const parts = kids(av, b);
  const mfhd = find(parts, 'mfhd');
  const infos = parts.filter((x) => x.type === 'traf').map((t) => trafInfo(av, t));
  if (infos.length !== 2) fail(`moof traf count=${infos.length}, want 2`);
  const audio = infos.find((i) => i.trackId === audioId);
  const video = infos.find((i) => i.trackId === videoId);
  if (!audio || !video) fail(`moof trafs=${JSON.stringify(infos.map((i) => i.trackId))}`);
  if (audio.samples < 100) {
    fail(`audio traf samples=${audio.samples} < 100 (fragment too short)`);
  }
  if (moofCount === 1) audioSamplesFirst = audio.samples;
  const payload = mdat.size - mdat.hdr;
  if (audio.segLen + video.segLen !== payload) {
    fail(`segment lengths ${audio.segLen}+${video.segLen} != mdat payload ${payload}`);
  }
  // Reorder: mfhd, audio traf, video traf; mdat payload audio
  // segment then video segment. Moof size is unchanged (same
  // boxes, new order), so trun data-offsets stay moof-relative
  // with the audio segment right after the mdat header.
  const ordered = [audio, video];
  const moofBuf = Buffer.concat([
    av.subarray(b.off, b.off + b.hdr),
    av.subarray(mfhd.off, mfhd.off + mfhd.size),
    ...ordered.map((i) => Buffer.from(av.subarray(i.traf.off, i.traf.off + i.traf.size))),
  ]);
  if (moofBuf.length !== b.size) fail('reordered moof size changed');
  let payloadOff = 0;
  const segs = [];
  const newTrafs = kids(moofBuf, { off: 0, size: moofBuf.length, hdr: b.hdr })
    .filter((x) => x.type === 'traf');
  ordered.forEach((info, oi) => {
    const trun = find(kids(moofBuf, newTrafs[oi]), 'trun');
    moofBuf.writeInt32BE(b.size + mdat.hdr + payloadOff, trun.off + trun.hdr + 8);
    segs.push(av.subarray(b.off + info.dataOffset, b.off + info.dataOffset + info.segLen));
    payloadOff += info.segLen;
  });
  out.push(moofBuf, Buffer.concat([av.subarray(mdat.off, mdat.off + mdat.hdr), ...segs]));
  idx++; // mdat consumed
}
if (moofCount < 3) fail(`moof count=${moofCount} < 3 (splice target missing)`);

const outBuf = Buffer.concat(out);
if (outBuf.length !== av.length) fail('output size changed');

// Self-check the written shape: every moof's first traf is the
// audio track with >=100 samples and its segment starts right
// after the mdat header, ahead of the video segment.
// Generation fails loudly here instead of as a confusing
// aPktsBeforeV=0 in CI.
const outTop = boxes(outBuf, 0, outBuf.length);
for (let idx = 0; idx < outTop.length; idx++) {
  const b = outTop[idx];
  if (b.type !== 'moof') continue;
  const mdat = outTop[idx + 1];
  const infos = kids(outBuf, b).filter((x) => x.type === 'traf')
    .map((t) => trafInfo(outBuf, t));
  if (infos[0].trackId !== audioId || infos[0].samples < 100) {
    fail(`audio traf first check failed: ${JSON.stringify(infos.map((i) => [i.trackId, i.samples]))}`);
  }
  if (infos[0].dataOffset !== b.size + mdat.hdr ||
      infos[1].dataOffset !== b.size + mdat.hdr + infos[0].segLen) {
    fail(`segment order check failed: offsets=${infos.map((i) => i.dataOffset)}`);
  }
}
fs.writeFileSync(outPath, outBuf);
console.log(`[audiofirst] ok bytes=${outBuf.length} audioSamplesFirst=${audioSamplesFirst} ` +
  `audioTrack=${audioId} videoTrack=${videoId} moofs=${moofCount}`);
