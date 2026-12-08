#!/usr/bin/env bash
# LPT-2302 native harness: answers written in the message box and in the answer window (slice E) in a real isolated Herdr App.
#
# A real Pi (scripted offline model, no paid model) runs the real pi-agent-ask extension, the Agent IDE terminal bridge, the
# Paste Composer (answer mode) and the real Stereo mod. The scripted agent calls `ask_user` with the mockup's "Greenhouse opening
# plan"; the harness answers by real clicks (found by the controls' accessibility names) and keys (the App's test surface) and
# asserts what the view, the extension's draft record and the agent saw (driver.py lists the scenarios).
#
# Runs on ZinPC's WSL, on a private Win32 desktop of its own (--desktop NAME, no desktop lock) or, without it, in the interactive
# Windows session. It owns a scratch runtime under /tmp (own Core, own agent directory), a fresh App profile per case and starts
# nothing outside them.
#
#   bash run.sh --out /mnt/c/Users/user/lpt2302-run-N --app /path/to/isolated/herdr-app.exe \
#     --stand /path/to/stand --ide /path/to/ide --ask /path/to/ask --paste /path/to/paste \
#     [--desktop lpt2302-a --pd-tool PATH/private-desktop.sh --owner TERMINAL] [--scenarios SCENARIO] \
#     [--themes paper,ink] [--sizes wide,280]
#
# Prerequisites: node and ImageMagick in WSL, Windows Python for the driver, the locked dependencies of this checkout and of the
# Agent IDE and pi-agent-ask checkouts installed, and a stand with bin/herdr-core, pi-dist and paste (scripts/native/lpt-2253/README.md).
set -euo pipefail

readonly here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
readonly base=$here/../lpt-2253
readonly repo=$(cd -- "$here/../../.." && pwd)
readonly python=${HERDR_NATIVE_PYTHON:-/mnt/c/Users/user/AppData/Local/Programs/Python/Python312/python.exe}

fail() { printf '%s\n' "$*" >&2; exit 1; }

original=("$@")
clipboard_overwrite=()
out= app= stand= ide= ask= paste= themes=paper,ink sizes=wide,280 desktop= pd_tool= owner= scenarios=answers private_xclip= desktop_lock=
while (($#)); do
  case $1 in
    --out) out=$2; shift 2 ;;
    --app) app=$2; shift 2 ;;
    --stand) stand=$2; shift 2 ;;
    --ide) ide=$2; shift 2 ;;
    --ask) ask=$2; shift 2 ;;
    --paste) paste=$2; shift 2 ;;
    --themes) themes=$2; shift 2 ;;
    --sizes) sizes=$2; shift 2 ;;
    --scenarios) scenarios=$2; shift 2 ;;
    --private-xclip) private_xclip=$2; shift 2 ;;
    --desktop-lock) desktop_lock=$2; shift 2 ;;
    --allow-clipboard-overwrite) clipboard_overwrite=("$1"); shift ;;
    --desktop) desktop=$2; shift 2 ;;
    --pd-tool) pd_tool=$2; shift 2 ;;
    --owner) owner=$2; shift 2 ;;
    *) fail "Unknown argument: $1" ;;
  esac
done
[[ -n $out && -n $app && -n $stand && -n $ide && -n $ask ]] || fail 'Usage: run.sh --out DIR --app EXE --stand DIR --ide DIR --ask DIR [--paste DIR] [--desktop NAME --pd-tool private-desktop.sh --owner LABEL] [--themes paper,ink] [--sizes wide,280]'
paste=${paste:-$stand/paste}
if [[ $scenarios == windows-image || $scenarios == chords ]]; then
  [[ -z $desktop ]] || fail 'Real Windows keys need the visible desktop.'
  if [[ -n $desktop_lock ]]; then
    [[ -f $desktop_lock && -n $owner ]] || fail '--desktop-lock requires the lock script and --owner.'
  else
    [[ ${LPT2302_DESKTOP_LOCKED:-} == 1 ]] || fail 'Use --desktop-lock PATH --owner LABEL for real Windows keys.'
  fi
elif [[ -z $desktop || -z $owner ]]; then
  fail 'Use --desktop NAME --pd-tool PATH --owner LABEL to run on a private desktop.'
