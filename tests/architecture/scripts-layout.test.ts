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
  writeFileSync,
} from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { isRecord } from '@fokink/mud-test-support';

const root = join(import.meta.dir, '../..');
const workflowScripts = [
  'check-title.ts',
  'release-notes.ts',
  'release-write.ts',
];
const titleWorkflow = '.github/workflows/pr-title.yml';
const script = '.github/scripts/check-title.ts';
const formatError =
  '标题格式：<type>(<scope>): <主题>，scope 可省略，主题为 2 至 72 个字符\n' +
  'type：feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert\n';
const controlError = '标题必须是单行文本，不能包含控制字符\n';

test('keeps local entry points in scripts and workflow scripts in .github/scripts', () => {
  expect(readdirSync(join(root, 'scripts')).toSorted()).toEqual([
    'bump-version.sh',
    'ci.sh',
  ]);
  const directory = join(root, '.github/scripts');
  const files: string[] = [];
  const entries = readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  });
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    const path = relative(directory, join(entry.parentPath, entry.name));
    expect(entry.isFile(), path).toBe(true);
    files.push(path.replaceAll(sep, '/'));
  }
  expect(files.toSorted()).toEqual(workflowScripts);
});

test('keeps workflow scripts and test fixtures in TypeScript', () => {
  const legacy = new Bun.Glob('{.github,scripts,tests}/**/*.[cm]js');
  expect([...legacy.scanSync({ cwd: root, dot: true })]).toEqual([]);
});

