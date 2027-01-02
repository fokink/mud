import { describe, expect, test } from 'bun:test';

import { aggregateResults } from '../../../game/load/report.ts';
import {
  EVENT_WINDOW_MS,
  parseLoadResultJson,
} from '../../../game/load/support.ts';
import { histogramJson } from './histogram.helpers.ts';

interface LoadResultFixture extends Record<string, unknown> {
  readonly events: Record<string, unknown>;
}

function loadResultFixture(senders: 0 | 1 = 1): LoadResultFixture {
  const histogram = histogramJson([]);
  const command = (): unknown => ({ count: 0, errors: 0, histogram });
  const who = histogramJson(senders > 0 ? [1000] : []);
  return {
    version: 1,
    generator: 0,
    clients: 2,
    senders,
    measuredSenders: senders,
    setupMs: 5,
    measuredFromMs: 10,
    measuredUntilMs: 20,
    commands: {
      look: command(),
      who: { count: who.count, errors: 0, histogram: who },
      move: command(),
      say: command(),
    },
    events: {
      saysAttempted: 0,
      saysSent: 0,
      saysFailed: 0,
      received: 0,
      gaps: 0,
      comparisons: 0,
      listenerUnique: 0,
      listenerGaps: 0,
      saysByRoom: {},
      duplicates: 0,
      staleRoom: 0,
      lateEpoch: 0,
      unparsed: 0,
      histogram,
      windows: [],
    },
    errors: {},
    senderDisconnects: { setup: 0, warmup: 0, measurement: 0 },
    listenerDisconnects: { setup: 0, warmup: 0, measurement: 0 },
    measurementValid: true,
    initialRooms: { square: 2 },
    roomMs: {},
    rooms: { square: 2 },
  };
}

