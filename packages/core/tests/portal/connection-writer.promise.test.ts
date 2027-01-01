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

function delegatedThen(override: (typeof overrides)[number]) {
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
  const descriptor =
    override === 'getter'
      ? {
          get() {
            counts.accesses += 1;
            return bound;
          },
        }
      : { value };
  return { gate, counts, descriptor };
}

function copyDescriptors(
  source: object,
  target: object,
  replacements: ReadonlyMap<PropertyKey, PropertyDescriptor> = new Map(),
): void {
  for (const key of Reflect.ownKeys(source)) {
    const descriptor =
      replacements.get(key) ?? Object.getOwnPropertyDescriptor(source, key);
    if (descriptor !== undefined)
      Object.defineProperty(target, key, descriptor);
  }
}

function forgedCopy(
  realm: 'local' | 'foreign',
  state: 'fulfilled' | 'rejected',
  complete: boolean,
) {
  const P: PromiseConstructor =
    realm === 'local' ? Promise : vm.runInNewContext('Promise');
  const send =
    state === 'fulfilled'
      ? P.resolve()
      : P.reject<void>(new Error('raw forged rejection'));
  if (state === 'rejected') void send.catch(() => undefined);

  const realOwner = P.prototype;
  const owner = Object.create(Object.getPrototypeOf(realOwner)) as object;
  const { gate, counts, descriptor } = delegatedThen('renamed bound');
  const thenDescriptor: PropertyDescriptor = {
    ...descriptor,
    configurable: true,
    enumerable: false,
    writable: true,
  };
  const ctor = P.bind(null);
  const prototypeDescriptor = Object.getOwnPropertyDescriptor(P, 'prototype');
  if (prototypeDescriptor === undefined)
    throw new Error('missing Promise prototype');

  const constructorDescriptor = Object.getOwnPropertyDescriptor(
    realOwner,
    'constructor',
  );
  const tagDescriptor = Object.getOwnPropertyDescriptor(
    realOwner,
    Symbol.toStringTag,
  );
  if (constructorDescriptor === undefined || tagDescriptor === undefined) {
    throw new Error('missing Promise metadata');
  }
  const ownerOverrides = new Map<PropertyKey, PropertyDescriptor>([
    ['constructor', { ...constructorDescriptor, value: ctor }],
    ['then', thenDescriptor],
  ]);
  if (complete) {
    copyDescriptors(realOwner, owner, ownerOverrides);
  } else {
    Object.defineProperty(owner, 'constructor', {
      ...constructorDescriptor,
      value: ctor,
    });
    Object.defineProperty(owner, Symbol.toStringTag, tagDescriptor);
    // oxlint-disable-next-line unicorn/no-thenable -- forge the Promise prototype holder
    Object.defineProperty(owner, 'then', thenDescriptor);
  }

  if (complete) {
    const nameDescriptor = Object.getOwnPropertyDescriptor(P, 'name');
    const lengthDescriptor = Object.getOwnPropertyDescriptor(P, 'length');
    if (nameDescriptor === undefined || lengthDescriptor === undefined) {
      throw new Error('missing Promise constructor metadata');
    }
    copyDescriptors(
      P,
      ctor,
      new Map<PropertyKey, PropertyDescriptor>([
        ['name', { ...nameDescriptor, value: 'Promise' }],
        ['prototype', { ...prototypeDescriptor, value: owner }],
      ]),
    );
  } else {
    Object.defineProperty(ctor, 'name', {
      value: 'Promise',
      configurable: true,
    });
    Object.defineProperty(ctor, 'prototype', {
      ...prototypeDescriptor,
      value: owner,
    });
  }

  Object.setPrototypeOf(send, owner);
  return { send, gate, counts };
}
function boundSend(
  options: SendCase,
  realm: 'local' | 'foreign',
  override: (typeof overrides)[number],
) {
  const send = settledSend(options, realm);
  const owner =
    options.kind === 'instance' ? send : Object.getPrototypeOf(send);
  const { gate, counts, descriptor } = delegatedThen(override);
  // oxlint-disable-next-line unicorn/no-thenable -- the transport delegates its real completion to another promise
  Object.defineProperty(owner, 'then', descriptor);
  return { send, gate, counts };
}

