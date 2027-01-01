import { expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  asRecord,
  bumpAliases,
  canonicalDirectories,
  canonicalNames,
  publicPackages,
  readText,
  root,
  writerPath,
} from './release-contract.ts';

function extractSection(
  source: string,
  heading: string,
  nextHeading: string,
): string {
  const start = source.indexOf(heading);
  const end = source.indexOf(nextHeading, start + heading.length);
  if (start === -1 || end === -1)
    throw new Error(`missing document section ${heading}`);
  return source.slice(start, end);
}

function extractCodeFences(source: string): string[] {
  return [...source.matchAll(/```(?:sh|shell)?\s*([\s\S]*?)```/g)].map(
    ([, body]) => body,
  );
}

function parseDirectoryList(list: string): string[] {
  return list.match(/[A-Za-z0-9][A-Za-z0-9_-]*/g) ?? [];
}

function inlineCodeList(list: string): string[] {
  return Array.from(list.matchAll(/`([^`]+)`/g), ([, item]) => item);
}

const tagOrderSentence = /多包发版时只为实际更新的包打\s+tag[^。]*。/g;

function validateReleasing(source: string): void {
  const opening = /发布顺序为\s+(.+?)，/.exec(source);
  if (!opening) throw new Error('missing documented package order');
  const openingNames = inlineCodeList(opening[1]);
  if (JSON.stringify(openingNames) !== JSON.stringify(canonicalNames)) {
    throw new Error('documented package order mismatch');
  }

  const bootstrap = extractSection(
    source,
    '## 首次发布（bootstrap）',
    '## 每次发版',
  );
  const smoke = source.slice(source.indexOf('## 发布验证'));
  for (const [label, section] of Object.entries({ bootstrap, smoke })) {
    const loops: RegExpMatchArray[] = [];
    for (const fence of extractCodeFences(section)) {
      loops.push(
        ...fence.matchAll(/for[ \t]+pkg[ \t]+in[ \t]+([^;]+);[ \t]*do/g),
      );
    }
    if (loops.length !== 1) {
      throw new Error(
        `expected one ${label} package loop, got ${loops.length}`,
      );
    }
    if (
      JSON.stringify(parseDirectoryList(loops[0][1])) !==
      JSON.stringify(canonicalDirectories)
    ) {
      throw new Error(`${label} package order mismatch`);
    }
  }

  const release = extractSection(source, '## 每次发版', '## 发布验证');
  const tagSentences = [...release.matchAll(tagOrderSentence)];
  if (tagSentences.length !== 1) {
    throw new Error(
      `expected one tag order sentence, got ${tagSentences.length}`,
    );
  }
  const tagOrder = /按\s+(.+?)\s+的依赖顺序/.exec(tagSentences[0][0]);
  if (!tagOrder) throw new Error('missing tag dependency order list');
  const tagItems = inlineCodeList(tagOrder[1]);
  if (JSON.stringify(tagItems) !== JSON.stringify(canonicalDirectories)) {
    throw new Error('tag dependency order mismatch');
  }
}

test('documents independent triggers, per-package notes and safe Latest recovery', async () => {
  const doc = await readText('docs/RELEASING.md');
  const bootstrap = extractSection(
    doc,
    '## 首次发布（bootstrap）',
    '## 每次发版',
  );
  for (const value of ['true', 'false']) {
    expect(bootstrap).toContain(
      `gh release create "<tag>" --verify-tag --title "<tag>" --notes-file "<本包说明文件>" --latest=${value}`,
    );
  }
  const release = extractSection(doc, '## 每次发版', '## 发布验证');
  for (const term of [
    'publish.yml',
    'release.yml',
    'Set up Bun',
    'bun --no-install --no-env-file',
    writerPath,
    'persist-credentials: false',
    'ref: ${{ github.sha }}',
    'run_attempt',
    'workspace:^',
    'make_latest=true',
    'make_latest=false',
    'prerelease=true',
    '不覆盖正文',
    '不追溯',
  ]) {
    expect(release).toContain(term);
  }
});

test('documents stable-only npm publishing and passive prerelease sync', async () => {
  const doc = await readText('docs/RELEASING.md');
  const policy = extractSection(doc, '## 每次发版', '### 等待 Publish 成功');
  expect(policy).toContain('当前发布链只支持稳定版');
  expect(policy).toContain('未配置预发布 dist-tag');
  expect(policy).toMatch(/Publish 未成功[^。]*不会创建或更新 GitHub Release/);
  expect(policy).toMatch(/精确预发布版本[^。]*npm[^。]*`Skip` 并成功退出/);
  expect(policy).toContain('被动同步');
  const latest = extractSection(
    doc,
    '### GitHub Release 的 Latest 约定',
    '### 写入与人工编辑保护',
  );
  expect(latest).toContain(
    '只有 `@fokink/mud-core` 的稳定新版显式设为 Latest（`make_latest=true`）',
  );
  const nonLatest = /^- (.+) 均显式设为非 Latest（`make_latest=false`）/m.exec(
    latest,
  );
  expect(inlineCodeList(nonLatest?.[1] ?? '')).toEqual(canonicalNames.slice(1));
  expect(latest).toMatch(
    /npm 已有[^。]*`Skip`[^。]*`prerelease=true`、`make_latest=false`/,
  );
});

test('documents the three accepted package aliases and the scope of legacy releases', async () => {
  const doc = await readText('docs/RELEASING.md');
  const bump = extractSection(doc, '## 每次发版', '```sh');
  for (const alias of bumpAliases[0]) expect(bump).toContain(`\`${alias}\``);
  const legacy = extractSection(doc, '旧 tag 所指提交', '### 发布授权边界');
  for (const { directory } of publicPackages) {
    if (directory !== 'connector-telnet')
      expect(legacy).toContain(`\`${directory}\``);
  }
  expect(legacy).toContain('`@fokink/mud-connector-telnet@0.1.0`');
});

