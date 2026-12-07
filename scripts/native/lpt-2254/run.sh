#!/usr/bin/env bash
# LPT-2254 native harness: one live local terminal pinned in the GUI v2 Activity dock, in a real isolated Herdr App.
#
# Runs on ZinPC's WSL, in its interactive Windows session. It owns a scratch runtime under /tmp (own Core, own agent
# directory), a fresh App profile per case (own HERDR_APP_HOME and HC_SESSION) and starts nothing outside them.
#
#   bash run.sh --out /mnt/c/Users/user/lpt2254-run-N --app /mnt/c/Users/user/lpt-2268/release/herdr-app.exe \
#     --stand /home/user/dev/pierdr-gui-review/lpt2139-stand [--scenarios live,reconnect,finish] [--themes paper,ink] [--sizes wide,280] \
#     [--mockup /path/to/pierdr/mockups/background-terminals/index.html --playwright DIR_OF_playwright-core --chrome CHROMIUM_EXE]
#
# Prerequisites: see README.md.
set -euo pipefail

readonly here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
readonly repo=$(cd -- "$here/../../.." && pwd)
readonly python=${HERDR_NATIVE_PYTHON:-/mnt/c/Users/user/AppData/Local/Programs/Python/Python312/python.exe}

fail() { printf '%s\n' "$*" >&2; exit 1; }

out= app= stand= ide=/home/user/dev/pi-agent-ide/checkouts/lpt2254-a paste= scenarios=live,reconnect,finish themes=paper,ink sizes=wide,280
mockup= playwright=${LPT2254_PLAYWRIGHT:-} chrome=${LPT2254_CHROME:-}
while (($#)); do
  case $1 in
    --mockup) mockup=$2; shift 2 ;;
    --playwright) playwright=$2; shift 2 ;;
    --chrome) chrome=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --app) app=$2; shift 2 ;;
    --stand) stand=$2; shift 2 ;;
    --ide) ide=$2; shift 2 ;;
    --paste) paste=$2; shift 2 ;;
    --scenarios) scenarios=$2; shift 2 ;;
    --themes) themes=$2; shift 2 ;;
    --sizes) sizes=$2; shift 2 ;;
    *) fail "Unknown argument: $1" ;;
  esac