describe('load result parsing', () => {
  const defaultSenders = 1;
  const parseDefault = () =>
    parseLoadResultJson(loadResultFixture(defaultSenders));

  test('a result without senders is rejected', () => {
    const result = loadResultFixture();
    delete result.senders;

    expect(() => parseLoadResultJson(result)).toThrow('result.senders');
  });

  test('a listener-only generator preserves zero senders', () => {
    const result = loadResultFixture(0);

    expect(parseLoadResultJson(result).senders).toBe(0);
  });

  test('an explicit sender count is preserved', () => {
    expect(parseDefault().senders).toBe(1);
  });

  test('a sender count above clients is rejected', () => {
    const result = { ...loadResultFixture(), senders: 3 };
    expect(() => parseLoadResultJson(result)).toThrow(
      'senders (3) exceeds clients (2)',
    );
  });

  test('a result without windows is rejected', () => {
    const result = loadResultFixture();
    delete result.events.windows;

    expect(() => parseLoadResultJson(result)).toThrow('events.windows');
  });

  test('a positive-duration result preserves an explicit empty window array', () => {
    const parsed = parseDefault();

    expect(parsed.measuredUntilMs - parsed.measuredFromMs).toBe(10);
    expect(parsed.events.windows).toEqual([]);
  });

  test.each([null, -1, 0.5, '1'])(
    'invalid sender count %j is rejected',
    (senders) => {
      expect(() =>
        parseLoadResultJson({ ...loadResultFixture(), senders }),
      ).toThrow('result.senders');
    },
  );

  test.each([null, {}, 'windows'])(
    'invalid windows %j is rejected',
    (windows) => {
      const result = loadResultFixture();
      expect(() =>
        parseLoadResultJson({
          ...result,
          events: { ...result.events, windows },
        }),
      ).toThrow('events.windows is not an array');
    },
  );

  test('zero-duration results retain an explicit empty window array', () => {
    const result = loadResultFixture();
    const parsed = parseLoadResultJson({ ...result, measuredUntilMs: 10 });

    expect(parsed.measuredFromMs).toBe(10);
    expect(parsed.measuredUntilMs).toBe(10);
    expect(parsed.events.windows).toEqual([]);
    expect(() =>
      parseLoadResultJson({ ...result, measuredUntilMs: 9 }),
    ).toThrow('ends before it starts');
  });

  test('zero-duration results still accept an aligned window zero', () => {
    const result = loadResultFixture();
    const json = histogramJson([1_000_000]);
    const window = {
      index: 0,
      fromMs: 10,
      untilMs: 10 + EVENT_WINDOW_MS,
      histogram: json,
    };
    const parsed = parseLoadResultJson({
      ...result,
      measuredUntilMs: 10,
      events: {
        ...result.events,
        received: 1,
        histogram: json,
        windows: [window],
      },
    });

    expect(parsed.events.windows).toEqual([window]);
    expect(() =>
      parseLoadResultJson({
        ...result,
        measuredUntilMs: 10,
        events: {
          ...result.events,
          windows: [{ ...window, index: 1, fromMs: 300_010, untilMs: 600_010 }],
        },
      }),
    ).toThrow('exceeds');
  });

  test('duplicate window indices are rejected', () => {
    const result = loadResultFixture();
    const window = {
      index: 0,
      fromMs: 10,
      untilMs: 10 + EVENT_WINDOW_MS,
      histogram: histogramJson([]),
    };
    expect(() =>
      parseLoadResultJson({
        ...result,
        events: { ...result.events, windows: [window, window] },
      }),
    ).toThrow('repeats index 0');
  });

  test('a window histogram count must match its buckets', () => {
    const result = loadResultFixture();
    expect(() =>
      parseLoadResultJson({
        ...result,
        events: {
          ...result.events,
          windows: [
            {
              index: 0,
              fromMs: 10,
              untilMs: 10 + EVENT_WINDOW_MS,
              histogram: { ...histogramJson([]), count: 1 },
            },
          ],
        },
      }),
    ).toThrow('does not match its buckets');
  });

  test('a window inside the measurement window is accepted', () => {
    const result = loadResultFixture();
    const fromMs = 10;
    const parsed = parseLoadResultJson({
      ...result,
      events: {
        ...result.events,
        windows: [
          {
            index: 0,
            fromMs,
            untilMs: fromMs + EVENT_WINDOW_MS,
            histogram: histogramJson([]),
          },
        ],
      },
    });

    expect(parsed.events.windows[0]?.index).toBe(0);
  });

  test.each([
    [1, 0],
    [299_999, 0],
    [300_000, 0],
    [300_001, 1],
    [600_000, 1],
  ])(
    'a %i ms run accepts window %i but rejects windows beyond its half-open range',
    (durationMs, lastIndex) => {
      const result = loadResultFixture();
      const at = (index: number): unknown => ({
        ...result,
        measuredUntilMs: 10 + durationMs,
        events: {
          ...result.events,
          windows: [
            {
              index,
              fromMs: 10 + index * EVENT_WINDOW_MS,
              untilMs: 10 + (index + 1) * EVENT_WINDOW_MS,
              histogram: histogramJson([]),
            },
          ],
        },
      });

      expect(() => parseLoadResultJson(at(lastIndex))).not.toThrow();
      expect(() => parseLoadResultJson(at(lastIndex + 1))).toThrow('exceeds');
      expect(() => parseLoadResultJson(at(100_000))).toThrow('exceeds');
    },
  );

  test('a window with misaligned bounds is rejected', () => {
    const result = loadResultFixture();
    expect(() =>
      parseLoadResultJson({
        ...result,
        events: {
          ...result.events,
          windows: [
            {
              index: 0,
              fromMs: 11,
              untilMs: 11 + EVENT_WINDOW_MS,
              histogram: histogramJson([]),
            },
          ],
        },
      }),
    ).toThrow('expected');
  });
});

