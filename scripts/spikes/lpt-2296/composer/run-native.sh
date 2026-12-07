#!/usr/bin/env bash
# LPT-2296 composer spike driver. Runs on ZinPC's WSL, in its interactive session, against an isolated App (own
# HERDR_APP_HOME, own HC_SESSION and Core). It never touches another App, Core or Pi session.
#
#   bash run-native.sh --out /mnt/c/.../new-dir --app /mnt/c/.../herdr-app.exe --stand DIR --paste DIR \
#       --scenarios modes,window,race,remount --themes paper,ink --sizes wide,narrow,hidden
#
# --stand  a dir with bin/herdr-core (the fixture Core)
# --paste  a pi-agent-paste checkout (the paste-composer mod with the answer mode)
# The `chords` scenario sends real key chords (SendInput) and needs the desktop lock: see README.md.
set -euo pipefail

readonly here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
readonly root=$(cd -- "$here/../../../.." && pwd)
readonly python=${HERDR_NATIVE_PYTHON:-/mnt/c/Users/user/AppData/Local/Programs/Python/Python312/python.exe}

fail() { printf '%s\n' "$*" >&2; exit 1; }

out= app= stand= paste= scenarios=modes themes=paper,ink sizes=wide pdsh=
while (($#)); do
  case $1 in
    --pd) pdsh=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --app) app=$2; shift 2 ;;
    --stand) stand=$2; shift 2 ;;
    --paste) paste=$2; shift 2 ;;
    --scenarios) scenarios=$2; shift 2 ;;
    --themes) themes=$2; shift 2 ;;
    --sizes) sizes=$2; shift 2 ;;
    *) fail "Unknown argument: $1" ;;
  esac
done
[[ -n $out && -n $app && -n $stand && -n $paste ]] || fail 'Usage: run-native.sh --out DIR --app EXE --stand DIR --paste DIR [--scenarios a,b] [--themes paper,ink] [--sizes wide,narrow,hidden]'
[[ $out == /mnt/[a-z]/* ]] || fail 'The output must be on a Windows-mounted volume.'
[[ -x $stand/bin/herdr-core ]] || fail "Missing $stand/bin/herdr-core"
[[ -f $paste/herdr/mods/paste-composer/answer-route.js ]] || fail "No answer mode in $paste"
mkdir -- "$out" || fail 'Choose a new output directory.'

lock="${XDG_RUNTIME_DIR:-/tmp}/lpt-2296-native.lock"
exec 9>"$lock"
flock --nonblock 9 || fail 'Another LPT-2296 native run owns the desktop.'

runtime=$(mktemp -d /tmp/lpt2296.XXXXXXXX)
cleanup() {
  if [[ -x $runtime/bin/hc && -S $runtime/run/core.sock ]]; then "$runtime/bin/hc" server stop || true; fi
  rm -rf -- "$runtime"
}
trap cleanup EXIT

mkdir -m 700 -- "$runtime"/{bin,home,state,work,run} "$runtime/config"
mkdir -- "$runtime/config/herdr-core"
printf 'sleep_after = 0\nnotes = false\n' > "$runtime/config/herdr-core/config.toml"
cat > "$runtime/bin/hc" <<EOF
#!/bin/sh
exec /usr/bin/env -i HOME='$runtime/home' USER="\$(id -un)" LOGNAME="\$(id -un)" PATH='/usr/bin:/bin' LANG=C.UTF-8 TERM=xterm-256color \\
  HC_SESSION='${runtime##*/}' HC_SOCKET='$runtime/run/core.sock' HC_BIN='$runtime/bin/hc' \\
  XDG_CONFIG_HOME='$runtime/config' XDG_STATE_HOME='$runtime/state' XDG_RUNTIME_DIR='$runtime/run' '$stand/bin/herdr-core' "\$@"
EOF
chmod 700 -- "$runtime/bin/hc"

# Stage one mod folder: the host, the real paste composer (with the answer mode), the route and the typography.
stage="$out/stage/composer-spike"
mkdir -p -- "$stage"
cp -- "$here"/host-mod/* "$stage/"
cp -r -- "$paste/herdr/mods/paste-composer" "$stage/paste-composer"
cp -- "$root/herdr/mods/stereo-view/composer-route.js" "$root/herdr/mods/stereo-view/rpc-typography.js" "$stage/"
{
  printf 'app %s\n' "$app"
  printf 'app-sha256 %s\n' "$(sha256sum -- "$app" | cut -c1-16)"
  printf 'paste %s\n' "$(git -C "$paste" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  printf 'stereo %s\n' "$(git -C "$root" rev-parse --short HEAD 2>/dev/null || echo unknown)"
} > "$out/build.txt"

pdargs=()
if [[ -n $pdsh ]]; then
  # The App runs on this run's own private desktop: no desktop lock; posted input only (no chords).
  pdargs=(--pd-tool "$(bash "$pdsh" exe | tr -d '\r\n')" --pd-name "lpt2296-${out##*/}" --pd-owner "${PD_OWNER:-laptop-wsl/t362}")
fi

"$runtime/bin/hc" server start
"$python" "$(wslpath -w "$here/native_spike.py")" "$(wslpath -w "$app")" "$(wslpath -w "$out")" "$runtime" "Ubuntu" \
  --scenarios "$scenarios" --themes "$themes" --sizes "$sizes" "${pdargs[@]}" </dev/null

# 1:1 crops (no scaling) of the lower part of each shot, where the composer is.
if [[ -f $out/native/crops.tsv ]]; then
  mkdir -p -- "$out/crops"
  while IFS=$'\t' read -r name w h x y; do
    convert "$out/native/$name" -crop "${w}x${h}+${x}+${y}" +repage "$out/crops/$name"
  done < "$out/native/crops.tsv"
fi
