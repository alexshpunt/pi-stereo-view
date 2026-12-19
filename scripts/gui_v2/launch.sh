#!/usr/bin/env bash
# LPT-3061: isolated Windows GUI v2 replay launcher/cleanup.
# All files it runs are local artifacts from this repository except the pinned
# read-only Herdr App and Stereo View mod, copied unmodified into a scratch home.
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
script_dir="$repo/scripts/gui_v2"
broker_bin="$repo/artifacts/linux/lpt3061-gui-v2-host"
app_exe=${HERDR_APP_EXE:-}
core_bin=${LPT3061_CORE:-$HOME/.local/bin/herdr-core}
powershell=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
win_profile_root=${LPT3061_WINDOWS_SCRATCH:?set LPT3061_WINDOWS_SCRATCH to a private Windows scratch directory (WSL path)}

pinned_app_sha=318b1b3fe92efb45c85a350c0cfb658217229bff3872b69c98ad20b50a1ab726
pinned_core_sha=f43d3543bb0166c0500e6a887e97b97aad2b8c5b6196faba18c72d43f4f8c089
pinned_stereo_rev=016102fb39d4a197104ccc90723700913962e836
pinned_stereo_tree=7e6758ec92e73f53c5f56abc13237000be05eb4b6ed4b0e663e49ee8d6abc29b
patched_stereo_tree=ea750c3e2b27a2b03d355a7427d9bb50fc628433d61d5a9ccfb053bac09905d4
pinned_paste_tree=d70d4c9c8d0551077a0610506a28136efafa08a1a5c4b528a180107141f4312d
stereo_patch_mode=${LPT3061_STEREO_PATCH:-expand-all}
marker=${LPT3061_MARKER:-/tmp/lpt3061-active-current}
installed_mods=${LPT3061_INSTALLED_MODS:-}

fail() { printf 'lpt3061: %s\n' "$*" >&2; exit 1; }

