import { describe, expect, test } from 'bun:test';

import type { EventBacklogSnapshot } from 'mud-framework-core';
import {
  advanceTimersByTime,
  withFakeTimers,
} from 'mud-framework-test-support';

import {
  BACKLOG_INTERVAL_MS,
  BACKLOG_PROBE_TIMEOUT_MS,
  BACKLOG_RELEASE_TIMEOUT_MS,
  startBacklogSampling,
} from '../../../game/load/backlog.ts';
import type { BacklogReport } from '../../../game/load/backlog.ts';
import { printBacklog } from '../../../game/load/report.ts';

const EMPTY: EventBacklogSnapshot = {
  connections: 0,
  frames: 0,
  bytes: 0,
  backlogDisconnects: 0,
};

function reportText(report: BacklogReport | undefined): string {
  const lines: string[] = [];
  printBacklog(report, (line) => lines.push(line));
  return lines.join('\n');
}

describe('Portal event backlog', () => {
  test('samples only the shared window and separates independent peaks from release', () =>
    withFakeTimers(async () => {
      const fromMs = Date.now() + BACKLOG_INTERVAL_MS * 2;
      const untilMs = fromMs + BACKLOG_INTERVAL_MS * 3;
      const snapshots = [
        { ...EMPTY, connections: 3, frames: 3, bytes: 300 },
        { ...EMPTY, connections: 1, frames: 5, bytes: 250 },
        { connections: 2, frames: 2, bytes: 400, backlogDisconnects: 1 },
        // Session frames can remain without any nonempty Connection queue.
        { connections: 0, frames: 7, bytes: 500, backlogDisconnects: 2 },
        { ...EMPTY, backlogDisconnects: 2 },
      ];
      const probes: number[] = [];
      const finish = startBacklogSampling({ fromMs, untilMs }, async () => {
        probes.push(Date.now());
        return { eventBacklog: snapshots.shift() };
      });
      await advanceTimersByTime(BACKLOG_INTERVAL_MS * 2);
      await advanceTimersByTime(BACKLOG_INTERVAL_MS);
      await advanceTimersByTime(BACKLOG_INTERVAL_MS);
      await advanceTimersByTime(BACKLOG_INTERVAL_MS * 2);
      expect(probes).toEqual([
        fromMs,
        fromMs + BACKLOG_INTERVAL_MS,
        untilMs - BACKLOG_INTERVAL_MS,
      ]);
      const finishing = finish();
      await advanceTimersByTime(BACKLOG_INTERVAL_MS);
      const report = await finishing;
      expect(report).toEqual({
        samples: 3,
        failures: 0,
        peak: { connections: 3, frames: 5, bytes: 400, backlogDisconnects: 1 },
        release: {
          samples: 2,
          failures: 0,
          status: 'zero',
          elapsedMs: BACKLOG_INTERVAL_MS,
          last: { ...EMPTY, backlogDisconnects: 2 },
        },
      });
      expect(reportText(report)).toContain(
        'sampled peaks: connections=3 frames=5 bytes=400; cumulative backlogDisconnects=1',
      );
      expect(reportText(report)).toContain('status=zero');
    }));

  test('bounds a stalled probe without overlapping probes or turning misses into zeros', () =>
    withFakeTimers(async () => {
      const signals: AbortSignal[] = [];
      const fromMs = Date.now();
      const finish = startBacklogSampling(
        { fromMs, untilMs: fromMs + BACKLOG_PROBE_TIMEOUT_MS },
        (signal) => {
          signals.push(signal);
          return new Promise<never>(() => {});
        },
      );
      await advanceTimersByTime(BACKLOG_PROBE_TIMEOUT_MS);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
      const finishing = finish();
      await advanceTimersByTime(BACKLOG_RELEASE_TIMEOUT_MS);
      const report = await finishing;
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(report.samples).toBe(0);
      expect(report.failures).toBe(1);
      expect(report.release.samples).toBe(0);
      expect(report.release.failures).toBeGreaterThan(0);
      const text = reportText(report);
      expect(text).toContain('sampled peaks: unavailable');
      expect(text).toContain('status=unavailable');
      expect(text).toContain('last: unavailable');
      expect(text).not.toContain('frames=0');
    }));

  test('keeps the last valid nonzero residue through failed probes until timeout', () =>
    withFakeTimers(async () => {
      const last = {
        connections: 1,
        frames: 2,
        bytes: 200,
        backlogDisconnects: 3,
      };
      const replies = [
        { eventBacklog: { ...EMPTY, frames: -1 } },
        { eventBacklog: last },
        { eventBacklog: { connections: 0, frames: 0, bytes: 0 } },
      ];
      const fromMs = Date.now();
      const finish = startBacklogSampling(
        { fromMs, untilMs: fromMs + BACKLOG_INTERVAL_MS },
        async () => {
          const reply = replies.shift();
          if (reply === undefined)
            throw new Error('health endpoint unavailable');
          return reply;
        },
      );
      await advanceTimersByTime(BACKLOG_INTERVAL_MS);
      const finishing = finish();
      await advanceTimersByTime(BACKLOG_INTERVAL_MS);
      await advanceTimersByTime(BACKLOG_INTERVAL_MS);
      await advanceTimersByTime(
        BACKLOG_RELEASE_TIMEOUT_MS - 2 * BACKLOG_INTERVAL_MS,
      );
      const report = await finishing;
      expect(report.failures).toBe(1);
      expect(report.peak).toBeUndefined();
      expect(report.release).toEqual({
        samples: 1,
        failures: 2,
        status: 'timeout',
        last,
        elapsedMs: BACKLOG_RELEASE_TIMEOUT_MS,
      });
      expect(reportText(report)).toContain(
        'last: connections=1 frames=2 bytes=200',
      );
    }));

  test('an external Portal is skipped, never reported as empty', () => {
    expect(reportText(undefined)).toBe(
      'portal event backlog: skipped (LOAD_URL provides no control endpoint)',
    );
  });
});
