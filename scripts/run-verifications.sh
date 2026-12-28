#!/usr/bin/env bash
# Run every top-level story verification script in a repository.
set -u

target=${1:-.}
if ! repo=$(CDPATH= cd -- "$target" 2>/dev/null && pwd -P); then
  printf 'verification: repository directory not found: %s\n' "$target" >&2
  exit 2
fi

export LC_ALL=C
shopt -s nullglob
scripts=("$repo"/verification/verify-*.sh)
if ((${#scripts[@]} == 0)); then
  printf 'verification: no verification scripts in %s/verification/\n' "$repo" >&2
  exit 2
fi

failed=0
cd "$repo" || exit 2
for script in "${scripts[@]}"; do
  printf 'verification: running %s\n' "${script##*/}"
  if bash "$script"; then
    printf 'verification: passed %s\n' "${script##*/}"
  else
    code=$?
    printf 'verification: failed %s (exit %s)\n' "${script##*/}" "$code" >&2
    failed=1
  fi
done

exit "$failed"
