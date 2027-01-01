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

const overrides = [
  'bound',
  'renamed bound',
  'renamed custom',
  'renamed same-name custom',
  'proxy',
  'getter',
] as const;

function boundSend(
  options: SendCase,
  realm: 'local' | 'foreign',
  override: (typeof overrides)[number],
) {
  const send = settledSend(options, realm);
  const gate = Promise.withResolvers<void>();
  const bound = gate.promise.then.bind(gate.promise);
  const counts = { accesses: 0, subscriptions: 0 };
  Reflect.defineProperty(gate.promise, 'constructor', {
    get() {
      // Every subscription to the real write performs one species lookup.
      counts.subscriptions += 1;
      return Promise;
    },
  });
  function custom(...args: Parameters<typeof bound>) {
    counts.accesses += 1;
    return bound(...args);
  }
  // Bun prints the original target name in a bound function's native source.
  function then(...args: Parameters<typeof bound>) {
    return custom(...args);
  }
  let value: unknown = bound;
  if (override === 'renamed custom') value = custom.bind(null);
  if (override === 'renamed same-name custom') value = then.bind(null);
  if (override.startsWith('renamed')) {
    Object.defineProperty(value, 'name', { value: 'then' });
  }
  if (override === 'proxy') value = new Proxy(bound, {});
  const owner =
    options.kind === 'instance' ? send : Object.getPrototypeOf(send);
  const descriptor =
    override === 'getter'
      ? {
          get() {
            counts.accesses += 1;
            return bound;
          },
        }
      : { value };
  // oxlint-disable-next-line unicorn/no-thenable -- the transport delegates its real completion to another promise
  Object.defineProperty(owner, 'then', descriptor);
  return { send, gate, counts };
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

      for (const override of overrides) {
        test.each(['local', 'foreign'] as const)(
          `%s ${state} ${kind} with a ${override} then keeps the refusal limit`,
          async (realm) => {
            const { send, gate, counts } = boundSend(options, realm, override);
            expect(sendStatus(send)).toBe('pending');
            expect(counts).toEqual({ accesses: 0, subscriptions: 0 });
            expect(await refusalBurst(send, gate.resolve)).toEqual({
              writes: 64,
              pending: 64,
              close: 'refusal-backlog',
              overflow: 'r64',
              failures: 0,
            });
            expect(counts.subscriptions).toBe(64);
          },
        );

        test.each(['local', 'foreign'] as const)(
          `%s ordered replies wait for a ${override} then and report its failure: ${state} ${kind}`,
          async (realm) => {
            const { send, gate, counts } = boundSend(options, realm, override);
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
              expect(counts.subscriptions).toBe(1);
              gate.reject(new Error('bound write failed'));
              await Promise.all([first, second]);
              expect(writes).toEqual(['first', 'second']);
              expect(
                h
                  .logs()
                  .filter((line) => line.code === 'TRANSPORT_SEND_FAILED'),
              ).toMatchObject([
                { stage: 'send', reason: 'bound write failed' },
              ]);
            } finally {
              gate.resolve();
              await h.layer.stop();
            }
          },
        );
      }
    }
  }

  test.each([
    'prototype proxy',
    'then proxy',
    'constructor getter',
    'name getter',
    'then getter',
  ] as const)('status never triggers a foreign %s', (kind) => {
    const send = crossRealmPromise('Promise.resolve()');
    const owner = Object.getPrototypeOf(send);
    const original: object = Object.getOwnPropertyDescriptor(
      owner,
      'then',
    )?.value;
    let calls = 0;
    const traps: ProxyHandler<object> = {
      getOwnPropertyDescriptor() {
        calls += 1;
        throw new Error('unexpected proxy inspection');
      },
    };
    const getter = {
      get() {
        calls += 1;
        throw new Error('unexpected getter read');
      },
    };
    switch (kind) {
      case 'prototype proxy':
        Object.setPrototypeOf(send, new Proxy(owner, traps));
        break;
      case 'then proxy':
        // oxlint-disable-next-line unicorn/no-thenable -- simulate a proxied intrinsic method
        Object.defineProperty(owner, 'then', {
          value: new Proxy(original, traps),
        });
        break;
      case 'constructor getter':
        Object.defineProperty(owner, 'constructor', getter);
        break;
      case 'name getter':
        Object.defineProperty(original, 'name', getter);
        break;
      case 'then getter':
        // oxlint-disable-next-line unicorn/no-thenable -- simulate a custom then accessor
        Object.defineProperty(owner, 'then', getter);
        break;
    }
    expect(sendStatus(send)).toBe('pending');
    expect(calls).toBe(0);
  });

  test('an indistinguishable foreign prototype binding never subscribes twice', () => {
    const send = crossRealmPromise('Promise.resolve()');
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    Reflect.defineProperty(gate.promise, 'constructor', {
      get() {
        reads += 1;
        return Promise;
      },
    });
    const bound = Object.defineProperty(send.then.bind(gate.promise), 'name', {
      value: 'then',
    });
    // oxlint-disable-next-line unicorn/no-thenable -- unsupported global replacement, not an instance override
    Object.defineProperty(Object.getPrototypeOf(send), 'then', {
      value: bound,
    });
    void send.then(() => undefined);
    expect(reads).toBe(1);
    const status = sendStatus(send);
    expect(reads).toBe(1);
    expect(status).toBe('fulfilled');
    gate.resolve();
  });

  // An ordinary binding has the distinguishable name 'bound then'. Global
  // replacement of Promise.prototype.then with an exact metadata match is
  // unsupported: a renamed binding (even of a user function called `then`)
  // looks intrinsic on Bun. Report the raw status, but never execute the match.
  test.each([
    'getter',
    'missing',
    'wrapper',
    'proxy',
    'bound',
    'renamed',
    'renamed-custom',
    'renamed-then',
  ])(
    'the public entry loads without invoking a preinstalled then: %s',
    (kind) => {
      // A fresh module graph per case. Synchronous require avoids the loader's
      // own Promise reactions when then is missing or counts getter reads.
      const probe = `
        const proto = Promise.prototype;
        const original = proto.then;
        const rejected = Promise.reject(new Error('raw'));
        rejected.catch(() => {});
        let reads = 0;
        const gate = Promise.resolve();
        Object.defineProperty(gate, 'constructor', { get() { reads++; return Promise; } });
        function custom() { reads++; return Promise.reject(new Error('unexpected subscription')); }
        function then(resolve, reject) { return custom(); }
        const rename = fn => Object.defineProperty(fn, 'name', { value: 'then' });
        switch (process.argv[1]) {
          case 'getter': Object.defineProperty(proto, 'then', { get() { reads++; return original; } }); break;
          case 'missing': delete proto.then; break;
          case 'wrapper': proto.then = function then(...args) { reads++; return original.apply(this, args); }; break;
          case 'proxy': proto.then = new Proxy(original, {}); break;
          case 'bound': proto.then = original.bind(gate); break;
          case 'renamed': proto.then = rename(original.bind(gate)); break;
          case 'renamed-custom': proto.then = rename(custom.bind(null)); break;
          case 'renamed-then': proto.then = rename(then.bind(null)); break;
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
        kind === 'renamed' || kind === 'renamed-then'
          ? 'function fulfilled rejected 0'
          : 'function pending pending 0',
      );
    },
  );
});
