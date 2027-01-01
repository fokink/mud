import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { messageOf } from '../../../packages/core/src/shared/validation.ts';
import { environmentLine } from '../../environment.ts';
import {
  combineCleanupFailures,
  portalData,
  stopAndReport,
} from '../cleanup.ts';
import { integerText, write, writeError } from '../support.ts';
import type { PortalData, PortalHandle } from '../support.ts';
import { healthProbe, startBacklogSampling } from './backlog.ts';
import type { BacklogReport } from './backlog.ts';
import {
  collectResults,
  planGenerators,
  sendGo,
  senderSessionIds,
  spawnGenerator,
  startLoadPortal,
  stopGenerators,
  waitForReady,
} from './orchestrator.ts';
import type { GeneratorHandle, LoadPortalOptions } from './orchestrator.ts';
import {
  aggregateResults,
  buildSummary,
  printAggregate,
  printBacklog,
  printPerGenerator,
  printResources,
  printServerStats,
} from './report.ts';
import { ResourceSampler } from './resources.ts';
import type { ResourceReport } from './resources.ts';
import { readServerStatsFile } from './server-stats.ts';
import type { ServerStatsRead } from './server-stats.ts';
import {
  effectiveThinkMs,
  measurementWindow,
  mixText,
  readMainConfig,
  serverStatsLabel,
} from './support.ts';
import type { MainConfig } from './support.ts';

/**
 * Player-level load entry point: the coordinator spawns a real Portal + Server
 * and one or more `client.ts` generator processes. Each generator owns its
 * clients' WebSocket connections and its own event loop, so the client noise
 * that the single-process microbenchmarks pay is spread the way it would be
 * across players' machines. It is still one host: both the generators and the
 * framework share the CPU and the wall clock, so this measures a same-host
 * approximation, not a machine-independent capacity.
 *
 * This file only wires the phases together and prints the run header/summary;
 * process and generator lifecycle live in `orchestrator.ts`, aggregation and
 * formatting in `report.ts`, sampling in `resources.ts` and `backlog.ts`.
 */

interface Directories {
  readonly scratchDir: string;
  readonly dataDir: string | undefined;
  readonly resultsDir: string;
  readonly userDataDir: boolean;
}

/**
 * Default data lives under the system temp directory, which is tmpfs on most
 * Linux hosts; a point of this benchmark is to rerun with LOAD_DATA_DIR on the
 * target filesystem to price fsync. A user-provided data directory is never
 * removed; the scratch directory holding generator results is.
 */
function prepareDirectories(config: MainConfig): Directories {
  if (config.shared.externalUrl !== undefined) {
    // The external Portal owns its own data directory; only generator results
    // need a scratch location.
    const scratchDir = mkdtempSync(join(tmpdir(), 'mud-load-'));
    const resultsDir = join(scratchDir, 'results');
    mkdirSync(resultsDir);
    return { scratchDir, dataDir: undefined, resultsDir, userDataDir: false };
  }
  if (config.dataDirectory !== undefined) {
    mkdirSync(config.dataDirectory, { recursive: true });
    const scratchDir = mkdtempSync(join(tmpdir(), 'mud-load-results-'));
    return {
      scratchDir,
      dataDir: config.dataDirectory,
      resultsDir: scratchDir,
      userDataDir: true,
    };
  }
  const scratchDir = mkdtempSync(join(tmpdir(), 'mud-load-'));
  const dataDir = join(scratchDir, 'data');
  const resultsDir = join(scratchDir, 'results');
  mkdirSync(dataDir);
  mkdirSync(resultsDir);
  return { scratchDir, dataDir, resultsDir, userDataDir: false };
}

