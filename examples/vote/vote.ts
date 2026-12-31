import { BusinessError, read } from 'mud-framework-core';
import type {
  Extension,
  RequestContext,
  StorageTransaction,
  WorkContext,
  WorkEvent,
} from 'mud-framework-core';

export type VoteVersion = 'v1' | 'v2';

const LEASE_MS = 60_000;
const SNAPSHOT = 'vote.snapshot';
export const VOTE_WORK_LIMITS = {
  maxEventTargetsPerWork: 4096,
  maxEventBytesPerWork: 1_048_576,
} as const;

interface VoteTotalRow {
  readonly count: number;
  readonly total: number;
}

function isVoteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validTotals(row: VoteTotalRow): boolean {
  return isVoteNumber(row.count) && isVoteNumber(row.total);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readValue(payload: unknown): number {
  const value = isRecord(payload) ? payload.value : undefined;
  if (!isVoteNumber(value)) {
    throw new BusinessError(
      'BAD_REQUEST',
      'vote.submit requires a non-negative safe integer payload.value',
    );
  }
  return value;
}

/**
 * A deliberately world-free extension: a public join binds an anonymous
 * Session, and a session request updates the one accumulated SQLite row.
 */
export function voteExtension(version: VoteVersion): Extension {
  return {
    name: 'vote',
    requires: { transactions: 'full', uniqueConstraint: true },
    register: (registrar) => {
      registrar.register(
        'vote.join',
        async (ctx) => {
          const sessionId = `anonymous:${ctx.connectionId}`;
          await subscribe(ctx.storage, sessionId, version);
          ctx.bindSession(sessionId);
          return { sessionId };
        },
        { access: 'public', mayChangeSession: true },
      );

      registrar.register('vote.submit', async (ctx, payload) => {
        const total = await accumulate(ctx, readValue(payload));
        const now = Date.now();
        await pruneExpired(ctx.storage, now);
        const result = { version, ...total };
        ctx.emitToSessions(
          await subscribers(ctx.storage, now),
          'vote.total',
          result,
        );
        return result;
      });
    },
    startWork({ run, stopping }) {
      const snapshot = () => {
        void run(async (ctx) => {
          const total = await readTotal(ctx);
          const ids = await subscribers(ctx.storage, Date.now());
          ctx.emitToSessions(ids, SNAPSHOT, { version, ...total });
        });
      };
      process.on('SIGUSR2', snapshot);
      stopping.addEventListener(
        'abort',
        () => process.off('SIGUSR2', snapshot),
        { once: true },
      );
    },
  };
}

async function subscribers(
  storage: StorageTransaction,
  now: number,
): Promise<string[]> {
  const rows = await storage.query<{ session_id: string }>(
    read(`SELECT session_id FROM vote_subscribers
          WHERE expires_at_ms > ? ORDER BY session_id`),
    [now],
  );
  return rows.map((row) => row.session_id);
}

function pruneExpired(storage: StorageTransaction, now: number): Promise<void> {
  return storage.execute(
    'DELETE FROM vote_subscribers WHERE expires_at_ms <= ?',
    [now],
  );
}

async function subscribe(
  storage: StorageTransaction,
  sessionId: string,
  version: VoteVersion,
): Promise<void> {
  const now = Date.now();
  const expires = now + LEASE_MS;
  await pruneExpired(storage, now);
  // Renewals cannot increase fan-out. Only new leases need the whole list.
  const renewed = await storage.write(
    'UPDATE vote_subscribers SET expires_at_ms = ? WHERE session_id = ? RETURNING 1',
    [expires, sessionId],
  );
  if (renewed.length > 0) return;

  const ids = await subscribers(storage, now);
  ids.push(sessionId);
  if (
    ids.length > VOTE_WORK_LIMITS.maxEventTargetsPerWork ||
    snapshotBytes(ids, version) > VOTE_WORK_LIMITS.maxEventBytesPerWork
  ) {
    throw new BusinessError(
      'VOTE_SUBSCRIPTION_FULL',
      'vote snapshot target or byte budget exhausted',
    );
  }
  await storage.execute(
    'INSERT INTO vote_subscribers (session_id, expires_at_ms) VALUES (?, ?)',
    [sessionId, expires],
  );
}

function snapshotBytes(ids: readonly string[], version: VoteVersion): number {
  // Charge the full one-event array, reserving both counters' widest legal
  // representation. A later vote must not invalidate an admitted lease.
  const snapshot: WorkEvent = {
    targets: ids.map((sessionId) => ({ kind: 'session', sessionId })),
    event: SNAPSHOT,
    payload: {
      version,
      count: Number.MAX_SAFE_INTEGER,
      total: Number.MAX_SAFE_INTEGER,
    },
  };
  return Buffer.byteLength(JSON.stringify([snapshot]));
}

async function readTotal(
  ctx: RequestContext | WorkContext,
): Promise<VoteTotalRow> {
  const rows = await ctx.storage.query<VoteTotalRow>(
    read('SELECT count, total FROM vote_totals WHERE singleton = 1'),
  );
  const current = rows[0];
  if (current === undefined || !validTotals(current)) {
    const code = 'VOTE_INVALID_TOTALS';
    ctx.logger.error(
      { code },
      'vote_totals requires one row with non-negative safe integer count and total',
    );
    throw new BusinessError(code, 'stored vote totals are invalid');
  }
  return current;
}

async function accumulate(
  ctx: RequestContext,
  value: number,
): Promise<VoteTotalRow> {
  const current = await readTotal(ctx);
  const next = { count: current.count + 1, total: current.total + value };
  if (!validTotals(next)) {
    throw new BusinessError(
      'VOTE_OVERFLOW',
      'vote count or total would exceed the safe integer range',
    );
  }
  await ctx.storage.execute(
    `UPDATE vote_totals
     SET count = ?, total = ?
     WHERE singleton = 1`,
    [next.count, next.total],
  );
  return next;
}

/** Exposed for the tiny Server entry and for callers that want a default. */
export const DEFAULT_VOTE_VERSION: VoteVersion = 'v1';

export function readVoteVersion(raw: string | undefined): VoteVersion {
  if (raw === undefined || raw.length === 0) {
    return DEFAULT_VOTE_VERSION;
  }
  if (raw === 'v1' || raw === 'v2') {
    return raw;
  }
  throw new Error(
    `unknown vote Server version ${JSON.stringify(raw)}; expected v1 or v2`,
  );
}
