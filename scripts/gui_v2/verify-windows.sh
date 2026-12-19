#!/usr/bin/env bash
# Private-desktop verification for LPT-3061 GUI v2. Run inside an admitted
# Windows/WSL check or private desktop, never against the user's live profile.
set -euo pipefail
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
out=${1:?usage: verify-windows.sh OUTPUT_DIR}
mkdir -p "$out"
out=$(cd "$out" && pwd -P)
powershell=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
win_profile_root=${LPT3061_WINDOWS_SCRATCH:?set LPT3061_WINDOWS_SCRATCH to a private Windows scratch directory (WSL path)}

export LPT3061_MARKER=${LPT3061_MARKER:-"$out/launch.marker"}

cleanup() {
    if [[ -f "$LPT3061_MARKER" ]]; then
        local rt wp
        rt=$(cat "$LPT3061_MARKER")
        mkdir -p "$out/runtime-logs"
        cp -a "$rt/logs/." "$out/runtime-logs/" 2>/dev/null || true
        wp="$win_profile_root/lpt3061-gui-v2-${rt##*-}/profile"
        cp -a "$wp/app.log" "$out/app.log" 2>/dev/null || true
        cp -a "$wp/app.log.err" "$out/app.log.err" 2>/dev/null || true
        cp -a "$wp/render-errors.log" "$out/render-errors.log" 2>/dev/null || true
    fi
    bash "$repo/scripts/gui_v2/launch.sh" cleanup >"$out/cleanup.log" 2>&1 || true
}
trap cleanup EXIT

fail() { echo "VERIFY_FAIL: $*" >&2; exit 1; }

if ! LPT3061_TEST_INPUT=1 bash "$repo/scripts/gui_v2/launch.sh" start --scenario history --speed 80 >"$out/launch.txt" 2>&1; then
    cat "$out/launch.txt"
    fail "launch start failed"
