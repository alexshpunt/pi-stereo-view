# LPT-2254 native harness: pinned terminal dock in GUI v2 Activity

This harness runs the real path of the terminal dock in a real Herdr App window: Herdr App (Windows, 150% DPI) → own
Herdr Core → Pi (Pi 1.8.0 from the stand) with Agent IDE (terminal bridge) and the Stereo View mod → GUI v2 view with the
dock above the composer in Activity. It is not part of CI and not part of `npm test`: it needs the interactive Windows
session of ZinPC (the machine that owns the 150% display).

What is real: the App binary, the Core, Pi, Agent IDE's `bash` tool (the terminal is started with `background: true`),
the terminal bridge hub in the Stereo broker, the relay to the mod, the mod's store, dock host and dock, the native
rendering. What is scripted: the model. `provider.ts` is a Pi extension with a fake provider that answers a user
message `tool <name> <json>` with exactly that tool call and everything else with "Done." (so the harness costs no
tokens and has no network use). The harness starts the terminal by writing a request file that the extension turns into
that user message, exactly as if it had been typed.

## Run it

On ZinPC WSL, from a synced copy of this checkout (never from the checkout of a running task):

```bash
bash scripts/native/lpt-2254/run.sh \
  --out /mnt/c/Users/user/lpt2254-run-N \            # must be new, on a Windows mount
  --app /mnt/c/Users/user/lpt-2268/release/herdr-app.exe \
  --stand /home/user/dev/pierdr-gui-review/lpt2139-stand \
  [--ide /home/user/dev/pi-agent-ide/checkouts/lpt2254-a] \
  [--scenarios live,reconnect,finish] [--themes paper,ink] [--sizes wide,280] \
  [--mockup MOCKUP/index.html --playwright DIR_OF_playwright-core --chrome CHROMIUM_EXE]
```

Start it as a job (`start-job.sh WORKSPACE JOB_ID bash scripts/native/lpt-2254/run.sh …`) so it survives a lost SSH
connection. A full matrix (2 themes × 2 sizes × 3 scenarios) takes about 8 minutes; it exits 1 when any ASSERT fails.
`wide` is an Activity pane of 520 DIP, `280` is 280 DIP.

## Prerequisites

- ZinPC with an interactive, unlocked Windows session at 150% DPI (the App window checks it and refuses otherwise).
- A pinned Herdr App executable. Used so far: `0.1.20-fork.172.1` (sha256 `1125b58b…`, the one the GUI v2 regression
  runner pins). The harness points the App's update check at a local "up to date" feed under `OUT/releases`
  (`HERDR_RELEASES_URL`), so the App neither downloads anything nor shows update toasts over the pane.
- The stand (`--stand`): `bin/herdr-core`, `pi-dist/node_modules/.bin/pi` and the Paste Composer checkout `paste/`.
  Only its binaries are used; its profile is never touched.
- This checkout with `npm ci` done, and an Agent IDE checkout with `pnpm install` done whose `develop` contains the
  terminal bridge (`src/plugins/pi-agent-ide-terminal/src/bridge`).
- Windows Python 3 (`HERDR_NATIVE_PYTHON`, default Python312 under the user profile), ImageMagick `convert`,
  `identify`, `compare` and `flock` in WSL.
- At least 2 GB of free memory and 2 GB of free space on the output volume (the run checks both).
- For the mockup references: `playwright-core` and a Chromium it can start (headless shell is enough), plus the
  Windows fonts under `/mnt/c/Windows/Fonts` (Segoe UI) and the user's Caskaydia Cove Nerd Font.

The harness takes one lock of its own (`$XDG_RUNTIME_DIR/lpt-2254-native.lock`) so two runs of it never overlap. It does not
hold the machine's desktop lock for the run: frames, posted keys and UI Automation work on the App's private desktop. The
driver takes the desktop lock (remote-machines' `desktop-lock.sh run`, path in `LPT2254_DESKTOP_LOCK_SCRIPT`; `LPT2254_HOLDER`
names the terminal, `LPT2254_ISSUE` the task) only for the two steps that need the visible desktop, the clipboard check of
Copy output and the Ctrl+C chord, and releases it after each. It starts its own Core
under a private runtime in `/tmp/lpt2254.*` (removed at exit), starts and stops only the processes it started, and
sends window input only to the HWND of the App process it launched.

## What a run does

1. Seeds a real Pi session: twelve scripted turns (six `read`, six `bash`) run through real Pi in print mode and are
   saved by Pi as JSONL (`OUT/seed-session.jsonl`). Every case opens a copy of it, so the history is a real saved
   session, long enough that Activity scrolls under the dock.
