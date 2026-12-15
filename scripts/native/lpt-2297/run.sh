#!/usr/bin/env bash
# LPT-2297 native harness: the ask_user form (walking skeleton S) in a real isolated Herdr App.
#
# A real Pi (scripted offline model, no paid model) runs the real pi-agent-ask extension, the Agent IDE terminal bridge, the
# Paste Composer and the real Stereo mod. The scripted agent calls `ask_user` with the "Confirm the print run" question of the
# accepted mockup (variant F, case 11); the harness answers it by real clicks (posted window messages found by the controls'
# accessibility names) and asserts the agent got the answer as a tool result without a prompt.
#
# Runs on ZinPC's WSL, on a private Win32 desktop of its own (--desktop NAME, no desktop lock) or, without it, in the interactive
# Windows session. It owns a scratch runtime under /tmp (own Core, own agent directory), a fresh App profile per case (own
# HERDR_APP_HOME and HC_SESSION) and starts nothing outside them.
#
#   bash run.sh --out /mnt/c/Users/user/lpt2297-run-N --app /mnt/c/Users/user/lpt-2297/app/herdr-app.exe \
#     --stand /home/user/dev/pierdr-gui-review/lpt2139-stand --ide /home/user/dev/pi-agent-ide/checkouts/lpt2297-a \
#     --ask /home/user/dev/pi-agent-ask/checkouts/lpt2297-a [--desktop lpt2297-a --pd-tool PATH/private-desktop.sh --owner TERMINAL] \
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

extra_extension=
out= app= stand= ide= ask= paste= themes=paper,ink sizes=wide,280 desktop= pd_tool= owner=laptop-wsl/t37f scenarios=chain
driver_file=$here/driver.py   # --driver FILE: a later harness that imports this one's Case and helpers (scripts/native/lpt-2300)
while (($#)); do
  case $1 in
    --out) out=$2; shift 2 ;;
    --app) app=$2; shift 2 ;;
    --stand) stand=$2; shift 2 ;;
    --ide) ide=$2; shift 2 ;;
    --ask) ask=$2; shift 2 ;;
    --paste) paste=$2; shift 2 ;;
    --extension) extra_extension=$2; shift 2 ;;
    --themes) themes=$2; shift 2 ;;
    --sizes) sizes=$2; shift 2 ;;
    --scenarios) scenarios=$2; shift 2 ;;
    --driver) driver_file=$2; shift 2 ;;
    --desktop) desktop=$2; shift 2 ;;
    --pd-tool) pd_tool=$2; shift 2 ;;
    --owner) owner=$2; shift 2 ;;
    *) fail "Unknown argument: $1" ;;
  esac
done
[[ -n $out && -n $app && -n $stand && -n $ide && -n $ask ]] || fail 'Usage: run.sh --out DIR --app EXE --stand DIR --ide DIR --ask DIR [--paste DIR] [--desktop NAME --pd-tool private-desktop.sh --owner LABEL] [--themes paper,ink] [--sizes wide,280]'
paste=${paste:-$stand/paste}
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
  exec 9>"${XDG_RUNTIME_DIR:-/tmp}/lpt-2297-native.lock"
  flock --nonblock 9 || fail 'Another LPT-2297 native run is active.'
  exec 8>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/stereo-native-regression.lock"
  flock --timeout 900 8 || fail 'Another native GUI v2 run owns the desktop.'
fi

free_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
((free_mb >= 2000)) || fail "Only ${free_mb} MB of memory is available; this run needs about 2 GB."
disk_mb=$(df -Pm "$(dirname -- "$out")" | awk 'NR==2 {print $4}')
((disk_mb >= 2000)) || fail "Only ${disk_mb} MB of free space on the output volume."

mkdir -- "$out" || fail 'Choose a new output directory.'
runtime=$(mktemp -d "${TMPDIR:-/tmp}/lpt2297.XXXXXXXX")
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
  PI_CODING_AGENT_DIR='$runtime/agent' PI_OFFLINE=1 LPT2253_REQUEST_LOG='$runtime/requests.log' SPIKE_ALLOW_DISCONNECT=1"
