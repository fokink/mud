import { isDeepStrictEqual } from 'node:util';

const packages = new Map([
  ['@fokink/mud-core', 'core'],
  ['@fokink/mud-connector-ws', 'connector-ws'],
  ['@fokink/mud-storage-sqlite', 'storage-sqlite'],
  ['@fokink/mud-storage-postgres', 'storage-postgres'],
]);

// Match Publish, not the looser syntax accepted by semver range parsers.
// Split each nonnumeric identifier at its first letter or hyphen so repeated
// identifiers have only one possible match, even when the version is invalid.
export const semver =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*)|([0-9]*[A-Za-z-][0-9A-Za-z-]*))(\.((0|[1-9][0-9]*)|([0-9]*[A-Za-z-][0-9A-Za-z-]*)))*)?$/;

export function parseTag(tag: string) {
  const separator = tag.lastIndexOf('@');
  const name = tag.slice(0, separator);
  const version = tag.slice(separator + 1);
  const directory = packages.get(name);
  if (!directory || !semver.test(version))
    throw new Error('Invalid public package tag');
  return { tag, name, version, directory };
}

export type Release = ReturnType<typeof parseTag> & { sha: string };
export type Manifest = Record<string, unknown>;

function isRecord(value: unknown): value is Manifest {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function record(value: unknown, label: string): Manifest {
  if (!isRecord(value)) throw new Error(`Invalid ${label}`);
  return value;
}

export function checkManifest(release: Release, value: unknown): Manifest {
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

// One registry document supplies both the version inventory and the exact
// published manifests. Do not resolve dist-tags or use workspace ranges.
export function registryVersions(target: Release, value: unknown): Manifest {
  const packument = record(value, 'npm package');
  if (packument.name !== target.name) throw new Error('Unexpected npm package');
  const versions = record(packument.versions, 'npm versions');
  if (Object.keys(versions).some((version) => !semver.test(version))) {
    throw new Error('Unsupported npm version in package history');
  }
  return versions;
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

export function publicFields(before: Manifest, after: Manifest): string[] {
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

function dependencies(manifest: Manifest, field: string) {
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

export function dependencyChanges(before: Manifest, after: Manifest) {
  return Object.entries(dependencyLabels).flatMap(([field, label]) => {
    const previous = dependencies(before, field);
    const current = dependencies(after, field);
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