done
[[ -n $out && -n $app && -n $stand ]] || fail 'Usage: run.sh --out DIR --app EXE --stand DIR [--ide DIR] [--paste DIR] [--scenarios live,reconnect,finish] [--themes paper,ink] [--sizes wide,280]'
paste=${paste:-$stand/paste}
[[ $out == /mnt/[a-z]/* ]] || fail 'The output must be on a Windows-mounted volume.'
[[ -x $stand/bin/herdr-core && -x $stand/pi-dist/node_modules/.bin/pi ]] || fail "The stand lacks bin/herdr-core or pi-dist: $stand"
[[ -f $app ]] || fail "Missing App executable: $app"
[[ -d $repo/node_modules && -d $ide/node_modules ]] || fail 'Install the locked dependencies of this checkout and of the Agent IDE checkout first.'
[[ -d $ide/src/plugins/pi-agent-ide-terminal/src/bridge ]] || fail 'The Agent IDE checkout has no terminal bridge (needs develop with LPT-2252, PRs #1148 and #1149).'
[[ -d $paste/herdr/mods ]] || fail "Missing Paste Composer checkout: $paste"
for tool in node convert identify wslpath flock; do command -v "$tool" >/dev/null || fail "Missing required command: $tool"; done
readonly pi=$stand/pi-dist/node_modules/.bin/pi

# One native run owns the desktop: this harness's lock and the GUI v2 regression runner's lock.
exec 9>"${XDG_RUNTIME_DIR:-/tmp}/lpt-2254-native.lock"
flock --nonblock 9 || fail 'Another LPT-2254 native run is active.'
readonly desktop_lock=${LPT2254_DESKTOP_LOCK:-/home/user/.tmp/pi-worker/locks/cua-windows-desktop.lock}
exec 8>"$desktop_lock"
flock --timeout "${LPT2254_LOCK_WAIT:-120}" 8 || fail 'Another native run owns the desktop.'
# Label the hold for the other agents: who, which issue, since when. Removed with the lock.
printf '%s LPT-2254 %s\n' "${LPT2254_HOLDER:-laptop-wsl/t35f}" "$(date -u +%FT%TZ)" > "$desktop_lock.holder"

free_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
((free_mb >= 2000)) || fail "Only ${free_mb} MB of memory is available; this run needs about 2 GB."
disk_mb=$(df -Pm "$(dirname -- "$out")" | awk 'NR==2 {print $4}')
((disk_mb >= 2000)) || fail "Only ${disk_mb} MB of free space on the output volume."

mkdir -- "$out" || fail 'Choose a new output directory.'
runtime=$(mktemp -d /tmp/lpt2254.XXXXXXXX)
cleanup() {
  rm -f -- "$desktop_lock.holder"
  if [[ -x $runtime/bin/hc && -S $runtime/run/core.sock ]]; then "$runtime/bin/hc" server stop || true; fi
  rm -rf -- "$runtime"
}
trap cleanup EXIT

mkdir -m 700 -- "$runtime"/{agent,bin,home,state,work,run} "$runtime/config"
mkdir -- "$runtime/agent/extensions" "$runtime/config/herdr-core" "$runtime/work/preview"
cp -a -- "$stand/pi-agent/extensions/herdr-orchestration" "$runtime/agent/extensions/"
printf 'sleep_after = 0\nnotes = false\n' > "$runtime/config/herdr-core/config.toml"

# The Core wrapper and the environment of every process it starts: no inherited secrets, no user profile.
readonly env_block="HOME='$runtime/home' USER=\"\$(id -un)\" LOGNAME=\"\$(id -un)\" PATH='$stand/pi-dist/node_modules/.bin:$runtime/bin:/usr/bin:/bin:$(dirname "$(command -v node)")' LANG=C.UTF-8 TERM=xterm-256color TZ=CET-1 \
  XDG_CONFIG_HOME='$runtime/config' XDG_STATE_HOME='$runtime/state' XDG_RUNTIME_DIR='$runtime/run' \
  PI_CODING_AGENT_DIR='$runtime/agent' PI_OFFLINE=1 LPT2254_REQUEST_LOG='$runtime/requests.log'"
cat > "$runtime/bin/hc" <<EOF
#!/bin/sh
exec /usr/bin/env -i $env_block \\
  HC_SESSION='${runtime##*/}' HC_SOCKET='$runtime/run/core.sock' HC_BIN='$runtime/bin/hc' '$stand/bin/herdr-core' "\$@"
EOF
chmod 700 -- "$runtime/bin/hc"
: > "$runtime/requests.log"

node --input-type=module -e '
  import { writeFileSync } from "node:fs";
  const [file, repo, paste, ide, provider] = process.argv.slice(1);
  writeFileSync(file, JSON.stringify({ packages: [repo, paste, ide], extensions: [provider],
    defaultProvider: "lpt2254", defaultModel: "scripted", defaultThinkingLevel: "off" }));
' "$runtime/agent/settings.json" "$repo" "$paste" "$ide" "$here/provider.ts"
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
  (cd "$work" && "$runtime/bin/run-pi" "$pi" --no-extensions -ns -np -e "$ide" -e "$here/provider.ts" \
    --model lpt2254/scripted --session "$runtime/seed.jsonl" -p "$1" </dev/null >"$runtime/seed.out" 2>&1) ||
    { sed -n '1,20p' "$runtime/seed.out" >&2; fail "Seeding Pi failed on: $1"; }
}
mkdir -- "$work/src"
printf 'export function App() {\n  return <main>Preview</main>;\n}\n' > "$work/src/App.tsx"
printf 'import { defineConfig } from "vite";\nexport default defineConfig({ server: { port: 5173 } });\n' > "$work/vite.config.ts"
printf '# preview\n\nA small Vite app used for the terminal dock checks.\n' > "$work/README.md"
# Enough turns that the Activity history scrolls under the dock (the dock steals height from it).
seed 'tool read {"path":"package.json"}'
seed 'tool read {"path":"src/App.tsx"}'
seed 'tool bash {"command":"ls -la src && wc -l src/App.tsx vite.config.ts README.md"}'
seed 'tool read {"path":"vite.config.ts"}'
seed 'tool bash {"command":"printf \"Build: ready\\nChecks: passed\\n\""}'
seed 'tool read {"path":"README.md"}'
seed 'tool bash {"command":"printf \"%s\\n\" \"> preview@1.2.0 lint\" \"0 problems\""}'
seed 'tool bash {"command":"node --version && npm --version"}'
seed 'tool read {"path":"src/App.tsx","offset":1,"limit":2}'
seed 'tool bash {"command":"printf \"%s\\n\" \"typecheck: ok\" \"tests: 12 passed\""}'
seed 'tool bash {"command":"ls"}'
seed 'tool read {"path":"package.json"}'
[[ -s $runtime/seed.jsonl ]] || fail 'Pi did not write the seed session.'
cp -- "$runtime/seed.jsonl" "$out/seed-session.jsonl"
printf 'Seed session: %s records\n' "$(wc -l < "$runtime/seed.jsonl")"

