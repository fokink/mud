import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

// Package tags, manifest validation and dependency changes

export const packageDirectories: ReadonlyMap<string, string> = new Map([
  ['@fokink/mud-core', 'core'],
  ['@fokink/mud-connector-ws', 'connector-ws'],
  ['@fokink/mud-connector-telnet', 'connector-telnet'],
  ['@fokink/mud-storage-sqlite', 'storage-sqlite'],
  ['@fokink/mud-storage-postgres', 'storage-postgres'],
]);

// Match Publish, not the looser syntax accepted by semver range parsers.
// Split each nonnumeric identifier at its first letter or hyphen so repeated
// identifiers have only one possible match, even when the version is invalid.
export const semver =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*)|([0-9]*[A-Za-z-][0-9A-Za-z-]*))(\.((0|[1-9][0-9]*)|([0-9]*[A-Za-z-][0-9A-Za-z-]*)))*)?$/;

function identifiers(version: string) {
  // Build metadata has no precedence; only the first hyphen is a separator.
  return version.split('+', 1)[0].replace('-', '.').split('.');
}

// Bun.semver.order limits the size of numeric identifiers, but the tag and
// registry rules accept arbitrarily many digits. Compare validated strings.
export function compareVersions(left: string, right: string) {
  const a = identifiers(left);
  const b = identifiers(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    // No leading zeroes: compare digit counts first to avoid precision loss.
    if (xNumeric && x.length !== y.length) return x.length < y.length ? -1 : 1;
    return x < y ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  // A stable version wins; otherwise the longer prerelease wins.
  if (a.length === 3) return 1;
  if (b.length === 3) return -1;
  return a.length < b.length ? -1 : 1;
}

export function parseTag(tag: string) {
  const separator = tag.lastIndexOf('@');
  const name = tag.slice(0, separator);
  const version = tag.slice(separator + 1);
  const directory = packageDirectories.get(name);
  if (!directory || !semver.test(version))
    throw new Error('Invalid public package tag');
  return { tag, name, version, directory };
}

type Release = ReturnType<typeof parseTag> & { sha: string };
type Manifest = Record<string, unknown>;

function isRecord(value: unknown): value is Manifest {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function record(value: unknown, label: string): Manifest {
  if (!isRecord(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function checkManifest(
  release: Pick<Release, 'name' | 'version' | 'tag'>,
  value: unknown,
): Manifest {
  const manifest = record(value, release.tag);
  if (
    manifest.name !== release.name ||
    manifest.version !== release.version ||
    (manifest.private !== undefined && manifest.private !== false)
  ) {
    throw new Error(`Expected a public manifest matching ${release.tag}`);
  }
  return manifest;
}

const stagedDescription = 'Temporary package placeholder for staged publishing';

// A version like 0.0.0-stage can also be a real prerelease. Require both npm
// signals to agree before omitting a version from the ancestor checks.
function isPlaceholder({ stub, description }: Manifest, tag: string) {
  if (stub === true && description === stagedDescription) return true;
  if (
    (stub !== undefined && stub !== false) ||
    description === stagedDescription ||
    (description !== undefined && typeof description !== 'string')
  ) {
    throw new Error(`Invalid npm placeholder metadata for ${tag}`);
  }
  return false;
}

type RegistryVersions = Record<string, Manifest>;

// One registry document supplies both the version inventory and the exact
// published manifests. Do not resolve dist-tags or use workspace ranges.
function registryVersions(target: Release, value: unknown): RegistryVersions {
  const packument = record(value, 'npm package');
  const { name } = target;
  if (packument.name !== name) throw new Error('Unexpected npm package');
  const versions = record(packument.versions, 'npm versions');
  const published: RegistryVersions = {};
  for (const [version, entry] of Object.entries(versions)) {
    if (!semver.test(version))
      throw new Error('Unsupported npm version in package history');
    const tag = `${name}@${version}`;
    const manifest = checkManifest({ name, version, tag }, entry);
    if (isPlaceholder(manifest, tag)) {
      if (version === target.version)
        throw new Error(`Refusing npm placeholder target: ${tag}`);
      continue;
    }
    published[version] = manifest;
  }
  return published;
}

const dependencyLabels = {
  dependencies: '运行依赖',
  optionalDependencies: '可选依赖',
  peerDependencies: '对等依赖',
  peerDependenciesMeta: '对等依赖元数据',
};

function keys(before: Manifest, after: Manifest) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => !isDeepStrictEqual(before[key], after[key]))
    .toSorted();
}

function publicFields(before: Manifest, after: Manifest): string[] {
  return keys(before, after).filter((key) => {
    if (
      key === 'version' ||
      key === 'devDependencies' ||
      Object.hasOwn(dependencyLabels, key)
    )
      return false;
    if (key !== 'scripts') return true;
    return keys(
      record(before.scripts ?? {}, 'scripts'),
      record(after.scripts ?? {}, 'scripts'),
    ).some((name) => !/^(?:pre|post)?test(?::|$)/.test(name));
  });
}

function manifestDependencies(manifest: Manifest, field: string) {
  const entries = new Map<string, string>();
  if (!Object.hasOwn(manifest, field)) return entries;
  for (const [name, value] of Object.entries(record(manifest[field], field))) {
    if (!name.trim()) throw new Error(`Empty npm dependency name in ${field}`);
    if (field === 'peerDependenciesMeta') {
      const meta = record(value, field);
      entries.set(name, JSON.stringify(meta, Object.keys(meta).toSorted()));
    } else {
      if (
        typeof value !== 'string' ||
        !value.trim() ||
        value.startsWith('workspace:')
      ) {
        throw new Error(`Invalid published npm range in ${field}`);
      }
      entries.set(name, value);
    }
  }
  return entries;
}

function dependencyChanges(before: Manifest, after: Manifest) {
  return Object.entries(dependencyLabels).flatMap(([field, label]) => {
    const previous = manifestDependencies(before, field);
    const current = manifestDependencies(after, field);
    return [...new Set([...previous.keys(), ...current.keys()])]
      .toSorted()
      .filter((name) => previous.get(name) !== current.get(name))
      .map((name) => ({
        label,
        name,
        from: previous.get(name),
        to: current.get(name),
      }));
  });
}

// Git history and first-parent baselines

function git(...args: string[]) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

function manifestAt(directory: string, sha: string) {
  const path = `packages/${directory}/package.json`;
  return record(JSON.parse(git('show', `${sha}:${path}`)), path);
}

function resolveTag(tag: string) {
  return git('rev-parse', '--verify', `refs/tags/${tag}^{commit}`).trim();
}

function verifyTarget(tag: string, sha: string): Release {
  const target = { ...parseTag(tag), sha };
  if (
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha) ||
    git('rev-parse', 'HEAD').trim() !== sha ||
    git('rev-parse', '--is-shallow-repository').trim() !== 'false'
  ) {
    throw new Error('Expected a full history at the event commit');
  }
  // Refresh both refs without force: reject a tag moved since the initial clone.
  const tagRef = `refs/tags/${tag}`;
  git(
    'fetch',
    '--no-tags',
    'origin',
    'refs/heads/main:refs/remotes/origin/main',
    `${tagRef}:${tagRef}`,
  );
  if (resolveTag(tag) !== sha)
    throw new Error('Tag does not resolve to the event commit');
  git('merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main');
  const manifest = checkManifest(target, manifestAt(target.directory, sha));
  checkInputs(target, manifest);
  return target;
}

// The packages ship src directly. Flag changes to the packaging model rather
// than guessing that every shared file affects every package.
function checkInputs({ directory, sha }: Release, manifest: Manifest) {
  const root = `packages/${directory}`;
  const inputs = git(
    'ls-tree',
    '--name-only',
    sha,
    '--',
    `${root}/LICENSE`,
    `${root}/.npmignore`,
  );
  if (
    inputs.trim() !== `${root}/LICENSE` ||
    !isDeepStrictEqual(manifest.files, ['src']) ||
    !isDeepStrictEqual(manifest.exports, { '.': './src/index.ts' }) ||
    manifest.main !== './src/index.ts' ||
    manifest.bin !== undefined ||
    (manifest.scripts !== undefined &&
      Object.keys(record(manifest.scripts, 'scripts')).some((key) =>
        /^(?:prepack|postpack|prepare)$/.test(key),
      ))
  ) {
    process.stderr.write(
      '::warning::Review package inputs outside the supported src, README and package LICENSE mapping.\n',
    );
  }
}

// `history` is in first-parent order, oldest first. A published lower version
// missing from that line cannot be treated as a first release or skipped.
function selectBaseline(
  target: Release,
  history: Release[],
  published: Set<string>,
  pinned?: string,
) {
  const missing = new Set(
    [...published].filter((v) => compareVersions(v, target.version) < 0),
  );
  const seen = new Set([target.sha]);
  let previous: Release | undefined;
  let base: Release | undefined;
  for (const candidate of history) {
    if (candidate.tag === target.tag) continue;
    const { sha, version } = candidate;
    if (seen.has(sha) || candidate.name !== target.name)
      throw new Error(`Conflicting tag ${candidate.tag}`);
    seen.add(sha);
    if (!published.has(version)) continue;
    if (
      compareVersions(version, target.version) >= 0 ||
      (previous && compareVersions(previous.version, version) >= 0)
    ) {
      throw new Error(`Non-monotonic package history at ${candidate.tag}`);
    }
    previous = candidate;
    missing.delete(version);
    // Stable releases include every RC since the last stable. An RC is
    // incremental only within its own X.Y.Z series.
    if (pinned !== undefined && candidate.tag !== pinned) continue;
    if (
      !version.includes('-') ||
      (target.version.includes('-') &&
        version.split('-')[0] === target.version.split('-')[0])
    )
      base = candidate;
  }
  if (missing.size > 0)
    throw new Error(
      `Missing ancestor tag for npm versions: ${[...missing].join(', ')}`,
    );
  if (pinned !== undefined && (base?.tag ?? 'root') !== pinned) {
    throw new Error(
      'Pinned baseline is not a published ancestor of this release',
    );
  }
  return base;
}

function packageHistory(
  target: Release,
  versions: RegistryVersions,
  pinned?: string,
) {
  const order = new Map(
    git('rev-list', '--reverse', '--first-parent', target.sha)
      .trim()
      .split('\n')
      .map((sha, index) => [sha, index]),
  );
  const tags = git('tag', '--merged', target.sha, '--list', `${target.name}@*`)
    .trim()
    .split('\n')
    .filter((tag) => semver.test(tag.slice(target.name.length + 1)));
  const history = tags
    .map((tag) => {
      const release = { ...parseTag(tag), sha: resolveTag(tag) };
      const position = order.get(release.sha);
      if (position === undefined)
        throw new Error(`Tag outside first-parent history: ${tag}`);
      if (Object.hasOwn(versions, release.version)) {
        checkManifest(release, manifestAt(release.directory, release.sha));
      }
      return Object.assign(release, { position });
    })
    .toSorted((a, b) => a.position - b.position);
  const published = new Set(Object.keys(versions));
  const base = selectBaseline(target, history, published, pinned);
  // Older failed runs can expire. Only unresolved versions in this release's
  // range matter, using the pinned baseline on a managed rerun.
  const unpublished = history.filter(
    ({ version }) =>
      !published.has(version) &&
      (!base || compareVersions(version, base.version) > 0) &&
      compareVersions(version, target.version) < 0,
  );
  return { base, unpublished };
}

interface Change {
  sha: string;
  subject: string;
  breaking: boolean;
  source: boolean;
  fields: string[];
}

function collectChanges(target: Release, base?: Release): Change[] {
  const { directory, sha } = target;
  const root = `packages/${directory}/`;
  const manifest = `${root}package.json`;
  const range = base ? `${base.sha}..${sha}` : sha;
  const commits = git(
    'rev-list',
    '--reverse',
    '--first-parent',
    '--parents',
    range,
  )
    .trim()
    .split('\n');
  const net = new Set(
    (base
      ? git(
          'diff',
          '--name-only',
          '-z',
          '--no-renames',
          base.sha,
          sha,
          '--',
          root,
        )
      : git('ls-tree', '-r', '--name-only', '-z', sha, '--', root)
    ).split('\0'),
  );
  let previous: Manifest = base ? manifestAt(directory, base.sha) : {};
  const netFields = new Set(publicFields(previous, manifestAt(directory, sha)));
  const changes: Change[] = [];
  for (const line of commits) {
    const [commit, firstParent] = line.split(' ');
    // Attribute a merge's net effect to the merge, not to each side commit.
    const paths = git(
      'diff-tree',
      '--root',
      '--no-commit-id',
      '-r',
      '-z',
      '--no-renames',
      '--name-only',
      ...(firstParent ? [firstParent] : []),
      commit,
      '--',
      root,
    )
      .split('\0')
      .filter((path) => net.has(path));
    const source = paths.some((path) => path.startsWith(`${root}src/`));
    const docs = paths.some((path) =>
      /^(?:README|LICENSE)(?:\..+)?$/i.test(path.slice(root.length)),
    );
    let fields: string[] = [];
    if (paths.includes(manifest)) {
      const current = manifestAt(directory, commit);
      fields = publicFields(previous, current).filter((field) =>
        netFields.has(field),
      );
      previous = current;
    }
    if (!source && !docs && fields.length === 0) continue;
    const [subject, body] = git(
      'show',
      '-s',
      '--format=%s%x00%b',
      commit,
    ).split('\0');
    const breaking =
      /^\w+(?:\([^)]*\))?!:/.test(subject) ||
      /^BREAKING[ -]CHANGE:/m.test(body);
    changes.push({ sha: commit, subject, breaking, source, fields });
  }
  return changes;
}

// Publish workflow and npm registry checks

type Get = (path: string) => Promise<unknown>;
type RegistryGet = (url: string, deadline: number) => Promise<unknown>;
type Sleep = (milliseconds: number) => Promise<void>;

function retryAfter(response: Response) {
  const after = response.headers.get('retry-after');
  if (after)
    return /^\d+$/.test(after)
      ? Number(after) * 1000
      : Date.parse(after) - Date.now();
  if (response.headers.get('x-ratelimit-remaining') === '0') {
    return (
      Number(response.headers.get('x-ratelimit-reset')) * 1000 - Date.now()
    );
  }
  return 0;
}

// Retry only transient transport/server failures, never malformed JSON or
// unexpected success codes. A long Retry-After must not silently extend the job.
export async function readJSON(
  url: string,
  headers: Record<string, string>,
  deadline: number,
  allowMissing = false,
  attempt = 0,
): Promise<unknown> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`Timed out reading ${url}`);
  const response = await fetch(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(Math.min(30_000, remaining)),
  }).catch(() => undefined);
  if (response?.status === 200) return response.json();
  if (allowMissing && response?.status === 404) return undefined;
  const retry = response ? retryAfter(response) : 0;
  if (
    attempt < 3 &&
    (!response ||
      response.status === 429 ||
      response.status >= 500 ||
      (response.status === 403 && retry > 0))
  ) {
    const delay = Math.max(2000 * 2 ** attempt, retry);
    if (Number.isFinite(delay) && Date.now() + delay < deadline) {
      await Bun.sleep(delay);
      return readJSON(url, headers, deadline, allowMissing, attempt + 1);
    }
  }
  throw new Error(`GET ${url} failed: ${response?.status ?? 'network error'}`);
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

