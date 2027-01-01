#!/bin/sh
# Update one or more public package versions, then refresh bun.lock.
# Usage: sh scripts/bump-version.sh <mud-package|@fokink/mud-package> <patch|minor|major|X.Y.Z> [...]
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"

if [ "$#" -lt 2 ] || [ "$(( $# % 2 ))" -ne 0 ]; then
  echo "Usage: $0 <mud-package|@fokink/mud-package> <patch|minor|major|X.Y.Z> [...]" >&2
  exit 2
fi

# grep validates one line at a time, and the plan uses tabs and newlines as delimiters.
for arg in "$@"; do
  case "$arg" in
    *[[:cntrl:]]*)
      echo "Invalid argument: control characters (including newlines, carriage returns and tabs) are not allowed" >&2
      exit 2
      ;;
  esac
done

# Strict SemVer 2.0 release syntax: no leading v or build metadata.
semver_regex='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*)|([0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))(\.((0|[1-9][0-9]*)|([0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)))*)?$'
plan=$(mktemp)
trap 'rm -f "$plan"' EXIT

# Keep an explicit public allowlist: @fokink/mud-test-support shares the prefix but is private.
resolve_package() {
  case "$1" in
    core|mud-core|@fokink/mud-core)
      package_dir=core
      package_name=@fokink/mud-core
      ;;
    connector-ws|mud-connector-ws|@fokink/mud-connector-ws)
      package_dir=connector-ws
      package_name=@fokink/mud-connector-ws
      ;;
    connector-telnet|mud-connector-telnet|@fokink/mud-connector-telnet)
      package_dir=connector-telnet
      package_name=@fokink/mud-connector-telnet
      ;;
    storage-sqlite|mud-storage-sqlite|@fokink/mud-storage-sqlite)
      package_dir=storage-sqlite
      package_name=@fokink/mud-storage-sqlite
      ;;
    storage-postgres|mud-storage-postgres|@fokink/mud-storage-postgres)
      package_dir=storage-postgres
      package_name=@fokink/mud-storage-postgres
      ;;
    *)
      echo "Unknown or non-public package: $1" >&2
      exit 2
      ;;
  esac
}

bump_version() {
  current=$1
  operation=$2
  case "$operation" in
    patch|minor|major)
      base=${current%%-*}
      major=${base%%.*}
      remainder=${base#*.}
      minor=${remainder%%.*}
      patch=${remainder#*.}
      case "$operation" in
        major) target=$((major + 1)).0.0 ;;
        minor) target=$major.$((minor + 1)).0 ;;
        patch) target=$major.$minor.$((patch + 1)) ;;
      esac
      ;;
    *)
      target=$operation
      ;;
  esac
  if [ -z "$target" ] || ! printf '%s\n' "$target" | grep -Eq "$semver_regex"; then
    echo "Invalid version or bump: $operation" >&2
    exit 2
  fi
}

# Validate every pair and calculate all target versions before changing any file.
while [ "$#" -gt 0 ]; do
  requested_package=$1
  operation=$2
  shift 2

  resolve_package "$requested_package"
  manifest="packages/$package_dir/package.json"
  current=$(jq -er '.version | strings' "$manifest")
  if ! printf '%s\n' "$current" | grep -Eq "$semver_regex"; then
    echo "Current version for $package_name is not a strict semver: $current" >&2
    exit 2
  fi
  bump_version "$current" "$operation"
  if grep -Eq "^${package_dir}[[:space:]]" "$plan"; then
    echo "Package specified more than once: $package_name" >&2
    exit 2
  fi
  printf '%s\t%s\t%s\t%s\n' "$package_dir" "$package_name" "$current" "$target" >>"$plan"
done

while IFS="$(printf '\t')" read -r package_dir package_name current target; do
  [ -n "$package_dir" ] || continue
  manifest="packages/$package_dir/package.json"
  temporary=$(mktemp "$manifest.XXXXXX")
  if ! jq --arg version "$target" '.version = $version' "$manifest" >"$temporary"; then
    rm -f "$temporary"
    exit 1
  fi
  mv "$temporary" "$manifest"
done <"$plan"

bun install

echo "Updated package versions:"
while IFS="$(printf '\t')" read -r package_dir package_name current target; do
  [ -n "$package_dir" ] || continue
  printf '  %s: %s -> %s\n' "$package_name" "$current" "$target"
done <"$plan"

echo
echo "Suggested commit: chore(release): $(awk -F '\t' '{printf "%s%s@%s", (NR == 1 ? "" : ", "), $2, $4}' "$plan")"
echo "Suggested tags (push in dependency order):"
for package_dir in core connector-ws connector-telnet storage-sqlite storage-postgres; do
  while IFS="$(printf '\t')" read -r planned_dir package_name current target; do
    if [ "$planned_dir" = "$package_dir" ]; then
      printf '  git tag %s@%s\n' "$package_name" "$target"
      printf '  git push origin %s@%s\n' "$package_name" "$target"
    fi
  done <"$plan"
done
