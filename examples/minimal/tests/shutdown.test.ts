import { describe, expect, test } from 'bun:test';

import { shutdownPortal } from '../src/shutdown.ts';

describe('minimal Portal shutdown', () => {
  test.each([
    ['fails', 'succeeds', ['layer'], 1],
    ['fails', 'fails', ['layer', 'health'], 1],
    ['succeeds', 'fails', ['health'], 1],
    ['succeeds', 'succeeds', [], 0],
  ] as const)(
    'stops in order and reports failures when layer %s and health %s',
    async (layer, health, failed, exitCode) => {
      const calls: string[] = [];
      const errors = {
        layer: new Error('layer stop failed'),
        health: new Error('health stop failed'),
      };
      const outcome = await shutdownPortal({
        stopLayer: async () => {
          calls.push('layer');
          if (layer === 'fails') throw errors.layer;
        },
        stopHealth: async () => {
          calls.push('health');
          if (health === 'fails') throw errors.health;
        },
      });

      // Skipping health.stop after a layer failure leaves the HTTP listener alive.
      expect(calls).toEqual(['layer', 'health']);
      expect(outcome.failures).toEqual(
        failed.map((target) => ({ target, error: errors[target] })),
      );
      for (const [index, target] of failed.entries()) {
        expect(outcome.failures[index]?.error).toBe(errors[target]);
      }
      expect(outcome.exitCode).toBe(exitCode);
    },
  );
});
