import type { EventBacklogSnapshot } from 'mud-framework-core';
import { sleep, withDeadline } from 'mud-framework-test-support';

import { isRecord } from '../../../packages/core/src/shared/validation.ts';
import type { MeasurementWindow } from './support.ts';

export const BACKLOG_INTERVAL_MS = 100;
export const BACKLOG_PROBE_TIMEOUT_MS = 500;
export const BACKLOG_RELEASE_TIMEOUT_MS = 2000;

type Probe = (signal: AbortSignal) => Promise<unknown>;

export function healthProbe(url: string): Probe {
  return async (signal) => {
    const response = await fetch(url, { signal, redirect: 'error' });
    return response.ok ? response.json() : undefined;
  };
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

async function sample(
  probe: Probe,
  remainingMs: number,
): Promise<EventBacklogSnapshot | undefined> {
  const controller = new AbortController();
  try {
    // Include reading the body in the deadline, not just receiving headers.
    const body = await withDeadline(
      probe(controller.signal),
      Math.min(remainingMs, BACKLOG_PROBE_TIMEOUT_MS),
      'GET /health',
    );
    if (!isRecord(body) || !isRecord(body.eventBacklog)) return undefined;
    const { connections, frames, bytes, backlogDisconnects } =
      body.eventBacklog;
    if (
      !isCount(connections) ||
      !isCount(frames) ||
      !isCount(bytes) ||
      !isCount(backlogDisconnects)
    ) {
      return undefined;
    }
    return { connections, frames, bytes, backlogDisconnects };
  } catch {
    // A failed observation isn't a zero queue or a failed player request.
    return undefined;
  } finally {
    controller.abort();
  }
}

interface ReleaseReport {
  readonly samples: number;
  readonly failures: number;
  readonly status: 'zero' | 'timeout' | 'unavailable';
  readonly elapsedMs: number;
  readonly last: EventBacklogSnapshot | undefined;
}

export interface BacklogReport {
  readonly samples: number;
  readonly failures: number;
  readonly peak: EventBacklogSnapshot | undefined;
  readonly release: ReleaseReport;
}

/** Called after the generators exit, before the Portal can discard queues on stop. */
async function observeRelease(probe: Probe): Promise<ReleaseReport> {
  const start = performance.now();
  const deadline = start + BACKLOG_RELEASE_TIMEOUT_MS;
  let samples = 0;
  let failures = 0;
  let last: EventBacklogSnapshot | undefined;
  let status: ReleaseReport['status'] = 'unavailable';
  while (performance.now() < deadline) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- stop at the first empty snapshot, with only one probe in flight
    const snapshot = await sample(probe, deadline - performance.now());
    if (snapshot === undefined) {
      failures += 1;
    } else {
      samples += 1;
      last = snapshot;
      // Disconnects are cumulative over the Portal lifetime, not queued work.
      if (
        snapshot.connections === 0 &&
        snapshot.frames === 0 &&
        snapshot.bytes === 0
      ) {
        status = 'zero';
        break;
      }
      status = 'timeout';
    }
    const delay = Math.min(BACKLOG_INTERVAL_MS, deadline - performance.now());
    if (delay <= 0) break;
    // oxlint-disable-next-line eslint/no-await-in-loop -- bound the polling rate even when the endpoint fails immediately
    await sleep(delay);
  }
  return {
    samples,
    failures,
    status,
    elapsedMs: performance.now() - start,
    last,
  };
}

/** Keep independent high-water marks, not a history proportional to run time. */
export function startBacklogSampling(
  window: MeasurementWindow,
  probe: Probe,
): () => Promise<BacklogReport> {
  let samples = 0;
  let failures = 0;
  let peak: EventBacklogSnapshot | undefined;
  let pending: Promise<void> | undefined;
  const measure = async (remainingMs: number): Promise<void> => {
    const snapshot = await sample(probe, remainingMs);
    pending = undefined;
    if (snapshot === undefined || Date.now() >= window.untilMs) {
      failures += 1;
      return;
    }
    samples += 1;
    peak = {
      connections: Math.max(peak?.connections ?? 0, snapshot.connections),
      frames: Math.max(peak?.frames ?? 0, snapshot.frames),
      bytes: Math.max(peak?.bytes ?? 0, snapshot.bytes),
      backlogDisconnects: snapshot.backlogDisconnects,
    };
  };
  const tick = (): void => {
    const now = Date.now();
    if (pending || now < window.fromMs || now >= window.untilMs) return;
    pending = measure(window.untilMs - now);
  };
  const timer = setInterval(tick, BACKLOG_INTERVAL_MS);
  tick();
  return async () => {
    clearInterval(timer);
    await pending;
    return { samples, failures, peak, release: await observeRelease(probe) };
  };
}