cat > "$runtime/bin/hc" <<EOF
#!/bin/sh
exec /usr/bin/env -i $env_block \\
  HC_SESSION='${runtime##*/}' HC_SOCKET='$runtime/run/core.sock' HC_BIN='$runtime/bin/hc' '$stand/bin/herdr-core' "\$@"
EOF
chmod 700 -- "$runtime/bin/hc"
: > "$runtime/requests.log"

node --input-type=module -e '
  import { writeFileSync } from "node:fs";
  const [file, repo, paste, ide, ask, provider, extra] = process.argv.slice(1);
  writeFileSync(file, JSON.stringify({ packages: [repo, paste, ide, ask], extensions: [provider, ...(extra ? [extra] : [])],
    defaultProvider: "lpt2253", defaultModel: "scripted", defaultThinkingLevel: "off" }));
' "$runtime/agent/settings.json" "$repo" "$paste" "$ide" "$ask" "$base/provider.ts" "$extra_extension"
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
if [[ -n ${HERDR_NATIVE_SESSION_FIXTURE:-} ]]; then
  [[ -f $HERDR_NATIVE_SESSION_FIXTURE ]] || fail 'The session fixture does not exist.'
  # The sealed fixture's original cwd may not exist here. Change only the header in a fresh private copy.
  node "$repo/scripts/native/lpt-2461/relocate-fixture.mjs" "$HERDR_NATIVE_SESSION_FIXTURE" "$work/seed.jsonl"
  mv -- "$work/seed.jsonl" "$runtime/seed.jsonl"
else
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
fi
[[ -s $runtime/seed.jsonl ]] || fail 'Pi did not write the seed session.'
# A real-session fixture can contain private history; keep its only copy in the scratch runtime.
if [[ -z ${HERDR_NATIVE_SESSION_FIXTURE:-} ]]; then cp -- "$runtime/seed.jsonl" "$out/seed-session.jsonl"; fi
: > "$runtime/requests.log"
printf 'Seed session: %s records\n' "$(wc -l < "$runtime/seed.jsonl")"

# --- Stage the real Stereo mod with the staged-only probe; the repository is never patched. -------------------------------
node "$repo/scripts/install-herdr-mod.mjs" "$out/stage" --paste "$paste"
node "$here/stage-probe.mjs" "$out/stage/mods/stereo-view"
# A custom driver can add its own probes to this isolated staged copy.
driver_probe=$(dirname -- "$driver_file")/extend-probe.mjs
if [[ -f $driver_probe ]]; then node "$driver_probe" "$out/stage/mods/stereo-view"; fi

"$runtime/bin/hc" server start
driver=("$(wslpath -w "$driver_file")" "$(wslpath -w "$app")" "$(wslpath -w "$out")" "$runtime" "$pi" "${WSL_DISTRO_NAME:-Ubuntu}" "$out"
  --repo "$(wslpath -w "$repo")" --scripts "$here" --base-scripts "$base" --scenarios "$scenarios" --themes "$themes" --sizes "$sizes")
set +e
if [[ -n $desktop ]]; then
  # A private Win32 desktop of this run's own: no real cursor, foreground window or clipboard is used, so no desktop lock.
  join=()
  if [[ ${PI_NATIVE_DESKTOP:-} == "$desktop" ]]; then join=(--join --keep); fi
  bash "$pd_tool" run --desktop "$desktop" --owner "$owner" "${join[@]}" --ttl 90m --timeout 80m --propagate-exit \
    --stdout "$(wslpath -w "$out")\\driver.stdout.txt" --stderr "$(wslpath -w "$out")\\driver.stderr.txt" \
    -- "$(wslpath -w "$python")" "${driver[@]}" > "$out/desktop-run.json"
  status=$?
else
  "$python" "${driver[@]}" </dev/null
  status=$?
fi
set -e
cp -- "$runtime/requests.log" "$out/model-requests.log" 2>/dev/null || true
printf 'Output: %s\nDriver exit status: %s\n' "$out" "$status"
exit "$status"
