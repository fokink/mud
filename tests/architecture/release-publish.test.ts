import { expect, spyOn, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import {
  prepare,
  prepareTimeoutMs,
  publishedVersions,
  readJSON,
  waitForPublish,
} from '../../.github/scripts/release-notes.ts';

const repo = 'fokink/mud';
const target = {
  directory: 'core',
  name: '@fokink/mud-core',
  version: '0.2.0',
  tag: '@fokink/mud-core@0.2.0',
  sha: 'a'.repeat(40),
};
const run = {
  id: 42,
  event: 'push',
  path: '.github/workflows/publish.yml',
  repository: { full_name: repo },
  head_sha: target.sha,
  head_branch: target.tag,
  display_title: `Publish refs/tags/${target.tag}`,
  run_attempt: 3,
  status: 'completed',
  conclusion: 'success',
};
const publish = {
  id: 71,
  run_id: 42,
  run_attempt: 3,
  name: 'publish',
  head_sha: target.sha,
  status: 'completed',
  conclusion: 'success',
};
const runs = `actions/workflows/publish.yml/runs?event=push&head_sha=${target.sha}&per_page=100&page=1`;
const jobs = 'actions/runs/42/attempts/3/jobs?per_page=100&page=1';
const manifest = { name: target.name, version: target.version };
const packument = { name: target.name, versions: { '0.2.0': manifest } };
const registry = 'https://registry.npmjs.org/@fokink%2fmud-core';
const deadline = () => Date.now() + prepareTimeoutMs;

function fixture(...values: unknown[]) {
  const requests: string[] = [];
  const cutoffs: number[] = [];
  const waits: number[] = [];
  return {
    requests,
    cutoffs,
    waits,
    now: () => waits.reduce((total, ms) => total + ms, 0),
    async get(this: void, path: string, cutoff?: number) {
      requests.push(path);
      if (cutoff !== undefined) cutoffs.push(cutoff);
      if (values.length === 0) throw new Error(`Unexpected GET ${path}`);
      return values.shift();
    },
    async sleep(this: void, ms: number | Date) {
      if (typeof ms !== 'number') throw new Error('Expected a relative delay');
      waits.push(ms);
    },
  };
}

function runPage(...workflow_runs: unknown[]) {
  return { total_count: workflow_runs.length, workflow_runs };
}
function jobPage(...items: unknown[]) {
  return { total_count: items.length, jobs: items };
}

test('waits for the exact tag on a five-package SHA, then checks the current attempt only', async () => {
  const siblings = [
    'connector-ws',
    'connector-telnet',
    'storage-sqlite',
    'storage-postgres',
  ].map((dir, id) => {
    const tag = `@fokink/mud-${dir}@0.2.0`;
    return Object.assign({}, run, {
      id: id + 1,
      head_branch: tag,
      display_title: `Publish refs/tags/${tag}`,
    });
  });
  const api = fixture(
    runPage(),
    runPage(...siblings),
    ...['queued', 'pending', 'in_progress'].map((status) =>
      runPage(...siblings, { ...run, status, conclusion: null }),
    ),
    runPage(...siblings, run),
    jobPage(publish),
  );
  using log = spyOn(process.stderr, 'write').mockReturnValue(true);
  await waitForPublish(api.get, repo, target, deadline(), api.sleep);
  expect(log).toHaveBeenCalledWith(
    `Publish ${target.tag} ${target.sha}: https://github.com/${repo}/actions/runs/42/attempts/3 completed\n`,
  );
  expect(api.requests).toEqual([...Array(6).fill(runs), jobs]);
  expect(api.waits.map((ms) => Math.floor(ms / 1000))).toEqual([
    10, 20, 40, 60, 60,
  ]);
});

test('follows both run and current-attempt job pagination, without requiring test to rerun', async () => {
  const others = Array.from({ length: 100 }, (_, i) => ({
    ...run,
    id: i + 100,
    head_branch: `other-${i}`,
  }));
  const tasks = Array.from({ length: 100 }, (_, i) => ({
    ...publish,
    id: i + 100,
    name: `other-${i}`,
  }));
  const api = fixture(
    { total_count: 101, workflow_runs: others },
    { total_count: 101, workflow_runs: [run] },
    { total_count: 101, jobs: tasks },
    { total_count: 101, jobs: [publish] },
  );
  using log = spyOn(process.stderr, 'write');
  log.mockReturnValue(true);
  await waitForPublish(api.get, repo, target, deadline(), api.sleep);
  expect(api.requests).toEqual([
    runs,
    runs.replace(/1$/, '2'),
    jobs,
    jobs.replace(/1$/, '2'),
  ]);
  expect(api.waits).toEqual([]);
});

test('does not pick a prior success from ambiguous, incomplete or foreign runs', async () => {
  using log = spyOn(process.stderr, 'write');
  log.mockReturnValue(true);
  for (const data of [
    runPage(run, { ...run, id: 43 }),
    runPage(run, run),
    { total_count: 1, workflow_runs: [] },
    ...[
      { event: 'workflow_dispatch' },
      { path: '.github/workflows/release.yml' },
      { repository: { full_name: 'fork/mud' } },
      { head_sha: 'b'.repeat(40) },
      { display_title: 'Publish refs/heads/main' },
      { run_attempt: 0 },
    ].map((override) => runPage({ ...run, ...override })),
  ]) {
    const api = fixture(data);
    await rejects(
      waitForPublish(api.get, repo, target, deadline(), api.sleep),
      /Publish|workflow_runs/,
    );
    expect(api.requests).toEqual([runs]);
    expect(api.waits).toEqual([]);
  }
});

test.each(['failure', 'cancelled', 'timed_out', 'skipped'])(
  'a %s run fails before querying jobs or npm',
  async (conclusion) => {
    using log = spyOn(process.stderr, 'write');
    log.mockReturnValue(true);
    const api = fixture(runPage({ ...run, conclusion }));
    const npm = fixture(packument);
    await rejects(
      prepare(repo, target, api.get, npm.get, deadline()),
      new RegExp(conclusion),
    );
    expect(api.requests).toEqual([runs]);
    expect(npm.requests).toEqual([]);
  },
);

test('green workflow with missing, skipped, failed, duplicate, stale or foreign publish job is insufficient', async () => {
  using log = spyOn(process.stderr, 'write');
  log.mockReturnValue(true);
  for (const data of [
    jobPage({ ...publish, name: 'test' }),
    jobPage(publish, { ...publish, id: 72 }),
    ...[
      { conclusion: 'skipped' },
      { conclusion: 'failure' },
      { status: 'queued' },
      { run_attempt: 2 },
      { run_id: 41 },
      { head_sha: 'b'.repeat(40) },
    ].map((override) => jobPage({ ...publish, ...override })),
  ]) {
    const api = fixture(runPage(run), data);
    const npm = fixture(packument);
    await rejects(
      prepare(repo, target, api.get, npm.get, deadline()),
      /publish job/,
    );
    expect(api.requests).toEqual([runs, jobs]);
    expect(npm.requests).toEqual([]);
  }
});

test('prepare limits the Publish wait to 90 minutes', () => {
  expect(prepareTimeoutMs).toBe(5_400_000);
});

test('stops waiting before the next poll would exceed the deadline', async () => {
  const api = fixture(runPage());
  await rejects(
    waitForPublish(api.get, repo, target, Date.now() + 1000, api.sleep),
    /Timeout waiting/,
  );
  expect(api.requests).toEqual([runs]);
  expect(api.waits).toEqual([]);
});

test('accepts an already visible exact npm version without waiting', async () => {
  const npm = fixture(packument);
  expect(
    await publishedVersions(npm.get, target, deadline(), npm.sleep),
  ).toEqual(packument.versions);
  expect(npm.requests).toEqual([registry]);
  expect(npm.waits).toEqual([]);
});

const initialDelays = [2000, 4000, 8000, 16000];

test('accepts a new version visible only three minutes after Publish', async () => {
  const stale = Array.from({ length: 8 }, () => ({
    name: target.name,
    versions: { '0.1.0': { ...manifest, version: '0.1.0' } },
  }));
  const npm = fixture(undefined, ...stale, packument);
  using clock = spyOn(Date, 'now');
  clock.mockImplementation(npm.now);
  expect(
    await publishedVersions(npm.get, target, deadline(), npm.sleep),
  ).toEqual(packument.versions);
  expect(npm.waits).toEqual([...initialDelays, ...Array(5).fill(30_000)]);
  expect(npm.now()).toBe(180_000);
  expect(npm.requests).toEqual(Array(10).fill(registry));
});

test('stops before a poll at the six-minute visibility deadline', async () => {
  const npm = fixture(...Array(15).fill(undefined));
  using clock = spyOn(Date, 'now');
  clock.mockImplementation(npm.now);
  await rejects(publishedVersions(npm.get, target, deadline(), npm.sleep), {
    message: `npm version not visible: ${target.tag}`,
  });
  expect(npm.waits).toEqual([...initialDelays, ...Array(10).fill(30_000)]);
  expect(npm.now()).toBe(330_000);
  expect(npm.requests).toEqual(Array(15).fill(registry));
  expect(npm.cutoffs).toEqual(Array(15).fill(360_000));
});

test('Publish polling and registry reads share the remaining prepare budget', async () => {
  const api = fixture(runPage(), runPage(run), jobPage(publish));
  const npm = fixture(undefined, undefined);
  using log = spyOn(process.stderr, 'write');
  using clock = spyOn(Date, 'now');
  using jitter = spyOn(Math, 'random');
  using pause = spyOn(Bun, 'sleep');
  log.mockReturnValue(true);
  clock.mockImplementation(api.now);
  jitter.mockReturnValue(0);
  pause.mockImplementation(api.sleep);
  await rejects(
    prepare(repo, target, api.get, npm.get, 16_000),
    /Timeout waiting for npm version.*prepare deadline/,
  );
  expect(api.requests).toEqual([runs, runs, jobs]);
  expect(api.waits).toEqual([10_000, 2000]);
  expect(npm.requests).toEqual([registry, registry]);
  expect(npm.cutoffs).toEqual([16_000, 16_000]);
});

test('does not query npm if verifying the publish job used the last of the budget', async () => {
  const api = fixture(runPage(run), jobPage(publish));
  const npm = fixture(packument);
  using log = spyOn(process.stderr, 'write');
  log.mockReturnValue(true);
  using clock = spyOn(Date, 'now').mockReturnValue(0);
  await rejects(
    prepare(
      repo,
      target,
      (path) => {
        if (path === jobs) clock.mockReturnValue(prepareTimeoutMs);
        return api.get(path);
      },
      npm.get,
      prepareTimeoutMs,
    ),
    /Timeout waiting for npm version.*prepare deadline/,
  );
  expect(api.requests).toEqual([runs, jobs]);
  expect(npm.requests).toEqual([]);
});

test('rejects an exact version returned at the prepare deadline', async () => {
  const npm = fixture(packument);
  using clock = spyOn(Date, 'now').mockReturnValue(0);
  const get = (url: string, cutoff: number) => {
    clock.mockReturnValue(cutoff);
    return npm.get(url);
  };
  await rejects(
    publishedVersions(get, target, 1000, npm.sleep),
    /Timeout waiting for npm version.*prepare deadline/,
  );
  expect(npm.requests).toEqual([registry]);
  expect(npm.waits).toEqual([]);
});

function getRegistry(url: string, cutoff: number) {
  return readJSON(url, {}, cutoff, true);
}

test('does not retry an unexpected HTTP status or malformed registry JSON', async () => {
  using request = spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('unexpected request'),
  );
  using pause = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await rejects(publishedVersions(getRegistry, target, deadline()), /401/);
  request.mockResolvedValueOnce(new Response('{'));
  await rejects(
    publishedVersions(getRegistry, target, deadline()),
    SyntaxError,
  );
  expect(request).toHaveBeenCalledTimes(2);
  expect(pause).not.toHaveBeenCalled();
});

