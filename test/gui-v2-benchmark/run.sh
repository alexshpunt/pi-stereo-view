#!/usr/bin/env bash
set -euo pipefail

readonly here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
readonly repo=$(cd -- "$here/../.." && pwd)
readonly historical=a6ee8451416627670b74b938097946991c7262dd
readonly r13_sha=caf74a24b80e7b16c77eafac99fbcd6197db0fc42cc85570d9e216a23c604b05
readonly revisions=(tip before-2170 tui)
readonly fixtures=(synthetic real)

fail() { printf '%s\n' "$*" >&2; exit 1; }

parse_args() {
  output= before= real= filter= cycles=108
  while (($#)); do
    case $1 in
      --output) output=$2; shift 2 ;;
      --before) before=$2; shift 2 ;;
      --real) real=$2; shift 2 ;;
      --cycles) cycles=$2; shift 2 ;;
      --case) filter=$2; shift 2 ;;
      *) fail "Unknown argument: $1" ;;
    esac
  done
  [[ -n "$output" && -n "$before" && -n "$real" ]] || fail 'Usage: bash test/gui-v2-benchmark/run.sh --output NEW_WINDOWS_MOUNT_DIRECTORY --before PINNED_CHECKOUT --real READ_ONLY_SESSION_COPY [--cycles N] [--case REVISION:FIXTURE]'
  [[ $cycles =~ ^[1-9][0-9]*$ ]] || fail 'Cycles must be a positive integer.'
  [[ -z $filter || $filter =~ ^(tip|before-2170|tui):(synthetic|real)$ ]] || fail 'Unknown case filter.'
  : "${HERDR_NATIVE_STAND:?Set HERDR_NATIVE_STAND to the native runner’s Core/Pi inputs}"
  : "${HERDR_NATIVE_APP:?Set HERDR_NATIVE_APP to an R13 Herdr App executable}"
  : "${HERDR_NATIVE_PYTHON:?Set HERDR_NATIVE_PYTHON to the Windows py.exe launcher}"
  stand=$(realpath -- "$HERDR_NATIVE_STAND")
  paste=$(realpath -- "${HERDR_NATIVE_PASTE:-$stand/paste}")
  app=$(realpath -- "$HERDR_NATIVE_APP")
  python=$(realpath -- "$HERDR_NATIVE_PYTHON")
  before=$(realpath -- "$before")
  real=$(realpath -- "$real")
  output=$(realpath -m -- "$output")
  [[ $output == /mnt/[a-z]/* ]] || fail 'Output must be on a Windows-mounted volume.'
  [[ -f "$real" && ! -w "$real" ]] || fail 'Provide a read-only copy of the real session, not the live file.'
}

prepare() {
  [[ $(git -C "$before" rev-parse HEAD) == "$historical" ]] || fail 'The historical checkout must be the last experiment merge before PR 196.'
  [[ -d "$repo/node_modules" && -d "$before/node_modules" ]] || fail 'Run the locked npm install in both checkouts.'
  [[ -x "$stand/bin/herdr-core" && -x "$stand/pi-dist/node_modules/.bin/pi" ]] || fail 'Missing scoped Core and Pi inputs.'
  if [[ ${HERDR_BENCH_HOST:-r13} == r13 ]]; then
    printf '%s  %s\n' "$r13_sha" "$app" | sha256sum --check --status || fail 'Expected the pinned R13 Herdr App binary. Set HERDR_BENCH_HOST=instrumented-r13 only for the private profiler build.'
  elif [[ $HERDR_BENCH_HOST != instrumented-r13 ]]; then
    fail 'Unknown HERDR_BENCH_HOST selection.'
  fi
  mkdir -- "$output" || fail 'Use a new output directory for each run.'
  exec 9>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/stereo-native-regression.lock"
  flock --nonblock 9 || fail 'Another scoped native run owns the desktop.'
  real_hash=$(sha256sum -- "$real")
  real_hash=${real_hash%% *}
  sha256sum -- "$app" "$stand/bin/herdr-core" "$stand/pi-dist/package-lock.json" > "$output/binaries.sha256"
  printf '%s\n' "$(git -C "$repo" rev-parse HEAD)" "$historical" > "$output/stereo-revisions.txt"
  printf 'Output: %s\n' "$output"
}

create_runtime() {
  local source=$1 fixture=$2
  runtime=$(mktemp -d "${TMPDIR:-/tmp}/lpt-2212.XXXXXXXX")
  mkdir -m 700 -- "$runtime"/{agent,bin,home,state,work,run,config}
  mkdir -- "$runtime/agent/extensions" "$runtime/config/herdr-core"
  cp -a -- "$stand/pi-agent/extensions/herdr-orchestration" "$runtime/agent/extensions/"
  cp -- "$repo/test/gui-v2-native/offline-model.json" "$runtime/agent/models.json"
  printf 'sleep_after = 0\nnotes = false\n' > "$runtime/config/herdr-core/config.toml"
  # Do not set NODE_OPTIONS: GUI v2 refuses Pi handoffs with a preload.
  local package=$source
  if [[ $3 == gui-v2 ]]; then
    # Inherit the checkout's locked modules from its parent without symlinks.
    shadow=$(mktemp -d "$source/.lpt-2212.XXXXXXXX")
    cp -a -- "$source"/{src,scripts,herdr,package.json} "$shadow/"
    node "$here/guest-stage.mjs" "$shadow"
    package=$shadow
  fi
  # The Core and every launched Pi receive only these scoped settings.
  {
    printf '#!/usr/bin/env bash\nexec /usr/bin/env -i HOME=%q USER=%q LOGNAME=%q ' "$runtime/home" "$(id -un)" "$(id -un)"
    printf 'PATH=%q LANG=C.UTF-8 TERM=xterm-256color TZ=CET-1 ' "$stand/pi-dist/node_modules/.bin:$runtime/bin:/usr/bin:/bin"
    printf 'HC_SESSION=%q HC_SOCKET=%q HC_BIN=%q ' "${runtime##*/}" "$runtime/run/core.sock" "$runtime/bin/hc"
    printf 'XDG_CONFIG_HOME=%q XDG_STATE_HOME=%q XDG_RUNTIME_DIR=%q ' "$runtime/config" "$runtime/state" "$runtime/run"
    printf 'PI_CODING_AGENT_DIR=%q PI_OFFLINE=1 STEREO_BENCH_TRACE=%q %q "$@"\n' \
      "$runtime/agent" "$runtime" "$stand/bin/herdr-core"
  } > "$runtime/bin/hc"
  chmod 700 -- "$runtime/bin/hc"
  node --input-type=module -e '
    import { writeFileSync } from "node:fs";
    import { pathToFileURL } from "node:url";
    const [agent, checkout, paste, provider] = process.argv.slice(1);
    writeFileSync(`${agent}/settings.json`, JSON.stringify({packages: [checkout, paste], extensions: [provider], defaultThinkingLevel: "off"}));
    const { defaults, savePreferences } = await import(pathToFileURL(`${checkout}/src/preferences.ts`).href);
    await savePreferences(`${agent}/transcript.json`, {...defaults, showModelUsage: true});
  ' "$runtime/agent" "$package" "$paste" "$here/provider.ts"
  if [[ $fixture == synthetic ]]; then
    node "$here/seed.ts" "$runtime/work/session.jsonl" "$cycles"
  else
    node "$here/prepare-real-history.mjs" "$real" "$runtime/work/session.jsonl"
  fi
  "$runtime/bin/hc" server start
}