2. Stages the real mod with `scripts/install-herdr-mod.mjs` and patches only the staged copy with `stage-probe.mjs`,
   so that the view prints `stereo-native-dock {…}` (at most one line per 200 ms) into `app.log`. The probe reports
   `ready`, the Activity scroll offset, the tool rows, `terminals` (`TerminalStore.snapshotForProbe()`), `dock`
   (`DockHost.snapshotForProbe()`), `dockHeight` and `viewportHeight`. The repository is never patched.
3. For each theme × size case: fresh App profile, Pi opened in GUI v2 with the split pref (`lastActivityWidth`
   520 or 280), probe `ready`, then the scenarios below in one chain.
4. A second, read-only view of the broker socket (`probe-client.mjs`, in WSL) records what the hub sends
   (`OUT/<case>-hub.jsonl`), so the mod's state is checked against the hub's truth.
5. With `--mockup`: `compare.mjs` renders the mockup (preset 1, "Show me" `live`) in the same theme, with the Activity
   pane forced to the same DIP size, at device scale 1.5, crops the same region and writes native | mockup.

## Scenarios and what they assert

Each check is `PASS`, `FAIL` or `SKIP` (the thing under test is not exposed yet) in `OUT/asserts.log` and
`OUT/asserts.json`.

- **live** – the agent starts one background shell (`dev-server`, prints a line per second):
  the 150% DPI check; the history is the saved session (≥ 12 tool rows, ≥ 5 `bash` rows); the hub lists exactly one
  running, background terminal in the working directory; the timeline gains one normal `bash` tool row for the
  launch; two shots three seconds apart differ (the dock's tail and elapsed time tick); the view's terminal store
  shows only `dev-server` running with the hub's id; the dock host shows an occupant (expanded, open, count 1, not
  stale); the whole live state cost exactly the two scripted model requests (the launch turn and its answer).
- **reconnect** – the App window is closed and started again on the same profile while the shell keeps running in the
  Core: the hub still holds the same terminal id; the restarted view's store and dock host show it again.
- **stack** (own case, run with `--scenarios stack`; not in the default chain) – three live bash shells (`dev-server`,
  `test-watch`, `worker-logs`) stack in the dock: the view's store holds the three and the dock counts 3 (`<case>-stack-3`, compared
  with the mockup's three-card state); one finishes and two cards stay (`-stack-2`); two more start and the four cards hit the
  dock's height cap, which scrolls inside (`-stack-4`, `dockHeight` ≤ cap). All shells are bash: the fixture has no
  PowerShell or remote terminal.
- **finish** – the shell exits 0: the hub reports `completed`, exit code 0; the store has no running terminal; the dock
  host has no visible occupant; the timeline still has exactly one tool row for the launch (no terminal card in the
  feed).

## Output

```
OUT/asserts.log, asserts.json     ASSERT log
OUT/native/<case>-<label>.png     1:1 native window shots, 1920x1494 (labels: live-1, live-2, reconnect, finish, failure)
OUT/crops/<case>-<label>.png      1:1 Activity-pane crops (width = (520|280 + 8 divider) x 1.5, height 1394)
OUT/compare/<case>-live-2.png     native | mockup, same crop size (with --mockup)
OUT/compare/mockup/<case>.png     mockup reference crops; OUT/compare/<case>-mockup.json has the mockup's measured boxes
OUT/<case>/app.log                App log with the stereo-native-dock probe lines; <case>/final-probe.json the last one
OUT/<case>-hub.jsonl              what the hub sent to the read-only probe view
OUT/model-requests.log            one line per model request of the run
OUT/seed-session.jsonl            the saved Pi session used as history
```

The mockup shows three terminals (its preset has three); the native run starts one. Compare the dock's structure,
spacing, type and colours, not the number of cards.

## Known flakiness and limits

- `hc get` goes through `wsl.exe` and sometimes takes longer than the runner's 12 s limit; label waits retry it.
- A case that fails keeps its evidence (`<case>-failure.png`) and the run goes on with the next case. If the previous
  case's Pi were still alive it would take the next case's request file, so every case ends by killing its own Pi
  (matched by its private session file).
- The App must have the desktop: a locked screen, a different DPI or another window grabbing focus breaks shots. Do not
  use the machine interactively during a run.
- The `finish` shell ends when a marker file appears; each case removes it before it starts its own shell.
- `reconnect` restarts the App on the same profile (the broker lives under the Core). It does not test switching the
  pane view away from GUI v2 and back: that stops Pi and its terminals by design.
- Elapsed-time text and the HMR counter change from run to run; compare crops only structurally.
- The mockup uses Linux Chromium with the Windows fonts, so glyph rendering differs slightly from the native text.
