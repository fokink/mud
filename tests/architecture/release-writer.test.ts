import { expect, test } from 'bun:test';
import { parseTag, renderNotes } from '../../.github/scripts/release-notes.ts';
import { canonicalNames } from './release-contract.ts';
import {
  type Call,
  coreTag,
  expectPublishSkip,
  runStep,
  sha,
} from './release-step.ts';

const rootApi = 'repos/{owner}/{repo}';
const response = (value: unknown, headers: string[] = []) =>
  [
    'HTTP/2 200 OK',
    'Content-Type: application/json',
    ...headers,
    '',
    `${JSON.stringify(value)}\n`,
  ].join('\r\n');

const api = (path: string) => ['api', '--include', `${rootApi}/${path}`];

function writerFixture(tag = coreTag) {
  const target = { ...parseTag(tag), sha };
  const notes = renderNotes('fokink/mud', target, undefined, [], []);
  const prerelease = target.version.includes('-');
  const item = { id: 42, tag_name: tag, draft: false, prerelease, body: notes };
  const get = {
    argv: api(`releases/tags/${encodeURIComponent(tag)}`),
    stdout: response(item),
  };
  const missing = {
    ...get,
    stdout: 'HTTP/2 404 Not Found\n\n{"message":"Not Found"}\n',
    exit: 1,
  };
  const ref = `refs/tags/${tag}`;
  const remote = (type = 'commit', object = sha) => ({
    argv: api(`git/ref/tags/${tag.replaceAll('@', '%40')}`),
    stdout: response({ ref, object: { type, sha: object } }),
  });
  return {
    notes,
    item,
    get,
    missing,
    remote,
    list: (items: unknown[], page = 1, headers?: string[]) => ({
      argv: api(`releases?per_page=100&page=${page}`),
      stdout: response(items, headers),
    }),
    patch: (latest: boolean) => ({
      argv: [
        ...api('releases/42'),
        '--method',
        'PATCH',
        '-f',
        `make_latest=${latest}`,
      ],
      stdout: response(item),
    }),
    create: (latest: boolean) => ({
      argv: [
        'release',
        'create',
        tag,
        '--notes-file',
        expect.stringMatching(/\/notes\.md$/),
        '--verify-tag',
        '--title',
        tag,
        `--latest=${latest}`,
        ...(prerelease ? ['--prerelease'] : []),
      ],
      stdout: '',
    }),
    run: (tape: Call[], overrides: Record<string, string> = {}) =>
      runStep('gh', tape, {
        GH_REPO: 'fokink/mud',
        GITHUB_REF_NAME: tag,
        GITHUB_REF: ref,
        GITHUB_SHA: sha,
        PACKAGE_NAME: target.name,
        PREPARED_SHA: sha,
        BASE_TAG: 'root',
        NOTES_BASE64: Buffer.from(notes).toString('base64'),
        ...overrides,
      }),
  };
}

test('passively syncs a prerelease without Latest after Publish skips the exact version already on npm', async () => {
  const tag = `${coreTag}-rc.1`;
  await expectPublishSkip(tag, '0.2.0-rc.1');
  const w = writerFixture(tag);
  const created = await w.run([w.missing, w.remote(), w.create(false)]);
  expect(created.exit, created.stderr).toBe(0);
  expect(created.notes).toBe(w.notes);
  const existing = await w.run([w.get, w.remote(), w.patch(false)]);
  expect(existing.exit, existing.stderr).toBe(0);
  expect(existing.stderr).toBe('');

  const mismatch = await w.run([
    { ...w.get, stdout: response({ ...w.item, prerelease: false }) },
    w.remote(),
  ]);
  expect(mismatch.exit).not.toBe(0);
  expect(mismatch.stderr).toContain('Invalid Release identity');
});

