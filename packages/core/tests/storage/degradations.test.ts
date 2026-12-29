import { describe, expect, test } from 'bun:test';

import { degradations } from '../../src/storage/degradations.ts';
import type { StorageCapabilities } from '../../src/storage/types.ts';

/** Every dimension at full strength, so nothing is degraded. */
const strongest: StorageCapabilities = {
  transactions: 'full',
  concurrency: 'pooled',
  snapshotRead: true,
  uniqueConstraint: true,
  maxTransactionDurationMs: 5000,
};

function capabilitiesOf(
  overrides: Partial<StorageCapabilities>,
): StorageCapabilities {
  return { ...strongest, ...overrides };
}

describe('degradations', () => {
  test('a full declaration has nothing to warn about', () => {
    expect(degradations(strongest)).toEqual([]);
  });

  for (const [overrides, capability, declared] of [
    [{ transactions: 'limited' }, 'transactions', 'limited'],
    [{ transactions: 'none' }, 'transactions', 'none'],
    [{ concurrency: 'single' }, 'concurrency', 'single'],
    [{ snapshotRead: false }, 'snapshotRead', false],
    [{ uniqueConstraint: false }, 'uniqueConstraint', false],
  ] as const) {
    test(`${capability}: ${declared} is one degradation`, () => {
      const found = degradations(capabilitiesOf(overrides));

      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ capability, declared });
    });
  }

  test('a fully weak declaration lists all four in a fixed order', () => {
    const found = degradations({
      transactions: 'none',
      concurrency: 'single',
      snapshotRead: false,
      uniqueConstraint: false,
      maxTransactionDurationMs: Number.POSITIVE_INFINITY,
    });

    expect(found.map((degradation) => degradation.capability)).toEqual([
      'transactions',
      'concurrency',
      'snapshotRead',
      'uniqueConstraint',
    ]);
  });

  test('maxTransactionDurationMs is not a degradation dimension', () => {
    // It is a ceiling, not a capability: any positive value is fully supported.
    expect(
      degradations(capabilitiesOf({ maxTransactionDurationMs: 1 })),
    ).toEqual([]);
  });

  test('every degradation explains what the framework does not provide', () => {
    const found = degradations({
      transactions: 'none',
      concurrency: 'single',
      snapshotRead: false,
      uniqueConstraint: false,
      maxTransactionDurationMs: Number.POSITIVE_INFINITY,
    });

    expect(found).toHaveLength(4);
    for (const degradation of found) {
      expect(degradation.consequence.length).toBeGreaterThan(0);
    }
  });
});
