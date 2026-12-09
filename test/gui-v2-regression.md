# GUI v2 regression tests

The three checks replay the same offline [greenhouse session](fixtures/rpc-gui-v2-regression-session.ts). It contains recorded clocks in Chat and Activity, visible thoughts and model usage, a Herdr Message, a nested Code mode call, Bash output with a failing exit code, read/write/replace details, an image and a scrollable result. Use synthetic data for goldens. Never use a saved private session or a screenshot of it.

## Run the checks

```sh
npm ci
npm test -- test/rpc-preview.integration.test.ts -t 'matches the saved GUI v2 broker golden'
npm test -- test/rpc-gui-v2-renderer.test.ts test/rpc-review-deploy.test.ts
```

The broker check starts real Pi in RPC mode and compares the typed history and nested Code mode response with `fixtures/rpc-gui-v2-broker.golden.json`. The renderer check compares the actual element tree using a fake GPUI host. Both run in `npm test`.

On the reserved Windows/WSL native test host, run `npm ci` in a clean Stereo View checkout and pass a clean Paste Composer checkout. Set `HERDR_NATIVE_STAND` to the isolated stand’s Linux runtime directory (Core, Pi, and orchestration extension), `HERDR_NATIVE_APP` to the pinned Windows executable on a Windows mount (see `app_version` and `app_sha256` in [`run.sh`](gui-v2-native/run.sh)), and `HERDR_NATIVE_PYTHON` to the Windows `py.exe` launcher. The runner uses ImageMagick and the baseline host’s fonts (Segoe UI and CaskaydiaCove Nerd Font) at 150% display scaling. The Windows time zone must resolve to UTC+01:00 on the fixed fixture date, December 6, 2026.

```sh
bash test/gui-v2-native/run.sh --output "$new_windows_output_dir" --paste "$paste_checkout"
```

The runner opens its own App profiles, Core and Pi processes, with Model usage turned on. It compares Paper and Ink at 520 and 280 DIP Activity widths, with collapsed and expanded tools at the same history anchor. It compares the pane and composer, excluding Windows chrome and the footer’s per-run directory. The output directory must be new. It holds the native captures and comparison frames, a `.diff.png` for each mismatch, and `passed.json` only after all eight frames pass (at most 32 changed pixels beyond a 0.8% color threshold per frame). `--clock-mutation` hides the Activity clock in the isolated staged mod and must produce mismatches.

The runner locates the Bash and Code mode disclosures by their Windows UI Automation bounds. It waits for the expanded details to load and for hover and scroll effects to settle before capturing. For both fold states, it samples two pixels in the original capture to wait for the caret-off phase of the focused composer. The sample never reads the reference image, and the comparison does not mask any pixels.

## Private typography comparison

Use `run.sh --typography` for the private Windows comparison. It uses Herdr App's `tools/stand/Stand.ps1` and test input gate, captures at 100% and 150% App render scale with unchanged App zoom, and never opens a window on the visible desktop. The runner compares neither legacy goldens nor the user's profile. Keep the output and preference specimen private.

- Set `HERDR_NATIVE_APP`, `HERDR_NATIVE_APP_REVISION` and `HERDR_NATIVE_APP_SHA256` for each verified executable. Set `HERDR_NATIVE_STAND_DRIVER` and `PRIVATE_DESKTOP_SH` to the stand library and private runner, respectively.
- Set `HERDR_NATIVE_CORE`, `HERDR_NATIVE_PI` and `HERDR_NATIVE_ORCHESTRATION` to the pinned fixture executable paths and extension source. Core and Pi use only new disposable profiles. Pass the clean Paste checkout with `--paste`. Choose the clean Stereo checkout with `HERDR_NATIVE_STEREO` if it differs from the runner's checkout.
- Set `HERDR_NATIVE_PREFS` to a separate JSON specimen containing only `ui_font`, `ui_font_size`, `ui_font_size_unit`, `font`, `font_size`, `terminal_line_height`, `terminal_cell_width` and `font_ligatures`. Do not pass an installed settings file. Use the same specimen for both runs.
- Choose a fresh, short Windows-mounted output path and a unique `HERDR_NATIVE_RUN_ID` starting with `lpt2401-`. Set `HERDR_NATIVE_ROLES=1` on the role-based consumer build to also capture the larger-font Mermaid example in the open pane, then restore the private preference bytes.

Each run saves themed Chat and Activity frames with client bounds and accessibility anchors, a separate pair of Mermaid diagrams (reading width and 280 DIP), and terminal grid frames with stability repeats. Compare the grid crops at identical theme and scale with:

```sh
node test/gui-v2-native/typography/compare-grid.mjs "$before_run" "$after_run" "$new_receipt"
```

The check requires four exact raster matches with no fuzz or masking. A role-based test running on A2 alone is consumer evidence; it does not prove the A3 Fonts UI or authorize installation.

## Deploy to the Review stand

Before every confirmed Review installation, run the native comparison for the exact Stereo View and Paste Composer revisions you plan to install. Transfer its `passed.json` to the deploy machine, then run:

```sh
node scripts/install-herdr-review-mod.mjs "$review_app_home" --paste "$paste_checkout" --proof "$passed_json"
```

The Review installer checks both revisions before installing anything and delegates to the standard byte-verifying installer with `--paste`. A draft hot-copy preview does not count as a confirmed install.

## Update the goldens

The native baselines retain the clock-aligned body indent accepted in Stereo View `301492a` and the R16 Paste Composer (`db69da2`). On the master-based App they also include the accepted tab group strip and the Activity bottom fade.

Update goldens only for a user-approved visual change. Refer to the accepted look and revision in the commit that records it. Use `--update` on the two focused Vitest commands (omit `test/rpc-review-deploy.test.ts`). For the native images, run the native command with `--update`, inspect its candidate frames, and copy only the approved PNGs into `gui-v2-native/baselines/`. Run the same checks without `--update` after the change. Never replace a baseline to silence an unexplained diff.