fi
if ((${#clipboard_overwrite[@]})) && [[ $scenarios != windows-image || $sizes == *,* || $themes == *,* || -z $desktop_lock ]]; then
  fail '--allow-clipboard-overwrite requires one windows-image case and the desktop lock.'
fi
if [[ $scenarios == x11-attach ]]; then
  [[ $private_xclip == /* && -x $private_xclip ]] || fail 'x11-attach requires --private-xclip /absolute/path/to/xclip'
  if [[ ${LPT2302_XVFB_CHILD:-} != 1 ]]; then
    command -v xvfb-run >/dev/null || fail 'x11-attach requires xvfb-run'
    # The fixture must never enter the Windows or WSLg clipboard.
    exec env -u DISPLAY -u XAUTHORITY -u WAYLAND_DISPLAY \
      TMPDIR=/tmp LPT2302_XVFB_CHILD=1 xvfb-run --auto-servernum --server-args='-screen 0 640x480x24 -nolisten tcp' \
      bash "$here/run.sh" "${original[@]}"
  fi
  [[ ${DISPLAY:-} =~ ^:[0-9]+$ && ${XAUTHORITY:-} =~ ^/tmp/xvfb-run\.[a-zA-Z0-9]+/Xauthority$ && -f $XAUTHORITY ]] ||
    fail 'Private Xvfb display and authority required'
fi
[[ $out == /mnt/[a-z]/* ]] || fail 'The output must be on a Windows-mounted volume.'
[[ -x $stand/bin/herdr-core && -x $stand/pi-dist/node_modules/.bin/pi ]] || fail "The stand lacks bin/herdr-core or pi-dist: $stand"
[[ -f $app ]] || fail "Missing App executable: $app"
[[ -d $repo/node_modules && -d $ide/node_modules && -d $ask/node_modules ]] || fail 'Install the locked dependencies of this checkout and of the Agent IDE and pi-agent-ask checkouts first.'
[[ -d $ide/src/plugins/pi-agent-ide-terminal/src/bridge ]] || fail 'The Agent IDE checkout has no terminal bridge.'
[[ -f $ask/src/gui-bridge.ts ]] || fail "The pi-agent-ask checkout has no GUI bridge: $ask"
[[ -d $paste/herdr/mods ]] || fail "Missing Paste Composer checkout: $paste"
[[ -z $desktop || -x $pd_tool || -f $pd_tool ]] || fail '--desktop needs --pd-tool (the windows-desktops skill private-desktop.sh)'
for tool in node convert identify wslpath flock; do command -v "$tool" >/dev/null || fail "Missing required command: $tool"; done
readonly pi=$stand/pi-dist/node_modules/.bin/pi

if [[ -z $desktop ]]; then
  # In the interactive session: one native run owns the desktop (this harness's lock and the GUI v2 regression runner's lock).
  exec 9>"${XDG_RUNTIME_DIR:-/tmp}/lpt-2302-native.lock"
  flock --nonblock 9 || fail 'Another LPT-2302 native run is active.'
  exec 8>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/stereo-native-regression.lock"
  flock --timeout 900 8 || fail 'Another native GUI v2 run owns the desktop.'
fi

free_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
((free_mb >= 2000)) || fail "Only ${free_mb} MB of memory is available; this run needs about 2 GB."
disk_mb=$(df -Pm "$(dirname -- "$out")" | awk 'NR==2 {print $4}')
((disk_mb >= 2000)) || fail "Only ${disk_mb} MB of free space on the output volume."

mkdir -- "$out" || fail 'Choose a new output directory.'
runtime=$(mktemp -d /tmp/lpt2302.XXXXXXXX)
cleanup() {
  if [[ -x $runtime/bin/hc && -S $runtime/run/core.sock ]]; then "$runtime/bin/hc" server stop || true; fi
  rm -rf -- "$runtime"
}
trap cleanup EXIT

mkdir -m 700 -- "$runtime"/{agent,bin,home,state,work,run} "$runtime/config"
mkdir -- "$runtime/agent/extensions" "$runtime/config/herdr-core" "$runtime/work/preview"
cp -a -- "$stand/pi-agent/extensions/herdr-orchestration" "$runtime/agent/extensions/"
printf 'sleep_after = 0\nnotes = false\n' > "$runtime/config/herdr-core/config.toml"

# The Core wrapper and the environment of every process it starts: no inherited secrets, no user profile.
# SPIKE_ALLOW_DISCONNECT lets the harness cut the extension's connection (the broker's spike-only `ask-test-disconnect`).
env_block="HOME='$runtime/home' USER=\"\$(id -un)\" LOGNAME=\"\$(id -un)\" PATH='$stand/pi-dist/node_modules/.bin:$runtime/bin:/usr/bin:/bin:$(dirname "$(command -v node)")' LANG=C.UTF-8 TERM=xterm-256color TZ=CET-1 \
  XDG_CONFIG_HOME='$runtime/config' XDG_STATE_HOME='$runtime/state' XDG_RUNTIME_DIR='$runtime/run' \
  PI_CODING_AGENT_DIR='$runtime/agent' PI_OFFLINE=1 LPT2253_REQUEST_LOG='$runtime/requests.log' SPIKE_ALLOW_DISCONNECT=1"
if [[ $scenarios == x11-attach ]]; then
  ln -s -- "$private_xclip" "$runtime/bin/xclip"
  convert -size 160x96 gradient:'#155e75-#facc15' -strip "PNG24:$out/x11-fixture.png"
  env -i HOME="$runtime/home" PATH=/usr/bin:/bin DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" \
    "$runtime/bin/xclip" -selection clipboard -t image/png -i < "$out/x11-fixture.png"
  env_block+=" DISPLAY='$DISPLAY' XAUTHORITY='$XAUTHORITY'"
elif [[ $scenarios == windows-image || $scenarios == chords ]]; then
  # Only the Windows image check may invoke the Windows clipboard reader from the isolated Pi.
  powershell=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
  [[ -f $powershell ]] || fail 'Could not locate Windows PowerShell for the image reader.'
  ln -s -- "$powershell" "$runtime/bin/powershell.exe"
  distro=${WSL_DISTRO_NAME:-Ubuntu}
  [[ $distro != *"'"* ]] || fail 'Unsupported WSL distro name.'
  env_block+=" WSL_DISTRO_NAME='$distro'"
  if [[ ${WSL_INTEROP:-} =~ ^/run/WSL/[0-9]+_interop$ ]]; then
    env_block+=" WSL_INTEROP='$WSL_INTEROP'"
  fi
fi
readonly env_block
cat > "$runtime/bin/hc" <<EOF
#!/bin/sh
exec /usr/bin/env -i $env_block \\
  HC_SESSION='${runtime##*/}' HC_SOCKET='$runtime/run/core.sock' HC_BIN='$runtime/bin/hc' '$stand/bin/herdr-core' "\$@"
EOF
chmod 700 -- "$runtime/bin/hc"
: > "$runtime/requests.log"

node --input-type=module -e '
  import { writeFileSync } from "node:fs";
  const [file, repo, paste, ide, ask, provider] = process.argv.slice(1);
  writeFileSync(file, JSON.stringify({ packages: [repo, paste, ide, ask], extensions: [provider],
    defaultProvider: "lpt2253", defaultModel: "scripted", defaultThinkingLevel: "off" }));
' "$runtime/agent/settings.json" "$repo" "$paste" "$ide" "$ask" "$base/provider.ts"
node --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const [file, source] = process.argv.slice(1);
  const { defaults, savePreferences } = await import(pathToFileURL(source).href);
  await savePreferences(file, { ...defaults, showModelUsage: true });
' "$runtime/agent/transcript.json" "$repo/src/preferences.ts"

# --- Seed history: a real Pi session written by real scripted turns (read, bash), saved to a JSONL file. ---------------
work=$runtime/work/preview
printf '{\n  "name": "preview",\n  "version": "1.2.0",\n  "scripts": { "dev": "vite --host 127.0.0.1" }\n}\n' > "$work/package.json"
cat > "$runtime/bin/run-pi" <<EOF
#!/bin/sh
exec /usr/bin/env -i $env_block "\$@"
EOF
chmod 700 -- "$runtime/bin/run-pi"
seed() {
  (cd "$work" && "$runtime/bin/run-pi" "$pi" --no-extensions -ns -np -e "$ide" -e "$base/provider.ts" \
    --model lpt2253/scripted --session "$runtime/seed.jsonl" -p "$1" </dev/null >"$runtime/seed.out" 2>&1) ||
    { sed -n '1,20p' "$runtime/seed.out" >&2; fail "Seeding Pi failed on: $1"; }
}
mkdir -- "$work/src"
printf 'export function App() {\n  return <main>Preview</main>;\n}\n' > "$work/src/App.tsx"
printf 'import { defineConfig } from "vite";\nexport default defineConfig({ server: { port: 5173 } });\n' > "$work/vite.config.ts"
printf '# preview\n\nA small Vite app used for the ask form checks.\n' > "$work/README.md"
printf '# Readout\n' > "$work/READOUT.md"
printf '# Ready\n' > "$work/READY.md"
seed 'tool read {"path":"package.json"}'
seed 'tool read {"path":"src/App.tsx"}'
seed 'tool bash {"command":"ls -la src && wc -l src/App.tsx vite.config.ts README.md"}'
seed 'tool read {"path":"vite.config.ts"}'
seed 'tool bash {"command":"printf \"Build: ready\\nChecks: passed\\n\""}'
seed 'tool read {"path":"README.md"}'
seed 'tool bash {"command":"printf \"%s\\n\" \"> preview@1.2.0 lint\" \"0 problems\""}'
seed 'tool read {"path":"src/App.tsx","offset":1,"limit":2}'
seed 'tool bash {"command":"printf \"%s\\n\" \"typecheck: ok\" \"tests: 12 passed\""}'
seed 'tool read {"path":"package.json"}'
[[ -s $runtime/seed.jsonl ]] || fail 'Pi did not write the seed session.'
cp -- "$runtime/seed.jsonl" "$out/seed-session.jsonl"
: > "$runtime/requests.log"
printf 'Seed session: %s records\n' "$(wc -l < "$runtime/seed.jsonl")"

# --- Stage the real Stereo mod with the staged-only probe; the repository is never patched. -------------------------------
node "$repo/scripts/install-herdr-mod.mjs" "$out/stage" --paste "$paste"
node "$here/stage-probe.mjs" "$out/stage/mods/stereo-view"
[[ -z ${LPT2302_TRACK_FORM:-} ]] || node "$here/stage-form-box.mjs" "$out/stage/mods/stereo-view"

"$runtime/bin/hc" server start
driver=("$(wslpath -w "$here/driver.py")" "$(wslpath -w "$app")" "$(wslpath -w "$out")" "$runtime" "$pi" "${WSL_DISTRO_NAME:-Ubuntu}" "$out"
  --repo "$(wslpath -w "$repo")" --scripts "$here" --base-scripts "$base" --scenarios "$scenarios" --themes "$themes" --sizes "$sizes" "${clipboard_overwrite[@]}")
set +e
if [[ -n $desktop ]]; then
  # A private Win32 desktop of this run's own: no real cursor, foreground window or clipboard is used, so no desktop lock.
  bash "$pd_tool" run --desktop "$desktop" --owner "$owner" --ttl 90m --timeout 80m --propagate-exit \
    --stdout "$(wslpath -w "$out")\\driver.stdout.txt" --stderr "$(wslpath -w "$out")\\driver.stderr.txt" \
    -- "$(wslpath -w "$python")" "${driver[@]}" > "$out/desktop-run.json"
  status=$?
else
  # Windows Python sees the lock marker only when WSL explicitly bridges it.
  visible=(env "WSLENV=${WSLENV:+$WSLENV:}LPT2302_DESKTOP_LOCKED" LPT2302_DESKTOP_LOCKED=1 "$python" "${driver[@]}")
  if [[ -n $desktop_lock ]]; then
    # Core setup and dependency staging have finished; take the lock only for the visible App check.
    bash "$desktop_lock" run --agent "$owner" --issue LPT-2302 --expect 90s -- "${visible[@]}" </dev/null
  else
    "${visible[@]}" </dev/null
  fi
  status=$?
fi
set -e
cp -- "$runtime/requests.log" "$out/model-requests.log" 2>/dev/null || true
printf 'Output: %s\nDriver exit status: %s\n' "$out" "$status"
exit "$status"
