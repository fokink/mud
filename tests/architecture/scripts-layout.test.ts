import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isRecord } from '@fokink/mud-test-support';

const root = join(import.meta.dir, '../..');
const script = '.github/scripts/check-title.sh';
const legacyScript = 'scripts/check-title.sh';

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
  expect(existsSync(join(root, legacyScript))).toBe(false);
  expect(Bun.spawnSync([file, 'feat(test): 标题检查']).exitCode).toBe(0);
  expect(Bun.spawnSync([file, '无效标题']).exitCode).toBe(1);
});

function titleSteps() {
  const source = readFileSync(
    join(root, '.github/workflows/pr-title.yml'),
    'utf8',
  );
  const workflow = Bun.YAML.parse(source);
  assert(isRecord(workflow) && isRecord(workflow.jobs));
  const { title } = workflow.jobs;
  assert(
    isRecord(title) && Array.isArray(title.steps) && title.steps.length === 2,
  );
  const [sourceStep, check]: unknown[] = title.steps;
  assert(isRecord(sourceStep) && isRecord(sourceStep.with));
  assert(isRecord(check) && typeof check.run === 'string');
  return { inputs: sourceStep.with, env: check.env, run: check.run };
}

test('checks out both possible title script paths from the PR base commit', () => {
  const { inputs, env } = titleSteps();
  expect(inputs.ref).not.toBe('${{ github.sha }}');
  expect(inputs).toMatchObject({
    ref: '${{ github.event.pull_request.base.sha }}',
    'sparse-checkout-cone-mode': false,
    'persist-credentials': false,
  });
  const patterns = inputs['sparse-checkout'];
  assert(typeof patterns === 'string');
  expect(patterns.trim().split('\n').toSorted()).toEqual([
    script,
    legacyScript,
  ]);
  expect(env).toEqual({ PR_TITLE: '${{ github.event.pull_request.title }}' });
});

for (const paths of [[legacyScript], [script], [legacyScript, script], []]) {
  test(`requires exactly one base title script with ${paths.join(' and ') || 'no scripts'}`, () => {
    const { run } = titleSteps();
    const cwd = mkdtempSync(join(tmpdir(), 'pr-title-'));
    try {
      for (const path of paths) {
        const file = join(cwd, path);
        mkdirSync(dirname(file), { recursive: true });
        copyFileSync(join(root, script), file);
      }
      const check = (title: string) =>
        Bun.spawnSync({
          cmd: ['bash', '-ec', run],
          cwd,
          env: { PATH: process.env.PATH, PR_TITLE: title },
        });
      const valid = check('feat(test): 标题检查');
      if (paths.length === 1) {
        expect(valid.exitCode).toBe(0);
        const invalid = check('无效标题');
        expect(invalid.exitCode).toBe(1);
        expect(invalid.stderr.toString()).toContain('标题格式');
      } else {
        expect(valid.exitCode).toBe(1);
        expect(valid.stderr.toString()).toContain('Expected exactly one');
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

test('uses the same title check in the commit hook and contributor guide', () => {
  const oldPath = /(?<!\.github\/)scripts\/check-title\.sh/;
  const hook = readFileSync(join(root, '.githooks/commit-msg'), 'utf8');
  const guide = readFileSync(join(root, 'docs/CONTRIBUTING.md'), 'utf8');
  expect(hook.split('\n')).toContain(`exec sh ${script} "$first_line"`);
  expect(hook).not.toMatch(oldPath);
  expect(guide).toContain(`[标题检查脚本](../${script})`);
  expect(guide).not.toMatch(oldPath);
});
