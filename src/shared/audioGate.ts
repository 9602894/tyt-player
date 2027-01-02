// Audio startup gate, TS mirror of native/ijkplayer/audio_gate.h
// (same algorithm, milliseconds instead of microseconds).
//
// Why a mirror: the regression shape -- dozens of audio packets
// queued before the first video packet (user 2027-01-02:
// aPktsBeforeV=188, firstFrameMs=25473) -- cannot be reproduced
// through the CI demuxer, which interleaves/reorders packets
// regardless of sample shape (CI 53284632383 / 53285331277 /
// 53286670280 all read aPktsBeforeV=0; local ffmpeg 9.1 reads
// the same sample audio-first). So the gate logic itself is
// unit-tested here with a fake clock, the native header carries
// the identical logic into the player, and tests/package.spec.ts
// locks cap + set-once guard on both sides against drift. The
// CI playback run still asserts firstFrameMs<3000 and
// aGateMs<=750 on the real splice path; aPktsBeforeV there is
// recorded, not asserted (see scripts/ci-player-test.cjs).
//
// The cap is TOTAL across packets, never per packet: one
// deadline armed once by the first gated packet; after expiry
// the gate opens and audio/clock run realtime even if the
// first frame never arrived. Only a user pause re-arms.
export const AUDIO_GATE_CAP_MS = 700;

export class AudioGate {
  deadlineMs = 0; // 0 = not armed yet
  deadlineSets = 0; // must stay 1 per startup (pause re-arm excluded)

  armIfNeeded(gateOpen: boolean, nowMs: number): boolean {
    if (!gateOpen && this.deadlineMs === 0) {
      this.deadlineMs = nowMs + AUDIO_GATE_CAP_MS;
      this.deadlineSets += 1;
    }
    return this.shouldWait(gateOpen, nowMs);
  }
  shouldWait(gateOpen: boolean, nowMs: number): boolean {
    return !gateOpen && this.deadlineMs !== 0 && nowMs < this.deadlineMs;
  }
  expired(gateOpen: boolean, nowMs: number): boolean {
    return !gateOpen && this.deadlineMs !== 0 && nowMs >= this.deadlineMs;
  }
  rearmAfterPause(nowMs: number): void {
    this.deadlineMs = nowMs + AUDIO_GATE_CAP_MS;
  }
}
