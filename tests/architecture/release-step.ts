import { expect } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseTag } from '../../.github/scripts/release-notes.ts';
import { readWorkflow, root, writerPath } from './release-contract.ts';

export const coreTag = '@fokink/mud-core@0.2.0';
export const sha = 'a'.repeat(40);

// Run the actual YAML shell with a closed PATH and only the writer checked out
// for Release. The gh/npm response tape checks the complete argv in order,
// including the package directory and arguments passed to the pack stub.
export type Call = {
  argv: string[];
  stdout: string | Uint8Array;
  stderr?: string | Uint8Array;
  exit?: number;
};

export async function runStep(
  cli: 'gh' | 'npm',
  tape: Call[],
  env: Record<string, string>,
) {
  const github = cli === 'gh';
  const job = github ? 'release' : 'publish';
  const { steps } = (await readWorkflow(job)).job(job);
  const script = steps.find(
    (step) =>
      step.name ===
      (github ? 'Create GitHub Release' : 'Publish package to npm'),
  )?.run;
  if (typeof script !== 'string') throw new Error(`Missing ${cli} script`);
  const base = resolve(tmpdir());
  const temp = mkdtempSync(
    join(base.includes(':') ? '/tmp' : base, `release-${cli}-`),
  );
  try {
    if (github) {
      const entry = join(temp, writerPath);
      mkdirSync(dirname(entry), { recursive: true });
      copyFileSync(join(root, writerPath), entry);
    }
    const bin = join(temp, 'bin');
    mkdirSync(bin);
    const stepEnv: Record<string, string> = { PATH: bin, TMPDIR: temp, ...env };
    for (const name of [
      'bash',
      'jq',
      'cat',
      'mktemp',
      'rm',
      'mkdir',
      'node',
      'grep',
      'sort',
    ]) {
      const path = Bun.which(name);
      if (!path) throw new Error(`release fixture requires ${name}`);
      symlinkSync(path, join(bin, name));
    }
    if (github) symlinkSync(process.execPath, join(bin, 'bun'));
    else {
      // Only stub remote Git access. Run the real manifest check and pass its
      // step output to the publish script, without sharing any shell variables.
      const verify = steps.find((step) => step.id === 'verify')?.run;
      if (typeof verify !== 'string') throw new Error('Missing verify step');
      const { name, version, directory } = parseTag(env.GITHUB_REF_NAME);
      const dir = join(temp, 'packages', directory);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name, version }),
      );
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh
[ "$*" = "fetch --no-tags origin main" ] ||
[ "$*" = "merge-base --is-ancestor $GITHUB_SHA origin/main" ]
`,
        { mode: 0o755 },
      );
      const output = join(temp, 'output');
      const verified = Bun.spawnSync({
        cmd: [join(bin, 'bash'), '-c', verify],
        cwd: temp,
        env: {
          ...stepEnv,
          GITHUB_REF: `refs/tags/${env.GITHUB_REF_NAME}`,
          GITHUB_SHA: sha,
          GITHUB_OUTPUT: output,
        },
      });
      expect(verified.exitCode, verified.stderr.toString()).toBe(0);
      const line = readFileSync(output, 'utf8');
      expect(line).toBe(`package_dir=${directory}\n`);
      stepEnv.PACKAGE_DIR = line.slice('package_dir='.length).trimEnd();
      writeFileSync(
        join(bin, 'bun'),
        `#!/bin/sh
set -eu
jq -cn --args '$ARGS.positional' -- bun "\${PWD#"$TMPDIR"/}" "$@" >> "$TMPDIR/calls"
: > "$4/archive.tgz"
`,
        { mode: 0o755 },
      );
    }
    writeFileSync(join(temp, 'calls'), '');
    writeFileSync(join(temp, 'notes'), '');
    for (const [n, call] of tape.entries()) {
      writeFileSync(join(temp, `${n}.out`), call.stdout);
      writeFileSync(join(temp, `${n}.err`), call.stderr ?? '');
      writeFileSync(join(temp, `${n}.exit`), String(call.exit ?? 0));
    }
    writeFileSync(
      join(bin, cli),
      `#!/bin/sh
set -eu
n=0
while read -r line; do n=$((n + 1)); done < calls
jq -cn --args '$ARGS.positional' -- "$@" >> calls
if [ "$1 $2" = 'release create' ]; then cat "$5" > notes; fi
cat "$n.out"
cat "$n.err" >&2
exit "$(cat "$n.exit")"
`,
      { mode: 0o755 },
    );
    const result = Bun.spawnSync({
      cmd: [join(bin, 'bash'), '-c', script],
      cwd: temp,
      env: stepEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stderr = result.stderr.toString();
    if (result.exitCode === null) {
      throw new Error(
        `${job} step terminated by ${result.signalCode}: ${stderr}`,
      );
    }
    const calls = readFileSync(join(temp, 'calls'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line): unknown => JSON.parse(line));
    expect(calls, stderr).toEqual(tape.map((call) => call.argv));
    return {
      exit: result.exitCode,
      stdout: result.stdout.toString(),
      stderr,
      notes: readFileSync(join(temp, 'notes'), 'utf8'),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function runPublish(
  tag: string,
  view: Omit<Call, 'argv'>,
  ...next: Call[]
) {
  return runStep(
    'npm',
    [
      { argv: ['view', tag, 'version', '--json', '--silent'], ...view },
      ...next,
    ],
    { GITHUB_REF_NAME: tag },
  );
}

export async function expectPublishSkip(tag: string, version: string) {
  const run = await runPublish(tag, { stdout: `"${version}"\n` });
  expect(run.exit, run.stderr).toBe(0);
  expect(run.stdout).toContain(`Skip ${tag}: already published`);
}
