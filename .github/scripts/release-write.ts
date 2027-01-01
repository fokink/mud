// This is the only script checked out with write access.
// Use built-ins only; treat prepare outputs and gh responses as data.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
  GITHUB_REF: ref,
  GITHUB_REF_NAME: eventTag,
  GITHUB_SHA: sha = '',
  PACKAGE_NAME: name = '',
  PREPARED_SHA,
  BASE_TAG: base,
  NOTES_BASE64: encoded,
} = process.env;
const packages = [
  '@fokink/mud-core',
  '@fokink/mud-connector-ws',
  '@fokink/mud-connector-telnet',
  '@fokink/mud-storage-sqlite',
  '@fokink/mud-storage-postgres',
];
const semver =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*)|([0-9]*[A-Za-z-][0-9A-Za-z-]*))(\.((0|[1-9][0-9]*)|([0-9]*[A-Za-z-][0-9A-Za-z-]*)))*)?$/;
const fullSha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

function versionOf(value: string | undefined) {
  if (!value?.startsWith(`${name}@`)) throw new Error('Unexpected package');
  const version = value.slice(name.length + 1);
  if (!semver.test(version)) throw new Error('Invalid package version');
  return version;
}
if (
  !packages.includes(name) ||
  ref !== `refs/tags/${eventTag}` ||
  !fullSha.test(sha) ||
  sha !== PREPARED_SHA
) {
  throw new Error('Unexpected event or prepare outputs');
}
const tag = eventTag ?? '';
const version = versionOf(tag);
const prerelease = version.includes('-');
if (base !== 'root') versionOf(base);
if (!encoded || encoded.length > 43692 || /[^A-Za-z0-9+/=]/.test(encoded)) {
  throw new Error('Missing or invalid notes output');
}
const bytes = Buffer.from(encoded, 'base64');
const notes = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
if (
  bytes.length > 32768 ||
  bytes.toString('base64') !== encoded ||
  !notes.trim() ||
  notes.includes('\0')
) {
  throw new Error('Invalid notes encoding or size');
}

function managed(body: string | null) {
  const text = (body ?? '').replaceAll(/\r\n?/g, '\n');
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
  if (match[1] !== base || match[2] !== sha)
    throw new Error('Pinned base or SHA changed; review required');
  return match[0];
}
if (managed(notes) !== notes)
  throw new Error('Invalid generated notes marker or digest');

function gh(...args: string[]) {
  return spawnSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60000,
  });
}

const root = 'repos/{owner}/{repo}';

type GitRef = {
  ref?: string;
  sha?: string;
  object: { type: string; sha: string };
};
type Release = {
  id: number;
  tag_name: unknown;
  draft: unknown;
  prerelease: unknown;
  body: unknown;
};
type ApiResponse<T> = { data: T; headers: string };

