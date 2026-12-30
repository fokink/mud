import { BusinessError, read } from 'mud-framework-core';
import type {
  Extension,
  RequestContext,
  WorkContext,
} from 'mud-framework-core';

export type VoteVersion = 'v1' | 'v2';

interface VoteTotalRow {
  readonly count: number;
  readonly total: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readValue(payload: unknown): number {
  const value = isRecord(payload) ? payload.value : undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new BusinessError(
      'BAD_REQUEST',
      'vote.submit requires a non-negative integer payload.value',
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
          ctx.bindSession(sessionId);
          await ctx.storage.execute(
            `INSERT INTO vote_subscribers (session_id)
             VALUES (?)
             ON CONFLICT(session_id) DO NOTHING`,
            [sessionId],
          );
          return { sessionId };
        },
        { access: 'public', mayChangeSession: true },
      );

      registrar.register('vote.submit', async (ctx, payload) => {
        const value = readValue(payload);
        const total = await accumulate(ctx, value);
        await broadcast(ctx, 'vote.total', version, total);
        return { version, count: total.count, total: total.total };
      });
    },
    startWork({ run, stopping }) {
      const snapshot = () => {
        void run(async (ctx) =>
          broadcast(ctx, 'vote.snapshot', version, await readTotal(ctx)),
        );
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

async function broadcast(
  ctx: WorkContext | RequestContext,
  event: string,
  version: VoteVersion,
  total: VoteTotalRow,
): Promise<void> {
  const subscribers = await ctx.storage.query<{ session_id: string }>(
    read('SELECT session_id FROM vote_subscribers ORDER BY session_id'),
  );
  ctx.emitToSessions(
    subscribers.map((subscriber) => subscriber.session_id),
    event,
    { version, count: total.count, total: total.total },
  );
}

async function readTotal(
  ctx: RequestContext | WorkContext,
): Promise<VoteTotalRow> {
  const rows = await ctx.storage.query<VoteTotalRow>(
    read('SELECT count, total FROM vote_totals WHERE singleton = 1'),
  );
  const current = rows[0];
  if (current === undefined) {
    throw new Error('vote_totals singleton row is missing');
  }
  return current;
}

async function accumulate(
  ctx: RequestContext,
  value: number,
): Promise<VoteTotalRow> {
  const current = await readTotal(ctx);
  const next = { count: current.count + 1, total: current.total + value };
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