async function allPages(
  get: Get,
  path: string,
  key: 'workflow_runs' | 'jobs',
  page = 1,
  rows: Manifest[] = [],
  count?: number,
): Promise<Manifest[]> {
  const join = path.includes('?') ? '&' : '?';
  const data = record(
    await get(`${path}${join}per_page=100&page=${page}`),
    key,
  );
  const total = data.total_count;
  const items = data[key];
  // A filtered workflow-runs search cannot return more than 1,000 results.
  if (
    (total !== 0 && !positiveId(total)) ||
    total > 1000 ||
    (count !== undefined && count !== total) ||
    !Array.isArray(items) ||
    items.length > 100 ||
    rows.length + items.length > total
  ) {
    throw new Error(`Invalid or incomplete ${key} page`);
  }
  for (const item of items) {
    const row = record(item, key);
    if (!positiveId(row.id) || rows.some(({ id }) => id === row.id))
      throw new Error(`Invalid or duplicate ${key} ID`);
    rows.push(row);
  }
  if (rows.length === total) return rows;
  if (items.length === 0) throw new Error(`Missing ${key} page`);
  return allPages(get, path, key, page + 1, rows, total);
}

async function findPublish(get: Get, repo: string, target: Release) {
  const runs = await allPages(
    get,
    `actions/workflows/publish.yml/runs?event=push&head_sha=${target.sha}`,
    'workflow_runs',
  );
  const matches = runs.filter((run) => {
    if (
      run.event !== 'push' ||
      run.path !== '.github/workflows/publish.yml' ||
      record(run.repository, 'repository').full_name !== repo ||
      run.head_sha !== target.sha ||
      typeof run.head_branch !== 'string' ||
      !run.head_branch
    ) {
      throw new Error('Unexpected Publish run identity');
    }
    return run.head_branch === target.tag;
  });
  if (matches.length > 1)
    throw new Error(`Ambiguous Publish runs for ${target.tag}`);
  const run = matches.at(0);
  if (!run) return undefined;
  const { id, run_attempt: attempt, status, conclusion } = run;
  if (
    !positiveId(id) ||
    !positiveId(attempt) ||
    typeof status !== 'string' ||
    (status === 'completed'
      ? typeof conclusion !== 'string' || !conclusion
      : !['queued', 'pending', 'in_progress', 'waiting', 'requested'].includes(
          status,
        ) || conclusion !== null)
  ) {
    throw new Error(`Invalid Publish state for ${target.tag}`);
  }
  return { id, attempt, status, conclusion, title: run.display_title };
}

