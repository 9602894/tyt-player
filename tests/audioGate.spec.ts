import { describe, expect, it } from 'vitest';
import { AUDIO_GATE_CAP_MS, AudioGate } from '../src/shared/audioGate';

// Fake-clock simulation of the audio thread at startup: packets
// are processed sequentially; each gated packet blocks the
// thread until the gate opens (first video frame at
// gateOpensAtMs, Infinity = never) or its wait expires. The
// clock only advances by waiting, so totalWaitMs is exactly
// what the native aGateMs accumulates.
function simulate(
  packetCount: number,
  gateOpensAtMs: number,
  waitForPacket: (nowMs: number, gateOpen: () => boolean) => number,
): { totalWaitMs: number; endMs: number } {
  let nowMs = 0;
  let totalWaitMs = 0;
  for (let i = 0; i < packetCount; i++) {
    const waited = waitForPacket(nowMs, () => nowMs >= gateOpensAtMs);
    totalWaitMs += waited;
    nowMs += waited;
  }
  return { totalWaitMs, endMs: nowMs };
}

// Current logic (mirror of native audio_gate.h): one deadline
// armed once; expiry opens the gate for every later packet.
function totalCapWait(gate: AudioGate, state: { open: boolean }) {
  return (nowMs: number, gateOpen: () => boolean): number => {
    if (state.open || gateOpen()) { state.open = true; return 0; }
    gate.armIfNeeded(false, nowMs);
    const until = Math.min(gate.deadlineMs, Infinity);
    const waited = Math.max(0, until - nowMs);
    if (gate.expired(false, nowMs + waited)) state.open = true; // gate expired: total cap reached
    return waited;
  };
}

// The pre-fix per-packet logic: w0 reset every frame, each
// packet waits the full cap while the first frame is missing.
function perPacketWait(nowMs: number, gateOpen: () => boolean): number {
  if (gateOpen()) return 0;
  return AUDIO_GATE_CAP_MS; // av_gettime()-w0<700000, w0 fresh per packet
}

describe('audio startup gate total cap', () => {
  it('dozens of audio packets before first frame: total wait <= 700ms, deadline set once', () => {
    const gate = new AudioGate();
    const state = { open: false };
    // 188 packets = user 2027-01-02 resume splice queue depth;
    // first video frame never arrives during the queue drain.
    const { totalWaitMs } = simulate(188, Infinity, totalCapWait(gate, state));
    expect(totalWaitMs).toBeLessThanOrEqual(AUDIO_GATE_CAP_MS);
    expect(gate.deadlineSets).toBe(1);
    expect(state.open).toBe(true); // expired open, audio runs realtime
  });

  it('the same assertion catches the old per-packet wait', () => {
    const { totalWaitMs } = simulate(188, Infinity, perPacketWait);
    // 188 * 700ms crawl: this is the firstFrameMs=25473 shape.
    // If the gate ever regresses to per-packet, the <=700ms
    // assertion above fails by two orders of magnitude.
    expect(totalWaitMs).toBeGreaterThan(AUDIO_GATE_CAP_MS);
    expect(() => expect(totalWaitMs).toBeLessThanOrEqual(AUDIO_GATE_CAP_MS)).toThrow();
  });

  it('gate opened by first frame at 300ms: wait stops there, later packets free', () => {
    const gate = new AudioGate();
    const state = { open: false };
    let nowMs = 0;
    let totalWaitMs = 0;
    for (let i = 0; i < 60; i++) {
      const gateOpen = nowMs >= 300;
      if (state.open || gateOpen) { state.open = true; continue; }
      gate.armIfNeeded(false, nowMs);
      const waited = Math.max(0, Math.min(gate.deadlineMs, 300) - nowMs);
      totalWaitMs += waited;
      nowMs += waited;
    }
    expect(totalWaitMs).toBe(300);
    expect(gate.deadlineSets).toBe(1);
  });

  it('pause re-arm does not count as a second deadline set', () => {
    const gate = new AudioGate();
    expect(gate.armIfNeeded(false, 0)).toBe(true);
    expect(gate.deadlineMs).toBe(AUDIO_GATE_CAP_MS);
    gate.rearmAfterPause(5000); // parked 5s, fresh cap on resume
    expect(gate.deadlineMs).toBe(5000 + AUDIO_GATE_CAP_MS);
    expect(gate.deadlineSets).toBe(1);
    expect(gate.shouldWait(false, 5000)).toBe(true);
    expect(gate.expired(false, 5000 + AUDIO_GATE_CAP_MS)).toBe(true);
  });
});
