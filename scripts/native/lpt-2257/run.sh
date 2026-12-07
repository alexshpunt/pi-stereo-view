#!/usr/bin/env bash
# LPT-2257 native harness: the checks the slice harnesses (LPT-2253..2256) do not cover, in a real isolated Herdr App.
#   kinds   local, SSH Bash and PowerShell terminals together, and their popups (mockup presets "live" and "popup")
#   flood   high output while the dock and a popup are open
#   keys    keyboard and focus: Tab to the dock header, Space/Enter, an item, Esc returns focus
#   switch  the pane view GUI v2 -> TUI -> GUI v2, and popup of one terminal after another
#   tui     the TUI box of Agent IDE in a TUI pane, Agent IDE before the GUI work and now, text and picture
#
# Runs on ZinPC's WSL, in its interactive Windows session. It owns a scratch runtime under /tmp (own Core, own agent
# directory, own loopback sshd), a fresh App profile per case (own HERDR_APP_HOME and HC_SESSION) and starts nothing outside
# them. The PowerShell terminal is a real SSH session to the Windows host of this machine (zinpc-win), running synthetic commands.
#
#   bash run.sh --out /mnt/c/Users/user/lpt2257-run-N --app /mnt/c/Users/user/lpt-2268/release/herdr-app.exe \
#     --stand /home/user/dev/pierdr-gui-review/lpt2139-stand --ide IDE_CHECKOUT [--ide-base IDE_CHECKOUT_BEFORE_THE_GUI_WORK] \
#     [--scenarios kinds,flood,keys,switch,tui] [--themes paper,ink] [--sizes wide,280,hidden] \
#     [--mockup .../index.html --playwright DIR_OF_playwright-core --chrome CHROMIUM_EXE]
#
# Prerequisites: see README.md.
set -euo pipefail

readonly here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
readonly repo=$(cd -- "$here/../../.." && pwd)
readonly python=${HERDR_NATIVE_PYTHON:-/mnt/c/Users/user/AppData/Local/Programs/Python/Python312/python.exe}
readonly win_host=${LPT2257_WINDOWS_HOST:-zinpc-win}
readonly win_dir=${LPT2257_WINDOWS_DIR:-C:/Users/user/lpt2257-ps}

fail() { printf '%s\n' "$*" >&2; exit 1; }

out= app= stand= ide= ide_base= paste= scenarios=kinds,flood,keys,switch,tui themes=paper,ink sizes=wide,280,hidden
mockup= playwright=${LPT2257_PLAYWRIGHT:-} chrome=${LPT2257_CHROME:-} esc_cycles=18
while (($#)); do
  case $1 in
    --mockup) mockup=$2; shift 2 ;;
    --playwright) playwright=$2; shift 2 ;;
    --chrome) chrome=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --app) app=$2; shift 2 ;;
    --stand) stand=$2; shift 2 ;;
    --ide) ide=$2; shift 2 ;;
    --ide-base) ide_base=$2; shift 2 ;;
    --paste) paste=$2; shift 2 ;;
    --scenarios) scenarios=$2; shift 2 ;;
    --themes) themes=$2; shift 2 ;;
    --sizes) sizes=$2; shift 2 ;;
    --esc-cycles) esc_cycles=$2; shift 2 ;;
    *) fail "Unknown argument: $1" ;;
  esac