export async function waitForPublish(
  get: Get,
  repo: string,
  target: Release,
  deadline: number,
  sleep: Sleep = Bun.sleep,
  seconds = 10,
): Promise<void> {
  const run = await findPublish(get, repo, target);
  if (run) {
    const url = `https://github.com/${repo}/actions/runs/${run.id}/attempts/${run.attempt}`;
    process.stderr.write(
      `Publish ${target.tag} ${target.sha}: ${url} ${run.status}\n`,
    );
    if (run.title !== `Publish refs/tags/${target.tag}`)
      throw new Error('Unexpected Publish run-name');
    if (run.status === 'completed') {
      if (run.conclusion !== 'success')
        throw new Error(`Publish ${url}: ${String(run.conclusion)}`);
      const jobs = await allPages(
        get,
        `actions/runs/${run.id}/attempts/${run.attempt}/jobs`,
        'jobs',
      );
      const publishes = jobs.filter((job) => job.name === 'publish');
      const job = publishes[0];
      if (
        publishes.length !== 1 ||
        job.run_id !== run.id ||
        job.head_sha !== target.sha ||
        (job.run_attempt !== undefined && job.run_attempt !== run.attempt) ||
        job.status !== 'completed' ||
        job.conclusion !== 'success'
      ) {
        throw new Error(`Missing or unsuccessful publish job: ${url}`);
      }
      return;
    }
  }
  const delay = seconds * 1000 + Math.floor(Math.random() * 1000);
  if (Date.now() + delay >= deadline)
    throw new Error(`Timeout waiting for Publish ${target.tag}`);
  await sleep(delay);
  return waitForPublish(
    get,
    repo,
    target,
    deadline,
    sleep,
    Math.min(60, seconds * 2),
  );
}

