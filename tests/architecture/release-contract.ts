import { join } from 'node:path';

export const root = join(import.meta.dir, '../..');
export const writerPath = '.github/scripts/release-write.ts';

// Canonical source: the public dependency order in docs/RELEASING.md. Keep it
// literal here so every release surface is checked against one contract instead
// of silently becoming canonical itself.
export const publicPackages = [
  { name: '@fokink/mud-core', directory: 'core' },
  { name: '@fokink/mud-connector-ws', directory: 'connector-ws' },
  { name: '@fokink/mud-connector-telnet', directory: 'connector-telnet' },
  { name: '@fokink/mud-storage-sqlite', directory: 'storage-sqlite' },
  { name: '@fokink/mud-storage-postgres', directory: 'storage-postgres' },
] as const;

export const bumpAliases = [
  ['core', 'mud-core', '@fokink/mud-core'],
  ['connector-ws', 'mud-connector-ws', '@fokink/mud-connector-ws'],
  ['connector-telnet', 'mud-connector-telnet', '@fokink/mud-connector-telnet'],
  ['storage-sqlite', 'mud-storage-sqlite', '@fokink/mud-storage-sqlite'],
  ['storage-postgres', 'mud-storage-postgres', '@fokink/mud-storage-postgres'],
] as const;

export const canonicalNames: readonly string[] = publicPackages.map(
  ({ name }) => name,
);
export const canonicalDirectories: readonly string[] = publicPackages.map(
  ({ directory }) => directory,
);

export async function readText(path: string): Promise<string> {
  return Bun.file(join(root, path)).text();
}

export function asRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  const record: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(value)) record[key] = property;
  return record;
}

export type BumpMapping = {
  labels: string[];
  directory: string;
  name: string;
};

export function parseShellCase(
  source: string,
  variable: '"$package_name"' | '"$1"',
): BumpMapping[] {
  const block =
    /^[ \t]*case[ \t]+(\S+)[ \t]+in[ \t]*\r?\n([\s\S]*?)^[ \t]*esac[ \t]*$/m.exec(
      source,
    );
  if (
    block?.[1] !== variable ||
    source.match(/\bcase\b/g)?.length !== 1 ||
    source.match(/\besac\b/g)?.length !== 1
  ) {
    throw new Error(`expected exactly one complete case for ${variable}`);
  }

  // Consume one whole arm at a time, including its terminator. Never skip
  // unknown commands, directory suffixes or Bash fall-through operators.
  const isBump = variable === '"$1"';
  const branch = isBump
    ? /^([\w@/| -]+)\)\s*package_dir=([\w-]+)[ \t]*(?:;|\r?\n)\s*package_name=(@[\w/-]+)\s*;;(?!&)/
    : /^(@[\w/-]+)\)\s*package_dir=([\w-]+)\s*;;(?!&)/;
  let remaining = block[2].trim();
  const mappings: BumpMapping[] = [];
  while (!remaining.startsWith('*)')) {
    const arm = branch.exec(remaining);
    if (!arm)
      throw new Error(
        `invalid ${variable} branch: ${remaining.split('\n')[0]}`,
      );
    mappings.push({
      labels: arm[1].split('|').map((label) => label.trim()),
      directory: arm[2],
      name: arm[3] ?? arm[1],
    });
    remaining = remaining.slice(arm[0].length).trimStart();
  }
  const fallback =
    /^\*\)\s*echo[ \t]+"[^"\r\n]+"[ \t]+>&2[ \t]*\r?\n\s*exit[ \t]+([12])\s*;;$/.exec(
      remaining,
    );
  if (fallback?.[1] !== (isBump ? '2' : '1')) {
    throw new Error('expected a final rejecting default branch');
  }
  return mappings;
}

export async function readWorkflow(file: 'publish' | 'release') {
  const source = await readText(`.github/workflows/${file}.yml`);
  const config = asRecord(Bun.YAML.parse(source), file);
  const jobs = asRecord(config.jobs, 'jobs');
  function job(name: string) {
    const data = asRecord(jobs[name], name);
    if (!Array.isArray(data.steps)) throw new Error(`missing ${name} steps`);
    const steps = data.steps.map((step) => asRecord(step, `${name} step`));
    return { data, steps };
  }
  return { source, config, jobs, job };
}
