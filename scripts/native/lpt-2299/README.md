# LPT-2299 native check: compact sizing, floating sheet, maximized page and Review

Adapted from [LPT-2297](../lpt-2297/README.md). This harness starts Herdr App (verified with fork-0.1.20-192 at 150% DPI), a test-owned Core, real Pi with the [scripted offline provider](../lpt-2253/README.md), `pi-agent-ask`, the Agent IDE terminal bridge, Paste Composer and Stereo View. It runs on its own private Win32 desktop. It uses no paid model and does not touch the user's App, cursor, or clipboard.

## Run

Start the harness as a worker job (`start-job.sh`, with memory, threads, and Windows memory declared). Use a new output directory and private desktop name for every run.

```bash
bash scripts/native/lpt-2299/run.sh \
  --out /mnt/c/path/to/lpt2299-run-N --app PATH/herdr-app.exe \
  --stand PATH/lpt2139-stand --ide PATH/pi-agent-ide --ask PATH/pi-agent-ask \
  --paste PATH/pi-agent-paste \
  --desktop lpt2299-aN --pd-tool PATH/private-desktop.sh --owner OWNER \
  --themes paper,ink --sizes wide,280 --scenarios chain

node scripts/native/lpt-2299/compare.mjs \
  --run OUT --mockup PATH/mockups/ask-user-styles/index.html \
  --pw PATH/node_modules/playwright-core --chrome PATH/chromium
```

Use `--scenarios page` to retest the sheet's keyboard options, maximized page, Review and scrolling without repeating the compact resizing and sheet edge drags.
Use `--scenarios focus` to check the sheet's keyboard-only title ring, the pending count and the Activity maximized Review path. The driver seeds two pending background questions, answers the blocking form in the dock, then uses a real pointer to enter Review. It checks that no terminal opens underneath, Restore receives focus and Escape restores the same flow, step and answers. Run the renderer with `--preanswered-sheet yes --labels sheet,sheet-title-focus,sheet-review,max,max-review` for these crops.

The native runner needs Node, ImageMagick, Windows Python and the locked dependencies of the three checkouts. The renderer needs Chromium, Playwright and Pillow. It injects the native two- or fourteen-question fixture into Mix's Blocking preset at runtime; it does not edit the mockup. It uses the native device scale and system Windows fonts when present. Set `LPT2299_FONT_DIRS` to a colon-separated list of mounted font directories to include per-user Windows fonts. The history, editor features and text density differ, so the pair is a visual comparison of form states, not a pixel-equality test.

## Evidence

- `OUT/asserts.log` and `OUT/asserts.json`: named checks; `driver.log` records them as they happen, including interrupted runs. Exit code 1 means at least one failure.
- `OUT/crops/<theme>-<size>-<state>.png`: native pixels, not rescaled. The dock and maximized Activity states crop to the column and divider. The sheet and hidden Activity states show the App width.
- `OUT/side-by-side/<state>-<theme>-<size>.png`: native on the left, Mix on the right, at the same scale. The mockup half and its measured boxes are saved separately.
- `OUT/<theme>-<size>/{esc,restore}-*.json`: visible form and answer count, window kit rectangle and log before and after the key, and any broker close record.

## Inputs and checks

The driver posts mouse messages only to its own window and sends keys through `ui.key` with `HERDR_TEST_INPUT=1`. It finds dock buttons by accessibility name. App 192 does not expose the handle or the floating sheet through Windows UI Automation; the driver locates the handle from a dock header button, and sheet clicks are offsets from the measured inner rectangle. The view and broker probes report ids, focus, counts and geometry, not question or answer text. The probe changes only a staged copy of the mod.

- **Compact:** Tab reaches the handle; arrows and page keys resize; Home goes to 180 DIP and End reaches the cap while preserving feed space. Enter clears the height override. Dragging reaches the same cap and the height survives a question change and Review.
- **Sheet:** opens over an unchanged pane, split and feed. Selecting in two sections leaves the active question on the picked section; Next opens Review. The driver drags the title, resizes at all eight grips, tests the minimum 360 × 300 DIP and clamping after a smaller App resize. It tests Right, Shift+Right, Home, Esc, remembered position, and keyboard focus on an outline tab and Restore.
- **Maximized:** fills Activity or Chat (wide with Activity hidden), has Restore and Cancel, does not take dock space, and sizes a short Review to its content. Restore keeps the flow and answers. Fourteen questions (wide cases) exercise outline and page scrolling.

The 200 ms size morph, vertical wheel remapping over the outline and features reserved for later slices are not part of this harness. Motion is not timed. Keyboard-focus and other visual checks are available as native crops.
