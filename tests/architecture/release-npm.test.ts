import { expect, test } from 'bun:test';
import { publicPackages } from './release-contract.ts';
import {
  type Call,
  coreTag,
  expectPublishSkip,
  runPublish,
} from './release-step.ts';

const missingVersion = JSON.stringify({
  error: { code: 'E404', summary: 'No match found for version', detail: '' },
});

for (const { name, directory } of publicPackages) {
  test(`packs and publishes only the verified directory for an explicit npm E404: ${directory}`, async () => {
    const run = await runPublish(
      `${name}@0.2.0`,
      { stdout: missingVersion, exit: 1 },
      {
        argv: [
          'bun',
          `packages/${directory}`,
          'pm',
          'pack',
          '--destination',
          expect.stringMatching(new RegExp(`/${directory}$`)),
        ],
        stdout: '',
      },
      {
        argv: [
          'publish',
          expect.stringMatching(new RegExp(`/${directory}/archive\\.tgz$`)),
          '--access',
          'public',
        ],
        stdout: '',
      },
    );
    expect(run.exit, run.stderr).toBe(0);
  });
}

async function expectViewFailure(view: Pick<Call, 'stdout' | 'stderr'>) {
  // The exact call tape must end at npm view, before pack or publish.
  const run = await runPublish(coreTag, { ...view, exit: 1 });
  expect(run.exit).not.toBe(0);
  expect(run.stderr).toContain(`npm view ${coreTag} failed with status 1`);
  return run;
}

test.each([
  [
    'network failure',
    '{"error":{"code":"ENETUNREACH","detail":"1.2.3-E404"}}',
    '',
  ],
  ['longer code', '{"error":{"code":"E4040"}}', ''],
  ['mixed errors', missingVersion, '{"error":{"code":"E403"}}'],
  ['mixed diagnostics', missingVersion, 'network failure'],
  ['JSON split across streams', '{"error":', '{"code":"E404"}}'],
  ['invalid detail', '{"error":{"code":"E404","detail":false}}', ''],
  ['multiple documents', `${missingVersion}\n${missingVersion}`, ''],
  ['duplicate code', '{"error":{"code":"E403","code":"E404"}}', ''],
  ['duplicate error', '{"error":{"code":"E403"},"error":{"code":"E404"}}', ''],
  ['other error', '{"error":{"code":"E404"},"errors":[{"code":"E403"}]}', ''],
  ['malformed JSON', '{"error":{"code":"E404"}', ''],
  ['wrong shape', '[{"error":{"code":"E404"}}]', ''],
  ['missing code', '{"error":{"detail":"E404"}}', ''],
  ['empty response', '', ''],
])('does not pack after npm view fails with %s', async (_, stdout, stderr) => {
  await expectViewFailure({ stdout, stderr });
});

test.each([
  ['invalid UTF-8 byte', 'stdout', [0xff]],
  ['invalid UTF-8 code point', 'stderr', [0xf4, 0x90, 0x80, 0x80]],
] as const)(
  'does not pack when npm returns %s in an E404 detail on %s',
  async (_, stream, bytes) => {
    const invalidResult = Buffer.concat([
      Buffer.from('{"error":{"code":"E404","detail":"'),
      Buffer.from(bytes),
      Buffer.from('"}}'),
    ]);
    const run = await expectViewFailure({
      stdout: '',
      [stream]: invalidResult,
    });
    expect(run.stdout).not.toContain('Skip');
  },
);

test('npm view must return only the exact version to skip', async () => {
  for (const stdout of ['', '"0.2.1"', '"0.2.0"\n"0.2.0"', missingVersion]) {
    const run = await runPublish(coreTag, { stdout });
    expect(run.exit).not.toBe(0);
    expect(run.stdout).not.toContain('Skip');
  }
});

test('an exact version with stderr fails instead of skipping', async () => {
  const run = await runPublish(coreTag, {
    stdout: '"0.2.0"\n',
    stderr: 'unexpected warning\n',
  });
  expect(run.exit).not.toBe(0);
  expect(run.stderr).toContain(
    `npm view ${coreTag} did not return the exact version 0.2.0`,
  );
  expect(run.stdout).not.toContain('Skip');
});

test('an exact already-published version exits successfully without packing or publishing', async () => {
  await expectPublishSkip(coreTag, '0.2.0');
});
