import type { FakeTransport, HeldSends } from '../fixtures/fake-transport.ts';

export function refusalDisconnects(
  lines: Record<string, unknown>[],
): Record<string, unknown>[] {
  return lines.filter((line) => line.code === 'REFUSAL_BACKLOG_DISCONNECTED');
}

/**
 * Sends `count` refusals to `connectionId` and keeps each write pending, as a
 * client that stopped reading would.
 */
export async function holdRefusals(
  transport: FakeTransport,
  connectionId: string,
  count: number,
  held: HeldSends[],
  replies: Promise<void>[],
): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const hold = transport.holdSends(connectionId);
    replies.push(
      transport.receive(connectionId, `{"id":"r${i}","method":"work"}`),
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- send must consume the connection's only hold before we arm the next one
    await hold.entered;
    held.push(hold);
  }
}
