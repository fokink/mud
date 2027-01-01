const title = process.argv[2] ?? '';
const types = 'feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert';

// 沿用 Linux sh 的 ASCII 控制字符和 UTF-8 grep 的空白集合；后者不含不换行空格和 BOM。
const space = String.raw`[\s--[\u00a0\u2007\u202f\ufeff]]`;
const scope = String.raw`(\([^\(\)${space}]+\))?`;
const subject = `[^${space}].{0,70}[^${space}]`;
const pattern = new RegExp(`^(${types})${scope}!?: ${subject}$`, 'sv');

if (/[\p{ASCII}&&\p{Control}]/v.test(title)) {
  process.stderr.write('标题必须是单行文本，不能包含控制字符\n');
  process.exitCode = 1;
} else if (!pattern.test(title)) {
  process.stderr.write(
    '标题格式：<type>(<scope>): <主题>，scope 可省略，主题为 2 至 72 个字符\n' +
      `type：${types}\n`,
  );
  process.exitCode = 1;
}