async function expectInventoryRejection(value: unknown, message?: RegExp) {
  const npm = fixture(value);
  const result = publishedVersions(npm.get, target, deadline(), npm.sleep);
  if (message) await rejects(result, message);
  else await rejects(result);
  expect(npm.requests).toEqual([registry]);
  expect(npm.waits).toEqual([]);
}

test('rejects an npm placeholder target immediately rather than waiting for visibility', async () => {
  const placeholder = {
    ...manifest,
    stub: true,
    description: 'Temporary package placeholder for staged publishing',
  };
  await expectInventoryRejection(
    { name: target.name, versions: { '0.2.0': placeholder } },
    /placeholder/,
  );
});

test('inconsistent staging metadata or identity cannot hide a historical version', async () => {
  const staged = {
    name: target.name,
    version: '0.0.0-stage',
    stub: true,
    description: 'Temporary package placeholder for staged publishing',
  };
  for (const override of [
    { name: 'other' },
    { version: '0.1.0' },
    { stub: 'true' },
    { stub: false },
    { description: 'ordinary release' },
    { description: null },
  ]) {
    await expectInventoryRejection({
      name: target.name,
      versions: {
        ...packument.versions,
        [staged.version]: { ...staged, ...override },
      },
    });
  }
});

test('malformed npm inventory or wrong exact manifest is not treated as eventual consistency', async () => {
  for (const value of [
    null,
    [],
    [packument],
    { ...packument, name: 'other' },
    { ...packument, versions: [] },
    { ...packument, versions: { latest: manifest } },
    { ...packument, versions: { '0.1.0': manifest } },
    ...[
      null,
      [manifest],
      { ...manifest, private: true },
      { ...manifest, name: 'other' },
      { ...manifest, version: '0.1.0' },
    ].map((item) => ({ name: target.name, versions: { '0.2.0': item } })),
  ]) {
    await expectInventoryRejection(value);
  }
});