const npmVisibilityTimeoutMs = 6 * 60_000;

export function publishedVersions(
  get: RegistryGet,
  target: Release,
  prepareDeadline: number,
  sleep: Sleep = Bun.sleep,
): Promise<RegistryVersions> {
  const url = `https://registry.npmjs.org/${target.name.replaceAll('/', '%2f')}`;
  // HTTP retries and visibility polls share one window, starting after Publish.
  const deadline = Math.min(
    prepareDeadline,
    Date.now() + npmVisibilityTimeoutMs,
  );
  function checkBudget(delay = 0) {
    if (Date.now() + delay < deadline) return;
    if (deadline === prepareDeadline)
      throw new Error(
        `Timeout waiting for npm version: ${target.tag} (prepare deadline)`,
      );
    throw new Error(`npm version not visible: ${target.tag}`);
  }

  async function poll(delay: number): Promise<RegistryVersions> {
    checkBudget();
    const value = await get(url, deadline);
    if (value !== undefined) {
      const versions = registryVersions(target, value);
      if (Object.hasOwn(versions, target.version)) {
        checkBudget();
        return versions;
      }
    }
    // Only a 404 or a valid but stale packument reaches this point.
    checkBudget(delay);
    await sleep(delay);
    return poll(Math.min(30_000, delay * 2));
  }
  return poll(2000);
}

