import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

function testFiles(mode: '--cached' | '--others') {
  const paths = execFileSync('git', [
    'ls-files',
    '-z',
    mode,
    '--',
    '*.test.ts',
  ]);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(paths)
    .split('\0')
    .filter(Boolean);
}

function partition(root: string, args: string[]) {
  if (args.length === 0) {
    throw new Error(
      '请至少选择一个测试文件：bun scripts/test-files.ts <路径> ...',
    );
  }
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  });
  if (top !== `${root}\n`) throw new Error('请在 Git 仓库根目录运行');

  const untracked = testFiles('--others');
  if (untracked.length > 0) {
    throw new Error(
      `存在未跟踪的测试，请先 git add 或移走：${JSON.stringify(untracked)}`,
    );
  }
  const complement = new Set(testFiles('--cached'));
  // Bun 按行读取并去掉行首空白；解析路径时还可能忽略 ? 后缀或把反斜杠当作目录分隔符。
  const unsupported = [...complement].filter((path) =>
    /^\s|[\r\n?\\]/.test(path),
  );
  if (unsupported.length > 0) {
    throw new Error(
      `清单无法原样表示测试路径（以空白开头或含回车、换行、?、反斜杠）：${JSON.stringify(unsupported)}`,
    );
  }
  for (const path of complement) {
    if (
      !lstatSync(path, { throwIfNoEntry: false })?.isFile() ||
      realpathSync(path) !== join(root, path)
    ) {
      throw new Error(`已跟踪的测试缺失或不是仓库内的普通文件：${path}`);
    }
  }

  // 每个去重后的选择必须恰好从跟踪集合移走一次，剩下的就是互斥补集。
  const selected = new Set(args.map((path) => path.replace(/^\.\//, '')));
  for (const path of selected) {
    if (!complement.delete(path)) {
      throw new Error(
        `不是已跟踪的 *.test.ts 仓库相对路径：${JSON.stringify(path)}`,
      );
    }
  }
  return { selected, complement };
}

function main() {
  const root = realpathSync('.');
  const lists = partition(root, process.argv.slice(2));
  const temp = realpathSync(tmpdir());
  if (temp === root || temp.startsWith(root + sep)) {
    throw new Error('请将 TMPDIR 设到仓库外');
  }
  const dir = mkdtempSync(join(temp, 'test-files-'));
  try {
    for (const [name, paths] of Object.entries(lists)) {
      const file = join(dir, `${name}.lst`);
      const lines = [...paths].toSorted().join('\n');
      writeFileSync(file, lines ? `${lines}\n` : '', { mode: 0o600 });
      const hint = paths.size === 0 ? '，无剩余测试，请勿执行空清单' : '';
      process.stderr.write(`${file}: ${paths.size} 个文件${hint}\n`);
    }
    process.stdout.write(`${dir}\n`);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