for (const name of canonicalNames) {
  const tag = `${name}@0.2.0`;
  test(`creates only on 404 and PATCHes only Latest on 200: ${tag}`, async () => {
    const w = writerFixture(tag);
    const latest = tag === coreTag;
    const list = latest
      ? [
          w.list([
            { ...w.item, tag_name: '@fokink/mud-core@1.0.0', draft: true },
            {
              ...w.item,
              id: 43,
              tag_name: '@fokink/mud-core@1.0.0-rc.1',
              prerelease: true,
            },
            { ...w.item, id: 44, tag_name: '@fokink/mud-connector-ws@9.0.0' },
          ]),
        ]
      : [];
    const created = await w.run([
      ...list,
      w.missing,
      w.remote(),
      w.create(latest),
    ]);
    expect(created.exit, created.stderr).toBe(0);
    expect(created.notes).toBe(w.notes);
    const existing = await w.run([...list, w.get, w.remote(), w.patch(latest)]);
    expect(existing.exit, existing.stderr).toBe(0);
    expect(existing.stderr).toBe('');
  });
}

test('keeps a newer stable core on page two Latest and peels annotated tags before writing', async () => {
  const w = writerFixture();
  const older = Array.from({ length: 100 }, (_, id) => ({
    ...w.item,
    id: id + 100,
    tag_name: `@fokink/mud-core@0.1.${id}`,
  }));
  const pages = [
    w.list(older),
    w.list([{ ...w.item, tag_name: '@fokink/mud-core@0.10.0' }], 2),
  ];
  const annotation = 'b'.repeat(40);
  const peel = {
    argv: ['api', '--include', `${rootApi}/git/tags/${annotation}`],
    stdout: response({ sha: annotation, object: { type: 'commit', sha } }),
  };
  const update = await w.run([
    ...pages,
    w.get,
    w.remote('tag', annotation),
    peel,
    w.patch(false),
  ]);
  expect(update.exit, update.stderr).toBe(0);
  const create = await w.run([
    ...pages,
    w.missing,
    w.remote(),
    w.create(false),
  ]);
  expect(create.exit, create.stderr).toBe(0);
  const broken = await w.run([w.list(older), w.list([older[0]], 2)]);
  expect(broken.stderr).toContain('Invalid release in listing');
  expect(broken.exit).not.toBe(0);
});

test('follows a short page with a next Link before deciding Latest', async () => {
  const w = writerFixture();
  const run = await w.run([
    w.list([w.item], 1, [
      'Link: <https://api.github.com/repos/fokink/mud/releases?per_page=100&page=2>; rel="next"',
    ]),
    w.list([{ ...w.item, id: 43, tag_name: '@fokink/mud-core@0.3.0' }], 2),
    w.get,
    w.remote(),
    w.patch(false),
  ]);
  expect(run.exit, run.stderr).toBe(0);
  expect(run.stdout).toContain('make_latest=false');
});

const downstream = writerFixture('@fokink/mud-connector-ws@0.2.0');

test('rejects an invalid annotated tag object SHA before requesting git/tags', async () => {
  const w = downstream;
  for (const invalid of [
    'b'.repeat(39),
    'b'.repeat(41),
    'B'.repeat(40),
    'g'.repeat(64),
  ]) {
    const run = await w.run([w.missing, w.remote('tag', invalid)]);
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain('Invalid tag object SHA');
  }
});

test.each([
  [401, 1],
  [403, 1],
  [500, 7],
  [201, 0],
  [204, 0],
  [404, 0],
  [200, 1],
])(
  'fails closed on unexpected probe HTTP %i / exit %i',
  async (status, exit) => {
    const w = downstream;
    const run = await w.run([
      { ...w.get, stdout: `HTTP/2 ${status}\n\n{"message":"probe"}`, exit },
    ]);
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain(`HTTP ${status}, exit ${exit}`);
  },
);

test('bad JSON, an ambiguous 404, a moved ref or a bad Release cannot authorize a write', async () => {
  const w = downstream;
  for (const tape of [
    [{ ...w.get, stdout: 'HTTP/2 200 OK\n\n{' }],
    [{ ...w.missing, stdout: 'HTTP/2 404 Not Found\n\n{}' }],
    [w.missing, w.remote('commit', 'b'.repeat(40))],
    ...[
      { draft: true },
      { tag_name: coreTag },
      { id: 0 },
      { prerelease: true },
      { body: 42 },
    ].map((fields) => [
      { ...w.get, stdout: response({ ...w.item, ...fields }) },
      w.remote(),
    ]),
  ])
    expect((await w.run(tape)).exit).not.toBe(0);
});

