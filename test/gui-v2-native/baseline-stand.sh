#!/usr/bin/env bash
# Entry inside a native-runner job with the pinned App source and inputs staged.
set -euo pipefail
: "${PI_NATIVE_WINDOWS_TMP:?native runner required}" "${PI_NATIVE_RESULT_DIR:?native runner required}"
: "${HERDR_STAND_APP_COMMIT:?pin the App commit}" "${HERDR_STAND_CORE_COMMIT:?pin the Core commit}"
: "${HERDR_STAND_BUNDLES_DIR:?stage the Pi source bundles}"

# Add this project's scenario only to the runner-owned App source snapshot.
cp inputs/baseline.ps1 tools/stand/scenarios/baseline.ps1
cp inputs/baseline.provider.json tools/stand/scenarios/baseline.provider.json
bash tools/stand/stand.sh install
cp inputs/baseline-probe.mjs "$PI_NATIVE_WINDOWS_TMP/s/scripts/baseline-probe.mjs"
if [[ -f inputs/candidate.tar.gz ]]; then
  cp inputs/candidate.tar.gz "$PI_NATIVE_WINDOWS_TMP/s/scripts/candidate.tar.gz"
fi
cp inputs/main.tar.gz inputs/main.archive.json "$PI_NATIVE_WINDOWS_TMP/s/plugins/"
export HERDR_STAND_APP_DIR="$PWD/build/app"
export HERDR_STAND_CORE_WINDOWS_DIR="$PWD/build/core-windows"
export HERDR_STAND_CORE_LINUX_DIR="$PWD/build/core-linux"
id="baseline-$(printf %s "$PI_NATIVE_RUN_ID" | sha256sum | cut -c1-12)"
if bash tools/stand/stand.sh run "$id" baseline main; then status=0; else status=$?; fi
runs="$PI_NATIVE_WINDOWS_TMP/s/runs"
cp "$runs/$id.result.json" "$PI_NATIVE_RESULT_DIR/result.json" 2>/dev/null || true
cp "$runs/$id.worker.json" "$PI_NATIVE_RESULT_DIR/worker.json" 2>/dev/null || true
cp "$runs/$id.stdout.txt" "$PI_NATIVE_RESULT_DIR/worker.stdout.txt" 2>/dev/null || true
cp "$runs/$id.stderr.txt" "$PI_NATIVE_RESULT_DIR/worker.stderr.txt" 2>/dev/null || true
if [[ -d "$runs/run-$id" ]]; then
  shopt -s nullglob
  for file in "$runs/run-$id/"*.json "$runs/run-$id/"*.png "$runs/run-$id/"*.log; do
    cp -- "$file" "$PI_NATIVE_RESULT_DIR/"
  done
fi
exit "$status"
