import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';

import { rejectionOf, withDeadline } from '@fokink/mud-test-support';

import {
  addressReader,
  CLOSE_WAIT_MS,
  expectNoLifecycleLeftovers,
  expectPortalListeners,
  finishChild,
  finishUnspawned,
  logAfterStartup,
  DRILL,
  LOG_TRIGGER_TIMEOUT_MS,
  PORTAL,
  PORT_PROBE_TIMEOUT_MS,
  PROCESS_DEADLINE_MS,
  readProcessOutput,
  SETTLE_TIMEOUT_MS,
  TAG_NAME,
  taggedProcesses,
  tempDirs,
  TEMP_PREFIX,
} from './support/game-slice-hot-switch.lifecycle.ts';
import type { PortalAddresses } from './support/game-slice-hot-switch.lifecycle.ts';
import { realProcessTestTimeout } from './support/two-process-harness.ts';

// Server stderr is inherited. Retain only known diagnostics or system error
// names, never arbitrary arguments or paths (even on a cut first line).
const startupDiagnostics = [
  /^portal failed: Failed to start server\. Is port \d{1,5} in use\?/,
  /^portal failed: ipc executor failed to start: server did not become ready within \d{1,10}ms/,
  /^error: Module not found/,
  /^FAIL portal stdout closed before it printed both addresses/,
  /^FAIL cleanup: unclean shutdown; preserved/,
];

function stderrTail(tail: string): string {
  const text = Bun.stripANSI(tail).trim();
  if (!text) return '<empty>';
  return text
    .split(/\r?\n/)
    .slice(-6)
    .map((line) => {
      for (const pattern of startupDiagnostics) {
        const match = pattern.exec(line);
        if (match !== null) {
          return match[0] === line ? line : `${match[0]} <redacted>`;
        }
      }
      const code = line
        .match(/\bE[A-Z0-9]+\b/g)
        ?.find((name) => Object.hasOwn(constants.errno, name));
      return code ?? `<redacted: ${line.length} chars>`;
    })
    .join(' | ');
}