test('PATCH failures or a different returned Release do not trigger creation', async () => {
  const w = downstream;
  for (const failure of [
    { stdout: 'HTTP/2 500 Error\n\n{}', exit: 9 },
    { stdout: 'HTTP/2 204 No Content\n\n' },
    { stdout: response({ ...w.item, id: 99 }) },
  ]) {
    const run = await w.run([
      w.get,
      w.remote(),
      { ...w.patch(false), ...failure },
    ]);
    expect(run.exit).not.toBe(0);
  }
});

test('a failed create is verified once and never retried or assumed successful', async () => {
  const w = downstream;
  for (const body of [w.notes, 'manual']) {
    const run = await w.run([
      w.missing,
      w.remote(),
      { ...w.create(false), exit: 1 },
      { ...w.get, stdout: response({ ...w.item, body }) },
    ]);
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain(
      body === w.notes ? 'rerun Release' : 'Conflicting GitHub Release',
    );
  }
});

test('manual or unverifiable text is preserved even when Latest needs synchronization', async () => {
  const w = downstream;
  for (const body of [
    null,
    'manual',
    `preface\n${w.notes}`,
    w.notes + w.notes,
    w.notes.replace('本包', 'edited'),
  ]) {
    const stdout = response({ ...w.item, body });
    const run = await w.run([
      { ...w.get, stdout },
      w.remote(),
      { ...w.patch(false), stdout },
    ]);
    expect(run.exit, run.stderr).toBe(0);
    expect(run.stderr).toContain('preserving existing Release text');
  }
});

test('a valid digest pinned to a different commit or baseline prevents even a Latest PATCH', async () => {
  const w = downstream;
  for (const body of [
    w.notes.replace(`sha=${sha}`, `sha=${'b'.repeat(40)}`),
    w.notes.replace('base=root', 'base=@fokink/mud-connector-ws@0.1.0'),
  ]) {
    const run = await w.run([
      { ...w.get, stdout: response({ ...w.item, body }) },
      w.remote(),
    ]);
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain('Pinned base or SHA changed');
  }
});

test('enforces the encoded and decoded notes limits independently before any gh call', async () => {
  const w = writerFixture();
  // Both byte counts encode to 43692 characters. At the inclusive limits
  // unmarked text must reach the marker check, not either size error.
  const atLimit = Buffer.alloc(32768, 'a').toString('base64');
  const overBytes = Buffer.alloc(32769, 'a').toString('base64');
  expect(atLimit).toHaveLength(43692);
  expect(overBytes).toHaveLength(43692);
  for (const [NOTES_BASE64, error] of [
    [atLimit, 'Invalid generated notes marker or digest'],
    [overBytes, 'Invalid notes encoding or size'],
    [`${overBytes}A`, 'Missing or invalid notes output'],
  ]) {
    const run = await w.run([], { NOTES_BASE64 });
    expect(run.exit).not.toBe(0);
    expect(run.stderr).toContain(error);
  }
});

test('rejects invalid or private tags and broken prepare outputs before any gh call', async () => {
  const w = writerFixture();
  for (const tag of [
    '@fokink/mud-test-support@0.2.0',
    '@fokink/mud-core-extra@0.2.0',
    '@fokink/mud-core',
    `${coreTag}+meta`,
    `${coreTag}-rc.01`,
  ]) {
    const run = await w.run([], {
      GITHUB_REF_NAME: tag,
      GITHUB_REF: `refs/tags/${tag}`,
      PACKAGE_NAME: tag.slice(0, tag.lastIndexOf('@')),
    });
    expect(run.exit).not.toBe(0);
  }
  const invalidOutputs: Record<string, string>[] = [
    { GITHUB_REF: 'refs/heads/main' },
    { PREPARED_SHA: 'b'.repeat(40) },
    { BASE_TAG: '@fokink/mud-storage-postgres@0.1.0' },
    ...[
      '',
      '***',
      Buffer.from(w.notes.replace('本包', 'edited')).toString('base64'),
    ].map((NOTES_BASE64) => ({ NOTES_BASE64 })),
  ];
  for (const fields of invalidOutputs)
    expect((await w.run([], fields)).exit).not.toBe(0);
});
