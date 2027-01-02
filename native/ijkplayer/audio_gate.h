// Audio startup gate: pure logic, no FFmpeg/Win32 deps.
//
// The gate holds audio (and the master clock) until the first
// video frame, but the hold is a TOTAL 700ms cap across all
// packets, never per packet. The per-packet version crawled:
// gateOpen only opens on the first video frame, so while that
// frame was missing every queued audio packet waited the full
// 700ms (user log 2027-01-02 resume splice: aPktsBeforeV=188,
// aq drained exactly 3 packets per 2s perf line, aclock
// advanced 0.68s in 23s wall, firstFrameMs=25473).
//
// One deadline for the whole startup, set ONCE by the first
// gated packet; after it expires the gate opens and
// audio/clock run realtime whether or not the first frame has
// arrived. The only re-arm is after a user pause (the wait was
// parked, not crawling), mirroring the pre-extraction code.
//
// src/shared/audioGate.ts is the same algorithm in TS so the
// fake-clock unit test (tests/audioGate.spec.ts) can simulate
// dozens of audio packets queued before the first frame -- a
// packet order the CI demuxer will not reproduce (CI
// 53286670280: aPktsBeforeV=0 despite the audio-first sample).
// tests/package.spec.ts locks the cap value and the set-once
// guard on both sides so the mirror cannot drift silently.
#pragma once

struct AudioGate {
  static constexpr long long kCapUs = 700000; // 700ms total
  long long deadlineUs = 0; // 0 = not armed yet
  int deadlineSets = 0;     // must stay 1 per startup (pause re-arm excluded)

  // First gated packet arms the single deadline; later packets
  // must NOT move it. Returns true while the caller should wait.
  bool armIfNeeded(bool gateOpen, long long nowUs) {
    if (!gateOpen && deadlineUs == 0) {
      deadlineUs = nowUs + kCapUs;
      deadlineSets++;
    }
    return shouldWait(gateOpen, nowUs);
  }
  bool shouldWait(bool gateOpen, long long nowUs) const {
    return !gateOpen && deadlineUs != 0 && nowUs < deadlineUs;
  }
  // True once the total cap has expired with the gate still
  // shut: caller opens the gate and never waits again.
  bool expired(bool gateOpen, long long nowUs) const {
    return !gateOpen && deadlineUs != 0 && nowUs >= deadlineUs;
  }
  // User pause parks the wait; on resume the remaining hold is
  // a fresh cap so pause time never counts as gate crawl.
  void rearmAfterPause(long long nowUs) { deadlineUs = nowUs + kCapUs; }
};
