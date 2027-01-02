import { expect, test } from 'bun:test';
import { join } from 'node:path';

async function runContract(
  defect: string,
  pattern?: string,
  expectedExitCode: 0 | 1 = 1,
): Promise<string> {
  const fixture = join(
    import.meta.dir,
    'fixtures',
    pattern ? 'contract-probe.ts' : 'defective-backend.ts',
  );
  const child = Bun.spawn(
    [process.execPath, 'test', fixture, ...(pattern ? ['-t', pattern] : [])],
    {
      env: {
        ...process.env,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        MUD_STORAGE_CONTRACT_DEFECT: defect,
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const output = Bun.stripANSI(stdout + stderr);
  expect(output, 'the fixture must run the contract').toMatch(
    /^Ran [1-9]\d* tests? across 1 file/m,
  );
  expect(exitCode, `unexpected exit code for ${defect}`).toBe(expectedExitCode);
  return output;
}

async function failingCases(defect: string): Promise<string[]> {
  const output = await runContract(defect);
  const failed = new Set<string>();
  for (const [, name] of output.matchAll(
    /^\(fail\) .* > (.+?) \[[\d.]+m?s\]$/gm,
  )) {
    failed.add(name);
  }
  expect(
    Number(/^ *(\d+) fail$/m.exec(output)?.[1]),
    'every failure must be attributed to a contract case',
  ).toBe(failed.size);
  return [...failed].toSorted();
}

const repeatedReadsCase = 'contract: repeated reads';
// 'wrong snapshot' fails on the first read; 'snapshot changed' tests the second.
test.each(['wrong first', 'wrong second', 'wrong snapshot'])(
  'the concurrent writer contract rejects %s rows',
  async (defect) => {
    const output = await runContract(defect, repeatedReadsCase);
    expect(output).toContain(
      `(fail) Probe StorageBackend contract > ${repeatedReadsCase}`,
    );
    expect(output).toContain('wrong');
  },
);

test('a non-snapshot reader can still see a stable view', async () => {
  const output = await runContract('stable view', repeatedReadsCase, 0);
  expect(output).toMatch(/^ +1 pass$/m);
  expect(output).toMatch(/^ +0 fail$/m);
});

test('a snapshot cannot change to the newer, committed row', async () => {
  const output = await runContract('snapshot changed', repeatedReadsCase);
  expect(output).toContain(
    'contract: snapshotRead true must preserve repeated reads',
  );
  expect(output).toMatch(/^ +1 fail$/m);
});

const bindingCase = 'contract: read, query and execute';
test.each([
  'late factory',
  'blocking factory',
  'slow operations',
  'needs close',
  'setup needs close',
])(
  'the contract bounds the whole case and releases the fixture: %s',
  async (defect) => {
    const output = await runContract(defect, bindingCase);
    expect(output).toContain(
      `(fail) Probe StorageBackend contract > ${bindingCase}`,
    );
    expect(output).toContain('within 40ms');
    expect(output).toContain(
      defect.endsWith('needs close')
        ? 'backend closed\ndriver stopped\nfixture cleaned\n'
        : 'backend closed\nfixture cleaned\n',
    );
  },
);

test('the contract preserves body, close and cleanup errors together', async () => {
  const output = await runContract('three failures', bindingCase);
  expect(output).toContain(
    `(fail) Probe StorageBackend contract > ${bindingCase}`,
  );
  for (const phase of ['body', 'close', 'cleanup']) {
    expect(output).toContain(`error: ${phase} failure`);
  }
});

const closingCase = 'contract: closing must reject new work and drain-admitted';
test.each([
  ['close skips the queued callback', closingCase],
  ['active commit rejects during close', closingCase],
  [
    'rollback fails before the first insert',
    'contract: rollback must not erase a concurrently admitted transaction',
  ],
  [
    'second entity autocommits',
    'contract: a failed full transaction must roll back every write',
  ],
  [
    'second entity loses its writes',
    'contract: a successful callback must commit and return its original result',
  ],
  [
    'lock conflicts lose their driver error',
    'contract: snapshotRead must exclude competing writes until the reader commits',
  ],
])('the contract rejects a backend whose %s', async (defect, expected) => {
  expect(await failingCases(defect)).toEqual([expected]);
});

test('the contract rejects unenforced or non-atomic unique constraints', async () => {
  const uniqueCases = [
    'contract: write must propagate a UNIQUE constraint violation as the original driver error',
    'contract: execute must propagate a UNIQUE constraint violation as the original driver error',
  ];
  expect(await failingCases('UNIQUE constraints are not enforced')).toEqual(
    uniqueCases.toSorted(),
  );
  expect(
    await failingCases('unique violations replace the existing row'),
  ).toEqual(
    [
      'contract: write must propagate a primary key violation as the original driver error',
      'contract: execute must propagate a primary key violation as the original driver error',
      ...uniqueCases,
    ].toSorted(),
  );
});
