// HLS relay scheduling (2026-12-30): website m3u8 was smooth on the
// html5 kernel (hls.js: parallel fragment fetch, 90-120s MSE stock,
// playlist polling independent of fragment delivery) but stuttered
// on the ijkplayer kernel. Two relay-side causes:
//  1. Part downloads shared one FIFO connection pool: prefetch
//     segments' part 0 queued ahead of the head segment's later
//     parts, so in-order delivery waited on prefetch while the
//     head segment (the one being played) starved.
//  2. The pump refetched the playlist before delivering every
//     segment, so already-downloaded segments sat undelivered for
//     the whole playlist fetch on slow sites.
// PartScheduler always runs the lowest (seq, part) first, so head
// parts preempt queued prefetch parts whenever a slot frees.
// hlsDeliveryAction keeps delivery of an already-launched head
// segment ahead of any playlist refetch.

export class PartScheduler {
  private active = 0;
  private queue: Array<{ seq: number; idx: number; run: () => void }> = [];

  constructor(private cap: number) {}

  acquire(seq: number, idx: number, run: () => void): void {
    if (this.active < this.cap) {
      this.active += 1;
      run();
    } else {
      this.queue.push({ seq, idx, run });
    }
  }

  release(): void {
    this.active -= 1;
    if (!this.queue.length) return;
    // Head segment first: lowest seq, then lowest part index.
    let best = 0;
    for (let i = 1; i < this.queue.length; i++) {
      const a = this.queue[i];
      const b = this.queue[best];
      if (a.seq < b.seq || (a.seq === b.seq && a.idx < b.idx)) best = i;
    }
    const [next] = this.queue.splice(best, 1);
    this.active += 1;
    next.run();
  }

  get activeCount(): number { return this.active; }
  get queuedCount(): number { return this.queue.length; }
}

/** Deliver a launched head segment before refetching the playlist. */
export function hlsDeliveryAction(
  nextSeq: number,
  inflightSeqs: ReadonlySet<number> | ReadonlyMap<number, unknown>,
): 'deliver' | 'fetch-playlist' {
  return nextSeq >= 0 && inflightSeqs.has(nextSeq) ? 'deliver' : 'fetch-playlist';
}

/** Prefetch depth shrinks when relay stock is already deep. */
export function hlsPrefetchAhead(bufferedBytes: number): number {
  if (bufferedBytes > 16 * 1024 * 1024) return 2;
  if (bufferedBytes > 8 * 1024 * 1024) return 5;
  return 8;
}