done
[[ -n $out && -n $app && -n $stand && -n $ide ]] || fail 'Usage: run.sh --out DIR --app EXE --stand DIR --ide DIR [--ide-base DIR] [--paste DIR] [--scenarios kinds,flood,keys,switch,tui] [--themes paper,ink] [--sizes wide,280,hidden]'
paste=${paste:-$stand/paste}
[[ $scenarios != *tui* || -n $ide_base ]] || fail 'The tui scenario needs --ide-base (an Agent IDE checkout from before the terminal bridge, with its dependencies installed).'
[[ $out == /mnt/[a-z]/* ]] || fail 'The output must be on a Windows-mounted volume.'
[[ -x $stand/bin/herdr-core && -x $stand/pi-dist/node_modules/.bin/pi ]] || fail "The stand lacks bin/herdr-core or pi-dist: $stand"
[[ -f $app ]] || fail "Missing App executable: $app"
[[ -d $repo/node_modules && -d $ide/node_modules ]] || fail 'Install the locked dependencies of this checkout and of the Agent IDE checkout first.'
[[ -z $ide_base || -d $ide_base/node_modules ]] || fail 'Install the dependencies of the baseline Agent IDE checkout first.'
[[ -d $ide/src/plugins/pi-agent-ide-terminal/src/bridge ]] || fail 'The Agent IDE checkout has no terminal bridge.'
[[ -d $paste/herdr/mods ]] || fail "Missing Paste Composer checkout: $paste"
for tool in node convert identify wslpath flock ssh ssh-keygen /usr/sbin/sshd; do command -v "$tool" >/dev/null || [[ -x $tool ]] || fail "Missing required command: $tool"; done
readonly pi=$stand/pi-dist/node_modules/.bin/pi

# One native run owns the isolated desktop session: this harness's lock and the GUI v2 regression runner's lock. The visible
# desktop itself is not used (input is posted to the App's own window), so the shared desktop lock is not taken.
exec 9>"${XDG_RUNTIME_DIR:-/tmp}/lpt-2257-native.lock"
flock --nonblock 9 || fail 'Another LPT-2257 native run is active.'
exec 8>"${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/stereo-native-regression.lock"
flock --timeout "${LPT2257_LOCK_WAIT:-1800}" 8 || fail 'Another native GUI v2 run owns the desktop.'

free_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
((free_mb >= 2000)) || fail "Only ${free_mb} MB of memory is available; this run needs about 2 GB."
disk_mb=$(df -Pm "$(dirname -- "$out")" | awk 'NR==2 {print $4}')
((disk_mb >= 2000)) || fail "Only ${disk_mb} MB of free space on the output volume."

mkdir -- "$out" || fail 'Choose a new output directory.'
runtime=$(mktemp -d /tmp/lpt2257.XXXXXXXX)
sshd_pid=
cleanup() {
  [[ -z $sshd_pid ]] || kill "$sshd_pid" 2>/dev/null || true
  if [[ -x $runtime/bin/hc && -S $runtime/run/core.sock ]]; then "$runtime/bin/hc" server stop || true; fi
  if [[ $scenarios == *kinds* || $scenarios == *flood* ]]; then
    ssh -o BatchMode=yes -o ConnectTimeout=15 "$win_host" "Remove-Item -Force -Recurse -Path '${win_dir//\//\\}'" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$runtime"
}
trap cleanup EXIT

mkdir -m 700 -- "$runtime"/{agent,bin,home,state,work,run,ssh} "$runtime/config"
mkdir -- "$runtime/agent/extensions" "$runtime/agent/pi-agent-ide" "$runtime/config/herdr-core" "$runtime/work/preview" "$runtime/work/staging"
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

# --- A private loopback sshd (own host key, own client key) for the SSH Bash terminal; a PowerShell terminal uses the Windows host. ---
ssh-keygen -q -t ed25519 -N '' -f "$runtime/ssh/host"
ssh-keygen -q -t ed25519 -N '' -f "$runtime/ssh/client"
cp -- "$runtime/ssh/client.pub" "$runtime/ssh/authorized_keys"
port=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
cat > "$runtime/ssh/sshd_config" <<EOF
Port $port
ListenAddress 127.0.0.1
HostKey $runtime/ssh/host
PidFile $runtime/ssh/sshd.pid
AuthorizedKeysFile $runtime/ssh/authorized_keys
StrictModes no
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
PermitRootLogin no
LogLevel ERROR
EOF
read -r hkind hkey _ < "$runtime/ssh/host.pub"
printf '[127.0.0.1]:%s %s %s\n' "$port" "$hkind" "$hkey" > "$runtime/ssh/known_hosts"
cat > "$runtime/ssh/ssh_config" <<EOF
Host staging
  HostName 127.0.0.1
  Port $port
  User $(id -un)
  IdentityFile $runtime/ssh/client
  IdentitiesOnly yes
  UserKnownHostsFile $runtime/ssh/known_hosts
  GlobalKnownHostsFile /dev/null
  StrictHostKeyChecking yes
  BatchMode yes
  ControlMaster no
EOF
/usr/sbin/sshd -D -e -f "$runtime/ssh/sshd_config" >"$runtime/ssh/sshd.log" 2>&1 &
sshd_pid=$!
for _ in $(seq 1 50); do ssh -F "$runtime/ssh/ssh_config" -o ConnectTimeout=3 staging true 2>/dev/null && break; sleep 0.2; done
ssh -F "$runtime/ssh/ssh_config" -o ConnectTimeout=3 staging true || { sed -n '1,10p' "$runtime/ssh/sshd.log" >&2; fail 'The private sshd did not come up.'; }
if [[ $scenarios == *kinds* || $scenarios == *flood* ]]; then
  # The Windows OpenSSH default shell of this host is PowerShell.
  ssh -o BatchMode=yes -o ConnectTimeout=15 "$win_host" "New-Item -ItemType Directory -Force -Path '${win_dir//\//\\}' | Out-Null" || fail "Cannot reach the Windows host $win_host over SSH."
fi
node --input-type=module -e '
  import { writeFileSync } from "node:fs";
  const [file, workspace, config, winHost, winDir] = process.argv.slice(1);
  writeFileSync(file, JSON.stringify({ targets: [
    { id: "staging", host: "staging", workspace, configFile: config, os: "linux" },
    { id: winHost, host: winHost, workspace: winDir, os: "windows" } ] }));
' "$runtime/agent/pi-agent-ide/ssh.json" "$runtime/work/staging" "$runtime/ssh/ssh_config" "$win_host" "$win_dir"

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
  --repo "$(wslpath -w "$repo")" --scripts "$here" --scenarios "$scenarios" --themes "$themes" --sizes "$sizes" --esc-cycles "$esc_cycles" \
  --ssh-cwd "ssh://staging$runtime/work/staging" --win-cwd "ssh://$win_host/$win_dir" --ide "$ide" ${ide_base:+--ide-base "$ide_base"} \
  --paste "$paste" </dev/null
status=$?
set -e
cp -- "$runtime/requests.log" "$out/model-requests.log" 2>/dev/null || true
if [[ -n $mockup ]]; then
  if [[ $scenarios == *kinds* ]]; then
    # Mockup preset 1 with its three kinds (local, SSH Bash, PowerShell) beside the native frame of the same three.
    node "$here/compare.mjs" --run "$out" --mockup "$mockup" --themes "$themes" --sizes "$sizes" --suffix -kinds --label 3 \
      ${playwright:+--pw "$playwright"} ${chrome:+--chrome "$chrome"} || printf 'Mockup comparison failed (the native result above is unaffected).\n' >&2
    node "$here/compare-popup.mjs" --run "$out" --mockup "$mockup" --themes "$themes" --sizes "$sizes" \
      ${playwright:+--pw "$playwright"} ${chrome:+--chrome "$chrome"} || printf 'Popup comparison failed (the native result above is unaffected).\n' >&2
  fi
fi
printf 'Output: %s\nDriver exit status: %s\n' "$out" "$status"
exit "$status"
