#!/usr/bin/env bash
set -euo pipefail
umask 077
repo=$(cd "$(dirname "$0")/../.." && pwd -P)
app=${HERDR_APP_EXE:?supply pinned Windows executable as WSL path}
core=${PLAIN_CORE:?supply pinned WSL Core}
reader=${PLAIN_READER:?supply versioned plain binary}
[[ $(sha256sum "$app" | cut -d' ' -f1) == 318b1b3fe92efb45c85a350c0cfb658217229bff3872b69c98ad20b50a1ab726 ]]
[[ $(sha256sum "$core" | cut -d' ' -f1) == f43d3543bb0166c0500e6a887e97b97aad2b8c5b6196faba18c72d43f4f8c089 ]]
case ${1:-} in
  proof)
    : "${PI_NATIVE_WINDOWS_TMP:?}" "${PI_NATIVE_DESKTOP:?}" "${PI_NATIVE_DESKTOP_TOOL:?}" "${PI_NATIVE_RESULT_DIR:?}"
    base=$PI_NATIVE_WINDOWS_TMP
    sessions=$(mktemp -d "${PI_NATIVE_WINDOWS_TMP}/plain-proof-XXXXXXXX")
    cp "$repo/fixtures/renderer-notes.jsonl" "$sessions/"
    selected=$sessions/renderer-notes.jsonl
    ;;
  reviewed)
    [[ ${PLAIN_REVIEWED:-} == launch-isolated && $2 == --session && $4 == --sessions-dir && $# == 5 ]]
    base=${PLAIN_WINDOWS_TEMP:?}
    sessions=$(realpath "$5")
    selected=$(realpath "$3")
    [[ $selected == "$sessions"/* && -f $selected && $selected == *.jsonl ]]
    ;;
  *) exit 64;;
esac
rt=$(mktemp -d /tmp/plain3061-XXXXXXXX)
id=${rt##*/}
profile=$base/$id
mkdir "$profile"
mkdir -p "$profile"/{layouts,mods,user,local,roaming,temp} "$rt"/{bin,home,state,config,agent,run}
cp -r "$repo/scripts/plain/mod" "$profile/mods/plain"
cp "$repo/scripts/plain/sample.ps1" "$repo/scripts/gui_v2/"{start-app,app-cli}.ps1 "$profile/"
install -m700 "$reader" "$rt/bin/plain"
install -m700 "$core" "$rt/bin/core"
printf 'sleep_after = 0\nnotes = false\n' > "$rt/config/config.toml"
cat > "$rt/bin/hc" <<EOF
#!/bin/sh
exec /usr/bin/env -i HOME='$rt/home' PATH='/usr/local/bin:/usr/bin:/bin' LANG=C.UTF-8 TERM=xterm-256color HC_SESSION='$id' HC_SOCKET='$rt/core.sock' HC_NO_AUTOSTART=1 HC_NO_REGISTRY_ENV=1 HC_BIN='$rt/bin/hc' XDG_CONFIG_HOME='$rt/config' XDG_STATE_HOME='$rt/state' XDG_RUNTIME_DIR='$rt/run' PI_CODING_AGENT_DIR='$rt/agent' PI_OFFLINE=1 '$rt/bin/core' "\$@"
EOF
chmod 700 "$rt/bin/hc"
win=$(wslpath -w "$profile")
printf '%s\n' "$profile" > "$rt/profile.path"
printf 'Isolated run: %s\nProfile: %s\n' "$rt" "$profile"
node - "$rt" "$profile" "$win" "$(wslpath -w "$app")" "$id" "$selected" "$sessions" "$1" <<'NODE'
const fs = require('fs');
const [root,dir,win,exe,session,selected,sessions,mode]=process.argv.slice(2);
const write=(file,data)=>fs.writeFileSync(`${dir}/${file}.json`,JSON.stringify(data));
write('settings',{wsl:process.env.WSL_DISTRO_NAME || 'Ubuntu',core:`${root}/bin/hc`,appearance:'light',ui_font:'Segoe UI',zoom:1,telemetry:false,usage_enabled:false,sleep_enabled:false,workflow_enabled:false,clipboard_write:false,copy_on_select:false,layouts:{plain:{}}});
write('shared',{layout:'plain','frame.welcomed':'skipped'});
write('machines',{});
write('quota-profiles',{profiles:[]});
write('update-notes',{last_run:'0.20.2460',presented:['0.20.2460']});
write('window',{state:'windowed',bounds:[20,20,1480,912]});
const props={reader:`${root}/bin/plain`,args:['--session',selected,'--sessions-dir',sessions],sampler:`${win}\\sample.ps1`};
write('layouts/plain',{id:'root',type:'column',titlebar:'system',background:'canvas',terminal_padding:[0,0],children:[{id:'viewer',type:'block',size:{weight:1},content:{mod:'plain',props}}]});
write('launch',{appHome:win,exe,session,localAppData:`${win}\\local`,roamingAppData:`${win}\\roaming`,userProfile:`${win}\\user`,tempDir:`${win}\\temp`,workDir:win,pidFile:`${win}\\app.pid`,statusFile:`${win}\\status.json`,expectedLayout:'plain',testInput:mode==='proof'});
NODE
if [[ $1 == proof ]]; then
  cleanup() {
    cp "$profile"/{app.log,app.log.err,render-errors.log,status.json,plain.png} "$PI_NATIVE_RESULT_DIR/" 2>/dev/null || true
    "$rt/bin/hc" server stop || true
    rm -rf -- "$rt"
  }
  trap cleanup EXIT
fi
"$rt/bin/hc" server start
[[ -S $rt/core.sock ]]
if [[ $1 == reviewed ]]; then
  cd /mnt/c/Windows/System32
  exec ./WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$win\start-app.ps1" -LaunchJson "$win\launch.json"
fi
run() {
  "$PI_NATIVE_DESKTOP_TOOL" run --desktop "$PI_NATIVE_DESKTOP" --join --timeout 100s --propagate-exit -- 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$win\\$1.ps1" -LaunchJson "$win\launch.json" "${@:2}"
}
run start-app || { run app-cli shot "$win\plain.png"; exit 1; }
test -s "$profile/app.pid"
run app-cli do ui.wait '{"id":"loaded","timeout_ms":12000}' || true
run app-cli do ui.click '{"id":"history"}'
run app-cli do ui.wait '{"id":"complete","timeout_ms":15000}'
run app-cli shot "$win\plain.png"
test -s "$profile/plain.png"
