#!/usr/bin/env bash
# Run only under native-check.mjs, with explicitly supplied build artifacts.
set -euo pipefail

main() {
  [[ $# == 8 ]] || { echo 'Usage: run.sh APP_EXE CORE_BIN IDE_ARCHIVE ASK_ARCHIVE PASTE_DIR ORCHESTRATION_DIR PNPM_ABSOLUTE PLUGINS_DIR' >&2; exit 64; }
  : "${PI_NATIVE_DESKTOP:?private desktop required}" "${PI_NATIVE_DESKTOP_TOOL:?}" "${PI_NATIVE_WSL_TMP:?}" "${PI_NATIVE_WINDOWS_TMP:?}" "${PI_NATIVE_RESULT_DIR:?}"
  local app=$1 core=$2 ide_source=$3 ask_source=$4 paste=$5 orchestration=$6 pnpm=$7 plugins=$8
  local repo stand ide ask path
  out=
  repo=$(cd -- "$(dirname -- "$0")/../../.." && pwd)
  cd "$repo"
  for path in "$app" "$core" "$ide_source" "$ask_source" "$paste" "$orchestration" "$pnpm" "$plugins/layouts/personal.json" "$plugins/mods"; do
    [[ -e $path ]] || { echo "Missing required input: $path" >&2; exit 66; }
  done
  [[ $pnpm = /* && -x $pnpm ]] || { echo 'PNPM_ABSOLUTE must be an absolute executable path' >&2; exit 64; }
  [[ -f $paste/package.json && -f $paste/src/index.ts && -d $paste/herdr/mods/paste-composer ]] || { echo 'Paste must be a complete Pi package checkout, not just its App mod' >&2; exit 66; }
  app=$(realpath "$app"); core=$(realpath "$core"); paste=$(realpath "$paste"); orchestration=$(realpath "$orchestration")
  export TMPDIR="$PI_NATIVE_WSL_TMP"
  unset HERDR_NATIVE_SESSION_FIXTURE
  stand="$PI_NATIVE_WSL_TMP/stand"
  ide="$stand/ide"; ask="$stand/ask"
  mkdir -p "$stand/bin" "$stand/pi-dist" "$stand/pi-agent/extensions" "$ide" "$ask" "$PI_NATIVE_RESULT_DIR"
  [[ $(basename -- "$ide_source") == ide-7941e68.tar && $(basename -- "$ask_source") == ask-36656b9.tar ]] || { echo 'Expected pinned archive names ide-7941e68.tar and ask-36656b9.tar' >&2; exit 64; }
  tar -xf "$ide_source" -C "$ide"
  tar -xf "$ask_source" -C "$ask"
  (cd "$ide" && "$pnpm" install --frozen-lockfile)
  (cd "$ask" && "$pnpm" install --frozen-lockfile)
  (cd "$paste" && npm ci)
  ln -s "$core" "$stand/bin/herdr-core"
  ln -s "$paste" "$stand/paste"
  cp -a "$orchestration" "$stand/pi-agent/extensions/herdr-orchestration"
  npm ci
  ln -s "$repo/node_modules" "$stand/pi-dist/node_modules"
  out="$PI_NATIVE_WINDOWS_TMP/ask-peek"
  cp -a "$plugins" "$PI_NATIVE_WINDOWS_TMP/lpt2904-plugins"
  save() {
    local status=$?
    if [[ -d $out ]]; then
      for path in native crops asserts.json asserts.log driver.log driver.stdout.txt driver.stderr.txt paper-wide ink-wide desktop-run.json model-requests.log; do
        if [[ -e $out/$path ]]; then mkdir -p "$PI_NATIVE_RESULT_DIR/$(dirname "$path")"; cp -a "$out/$path" "$PI_NATIVE_RESULT_DIR/$path"; fi
      done
    fi
    exit "$status"
  }
  trap save EXIT
  bash scripts/native/lpt-2297/run.sh --out "$out" --app "$app" --stand "$stand" --ide "$ide" --ask "$ask" --paste "$paste" \
    --extension "$ide/integrations/herdr/src/index.ts" --desktop "$PI_NATIVE_DESKTOP" --pd-tool "$PI_NATIVE_DESKTOP_TOOL" --owner "${PI_WORKER_OWNER:-lpt-2904}" \
    --themes "${PI_LPT2904_THEMES:-paper,ink}" --sizes wide --scenarios "${PI_LPT2904_SCENARIOS:-chain}" --driver "$repo/scripts/native/lpt-2904/driver.py"
}
main "$@"