describe('load result count conservation', () => {
  test('rejects 100 successful operations with no samples both at parse and aggregate time', () => {
    const result = parseLoadResultJson(loadResultFixture());
    const { commands } = result;
    const bad = {
      ...result,
      commands: { ...commands, look: { ...commands.look, count: 100 } },
    };
    expect(() => parseLoadResultJson(bad)).toThrow('commands.look.count');
    expect(() => aggregateResults([bad])).toThrow('commands.look.count');
    expect(() => parseLoadResultJson(null)).toThrow('not an object');
  });

  test('rejects a valid report with a missing sender even when another sender made multiple calls', () => {
    const result = parseLoadResultJson(loadResultFixture());
    const { commands } = result;
    const bad = {
      ...result,
      senders: 2,
      measuredSenders: 1,
      measurementValid: true,
      commands: {
        ...commands,
        look: { count: 2, errors: 0, histogram: histogramJson([1000, 2000]) },
      },
    };
    expect(() => parseLoadResultJson(bad)).toThrow('measurementValid');
    expect(() => aggregateResults([bad])).toThrow('measurementValid');
  });

  test('rejects a valid report with no measured commands', () => {
    const bad = { ...parseLoadResultJson(loadResultFixture(0)), senders: 1 };
    for (const measuredSenders of [0, 1]) {
      const contradictory = { ...bad, measuredSenders };
      expect(() => parseLoadResultJson(contradictory)).toThrow(
        'measurementValid',
      );
      expect(() => aggregateResults([contradictory])).toThrow(
        'measurementValid',
      );
    }
  });

  test('rejects matching command and histogram counts with empty buckets before merging', () => {
    const result = parseLoadResultJson(loadResultFixture());
    const { commands } = result;
    const histogram = { ...commands.look.histogram, count: 100 };
    const bad = {
      ...result,
      commands: {
        ...commands,
        look: { ...commands.look, count: 100, histogram },
      },
    };
    expect(() => parseLoadResultJson(bad)).toThrow(
      'does not match its buckets',
    );
    expect(() => aggregateResults([bad])).toThrow('does not match its buckets');
  });

  test('direct aggregation rejects a sparse histogram even when its populated buckets sum to the count', () => {
    const result = parseLoadResultJson(loadResultFixture());
    const { commands } = result;
    const counts: number[] = [];
    counts[1] = 100; // Bucket zero is missing, not a zero count.
    counts.push(...commands.look.histogram.counts.slice(2));
    const histogram = { ...commands.look.histogram, counts, count: 100 };
    const bad = {
      ...result,
      commands: {
        ...commands,
        look: { ...commands.look, count: 100, histogram },
      },
    };
    const missing = 'commands.look.histogram.counts[0]';
    expect(() => parseLoadResultJson(bad)).toThrow(missing);
    expect(() => aggregateResults([bad])).toThrow(missing);
  });

  test('rejects a total event histogram mismatch even when windows match received', () => {
    const result = parseLoadResultJson(loadResultFixture());
    const { events } = result;
    const window = {
      index: 0,
      fromMs: result.measuredFromMs,
      untilMs: result.measuredFromMs + EVENT_WINDOW_MS,
      histogram: histogramJson([1000]),
    };
    expect(() =>
      parseLoadResultJson({
        ...result,
        events: { ...events, received: 1, windows: [window] },
      }),
    ).toThrow('events.received does not match its histogram');
  });

  test('rejects inconsistent error, event, say and window counts', () => {
    const result = parseLoadResultJson(loadResultFixture());
    const { events } = result;
    expect(() =>
      parseLoadResultJson({ ...result, errors: { CLIENT_TIMEOUT: 1 } }),
    ).toThrow('command errors');
    expect(() =>
      parseLoadResultJson({
        ...result,
        events: { ...events, saysAttempted: 1 },
      }),
    ).toThrow('saysAttempted');
    expect(() =>
      parseLoadResultJson({
        ...result,
        events: { ...events, saysAttempted: 1, saysSent: 1 },
      }),
    ).toThrow('commands.say');
    expect(() =>
      parseLoadResultJson({
        ...result,
        events: { ...events, saysAttempted: 1, saysFailed: 1 },
      }),
    ).toThrow('commands.say');
    const missingSamples =
      'event windows hold 0 samples but it reported events.received=1';
    expect(() =>
      parseLoadResultJson({ ...result, events: { ...events, received: 1 } }),
    ).toThrow(missingSamples);
    expect(() =>
      parseLoadResultJson({
        ...result,
        events: { ...events, received: 1, histogram: histogramJson([1000]) },
      }),
    ).toThrow(missingSamples);
    expect(() =>
      parseLoadResultJson({
        ...result,
        senderDisconnects: { setup: 0, warmup: 1, measurement: 0 },
      }),
    ).toThrow('measurementValid');
    expect(() =>
      parseLoadResultJson({ ...result, initialRooms: { square: 1 } }),
    ).toThrow('room counts');
  });
});
