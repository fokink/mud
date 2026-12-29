import { describe, expect, test } from 'bun:test';

import { unmetRequirements as unmet } from '../../src/storage/requirements.ts';
import type { StorageCapabilities } from '../../src/storage/types.ts';

/** Every dimension at its weakest, so each test varies only what it names. */
const weakest: StorageCapabilities = {
  transactions: 'none',
  concurrency: 'single',
  snapshotRead: false,
  uniqueConstraint: false,
  maxTransactionDurationMs: Number.POSITIVE_INFINITY,
};

function backend(
  overrides: Partial<StorageCapabilities> = {},
): StorageCapabilities {
  return { ...weakest, ...overrides };
}

describe('unmetRequirements transactions', () => {
  // Requirements are minima, not equality checks.
  test.each([
    ['full', 'full', []],
    ['full', 'limited', []],
    ['full', 'none', []],
    ['limited', 'full', ['transactions: needs full, backend declares limited']],
    ['limited', 'limited', []],
    ['limited', 'none', []],
    ['none', 'full', ['transactions: needs full, backend declares none']],
    ['none', 'limited', ['transactions: needs limited, backend declares none']],
    ['none', 'none', []],
  ] as const)('declares %s, requires %s', (declared, required, expected) => {
    const result = unmet(backend({ transactions: declared }), {
      transactions: required,
    });

    expect(result).toEqual([...expected]);
  });
});

describe('unmetRequirements concurrency', () => {
  test.each([
    ['single', 'single', []],
    [
      'single',
      'pooled',
      ['concurrency: needs pooled, backend declares single'],
    ],
    ['pooled', 'single', []],
    ['pooled', 'pooled', []],
  ] as const)('declares %s, requires %s', (declared, required, expected) => {
    const result = unmet(backend({ concurrency: declared }), {
      concurrency: required,
    });

    expect(result).toEqual([...expected]);
  });

  test('requiring pooled on a single backend is unmet', () => {
    // The direction that is easy to invert: `single` is the safer execution
    // model (it serialises), but an Extension that needs parallel writes cannot
    // reach its throughput there, so the requirement is not met.
    expect(
      unmet(backend({ concurrency: 'single' }), {
        concurrency: 'pooled',
      }),
    ).toEqual(['concurrency: needs pooled, backend declares single']);
  });
});

describe('unmetRequirements boolean dimensions', () => {
  const missingSnapshot = 'snapshotRead: needs true, backend declares false';
  const missingUnique = 'uniqueConstraint: needs true, backend declares false';
  test.each([
    ['snapshotRead', true, []],
    ['uniqueConstraint', true, []],
    ['snapshotRead', false, [missingSnapshot]],
    ['uniqueConstraint', false, [missingUnique]],
  ] as const)('declares %s %j, requires true', (field, declared, expected) => {
    const result = unmet(backend({ [field]: declared }), {
      [field]: true,
    });

    expect(result).toEqual([...expected]);
  });

  test('requiring false is no constraint', () => {
    // `false` means "I do not depend on it", not "it must be absent": a backend
    // that offers the capability is always usable.
    expect(
      unmet(backend({ snapshotRead: true, uniqueConstraint: true }), {
        snapshotRead: false,
        uniqueConstraint: false,
      }),
    ).toEqual([]);
  });
});

describe('unmetRequirements overall', () => {
  test('empty requirements are always satisfied', () => {
    expect(unmet(weakest, {})).toEqual([]);
    expect(
      unmet(
        backend({
          transactions: 'full',
          concurrency: 'pooled',
          snapshotRead: true,
          uniqueConstraint: true,
        }),
        {},
      ),
    ).toEqual([]);
  });

  test('reports every unmet dimension, not just the first', () => {
    const result = unmet(weakest, {
      transactions: 'full',
      concurrency: 'pooled',
      snapshotRead: true,
      uniqueConstraint: true,
    });

    expect(result).toEqual([
      'transactions: needs full, backend declares none',
      'concurrency: needs pooled, backend declares single',
      'snapshotRead: needs true, backend declares false',
      'uniqueConstraint: needs true, backend declares false',
    ]);
  });

  test('a satisfied requirement contributes no phrase', () => {
    const result = unmet(backend({ transactions: 'full' }), {
      transactions: 'full',
      concurrency: 'pooled',
    });

    expect(result).toEqual([
      'concurrency: needs pooled, backend declares single',
    ]);
  });
});
