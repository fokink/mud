import { expect, test } from 'bun:test';
import { withDeadline } from '@fokink/mud-test-support';

const channelUrl = new URL('../../src/ipc/bun-child.ts', import.meta.url).href;

test.each(['local', 'peer'])(
  'a late child onClose reports only a peer disconnect (%s)',
  async (side) => {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        '-e',
        `
      import { createProcessChannel } from ${JSON.stringify(channelUrl)};
      const channel = createProcessChannel();
      if (${JSON.stringify(side)} === 'local') channel.close('local');
      else await new Promise(resolve => {
        process.once('disconnect', resolve);
        process.send('ready');
      });
      const reasons = [];
      channel.onClose(reason => reasons.push(reason));
      channel.onClose(reason => reasons.push(reason));
      process.stdout.write(String(reasons.length));
    `,
      ],
      // Bun's parallel workers force colors on a TTY, even for piped children.
      env: { ...process.env, FORCE_COLOR: '1' },
      ipc: (_, peer) => peer.disconnect(),
      stdout: 'pipe',
    });
    try {
      expect(await withDeadline(child.exited, 2000, 'child did not exit')).toBe(
        0,
      );
      expect(await new Response(child.stdout).text()).toBe(
        side === 'peer' ? '1' : '0',
      );
    } finally {
      child.kill();
    }
  },
);