// Managed Release notes and Markdown rendering

const notesLimit = 32 * 1024;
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

function pinnedBase(body: string, target: Release) {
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
  const lines: string[][] = sections.map(() => []);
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

// Release preparation and CLI

export const prepareTimeoutMs = 90 * 60_000;

// Unpublished attempts are not baselines. Only a confirmed terminal failure
// can be crossed; absent, pending or successful-but-invisible runs need review.
async function checkUnpublished(get: Get, repo: string, candidates: Release[]) {
  for (const candidate of candidates) {
    // eslint-disable-next-line no-await-in-loop -- avoid bursting the shared Actions API quota
    const run = await findPublish(get, repo, candidate);
    if (
      run?.status !== 'completed' ||
      ![
        'failure',
        'cancelled',
        'skipped',
        'timed_out',
        'startup_failure',
      ].includes(String(run.conclusion))
    ) {
      throw new Error(`Unresolved earlier publication: ${candidate.tag}`);
    }
  }
}

export async function prepare(
  repo: string,
  target: Release,
  github: Get,
  registry: RegistryGet,
  deadline: number,
) {
  await waitForPublish(github, repo, target, deadline);
  const versions = await publishedVersions(registry, target, deadline);
  // A delayed earlier publication must not silently move a rerun's baseline.
  const existing = await github(
    `releases/tags/${encodeURIComponent(target.tag)}`,
  );
  let pinned: string | undefined;
  if (existing !== undefined) {
    const { tag_name, body } = record(existing, 'Release');
    if (tag_name !== target.tag || (body !== null && typeof body !== 'string'))
      throw new Error('Invalid existing Release');
    pinned = pinnedBase(body ?? '', target);
  }
  const { base, unpublished } = packageHistory(target, versions, pinned);
  await checkUnpublished(github, repo, unpublished);
  const changes = collectChanges(target, base);
  const dependencies = dependencyChanges(
    base ? versions[base.version] : {},
    versions[target.version],
  );
  const notes = renderNotes(repo, target, base, changes, dependencies);
  return {
    package: target.name,
    sha: target.sha,
    base: base?.tag ?? 'root',
    notes: Buffer.from(notes).toString('base64'),
  };
}

function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error(`Missing ${key}`);
  return value;
}

if (import.meta.main) {
  const repo = required('GITHUB_REPOSITORY');
  const tag = required('GITHUB_REF_NAME');
  const sha = required('GITHUB_SHA');
  const output = required('GITHUB_OUTPUT');
  const token = required('GH_TOKEN');
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
    required('GITHUB_REF') !== `refs/tags/${tag}`
  ) {
    throw new Error('Expected a repository tag push');
  }
  const target = verifyTarget(tag, sha);
  process.stderr.write(`Preparing ${tag} at ${sha}\n`);
  const deadline = Date.now() + prepareTimeoutMs;
  const result = await prepare(
    repo,
    target,
    (path) =>
      readJSON(
        `https://api.github.com/repos/${repo}/${path}`,
        { Authorization: `Bearer ${token}` },
        deadline,
        path.startsWith('releases/tags/'),
      ),
    (url, cutoff) => readJSON(url, {}, cutoff, true),
    deadline,
  );
  process.stderr.write(`Base: ${result.base}\n`);
  appendFileSync(
    output,
    Object.entries(result)
      .map(([name, value]) => `${name}=${value}\n`)
      .join(''),
  );
}
