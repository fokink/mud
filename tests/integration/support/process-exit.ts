import { dlopen, ptr } from 'bun:ffi';
import { closeSync, openSync, readdirSync, readSync } from 'node:fs';

import { isProcessAlive } from '@fokink/mud-test-support';

const POLLHUP = 0x10;

export class ProcessExitTimeoutError extends Error {}

function requireProc(): void {
  try {
    if (!readdirSync('/proc').includes(String(process.pid))) {
      throw new Error('current process is missing from /proc');
    }
    // Opening procfs can succeed even when reading process tags fails.
    const fd = openSync('/proc/self/environ', 'r');
    try {
      if (readSync(fd, new Uint8Array(1)) !== 1) {
        throw new Error('empty /proc/self/environ');
      }
    } finally {
      closeSync(fd);
    }
  } catch (cause) {
    throw new Error(
      'process tracking requires readable /proc and /proc/<pid>/environ',
      { cause },
    );
  }
}

function openPidApi() {
  try {
    return dlopen('libc.so.6', {
      pidfd_open: { args: ['i32', 'u32'], returns: 'i32' },
      poll: { args: ['ptr', 'u64', 'i32'], returns: 'i32' },
      close: { args: ['i32'], returns: 'i32' },
    });
  } catch (cause) {
    throw new Error(
      'process exit observation requires libc.so.6 with pidfd_open, poll and close',
      { cause },
    );
  }
}

function requireProcessObservation(): void {
  if (process.platform !== 'linux') {
    throw new Error(
      `process exit observation requires Linux, not ${process.platform}`,
    );
  }
  requireProc();
  const native = openPidApi();
  try {
    const fd = native.symbols.pidfd_open(process.pid, 0);
    if (fd < 0) {
      throw new Error(
        'pidfd_open on the current process failed; check kernel support and permissions',
      );
    }
    native.symbols.close(fd);
  } finally {
    native.close();
  }
}

function observeReaping(pids: readonly number[]): void {
  const native = openPidApi();
  const descriptors = new Int32Array(pids.length * 2);
  let pending = 0;
  try {
    for (const [index, pid] of pids.entries()) {
      const fd = native.symbols.pidfd_open(pid, 0);
      descriptors[index * 2] = fd;
      if (fd < 0) {
        if (isProcessAlive(pid)) {
          throw new Error(`could not observe process ${pid} with pidfd_open`);
        }
        continue;
      }
      // pollfd is an int fd followed by short events/revents. POLLIN only
      // proves exit; POLLHUP proves reaping, which is what ESRCH requires.
      descriptors[index * 2 + 1] = POLLHUP;
      pending += 1;
    }
    while (pending > 0) {
      if (native.symbols.poll(ptr(descriptors), pids.length, -1) < 1) {
        throw new Error('pidfd reaping notification failed');
      }
      for (let index = 0; index < pids.length; index += 1) {
        const events = descriptors[index * 2 + 1];
        const fd = descriptors[index * 2];
        if (fd === undefined || fd < 0 || events === undefined) {
          continue;
        }
        const returned = events >>> 16;
        if ((returned & POLLHUP) !== 0) {
          native.symbols.close(fd);
          descriptors[index * 2] = -1;
          pending -= 1;
        } else if (returned !== 0) {
          throw new Error(`unexpected pidfd events: ${returned}`);
        }
      }
    }
  } finally {
    native.close();
  }
}

/** Runs the blocking kernel event wait outside the test runner's event loop. */
export async function waitForProcessExits(
  pids: readonly number[],
  timeoutMs: number,
  description: string,
): Promise<void> {
  if (pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) {
    throw new Error('process exit observation requires positive integer PIDs');
  }
  // The tag scanner can return [] on /proc failure. Recheck at cleanup,
  // not just at import, before interpreting an empty set as success.
  if (pids.length === 0) requireProc();
  const alive = pids.filter(isProcessAlive);
  if (alive.length === 0) return;
  const observer = Bun.spawn({
    cmd: [
      process.execPath,
      '--no-env-file',
      import.meta.path,
      ...alive.map(String),
    ],
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const diagnostic = new Response(observer.stderr).text();
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    timeout.reject(
      new ProcessExitTimeoutError(`${description} within ${timeoutMs}ms`),
    );
  }, timeoutMs);
  try {
    const code = await Promise.race([observer.exited, timeout.promise]);
    if (code !== 0) {
      throw new Error(`process exit observer failed: ${await diagnostic}`);
    }
    const survivors = alive.filter(isProcessAlive);
    if (survivors.length > 0) {
      throw new Error(`process exits unconfirmed: ${survivors.join(', ')}`);
    }
  } finally {
    clearTimeout(timer);
    observer.kill('SIGKILL');
    await observer.exited;
    await diagnostic;
  }
}

if (import.meta.main) {
  observeReaping(process.argv.slice(2).map(Number));
} else {
  // Fail before a test starts a process it cannot identify or reap.
  requireProcessObservation();
}
