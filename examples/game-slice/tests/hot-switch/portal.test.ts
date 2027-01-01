import { expect, test } from 'bun:test';
import { join } from 'node:path';

import { withDeadline } from '@fokink/mud-test-support';

import { realProcessTestTimeout } from '../../../../tests/integration/support/two-process-harness.ts';

import { parsePortalLine, serverPidOf } from '../../src/portal-log.ts';

const PORTAL_OUTPUT_PROBE_TIMEOUT_MS = 5000;

test('process readiness identifies a cleanup target, not the granted Server', () => {
  for (const msg of [
    'server process ready',
    'server ready',
    'replacement server ready',
  ]) {
    const line = JSON.stringify({ msg, pid: 101 });
    const granted = msg !== 'server process ready';
    expect(parsePortalLine(line)).toEqual({
      kind: 'server-pid',
      pid: 101,
      granted,
    });
    expect(serverPidOf(line)).toBe(granted ? 101 : undefined);
  }
  for (const line of [
    'not json',
    '{"msg":"server ready","pid":0}',
    '{"msg":"unrelated","pid":102}',
  ]) {
    expect(parsePortalLine(line)).toBeUndefined();
    expect(serverPidOf(line)).toBeUndefined();
  }
});

test.each(['clean', 'signal', 'late pid'])(
  'Portal stop drains final logs and releases its timer (%s)',
  async (mode) => {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        '-e',
        `
        const { spawnPortal, awaitPortalReady } = await import(process.argv[1]);
        const mode = process.argv[2];
        const signal = mode === 'signal';
        let source;
        const stdout = new ReadableStream({ start(controller) { source = controller; } });
        const line = (msg, pid) => JSON.stringify({ msg, pid });
        const write = text => source.enqueue(new TextEncoder().encode(text));
        const killed = [];
        process.kill = (pid, sig) => {
          if (pid !== 103 || killed.includes(pid)) {
            throw Object.assign(new Error('gone'), { code: 'ESRCH' });
          }
          if (sig === 'SIGKILL') killed.push(pid);
          return true;
        };
        Bun.spawn = () => ({
          stdout,
          exited: Promise.resolve(signal ? 137 : 0),
          signalCode: signal ? 'SIGKILL' : null,
          exitCode: signal ? null : 0,
          kill() {
            setTimeout(() => {
              if (mode === 'late pid') write(line('server process ready', 103));
              source.close();
            }, 10);
          },
        });
        const handle = spawnPortal('unused');
        write([
          line('server process ready', 101),
          line('replacement server ready', 102),
          'portal: listening on ws://127.0.0.1:1/',
          'portal: control on http://127.0.0.1:2/switch',
          '',
        ].join('\\n'));
        const portal = await awaitPortalReady(handle);
        const result = await portal.stop();
        console.log(JSON.stringify({ initialPid: portal.initialPid, result, killed }));
      `,
        join(import.meta.dir, '../../hot-switch/portal.ts'),
        mode,
      ],
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 1500,
      killSignal: 'SIGKILL',
    });
    const [exitCode, text, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, stderr).toBe(0);
    const late = mode === 'late pid';
    expect(JSON.parse(text)).toEqual({
      initialPid: 102,
      result: {
        exitCode: mode === 'signal' ? null : 0,
        forced: late,
        pids: late ? [101, 102, 103] : [101, 102],
        survivors: [],
      },
      killed: late ? [103] : [],
    });
  },
);

test.each(['read error', 'pending read'] as const)(
  'Portal exit with a %s is not an inherited stdout EOF',
  async (outcome) => {
    const code = `
      const { spawnPortal } = await import(process.argv[1]);
      let source;
      const stdout = new ReadableStream({
        start(controller) { source = controller; },
      });
      const original = Bun.spawn;
      Bun.spawn = () => ({ stdout, exited: Promise.resolve(0) });
      try {
        const handle = spawnPortal('unused');
        void handle.ready.catch(() => undefined);
        if (process.argv[2] === 'read error') {
          source.error(new Error('injected output read failure'));
          await handle.pump;
        }
        const exited = await handle.waitExited(20);
        if (process.argv[2] === 'pending read') source.close();
        const after = await handle.waitExited(100);
        console.log(JSON.stringify({ exited, after }));
      } finally {
        Bun.spawn = original;
      }
    `;
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        '-e',
        code,
        join(import.meta.dir, '../../hot-switch/portal.ts'),
        outcome,
      ],
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = new Response(child.stdout).text();
    const stderr = new Response(child.stderr).text();
    try {
      const [exitCode, text, diagnostic] = await withDeadline(
        Promise.all([child.exited, stdout, stderr]),
        PORTAL_OUTPUT_PROBE_TIMEOUT_MS,
        'Portal output barrier probe',
      );
      expect(exitCode, diagnostic).toBe(0);
      const result: unknown = JSON.parse(text);
      expect(result).toEqual({
        exited: false,
        after: outcome === 'pending read',
      });
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
      await withDeadline(
        child.exited,
        PORTAL_OUTPUT_PROBE_TIMEOUT_MS,
        'Portal output probe exit',
      );
    }
  },
  realProcessTestTimeout({
    waitsMs: [PORTAL_OUTPUT_PROBE_TIMEOUT_MS],
    cleanupMs: PORTAL_OUTPUT_PROBE_TIMEOUT_MS,
  }),
);
