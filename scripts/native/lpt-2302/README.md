# LPT-2302 native answer editor harness

The harness follows the LPT-2302 ask flow in an isolated Windows Herdr App and WSL Core. It runs the real Stereo View, Paste Composer, Agent IDE bridge and pi-agent-ask. The [LPT-2253 provider](../lpt-2253/README.md) runs offline and emits scripted tool calls; no model API is used. Use a fresh output directory for each run.

```bash
bash scripts/native/lpt-2302/run.sh \
  --out /mnt/c/Users/user/lpt2302-run-N \
  --app /path/to/isolated/herdr-app.exe \
  --stand /path/to/stand --ide /path/to/pi-agent-ide --ask /path/to/pi-agent-ask \
  --paste /path/to/pi-agent-paste \
  --desktop lpt2302-private --pd-tool /path/to/private-desktop.sh --owner herdr-terminal \
  --scenarios answers --themes paper,ink --sizes wide,280,hidden
```

The stand needs `bin/herdr-core`, `pi-dist`, and its Herdr orchestration extension. Install the locked dependencies of the checkouts before running. The driver needs Windows Python 3; WSL needs Node.js, ImageMagick, and `wslpath`. Check the Windows executable is the isolated copy. The harness must never point to a live App profile or Core.

`answers` exercises question notes, option notes, custom answers, Save, Esc, the separate window, and submission. At wide widths it also walks the form by keyboard. The first wide case cuts the connection between the real ask extension and broker, then verifies a new connection epoch and one final tool result. The brief disconnected interval is reported as skipped if the view never observed it. Test inputs use UI Automation control names and the App's `ui.key` surface. The popup's Restore click can fall back to the measured title-bar coordinates on Windows builds that do not expose tool-window UIA; the target must match the test process and the measured window.

`window` and `window-keyboard` isolate the pointer and keyboard Restore checks. In the keyboard case, Shift+Tab from the answer field and Enter must return to the message box with unchanged text and caret. `completion` uses `@ File` inside a multiline note and verifies that completing the seeded `README.md` keeps the suffix. `sheet` requires Q and W: opens a note directly in the answer window beside the sheet and checks that Esc keeps the note, closes only the answer window, and returns focus to the note button. The crop shows the title bar without Restore while the sheet covers the composer.

`x11-attach` requires C. On the private Windows desktop, click **Paste an image** in the answer editor, check its chip and the extension's note draft, then remove it from both. Run with `--scenarios x11-attach --themes paper --sizes wide --private-xclip /absolute/path/to/xclip`. The launcher starts its own Xvfb and gives its authority only to the clean WSL runtime. This does not read or write the Windows clipboard and does not test the Ctrl+V chord.

`windows-image` tests real Ctrl+V from the Windows clipboard in the answer editor. Run one case with `--scenarios windows-image --themes paper --sizes wide --desktop-lock /path/to/desktop-lock.sh --owner herdr-terminal`, without `--desktop`. The launcher takes the lock after staging and seeding. Under the lock, the driver backs up supported clipboard formats in memory, installs a synthetic 2×2 bitmap excluded from clipboard history, sends Ctrl+V only to its own foreground window, confirms the chip, then restores the backup. A new copy from another app is left untouched. If any format cannot be backed up or the clipboard is busy, the check stops before replacing it and must be run later.

Only with explicit permission for the designated machine and run, add `--allow-clipboard-overwrite` to that single `windows-image` case. It retains only the original format names, and empties the test clipboard after the check instead of restoring the old payload. The driver never clears a new copy from another app. Do not retry an authorized overwrite without fresh permission.

`chords` also checks Alt+Q and Ctrl+Enter. It accepts the same lock arguments, or an outer `desktop-lock.sh run` with `LPT2302_DESKTOP_LOCKED=1`.

`stage-probe.mjs` instruments only the scratch copy: text is asserted by length and hash in the UI and hub, and by the actual scripted tool result at submission. `LPT2302_TRACK_FORM=1` is an optional **diagnostic**, not an acceptance build: it wires the existing window-host tracker to a scratch Q form for runs without a combined W implementation.

`native/` contains full-resolution frames; `crops/` contains same-scale viewport crops. `asserts.log` and `asserts.json` contain the full assertion list after exit. `driver.log` records each assertion as it runs; each case additionally has UIA dumps, layout comparisons, and output logs.

For visual review, copy `crops/` to `REVIEW_DIR/native-crops/` and run the accepted variant F mockup at the same DPI with Chromium and ImageMagick installed:

```bash
node scripts/native/lpt-2302/compare.mjs \
  --review REVIEW_DIR --mockup /path/to/pierdr/mockups/ask-user-styles/index.html \
  --pw /path/to/playwright-core --chrome /path/to/chrome
```

On WSL the comparison uses Windows fonts from `/mnt/c/Windows/Fonts`. Set `LPT2302_FONT_DIRS` to a colon-separated list if the App uses fonts installed in a per-user folder.

Each comparison shows the native frame on the left and the mockup on the right, with a 12 px gutter. Native and mockup use the same question flow, answer text and pane widths; their histories and context fixtures are intentionally different. `mockup-metrics.json` records CSS bounds for the pin and answer field.
