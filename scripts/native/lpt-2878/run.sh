#!/usr/bin/env bash
# Run only under native-check.mjs, with explicitly supplied build artifacts.
set -euo pipefail

main() {
  [[ $# == 6 ]] || { echo 'Usage: run.sh APP_EXE CORE_BIN IDE_DIR ASK_DIR PASTE_DIR ORCHESTRATION_DIR' >&2; exit 64; }
  : "${PI_NATIVE_DESKTOP:?private desktop required}" "${PI_NATIVE_DESKTOP_TOOL:?}" "${PI_NATIVE_WSL_TMP:?}" "${PI_NATIVE_WINDOWS_TMP:?}" "${PI_NATIVE_RESULT_DIR:?}"
  local app=$1 core=$2 ide=$3 ask=$4 paste=$5 orchestration=$6
  local repo stand
  # EXIT traps run after main's locals have gone out of scope.
  local path
  out=
  repo=$(cd -- "$(dirname -- "$0")/../../.." && pwd)
  cd "$repo"
  for path in "$app" "$core" "$ide" "$ask" "$paste" "$orchestration"; do
    [[ -e $path ]] || { echo "Missing required input: $path" >&2; exit 66; }
  done
  app=$(realpath "$app"); core=$(realpath "$core"); ide=$(realpath "$ide")
  ask=$(realpath "$ask"); paste=$(realpath "$paste"); orchestration=$(realpath "$orchestration")
  export TMPDIR="$PI_NATIVE_WSL_TMP"
  unset HERDR_NATIVE_SESSION_FIXTURE
  stand="$PI_NATIVE_WSL_TMP/stand"
  mkdir -p "$stand/bin" "$stand/pi-dist" "$stand/pi-agent/extensions" "$PI_NATIVE_RESULT_DIR"
  ln -s "$core" "$stand/bin/herdr-core"
  ln -s "$paste" "$stand/paste"
  cp -a "$orchestration" "$stand/pi-agent/extensions/herdr-orchestration"
  npm ci
  ln -s "$repo/node_modules" "$stand/pi-dist/node_modules"
  out="$PI_NATIVE_WINDOWS_TMP/ask-ownership"
  save() {
    local status=$?
    if [[ -d $out ]]; then
      for path in native asserts.json asserts.log driver.log driver.stdout.txt driver.stderr.txt paper-wide/uia-failure.json paper-wide/uia-ready.json; do
        if [[ -e $out/$path ]]; then mkdir -p "$PI_NATIVE_RESULT_DIR/$(dirname "$path")"; cp -a "$out/$path" "$PI_NATIVE_RESULT_DIR/$path"; fi
      done
    fi
    exit "$status"
  }
  trap save EXIT
  bash scripts/native/lpt-2297/run.sh --out "$out" --app "$app" --stand "$stand" --ide "$ide" --ask "$ask" --paste "$paste" \
    --extension "$ide/integrations/herdr/src/index.ts" --desktop "$PI_NATIVE_DESKTOP" --pd-tool "$PI_NATIVE_DESKTOP_TOOL" --owner "${PI_WORKER_OWNER:-lpt-2878}" \
    --themes paper,ink --sizes wide --driver "$repo/scripts/native/lpt-2878/driver.py"
  exit 0
}
main "$@"
