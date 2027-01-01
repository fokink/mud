import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import {
  checkManifest,
  type Manifest,
  parseTag,
  publicFields,
  record,
  type RegistryVersions,
  type Release,
  semver,
} from './package';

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

export function verifyTarget(tag: string, sha: string): Release {
  const target = { ...parseTag(tag), sha };
  if (
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha) ||
    git('rev-parse', 'HEAD').trim() !== sha ||
    git('rev-parse', '--is-shallow-repository').trim() !== 'false'
  ) {
    throw new Error('Expected a full history at the event commit');
  }
  // Refresh both refs without force: reject a tag moved since the initial clone.
  const ref = `refs/tags/${tag}`;
  git(
    'fetch',
    '--no-tags',
    'origin',
    'refs/heads/main:refs/remotes/origin/main',
    `${ref}:${ref}`,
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
export function selectBaseline(
  target: Release,
  history: Release[],
  published: Set<string>,
  pinned?: string,
) {
  const missing = new Set(
    [...published].filter((v) => Bun.semver.order(v, target.version) < 0),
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
      Bun.semver.order(version, target.version) >= 0 ||
      (previous && Bun.semver.order(previous.version, version) >= 0)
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

export function packageHistory(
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
      (!base || Bun.semver.order(version, base.version) > 0) &&
      Bun.semver.order(version, target.version) < 0,
  );
  return { base, unpublished };
}

export interface Change {
  sha: string;
  subject: string;
  breaking: boolean;
  source: boolean;
  fields: string[];
}

export function collectChanges(target: Release, base?: Release): Change[] {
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
    const [commit, , merge] = line.split(' ');
    if (merge) throw new Error(`Unexpected merge commit: ${commit}`);
    const paths = git(
      'diff-tree',
      '--root',
      '--no-commit-id',
      '-r',
      '-z',
      '--no-renames',
      '--name-only',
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