async function main(): Promise<void> {
  const config = readMainConfig();
  const thinkMs = effectiveThinkMs(config.shared);
  const resourceJsonlRaw = process.env.LOAD_RESOURCE_JSONL?.trim();
  const resourceJsonl =
    resourceJsonlRaw !== undefined && resourceJsonlRaw.length > 0
      ? resolve(resourceJsonlRaw)
      : undefined;

  write('mud-framework player-level load benchmark');
  write(environmentLine({ cores: true }));
  write(
    `config: clients=${integerText(config.clients)} senders=${integerText(config.senders)} listeners=${integerText(config.clients - config.senders)} generators=${config.generators} room-size=${config.shared.roomSize} mode=${config.shared.mode} duration=${config.shared.durationSec}s warmup=${config.shared.warmupSec}s think=${thinkMs}ms mix=${mixText(config.shared.mix)} request-timeout=${config.shared.requestTimeoutMs}ms server-stats=${serverStatsLabel(config.shared.externalUrl, config.serverStats)}`,
  );

  let portal: PortalHandle | undefined;
  let unclaimed: PortalData | undefined;
  let sampler: ResourceSampler | undefined;
  let finishBacklog: ReturnType<typeof startBacklogSampling> | undefined;
  let serverStatsFile: string | undefined;
  let serverStats: ServerStatsRead | undefined;
  const generators: GeneratorHandle[] = [];
  const keepReasons = config.keep ? ['LOAD_KEEP=1'] : [];
  let summary: string | undefined;
  let primaryFailure: unknown;
  let hasPrimaryFailure = false;
  const cleanupFailures: unknown[] = [];
  try {
    const dirs = prepareDirectories(config);
    unclaimed = portalData(dirs.dataDir ?? dirs.scratchDir, {
      scratchDirectory: dirs.scratchDir,
      keepReason: () =>
        keepReasons.length > 0 ? keepReasons.join('; ') : undefined,
      afterStop() {
        if (dirs.userDataDir)
          write(
            `cleanup: kept data dir ${dirs.dataDir} (LOAD_DATA_DIR is user-owned)`,
          );
        if (serverStatsFile !== undefined)
          serverStats = readServerStatsFile(serverStatsFile);
      },
    });
    const plans = planGenerators(config, dirs.resultsDir);
    write(
      `data dir: ${dirs.dataDir ?? 'not used (external Portal)'}${dirs.userDataDir ? ' (LOAD_DATA_DIR; never removed)' : ''}`,
    );
    write(`result dir: ${dirs.resultsDir}`);

    let url: string;
    if (config.shared.externalUrl !== undefined) {
      url = config.shared.externalUrl;
      write(
        `portal: reusing ${url}; spawn, Server pid sampling, Server stats and cleanup are skipped`,
      );
    } else {
      let options: LoadPortalOptions = { serverStats: false };
      if (config.serverStats) {
        serverStatsFile = join(dirs.resultsDir, 'server-stats.json');
        const senderSessionsFile = join(dirs.resultsDir, 'sender-sessions.txt');
        writeFileSync(senderSessionsFile, senderSessionIds(plans).join('\n'));
        options = { serverStats: true, serverStatsFile, senderSessionsFile };
      }
      const data = unclaimed;
      unclaimed = undefined;
      portal = await startLoadPortal(data, config.shared, options);
      url = portal.url;
      write(`portal: spawned pid ${portal.pid}, listening on ${url}`);
    }

    sampler = new ResourceSampler(portal, resourceJsonl);
    sampler.start();
    if (resourceJsonl !== undefined) {
      write(`resources jsonl: ${resourceJsonl}`);
    }

    write(
      `generators: ${plans.map((plan) => `${plan.index}:${plan.clients}(${plan.senders} senders)`).join(' ')}`,
    );
    const setupStartedMs = Date.now();
    for (const plan of plans) {
      generators.push(spawnGenerator(plan, url, config));
    }
    await waitForReady(generators);
    write(
      `setup: all generators ready after ${((Date.now() - setupStartedMs) / 1000).toFixed(2)} s; releasing measurement barrier`,
    );
    const startMs = await sendGo(generators);
    if (portal?.controlUrl !== undefined) {
      const { warmupSec, durationSec } = config.shared;
      finishBacklog = startBacklogSampling(
        measurementWindow(startMs, warmupSec, durationSec),
        healthProbe(portal.controlUrl),
      );
    }

    const results = await collectResults(generators, config.shared);
    printPerGenerator(results);
    if (results.some((result) => !result.measurementValid)) {
      throw new Error(
        'invalid measurement: disconnected clients or a sender issued no command in the measurement window',
      );
    }
    const aggregate = aggregateResults(results);
    printAggregate(aggregate, config);
    summary = buildSummary(aggregate, config);
  } catch (error) {
    primaryFailure = error;
    hasPrimaryFailure = true;
  } finally {
    const captureCleanup = async (
      operation: () => void | Promise<void>,
    ): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        cleanupFailures.push(error);
      }
    };
    let resources: ResourceReport | undefined;
    let backlog: BacklogReport | undefined;

    // Keep release polling out of the existing resource measurement.
    await captureCleanup(() => {
      resources = sampler?.stop();
    });
    await captureCleanup(async () => {
      const { leftovers, progressFailures } = await stopGenerators(generators);
      if (leftovers.length > 0) {
        const reason = `generator pid(s) ${leftovers.join(', ')} did not exit`;
        keepReasons.push(reason);
        cleanupFailures.push(
          new Error(`load benchmark cleanup failed: ${reason}`),
        );
      }
      cleanupFailures.push(...progressFailures);
    });
    await captureCleanup(async () => {
      backlog = await finishBacklog?.();
    });
    await captureCleanup(async () => {
      if (portal !== undefined) {
        await stopAndReport(portal, 'load');
      } else if (unclaimed !== undefined) {
        // An external Portal or a setup error before spawn has no local writer.
        write(`cleanup: ${unclaimed.cleanup('not spawned')}`);
      }
    });
    await captureCleanup(() => {
      if (backlog !== undefined || config.shared.externalUrl !== undefined) {
        printBacklog(backlog);
      }
    });
    await captureCleanup(() => {
      if (resources !== undefined) {
        printResources(resources);
      }
    });
    await captureCleanup(() => {
      if (config.shared.externalUrl !== undefined) {
        write(
          'server ipc/handler stats: skipped (LOAD_URL reuses an external Portal that does not run the benchmark Server entry)',
        );
      } else if (!config.serverStats) {
        write(
          'server ipc/handler stats: server-stats disabled (the production Server entry ran without the benchmark counting channel)',
        );
      } else if (serverStats !== undefined) {
        printServerStats(serverStats, config.senders);
      }
    });
  }

  if (cleanupFailures.length > 0) {
    const combined = combineCleanupFailures(
      hasPrimaryFailure ? primaryFailure : undefined,
      cleanupFailures,
    );
    if (combined !== undefined) throw combined;
  }
  if (hasPrimaryFailure) throw primaryFailure;

  if (summary !== undefined) {
    write(summary);
  }
}

await main().catch((error: unknown) => {
  writeError(`load benchmark failed: ${messageOf(error)}`);
  process.exitCode = 1;
});

if (process.exitCode !== undefined && process.exitCode !== 0) {
  // oxlint-disable-next-line unicorn/no-process-exit -- a failed run must not hang on handles it cannot close
  process.exit(1);
}
