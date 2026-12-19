#!/usr/bin/env bash
# Synthetic proof inside an admitted native job on a private Windows desktop.
set -euo pipefail
variants=()
text_args=()
for arg in "$@"; do
  if [[ "$arg" == "--uia-text-proof" ]]; then
    text_args+=("--uia-text-proof")
  elif [[ "$arg" == "--paired-jit" ]]; then
    variants+=(quickjs-rune-jit quickjs-rune-jit-off)
  else
    variants+=("$arg")
  fi
done
if (( ${#variants[@]} == 0 )); then
  variants=(rune)
fi
bash scripts/rune_parity/build-windows.sh "${variants[@]}"
fixture="$PI_NATIVE_WINDOWS_TMP/synthetic-long.jsonl"
node scripts/rune_parity/gen-synthetic-session.mjs "$fixture" 36
fixture_win=$(wslpath -w "$fixture")
fixtures_win=$(wslpath -w "$PWD/fixtures")
node scripts/rune_parity/run.mjs \
  --mode synthetic \
  --session "$fixture_win" \
  --fixtures-dir "$fixtures_win" \
  --variants "$(IFS=,; echo "${variants[*]}")" \
  "${text_args[@]}"
