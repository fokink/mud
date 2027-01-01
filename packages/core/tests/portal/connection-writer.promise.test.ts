import { describe, expect, test } from 'bun:test';

import { nextTurn, parseFrame } from '@fokink/mud-test-support';

import { sendStatus } from '../../src/portal/connection-writer.ts';
import { sessionHarness } from '../support/connection-layer.ts';

// Test-only exception: node:vm gives us distinct Promise intrinsics, unlike a
// local subclass. The architecture import scan cannot see getBuiltinModule;
// neither this lookup nor the VM dependency belongs in core production code.
const vm = process.getBuiltinModule('node:vm');

function crossRealmPromise(source: string): Promise<void> {
  return vm.runInContext(source, vm.createContext()) as Promise<void>;
}

interface SendCase {
  kind: 'instance' | 'subclass';
  state: 'fulfilled' | 'rejected';
}

function settledSend({ kind, state }: SendCase, realm: 'local' | 'foreign') {
  class SendPromise<T> extends Promise<T> {}
  const local = kind === 'instance' ? Promise : SendPromise;
  const ctor: PromiseConstructor =
    realm === 'local'
      ? local
      : vm.runInNewContext(
          kind === 'instance' ? 'Promise' : '(class extends Promise {})',
        );
  if (state === 'fulfilled') return ctor.resolve();
  // Observe the original rejection before replacing then with another send's.
  const send = ctor.reject<void>(new Error('raw'));
  void send.catch(() => undefined);
  return send;
}

function boundSend(options: SendCase, realm: 'local' | 'foreign') {
  const send = settledSend(options, realm);
  const gate = Promise.withResolvers<void>();
  const owner =
    options.kind === 'instance' ? send : Object.getPrototypeOf(send);
  // oxlint-disable-next-line unicorn/no-thenable -- model a transport that delegates its real completion to a different promise
  Object.defineProperty(owner, 'then', {
    value: gate.promise.then.bind(gate.promise),
  });
  return { send, gate };
}

// Fill the input queue behind a running request so all 65 messages in the
// same stack go through the real out-of-band refusal admission path.
async function refusalBurst(send: Promise<void>, release?: () => void) {
  const h = sessionHarness({ maxQueuedPerConnection: 1 });
  await h.layer.start();
  const connection = h.transport.connect('c1');
  const running = h.transport.receive('c1', '{"id":"run","method":"hang"}');
  await nextTurn();
  const queued = h.transport.receive('c1', '{"id":"wait","method":"work"}');
  const original = connection.send.bind(connection);
  let writes = 0;
  connection.send = () => {
    writes += 1;
    return send;
  };
  const burst = Array.from({ length: 65 }, (_, i) =>
    h.transport.receive('c1', `{"id":"r${i}","method":"work"}`),
  );
  try {
    await nextTurn();
    const logs = h.logs();
    return {
      writes,
      pending: burst.filter((reply) => Bun.peek.status(reply) === 'pending')
        .length,
      close: h.transport.closedWith('c1')?.reason,
      overflow: logs.find(
        (line) => line.code === 'REFUSAL_BACKLOG_DISCONNECTED',
      )?.clientRequestId,
      failures: logs.filter((line) => line.code === 'TRANSPORT_SEND_FAILED')
        .length,
    };
  } finally {
    release?.();
    connection.send = original;
    h.controlled.release();
    await Promise.all([running, queued, ...burst]);
    await h.layer.stop();
  }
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

  for (const kind of ['instance', 'subclass'] as const) {
    for (const state of ['fulfilled', 'rejected'] as const) {
      const options = { kind, state };

      test(`65 cross-realm refusals release capacity immediately: ${state} ${kind}`, async () => {
        const send = settledSend(options, 'foreign');
        expect(await refusalBurst(send)).toEqual({
          writes: 65,
          pending: 0,
          close: undefined,
          overflow: undefined,
          failures: state === 'rejected' ? 65 : 0,
        });
      });

      test.each(['local', 'foreign'] as const)(
        `%s ${state} ${kind} with a bound then keeps the refusal limit`,
        async (realm) => {
          const { send, gate } = boundSend(options, realm);
          expect(sendStatus(send)).toBe('pending');
          expect(await refusalBurst(send, gate.resolve)).toEqual({
            writes: 64,
            pending: 64,
            close: 'refusal-backlog',
            overflow: 'r64',
            failures: 0,
          });
        },
      );

      test(`ordered replies wait for a bound then and report its failure: ${state} ${kind}`, async () => {
        const { send, gate } = boundSend(options, 'local');
        const h = sessionHarness();
        await h.layer.start();
        const connection = h.transport.connect('c1');
        const writes: unknown[] = [];
        connection.send = (frame) => {
          writes.push(parseFrame(frame).id);
          return writes.length === 1 ? send : Promise.resolve();
        };
        const first = h.transport.receive(
          'c1',
          '{"id":"first","method":"work"}',
        );
        const second = h.transport.receive(
          'c1',
          '{"id":"second","method":"work"}',
        );
        try {
          await nextTurn();
          expect(writes).toEqual(['first']);
          expect(Bun.peek.status(first)).toBe('pending');
          gate.reject(new Error('bound write failed'));
          await Promise.all([first, second]);
          expect(writes).toEqual(['first', 'second']);
          expect(
            h.logs().filter((line) => line.code === 'TRANSPORT_SEND_FAILED'),
          ).toMatchObject([{ stage: 'send', reason: 'bound write failed' }]);
        } finally {
          gate.resolve();
          await h.layer.stop();
        }
      });
    }
  }

  test.each(['getter', 'missing', 'wrapper', 'proxy', 'bound', 'renamed'])(
    'the public entry loads with a preinstalled then %s and falls back without reading it',
    (kind) => {
      // A fresh module graph per case. Synchronous require avoids the loader's
      // own Promise reactions when then is missing or counts getter reads.
      const probe = `
        const proto = Promise.prototype;
        const original = proto.then;
        const rejected = Promise.reject(new Error('raw'));
        rejected.catch(() => {});
        let reads = 0;
        switch (process.argv[1]) {
          case 'getter': Object.defineProperty(proto, 'then', { get() { reads++; return original; } }); break;
          case 'missing': delete proto.then; break;
          case 'wrapper': proto.then = function then(...args) { return original.apply(this, args); }; break;
          case 'proxy': proto.then = new Proxy(original, {}); break;
          case 'bound': proto.then = original.bind(Promise.resolve()); break;
          case 'renamed': proto.then = Object.defineProperty(original.bind(Promise.resolve()), 'name', { value: 'then' }); break;
        }
        const { ConnectionLayer } = require('../../src/index.ts');
        const { sendStatus } = require('../../src/portal/connection-writer.ts');
        console.log(typeof ConnectionLayer, sendStatus(Promise.resolve()), sendStatus(rejected), reads);
      `;
      const result = Bun.spawnSync({
        cmd: [process.execPath, '-e', probe, kind],
        cwd: import.meta.dir,
      });
      expect(result.stderr.toString()).toBe('');
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim()).toBe(
        'function pending pending 0',
      );
    },
  );
});
