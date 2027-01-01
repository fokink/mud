import { expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const core = '@fokink/mud-core';
export const ws = '@fokink/mud-connector-ws';
const repo = 'fokink/mud';
const api = `https://api.github.com/repos/${repo}`;
export const web = `https://github.com/${repo}`;
export const entry = join(
  import.meta.dir,
  '../../.github/scripts/release-notes.ts',
);
const preload = join(import.meta.dir, 'fixtures/release-http.ts');
export const bun = [process.execPath, '--no-install', '--no-env-file'] as const;
export const manifest = 'packages/core/package.json';
export const source = 'packages/core/src/index.ts';

export type Files = Record<string, string | null>;
type Metadata = Record<string, unknown>;
export type Inventory = Record<string, Metadata>;
type Scenario = {
  body?: string;
  previous?: { tag: string; sha: string; conclusion?: string | null };
};

export function pkg(version: string, name = core, extra: Metadata = {}) {
  return JSON.stringify({
    name,
    version,
    files: ['src'],
    main: './src/index.ts',
    exports: { '.': './src/index.ts' },
    ...extra,
  });
}

function runs(sha: string, tag: string, conclusion: string | null) {
  return {
    total_count: 1,
    workflow_runs: [
      {
        id: 42,
        run_attempt: 1,
        head_sha: sha,
        head_branch: tag,
        display_title: `Publish refs/tags/${tag}`,
        repository: { full_name: repo },
        event: 'push',
        path: '.github/workflows/publish.yml',
        status: conclusion === null ? 'queued' : 'completed',
        conclusion,
      },
    ],
  };
}

// Isolate cwd, refs, identity, hooks and credentials even under `bun test --parallel`.
// A local origin exercises the same fetch and main reachability checks as CI.
export class History {
  readonly dir = mkdtempSync(join(tmpdir(), 'release-notes-'));
  readonly env = {
    PATH: process.env.PATH,
    HOME: this.dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };

  constructor() {
    this.git('init', '-q', '-b', 'main');
    this.git('remote', 'add', 'origin', '.');
  }

  [Symbol.dispose]() {
    rmSync(this.dir, { recursive: true, force: true });
  }

  git(...args: string[]) {
    return execFileSync('git', args, {
      cwd: this.dir,
      env: this.env,
      encoding: 'utf8',
    }).trim();
  }

  commit(subject: string, files: Files) {
    for (const [path, contents] of Object.entries(files)) {
      const file = join(this.dir, path);
      if (contents === null) rmSync(file);
      else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, contents);
      }
    }
    this.git('add', '-A');
    this.git('commit', '-qm', subject);
    return this.git('rev-parse', 'HEAD');
  }

  tag(tag: string, annotated = false) {
    this.git('tag', ...(annotated ? ['-a', '-m', 'release'] : []), tag);
  }

  generate(tag: string, published: Inventory, scenario: Scenario = {}) {
    const sha = this.git('rev-parse', 'HEAD');
    const name = tag.slice(0, tag.lastIndexOf('@'));
    const versions = Object.fromEntries(
      Object.entries(published).map(([version, fields]) => [
        version,
        { name, version, ...fields },
      ]),
    );
    const runURL = (commit: string) =>
      `${api}/actions/workflows/publish.yml/runs?event=push&head_sha=${commit}&per_page=100&page=1`;
    const routes: [string, unknown][] = [
      [runURL(sha), runs(sha, tag, 'success')],
      [
        `${api}/actions/runs/42/attempts/1/jobs?per_page=100&page=1`,
        {
          total_count: 1,
          jobs: [
            {
              id: 75,
              run_id: 42,
              run_attempt: 1,
              head_sha: sha,
              name: 'publish',
              status: 'completed',
              conclusion: 'success',
            },
          ],
        },
      ],
      [
        `https://registry.npmjs.org/${name.replaceAll('/', '%2f')}`,
        { name, versions },
      ],
      [
        `${api}/releases/tags/${encodeURIComponent(tag)}`,
        scenario.body === undefined
          ? null
          : { tag_name: tag, body: scenario.body },
      ],
    ];
    if (scenario.previous) {
      const prev = scenario.previous;
      routes.push([
        runURL(prev.sha),
        prev.conclusion === undefined
          ? { total_count: 0, workflow_runs: [] }
          : runs(prev.sha, prev.tag, prev.conclusion),
      ]);
    }
    const output = join(this.dir, '.git', 'output');
    writeFileSync(output, '');
    const result = Bun.spawnSync({
      cmd: [...bun, '--preload', preload, entry],
      cwd: this.dir,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10_000,
      env: {
        ...this.env,
        GITHUB_REPOSITORY: repo,
        GITHUB_REF_NAME: tag,
        GITHUB_REF: `refs/tags/${tag}`,
        GITHUB_SHA: sha,
        GH_TOKEN: 'fixture',
        GITHUB_OUTPUT: output,
        FIXTURE_ROUTES: JSON.stringify(routes),
      },
    });
    const text = readFileSync(output, 'utf8');
    if (result.exitCode !== 0) {
      expect(text).toBe('');
      throw new Error(result.stderr.toString());
    }
    const outputs = Object.fromEntries(
      text
        .trimEnd()
        .split('\n')
        .map((line) => {
          const i = line.indexOf('=');
          return [line.slice(0, i), line.slice(i + 1)];
        }),
    );
    expect(text.split('\n')).toHaveLength(5);
    expect(outputs.package).toBe(name);
    expect(outputs.sha).toBe(sha);
    const notes = Buffer.from(outputs.notes, 'base64').toString();
    expect(Buffer.byteLength(notes)).toBeLessThanOrEqual(32768);
    const [marker, ...lines] = notes.split('\n');
    expect(lines.pop()).toBe('<!-- /package-notes -->');
    const digest = createHash('sha256').update(lines.join('\n')).digest('hex');
    expect(marker).toBe(
      `<!-- package-notes:v1 base=${outputs.base} sha=${sha} digest=${digest} -->`,
    );
    return { notes, base: outputs.base, log: result.stderr.toString() };
  }
}

export function pulls(notes: string) {
  return [
    ...notes.matchAll(
      /\[#[0-9]+\]\(https:\/\/github.com\/fokink\/mud\/pull\/(\d+)\)/g,
    ),
  ].map(([, id]) => Number(id));
}