async function withPublishedAddresses(
  child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>,
  options: {
    source: 'drill' | 'Portal';
    deadline: number;
    tag: string;
    directory: string;
    onStdout?: (text: string) => void;
  },
  run: (
    addresses: PortalAddresses,
    output: {
      stdout: Promise<string>;
      stderr: Promise<string>;
      dropStdout: () => void;
    },
  ) => Promise<void>,
): Promise<void> {
  const { source, deadline, tag, directory } = options;
  const reader = addressReader(source);
  const published = Promise.withResolvers<PortalAddresses>();
  const output = new AbortController();
  const dropStdout = new AbortController();
  const stdout = readProcessOutput(child.stdout, deadline - Date.now(), {
    signal: AbortSignal.any([output.signal, dropStdout.signal]),
    onText(text) {
      options.onStdout?.(text);
      const addresses = reader.push(text);
      if (addresses !== undefined) published.resolve(addresses);
    },
  });
  let tail = '';
  const stderr = readProcessOutput(child.stderr, deadline - Date.now(), {
    signal: output.signal,
    onText(text) {
      tail = (tail + text).slice(-2048);
    },
  });
  const pumps = Promise.allSettled([stdout, stderr]);
  const eof = new Error(
    source === 'drill'
      ? 'drill EOF before published addresses'
      : 'Portal stdout ended before addresses',
  );
  void stdout.then(() => published.reject(eof), published.reject);
  let failure: unknown;
  try {
    const addresses = await withDeadline(
      published.promise,
      Math.max(1, deadline - Date.now()),
      `${source} published addresses`,
    );
    await run(addresses, {
      stdout,
      stderr,
      dropStdout: () => dropStdout.abort(),
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // Reject on EOF, not exit: a live child can close stdout and hold stderr.
    // Enrich the same error (also when aggregated) after the bounded drain.
    const signalAtCleanup = child.signalCode;
    try {
      await finishChild(child, output, pumps, { tag, directory, failure });
    } finally {
      if (failure === eof) {
        const signal =
          signalAtCleanup === null &&
          (child.signalCode === 'SIGKILL' ||
            child.signalCode === constants.signals.SIGKILL)
            ? 'unknown (cleanup requested kill)'
            : child.signalCode;
        eof.message += `; ${reader.summary()} exit=${child.exitCode} signal=${signal} stderr=${stderrTail(tail)}`;
      }
    }
  }
}

function stdoutReleasePath(directory: string) {
  return join(directory, 'release-stdout');
}

function gatedServer(directory: string) {
  const release = join(directory, 'unused-startup-release');
  writeFileSync(release, 'release');
  return {
    GAME_SLICE_SERVER_ENTRY: join(
      import.meta.dir,
      'fixtures',
      'game-slice-startup-gate.ts',
    ),
    HOT_SWITCH_STARTUP_GATE: join(directory, 'unused-startup-gate'),
    HOT_SWITCH_STARTUP_GATE_RELEASE: release,
    HOT_SWITCH_SERVER_STDOUT_RELEASE: stdoutReleasePath(directory),
  };
}

const failureTimeout = realProcessTestTimeout({
  waitsMs: [PROCESS_DEADLINE_MS],
  cleanupMs: SETTLE_TIMEOUT_MS,
});

async function publicationFailure(
  mode: 'control' | 'ws' | 'timeout' | 'noise' | 'alive' | 'signal' | 'spawn',
  temporaryRoot = tmpdir(),
) {
  const directory = mkdtempSync(join(temporaryRoot, 'publication-eof-'));
  const tag = `publication-${mode}-${process.pid}-${Date.now()}`;
  const deadline = Date.now() + PROCESS_DEADLINE_MS;
  let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  try {
    child = Bun.spawn({
      cmd:
        mode === 'spawn'
          ? ['/definitely-missing-bun-binary-for-publication-test']
          : [
              process.execPath,
              '--no-env-file',
              join(
                import.meta.dir,
                'fixtures',
                'game-slice-publication-failure.ts',
              ),
              mode,
            ],
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        [TAG_NAME]: tag,
        TMPDIR: temporaryRoot,
        PORTAL_PORT: '0',
        GAME_SLICE_CONTROL: '1',
        GAME_SLICE_DATA_DIR: directory,
        ...gatedServer(directory),
      },
    });
  } catch (error) {
    finishUnspawned(directory, error);
  }
  let stdout = '';
  const failure = await rejectionOf(
    withPublishedAddresses(
      child,
      {
        source: mode === 'timeout' || mode === 'signal' ? 'drill' : 'Portal',
        deadline,
        directory,
        tag,
        onStdout(text) {
          stdout += text;
        },
      },
      async () => {
        throw new Error('unexpected publication');
      },
    ),
  );
  expect(existsSync(directory)).toBe(false);
  expect(failure).not.toBeInstanceOf(AggregateError);
  expect(taggedProcesses(tag)).toEqual([]);
  return { message: failure.message, stdout, child };
}

describe('EOF before address publication', () => {
  test('removes the gated directory when spawn synchronously fails with ENOENT', async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), 'publication-eof-root-'));
    try {
      const failure = await rejectionOf(
        publicationFailure('spawn', temporaryRoot),
      );
      expect(failure).not.toBeInstanceOf(AggregateError);
      expect(failure).toHaveProperty('code', 'ENOENT');
      expect(readdirSync(temporaryRoot)).toEqual([]);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  test.each(['control', 'ws'] as const)(
    'reports a failed %s bind and releases the gated Server',
    async (mode) => {
      const { message, stdout } = await publicationFailure(mode);
      expect(stdout.includes('server process stopped')).toBe(mode === 'ws');
      expect(stdout.includes('server process did not exit')).toBe(false);
      expect(message).toContain('Portal stdout ended before addresses');
      expect(message).toContain(
        `ws=false control=false serverReady=${mode === 'ws'}`,
      );
      expect(message).toContain('exit=1 signal=null');
      expect(message).toContain(
        'portal failed: Failed to start server. Is port 0 in use?',
      );
    },
    failureTimeout,
  );

  test(
    'retains a drill startup timeout before subsequent cleanup diagnostics',
    async () => {
      const { message } = await publicationFailure('timeout');
      expect(message).toContain('drill EOF before published addresses');
      expect(message).toContain('ws=false control=false');
      expect(message).toContain('serverReady=not-forwarded');
      expect(message).toContain('exit=1 signal=null');
      expect(message).toContain('Module not found <redacted>');
      expect(message).toContain('server did not become ready within 10000ms');
      expect(message).not.toContain('private-');
    },
    failureTimeout,
  );

  test(
    'still fails on exit zero with only opaque lines in the stderr tail',
    async () => {
      const { message } = await publicationFailure('noise');
      expect(message).toContain('exit=0 signal=null');
      expect(message).not.toContain('ENOENT');
      expect(message).not.toContain('private-');
      expect(message).toEndWith('<redacted: 3 chars>');
    },
    failureTimeout,
  );

  test(
    'fails on EOF with stderr still open and does not blame cleanup SIGKILL',
    async () => {
      const { message, child } = await publicationFailure('alive');
      expect(child.signalCode).toBe('SIGKILL');
      expect(message).toContain('ws=false control=true');
      expect(message).not.toContain('http://127.0.0.1:1234/switch');
      expect(message).toContain('signal=unknown');
      expect(message).not.toContain('SIGKILL');
      expect(message).toContain('stderr=<empty>');
    },
    failureTimeout,
  );

  test(
    'keeps an observed signal, a partial address set and a bounded, redacted stderr tail',
    async () => {
      const { message } = await publicationFailure('signal');
      expect(message).toContain('ws=true control=false');
      expect(message).toContain('serverReady=not-forwarded');
      expect(message).not.toContain('ws://127.0.0.1:1234/');
      expect(message).toContain('signal=SIGTERM');
      expect(message).toContain('ENOENT');
      expect(message).not.toContain('EADDRINUSE');
      expect(message).not.toContain('private-');
      expect(message.length).toBeLessThan(1024);
    },
    failureTimeout,
  );
});