cleanup() {
  if [[ -x "${runtime:-}/bin/hc" && -S "$runtime/run/core.sock" ]]; then
    "$runtime/bin/hc" server stop || return
  fi
  if [[ -n ${runtime:-} ]]; then
    if [[ -f "$runtime/guest.jsonl" ]]; then cp -- "$runtime/guest.jsonl" "$case_dir/guest.jsonl"; fi
    rm -rf -- "$runtime"
    unset runtime
  fi
  if [[ -n ${shadow:-} ]]; then
    rm -rf -- "$shadow"
    unset shadow
  fi
}

run_case() {
  local revision=$1 fixture=$2 source=$repo view=gui-v2
  if [[ $revision == before-2170 ]]; then source=$before; fi
  if [[ $revision == tui ]]; then view=tui; fi
  case_dir="$output/$revision-$fixture"
  mkdir -- "$case_dir"
  printf 'Running %s:%s\n' "$revision" "$fixture"
  create_runtime "$source" "$fixture" "$view"
  node "$here/history-info.mjs" "$runtime/work/session.jsonl" > "$case_dir/history.json"
  node "$source/scripts/install-herdr-mod.mjs" "$case_dir/stage" --paste "$paste"
  if [[ $view == gui-v2 ]]; then node "$here/stage.mjs" "$case_dir/stage/mods/stereo-view"; fi
  local status=0
  "$python" -3 "$(wslpath -w "$here/drive.py")" "$(wslpath -w "$app")" \
    "$(wslpath -w "$case_dir")" "$runtime" "$stand/pi-dist/node_modules/.bin/pi" \
    "${WSL_DISTRO_NAME:-Ubuntu}" --revision "$revision" --fixture "$fixture" --view "$view" </dev/null || status=$?
  printf '%s\n' "$status" > "$case_dir/driver-exit.txt"
  cleanup
  if (( status != 0 )); then driver_failed=1; fi
}

main() {
  local revision fixture digest driver_failed=0
  parse_args "$@"
  prepare
  trap cleanup EXIT
  for fixture in "${fixtures[@]}"; do
    for revision in "${revisions[@]}"; do
      [[ -z $filter || $filter == "$revision:$fixture" ]] || continue
      run_case "$revision" "$fixture"
    done
  done
  digest=$(sha256sum -- "$real")
  [[ ${digest%% *} == "$real_hash" ]] || fail 'The read-only source changed during the benchmark.'
  local report_flags=()
  if [[ ${HERDR_BENCH_HOST:-r13} == instrumented-r13 ]]; then report_flags+=(--require-native); fi
  python3 "$here/report.py" "$output" "${report_flags[@]}"
  return "$driver_failed"
}

main "$@"