# --- Stage the real Stereo mod with the staged-only probe; the repository is never patched. -----------------------------
node "$repo/scripts/install-herdr-mod.mjs" "$out/stage" --paste "$paste"
node "$here/stage-probe.mjs" "$out/stage/mods/stereo-view"

"$runtime/bin/hc" server start
set +e
"$python" "$(wslpath -w "$here/driver.py")" "$(wslpath -w "$app")" "$(wslpath -w "$out")" "$runtime" "$pi" "${WSL_DISTRO_NAME:-Ubuntu}" "$out" \
  --repo "$(wslpath -w "$repo")" --scripts "$here" --scenarios "$scenarios" --themes "$themes" --sizes "$sizes" </dev/null
status=$?
set -e
cp -- "$runtime/requests.log" "$out/model-requests.log" 2>/dev/null || true
if [[ -n $mockup && $scenarios == *live* ]]; then
  # Mockup references (headless Chromium, same DIP size as the native pane) and the side-by-side images.
  node "$here/compare.mjs" --run "$out" --mockup "$mockup" --themes "$themes" --sizes "$sizes" \
    ${playwright:+--pw "$playwright"} ${chrome:+--chrome "$chrome"} || printf 'Mockup comparison failed (the native result above is unaffected).\n' >&2
fi
if [[ -n $mockup && $scenarios == *stack* ]]; then
  # The mockup's main state has three cards: compare it with the native frame of three live shells.
  node "$here/compare.mjs" --run "$out" --mockup "$mockup" --themes "$themes" --sizes "$sizes" --label stack-3 \
    ${playwright:+--pw "$playwright"} ${chrome:+--chrome "$chrome"} || printf 'Mockup comparison failed (the native result above is unaffected).\n' >&2
fi
if [[ -n $mockup && $scenarios == *popup* ]]; then
  # The popup of the mockup (preset 2) in the same states, beside the native popup crops.
  node "$here/compare-popup.mjs" --run "$out" --mockup "$mockup" --themes "$themes" --sizes "$sizes" \
    ${playwright:+--pw "$playwright"} ${chrome:+--chrome "$chrome"} || printf 'Popup comparison failed (the native result above is unaffected).\n' >&2
fi
printf 'Output: %s\nDriver exit status: %s\n' "$out" "$status"
exit "$status"
