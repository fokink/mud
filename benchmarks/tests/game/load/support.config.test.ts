import { describe, expect, test } from 'bun:test';

import {
  loadPortalExtraEnv,
  planGenerators,
  senderSessionIds,
} from '../../../game/load/orchestrator.ts';
import { scanSenderSessions } from '../../../game/load/server-stats.ts';
import {
  isLoadSender,
  measurementBudgetMs,
  parseMix,
  parseSenderCount,
  parseServerStatsEnabled,
  readMainConfig,
  roomForIndex,
  senderClientsFor,
  serverStatsLabel,
} from '../../../game/load/support.ts';
import type { MainConfig } from '../../../game/load/support.ts';

describe('sender allocation', () => {
  test('LOAD_SENDERS defaults to every client', () => {
    expect(parseSenderCount(50, undefined)).toBe(50);
    expect(parseSenderCount(50, '')).toBe(50);
    expect(parseSenderCount(50, '  ')).toBe(50);
  });

  test('LOAD_SENDERS reads an explicit count', () => {
    expect(parseSenderCount(50, '1')).toBe(1);
    expect(parseSenderCount(50, ' 7 ')).toBe(7);
  });

  test('LOAD_SENDERS rejects zero, non-integers and more senders than clients', () => {
    expect(() => parseSenderCount(10, '0')).toThrow('LOAD_SENDERS');
    expect(() => parseSenderCount(10, '1.5')).toThrow('LOAD_SENDERS');
    expect(() => parseSenderCount(10, 'abc')).toThrow('LOAD_SENDERS');
    expect(() => parseSenderCount(10, '-1')).toThrow('LOAD_SENDERS');
    expect(() => parseSenderCount(10, '11')).toThrow(
      'must not exceed LOAD_CLIENTS',
    );
  });

  test('sender clients are the first N global clients across generators', () => {
    // Generators at offsets 0/4/7 with 4/3/3 clients; 6 senders in total.
    expect(senderClientsFor(0, 4, 6)).toBe(4);
    expect(senderClientsFor(4, 3, 6)).toBe(2);
    expect(senderClientsFor(7, 3, 6)).toBe(0);
  });

  test('a generator before the sender boundary keeps all its clients as senders', () => {
    expect(senderClientsFor(0, 3, 100)).toBe(3);
    expect(senderClientsFor(3, 3, 3)).toBe(0);
    expect(senderClientsFor(0, 0, 5)).toBe(0);
  });
});

function loadConfig(clients: number, senders: number): MainConfig {
  return {
    shared: {
      roomSize: 10,
      durationSec: 1,
      warmupSec: 0,
      thinkMs: 0,
      mode: 'saturate',
      mix: [{ command: 'look', weight: 1 }],
      requestTimeoutMs: 1000,
      runTag: 'test',
      externalUrl: undefined,
    },
    clients,
    senders,
    generators: 3,
    dataDirectory: undefined,
    keep: false,
    serverStats: true,
  };
}

describe('generator plans', () => {
  test('sender names must be canonical and in the sending prefix of their global partition', () => {
    const layout = loadConfig(10, 6);
    expect(isLoadSender('load-0-3', layout)).toBe(true);
    expect(isLoadSender('load-1-1', layout)).toBe(true);
    for (const name of [
      'load-0-4',
      'load-1-2',
      'load-2-0',
      'load-3-0',
      'load-00-0',
      'load-1-01',
    ]) {
      expect(isLoadSender(name, layout)).toBe(false);
    }
  });

  test('allocates senders by global order across generator boundaries', () => {
    const plans = planGenerators(loadConfig(10, 6), '/tmp/load-results');

    expect(
      plans.map((plan) => [
        plan.index,
        plan.clients,
        plan.senders,
        plan.offset,
      ]),
    ).toEqual([
      [0, 4, 4, 0],
      [1, 3, 2, 4],
      [2, 3, 0, 7],
    ]);
    expect(senderSessionIds(plans)).toEqual([
      'player:load-0-0',
      'player:load-0-1',
      'player:load-0-2',
      'player:load-0-3',
      'player:load-1-0',
      'player:load-1-1',
    ]);
  });
});