tree_digest() {
    (cd -- "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
}

require_regular() {
    [[ -x "$1" ]] || fail "missing executable: $1"
}

current_runtime() {
    [[ "$marker" != /tmp/lpt3061-current ]] || fail 'refusing the legacy /tmp/lpt3061-current marker; set LPT3061_MARKER to a run-specific path'
    [[ -f "$marker" ]] || fail "no active LPT-3061 launch ($marker missing)"
    local runtime
    runtime=$(cat "$marker")
    [[ -d "$runtime" ]] || fail "stale runtime pointer: $runtime"
    printf '%s' "$runtime"
}

start() {
    local scenario=streaming speed=80 session="$repo/fixtures/renderer-notes.jsonl"
    local local_session=${LPT3061_ALLOW_LOCAL_SESSION:-0}
    local -a extra_sessions=()
    while (($#)); do
        case $1 in
            --scenario) scenario=$2; shift 2 ;;
            --speed) speed=$2; shift 2 ;;
            --session) session=$2; shift 2 ;;
            --allow-local-session) local_session=1; shift ;;
            --sessions-dir) extra_sessions+=("$2"); shift 2 ;;
            *) fail "unknown start argument: $1" ;;
        esac
    done
    case $scenario in streaming|mixed|history) ;; *) fail "invalid scenario: $scenario" ;; esac
    [[ -f "$session" ]] || fail "missing session file"
    [[ "$marker" != /tmp/lpt3061-current ]] || fail 'refusing the legacy /tmp/lpt3061-current marker; set LPT3061_MARKER to a run-specific path'
    local session_canonical fixture_canonical source_label
    session_canonical=$(realpath -- "$session")
    fixture_canonical=$(realpath -- "$repo/fixtures")
    if [[ "$session_canonical" != "$fixture_canonical"/* && "$local_session" != 1 ]]; then
        fail 'refusing a non-fixture session without --allow-local-session / LPT3061_ALLOW_LOCAL_SESSION=1'
    fi
    if [[ "$session_canonical" == "$fixture_canonical"/* ]]; then
        source_label='synthetic fixture; read-only; no Pi process'
    else
        source_label='local saved session; read-only in place; no copy'
    fi
    require_regular "$broker_bin"
    require_regular "$app_exe"
    require_regular "$core_bin"
    require_regular "$powershell"
    [[ -n "$installed_mods" && -d "$installed_mods/stereo-view" && -d "$installed_mods/paste-composer" ]] || fail 'pinned Stereo View mod is not installed'
    local actual_app_sha actual_core_sha
    actual_app_sha=$(sha256sum "$app_exe" | cut -d' ' -f1)
    [[ "$actual_app_sha" == "$pinned_app_sha" ]] || fail "Herdr App SHA mismatch: $actual_app_sha != $pinned_app_sha"
    actual_core_sha=$(sha256sum "$core_bin" | cut -d' ' -f1)
    [[ "$actual_core_sha" == "$pinned_core_sha" ]] || fail "Herdr Core SHA mismatch: $actual_core_sha != $pinned_core_sha"
    local stereo_tree paste_tree original_stereo_tree stereo_source stereo_variant
    original_stereo_tree=$(tree_digest "$installed_mods/stereo-view")
    [[ "$original_stereo_tree" == "$pinned_stereo_tree" ]] || fail "original stereo-view mod tree changed from pin 016102fb: $original_stereo_tree"
    case $stereo_patch_mode in
        expand-all)
            stereo_source="$script_dir/mods/stereo-view-expand-all"
            stereo_tree=$(tree_digest "$stereo_source")
            [[ "$stereo_tree" == "$patched_stereo_tree" ]] || fail "expand-all stereo-view test copy changed: $stereo_tree"
            stereo_variant='GUI v2 016102fb + expand-all patch'
            ;;
        baseline)
            stereo_source="$installed_mods/stereo-view"
            stereo_tree="$original_stereo_tree"
            stereo_variant='GUI v2 016102fb baseline'
            ;;
        *) fail "invalid LPT3061_STEREO_PATCH: $stereo_patch_mode" ;;
    esac
    paste_tree=$(tree_digest "$installed_mods/paste-composer")
    [[ "$paste_tree" == "$pinned_paste_tree" ]] || fail "paste-composer mod tree changed: $paste_tree"

    if [[ -f "$marker" ]]; then
        local old
        old=$(cat "$marker")
        [[ -d "$old" ]] && fail "another LPT-3061 run is active at $old; run cleanup first"
    fi
    local run runtime rpc_socket control_socket
    run=$(head -c 64 /dev/urandom | tr -dc 'A-Za-z0-9' | head -c 6)
    [[ ${#run} -eq 6 ]] || fail 'could not generate run id'
    runtime="/tmp/lpt3061-$run"
    rpc_socket="/tmp/pi-rpc-preview-$run/s"
    control_socket="$runtime/control"
    mkdir -m 700 -p "$runtime"/{bin,home,run,config,state,agent,logs}
    printf 'sleep_after = 0\nnotes = false\n' > "$runtime/config/config.toml"
    printf '%s' "$runtime" > "$marker"
    printf '%s' "$session_canonical" > "$runtime/selected-session.path"
    chmod 600 "$runtime/selected-session.path"

    local wrapper="$runtime/bin/hc"
    cat > "$wrapper" <<EOF
#!/bin/sh
exec /usr/bin/env -i HOME='$runtime/home' USER='root' LOGNAME='root' \\
  PATH='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' \\
  LANG=C.UTF-8 TERM=xterm-256color HC_SESSION='lpt3061-$run' \\
  HC_SOCKET='$runtime/core.sock' HC_NO_AUTOSTART=1 HC_NO_REGISTRY_ENV=1 \\
  HC_BIN='$wrapper' XDG_CONFIG_HOME='$runtime/config' XDG_STATE_HOME='$runtime/state' \\
  XDG_RUNTIME_DIR='$runtime/run' PI_CODING_AGENT_DIR='$runtime/agent' PI_OFFLINE=1 \\
  '$core_bin' "\$@"
EOF
    chmod 700 "$wrapper"

    local win_profile="$win_profile_root/lpt3061-gui-v2-$run/profile"
    rm -rf -- "$win_profile"
    mkdir -p "$win_profile"/{mods,layouts,userProfile,localAppData,roamingAppData,temp}
    cp -a -- "$stereo_source" "$win_profile/mods/stereo-view"
    cp -a -- "$installed_mods/paste-composer" "$win_profile/mods/paste-composer"
    cp -a -- "$script_dir/mods/lpt3061-playground" "$win_profile/mods/lpt3061-playground"
    mkdir -p "$win_profile/app-runtime"
    local copied_stereo copied_paste
    copied_stereo=$(tree_digest "$win_profile/mods/stereo-view")
    copied_paste=$(tree_digest "$win_profile/mods/paste-composer")
    [[ "$copied_stereo" == "$stereo_tree" ]] || fail 'copied stereo-view differs from verified source'
    [[ "$copied_paste" == "$pinned_paste_tree" ]] || fail 'copied paste-composer differs from pin'

    node - "$win_profile" "$rpc_socket" "$control_socket" "$wrapper" "$run" "$stereo_variant" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [profile, rpcSocket, controlSocket, coreWrapper, run, stereoVariant] = process.argv.slice(2);
const write = (file, value) => fs.writeFileSync(path.join(profile, file), JSON.stringify(value, null, 2) + '\n');
write('settings.json', {
  wsl: 'Ubuntu', core: coreWrapper, appearance: 'light',
  theme: { light: 'paper', dark: 'ink' },
  font: 'FiraCode NFM Retina', font_size: 8, font_ligatures: false,
  ui_font: 'Segoe UI', ui_font_size: 9, ui_font_size_unit: 'pt', zoom: 1.1,
  telemetry: false, usage_enabled: false, workflow_enabled: false, sleep_enabled: false,
  default_pane_view: 'tui', clipboard_write: false, copy_on_select: false,
  layouts: { 'lpt3061': {} },
});
write('shared.json', { layout: 'lpt3061', 'frame.welcomed': 'skipped', 'sidebar.view': 'collection' });
write('machines.json', {});
write('quota-profiles.json', { profiles: [] });
write('update-notes.json', { last_run: '0.20.2460', presented: ['0.20.2460'] });
write('window.json', { state: 'windowed', bounds: [40, 40, 1480, 1020] });
write('layouts/lpt3061.json', {
  id: 'root', type: 'column', titlebar: 'system', background: 'canvas',
  terminal_padding: [0, 0],
  children: [
    { id: 'playground-controls', type: 'block', size: { px: 440 },
      content: { mod: 'lpt3061-playground', props: {
        controlSocket,
        openProbe: process.env.LPT3061_OPEN_PROBE === '1',
        stereoVariant,
      } } },
    { id: 'gui-v2-renderer', type: 'block', size: { weight: 1 },
      content: { mod: 'stereo-view', props: {
        view: 'gui-v2', overlay: 'terminal-peek', rpcSocket, rpcMachine: '', rpcReadOnly: false,
      } } },
  ],
});
NODE

    "$wrapper" server start > "$runtime/logs/core-start.log" 2>&1 || true
    for _ in $(seq 1 100); do [[ -S "$runtime/core.sock" ]] && break; sleep 0.1; done
    [[ -S "$runtime/core.sock" ]] || fail 'isolated WSL Core did not start'
    "$wrapper" server status > "$runtime/logs/core-status.json" 2>&1 || true

    local -a session_args=()
    for dir in "${extra_sessions[@]}"; do
        session_args+=(--sessions-dir "$dir")
    done
    (cd "$runtime" && exec "$broker_bin" --session "$session_canonical" \
        --fixtures-dir "$fixture_canonical" "${session_args[@]}" \
        --scenario "$scenario" --speed "$speed" \
        --rpc-socket "$rpc_socket" --control-socket "$control_socket" \
        --source-label "$source_label" --autoplay) \
        > "$runtime/logs/broker.log" 2>&1 &
    echo $! > "$runtime/broker.pid"
    for _ in $(seq 1 100); do [[ -S "$control_socket" && -S "$rpc_socket" ]] && break; sleep 0.1; done
    [[ -S "$control_socket" && -S "$rpc_socket" ]] || fail 'isolated broker did not start'
    node - "$runtime/launch-meta.json" "$actual_app_sha" "$actual_core_sha" "$stereo_tree" "$paste_tree" "$session_canonical" "$fixture_canonical" "$source_label" "$scenario" "$speed" "$marker" "$stereo_variant" "$stereo_patch_mode" <<'NODE'
const fs = require('node:fs');
const [file, appSha, coreSha, stereoTree, pasteTree, session, fixtures, sourceLabel, scenario, speed, marker, stereoVariant, stereoPatch] = process.argv.slice(2);
const local = !session.startsWith(fixtures + '/');
fs.writeFileSync(file, JSON.stringify({
  appSha, coreSha, stereoTree, pasteTree, sourceLabel, scenario, speed: Number(speed), marker,
  stereoVariant, stereoPatch,
  localSession: local, sessionBytes: local ? fs.statSync(session).size : undefined,
}, null, 2) + '\n');
NODE

    local win_profile_w
    win_profile_w=$(wslpath -w "$win_profile")
    local launch_json="$win_profile/app-runtime/launch.json"
    node - "$launch_json" "$win_profile_w" "$(wslpath -w "$app_exe")" "$run" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [file, profile, exe, run] = process.argv.slice(2);
const root = profile.replace(/[\\/]+$/, '');
fs.writeFileSync(file, JSON.stringify({
  appHome: root, exe,
  session: `lpt3061-${run}`,
  localAppData: path.win32.join(root, 'localAppData'), roamingAppData: path.win32.join(root, 'roamingAppData'),
  userProfile: path.win32.join(root, 'userProfile'), tempDir: path.win32.join(root, 'temp'),
  workDir: root,
  pidFile: path.win32.join(root, 'app-runtime', 'app.pid'),
  statusFile: path.win32.join(root, 'app-runtime', 'app-status.json'),
  expectedLayout: 'lpt3061',
  testInput: process.env.LPT3061_TEST_INPUT === '1',
}, null, 2));
NODE
    cp -- "$script_dir/start-app.ps1" "$win_profile/app-runtime/start-app.ps1"
    cp -- "$script_dir/app-cli.ps1" "$win_profile/app-runtime/app-cli.ps1"
    printf '%s' "$(wslpath -w "$launch_json")" > "$runtime/win-launch-json.txt"
    printf '%s' "$win_profile_w" > "$runtime/win-profile.txt"
    printf 'RUN=%s\nRUNTIME=%s\nWIN_PROFILE=%s\nRPC_SOCKET=%s\nCONTROL_SOCKET=%s\nWIN_LAUNCH_JSON=%s\n' \
        "$run" "$runtime" "$win_profile_w" "$rpc_socket" "$control_socket" "$(wslpath -w "$launch_json")"
}

start_app() {
    local runtime win_profile
    runtime=$(current_runtime)
    local win_profile win_profile_w launch_json_w
    win_profile="$win_profile_root/lpt3061-gui-v2-${runtime##*-}/profile"
    win_profile_w=$(wslpath -w "$win_profile")
    [[ -d "$win_profile/app-runtime" ]] || fail 'staged Windows profile missing'
    launch_json_w=$(wslpath -w "$win_profile/app-runtime/launch.json")
    local start_status=0
    if [[ -n ${LPT3061_DESKTOP:-} ]]; then
        local desktop_tool=${LPT3061_DESKTOP_TOOL:?LPT3061_DESKTOP_TOOL is required with LPT3061_DESKTOP}
        local ps_win='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
        "$desktop_tool" run --desktop "$LPT3061_DESKTOP" --join --timeout 120s --propagate-exit -- \
            "$ps_win" -NoProfile -NonInteractive -ExecutionPolicy Bypass \
            -File "$(wslpath -w "$win_profile/app-runtime/start-app.ps1")" \
            -LaunchJson "$launch_json_w" > "$runtime/logs/app-start.log" 2>&1 || start_status=$?
        # start-app.ps1 writes the launched PID and ready status files. The
        # App inherits the private desktop; the wrapper process has exited.
        if grep -q '^APP_STARTED ' "$runtime/logs/app-start.log"; then
            :
        elif [[ -f "$win_profile/app-runtime/app.pid" && -f "$win_profile/app-runtime/app-status.json" ]]; then
            printf 'APP_STARTED pid=%s status=%s\n' "$(tr -d '\r\n' < "$win_profile/app-runtime/app.pid")" "$win_profile_w\\app-runtime\\app-status.json" >> "$runtime/logs/app-start.log"
        fi
    else
        (cd /mnt/c/Windows/System32 && "$powershell" -NoProfile -NonInteractive -ExecutionPolicy Bypass \
            -File "$(wslpath -w "$win_profile/app-runtime/start-app.ps1")" -LaunchJson "$launch_json_w") \
            > "$runtime/logs/app-start.log" 2>&1 || start_status=$?
    fi
    cat "$runtime/logs/app-start.log"
    if [[ $start_status -ne 0 ]] || ! grep -q '^APP_STARTED ' "$runtime/logs/app-start.log"; then
        if [[ ${LPT3061_ALLOW_LOCAL_SESSION:-0} != 1 ]]; then
            for logfile in "$win_profile/render-errors.log" "$win_profile/app.log" "$win_profile/app.log.err"; do
                if [[ -f "$logfile" ]]; then
                    printf '%s:\n' "$logfile" >&2
                    tail -40 "$logfile" >&2 || true
                fi
            done
        fi
        fail "App did not start (status $start_status); see app-start.log"
    fi
    printf 'app_exe=%s\n' "$app_exe"
}

status() {
    local runtime
    runtime=$(current_runtime)
    local control_socket="$runtime/control"
    node - "$control_socket" <<'NODE'
const net = require('node:net');
const socket = process.argv[2];
const c = net.createConnection(socket);
let data = '';
c.setTimeout(3000, () => { console.error('status timeout'); process.exit(1); });
c.on('connect', () => c.end(JSON.stringify({op: 'status'}) + '\n'));
c.on('data', b => data += b);
c.on('end', () => { process.stdout.write(data); });
c.on('error', e => { console.error(e.message); process.exit(1); });
NODE
    echo
}

cleanup() {
    local runtime
    runtime=$(current_runtime)
    local run=${runtime##*-}
    local win_profile="$win_profile_root/lpt3061-gui-v2-$run/profile"
    local pid_file="$win_profile/app-runtime/app.pid"
    if [[ -f "$pid_file" ]]; then
        local app_pid
        app_pid=$(tr -d '\r\n' < "$pid_file")
        if [[ "$app_pid" =~ ^[0-9]+$ ]]; then
            (cd /mnt/c/Windows/System32 && "$powershell" -NoProfile -NonInteractive -Command \
                "Stop-Process -Id $app_pid -Force -ErrorAction SilentlyContinue; Wait-Process -Id $app_pid -Timeout 5 -ErrorAction SilentlyContinue") >/dev/null 2>&1 || true
        fi
    fi
    if [[ -f "$runtime/broker.pid" ]]; then
        kill "$(cat "$runtime/broker.pid")" 2>/dev/null || true
    fi
    if [[ -x "$runtime/bin/hc" ]]; then
        "$runtime/bin/hc" server stop >/dev/null 2>&1 || true
    fi
    pkill -f "lpt3061-$run/core.sock" 2>/dev/null || true
    rm -rf -- "$runtime" 2>/dev/null || true
    local profile="$win_profile_root/lpt3061-gui-v2-$run/profile" p c
    for p in /proc/[0-9]*; do
        c=$(readlink "$p/cwd" 2>/dev/null) || continue
        if [[ "$c" == "$profile" ]] && tr '\0' ' ' < "$p/cmdline" 2>/dev/null | grep -q '^tail -f /dev/null '; then
            kill "${p##*/}" 2>/dev/null || true
        fi
    done
    sleep 0.2
    for _ in 1 2 3 4 5; do
        rm -rf -- "$win_profile_root/lpt3061-gui-v2-$run" 2>/dev/null || true
        [[ ! -e "$win_profile_root/lpt3061-gui-v2-$run" ]] && break
        sleep 1
    done
    if [[ -e "$win_profile_root/lpt3061-gui-v2-$run" ]]; then
        local win_run_w
        win_run_w=$(wslpath -w "$win_profile_root/lpt3061-gui-v2-$run")
        (cd /mnt/c/Windows/System32 && "$powershell" -NoProfile -NonInteractive -Command \
            "Remove-Item -LiteralPath '$win_run_w' -Recurse -Force -ErrorAction SilentlyContinue") >/dev/null 2>&1 || true
        sleep 1
        rm -rf -- "$win_profile_root/lpt3061-gui-v2-$run" 2>/dev/null || true
    fi
    rm -f -- "$marker"
    printf 'CLEANED runtime=%s\n' "$runtime"
}

case ${1:-} in
    start) shift; start "$@" ;;
    start-app) start_app ;;
    status) status ;;
    cleanup) cleanup ;;
    *) printf 'usage: %s {start [--scenario streaming|mixed|history] [--speed N] [--session FILE [--allow-local-session]] [--sessions-dir DIR] | start-app | status | cleanup}\nSet LPT3061_MARKER to a run-specific marker path (never the legacy /tmp/lpt3061-current).\n' "$0" >&2; exit 64 ;;
esac
