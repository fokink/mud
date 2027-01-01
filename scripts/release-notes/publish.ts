import {
  checkManifest,
  type Manifest,
  record,
  registryVersions,
  type Release,
} from './package';

export type Get = (path: string) => Promise<unknown>;
export type Sleep = (milliseconds: number) => Promise<void>;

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

export async function findPublish(get: Get, repo: string, target: Release) {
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

export async function publishedVersions(
  get: Get,
  target: Release,
  sleep: Sleep = Bun.sleep,
  attempt = 0,
): Promise<Manifest> {
  const value = await get(
    `https://registry.npmjs.org/${target.name.replaceAll('/', '%2f')}`,
  );
  if (value !== undefined) {
    const versions = registryVersions(target, value);
    if (Object.hasOwn(versions, target.version)) {
      checkManifest(target, versions[target.version]);
      return versions;
    }
  }
  // A newly published version can be absent from a cached packument or
  // the registry may still return 404. Other HTTP/JSON errors fail closed.
  if (attempt >= 4) throw new Error(`npm version not visible: ${target.tag}`);
  await sleep(2000 * 2 ** attempt);
  return publishedVersions(get, target, sleep, attempt + 1);
}
