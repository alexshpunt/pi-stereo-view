#!/usr/bin/env bash
# Assemble the folders that go to ZinPC: the host mod (host-mod + window-kit modules), the driver and the private-desktop kit.
#   bash stage.sh OUTDIR          -> OUTDIR/mod OUTDIR/driver OUTDIR/pd
# Then copy OUTDIR/* to C:\Users\user\.tmp\lpt-2296\win\ (see README.md).
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
out=${1:?usage: stage.sh OUTDIR}
rm -rf -- "$out"
mkdir -p -- "$out/mod" "$out/driver" "$out/pd"
cp -R -- "$here"/host-mod/. "$out/mod/"
cp -- "$here"/window-kit/*.js "$out/mod/"
cp -R -- "$here"/driver/. "$out/driver/"
cp -- "$here"/private-desktop/* "$out/pd/"
printf 'Staged to %s\n' "$out"
