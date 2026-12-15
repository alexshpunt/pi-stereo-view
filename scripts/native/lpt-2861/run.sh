#!/usr/bin/env bash
# Run inside native-check.mjs only: all processes, runtime files, and output are private to the job.
set -euo pipefail
[[ $# == 6 ]] || { echo 'Usage: run.sh APP_EXE CORE_BIN IDE_DIR ASK_DIR PASTE_DIR ORCHESTRATION_DIR' >&2; exit 64; }
app=$1 core=$2 ide=$3 ask=$4 paste=$5 orchestration=$6
: "${PI_NATIVE_DESKTOP:?native-check private desktop required}" "${PI_NATIVE_DESKTOP_TOOL:?}" "${PI_NATIVE_WSL_TMP:?}" "${PI_NATIVE_WINDOWS_TMP:?}" "${PI_NATIVE_RESULT_DIR:?}"
repo=$(cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$repo"
for path in "$app" "$core" "$ide" "$ask" "$paste" "$orchestration"; do [[ -e $path ]] || { echo "Missing required input: $path" >&2; exit 66; }; done
# The stand is job-owned. Only binaries/code from the inputs are linked; no profile or live state is used.
export TMPDIR="$PI_NATIVE_WSL_TMP"
stand="$PI_NATIVE_WSL_TMP/stand"
mkdir -p "$stand/bin" "$stand/pi-dist" "$stand/pi-agent/extensions" "$PI_NATIVE_RESULT_DIR"
ln -s "$core" "$stand/bin/herdr-core"
ln -s "$paste" "$stand/paste"
# The downstream harness copies this directory with cp -a; a symlink would be
# preserved and rejected by the App installer as an unmanaged extension.
cp -a "$orchestration" "$stand/pi-agent/extensions/herdr-orchestration"
# The synthetic extension only runs in this job-owned copy of the Pi profile.
cp "$repo/scripts/native/lpt-2861/live-fixture.ts" "$stand/pi-agent/extensions/herdr-orchestration/live-fixture.ts"
node --input-type=module -e '
  import { readFileSync, writeFileSync } from "node:fs";
  const file = process.argv[1];
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.pi.extensions.push("./live-fixture.ts");
  writeFileSync(file, JSON.stringify(manifest, null, 2));
' "$stand/pi-agent/extensions/herdr-orchestration/package.json"
npm ci
ln -s "$repo/node_modules" "$stand/pi-dist/node_modules"
latest=$(npm view @earendil-works/pi-coding-agent dist-tags.latest)
actual=$("$stand/pi-dist/node_modules/.bin/pi" --version)
printf 'Registry latest: %s\nExact Pi executable version: %s\n' "$latest" "$actual" | tee "$PI_NATIVE_RESULT_DIR/pi-version.txt"
[[ "$actual" == "$latest" || "$actual" == "pi $latest" ]] || { echo 'Pi executable is not the registry latest.' >&2; exit 65; }
node scripts/native/lpt-2861/fixture.mjs "$PI_NATIVE_WSL_TMP/fixture.jsonl"
export HERDR_NATIVE_SESSION_FIXTURE="$PI_NATIVE_WSL_TMP/fixture.jsonl"
out="$PI_NATIVE_WINDOWS_TMP/chat-layout"
# Even on failure save only this run's synthetic evidence; the runner reaps the scratch directory.
save() {
  status=$?
  if [[ -d $out ]]; then
    for name in native crops asserts.json asserts.log driver.log driver.stdout.txt driver.stderr.txt paper-wide/final-probe.json paper-wide/uia-failure.json ink-wide/uia-failure.json paper-wide/uia-ready.json ink-wide/uia-ready.json; do
      if [[ -e "$out/$name" ]]; then mkdir -p "$PI_NATIVE_RESULT_DIR/$(dirname "$name")"; cp -a "$out/$name" "$PI_NATIVE_RESULT_DIR/$name"; fi
    done
  fi
  exit "$status"
}
trap save EXIT
bash scripts/native/lpt-2297/run.sh --out "$out" --app "$app" --stand "$stand" --ide "$ide" --ask "$ask" --paste "$paste" \
  --desktop "$PI_NATIVE_DESKTOP" --pd-tool "$PI_NATIVE_DESKTOP_TOOL" --owner "${PI_WORKER_OWNER:-lpt-2861}" \
  --themes paper,ink --sizes wide --driver "$repo/scripts/native/lpt-2861/driver.py"
