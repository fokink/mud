import type { IpcChannel } from '../../src/ipc/channel.ts';

/** Close the real link before throwing, and count even redundant attempts. */
export function refusingClose() {
  let calls = 0;
  return {
    wrap: (channel: IpcChannel): IpcChannel => ({
      ...channel,
      close: (reason) => {
        calls += 1;
        channel.close(reason);
        throw new Error('the portal link refused to close');
      },
    }),
    calls: () => calls,
  };
}