const url = 'https://offline.invalid/fixture';

test('only 200 JSON or an explicitly permitted 404 is accepted; errors and permission denials stop', async () => {
  using request = spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('unexpected request'),
  );
  using pause = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
  for (const status of [201, 204, 401, 403, 404]) {
    request.mockResolvedValueOnce(new Response(null, { status }));
    await rejects(readJSON(url, {}, deadline()), new RegExp(String(status)));
  }
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await readJSON(url, {}, deadline(), true)).toBeUndefined();
  request.mockResolvedValueOnce(new Response('{'));
  await rejects(readJSON(url, {}, deadline()));
  expect(pause).not.toHaveBeenCalled();
});

test('HTTP retries are bounded by Retry-After, the attempt budget and the deadline', async () => {
  using request = spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(null, { status: 503 }),
  );
  using pause = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
  request
    .mockRejectedValueOnce(new Error('network'))
    .mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'Retry-After': '9' } }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  expect(await readJSON(url, {}, deadline())).toEqual({ ok: true });
  expect(pause.mock.calls).toEqual([[2000], [9000]]);
  await rejects(readJSON(url, {}, deadline()), /503/);
  expect(request).toHaveBeenCalledTimes(7);
  request.mockResolvedValueOnce(
    new Response(null, { status: 403, headers: { 'Retry-After': '120' } }),
  );
  await rejects(readJSON(url, {}, Date.now() + 5000), /403/);
  await rejects(readJSON(url, {}, Date.now() - 1), /Timed out/);
  expect(request).toHaveBeenCalledTimes(8);
  expect(pause.mock.calls).toEqual([[2000], [9000], [2000], [4000], [8000]]);
});
