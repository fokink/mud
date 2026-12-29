import {
  createJsonLogger,
  IpcExecutor,
  runServerProcess,
  spawnBunServer,
} from 'mud-framework-core';
import type { Extension } from 'mud-framework-core';
import { SqliteBackend } from 'mud-framework-storage-sqlite';

import { environmentLine } from './environment.ts';
import {
  latencyStats,
  latencyText,
  write,
  writeError,
} from './game/support.ts';

/** Request → result through the real Bun IPC path, before ConnectionLayer fan-out. */
const WARMUP = 10;
const SAMPLES = 100;
const TIMEOUT_MS = 30_000;
const MIB = 1024 ** 2;
const workloads = [
  { method: 'broadcast.base', targets: 1024, payloadBytes: 1024 },
  { method: 'broadcast.wide', targets: 65_536, payloadBytes: 1024 },
  { method: 'broadcast.4MiB', targets: 1024, payloadBytes: 4 * MIB },
  { method: 'broadcast.32MiB', targets: 1024, payloadBytes: 32 * MIB },
];
type Workload = (typeof workloads)[number];

const broadcast: Extension = {
  name: 'broadcast',
  register(registrar) {
    for (const { method, targets, payloadBytes } of workloads) {
      // Prebuild only the business inputs. emitToSessions builds fresh addresses
      // on every request, and only the result carries the large payload.
      const ids = Array.from({ length: targets }, (_, index) => `s${index}`);
      const payload = 'x'.repeat(payloadBytes);
      registrar.register(
        method,
        (ctx) => {
          ctx.emitToSessions(ids, 'notice', payload);
          return Promise.resolve(null);
        },
        { access: 'public' },
      );
    }
  },
};

async function roundTrip(
  executor: IpcExecutor,
  { method, targets, payloadBytes }: Workload,
  index: number,
): Promise<number> {
  const request = {
    requestId: `${method}:${index}`,
    connectionId: 'bench',
    method,
    payload: null,
  };
  const started = Bun.nanoseconds();
  const outcome = await executor.execute(request);
  const elapsed = Bun.nanoseconds() - started;
  if (!outcome.ok) {
    throw new Error(`${request.requestId}: ${outcome.error.code}`);
  }
  // A failed send can still produce a successful bare result. Never accept
  // it as a broadcast, even during warmup.
  const event = outcome.events?.[0];
  if (
    outcome.result !== null ||
    outcome.events?.length !== 1 ||
    event?.event !== 'notice' ||
    event.targets.length !== targets ||
    typeof event.payload !== 'string' ||
    event.payload.length !== payloadBytes
  ) {
    throw new Error(`${request.requestId}: unexpected broadcast result`);
  }
  return elapsed;
}

async function measure(
  executor: IpcExecutor,
  workload: Workload,
): Promise<string> {
  // Array.fromAsync awaits each mapper result before starting the next request.
  const samples = await Array.fromAsync(
    { length: WARMUP + SAMPLES },
    (_, index) => roundTrip(executor, workload, index),
  );
  const stats = latencyStats(samples.slice(WARMUP));
  return `targets ${workload.targets}  payload bytes ${workload.payloadBytes}  latency ms: ${latencyText(stats)}`;
}

const logger = createJsonLogger({ level: 'warn', sink: writeError });

async function main(): Promise<void> {
  write(environmentLine({ cores: true }));
  write(
    `broadcast IPC round trip: ${WARMUP} warmup + ${SAMPLES} sequential requests per group`,
  );
  const executor = new IpcExecutor({
    spawn: () =>
      spawnBunServer({
        command: [process.execPath, import.meta.path, 'server'],
      }),
    timeoutMs: TIMEOUT_MS,
    maxReplays: 0,
    logger,
  });
  let lines: string[];
  try {
    await executor.start();
    lines = await Array.fromAsync(workloads, (workload) =>
      measure(executor, workload),
    );
  } finally {
    await executor.close();
  }
  write(lines.join('\n'));
}

try {
  if (process.argv[2] === 'server') {
    await runServerProcess({
      createBackend: () => SqliteBackend.open(),
      extensions: [broadcast],
      timeoutMs: TIMEOUT_MS,
      logger,
    });
  } else {
    await main();
  }
} catch (error) {
  writeError(
    `broadcast benchmark failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
