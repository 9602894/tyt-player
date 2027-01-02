// Build the fragaudiofirst CI sample deterministically by box
// surgery, independent of the ffmpeg muxer's interleaving:
//   node make-audiofirst-sample.cjs <avFrag.mp4> <audioFrag.mp4> <out.mp4> <shiftSec>
// out = AV ftyp+moov, then the audio-only file's first moof+mdat
// (tfhd track_id patched to the AV audio track, mfhd seq=1), then
// every AV moof+mdat with mfhd seq+1 and each traf tfdt shifted
// by shiftSec (the audio fragment's length). default_base_moof
// keeps trun data-offsets moof-relative, so inserted boxes need
// no offset fixups. The first moof is audio-only with ~4s of AAC
// samples: demux queues dozens of audio packets before the first
// video packet -- the user 2027-01-02 resume-splice shape
// (aPktsBeforeV=188, firstFrameMs=25473).
//
// Why not setpts+frag_duration: CI run 53284632383 (gyan ffmpeg
// release build) muxed that sample interleaved (aPktsBeforeV=0,
// firstVPkt=95 firstAPkt=96) while local ffmpeg 9.1 produced 44
// audio packets first. Muxer interleaving/timestamp
// normalization is version-dependent; box order is not.
'use strict';
const fs = require('node:fs');

const [, , avPath, audioPath, outPath, shiftArg] = process.argv;
const shiftSec = Number(shiftArg);
if (!avPath || !audioPath || !outPath || !(shiftSec > 0)) {
  console.error('usage: make-audiofirst-sample.cjs <avFrag.mp4> <audioFrag.mp4> <out.mp4> <shiftSec>');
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

// Patch one moof in place: mfhd seq += seqDelta (or set), each
// traf tfdt += shiftSec*timescale(track), optional tfhd track_id
// rewrite. Returns [{trackId, samples}] per traf.
function patchMoof(buf, moof, tracks, { seqDelta = 0, seqSet = null, tfdtShiftSec = 0, trackIdMap = null }) {
  const trafs = [];
  for (const b of kids(buf, moof)) {
    if (b.type === 'mfhd') {
      const p = b.off + b.hdr + 4;
      buf.writeUInt32BE(seqSet !== null ? seqSet : buf.readUInt32BE(p) + seqDelta, p);
    } else if (b.type === 'traf') {
      let trackId = 0, samples = 0;
      const parts = kids(buf, b);
      const tfhd = find(parts, 'tfhd');
      if (!tfhd) fail('traf without tfhd');
      trackId = buf.readUInt32BE(tfhd.off + tfhd.hdr + 4);
      if (trackIdMap && trackIdMap.has(trackId)) {
        trackId = trackIdMap.get(trackId);
        buf.writeUInt32BE(trackId, tfhd.off + tfhd.hdr + 4);
      }
      const tfdt = find(parts, 'tfdt');
      if (!tfdt) fail('traf without tfdt');
      if (tfdtShiftSec) {
        const track = tracks.get(trackId);
        if (!track) fail(`tfdt shift unknown track ${trackId}`);
        const delta = BigInt(Math.round(tfdtShiftSec * track.timescale));
        const p = tfdt.off + tfdt.hdr + 4;
        if (buf[tfdt.off + tfdt.hdr] === 1) buf.writeBigUInt64BE(buf.readBigUInt64BE(p) + delta, p);
        else buf.writeUInt32BE(buf.readUInt32BE(p) + Number(delta), p);
      }
      for (const trun of parts.filter((x) => x.type === 'trun')) {
        samples += buf.readUInt32BE(trun.off + trun.hdr + 4);
      }
      trafs.push({ trackId, samples });
    }
  }
  return trafs;
}

const av = fs.readFileSync(avPath);
const audio = fs.readFileSync(audioPath);
const avTop = boxes(av, 0, av.length);
const audioTop = boxes(audio, 0, audio.length);
const avMoov = find(avTop, 'moov');
if (!avMoov || avTop[0].type !== 'ftyp') fail('av input missing ftyp/moov');
const tracks = trackTable(av, avMoov);
const audioTrack = [...tracks].find(([, t]) => t.handler === 'soun');
const videoTrack = [...tracks].find(([, t]) => t.handler === 'vide');
if (!audioTrack || !videoTrack) fail('av input must have one vide + one soun track');
const [audioId] = audioTrack;
const [videoId] = videoTrack;

// Audio input: exactly one moof+mdat pair (single fragment), one
// traf. Its track id is remapped onto the AV audio track.
const aMoofs = audioTop.filter((b) => b.type === 'moof');
if (aMoofs.length !== 1) fail(`audio input moof count=${aMoofs.length}, want 1`);
const aMoof = aMoofs[0];
const aMdat = audioTop[audioTop.indexOf(aMoof) + 1];
if (!aMdat || aMdat.type !== 'mdat') fail('audio moof not followed by mdat');
const audioFrag = Buffer.from(audio.subarray(aMoof.off, aMdat.off + aMdat.size));
const aTrafs = patchMoof(audioFrag, boxes(audioFrag, 0, audioFrag.length)[0], tracks,
  { seqSet: 1, trackIdMap: new Map([[1, audioId]]) });
if (aTrafs.length !== 1 || aTrafs[0].trackId !== audioId) {
  fail(`audio fragment trafs=${JSON.stringify(aTrafs)}`);
}
if (aTrafs[0].samples < 20) fail(`audio fragment samples=${aTrafs[0].samples} < 20`);

// AV body: everything after moov, moofs shifted past the audio
// fragment. Head keeps ftyp+moov (empty_moov declares both tracks).
const avBody = Buffer.from(av.subarray(avMoov.off + avMoov.size));
let avMoofCount = 0;
for (const b of boxes(avBody, 0, avBody.length)) {
  if (b.type !== 'moof') continue;
  avMoofCount++;
  patchMoof(avBody, b, tracks, { seqDelta: 1, tfdtShiftSec: shiftSec });
}
if (!avMoofCount) fail('av input has no moof');

const out = Buffer.concat([av.subarray(0, avMoov.off + avMoov.size), audioFrag, avBody]);

// Self-check the written shape: first moof audio-only with >=20
// samples, second moof carries the video track. Generation fails
// loudly here instead of as a confusing aPktsBeforeV=0 in CI.
const outMoofs = boxes(out, 0, out.length).filter((b) => b.type === 'moof');
const first = patchMoof(Buffer.from(out), outMoofs[0], tracks, {});
const second = patchMoof(Buffer.from(out), outMoofs[1], tracks, {});
if (first.length !== 1 || first[0].trackId !== audioId || first[0].samples < 20) {
  fail(`first moof not audio-first: ${JSON.stringify(first)}`);
}
if (!second.some((t) => t.trackId === videoId)) {
  fail(`second moof missing video traf: ${JSON.stringify(second)}`);
}
fs.writeFileSync(outPath, out);
console.log(`[audiofirst] ok bytes=${out.length} audioSamplesFirst=${first[0].samples} ` +
  `audioTrack=${audioId} videoTrack=${videoId} avMoofs=${avMoofCount} shiftSec=${shiftSec}`);
