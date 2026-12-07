#!/usr/bin/env bash
# Runs on ZinPC's WSL (as a start-job.sh job): starts one native run on a private Windows desktop and waits for its result.
#   bash run-native.sh RUN_ID            RUN_ID = lpt-2296-win-<name>; <pd>/RUN_ID.config.json must exist (see README.md)
# The run owns a Win32 desktop that nobody looks at, so it needs no desktop lock. It starts only its own Core and App.
set -euo pipefail
id=${1:?usage: run-native.sh RUN_ID}
[[ $id =~ ^lpt-2296-win-[a-z0-9-]{1,30}$ ]] || { echo "bad run id" >&2; exit 2; }
win=/mnt/c/Users/user/.tmp/lpt-2296/win
pd=$win/pd
ps=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
wpd='C:\Users\user\.tmp\lpt-2296\win\pd'
[[ -f $pd/$id.config.json ]] || { echo "missing $pd/$id.config.json" >&2; exit 2; }
rm -f -- "$pd/$id.result.json"
cleanup() { timeout 90 "$ps" -NoProfile -ExecutionPolicy Bypass -File "$wpd\\schedule.ps1" -Id "$id" -Operation stop < /dev/null || true; }
trap cleanup EXIT
timeout 90 "$ps" -NoProfile -ExecutionPolicy Bypass -File "$wpd\\schedule.ps1" -Id "$id" -Operation start < /dev/null
deadline=$((SECONDS + 1500))
until [[ -e $pd/$id.result.json ]]; do
  ((SECONDS < deadline)) || { echo "timed out waiting for $id" >&2; exit 3; }
  sleep 3
done
cat -- "$pd/$id.result.json"
code=$(tr -d '\r\n ' < "$pd/$id.result.json" | sed -n 's/.*"code":\([0-9]*\).*/\1/p')
exit "${code:-1}"
