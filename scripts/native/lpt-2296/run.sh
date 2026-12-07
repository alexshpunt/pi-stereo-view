#!/usr/bin/env bash
# LPT-2296 native channel harness: the ask_user bridge (pi-agent-ask <-> broker <-> Stereo mod) in a real isolated Herdr App.
#
# Runs on ZinPC's WSL, in its interactive Windows session (or on a private Windows desktop). It owns a scratch runtime under /tmp
# (own Core, own agent directory), a fresh App profile (own HERDR_APP_HOME and HC_SESSION) and starts nothing outside them.
#
#   bash run.sh --out /mnt/c/Users/user/lpt2296-run-N --app /mnt/c/Users/user/lpt-2268/release/herdr-app.exe \
#     --stand /home/user/dev/pierdr-gui-review/lpt2139-stand --ask /home/user/dev/pierdr-lpt2296/ask-r1 [--theme paper] [--size wide]
#
# Prerequisites: node and ImageMagick in WSL, Windows Python for the driver, the locked dependencies of this checkout and of the
# pi-agent-ask checkout installed, and a stand with bin/herdr-core, pi-dist and paste (see scripts/native/lpt-2253/README.md).
set -euo pipefail

readonly here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
readonly repo=$(cd -- "$here/../../.." && pwd)
readonly python=${HERDR_NATIVE_PYTHON:-/mnt/c/Users/user/AppData/Local/Programs/Python/Python312/python.exe}

fail() { printf '%s\n' "$*" >&2; exit 1; }

out= app= stand= ask= paste= theme=paper size=wide pd= pd_id=
while (($#)); do
  case $1 in
    --pd) pd=$2; shift 2 ;;
    --pd-id) pd_id=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --app) app=$2; shift 2 ;;
    --stand) stand=$2; shift 2 ;;
    --ask) ask=$2; shift 2 ;;
    --paste) paste=$2; shift 2 ;;
    --theme) theme=$2; shift 2 ;;
    --size) size=$2; shift 2 ;;
    *) fail "Unknown argument: $1" ;;
  esac
