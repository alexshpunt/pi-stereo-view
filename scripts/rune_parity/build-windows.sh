#!/usr/bin/env bash
# Build one or both Windows release binaries inside an admitted native job.
# Reuses persistent per-variant target directories under a reservation lock.
set -euo pipefail

if [[ -z "${PI_NATIVE_WINDOWS_TMP:-}" ]]; then
  echo "build-windows.sh must run inside a native job (PI_NATIVE_WINDOWS_TMP unset)" >&2
  exit 2
fi

root=${LPT3061_CARGO_CACHE_ROOT:?set LPT3061_CARGO_CACHE_ROOT to a persistent Windows directory (WSL path)}
base="$root/pi-stereo-view-lpt-3061"
mkdir -p "$base" "$PI_NATIVE_WINDOWS_TMP/src" "$PI_NATIVE_WINDOWS_TMP/bin"

# Same 30 GiB quota and reservation lock as the earlier incremental build path.
exec 9>"$root/.reservation.lock"
flock -w 1800 9 || { echo "pi-build reservation lock busy" >&2; exit 75; }
used=$(du -sm "$root" | cut -f1)
if (( used >= 30720 )); then
  echo "pi-build quota reached: ${used} MiB" >&2
  exit 75
fi

src="$PI_NATIVE_WINDOWS_TMP/src"
rm -rf -- "$src/crates" "$src/vendor"
cp -r crates vendor Cargo.toml Cargo.lock rust-toolchain.toml "$src/"

variants=("$@")
if (( ${#variants[@]} == 0 )); then
  variants=(rune quickjs-rune)
fi
built=()

cargo=${LPT3061_WINDOWS_CARGO:?set LPT3061_WINDOWS_CARGO to the Windows cargo.exe (WSL path)}
for v in "${variants[@]}"; do
  case "$v" in
    rune) app=lpt3057-rune; key=rune ;;
    quickjs-rune|quickjs-rune-jit|quickjs-rune-jit-off) app=lpt3061-quickjs-rune; key=quickjs-rune ;;
    *) echo "unknown variant: $v (use rune, quickjs-rune, quickjs-rune-jit or quickjs-rune-jit-off)" >&2; exit 2 ;;
  esac
  if [[ " ${built[*]:-} " == *" $app "* ]]; then
    sha=$(sha256sum "$PI_NATIVE_WINDOWS_TMP/bin/$app.exe" | cut -d' ' -f1)
    bytes=$(stat -c %s "$PI_NATIVE_WINDOWS_TMP/bin/$app.exe")
    echo "BUILD_OK variant=$v app=$app sha256=$sha bytes=$bytes reused=true"
    continue
  fi
  target="$base/rust-1.99.1-x86_64-pc-windows-msvc-$key"
  mkdir -p "$target"
  exec 8>"$target.lock"
  flock -w 1800 8 || { echo "target lock busy: $key" >&2; exit 75; }
  export CARGO_TARGET_DIR
  CARGO_TARGET_DIR=$(wslpath -w "$target")
  export WSLENV="CARGO_TARGET_DIR/w:${WSLENV:-}"
  # Build both Rune packages in one Cargo invocation so workspace feature
  # resolution is identical (serde/rc comes from the JS-driven crate). The
  # requested variant's executable is the one copied out and benchmarked.
  (
    cd "$src"
    "$cargo" build --release --locked -j2 -p lpt3057-rune -p lpt3061-quickjs-rune
  )
  exe="$target/release/$app.exe"
  test -f "$exe"
  cp -f -- "$exe" "$PI_NATIVE_WINDOWS_TMP/bin/$app.exe"
  if [[ "$app" == lpt3061-quickjs-rune ]]; then
    cp -f -- crates/quickjs_rune/view.js "$PI_NATIVE_WINDOWS_TMP/bin/view.js"
  fi
  sha=$(sha256sum "$PI_NATIVE_WINDOWS_TMP/bin/$app.exe" | cut -d' ' -f1)
  bytes=$(stat -c %s "$PI_NATIVE_WINDOWS_TMP/bin/$app.exe")
  echo "BUILD_OK variant=$v app=$app sha256=$sha bytes=$bytes"
  built+=("$app")
  exec 8>&-
done
echo "BUILD_ALL_OK variants=${variants[*]}"