test.each(workflowScripts)('%s is a standalone Bun script', (name) => {
  const source = readFileSync(join(root, '.github/scripts', name), 'utf8');
  expect(source).not.toMatch(/\b(?:require|import)\s*\(|^#!.*\bnode\b/m);
  const { imports } = new Bun.Transpiler({ loader: 'ts' }).scan(source);
  for (const { kind, path } of imports) {
    expect(kind).toBe('import-statement');
    expect(isBuiltin(path), path).toBe(true);
  }
});

test('resolves all script references', () => {
  const reference = /(?:\.github\/)?\bscripts\/[\w/-]+\.(?:[cm]?[jt]s|sh)\b/g;
  const missing: string[] = [];
  for (const pattern of [
    '*.{md,json}',
    '{.github,.githooks,docs,scripts}/**/*',
    'tests/architecture/**/*.ts',
  ]) {
    for (const file of new Bun.Glob(pattern).scanSync({
      cwd: root,
      dot: true,
    })) {
      const source = readFileSync(join(root, file), 'utf8');
      for (const path of source.match(reference) ?? []) {
        if (!existsSync(join(root, path))) missing.push(`${file}: ${path}`);
      }
    }
  }
  expect(missing).toEqual([]);
});

test('checks the first title argument with Bun and preserves shell diagnostics', () => {
  const file = join(root, script);
  const check = (args: string[], stderr = '') => {
    const result = Bun.spawnSync([process.execPath, file, ...args]);
    expect(result.exitCode, JSON.stringify(args)).toBe(stderr === '' ? 0 : 1);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toBe(stderr);
  };
  check(['feat(test): 标题检查', 'ignored\n']);
  check(['fix!: 中文']);
  check([`docs(文档)!: ${'😀'.repeat(72)}`]);
  check(['ci: a\u2028b']);
  check(['test(\u00a0): \u2007\u0085']);
  check([], formatError);
  for (const title of [
    '',
    'invalid: 标题',
    'feat(): 标题',
    'feat(a b): 标题',
    'feat((test)): 标题',
    'feat:  标题',
    'feat: 标题\u3000',
    'feat: 😀',
    `feat: ${'字'.repeat(73)}`,
  ]) {
    check([title], formatError);
  }
  for (const control of ['\n', '\r', '\t', '\u0001', '\u007f']) {
    check([`feat: 标${control}题`], controlError);
  }
  check(['无效\n标题'], controlError);
});

function titleSteps() {
  const source = readFileSync(join(root, titleWorkflow), 'utf8');
  const workflow = Bun.YAML.parse(source);
  assert(isRecord(workflow) && isRecord(workflow.jobs));
  const { title } = workflow.jobs;
  assert(
    isRecord(title) && Array.isArray(title.steps) && title.steps.length === 3,
  );
  const [sourceStep, setup, check]: unknown[] = title.steps;
  assert(isRecord(sourceStep) && isRecord(setup));
  assert(isRecord(check) && typeof check.run === 'string');
  return { source, workflow, title, sourceStep, setup, check, run: check.run };
}

test('checks out only the Bun title script and version from the PR base commit', () => {
  const { source, workflow, title, sourceStep, setup, check, run } =
    titleSteps();
  expect(source).not.toMatch(/\bnode\b/i);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(workflow.concurrency).toEqual({
    group: 'pr-title-${{ github.ref }}',
    'cancel-in-progress': true,
  });
  expect(title.if).toBe("github.event_name == 'pull_request'");
  expect(title.permissions).toBeUndefined();
  expect(sourceStep.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
  expect(sourceStep.with).toEqual({
    ref: '${{ github.event.pull_request.base.sha }}',
    'sparse-checkout': `/.bun-version\n${script}\n`,
    'sparse-checkout-cone-mode': false,
    'persist-credentials': false,
  });
  expect(sourceStep.run).toBeUndefined();
  expect(setup.uses).toMatch(/^oven-sh\/setup-bun@[a-f0-9]{40}$/);
  expect(setup.with).toEqual({ 'bun-version-file': '.bun-version' });
  expect(setup.run).toBeUndefined();
  expect(check.uses).toBeUndefined();
  expect(check.env).toEqual({
    PR_TITLE: '${{ github.event.pull_request.title }}',
  });
  expect(run.trim()).toBe(`script=${script}\nbun "$script" "$PR_TITLE"`);
});

test('runs the isolated base title script and fails if it is missing', () => {
  const { run } = titleSteps();
  const cwd = mkdtempSync(join(tmpdir(), 'pr-title-'));
  try {
    const check = (title: string) =>
      Bun.spawnSync({
        cmd: ['bash', '-ec', run],
        cwd,
        env: { PATH: process.env.PATH, PR_TITLE: title },
      });
    expect(check('feat(test): 标题检查').exitCode).not.toBe(0);
    const file = join(cwd, script);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(root, script), file);
    for (const [title, stderr] of [
      ['feat(test): 标题检查', ''],
      ['无效标题', formatError],
      ['feat: 标\n题', controlError],
    ]) {
      const result = check(title);
      expect(result.exitCode, JSON.stringify(title)).toBe(
        stderr === '' ? 0 : 1,
      );
      expect(result.stdout.toString()).toBe('');
      expect(result.stderr.toString()).toBe(stderr);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('uses the same title check in the commit hook and contributor guide', () => {
  const hook = readFileSync(join(root, '.githooks/commit-msg'), 'utf8');
  const guide = readFileSync(join(root, 'docs/CONTRIBUTING.md'), 'utf8');
  expect(hook).not.toMatch(/\bnode\b/i);
  expect(hook.split('\n')).toContain(`exec bun ${script} "$first_line"`);
  expect(guide).toContain(`[标题检查脚本](../${script})`);
});

test('commit-msg checks only the first line and preserves Git-generated subjects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'commit-msg-'));
  try {
    const message = join(dir, 'message');
    for (const subject of [
      'feat: 合法标题',
      'Merge branch',
      'Revert change',
      'fixup! change',
      'squash! change',
      'amend! change',
      '无效标题',
    ]) {
      writeFileSync(message, `${subject}\n\n正文不属于标题\n`);
      const result = Bun.spawnSync({
        cmd: ['sh', '.githooks/commit-msg', message],
        cwd: root,
      });
      const invalid = subject === '无效标题';
      expect(result.exitCode, subject).toBe(invalid ? 1 : 0);
      expect(result.stdout.toString()).toBe('');
      expect(result.stderr.toString()).toBe(invalid ? formatError : '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('links the release guide to both Bun entry points', () => {
  const guide = readFileSync(join(root, 'docs/RELEASING.md'), 'utf8');
  expect(guide).toContain('](../.github/scripts/release-notes.ts)');
  expect(guide).toContain('](../.github/scripts/release-write.ts)');
});
