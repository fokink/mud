import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
const script = '.github/scripts/check-title.sh';
const oldPath = /(?<!\.github\/)scripts\/check-title\.sh/;

test('keeps local entry points in scripts and workflow scripts in .github/scripts', () => {
  expect(readdirSync(join(root, 'scripts')).toSorted()).toEqual([
    'bump-version.sh',
    'ci.sh',
  ]);
  for (const file of [
    'check-title.sh',
    'release-notes.ts',
    'release-write.cjs',
    'release-notes/history.ts',
    'release-notes/package.ts',
    'release-notes/publish.ts',
    'release-notes/render.ts',
  ]) {
    expect(statSync(join(root, '.github/scripts', file)).isFile()).toBe(true);
  }
});

test('keeps the executable title check only under .github/scripts', () => {
  const file = join(root, script);
  expect(existsSync(file)).toBe(true);
  expect(existsSync(join(root, 'scripts', 'check-title.sh'))).toBe(false);
  expect(Bun.spawnSync([file, 'feat(test): 标题检查']).exitCode).toBe(0);
  expect(Bun.spawnSync([file, '无效标题']).exitCode).toBe(1);
});

test('checks PR titles with the script from the PR merge commit', () => {
  const workflow = join(root, '.github/workflows/pr-title.yml');
  const source = readFileSync(workflow, 'utf8');
  expect(source).not.toMatch(oldPath);
  expect(Bun.YAML.parse(source)).toMatchObject({
    jobs: {
      title: {
        steps: [
          {
            with: {
              ref: '${{ github.sha }}',
              'sparse-checkout': script,
              'sparse-checkout-cone-mode': false,
              'persist-credentials': false,
            },
          },
          {
            env: { PR_TITLE: '${{ github.event.pull_request.title }}' },
            run: `sh ${script} "$PR_TITLE"`,
          },
        ],
      },
    },
  });
});

test('uses the same title check in the commit hook and contributor guide', () => {
  const hook = readFileSync(join(root, '.githooks/commit-msg'), 'utf8');
  const guide = readFileSync(join(root, 'docs/CONTRIBUTING.md'), 'utf8');
  expect(hook.split('\n')).toContain(`exec sh ${script} "$first_line"`);
  expect(hook).not.toMatch(oldPath);
  expect(guide).toContain(`[标题检查脚本](../${script})`);
  expect(guide).not.toMatch(oldPath);
});
