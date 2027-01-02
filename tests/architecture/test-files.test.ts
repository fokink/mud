import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const script = join(import.meta.dir, '../../scripts/test-files.ts');
const source = "import { test } from 'bun:test'; test('runs', () => {});\n";

class Repository {
  readonly temp = realpathSync(mkdtempSync(join(tmpdir(), 'test-lists-')));
  readonly cwd = join(this.temp, 'repo');
  readonly env = {
    PATH: process.env.PATH,
    HOME: this.temp,
    GIT_CONFIG_NOSYSTEM: '1',
    TMPDIR: this.temp,
  };

  [Symbol.dispose]() {
    rmSync(this.temp, { recursive: true, force: true });
  }

  git(...args: string[]) {
    return execFileSync('git', args, {
      cwd: this.cwd,
      env: this.env,
      encoding: 'utf8',
    });
  }

  init(...paths: string[]) {
    mkdirSync(this.cwd);
    this.git('init', '-q');
    for (const path of paths) {
      const file = join(this.cwd, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source);
    }
    this.git('add', '--', ...paths);
  }

  bun(...args: string[]) {
    return Bun.spawnSync([process.execPath, ...args], {
      cwd: this.cwd,
      env: this.env,
    });
  }

  generate(...paths: string[]) {
    const result = this.bun(script, ...paths);
    const message = result.stderr.toString();
    expect(result.exitCode, message).toBe(0);
    const dir = result.stdout.toString().trimEnd();
    expect(dirname(dir)).toBe(this.temp);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readdirSync(dir).toSorted()).toEqual([
      'complement.lst',
      'selected.lst',
    ]);
    const read = (name: string) => {
      const file = join(dir, name);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const lines = readFileSync(file, 'utf8').split('\n');
      expect(lines.pop()).toBe('');
      expect(message).toContain(`${file}: ${lines.length} 个文件`);
      return lines;
    };
    return {
      dir,
      message,
      selected: read('selected.lst'),
      complement: read('complement.lst'),
    };
  }

  reject(paths: string[], reason: string) {
    const before = readdirSync(this.temp).toSorted();
    const result = this.bun(script, ...paths);
    const message = result.stderr.toString();
    expect(result.exitCode).toBe(1);
    expect(message).toContain(reason);
    expect(result.stdout.toString()).toBe('');
    expect(readdirSync(this.temp).toSorted()).toEqual(before);
    return message;
  }

  rejectUnsupported(selected: string, expected: string[]) {
    const index = this.git('ls-files', '--stage');
    const status = this.git('status', '--porcelain', '-uall');
    const message = this.reject([selected], '清单无法原样表示');
    const separator = message.indexOf('：');
    const paths: unknown = JSON.parse(message.slice(separator + 1));
    assert(
      Array.isArray(paths) && paths.every((path) => typeof path === 'string'),
    );
    expect(paths.toSorted()).toStrictEqual(expected.toSorted());
    expect(this.git('ls-files', '--stage')).toBe(index);
    expect(this.git('status', '--porcelain', '-uall')).toBe(status);
    return message.slice(0, separator);
  }
}

test('partitions tracked runtime tests into sorted, directly runnable lists without changing the repository', () => {
  using repo = new Repository();
  repo.init(
    'z.test.ts',
    'nested/a test.test.ts',
    'b.test.ts',
    'c.test.ts',
    'x.typecheck.ts',
  );
  writeFileSync(join(repo.cwd, 'untracked.typecheck.ts'), '');
  const index = repo.git('ls-files', '--stage');
  const status = repo.git('status', '--porcelain', '-uall');
  const { dir, selected, complement } = repo.generate(
    'z.test.ts',
    'nested/a test.test.ts',
    './z.test.ts',
  );
  expect(selected).toEqual(['nested/a test.test.ts', 'z.test.ts']);
  expect(complement).toEqual(['b.test.ts', 'c.test.ts']);
  expect([...selected, ...complement].toSorted()).toEqual(
    repo.git('ls-files', '--', '*.test.ts').trimEnd().split('\n'),
  );
  for (const name of ['selected.lst', 'complement.lst']) {
    const result = repo.bun(
      'test',
      '--parallel',
      '--files-from',
      join(dir, name),
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stderr.toString()).toContain('2 pass');
  }
  expect(repo.git('ls-files', '--stage')).toBe(index);
  expect(repo.git('status', '--porcelain', '-uall')).toBe(status);
});

