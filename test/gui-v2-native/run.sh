#!/usr/bin/env bash
set -euo pipefail

# Run from the reserved interactive Windows/WSL test host, not CI or WSLg.
readonly native_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
readonly repo=$(cd -- "$native_dir/../.." && pwd)
readonly app_version=0.1.20-fork.172.1
readonly app_sha256=1125b58b56c6470ef7809a53c6f4058124a94820ae84790a6669e0be4be69b07
readonly names=(paper-wide paper-280 ink-wide ink-280)
readonly pixel_fuzz=0.8%
readonly allowed_pixels=32

fail() { printf '%s\n' "$*" >&2; exit 1; }

parse_args() {
  mode=compare
  output=
  paste=${HERDR_NATIVE_PASTE:-}
  while (($#)); do
    case $1 in
      --output) output=$2; shift 2 ;;
      --paste) paste=$2; shift 2 ;;
      --update|--clock-mutation) [[ $mode == compare ]] || fail 'Choose one run mode.'; mode=${1#--}; shift ;;
      *) fail "Unknown argument: $1" ;;
    esac
  done
  [[ -n "$output" ]] || fail 'Usage: bash test/gui-v2-native/run.sh --output NEW_WINDOWS_MOUNT_DIRECTORY [--paste PASTE_CHECKOUT] [--update | --clock-mutation]'
  : "${HERDR_NATIVE_STAND:?Set HERDR_NATIVE_STAND to the isolated stand’s Linux runtime directory}"
  : "${HERDR_NATIVE_APP:?Set HERDR_NATIVE_APP to the pinned Herdr App executable on a Windows mount}"
  : "${HERDR_NATIVE_PYTHON:?Set HERDR_NATIVE_PYTHON to the Windows py.exe launcher on a Windows mount}"
  paste=${paste:-$HERDR_NATIVE_STAND/paste}
  stand=$(realpath -- "$HERDR_NATIVE_STAND")
  paste=$(realpath -- "$paste")
  app=$(realpath -- "$HERDR_NATIVE_APP")
  python=$(realpath -- "$HERDR_NATIVE_PYTHON")
  output=$(realpath -m -- "$output")
  [[ $output == /mnt/[a-z]/* ]] || fail 'The output must be on a Windows-mounted volume.'
}

prepare() {
  for tool in node compare identify convert wslpath flock; do
    command -v "$tool" >/dev/null || fail "Missing required command: $tool"
  done
  printf '%s  %s\n' "$app_sha256" "$app" | sha256sum --check --status || fail "Expected the pinned Herdr App $app_version binary."
  [[ -d "$repo/node_modules" ]] || fail 'Run the locked npm install in this Stereo View checkout first.'
  [[ -x "$stand/bin/herdr-core" && -x "$stand/pi-dist/node_modules/.bin/pi" ]] || fail 'The scoped Herdr Core and Pi runtime are missing.'
  exec 9>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/stereo-native-regression.lock"
  flock --timeout 120 9 || fail 'Another native GUI v2 regression run owns the desktop.'
  mkdir -- "$output" || fail 'Choose a new output directory; an earlier pass receipt must never be reused.'
  printf 'Output: %s\n' "$output"
  runtime=$(mktemp -d "${TMPDIR:-/tmp}/stereo-native.XXXXXXXX")
  trap cleanup EXIT

  mkdir -m 700 -- "$runtime"/{agent,bin,home,state,work,run} "$runtime/config"
  mkdir -- "$runtime/agent/extensions" "$runtime/config/herdr-core"
  cp -a -- "$stand/pi-agent/extensions/herdr-orchestration" "$runtime/agent/extensions/"
  printf 'sleep_after = 0\nnotes = false\n' > "$runtime/config/herdr-core/config.toml"
  cat > "$runtime/bin/hc" <<EOF
#!/bin/sh
exec /usr/bin/env -i HOME='$runtime/home' USER="\$(id -un)" LOGNAME="\$(id -un)" \\
  PATH='$stand/pi-dist/node_modules/.bin:$runtime/bin:/usr/bin:/bin' LANG=C.UTF-8 TERM=xterm-256color TZ=CET-1 \\
  HC_SESSION='${runtime##*/}' HC_SOCKET='$runtime/run/core.sock' HC_BIN='$runtime/bin/hc' \\
  XDG_CONFIG_HOME='$runtime/config' XDG_STATE_HOME='$runtime/state' XDG_RUNTIME_DIR='$runtime/run' \\
  PI_CODING_AGENT_DIR='$runtime/agent' PI_OFFLINE=1 '$stand/bin/herdr-core' "\$@"
EOF
  chmod 700 -- "$runtime/bin/hc"
  node --input-type=module -e 'import {writeFileSync} from "node:fs"; const [file, repo, paste] = process.argv.slice(1); writeFileSync(file, JSON.stringify({packages: [repo, paste], defaultThinkingLevel: "off"}));' "$runtime/agent/settings.json" "$repo" "$paste"
  cp -- "$native_dir/offline-model.json" "$runtime/agent/models.json"
  node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const [file, source] = process.argv.slice(1);
    const { defaults, savePreferences } = await import(pathToFileURL(source).href);
    await savePreferences(file, {...defaults, showModelUsage: true});
  ' "$runtime/agent/transcript.json" "$repo/src/preferences.ts"
  for name in "${names[@]}"; do
    mkdir -- "$runtime/work/$name"
    node "$repo/test/fixtures/rpc-gui-v2-regression-session.ts" "$runtime/work/$name/session.jsonl"
  done
  node "$repo/scripts/install-herdr-mod.mjs" "$output/stage" --paste "$paste"
  node "$native_dir/stage-probe.mjs" "$output/stage/mods/stereo-view"
  if [[ $mode == clock-mutation ]]; then
    node "$native_dir/remove-clock.mjs" "$output/stage/mods/stereo-view/rpc-activity-clock.js"
  fi
  "$runtime/bin/hc" server start
}