function api(path: `git/${string}`): ApiResponse<GitRef>;
function api(path: `releases?${string}`): ApiResponse<Release[]>;
function api(
  path: `releases/tags/${string}`,
  allowMissing: true,
): ApiResponse<Release> | undefined;
function api(
  path: `releases/${string}`,
  allowMissing?: false,
  ...args: string[]
): ApiResponse<Release>;
function api(
  path: string,
  allowMissing = false,
  ...args: string[]
): ApiResponse<unknown> | undefined {
  const result = gh('api', '--include', `${root}/${path}`, ...args);
  const response =
    /^HTTP\/\S+ (\d{3})(?= |\r?\n)[^\r\n]*([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(
      result.stdout ?? '',
    );
  if (result.error || result.signal || !response)
    throw new Error(`Invalid gh response: ${path}`);
  const [, status, headers, body] = response;
  if (allowMissing && status === '404' && result.status !== 0) {
    if (typeof JSON.parse(body)?.message !== 'string')
      throw new Error('Invalid 404 response');
    return undefined;
  }
  if (result.status !== 0 || status !== '200')
    throw new Error(`gh api ${path}: HTTP ${status}, exit ${result.status}`);
  return { data: JSON.parse(body), headers };
}

function verifyRef() {
  const remote = api(
    `git/ref/tags/${tag.split('/').map(encodeURIComponent).join('/')}`,
  ).data;
  if (remote.ref !== ref) throw new Error('Remote tag mismatch');
  let object = remote.object;
  for (let depth = 0; object.type === 'tag' && depth < 5; depth++) {
    if (!fullSha.test(object.sha)) throw new Error('Invalid tag object SHA');
    const annotation = api(`git/tags/${object.sha}`).data;
    if (annotation.sha !== object.sha)
      throw new Error('Unexpected annotated tag');
    object = annotation.object;
  }
  if (object.type !== 'commit' || object.sha !== sha)
    throw new Error('Tag moved or cannot be resolved');
}

// Only stable core may be promoted. /latest alone cannot tell whether
// a higher stable core already exists when an old workflow is retried.
function latest() {
  if (name !== '@fokink/mud-core' || prerelease) return false;
  const current = version.split('.').map(BigInt);
  const seen = new Set<number>();
  for (let page = 1; ; page++) {
    const { data, headers } = api(`releases?per_page=100&page=${page}`);
    if (!Array.isArray(data) || data.length > 100)
      throw new Error('Invalid releases page');
    for (const item of data) {
      if (
        !Number.isSafeInteger(item.id) ||
        item.id <= 0 ||
        seen.has(item.id) ||
        typeof item.tag_name !== 'string' ||
        typeof item.draft !== 'boolean' ||
        typeof item.prerelease !== 'boolean'
      )
        throw new Error('Invalid release in listing');
      seen.add(item.id);
      if (
        item.draft ||
        item.prerelease ||
        !item.tag_name.startsWith(`${name}@`)
      )
        continue;
      const other = versionOf(item.tag_name);
      if (other.includes('-')) continue;
      const parts = other.split('.').map(BigInt);
      const i = parts.findIndex((n, index) => n !== current[index]);
      if (i !== -1 && parts[i] > current[i]) return false;
    }
    if (data.length < 100 && !/rel="next"/i.test(headers)) return true;
    if (data.length === 0) throw new Error('Incomplete releases listing');
  }
}

const lookup = `releases/tags/${encodeURIComponent(tag)}` as const;

function validate(
  release: Release,
): asserts release is Release & { body: string | null } {
  if (
    !Number.isSafeInteger(release.id) ||
    release.id <= 0 ||
    release.tag_name !== tag ||
    release.draft !== false ||
    release.prerelease !== prerelease ||
    (release.body !== null && typeof release.body !== 'string')
  ) {
    throw new Error(
      'Invalid Release identity, draft, prerelease or body; refusing to write',
    );
  }
}
const makeLatest = latest();
const existing = api(lookup, true);
verifyRef();
if (existing) {
  const release = existing.data;
  validate(release);
  if (
    managed(release.body) !== notes ||
    release.body?.replaceAll(/\r\n?/g, '\n') !== notes
  ) {
    process.stderr.write(
      '::warning::Unmanaged, edited or different notes; preserving existing Release text.\n',
    );
  }
  // Never PATCH body, name or assets, even if the generated digest matches.
  const updated = api(
    `releases/${release.id}`,
    false,
    '--method',
    'PATCH',
    '-f',
    `make_latest=${makeLatest}`,
  ).data;
  validate(updated);
  if (updated.id !== release.id)
    throw new Error('PATCH returned a different Release');
} else {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  try {
    const file = join(dir, 'notes.md');
    writeFileSync(file, notes, { mode: 0o600 });
    const result = gh(
      'release',
      'create',
      tag,
      '--notes-file',
      file,
      '--verify-tag',
      '--title',
      tag,
      `--latest=${makeLatest}`,
      ...(prerelease ? ['--prerelease'] : []),
    );
    if (result.status !== 0) {
      // A timeout or conflict can mean creation succeeded. Inspect once;
      // never retry creation or assume Latest was applied.
      const observed = api(lookup).data;
      validate(observed);
      if (managed(observed.body) !== notes)
        throw new Error('Conflicting GitHub Release');
      throw new Error(
        'Release appeared after failed create; rerun Release to synchronize Latest',
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
process.stdout.write(`${tag}: make_latest=${makeLatest}\n`);