describe('LOAD_SERVER_STATS', () => {
  test('defaults on only when unset', () => {
    expect(parseServerStatsEnabled(undefined)).toBe(true);
  });

  test('rejects empty and whitespace values', () => {
    for (const raw of ['', '  ', '\t']) {
      expect(() => parseServerStatsEnabled(raw)).toThrow('LOAD_SERVER_STATS');
    }
  });

  test('accepts the documented on and off spellings, case-insensitively', () => {
    for (const raw of ['true', '1', 'on', 'TRUE', 'On']) {
      expect(parseServerStatsEnabled(raw)).toBe(true);
    }
    for (const raw of ['false', '0', 'off', 'FALSE', 'Off']) {
      expect(parseServerStatsEnabled(raw)).toBe(false);
    }
  });

  test('rejects any other value instead of silently flipping the mode', () => {
    for (const raw of ['yes', 'no', '2', 'enabled', 'offf']) {
      expect(() => parseServerStatsEnabled(raw)).toThrow('LOAD_SERVER_STATS');
    }
  });

  test('readMainConfig wires the flag and rejects invalid values', () => {
    const previous = process.env.LOAD_SERVER_STATS;
    try {
      delete process.env.LOAD_SERVER_STATS;
      expect(readMainConfig().serverStats).toBe(true);
      process.env.LOAD_SERVER_STATS = 'off';
      expect(readMainConfig().serverStats).toBe(false);
      process.env.LOAD_SERVER_STATS = 'ON';
      expect(readMainConfig().serverStats).toBe(true);
      process.env.LOAD_SERVER_STATS = '';
      expect(() => readMainConfig()).toThrow('LOAD_SERVER_STATS');
      process.env.LOAD_SERVER_STATS = 'bogus';
      expect(() => readMainConfig()).toThrow('LOAD_SERVER_STATS');
    } finally {
      if (previous === undefined) {
        delete process.env.LOAD_SERVER_STATS;
      } else {
        process.env.LOAD_SERVER_STATS = previous;
      }
    }
  });

  test('the default forwards the counting entry and stats variables', () => {
    const env = loadPortalExtraEnv({
      serverStats: true,
      serverStatsFile: '/tmp/server-stats.json',
      senderSessionsFile: 'sender-sessions.txt',
    });

    expect(env.GAME_SLICE_CONTROL).toBe('health');
    expect(env.GAME_SLICE_SERVER_ENTRY?.endsWith('/bench-server.ts')).toBe(
      true,
    );
    expect(env.BENCH_SERVER_STATS).toBe('/tmp/server-stats.json');
    expect(env.BENCH_SENDER_SESSIONS_FILE).toBe('sender-sessions.txt');
  });

  test('off blanks the three benchmark Server variables', () => {
    const env = loadPortalExtraEnv({ serverStats: false });

    expect(env).toEqual({
      GAME_SLICE_CONTROL: 'health',
      GAME_SLICE_SERVER_ENTRY: '',
      BENCH_SERVER_STATS: '',
      BENCH_SENDER_SESSIONS_FILE: '',
    });
  });

  test('off overrides values inherited from the parent process', () => {
    const keys = [
      'GAME_SLICE_SERVER_ENTRY',
      'BENCH_SERVER_STATS',
      'BENCH_SENDER_SESSIONS_FILE',
    ] as const;
    const previous = new Map(
      keys.map((key) => [key, process.env[key]] as const),
    );
    try {
      process.env.GAME_SLICE_SERVER_ENTRY = '/tmp/parent-bench-server.ts';
      process.env.BENCH_SERVER_STATS = '/tmp/parent-stats.json';
      process.env.BENCH_SENDER_SESSIONS_FILE = 'player:load-9-9';

      const env = {
        ...process.env,
        ...loadPortalExtraEnv({ serverStats: false }),
      };
      for (const key of keys) {
        expect(env[key]).toBe('');
      }
    } finally {
      for (const key of keys) {
        const value = previous.get(key);
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  test('the header does not claim server stats for an external Portal', () => {
    expect(serverStatsLabel(undefined, true)).toBe('on');
    expect(serverStatsLabel(undefined, false)).toBe('off');
    expect(serverStatsLabel('ws://127.0.0.1:1/', true)).toBe(
      'n/a (external portal)',
    );
    expect(serverStatsLabel('ws://127.0.0.1:1/', false)).toBe(
      'n/a (external portal)',
    );
  });
});

describe('load configuration bounds and fanout', () => {
  test.each([
    'look:,move:1',
    'say:  ,look:1',
    'say:0x10',
    'look:1e2',
    'say:1.2',
    'say:-1',
    'look:9007199254740991,say:1',
  ])('rejects invalid weights %s', (text) => {
    expect(() => parseMix(text)).toThrow('LOAD_MIX');
  });

  test('the generator deadline budgets in-flight requests plus bounded drain and cleanup', () => {
    const { shared } = loadConfig(2, 1);
    expect(measurementBudgetMs({ ...shared, requestTimeoutMs: 70000 })).toBe(
      101000,
    );
    expect(() =>
      measurementBudgetMs({
        ...shared,
        warmupSec: 1_000_000,
        durationSec: 1_147_483,
      }),
    ).toThrow('timer limit');
  });

  test.each([
    'LOAD_DURATION_SEC',
    'LOAD_WARMUP_SEC',
    'LOAD_THINK_MS',
    'REQUEST_TIMEOUT_MS',
  ])('rejects an overflowing %s before spawn', (key) => {
    const previous = process.env[key];
    try {
      process.env[key] = key.endsWith('_SEC') ? '2147484' : '2147483648';
      expect(() => readMainConfig()).toThrow(key);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  test('8192 sender sessions round-trip across four partitions without a large environment variable', () => {
    const plans = planGenerators(
      { ...loadConfig(8192, 8192), generators: 4 },
      'results',
    );
    const text = senderSessionIds(plans).join('\n');
    expect(text.length).toBeGreaterThan(131072);
    const env = loadPortalExtraEnv({
      serverStats: true,
      serverStatsFile: 'stats',
      senderSessionsFile: 'sessions',
    });
    expect(
      Math.max(...Object.values(env).map((value) => value.length)),
    ).toBeLessThan(4096);
    const sessions = scanSenderSessions(text);
    expect(sessions.size).toBe(8192);
    expect(sessions.has('player:load-0-0')).toBe(true);
    expect(sessions.has('player:load-3-2047')).toBe(true);
    expect(sessions.has('player:load-3-2048')).toBe(false);
  });

  test('size 10 is a cyclic group stride, not a room capacity', () => {
    const rooms: Record<string, number> = {};
    for (let index = 0; index < 50; index += 1) {
      const room = roomForIndex(index, 10);
      rooms[room] = (rooms[room] ?? 0) + 1;
    }
    expect(rooms).toEqual({ square: 20, market: 10, smithy: 10, tavern: 10 });
  });
});