done
[[ -n $out && -n $app && -n $stand && -n $ask ]] || fail 'Usage: run.sh --out DIR --app EXE --stand DIR --ask DIR [--paste DIR] [--theme paper|ink] [--size wide|280]'
paste=${paste:-$stand/paste}
[[ $out == /mnt/[a-z]/* ]] || fail 'The output must be on a Windows-mounted volume.'
[[ -x $stand/bin/herdr-core && -x $stand/pi-dist/node_modules/.bin/pi ]] || fail "The stand lacks bin/herdr-core or pi-dist: $stand"
[[ -f $app ]] || fail "Missing App executable: $app"
[[ -d $repo/node_modules && -d $ask/node_modules ]] || fail 'Install the locked dependencies of this checkout and of the pi-agent-ask checkout first.'
[[ -f $ask/src/gui-bridge.ts ]] || fail "The pi-agent-ask checkout has no GUI bridge: $ask"
[[ -d $paste/herdr/mods ]] || fail "Missing Paste Composer checkout: $paste"
for tool in node convert identify wslpath flock; do command -v "$tool" >/dev/null || fail "Missing required command: $tool"; done
readonly pi=$stand/pi-dist/node_modules/.bin/pi

# One native run owns the desktop: this harness's lock and the GUI v2 regression runner's lock.
if [[ -z $pd ]]; then
  exec 9>"${XDG_RUNTIME_DIR:-/tmp}/lpt-2296-native.lock"
  flock --nonblock 9 || fail 'Another LPT-2296 native run is active.'
  exec 8>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/stereo-native-regression.lock"
  flock --timeout 120 8 || fail 'Another native GUI v2 run owns the desktop.'
fi

free_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
((free_mb >= 2000)) || fail "Only ${free_mb} MB of memory is available; this run needs about 2 GB."

mkdir -- "$out" || fail 'Choose a new output directory.'
runtime=$(mktemp -d /tmp/lpt2296.XXXXXXXX)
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
readonly env_block="HOME='$runtime/home' USER=\"\$(id -un)\" LOGNAME=\"\$(id -un)\" PATH='$stand/pi-dist/node_modules/.bin:$runtime/bin:/usr/bin:/bin:$(dirname "$(command -v node)")' LANG=C.UTF-8 TERM=xterm-256color TZ=CET-1 \
  XDG_CONFIG_HOME='$runtime/config' XDG_STATE_HOME='$runtime/state' XDG_RUNTIME_DIR='$runtime/run' \
  PI_CODING_AGENT_DIR='$runtime/agent' PI_OFFLINE=1 LPT2296_REQUEST_LOG='$runtime/requests.log' SPIKE_ALLOW_DISCONNECT=1"
cat > "$runtime/bin/hc" <<EOF
#!/bin/sh
exec /usr/bin/env -i $env_block \\
  HC_SESSION='${runtime##*/}' HC_SOCKET='$runtime/run/core.sock' HC_BIN='$runtime/bin/hc' '$stand/bin/herdr-core' "\$@"
EOF
chmod 700 -- "$runtime/bin/hc"
: > "$runtime/requests.log"

node --input-type=module -e '
  import { writeFileSync } from "node:fs";
  const [file, repo, paste, ask, provider] = process.argv.slice(1);
  writeFileSync(file, JSON.stringify({ packages: [repo, paste, ask], extensions: [provider],
    defaultProvider: "lpt2296", defaultModel: "scripted", defaultThinkingLevel: "off" }));
' "$runtime/agent/settings.json" "$repo" "$paste" "$ask" "$here/provider.ts"
node --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const [file, source] = process.argv.slice(1);
  const { defaults, savePreferences } = await import(pathToFileURL(source).href);
  await savePreferences(file, { ...defaults, showModelUsage: true });
' "$runtime/agent/transcript.json" "$repo/src/preferences.ts"
printf '{\n  "name": "preview",\n  "version": "1.2.0"\n}\n' > "$runtime/work/preview/package.json"

# --- Seed: the GUI v2 handoff needs a saved Pi session, so one real scripted turn writes it; each case starts from a copy. ---
cat > "$runtime/bin/run-pi" <<EOF
#!/bin/sh
exec /usr/bin/env -i $env_block "\$@"
EOF
chmod 700 -- "$runtime/bin/run-pi"
(cd "$runtime/work/preview" && "$runtime/bin/run-pi" "$pi" --no-extensions -ns -np -e "$ask" -e "$here/provider.ts" \
  --model lpt2296/scripted --session "$runtime/seed.jsonl" -p 'tool read {"path":"package.json"}' </dev/null >"$runtime/seed.out" 2>&1) ||
  { sed -n '1,20p' "$runtime/seed.out" >&2; fail 'Seeding Pi failed.'; }
[[ -s $runtime/seed.jsonl ]] || fail 'Pi did not write the seed session.'
: > "$runtime/requests.log"

# --- Stage the real Stereo mod with the staged-only probe and the scripted acts; the repository is never patched. ---------
node "$repo/scripts/install-herdr-mod.mjs" "$out/stage" --paste "$paste"
node "$here/stage-probe.mjs" "$out/stage/mods/stereo-view"

"$runtime/bin/hc" server start
set +e
if [[ -n $pd ]]; then
  # The driver runs on a private Win32 desktop (never shown) through the LPT-2296 windows spike's scheduled-task launcher:
  # no real cursor, foreground window or clipboard, so no desktop lock. Needs <pd>/schedule.ps1 and its siblings.
  [[ $pd_id =~ ^lpt-2296-win-[a-z0-9-]{1,30}$ ]] || fail '--pd-id must look like lpt-2296-win-<name>'
  powershell=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
  wpd=$(wslpath -w "$pd")
  node --input-type=module -e '
    import { writeFileSync } from "node:fs";
    const [file, python, driver, ...argv] = process.argv.slice(1);
    writeFileSync(file, JSON.stringify({ python, driver, argv }));
  ' "$pd/$pd_id.config.json" "$(wslpath -w "$python")" "$(wslpath -w "$here/driver.py")" \
    "$(wslpath -w "$app")" "$(wslpath -w "$out")" "$runtime" "$pi" "${WSL_DISTRO_NAME:-Ubuntu}" "$out" \
    --repo "$(wslpath -w "$repo")" --scripts "$here" --theme "$theme" --size "$size"
  rm -f -- "$pd/$pd_id.result.json"
  timeout 90 "$powershell" -NoProfile -ExecutionPolicy Bypass -File "$wpd\\schedule.ps1" -Id "$pd_id" -Operation start </dev/null
  deadline=$((SECONDS + 1200))
  until [[ -e $pd/$pd_id.result.json ]]; do
    ((SECONDS < deadline)) || { printf 'Timed out waiting for the private-desktop run.\n' >&2; break; }
    sleep 3
  done
  timeout 90 "$powershell" -NoProfile -ExecutionPolicy Bypass -File "$wpd\\schedule.ps1" -Id "$pd_id" -Operation stop </dev/null || true
  cat -- "$pd/$pd_id.result.json" 2>/dev/null || true
  code=$(tr -d '\r\n ' < "$pd/$pd_id.result.json" 2>/dev/null | sed -n 's/.*"code":\([0-9]*\).*/\1/p')
  status=${code:-1}
else
  "$python" "$(wslpath -w "$here/driver.py")" "$(wslpath -w "$app")" "$(wslpath -w "$out")" "$runtime" "$pi" "${WSL_DISTRO_NAME:-Ubuntu}" "$out" \
    --repo "$(wslpath -w "$repo")" --scripts "$here" --theme "$theme" --size "$size" </dev/null
  status=$?
fi
set -e
cp -- "$runtime/requests.log" "$out/model-requests.log" 2>/dev/null || true
printf 'Output: %s\nDriver exit status: %s\n' "$out" "$status"
exit "$status"
