import { appendFileSync } from 'node:fs';
import {
  collectChanges,
  packageHistory,
  verifyTarget,
} from './release-notes/history';
import {
  checkManifest,
  dependencyChanges,
  record,
  type Release,
} from './release-notes/package';
import {
  findPublish,
  type Get,
  publishedVersions,
  readJSON,
  waitForPublish,
} from './release-notes/publish';
import { pinnedBase, renderNotes } from './release-notes/render';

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
  registry: Get,
  deadline: number,
) {
  await waitForPublish(github, repo, target, deadline);
  const versions = await publishedVersions(registry, target);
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
    base ? checkManifest(base, versions[base.version]) : {},
    checkManifest(target, versions[target.version]),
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
  const deadline = Date.now() + 90 * 60_000;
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
    (url) => readJSON(url, {}, deadline + 2 * 60_000, true),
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
