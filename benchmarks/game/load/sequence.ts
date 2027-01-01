/**
 * Say sequence accounting shared by the generator's sender and receiver paths.
 *
 * A sequence number is reserved for an attempt but only committed when the
 * Server accepted the `say`. Failed attempts (queue full, timeout, closed
 * client) therefore leave no hole: the retry reuses the same seq, and a
 * receiver that got every accepted say sees a contiguous run. A timed-out
 * attempt may still have been broadcast, so its retry can arrive twice under
 * one seq; that is counted as a duplicate, never as a gap (see README).
 */

export interface SaySequence {
  /** Next seq an attempt may use; only an accepted say advances it. */
  nextSeq: number;
}

export function beginSaySequence(sequence: SaySequence): number {
  return sequence.nextSeq;
}

export function commitSaySequence(sequence: SaySequence, seq: number): void {
  // The client has one say in flight, so only the current reservation can
  // commit. Guarding on equality keeps a stale result from skipping a seq.
  if (sequence.nextSeq === seq) {
    sequence.nextSeq += 1;
  }
}

export interface SenderArrivals {
  epoch: number;
  current: EpochArrivals;
  /** Allocate history only when a second epoch arrives in this receiver room. */
  previous?: Map<number, EpochArrivals>;
}

interface EpochArrivals {
  firstSeq: number;
  lastSeq: number;
  /** Sparse inclusive holes, not a set growing with every delivered event. */
  holes?: [number, number][];
}

/** Gaps are only meaningful inside one (sender, epoch) successful sequence. */
export interface ArrivalDelta {
  /** A late arrival can also close a previously observed hole (-1). */
  readonly gap: number;
  readonly duplicate: boolean;
  readonly lateEpoch: boolean;
}

export function observeArrival(
  seen: Map<string, SenderArrivals>,
  sender: string,
  epoch: number,
  seq: number,
): ArrivalDelta {
  const state = seen.get(sender);
  if (state === undefined) {
    seen.set(sender, { epoch, current: { firstSeq: seq, lastSeq: seq } });
    return { gap: 0, duplicate: false, lateEpoch: false };
  }
  // A newer epoch does not close earlier holes: the sender can return to
  // this room before an earlier delivery (or its duplicate) arrives.
  if (epoch > state.epoch) {
    (state.previous ??= new Map()).set(state.epoch, state.current);
    state.epoch = epoch;
    state.current = { firstSeq: seq, lastSeq: seq };
    return { gap: 0, duplicate: false, lateEpoch: false };
  }
  const lateEpoch = epoch < state.epoch;
  const known = lateEpoch ? state.previous?.get(epoch) : state.current;
  if (known === undefined) {
    (state.previous ??= new Map()).set(epoch, { firstSeq: seq, lastSeq: seq });
    return { gap: 0, duplicate: false, lateEpoch };
  }
  if (seq > known.lastSeq || seq < known.firstSeq) {
    const forward = seq > known.lastSeq;
    const start = forward ? known.lastSeq + 1 : seq + 1;
    const end = forward ? seq - 1 : known.firstSeq - 1;
    if (start <= end) (known.holes ??= []).push([start, end]);
    if (forward) known.lastSeq = seq;
    else known.firstSeq = seq;
    return { gap: end - start + 1, duplicate: false, lateEpoch };
  }
  if (known.holes !== undefined) {
    for (const [index, [start, end]] of known.holes.entries()) {
      if (seq < start || seq > end) continue;
      known.holes.splice(index, 1);
      if (start < seq) known.holes.push([start, seq - 1]);
      if (seq < end) known.holes.push([seq + 1, end]);
      return { gap: -1, duplicate: false, lateEpoch };
    }
  }
  return { gap: 0, duplicate: true, lateEpoch };
}
