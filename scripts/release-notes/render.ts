import { createHash } from 'node:crypto';
import type { Change } from './history';
import type { dependencyChanges, Release } from './package';

export const notesLimit = 32 * 1024;
const sections = [
  '破坏性变更',
  '新增功能',
  '修复与性能',
  '其他源码',
  '消费者契约',
  '文档与包元数据',
  '直接依赖',
];
const contracts = new Set([
  'engines',
  'exports',
  'main',
  'files',
  'type',
  'types',
  'bin',
  'module',
  'imports',
  'os',
  'cpu',
]);

function category(change: Change) {
  if (change.breaking) return 0;
  if (!change.source)
    return change.fields.some((key) => contracts.has(key)) ? 4 : 5;
  if (/^feat(?:\([^)]*\))?:/.test(change.subject)) return 1;
  if (/^(fix|perf)(?:\([^)]*\))?:/.test(change.subject)) return 2;
  return 3;
}

function plain(text: string) {
  return text.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
}

function escapeTitle(text: string) {
  const sanitized = plain(text).replaceAll(
    /[\w.+-]{1,64}@[\w.-]+\.[a-z]{2,}/gi,
    '[邮箱已省略]',
  );
  return sanitized.replaceAll(
    /[&<>@\\`*_[\]|!#~$]/g,
    (c) => `&#${c.charCodeAt(0)};`,
  );
}

// Code spans also keep scoped package names from becoming mentions.
function code(value: string) {
  return `\`${plain(value).replaceAll('`', '｀')}\``;
}

function ref(tag: string) {
  return tag.split('/').map(encodeURIComponent).join('/');
}

function skipped(count: number) {
  return `\n\n因正文长度限制，省略 ${count} 项，详见下方链接。`;
}

export function pinnedBase(body: string, target: Release) {
  const text = body.replaceAll(/\r\n?/g, '\n');
  if (
    text.split('<!-- package-notes:').length !== 2 ||
    text.split('<!-- /package-notes -->').length !== 2
  )
    return undefined;
  const match =
    /<!-- package-notes:v1 base=(\S+) sha=(\S+) digest=([a-f0-9]{64}) -->\n([\s\S]+?)\n<!-- \/package-notes -->/.exec(
      text,
    );
  if (
    !match ||
    createHash('sha256').update(match[4]).digest('hex') !== match[3]
  )
    return undefined;
  if (match[2] !== target.sha)
    throw new Error('Existing notes refer to a different commit');
  return match[1];
}

export function renderNotes(
  repo: string,
  target: Release,
  base: Release | undefined,
  changes: Change[],
  dependencies: ReturnType<typeof dependencyChanges>,
) {
  const url = `https://github.com/${repo}`;
  const link = base
    ? `[仓库完整差异（含其他包）](${url}/compare/${ref(base.tag)}...${ref(target.tag)})`
    : `[本包源码树](${url}/tree/${ref(target.tag)}/packages/${target.directory})`;
  const lines = sections.map(() => new Array<string>());
  const seen = new Set<string>();
  for (const change of changes) {
    const { subject, sha, fields } = change;
    const pr = /\s+\(#([1-9]\d*)\)$/.exec(subject);
    const id = pr ? `pull/${pr[1]}` : `commit/${sha}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const title = escapeTitle(subject.slice(0, pr?.index).trim());
    const label = pr ? `#${pr[1]}` : sha.slice(0, 7);
    const metadata =
      fields.length > 0 ? `（${fields.map(code).join('、')}）` : '';
    lines[category(change)].push(
      `- ${title}${metadata} [${label}](${url}/${id})`,
    );
  }
  for (const { label, name, from, to } of dependencies) {
    const delta =
      from === undefined
        ? `新增 ${code(to ?? '')}`
        : to === undefined
          ? `删除 ${code(from)}`
          : `${code(from)} → ${code(to)}`;
    lines[6].push(`- ${label} ${code(name)}：${delta}`);
  }
  let summary: string;
  if (changes.length === 0) {
    summary =
      dependencies.length === 0
        ? '本包仅更新版本，未检测到发布源码、公开元数据或直接依赖范围变化。'
        : '仅依赖范围调整。';
  } else if (changes.some(({ source }) => source)) {
    summary = '以下为本包变更历史，可能包含部分回退。';
  } else {
    summary = '本包 `src/` 无变化。';
  }
  if (dependencies.length > 0)
    summary += ' 依赖声明变化不代表实际安装版本变化。';
  const marker = `<!-- package-notes:v1 base=${base?.tag ?? 'root'} sha=${target.sha} digest=`;
  const end = '<!-- /package-notes -->';
  const total = lines.reduce((sum, group) => sum + group.length, 0);
  // Reserve the marker, footer, and worst-case omission count before adding
  // whole entries. Never split a UTF-8 character, Markdown link or digest.
  let budget =
    notesLimit -
    Buffer.byteLength(
      `${marker}${'0'.repeat(64)} -->\n${summary}${skipped(total)}\n\n${link}\n${end}`,
    );
  let body = summary;
  let omitted = 0;
  for (const [index, group] of lines.entries()) {
    let heading = `\n\n## ${sections[index]}\n`;
    for (const line of group) {
      const entry = `${heading}\n${line}`;
      const length = Buffer.byteLength(entry);
      if (length > budget) {
        omitted++;
        continue;
      }
      body += entry;
      budget -= length;
      heading = '';
    }
  }
  if (omitted > 0) body += skipped(omitted);
  body += `\n\n${link}`;
  const digest = createHash('sha256').update(body).digest('hex');
  const notes = `${marker}${digest} -->\n${body}\n${end}`;
  if (Buffer.byteLength(notes) > notesLimit)
    throw new Error('Notes exceed size budget');
  return notes;
}