test('keeps documented release order canonical', async () => {
  const releasing = await readText('docs/RELEASING.md');
  validateReleasing(releasing);
});

test('rejects documented order mutations without pre-filtering unknown items', async () => {
  const releasing = await readText('docs/RELEASING.md');
  const bootstrap = extractSection(
    releasing,
    '## 首次发布（bootstrap）',
    '## 每次发版',
  );
  const loop = /[ \t]*for[ \t]+pkg[ \t]+in[^\n]+\n/.exec(bootstrap);
  expect(loop).not.toBeNull();
  const withoutBootstrapLoop = releasing.replace(loop?.[0] ?? '', '');
  expect(() => validateReleasing(withoutBootstrapLoop)).toThrow();

  const smoke = releasing.slice(releasing.indexOf('## 发布验证'));
  const withoutTelnet = releasing.replace(
    smoke,
    smoke.replace(' connector-telnet ', ' '),
  );
  expect(() => validateReleasing(withoutTelnet)).toThrow(
    'smoke package order mismatch',
  );

  const withPrivateTag = releasing.replaceAll(tagOrderSentence, (sentence) =>
    sentence.replace('`core`', '`core`、`mud-test-support`'),
  );
  expect(() => validateReleasing(withPrivateTag)).toThrow(
    'tag dependency order mismatch',
  );
});

const minimumBun = '1.4.5';

type ReleasePackage = (typeof publicPackages)[number];

async function readManifest(
  packageInfo: ReleasePackage,
): Promise<Record<string, unknown>> {
  const value: unknown = await Bun.file(
    join(root, 'packages', packageInfo.directory, 'package.json'),
  ).json();
  return asRecord(value, `${packageInfo.name} package.json`);
}

function extractBunMinimums(source: string): string[] {
  return [
    ...source.matchAll(
      /\bBun\s*>=\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![0-9A-Za-z.-])/gi,
    ),
  ].map(([, version]) => version);
}

function validateMinimumBun(sourceByLabel: Record<string, string>): void {
  for (const [label, source] of Object.entries(sourceByLabel)) {
    const versions = extractBunMinimums(source);
    if (versions.length !== 1 || versions[0] !== minimumBun) {
      throw new Error(
        `${label} has inconsistent Bun minimum: ${versions.join(', ')}`,
      );
    }
  }
}

test('pins Bun types to the runtime used for the gates', async () => {
  const pinned = (await readText('.bun-version')).trim();
  const manifest = asRecord(
    JSON.parse(await readText('package.json')),
    'package.json',
  );
  const dependencies = asRecord(
    manifest.devDependencies,
    'root devDependencies',
  );
  expect(dependencies['@types/bun']).toBe(pinned);
  expect(pinned).toBe(minimumBun);
});

test('keeps package metadata and documentation on the same minimum Bun version', async () => {
  const rootManifest = asRecord(
    JSON.parse(await readText('package.json')),
    'package.json',
  );
  expect(asRecord(rootManifest.engines, 'root engines').bun).toBe(
    `>=${minimumBun}`,
  );
  const readme = await readText('README.md');
  expect(extractBunMinimums(readme)).toEqual([minimumBun, minimumBun]);
  expect(readme).toContain(`Bun-%3E%3D${minimumBun}-`);
  const releasing = await readText('docs/RELEASING.md');
  const sources: Record<string, string> = { 'docs/RELEASING.md': releasing };
  for (const packageInfo of publicPackages) {
    const manifest = await readManifest(packageInfo);
    const engines = asRecord(
      manifest.engines,
      `${packageInfo.name} package.json engines`,
    );
    expect(manifest.name).toBe(packageInfo.name);
    expect(engines.bun).toBe(`>=${minimumBun}`);
    sources[`${packageInfo.name} README.md`] = await readText(
      join('packages', packageInfo.directory, 'README.md'),
    );
  }
  validateMinimumBun(sources);
});

test('rejects prerelease and conflicting Bun minimum mutations', async () => {
  const releasing = await readText('docs/RELEASING.md');
  const minimum = /\bBun\s*>=\s*\d+\.\d+\.\d+/i;
  const prerelease = releasing.replace(minimum, '$&-beta.1');
  expect(() => validateMinimumBun({ releasing: prerelease })).toThrow();

  const conflicting = releasing.replace(
    minimum,
    '$&\n另一个入口仅支持 Bun >= 1.4.6',
  );
  expect(() => validateMinimumBun({ releasing: conflicting })).toThrow();
});