function disguisedSend(kind: 'forged subclass' | 'zero-arity binding') {
  const P: PromiseConstructor = vm.runInNewContext('Promise');
  if (kind === 'zero-arity binding') {
    const send = P.resolve();
    const { gate, counts, descriptor } = delegatedThen(
      'renamed same-name custom',
    );
    // oxlint-disable-next-line unicorn/no-thenable -- only the arity differs from the intrinsic
    void Object.defineProperty(P.prototype, 'then', descriptor);
    return { send, gate, counts };
  }

  class Subclass extends P<void> {}
  const send = new Subclass((resolve) => resolve());
  const ctor = Object.defineProperty(P.bind(null), 'name', {
    value: 'Promise',
  });
  Reflect.set(ctor, 'prototype', Subclass.prototype);
  Subclass.prototype.constructor = ctor;
  const { gate, counts, descriptor } = delegatedThen('renamed bound');
  Reflect.set(Subclass.prototype, 'then', descriptor.value);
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

async function expectRefusalLimit({
  send,
  gate,
  counts,
}: ReturnType<typeof boundSend>) {
  expect(await refusalBurst(send, gate.resolve)).toEqual({
    writes: 64,
    pending: 64,
    close: 'refusal-backlog',
    overflow: 'r64',
    failures: 0,
  });
  expect(counts.subscriptions).toBe(64);
}

async function expectOrderedFailure({
  send,
  gate,
  counts,
}: ReturnType<typeof boundSend>) {
  const h = sessionHarness();
  await h.layer.start();
  const connection = h.transport.connect('c1');
  const writes: unknown[] = [];
  connection.send = (frame) => {
    writes.push(parseFrame(frame).id);
    return writes.length === 1 ? send : Promise.resolve();
  };
  const first = h.transport.receive('c1', '{"id":"first","method":"work"}');
  const second = h.transport.receive('c1', '{"id":"second","method":"work"}');
  try {
    await nextTurn();
    expect(writes).toEqual(['first']);
    expect(Bun.peek.status(first)).toBe('pending');
    expect(counts.subscriptions).toBe(1);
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
            const delegated = boundSend(options, realm, override);
            expect(sendStatus(delegated.send)).toBe('pending');
            expect(delegated.counts).toEqual({ accesses: 0, subscriptions: 0 });
            await expectRefusalLimit(delegated);
          },
        );

        test.each(['local', 'foreign'] as const)(
          `%s ordered replies wait for a ${override} then and report its failure: ${state} ${kind}`,
          (realm) => expectOrderedFailure(boundSend(options, realm, override)),
        );
      }
    }
  }

  for (const kind of ['forged subclass', 'zero-arity binding'] as const) {
    test(`${kind} stays pending without subscribing`, () => {
      const { send, gate, counts } = disguisedSend(kind);
      expect(sendStatus(send)).toBe('pending');
      expect(counts).toEqual({ accesses: 0, subscriptions: 0 });
      gate.resolve();
    });
    test(`${kind} keeps the refusal limit`, () =>
      expectRefusalLimit(disguisedSend(kind)));
    test(`${kind} waits for the ordered write and reports its failure`, () =>
      expectOrderedFailure(disguisedSend(kind)));
  }

  // Match the other checked metadata so no second mismatch masks the guard.
  test.each([
    'parent depth',
    'parent then',
    'tag',
    'writable',
    'enumerable',
    'configurable',
  ] as const)('forged subclass still differs in its %s', (difference) => {
    const { send, gate, counts } = disguisedSend('forged subclass');
    const owner = Object.getPrototypeOf(send);
    // oxlint-disable-next-line unicorn/no-thenable -- match the native method descriptor
    Object.defineProperty(owner, 'then', { enumerable: false });
    Object.defineProperty(owner.constructor, 'prototype', {
      writable: difference === 'writable',
      enumerable: difference === 'enumerable',
      configurable: difference === 'configurable',
    });
    const parent = Object.getPrototypeOf(owner);
    if (difference === 'parent depth') {
      Reflect.deleteProperty(parent, 'then');
    } else if (difference === 'parent then') {
      Object.setPrototypeOf(parent, null);
    } else {
      Object.setPrototypeOf(owner, Object.getPrototypeOf(parent));
    }
    if (difference !== 'tag') {
      Object.defineProperty(owner, Symbol.toStringTag, {
        value: 'Promise',
        configurable: true,
      });
    }
    expect(sendStatus(send)).toBe('pending');
    expect(counts).toEqual({ accesses: 0, subscriptions: 0 });
    gate.resolve();
  });

  test.each([
    'prototype proxy',
    'parent proxy',
    'then proxy',
    'constructor getter',
    'tag getter',
    'name getter',
    'length getter',
    'then getter',
  ] as const)('status never triggers a foreign %s', (kind) => {
    const send = crossRealmPromise('Promise.resolve()');
    const owner = Object.getPrototypeOf(send);
    const original: object = Object.getOwnPropertyDescriptor(
      owner,
      'then',
    )?.value;
    let calls = 0;
    function trap(): never {
      calls += 1;
      throw new Error('unexpected proxy inspection');
    }
    const traps: ProxyHandler<object> = {
      getOwnPropertyDescriptor: trap,
      getPrototypeOf: trap,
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
      case 'parent proxy':
        Object.setPrototypeOf(
          owner,
          new Proxy(Object.getPrototypeOf(owner), traps),
        );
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
      case 'tag getter':
        Object.defineProperty(owner, Symbol.toStringTag, getter);
        break;
      case 'name getter':
        Object.defineProperty(original, 'name', getter);
        break;
      case 'length getter':
        Object.defineProperty(original, 'length', getter);
        break;
      case 'then getter':
        // oxlint-disable-next-line unicorn/no-thenable -- simulate a custom then accessor
        Object.defineProperty(owner, 'then', getter);
        break;
    }
    expect(sendStatus(send)).toBe('pending');
    expect(calls).toBe(0);
  });

  test.each(['then', 'name', 'length'] as const)(
    'a renamed prototype binding with an enumerable %s stays pending',
    (key) => {
      const send = crossRealmPromise('Promise.resolve()');
      const owner = Object.getPrototypeOf(send);
      const { gate, counts, descriptor } = delegatedThen('renamed bound');
      // oxlint-disable-next-line unicorn/no-thenable -- only one descriptor flag differs
      Object.defineProperty(owner, 'then', descriptor);
      Object.defineProperty(key === 'then' ? owner : descriptor.value, key, {
        enumerable: true,
      });
      expect(sendStatus(send)).toBe('pending');
      expect(counts).toEqual({ accesses: 0, subscriptions: 0 });
      gate.resolve();
    },
  );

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

  // Only an exact match on Promise.prototype itself is out of scope: Bun
  // gives a renamed binding of a two-argument `then` the same name, length,
  // descriptors and native source. Use the raw status without executing it.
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

  for (const realm of ['local', 'foreign'] as const) {
    for (const state of ['fulfilled', 'rejected'] as const) {
      for (const complete of [false, true] as const) {
        const copy = complete ? 'complete' : 'sparse';
        test(`${realm} ${state} ${copy} Promise graph fails the realm identity check`, () => {
          const forged = forgedCopy(realm, state, complete);
          expect(sendStatus(forged.send)).toBe('pending');
          expect(forged.counts).toEqual({ accesses: 0, subscriptions: 0 });
          forged.gate.resolve();
        });

        test(`${realm} ${state} ${copy} Promise graph keeps the refusal limit`, () =>
          expectRefusalLimit(forgedCopy(realm, state, complete)));

        test(`${realm} ${state} ${copy} Promise graph reports ordered failures`, () =>
          expectOrderedFailure(forgedCopy(realm, state, complete)));
      }
    }
  }

  test('identity probing does not read constructor name or length accessors', () => {
    const context = vm.createContext({});
    const send = vm.runInContext('Promise.resolve()', context) as Promise<void>;
    const owner = vm.runInContext('Promise.prototype', context) as object;
    const ctor = Object.getOwnPropertyDescriptor(owner, 'constructor')?.value;
    if (typeof ctor !== 'function') throw new Error('missing foreign Promise');
    const originals = new Map<PropertyKey, PropertyDescriptor | undefined>();
    let reads = 0;
    for (const key of ['name', 'length'] as const) {
      const original = Object.getOwnPropertyDescriptor(ctor, key);
      originals.set(key, original);
      Object.defineProperty(ctor, key, {
        configurable: true,
        get() {
          reads += 1;
          throw new Error(`read ${key}`);
        },
      });
    }
    try {
      expect(sendStatus(send)).toBe('pending');
      expect(reads).toBe(0);
    } finally {
      for (const [key, descriptor] of originals) {
        if (descriptor === undefined) Reflect.deleteProperty(ctor, key);
        else Object.defineProperty(ctor, key, descriptor);
      }
    }
  });

  test('identity probing uses trusted bind without reading its own accessor', () => {
    const context = vm.createContext({});
    const send = vm.runInContext('Promise.resolve()', context) as Promise<void>;
    const owner = vm.runInContext('Promise.prototype', context) as object;
    const ctor = Object.getOwnPropertyDescriptor(owner, 'constructor')?.value;
    if (typeof ctor !== 'function') throw new Error('missing foreign Promise');
    const originalBind = Object.getOwnPropertyDescriptor(ctor, 'bind');
    let reads = 0;
    Object.defineProperty(ctor, 'bind', {
      configurable: true,
      get() {
        reads += 1;
        throw new Error('read bind');
      },
    });
    try {
      expect(sendStatus(send)).toBe('fulfilled');
      expect(reads).toBe(0);
    } finally {
      if (originalBind === undefined) Reflect.deleteProperty(ctor, 'bind');
      else Object.defineProperty(ctor, 'bind', originalBind);
    }
  });

  test('identity probing ignores an inherited prototype getter on the foreign binding', () => {
    const probe = `
      const vm = process.getBuiltinModule('node:vm');
      const context = vm.createContext({});
      const send = vm.runInContext('Promise.resolve()', context);
      const foreignFunctionPrototype = vm.runInContext('Function.prototype', context);
      const foreignBound = vm.runInContext('Promise.bind(null)', context);
      const localFunctionPrototype = Function.prototype;
      let reads = 0;
      Object.defineProperty(foreignFunctionPrototype, 'prototype', {
        configurable: true,
        get() { reads += 1; throw new Error('prototype getter'); },
      });
      const { sendStatus } = require('../../src/portal/connection-writer.ts');
      console.log(
        Object.getPrototypeOf(foreignBound) === foreignFunctionPrototype,
        Object.getPrototypeOf(foreignBound) === localFunctionPrototype,
        sendStatus(send),
        reads,
      );
    `;
    const result = Bun.spawnSync({
      cmd: [process.execPath, '-e', probe],
      cwd: import.meta.dir,
    });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe('true false fulfilled 0');
  });

  test('rechecks a foreign intrinsic across getter and bound-then replacements', () => {
    const context = vm.createContext({});
    const send = vm.runInContext('Promise.resolve()', context) as Promise<void>;
    const owner = vm.runInContext('Promise.prototype', context) as object;
    const original = Object.getOwnPropertyDescriptor(owner, 'then');
    if (original === undefined || !Object.hasOwn(original, 'value')) {
      throw new Error('missing foreign then');
    }
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    Reflect.defineProperty(gate.promise, 'constructor', {
      get() {
        reads += 1;
        return Promise;
      },
    });
    const replacement = Object.defineProperty(
      (original.value as Function).bind(gate.promise),
      'name',
      { value: 'then' },
    );
    const states: string[] = [sendStatus(send)];
    try {
      // oxlint-disable-next-line unicorn/no-thenable -- replace the foreign intrinsic with a getter
      Object.defineProperty(owner, 'then', {
        configurable: true,
        get() {
          reads += 1;
          throw new Error('unexpected then getter');
        },
      });
      states.push(sendStatus(send));
      // oxlint-disable-next-line unicorn/no-thenable -- restore the foreign intrinsic after getter isolation
      Object.defineProperty(owner, 'then', original);
      states.push(sendStatus(send));

      // oxlint-disable-next-line unicorn/no-thenable -- replace the foreign intrinsic with a bound method
      Object.defineProperty(owner, 'then', {
        ...original,
        value: replacement,
      });
      states.push(sendStatus(send));
      Object.defineProperty(replacement, 'length', { value: 0 });
      states.push(sendStatus(send));
      Object.defineProperty(replacement, 'length', { value: 2 });
      states.push(sendStatus(send));
      // oxlint-disable-next-line unicorn/no-thenable -- restore the foreign intrinsic after bound-method isolation
      Object.defineProperty(owner, 'then', original);
      states.push(sendStatus(send));
    } finally {
      // oxlint-disable-next-line unicorn/no-thenable -- restore the foreign intrinsic during cleanup
      Object.defineProperty(owner, 'then', original);
      gate.resolve();
    }
    expect(states).toEqual([
      'fulfilled',
      'pending',
      'fulfilled',
      'fulfilled',
      'pending',
      'fulfilled',
      'fulfilled',
    ]);
    expect(reads).toBe(0);
  });

  test('does not cache identity after replacing a foreign constructor', () => {
    const context = vm.createContext({});
    const send = vm.runInContext('Promise.resolve()', context) as Promise<void>;
    const owner = vm.runInContext('Promise.prototype', context) as object;
    const original = Object.getOwnPropertyDescriptor(owner, 'constructor');
    if (original === undefined || typeof original.value !== 'function') {
      throw new Error('missing foreign Promise constructor');
    }
    const replacement = Promise.bind(null);
    Object.defineProperty(replacement, 'name', {
      configurable: true,
      value: 'Promise',
    });
    Object.defineProperty(replacement, 'prototype', {
      configurable: false,
      enumerable: false,
      writable: false,
      value: owner,
    });
    let reads = 0;
    const states: string[] = [sendStatus(send)];
    try {
      Object.defineProperty(owner, 'constructor', {
        configurable: true,
        enumerable: false,
        get() {
          reads += 1;
          throw new Error('unexpected constructor getter');
        },
      });
      states.push(sendStatus(send));
      Object.defineProperty(owner, 'constructor', {
        ...original,
        value: replacement,
      });
      states.push(sendStatus(send));
      Object.defineProperty(owner, 'constructor', original);
      states.push(sendStatus(send));
    } finally {
      Object.defineProperty(owner, 'constructor', original);
    }
    expect(states).toEqual(['fulfilled', 'pending', 'pending', 'fulfilled']);
    expect(reads).toBe(0);
  });

  test.each(['direct', 'indirect', 'revoked'] as const)(
    'rejects a %s constructor proxy without invoking its traps',
    (kind) => {
      const context = vm.createContext({});
      const send = vm.runInContext(
        'Promise.resolve()',
        context,
      ) as Promise<void>;
      const owner = vm.runInContext('Promise.prototype', context) as object;
      const original = Object.getOwnPropertyDescriptor(owner, 'constructor');
      const ctor = original?.value;
      if (original === undefined || typeof ctor !== 'function') {
        throw new Error('missing foreign Promise constructor');
      }
      let traps = 0;
      const trap = () => {
        traps += 1;
        throw new Error('unexpected constructor proxy trap');
      };
      const handler: ProxyHandler<Function> = {
        apply: trap,
        construct: trap,
        get: trap,
        getOwnPropertyDescriptor: trap,
        getPrototypeOf: trap,
      };
      let revoke: (() => void) | undefined;
      let candidate: Function;
      if (kind === 'direct') {
        candidate = new Proxy(ctor, handler);
      } else if (kind === 'indirect') {
        candidate = new Proxy(new Proxy(ctor, handler), handler);
      } else {
        const revocable = Proxy.revocable(ctor, handler);
        candidate = revocable.proxy;
        revoke = revocable.revoke;
        revoke();
      }
      Object.defineProperty(owner, 'constructor', {
        ...original,
        value: candidate,
      });
      try {
        expect(sendStatus(send)).toBe('pending');
        expect(traps).toBe(0);
      } finally {
        Object.defineProperty(owner, 'constructor', original);
        revoke?.();
      }
    },
  );

  test('returns pending for a non-constructible native-looking constructor', () => {
    const context = vm.createContext({});
    const send = vm.runInContext('Promise.resolve()', context) as Promise<void>;
    const owner = vm.runInContext('Promise.prototype', context) as object;
    const original = Object.getOwnPropertyDescriptor(owner, 'constructor');
    if (original === undefined) throw new Error('missing foreign constructor');
    const arrow = vm.runInContext('(() => {})', context) as Function;
    Object.defineProperty(arrow, 'name', {
      configurable: true,
      value: 'Promise',
    });
    const candidate = Function.prototype.bind.call(arrow, null);
    Object.defineProperties(candidate, {
      name: { configurable: true, value: 'Promise' },
      length: { configurable: true, value: 1 },
      prototype: {
        configurable: false,
        enumerable: false,
        writable: false,
        value: owner,
      },
    });
    Object.defineProperty(owner, 'constructor', {
      ...original,
      value: candidate,
    });
    try {
      expect(sendStatus(send)).toBe('pending');
    } finally {
      Object.defineProperty(owner, 'constructor', original);
    }
  });

  test('does not invoke a throwing constructor bind accessor', () => {
    const context = vm.createContext({});
    const send = vm.runInContext('Promise.resolve()', context) as Promise<void>;
    const owner = vm.runInContext('Promise.prototype', context) as object;
    const ctor = Object.getOwnPropertyDescriptor(owner, 'constructor')?.value;
    if (typeof ctor !== 'function') throw new Error('missing foreign Promise');
    const originalBind = Object.getOwnPropertyDescriptor(ctor, 'bind');
    let reads = 0;
    Object.defineProperty(ctor, 'bind', {
      configurable: true,
      get() {
        reads += 1;
        throw new Error('unexpected bind access');
      },
    });
    try {
      expect(sendStatus(send)).toBe('fulfilled');
      expect(reads).toBe(0);
    } finally {
      if (originalBind === undefined) Reflect.deleteProperty(ctor, 'bind');
      else Object.defineProperty(ctor, 'bind', originalBind);
    }
  });
});