cleanup() {
  if [[ -x "${runtime:-}/bin/hc" && -S "$runtime/run/core.sock" ]]; then
    "$runtime/bin/hc" server stop || return
  fi
  [[ -z ${runtime:-} ]] || rm -rf -- "$runtime"
}

capture() {
  # Windows Python runs in the interactive session via WSL interop. Its stderr
  # and App logs are kept beside the native captures for startup diagnostics.
  "$python" -3 "$(wslpath -w "$native_dir/capture.py")" "$(wslpath -w "$app")" \
    "$(wslpath -w "$output")" "$runtime" "$stand/pi-dist/node_modules/.bin/pi" \
    "${WSL_DISTRO_NAME:-Ubuntu}" "$output" </dev/null
}

# Retain the native originals. Compare the pane, not Windows controls or the
# composer footer's per-run Linux path. Never mask pixels within that region.
normalize_frames() {
  local name state frame size changed status
  for name in "${names[@]}"; do
    for state in collapsed expanded; do
      frame=$name-$state.png
      size=$(identify -format '%wx%h' "$output/native/$frame")
      [[ $size == 1920x1494 ]] || fail "Unexpected native frame size for $frame: $size"
      convert "$output/native/$frame" -crop 1920x1394+0+64 +repage "$output/$frame"
    done
    status=0
    changed=$(compare -metric AE -fuzz "$pixel_fuzz" "$output/$name-collapsed.png" "$output/$name-expanded.png" null: 2>&1) || status=$?
    [[ $status == 1 && $changed =~ ^[0-9]+$ ]] && ((changed > allowed_pixels)) ||
      fail "Could not observe the expanded Activity cards in $name."
  done
}

