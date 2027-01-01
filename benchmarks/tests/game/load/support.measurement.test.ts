import { describe, expect, test } from 'bun:test';

import {
  EVENT_WINDOW_MS,
  Histogram,
  eventWindowIndex,
  goStartMsOf,
  maxEventWindowIndex,
  measurementWindow,
} from '../../../game/load/support.ts';

describe('histogram percentiles', () => {
  const lastEdgeNs = 60_000_000_000;

  test('a rank in the overflow bucket is a lower bound, not a value below the minimum', () => {
    const histogram = new Histogram();
    histogram.record(70_000_000_000);

    expect(histogram.summary()).toEqual({
      count: 1,
      minNs: 70_000_000_000,
      p50: { ns: lastEdgeNs, lowerBound: true },
      p95: { ns: lastEdgeNs, lowerBound: true },
      p99: { ns: lastEdgeNs, lowerBound: true },
      maxNs: 70_000_000_000,
      overflow: 1,
    });
  });

  test('only ranks that land in the overflow bucket are lower bounds', () => {
    const histogram = new Histogram();
    for (let index = 0; index < 98; index += 1) {
      histogram.record(1_000_000);
    }
    histogram.record(70_000_000_000);
    histogram.record(80_000_000_000);
    const summary = histogram.summary();

    expect(summary.p95.lowerBound).toBe(false);
    expect(summary.p95.ns).toBeGreaterThanOrEqual(1_000_000);
    expect(summary.p95.ns).toBeLessThan(lastEdgeNs);
    expect(summary.p99).toEqual({ ns: lastEdgeNs, lowerBound: true });
    expect(summary.overflow).toBe(2);
  });

  test('a sample on the last edge still has an upper bound', () => {
    const histogram = new Histogram();
    histogram.record(lastEdgeNs);

    expect(histogram.summary()).toMatchObject({
      p99: { ns: lastEdgeNs, lowerBound: false },
      overflow: 0,
    });
  });
});

describe('event latency windows', () => {
  const base = 1_700_000_000_000;

  test('uses fixed 5-minute buckets from the measurement start', () => {
    expect(EVENT_WINDOW_MS).toBe(300_000);
    expect(eventWindowIndex(base, base)).toBe(0);
    expect(eventWindowIndex(base + 299_999, base)).toBe(0);
    expect(eventWindowIndex(base + 300_000, base)).toBe(1);
    expect(eventWindowIndex(base + 600_000, base)).toBe(2);
  });

  test('a short run keeps a single window', () => {
    expect(eventWindowIndex(base + 299_999, base)).toBe(0);
  });

  test('a timestamp before the measurement start is clamped to window 0', () => {
    expect(eventWindowIndex(base - 1, base)).toBe(0);
  });

  test('the allowed index ends at the last bucket starting inside a positive run', () => {
    const fromMs = 0;
    expect(maxEventWindowIndex(fromMs, 0)).toBe(0);
    expect(maxEventWindowIndex(fromMs, 1)).toBe(0);
    expect(maxEventWindowIndex(fromMs, 300_000)).toBe(0);
    expect(maxEventWindowIndex(fromMs, 300_001)).toBe(1);
    expect(maxEventWindowIndex(fromMs, 600_000)).toBe(1);
  });
});

describe('measurement window', () => {
  test('the shared go timestamp wins over each generator receipt time', () => {
    const line = 'go 1700000000000';
    const startMs = goStartMsOf(line);
    if (startMs === undefined) {
      throw new Error('test fixture did not parse');
    }
    // Two generators read the same stdin line 1 ms and 50 ms later. Neither
    // receipt time may enter the window.
    const windowForReceipt = (
      _receivedAtMs: number,
    ): ReturnType<typeof measurementWindow> => measurementWindow(startMs, 0, 5);

    expect(windowForReceipt(1_700_000_000_000)).toEqual(
      windowForReceipt(1_700_000_000_050),
    );
    expect(windowForReceipt(1_700_000_000_050)).toEqual({
      fromMs: 1_700_000_000_000,
      untilMs: 1_700_000_005_000,
    });
  });

  test('warmup shifts both window edges from the shared start', () => {
    expect(measurementWindow(1000, 3, 5)).toEqual({
      fromMs: 4000,
      untilMs: 9000,
    });
    expect(measurementWindow(1000, 0, 5)).toEqual({
      fromMs: 1000,
      untilMs: 6000,
    });
  });

  test('the go parser requires a non-negative timestamp', () => {
    expect(goStartMsOf('go 123')).toBe(123);
    expect(goStartMsOf('  go 123  ')).toBe(123);
    expect(goStartMsOf('go')).toBeUndefined();
    expect(goStartMsOf('go abc')).toBeUndefined();
    expect(goStartMsOf('go -1')).toBeUndefined();
  });
});
