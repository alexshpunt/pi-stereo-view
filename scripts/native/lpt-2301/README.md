# LPT-2301: Native question context and images

This harness runs the Stereo View mod and `pi-agent-ask` in Herdr App and Core, with a scripted offline Pi and synthetic question and image data. It requires its own Win32 desktop and fresh App profiles; it never drives the live App or reads or writes the Windows clipboard.

## Run on a test workstation

Install the checkout's locked dependencies and use a test App plus a Core/Pi/Paste Composer stand (see [LPT-2253](../lpt-2253/README.md)). The fixture uses Node and ImageMagick in WSL and Python 3.12 on Windows. Set `HERDR_NATIVE_PYTHON` to the Windows Python executable as seen from WSL.

```sh
bash scripts/native/lpt-2301/run.sh \
  --out "$OUT" \
  --app "$APP_EXE" --stand "$STAND" --ide "$IDE" --ask "$ASK" \
  --desktop lpt2301-run-N --pd-tool "$PRIVATE_DESKTOP_SH" --owner "$HERDR_TERMINAL" \
  --themes paper,ink --sizes wide,280 --scenarios chain
```

Choose new names for the output and private desktop each time. `chain` checks the context window and image editors, then checks the hidden-Activity placement on each wide case. `context` runs the 20,938-character context alone; `long-context` uses an 819,138-character synthetic file; `hidden-context --sizes wide` opens the short inline context in Chat. `images` isolates image behavior; `images-no-fault` omits the injected upload refusal. The first cell of an image run also exercises the error, removal and reconnection cases.

The staged probe reports row ranges and focus, and transfers fixture bytes into the current editor through the same `FormImages.attach` method used by the view. Image chunks, the hub, the extension and the tool result are real. In the fault scenario the staged probe refuses chunk 1 once after chunk 0 goes through; the UI's Retry sends the missing chunk. That injection is separate from dropping and reconnecting the real extension socket. For an end-to-end Attach check, pass `--scenarios x11-attach --themes paper --sizes wide --private-xclip /absolute/path/to/xclip`. The launcher starts its own Xvfb server, puts a synthetic PNG in that server's X11 selection, and gives only its display and authority to the clean WSL Core environment. The test drives Attach and compares the staged and submitted PNG bytes. Ctrl+V is not exercised: that shortcut can go through the Windows clipboard, which the harness does not access.

### Private X11 Attach scenario

From the staged Stereo directory, point `ASK` to the matching extension checkout and choose a fresh output and desktop name:

```sh
bash scripts/native/lpt-2301/run.sh \
  --out "$OUT" --app "$APP_EXE" --stand "$STAND" --ide "$IDE" --ask "$ASK" \
  --desktop lpt2301-x11 --pd-tool "$PRIVATE_DESKTOP_SH" --owner "$HERDR_TERMINAL" \
  --themes paper --sizes wide --scenarios x11-attach --private-xclip "$XCLIP"
```

The runner writes `x11-fixture.png` under the output directory, seeds it on the new Xvfb server, and compares SHA-256, byte length, and MIME before and after submission. It also checks the editor preview. Use an existing or privately extracted `xclip`; no host package install is required. The driver never sends clipboard keystrokes.

### Scratch and evidence

The runner removes its runtime directory on exit; `xvfb-run` closes the private X server and removes its authority files. Keep the chosen crops and assertions, then remove the isolated App profiles, output directories and staged checkouts from this run.

## Compare with the accepted mockup

```sh
node scripts/native/lpt-2301/compare.mjs \
  --run "$OUT" --mockup "$MOCKUP/index.html" \
  --pw "$PLAYWRIGHT_CORE" --chrome "$LINUX_CHROMIUM"
```

The left crop is native; the right crop is the accepted variant F (Mix), preset 11. Both are captured at the same scale (`--scale`, default 1.5). Pass `--file-context yes` for context-only comparisons: the mockup then uses the same synthetic 320-row file and basename as the native cases, without changing its rendering. The 819,138-character stress run is separate; its native frames are not visual comparisons. For images the accepted F mockup shows the later composer-owned answer editor, while this slice uses the form editor. Image pairs are labeled as functional comparisons. The error/Retry comparisons show the mockup's normal editor because it has no corresponding error scenario.

`driver.log` and `asserts.json` record case outcomes. Native frames and crops are under `native/` and `crops/`; `compare/` holds side-by-sides and layout measurements. Review the images before sharing them. Do not copy the isolated App profiles, Pi sessions or raw logs into the review folder.
