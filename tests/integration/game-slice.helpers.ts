import { join } from 'node:path';

import { withDeadline } from '@fokink/mud-test-support';

import type {
  ItemView,
  RoomSnapshot,
} from '../../examples/game-slice/src/world.ts';
import { FORCE_EXIT_TIMEOUT_MS } from './support/game-slice-harness.ts';

export { FORCE_EXIT_TIMEOUT_MS };

export const DEMO_ENTRY = join(
  import.meta.dir,
  '..',
  '..',
  'examples',
  'game-slice',
  'src',
  'demo.ts',
);
export const REQUEST_TIMEOUT_MS = 5000;
export const EVENT_TIMEOUT_MS = 5000;
export const DEMO_EXIT_TIMEOUT_MS = 20_000;
export const CLOSE_CONFIRM_WINDOW_MS = 1000;
export const FAILED_DEMO_EXIT_TIMEOUT_MS = 2000;

export interface LoginResult {
  readonly sessionId: string;
  readonly room: RoomSnapshot;
}

export interface MoveResult {
  readonly moved: boolean;
  readonly replayed?: boolean;
  readonly room: RoomSnapshot;
}

export interface TakeResult {
  readonly item: ItemView;
  readonly alreadyOwned: boolean;
}

export interface InventoryResult {
  readonly items: ItemView[];
}

export function emit(
  to: Bun.ServerWebSocket | undefined,
  event: string,
  payload: unknown,
): void {
  to?.send(
    JSON.stringify({ kind: 'event', eventId: `${event}:0`, event, payload }),
  );
}

export interface DemoRun {
  readonly exited: Promise<number>;
  readonly stdout: Promise<string>;
  readonly stderr: Promise<string>;
}

/** Runs the demo against `url`; the child is reaped whatever `use` does. */
export async function withDemo(
  url: string,
  use: (demo: DemoRun) => Promise<void>,
): Promise<void> {
  const child = Bun.spawn({
    cmd: [process.execPath, 'run', DEMO_ENTRY],
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GAME_SLICE_URL: url },
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  try {
    await use({ exited: child.exited, stdout, stderr });
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
    await withDeadline(child.exited, FORCE_EXIT_TIMEOUT_MS, 'demo exit');
    await Promise.all([stdout, stderr]);
  }
}