const stdoutCases = ['drill-ready', 'portal-epipe', 'switch', 'login'] as const;

function spawnStdoutCase(
  scenario: (typeof stdoutCases)[number],
  tag: string,
  { temporaryRoot = tmpdir(), executable = process.execPath } = {},
) {
  const gated = scenario === 'switch' || scenario === 'login';
  const prefix = gated ? TEMP_PREFIX : `${scenario}-`;
  const directory = mkdtempSync(join(temporaryRoot, prefix));
  try {
    const dirsBefore = tempDirs(directory);
    const deadline = Date.now() + PROCESS_DEADLINE_MS;
    const drill = scenario === 'drill-ready';
    const portalEnv = {
      PORTAL_PORT: '0',
      GAME_SLICE_DATA_DIR: directory,
      GAME_SLICE_CONTROL: '1',
    };
    const child = Bun.spawn({
      cmd: [executable, 'run', drill ? DRILL : PORTAL],
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        [TAG_NAME]: tag,
        ...(drill ? {} : portalEnv),
        ...(gated ? gatedServer(directory) : { TMPDIR: directory }),
      },
    });
    return { child, directory, dirsBefore, deadline };
  } catch (error) {
    return finishUnspawned(directory, error);
  }
}

describe('hot-switch drill lifecycle', () => {
  test.each(stdoutCases)(
    'synchronous spawn failure for %s preserves ENOENT and leaves no directory or process',
    async (scenario) => {
      const tag = `spawn-${scenario}-${process.pid}-${Date.now()}`;
      const temporaryRoot = mkdtempSync(join(tmpdir(), 'stdout-spawn-'));
      try {
        const executable = join(temporaryRoot, 'missing-bun');
        const failure = await rejectionOf(
          Promise.try(spawnStdoutCase, scenario, tag, {
            temporaryRoot,
            executable,
          }),
        );
        expect(failure).not.toBeInstanceOf(AggregateError);
        expect(failure).toHaveProperty('code', 'ENOENT');
        expect(failure).toHaveProperty('path', executable);
        expect(taggedProcesses(tag)).toEqual([]);
        expect(readdirSync(temporaryRoot)).toEqual([]);
      } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
      }
    },
  );

  test(
    'SIGINT after published addresses releases a nonempty set of ports',
    async () => {
      const tag = `ready-sigint-${process.pid}-${Date.now()}`;
      const {
        child,
        directory: sandbox,
        dirsBefore,
        deadline,
      } = spawnStdoutCase('drill-ready', tag);
      await withPublishedAddresses(
        child,
        { source: 'drill', deadline, tag, directory: sandbox },
        async (addresses, { stdout, stderr }) => {
          const ports = [
            Number(new URL(addresses.url).port),
            Number(new URL(addresses.controlUrl).port),
          ];
          expect(ports[0]).not.toBe(ports[1]);
          const expectReleased = await expectPortalListeners(ports);
          child.kill('SIGINT');
          expect(
            await withDeadline(
              child.exited,
              Math.max(1, deadline - Date.now()),
              'ready SIGINT exit',
            ),
          ).toBe(130);
          await withDeadline(
            stdout,
            Math.max(1, deadline - Date.now()),
            'ready stdout',
          );
          expect(
            await withDeadline(
              stderr,
              Math.max(1, deadline - Date.now()),
              'ready stderr',
            ),
          ).toContain('interrupted by SIGINT');
          expectReleased();
          expectNoLifecycleLeftovers(dirsBefore, tag, sandbox);
        },
      );
    },
    realProcessTestTimeout({
      // Only the two reachability checks before SIGINT need socket timeouts.
      waitsMs: [PROCESS_DEADLINE_MS, 2 * PORT_PROBE_TIMEOUT_MS],
      cleanupMs: SETTLE_TIMEOUT_MS,
    }),
  );

  test(
    'closing the Portal stdout stops it and its Server',
    async () => {
      const tag = `epipe-${process.pid}-${Date.now()}`;
      const output = new AbortController();
      let pumps: Promise<PromiseSettledResult<string>[]> = Promise.resolve([]);
      let failure: unknown;
      const {
        child,
        directory: sandbox,
        dirsBefore,
        deadline,
      } = spawnStdoutCase('portal-epipe', tag);
      try {
        const stderrPump = readProcessOutput(
          child.stderr,
          deadline - Date.now(),
          { signal: output.signal },
        );
        pumps = Promise.allSettled([stderrPump]);
        // Drop the read end before the listening line is written.
        await withDeadline(
          child.stdout.cancel(),
          Math.max(1, deadline - Date.now()),
          'Portal stdout cancel',
        );
        const code = await withDeadline(
          child.exited,
          Math.max(1, deadline - Date.now()),
          'closed stdout Portal exit',
        );
        const stderr = await withDeadline(
          stderrPump,
          Math.max(1, deadline - Date.now()),
          'closed stdout stderr',
        );
        expect(code).not.toBe(0);
        expect(stderr).toContain('stdout closed');
        expectNoLifecycleLeftovers(dirsBefore, tag, sandbox);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        await finishChild(child, output, pumps, {
          tag,
          directory: sandbox,
          failure,
        });
      }
    },
    realProcessTestTimeout({
      waitsMs: [PROCESS_DEADLINE_MS],
      cleanupMs: SETTLE_TIMEOUT_MS,
    }),
  );

  test.each(['switch', 'login'] as const)(
    'closing the Portal stdout after startup stops it and its Server at the next %s log line',
    async (trigger) => {
      const tag = `late-epipe-${trigger}-${process.pid}-${Date.now()}`;
      const lateServerLine = 'server: late startup stdout';
      const lateServerOutput = Promise.withResolvers<void>();
      let stdout = '';
      const {
        child,
        directory: dataDirectory,
        deadline,
      } = spawnStdoutCase(trigger, tag);
      await withPublishedAddresses(
        child,
        {
          source: 'Portal',
          deadline,
          tag,
          directory: dataDirectory,
          onStdout(text) {
            stdout += text;
            if (stdout.includes(lateServerLine)) lateServerOutput.resolve();
          },
        },
        async (
          addresses,
          { stdout: stdoutPump, stderr: stderrPump, dropStdout },
        ) => {
          writeFileSync(stdoutReleasePath(dataDirectory), 'release');
          await withDeadline(
            lateServerOutput.promise,
            Math.max(1, deadline - Date.now()),
            'late Server stdout read by Portal parent',
          );
          expect(stdout).toContain(lateServerLine);
          dropStdout();
          await withDeadline(
            stdoutPump,
            Math.max(1, deadline - Date.now()),
            'Portal stdout release',
          );
          // The real Server line was read from the shared pipe before its reader
          // was cancelled; only the explicit trigger below may hit broken stdout.
          expect(child.exitCode).toBeNull();
          expect(child.signalCode).toBeNull();
          const expectReleased = await expectPortalListeners([
            Number(new URL(addresses.url).port),
            Number(new URL(addresses.controlUrl).port),
          ]);
          await logAfterStartup(
            trigger,
            addresses,
            Math.min(
              LOG_TRIGGER_TIMEOUT_MS,
              Math.max(1, deadline - Date.now()),
            ),
          );
          const code = await withDeadline(
            child.exited,
            Math.max(1, deadline - Date.now()),
            'Portal exit after a failed log write',
          );
          const stderr = await withDeadline(
            stderrPump,
            Math.max(1, deadline - Date.now()),
            'late closed stdout stderr',
          );
          expect(code).not.toBe(0);
          expect(stderr).toContain('stdout closed');
          expect(taggedProcesses(tag)).toEqual([]);
          expectReleased();
        },
      );
    },
    realProcessTestTimeout({
      // Login can spend the remaining-derived timeout on both connect and call;
      // at most the second timeout and bounded client close outlast the deadline.
      waitsMs: [
        PROCESS_DEADLINE_MS,
        LOG_TRIGGER_TIMEOUT_MS + CLOSE_WAIT_MS,
        2 * PORT_PROBE_TIMEOUT_MS,
      ],
      cleanupMs: SETTLE_TIMEOUT_MS,
    }),
  );
});
