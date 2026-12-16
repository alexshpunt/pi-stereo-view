#!/usr/bin/env bash
# Run only in a disposable native-check snapshot, never in a working checkout.
set -euo pipefail
[[ $# == 10 ]] || { echo 'Usage: run.sh APP CORE IDE_ARCHIVE ASK_ARCHIVE PASTE ORCHESTRATION PNPM PLUGINS FIXTURE_ARCHIVE STEREO_ARCHIVE' >&2; exit 64; }
: "${PI_NATIVE_DESKTOP:?private desktop required}" "${PI_NATIVE_DESKTOP_TOOL:?}" "${PI_NATIVE_WSL_TMP:?}" "${PI_NATIVE_WINDOWS_TMP:?}" "${PI_NATIVE_RESULT_DIR:?}"
here=$(cd -- "$(dirname -- "$0")" && pwd)
fixture=${9}
stereo=${10}
[[ -f $fixture && $(basename -- "$fixture") == ask-fixture-440990e.tar ]] || { echo 'Expected ask-fixture-440990e.tar' >&2; exit 66; }
[[ -f $stereo ]] || { echo 'Expected full Stereo source archive' >&2; exit 66; }
repo="$PI_NATIVE_WSL_TMP/stereo-ask-baseline"
mkdir -p "$repo"
tar -xf "$stereo" -C "$repo"
[[ -f $repo/package.json && -f $repo/herdr/mods/stereo-view/rpc-preview-view.js ]] || { echo 'Stereo source archive is incomplete' >&2; exit 66; }
tar -xf "$fixture" -C "$repo"
cp -- "$repo/scripts/native/lpt-2904/driver.py" "$repo/scripts/native/lpt-2904/fixture-driver.py"
cp -- "$here/driver.py" "$repo/scripts/native/lpt-2904/driver.py"
cp -- "$here/extend-probe.mjs" "$repo/scripts/native/lpt-2904/extend-probe.mjs"
# The fixture normally treats the custom driver's probe as optional. Require it.
node "$here/wire-fixture.mjs" "$repo"
export PI_LPT2904_SCENARIOS=short,single-150ms
exec bash "$repo/scripts/native/lpt-2904/run.sh" "${@:1:8}"
