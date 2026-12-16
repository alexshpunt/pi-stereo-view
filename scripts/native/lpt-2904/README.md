# LPT-2904: native ask peek

This stand uses a real isolated Core, App, Pi and pi-agent-ask, with the offline scripted model from LPT-2253. It never uses the session fixture, a fake Core, the live App or the visible desktop. The runner owns the private desktop and cleans up the scratch profile and processes. The captures and UIA rectangles are evidence, not an approved pixel baseline.

The App uses an allowlisted environment with private profile directories. The copied layout excludes `project-spaces`, and only the mods needed by the layout and peek are copied. Core and Pi run with a separate private environment. Failure diagnostics include the test terminal screen.

## Inputs

- A CI-built Windows App containing the LPT-2904 peek-height change, and a matching real Linux Core binary. Fetch verified artifacts with `native-runner/scripts/fetch-build.mjs`; do not use a live App or Core.
- Git checkouts of pi-agent-ide and pi-agent-ask containing commits `7941e68` and `36656b9` respectively. The archives below must be made from these exact commits; the runner checks their names, not their contents.
- A complete Paste Composer Pi package checkout with `herdr/mods/paste-composer` and `createRpcComposer` RPC support, a Herdr orchestration extension directory, and a plugins snapshot containing `layouts/personal.json` and `mods/`. Package these from known revisions; record those revisions in the run evidence. Paste Composer is installed both in Stereo's private mod graph and as a separate App mod for the personal layout.
- Node, npm, ImageMagick, Windows Python and an **absolute** executable path to pnpm on the worker. The private IDE and ask archives are installed with `pnpm install --frozen-lockfile`; the Stereo and Paste checkouts use `npm ci`. Network/package cache must support these installs.

## Prepare and submit

On the controller, prepare files in a new private scratch directory. Substitute actual paths and versions; `CORE_BIN` is the Linux binary, not the Windows Core. The two source archives must not be renamed or substituted with dirty checkouts.

```bash
RUNNER=/absolute/path/to/native-runner
REPO=/absolute/path/to/pi-stereo-view
IDE=/absolute/path/to/pi-agent-ide
ASK=/absolute/path/to/pi-agent-ask
PASTE=/absolute/path/to/pi-agent-paste
ORCH=/absolute/path/to/herdr-orchestration
PLUGINS=/absolute/path/to/herdr-app-plugins
APP_EXE=/absolute/path/to/verified/herdr-app.exe
CORE_BIN=/absolute/path/to/verified/herdr-core
WORK=/absolute/path/to/new/private-scratch
RESULTS=/absolute/path/to/new/results
OWNER=your-herdr-terminal
# This is a path on the selected worker, not on the controller.
PNPM=/absolute/path/on/worker/to/pnpm
mkdir -p "$WORK"
git -C "$IDE" archive --format=tar 7941e68 > "$WORK/ide-7941e68.tar"
git -C "$ASK" archive --format=tar 36656b9 > "$WORK/ask-36656b9.tar"
git -C "$PASTE" archive --format=tar HEAD > "$WORK/paste.tar"
tar -C "$(dirname "$ORCH")" -cf "$WORK/orchestration.tar" "$(basename "$ORCH")"
git -C "$PLUGINS" archive --format=tar HEAD layouts/personal.json mods > "$WORK/plugins.tar"
```

The orchestration archive must unpack to `herdr-orchestration/`; if the source directory has a different name, stage it under that name before archiving. Use committed snapshots of Paste and orchestration rather than uncommitted changes. Submit the exact Stereo revision, not a dirty worktree:

```bash
PI_WORKER_MEM=2G PI_WORKER_WINDOWS_MEM=3G PI_WORKER_DISK=10G PI_WORKER_THREADS=4 \
node "$RUNNER/scripts/native-check.mjs" --owner "$OWNER" --task LPT-2904 \
  --source "$REPO" --revision HEAD --results "$RESULTS" \
  --artifact "$APP_EXE:inputs/herdr-app.exe" --artifact "$CORE_BIN:inputs/herdr-core" \
  --artifact "$WORK/ide-7941e68.tar:inputs/ide-7941e68.tar" \
  --artifact "$WORK/ask-36656b9.tar:inputs/ask-36656b9.tar" \
  --artifact "$WORK/paste.tar:inputs/paste.tar" --artifact "$WORK/orchestration.tar:inputs/orchestration.tar" \
  --artifact "$WORK/plugins.tar:inputs/plugins.tar" \
  -- bash -c '
    set -euo pipefail
    mkdir -p "$PI_NATIVE_WSL_TMP/input-paste" "$PI_NATIVE_WSL_TMP/input-orch" "$PI_NATIVE_WSL_TMP/input-plugins"
    tar -xf inputs/paste.tar -C "$PI_NATIVE_WSL_TMP/input-paste"
    tar -xf inputs/orchestration.tar -C "$PI_NATIVE_WSL_TMP/input-orch"
    tar -xf inputs/plugins.tar -C "$PI_NATIVE_WSL_TMP/input-plugins"
    cp inputs/herdr-core "$PI_NATIVE_WSL_TMP/herdr-core"
    chmod +x "$PI_NATIVE_WSL_TMP/herdr-core"
    bash scripts/native/lpt-2904/run.sh "$PWD/inputs/herdr-app.exe" "$PI_NATIVE_WSL_TMP/herdr-core" \
      "$PWD/inputs/ide-7941e68.tar" "$PWD/inputs/ask-36656b9.tar" \
      "$PI_NATIVE_WSL_TMP/input-paste" "$PI_NATIVE_WSL_TMP/input-orch/herdr-orchestration" "$1" "$PI_NATIVE_WSL_TMP/input-plugins"
  ' -- "$PNPM"
```

Check the native-runner CLI and machine availability before submitting. `native-check` routes through admission and supplies the desktop variables; the command above is not a direct desktop launch. The runner's exit status and `asserts.json` must both pass. Review the saved full-size `native/` frames, 1:1 `crops/` and `paper-wide/uia-*.json`, `ink-wide/uia-*.json`; they retain the client-pixel bounds for each visible accessible node. Inspect long-context before/after scrolling, the table and code, fades and scrollbar, the 80% height cap, the small no-context form, tab selection and Review, and footer spacing in both themes against the approved mockup. A screenshot is not an automated proof of those visual criteria.

## Limits and status

Prepared, **not run**. UIA names, wheel routing, private profile setup, post-message text input and the one-click send path must be verified in the first admitted run. The driver records a failure instead of retrying a failed interaction. Keyboard traversal, numeric shortcuts, option-note editing, hover-only pencils, Escape-to-close and height changes without a one-frame flash need additional native checks; this stand does not claim them. The long context has 100 numbered paragraphs plus a Markdown table and code block. It captures the before/after scroll states but visual review must establish that the text actually moved. The single-question case tests custom text reaching Pi; the three-question case tests tab navigation, Review and submission. No test or desktop was started while preparing this stand.
