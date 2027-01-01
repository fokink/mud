import { describe, expect, test } from 'bun:test';

import { sendStatus } from '../../src/portal/connection-writer.ts';

interface VmModule {
  readonly createContext: () => object;
  readonly runInContext: (source: string, context: object) => unknown;
}

const vm = (
  globalThis as typeof globalThis & {
    readonly process: {
      readonly getBuiltinModule: (name: string) => VmModule;
    };
  }
).process.getBuiltinModule('node:vm');

function crossRealmPromise(source: string): Promise<void> {
  return vm.runInContext(source, vm.createContext()) as Promise<void>;
}

describe('connection writer promise status', () => {
  test('recognizes settled native promises from another realm', () => {
    const fulfilled = crossRealmPromise('Promise.resolve()');
    const rejected = crossRealmPromise(
      'Promise.reject(new Error("cross realm rejection"))',
    );
    void rejected.catch(() => undefined);

    expect(sendStatus(fulfilled)).toBe('fulfilled');
    expect(sendStatus(rejected)).toBe('rejected');
  });

  test('recognizes settled Promise subclasses from another realm', () => {
    const fulfilled = crossRealmPromise(
      'class SendPromise extends Promise {}\nSendPromise.resolve()',
    );
    const rejected = crossRealmPromise(
      'class SendPromise extends Promise {}\nSendPromise.reject(new Error("cross realm rejection"))',
    );
    void rejected.catch(() => undefined);

    expect(sendStatus(fulfilled)).toBe('fulfilled');
    expect(sendStatus(rejected)).toBe('rejected');
  });
});