fi
cat "$out/launch.txt"
runtime=$(cat "$LPT3061_MARKER")
run=${runtime##*-}
win_profile="$win_profile_root/lpt3061-gui-v2-$run/profile"
win_profile_w=$(cat "$runtime/win-profile.txt")
win_launch=$(cat "$runtime/win-launch-json.txt")
ps_cli() {
    (cd /mnt/c/Windows/System32 && "$powershell" -NoProfile -NonInteractive -ExecutionPolicy Bypass \
        -File "$(wslpath -w "$win_profile/app-runtime/app-cli.ps1")" -LaunchJson "$win_launch" "$@")
}
if ! bash "$repo/scripts/gui_v2/launch.sh" start-app >"$out/app-start.txt" 2>&1; then
    cat "$out/app-start.txt"
    fail "App did not start"
fi
cat "$out/app-start.txt"

# Canonical adapter hashes from the shared self-check must match the native
# Rune and GPUI renderer self-check records shipped alongside this job.
"$repo/artifacts/linux/lpt3061-gui-v2-host" --fixtures-dir "$repo/fixtures" --self-check >"$out/host-selfcheck.txt"
node - "$out" "$repo" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [out, repo] = process.argv.slice(2);
const parse = (line) => Object.fromEntries([...line.matchAll(/([a-z0-9_]+)=([^\s]+)/g)].map(m => [m[1], m[2]]));
const host = parse(fs.readFileSync(path.join(out, "host-selfcheck.txt"), "utf8").trim());
if (host.gui_v2_adapter !== "lpt-3061-gui-v2-v1") throw new Error("unexpected adapter " + host.gui_v2_adapter);
for (const engine of ["rune", "gpui"]) {
    const file = path.join(repo, "artifacts/windows/lpt3057-" + engine + ".exe-selfcheck.txt");
    const check = parse(fs.readFileSync(file, "utf8").trim());
    if (check.engine !== engine) throw new Error("wrong engine in " + file);
    if (check.gui_v2_adapter !== host.gui_v2_adapter ||
        check.gui_v2_events_hash !== host.gui_v2_events_hash ||
        check.gui_v2_rows_hash !== host.gui_v2_rows_hash ||
        check.events_hash !== host.events_hash) {
        throw new Error("adapter parity mismatch with " + engine);
    }
}
console.log(JSON.stringify({
    adapter: host.gui_v2_adapter,
    events_hash: host.gui_v2_events_hash,
    rows_hash: host.gui_v2_rows_hash,
    renderer_events_hash: host.events_hash,
}));
NODE

# Wait for the companion Playground controls to render.
ps_cli do ui.wait '{"id":"lpt-play","timeout_ms":30000}' >"$out/wait-play.json" || fail "control mod not rendered"
ps_cli do ui.wait '{"id":"lpt-status","timeout_ms":30000}' >"$out/wait-status.json" || fail "control status not rendered"
ps_cli status >"$out/app-status.json"
ps_cli ls >"$out/app-ls.json" || true
sleep 0.75
ps_cli do ui.tree '{"role":"group"}' >"$out/ui-tree-groups.json"
ps_cli do ui.tree '{"role":"button"}' >"$out/ui-tree-buttons.json"

st=$(bash "$repo/scripts/gui_v2/launch.sh" status)
printf '%s\n' "$st" > "$out/broker-status-initial.json"
printf '%s\n' "$st" | node -e '
const fs = require("fs"); const s = JSON.parse(fs.readFileSync(0, "utf8"));
if (s.scenario !== "history") process.exit(1);
if (Math.abs(s.speed - 80) > 0.01) process.exit(2);
if (s.playing) process.exit(3);
if (!(s.rows > 0)) process.exit(4);
if (s.tokens !== 0 || s.maxTokens !== 0) process.exit(5);
console.log(JSON.stringify({scenario: s.scenario, speed: s.speed, playing: s.playing, rows: s.rows, tokens: s.tokens, maxTokens: s.maxTokens, eventsHash: s.eventsHash, rowsHash: s.rowsHash}));
' >"$out/initial-check.json" || { cat "$out/initial-check.json"; fail "initial History/80 tokens per second state check failed"; }

# Capture the initial History view of the real Stereo View renderer.
shot_win="$win_profile_w"'\app-runtime\history.png'
ps_cli shot "$shot_win" >"$out/shot-history.json"
hist_png="$out/history.png"
[[ -f "$win_profile/app-runtime/history.png" ]] || fail "history screenshot missing"
cp "$win_profile/app-runtime/history.png" "$hist_png"
[[ $(stat -c%s "$hist_png") -gt 20000 ]] || fail "history screenshot unexpectedly small"
tesseract "$hist_png" "$out/history-ocr" --psm 11 >"$out/tesseract-history.log" 2>&1 || true
grep -qi 'LPT-3061' "$out/history-ocr.txt" || fail "LPT-3061 control header not visible in native screenshot"
grep -Eqi 'Renderer comparison|Streaming the final turn|Renderer notes' "$out/history-ocr.txt" || fail "synthetic saved-session rows not visible in actual GUI v2 view"

# Drive the Playground controls through the App test surface and confirm the
# broker state changes through the real mod -> isolated Core -> control socket path.
ps_cli do ui.click '{"id":"lpt-streaming"}' >"$out/click-streaming.json"
for _ in $(seq 1 80); do
    st=$(bash "$repo/scripts/gui_v2/launch.sh" status)
    [[ "$st" == *'"scenario":"streaming"'* && "$st" == *'"playing":true'* ]] && break
    sleep 0.25
done
[[ "$st" == *'"scenario":"streaming"'* && "$st" == *'"playing":true'* ]] || fail "Streaming control did not reach broker: $st"
sleep 1.0
ps_cli do ui.tree '{"role":"group"}' >"$out/ui-tree-groups-streaming.json"
ps_cli do ui.click '{"id":"lpt-restart"}' >"$out/click-restart.json"
sleep 0.4
ps_cli do ui.click '{"id":"lpt-speed-20"}' >"$out/click-speed-20.json"
for _ in $(seq 1 60); do
    st=$(bash "$repo/scripts/gui_v2/launch.sh" status)
    [[ "$st" == *'"speed":20.0'* ]] && break
    sleep 0.25
done
[[ "$st" == *'"speed":20.0'* ]] || fail "Speed 20 control did not reach broker: $st"
ps_cli do ui.click '{"id":"lpt-play"}' >"$out/click-play.json"
for _ in $(seq 1 60); do
    st=$(bash "$repo/scripts/gui_v2/launch.sh" status)
    [[ "$st" == *'"playing":true'* ]] && break
    sleep 0.25
done
[[ "$st" == *'"playing":true'* ]] || fail "Play control did not start playback: $st"
ps_cli do ui.click '{"id":"lpt-play"}' >"$out/click-pause.json"
for _ in $(seq 1 60); do
    st=$(bash "$repo/scripts/gui_v2/launch.sh" status)
    [[ "$st" == *'"playing":false'* ]] && break
    sleep 0.25
done
[[ "$st" == *'"playing":false'* ]] || fail "Pause control did not stop playback: $st"
ps_cli do ui.click '{"id":"lpt-speed-160"}' >"$out/click-speed-160.json"
for _ in $(seq 1 60); do
    st=$(bash "$repo/scripts/gui_v2/launch.sh" status)
    [[ "$st" == *'"speed":160.0'* ]] && break
    sleep 0.25
done
[[ "$st" == *'"speed":160.0'* ]] || fail "Speed 160 control did not reach broker: $st"
ps_cli do ui.click '{"id":"lpt-seek-50"}' >"$out/click-seek.json"
sleep 0.5
st=$(bash "$repo/scripts/gui_v2/launch.sh" status)
printf '%s\n' "$st" > "$out/broker-status-streaming.json"
printf '%s\n' "$st" | node -e '
const fs=require("fs"); const s=JSON.parse(fs.readFileSync(0,"utf8"));
if (s.scenario!=="streaming") process.exit(1);
if (Math.abs(s.speed-160)>0.01) process.exit(2);
if (s.playing) process.exit(3);
if (!(s.tokens>0 && s.tokens<s.maxTokens)) process.exit(4);
console.log(JSON.stringify({scenario:s.scenario,speed:s.speed,playing:s.playing,tokens:s.tokens,maxTokens:s.maxTokens,eventsHash:s.eventsHash,rowsHash:s.rowsHash}));
' >"$out/control-check.json" || { cat "$out/control-check.json"; fail "control state check failed"; }

# Pause state screenshot and OCR includes the streaming partial reply.
shot_win="$win_profile_w"'\app-runtime\streaming-paused.png'
ps_cli shot "$shot_win" >"$out/shot-streaming.json"
[[ -f "$win_profile/app-runtime/streaming-paused.png" ]] || fail "streaming screenshot missing"
cp "$win_profile/app-runtime/streaming-paused.png" "$out/streaming-paused.png"
tesseract "$out/streaming-paused.png" "$out/streaming-ocr" --psm 11 >"$out/tesseract-streaming.log" 2>&1 || true
grep -qi 'Streaming' "$out/streaming-ocr.txt" || fail "streaming status not visible in OCR"

# Mixed scenario then History control; both must reach the broker and update
# the companion status line.
ps_cli do ui.click '{"id":"lpt-mixed"}' >"$out/click-mixed.json"
for _ in $(seq 1 80); do
    st=$(bash "$repo/scripts/gui_v2/launch.sh" status)
    [[ "$st" == *'"scenario":"mixed"'* && "$st" == *'"playing":true'* ]] && break
    sleep 0.25
done
[[ "$st" == *'"scenario":"mixed"'* && "$st" == *'"playing":true'* ]] || fail "Mixed control did not reach broker: $st"
printf '%s\n' "$st" > "$out/broker-status-mixed.json"
sleep 0.75
ps_cli do ui.tree '{"role":"group"}' >"$out/ui-tree-groups-mixed.json"
ps_cli do ui.click '{"id":"lpt-history"}' >"$out/click-history.json"
for _ in $(seq 1 80); do
    st=$(bash "$repo/scripts/gui_v2/launch.sh" status)
    [[ "$st" == *'"scenario":"history"'* && "$st" == *'"playing":false'* ]] && break
    sleep 0.25
done
[[ "$st" == *'"scenario":"history"'* && "$st" == *'"playing":false'* ]] || fail "History control did not reach broker: $st"
printf '%s\n' "$st" > "$out/broker-status-history.json"
sleep 0.75
ps_cli do ui.tree '{"role":"group"}' >"$out/ui-tree-groups-history.json"

node - "$out" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const out = process.argv[2];
const readJson = name => JSON.parse(fs.readFileSync(path.join(out, name), "utf8"));
const group = (file, id) => {
  const node = (readJson(file).nodes ?? []).find(item => item.id === id);
  return node ? node.label : null;
};
const gather = file => ({
  status: group(file, "lpt-status"),
  hashes: group(file, "lpt-hashes"),
  frame: group(file, "lpt-frame"),
});
const ui = {
  initial: gather("ui-tree-groups.json"),
  streaming: gather("ui-tree-groups-streaming.json"),
  mixed: gather("ui-tree-groups-mixed.json"),
  history: gather("ui-tree-groups-history.json"),
};
if (!/History/i.test(ui.initial.status ?? "")) throw new Error("History status label missing: " + ui.initial.status);
if (!/Streaming/i.test(ui.streaming.status ?? "")) throw new Error("Streaming status label missing: " + ui.streaming.status);
if (!/Mixed/i.test(ui.mixed.status ?? "")) throw new Error("Mixed status label missing: " + ui.mixed.status);
if (!/History/i.test(ui.history.status ?? "")) throw new Error("History status label missing after switch: " + ui.history.status);
const check = {
  initial: readJson("broker-status-initial.json"),
  streaming: readJson("broker-status-streaming.json"),
  mixed: readJson("broker-status-mixed.json"),
  history: readJson("broker-status-history.json"),
};
// broker hashes for the single renderer-notes fixture session (not the aggregate
// multi-fixture self-check hashes in host-selfcheck.txt).
for (const [name, s] of Object.entries(check)) {
  if (s.adapter !== "lpt-3061-gui-v2-v1") throw new Error(name + " adapter mismatch");
  if (s.eventsHash !== "9eb1bea9eb93e825" || s.rowsHash !== "d7de40e8fc8fbc0d") {
    throw new Error(name + " broker hashes differ from canonical renderer-notes adapter hashes: " + s.eventsHash + " " + s.rowsHash);
  }
}
if (!(ui.streaming.hashes ?? "").includes("9eb1bea9eb93e825") || !(ui.streaming.hashes ?? "").includes("d7de40e8fc8fbc0d")) {
  throw new Error("UI adapter hash line missing canonical hashes");
}
if (!/frameStats/.test(ui.streaming.frame ?? "")) throw new Error("UI frameStats line missing");
const summary = {
  renderer: "actual pinned native Windows Herdr App GUI v2 (GPUI + QuickJS) with unmodified pinned Stereo View mod",
  workload: "synthetic fixture renderer-notes.jsonl, read-only, shared adapter lpt-3061-gui-v2-v1",
  controls: ui,
  broker: check,
  metrics_scope: "frameStats is the Herdr window paint proxy covering all window chrome plus the companion mod, sampled in the companion poll window (250 ms); it is not event->display latency. Renderer CPU/RAM attribution and standalone event->display latency are unavailable in this isolated GUI v2 host. Event counts and replay position come from the isolated broker status over its private control socket.",
  unavailable: ["renderer-only CPU/RAM attribution", "event->display latency", "standalone GPUI frame timing of the pinned mod"],
};
fs.writeFileSync(path.join(out, "measurements.json"), JSON.stringify(summary, null, 2) + "\n");
NODE

# Final app health and renderer error log.
ps_cli status >"$out/app-status-final.json"
node -e '
const fs=require("fs"); const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
if (s.layout!=="lpt3061") { console.error("layout",s.layout); process.exit(1); }
if (!Array.isArray(s.errors) || s.errors.length) { console.error("errors",s.errors); process.exit(2); }
if (s.test_input !== true) { console.error("test_input",s.test_input); process.exit(3); }
console.log(JSON.stringify({layout:s.layout,errors:s.errors,test_input:s.test_input,pid:s.pid}));
' "$out/app-status-final.json" >"$out/app-health.json" || { cat "$out/app-health.json"; fail "App health check failed"; }
for logname in render-errors.log render-errors.log.1; do
    if [[ -s "$win_profile/$logname" ]]; then
        cp "$win_profile/$logname" "$out/$logname"
        fail "renderer errors present in $logname"
    fi
done
# Parity evidence from the broker and the app.
cp "$runtime/logs/adapter-events.jsonl" "$out/adapter-events.jsonl"
cp "$win_profile/app.log" "$out/app.log" 2>/dev/null || true
cp "$win_profile/app.log.err" "$out/app.log.err" 2>/dev/null || true
cp "$runtime/logs/broker.log" "$out/broker.log" 2>/dev/null || true
echo "VERIFY_OK output=$out"