test('rescan rejects untracked tests and includes additions and staged renames in the new complement', () => {
  using repo = new Repository();
  repo.init('a.test.ts', 'old.test.ts');
  const first = repo.generate('a.test.ts');
  expect(first.complement).toEqual(['old.test.ts']);
  writeFileSync(join(repo.cwd, 'new.test.ts'), source);
  repo.reject(['a.test.ts'], '未跟踪的测试');
  repo.git('add', 'new.test.ts');
  repo.git('mv', 'old.test.ts', 'renamed.test.ts');
  repo.reject(['old.test.ts'], 'old.test.ts');
  const next = repo.generate('a.test.ts');
  expect(next.dir).not.toBe(first.dir);
  expect(next.complement).toEqual(['new.test.ts', 'renamed.test.ts']);
  expect(readFileSync(join(first.dir, 'complement.lst'), 'utf8')).toBe(
    'old.test.ts\n',
  );
});

test('rejects a missing tracked file even when it was not selected', () => {
  using repo = new Repository();
  repo.init('a.test.ts', 'missing.test.ts');
  rmSync(join(repo.cwd, 'missing.test.ts'));
  repo.reject(['a.test.ts'], '已跟踪的测试缺失');
});

test('rejects empty or invalid selections and warns instead of suggesting a run on an empty complement', () => {
  using repo = new Repository();
  repo.init('a.test.ts', 'support.ts', 'types.typecheck.ts');
  repo.reject([], '至少选择一个测试文件');
  for (const path of [
    'missing.test.ts',
    'support.ts',
    'types.typecheck.ts',
    '../a.test.ts',
    join(repo.cwd, 'a.test.ts'),
  ]) {
    repo.reject(['a.test.ts', path], '不是已跟踪的 *.test.ts 仓库相对路径');
  }
  const { complement, message } = repo.generate('a.test.ts');
  expect(complement).toEqual([]);
  expect(message).toContain('无剩余测试，请勿执行空清单');
});

test('refuses a tracked symlink pointing to a test outside the repository', () => {
  using repo = new Repository();
  repo.init('a.test.ts');
  const outside = join(repo.temp, 'outside.test.ts');
  writeFileSync(outside, source);
  symlinkSync(outside, join(repo.cwd, 'link.test.ts'));
  repo.git('add', 'link.test.ts');
  repo.reject(['link.test.ts'], '不是仓库内的普通文件');
});

test('runs a literal star in a selected path without matching other tests', () => {
  using repo = new Repository();
  const path = 'star*.test.ts';
  const other = 'star-other.test.ts';
  repo.init(path, other);
  writeFileSync(
    join(repo.cwd, other),
    "throw new Error('unexpected glob match');\n",
  );
  const { dir, selected, complement } = repo.generate(path);
  expect(selected).toEqual([path]);
  expect(complement).toEqual([other]);
  const result = repo.bun('test', '--files-from', join(dir, 'selected.lst'));
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stderr.toString()).toContain('1 pass');
});

test.each([
  ['换行', 'b\nc.test.ts', 'a.test.ts'],
  ['回车', 'b\rc.test.ts', 'a.test.ts'],
  ['?', 'a.test.ts?copy.test.ts', 'a.test.ts'],
  ['反斜杠', 'src\\copy.test.ts', 'src/copy.test.ts'],
])('rejects paths containing %s in either list', (reason, path, other) => {
  using repo = new Repository();
  repo.init(other, path);
  for (const selected of [path, other]) {
    expect(repo.rejectUnsupported(selected, [path])).toContain(reason);
  }
});

test('reports all unsupported paths before accessing the output directory', () => {
  using repo = new Repository();
  const paths = [
    ' leading.test.ts',
    'b\rc.test.ts',
    'a.test.ts?copy.test.ts',
    'src\\copy.test.ts',
  ];
  repo.init(...paths, 'valid.test.ts');
  // 若先准备输出目录，缺失的 TMPDIR 会让路径诊断变成 ENOENT。
  repo.env.TMPDIR = join(repo.temp, 'missing');
  repo.rejectUnsupported('a.test.ts?copy.test.ts', paths);
});

test('refuses to write inside the worktree even when TMPDIR is a symlink', () => {
  using repo = new Repository();
  repo.init('a.test.ts');
  repo.env.TMPDIR = join(repo.temp, 'output');
  symlinkSync(repo.cwd, repo.env.TMPDIR);
  repo.reject(['a.test.ts'], '请将 TMPDIR 设到仓库外');
  expect(repo.git('ls-files', '--others')).toBe('');
});
