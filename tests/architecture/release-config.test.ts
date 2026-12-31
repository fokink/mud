import { expect, test } from 'bun:test';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
const minimumBun = '1.4.5';

// Canonical source: the public dependency order in docs/RELEASING.md. Keep it
// literal here so every release surface is checked against one contract instead
// of silently becoming canonical itself.
const publicPackages = [
  { name: '@fokink/mud-core', directory: 'core' },
  { name: '@fokink/mud-connector-ws', directory: 'connector-ws' },
  { name: '@fokink/mud-storage-sqlite', directory: 'storage-sqlite' },
  { name: '@fokink/mud-storage-postgres', directory: 'storage-postgres' },
] as const;

type ReleasePackage = (typeof publicPackages)[number];
type PackageMapping = { name: string; directory: string };

const canonicalNames = publicPackages.map(({ name }) => name);
const canonicalDirectories = publicPackages.map(({ directory }) => directory);
const canonicalMappings: PackageMapping[] = publicPackages.map(
  ({ name, directory }) => ({ name, directory }),
);

async function readText(path: string): Promise<string> {
  return Bun.file(join(root, path)).text();
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  const record: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(value)) {
    record[key] = property;
  }
  return record;
}

async function readManifest(
  packageInfo: ReleasePackage,
): Promise<Record<string, unknown>> {
  const value: unknown = await Bun.file(
    join(root, 'packages', packageInfo.directory, 'package.json'),
  ).json();
  return asRecord(value, `${packageInfo.name} package.json`);
}

function extractWorkflowMappings(source: string): PackageMapping[][] {
  const blocks = [
    ...source.matchAll(
      /case[ \t]+["']?\$package_name["']?[ \t]+in([\s\S]*?)^[ \t]*\*\)[ \t]*$/gm,
    ),
  ];
  return blocks.map(([, body]) =>
    [...body.matchAll(/^[ \t]*([^)\s]+)\)[ \t]+package_dir=([^ \t;]+)/gm)].map(
      ([, name, directory]) => ({ name, directory }),
    ),
  );
}

function extractBumpAllowlist(source: string): string[] {
  const body =
    /resolve_package\(\)[ \t]*\{([\s\S]*?)^[ \t]*\}[ \t]*$/m.exec(
      source,
    )?.[1] ?? '';
  return [...body.matchAll(/^[ \t]*([^)\n]+)\)[ \t]*$/gm)].flatMap(
    ([, labels]) =>
      labels.split('|').filter((label) => label.startsWith('@fokink/')),
  );
}

function extractBumpOutputOrder(source: string): string[] {
  const list =
    /Suggested tags \(push in dependency order\):[\s\S]*?for package_dir in ([^;]+); do/.exec(
      source,
    )?.[1];
  return list?.trim().split(/\s+/) ?? [];
}

function extractBunMinimum(source: string): string {
  // Extract only the explicit `Bun >= x.y.z` contract. Surrounding prose may
  // change without invalidating the check, while an omitted statement fails it.
  return /\bBun\s*>=\s*(\d+\.\d+\.\d+)/i.exec(source)?.[1] ?? '';
}

function backtickedPackageNames(source: string): string[] {
  return [...source.matchAll(/`(@fokink\/mud-[^`]+)`/g)].map(
    ([, name]) => name,
  );
}

function backtickedDirectories(source: string): string[] {
  return [
    ...source.matchAll(
      /`(core|connector-ws|storage-sqlite|storage-postgres)`/g,
    ),
  ].map(([, directory]) => directory);
}

function lineContaining(source: string, marker: string): string {
  return source.split(/\r?\n/).find((line) => line.includes(marker)) ?? '';
}

test('keeps the workflow package whitelist and mappings canonical', async () => {
  const workflow = await readText('.github/workflows/publish.yml');
  const mappingBlocks = extractWorkflowMappings(workflow);

  expect(mappingBlocks.length).toBeGreaterThan(0);
  for (const mappings of mappingBlocks) {
    expect(mappings).toEqual(canonicalMappings);
  }
});

test('keeps bump-version allowlist, output order, and private-package rejection canonical', async () => {
  const script = await readText('scripts/bump-version.sh');

  expect(extractBumpAllowlist(script)).toEqual(canonicalNames);
  expect(extractBumpOutputOrder(script)).toEqual(canonicalDirectories);

  const result = Bun.spawnSync({
    cmd: [
      'sh',
      join(root, 'scripts/bump-version.sh'),
      '@fokink/mud-test-support',
      'patch',
    ],
    cwd: root,
    stdout: 'ignore',
    stderr: 'ignore',
  });
  expect(result.exitCode).not.toBe(0);
});

test('keeps documented release order canonical', async () => {
  const releasing = await readText('docs/RELEASING.md');
  const orderLine = lineContaining(releasing, '发布顺序为');
  const orderText = /发布顺序为\s+(.+?)，/.exec(orderLine)?.[1] ?? '';
  expect(backtickedPackageNames(orderText)).toEqual(canonicalNames);

  const bootstrapLoop = lineContaining(releasing, 'for pkg in ');
  expect(/for pkg in (.+); do/.exec(bootstrapLoop)?.[1].split(/\s+/)).toEqual(
    canonicalDirectories,
  );

  const tagOrderLine = lineContaining(
    releasing,
    '多包发版时只为实际更新的包打 tag',
  );
  expect(backtickedDirectories(tagOrderLine)).toEqual(canonicalDirectories);
});

test('keeps package metadata and documentation on the same minimum Bun version', async () => {
  const releasing = await readText('docs/RELEASING.md');
  expect(extractBunMinimum(releasing)).toBe(minimumBun);

  for (const packageInfo of publicPackages) {
    const manifest = await readManifest(packageInfo);
    const engines = asRecord(
      manifest.engines,
      `${packageInfo.name} package.json engines`,
    );
    expect(manifest.name).toBe(packageInfo.name);
    expect(engines.bun).toBe(`>=${minimumBun}`);

    const readme = await readText(
      join('packages', packageInfo.directory, 'README.md'),
    );
    expect(extractBunMinimum(readme)).toBe(minimumBun);
  }
});
