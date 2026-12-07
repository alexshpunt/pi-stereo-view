#!/usr/bin/env bash
# LPT-2252 spike driver. Runs on ZinPC's WSL, in its interactive session, against an isolated App (own HERDR_APP_HOME,
# own HC_SESSION and Core). It never touches another App, Core or Pi session.
#
#   bash run-native.sh --out /mnt/c/.../new-dir --app /mnt/c/.../herdr-app.exe --stand DIR --scenarios open,scroll
set -euo pipefail

readonly here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
readonly root=$(cd -- "$here/../../.." && pwd)
readonly python=${HERDR_NATIVE_PYTHON:-/mnt/c/Users/user/AppData/Local/Programs/Python/Python312/python.exe}

fail() { printf '%s\n' "$*" >&2; exit 1; }

out= app= stand= scenarios=open themes=paper,ink sizes=wide
while (($#)); do
  case $1 in
    --out) out=$2; shift 2 ;;
    --app) app=$2; shift 2 ;;
    --stand) stand=$2; shift 2 ;;
    --scenarios) scenarios=$2; shift 2 ;;
    --themes) themes=$2; shift 2 ;;
    --sizes) sizes=$2; shift 2 ;;
    *) fail "Unknown argument: $1" ;;
  esac
done
[[ -n $out && -n $app && -n $stand ]] || fail 'Usage: run-native.sh --out DIR --app EXE --stand DIR [--scenarios a,b] [--themes paper,ink] [--sizes wide,narrow]'
[[ $out == /mnt/[a-z]/* ]] || fail 'The output must be on a Windows-mounted volume.'
[[ -x $stand/bin/herdr-core ]] || fail "Missing $stand/bin/herdr-core"
mkdir -- "$out" || fail 'Choose a new output directory.'

lock="${XDG_RUNTIME_DIR:-/tmp}/lpt-2252-native.lock"
exec 9>"$lock"
flock --nonblock 9 || fail 'Another LPT-2252 native run owns the desktop.'

runtime=$(mktemp -d /tmp/lpt2252.XXXXXXXX)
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

# Stage the host mod and the popup modules together, as one mod folder.
mkdir -p -- "$out/stage/terminal-spike"
cp -- "$here"/host-mod/* "$out/stage/terminal-spike/"
for f in rpc-terminal-lines.js rpc-terminal-fixture-source.js rpc-terminal-popup.js; do
  cp -- "$root/herdr/mods/stereo-view/$f" "$out/stage/terminal-spike/"
done

"$runtime/bin/hc" server start
"$python" "$(wslpath -w "$here/native_spike.py")" "$(wslpath -w "$app")" "$(wslpath -w "$out")" "$runtime" "Ubuntu" \
  --scenarios "$scenarios" --themes "$themes" --sizes "$sizes" </dev/null

# 1:1 crops of the popup from the native shots (no scaling).
if [[ -f $out/native/crops.tsv ]]; then
  mkdir -p -- "$out/crops"
  while IFS=$'\t' read -r name w h x y; do
    convert "$out/native/$name" -crop "${w}x${h}+${x}+${y}" +repage "$out/crops/$name"
  done < "$out/native/crops.tsv"
fi