compare_frames() {
  local name state frame baseline actual diff pixels status expected_size actual_size failed=0
  for name in "${names[@]}"; do
    for state in collapsed expanded; do
      frame=$name-$state.png
      baseline=$native_dir/baselines/$frame
      actual=$output/$frame
      diff=$output/${frame%.png}.diff.png
      [[ -f $baseline ]] || fail "Missing approved baseline: $baseline"
      expected_size=$(identify -format '%wx%h' "$baseline")
      actual_size=$(identify -format '%wx%h' "$actual")
      if [[ $expected_size != "$actual_size" ]]; then
        convert "$baseline" "$actual" +append "$diff"
        printf 'FAIL %s: expected %s, got %s; diff: %s\n' "$frame" "$expected_size" "$actual_size" "$diff"
        failed=1
        continue
      fi
      status=0
      pixels=$(compare -metric AE -fuzz "$pixel_fuzz" -highlight-color '#f00659' -lowlight-color '#dddddd' \
        "$baseline" "$actual" "$diff" 2>&1) || status=$?
      ((status <= 1)) && [[ $pixels =~ ^[0-9]+$ ]] || fail "Could not compare $frame: $pixels"
      if ((pixels > allowed_pixels)); then
        printf 'FAIL %s: %s differing pixels (limit %s); diff: %s\n' "$frame" "$pixels" "$allowed_pixels" "$diff"
        failed=1
      else
        rm -- "$diff"
        printf 'PASS %s: %s differing pixels\n' "$frame" "$pixels"
      fi
    done
  done
  return "$failed"
}

read_identity() {
  local checkout=$1 mod=$2
  shift 2
  source_commit=
  source_dirty=unversioned
  if [[ $(git -C "$checkout" rev-parse --show-toplevel 2>/dev/null) == "$checkout" ]]; then
    source_commit=$(git -C "$checkout" rev-parse HEAD)
    source_dirty=$(git -C "$checkout" status --porcelain --untracked-files=all -- "$@")
    source_dirty+=$(git -C "$checkout" status --porcelain --untracked-files=all --ignored=matching -- "$mod")
  fi
}

remember_sources() {
  read_identity "$repo" herdr/mods/stereo-view src scripts package.json package-lock.json test/fixtures test/gui-v2-native
  stereo_commit=$source_commit
  stereo_dirty=$source_dirty
  read_identity "$paste" herdr/mods/paste-composer src package.json package-lock.json
  paste_commit=$source_commit
  paste_dirty=$source_dirty
}

source_state() {
  printf '%s\n' "$stereo_commit" "$stereo_dirty" "$paste_commit" "$paste_dirty"
}

write_receipt() {
  local paste_sha
  paste_sha=$(cd "$output/stage/mods/stereo-view/paste-composer" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum)
  node --input-type=module -e '
    import { writeFileSync } from "node:fs";
    const [file, stereoCommit, pasteCommit, stereoDirty, pasteDirty, pasteModSha256, ...names] = process.argv.slice(1);
    const frames = names.flatMap(name => ["collapsed", "expanded"].map(state => `${name}-${state}.png`));
    writeFileSync(file, JSON.stringify({kind: "gui-v2-native-goldens-v1", stereoCommit: stereoCommit || null, pasteCommit: pasteCommit || null,
      stereoDirty: Boolean(stereoDirty), pasteDirty: Boolean(pasteDirty), pasteModSha256, frames}, null, 2) + "\n", {flag: "wx"});
  ' "$output/passed.json" "$stereo_commit" "$paste_commit" "$stereo_dirty" "$paste_dirty" "${paste_sha%% *}" "${names[@]}"
}

main() {
  local before
  parse_args "$@"
  remember_sources
  before=$(source_state)
  prepare
  capture
  normalize_frames
  if [[ $mode == update ]]; then
    printf 'Candidate PNGs in %s (no approved baseline changed).\n' "$output"
    return
  fi
  compare_frames
  [[ $mode != clock-mutation ]] || fail 'The deliberate removal of the time column did not fail visual comparison.'
  remember_sources
  [[ $(source_state) == "$before" ]] || fail 'Stereo View or Paste changed during comparison; run the check again.'
  write_receipt
}

main "$@"
