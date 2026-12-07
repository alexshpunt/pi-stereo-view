# LPT-2297 native harness: the ask_user form (walking skeleton) in GUI v2

It runs one blocking `ask_user` through the real path in a real Herdr App window: a real RPC Pi with a scripted offline model
(the [LPT-2253 provider](../lpt-2253/README.md)), the real `pi-agent-ask`, the Agent IDE terminal bridge, the Paste Composer and
the real Stereo View mod, in a fresh App and Core at 150% DPI on a private Windows desktop (no desktop lock; the user's App is
never touched). Windows Python runs from WSL on ZinPC. Clicks are posted window messages to controls found by accessibility
name (UI Automation); keys go through the App's test surface (`ui.key`); the real pointer and keyboard never move.

- `stage-probe.mjs` stages the mod, the extensions and the probe hooks (counts and ids only).
- `driver.py` runs one chain per theme × size and writes the frames and `asserts.json` / `driver.log`.
- `probe-client.mjs`, `cut-client.mjs` read the hub's own records and cut the extension's connection.
- `compare.mjs` renders the accepted mockup (pierdr `mockups/ask-user-styles`, variant `mix`, case 11 "Blocking") in the same
  states and writes `compare/<case>-<label>.png` as native | mockup (`compose.py`, Pillow).

```bash
bash scripts/native/lpt-2297/run.sh \
  --out /mnt/c/Users/user/lpt2297-run-N \
  --app /mnt/c/Users/user/lpt-2297/app191/herdr-app/herdr-app.exe \
  --stand /home/user/dev/pierdr-gui-review/lpt2139-stand \
  --ide /home/user/dev/pi-agent-ide/checkouts/lpt2297-a --ask /home/user/dev/pi-agent-ask/checkouts/lpt2297-a \
  --desktop lpt2297-a --pd-tool PATH/private-desktop.sh --owner OWNER \
  [--themes paper,ink] [--sizes wide,280]

node scripts/native/lpt-2297/compare.mjs --run OUT --mockup MOCKUP/index.html --pw node_modules/playwright-core \
  [--themes paper,ink] [--sizes wide,280]
```

Start `run.sh` as a job (`start-job.sh`). Copy `OUT/crops` next to the repository before `compare.mjs` (it needs Pillow and
the repo's `playwright-core`).

## What the chain asserts (every theme × size)

The form opens while a background terminal runs: the terminals become a strip and come back expanded; one model request is made
while the ask blocks; no overflow at 280; picking an option never advances; the extension holds the draft; Next opens Review;
the first Submit press sends nothing, the second sends once; the agent gets exactly one real tool result carrying the chosen
value, and no prompt is sent (2 model requests and 1 user message in all); the Activity history keeps the `ask_user` call row;
the ordinary composer draft stays.

The first case also runs: the form with Activity hidden (Chat dock, wide only); cancel with a second press (closes once as
cancelled); a cut extension connection (form dimmed and marked stale, same form after the reconnect, answer arrives once); an
App restart (the form returns with the same choice, answer arrives once).

Keyboard (the first case, and the first question of every case): real key input through the App's test surface. The driver starts the
App with `HERDR_TEST_INPUT=1` (release fork-0.1.20-191 or later has `ui.key`; see the App's `docs/test-surface.md`) and sends
`herdr-app do ui.key keys=tab` etc. Which control has keyboard focus is read from the view's own probe: every form control tracks a
focus handle that the view makes when a flow arrives, and the probe reports the id whose `is_focused()` is true. The window opens
with no focus in the form, so `tab_to(control, anchor="Previous question|Next question")` first clicks the header arrows (they wrap,
so the form stays on the same question) and then presses Tab until the control has focus. Checked: Tab reaches the first option,
Down moves to the next, Enter picks without advancing, Up then Space picks the first, Tab reaches Next, Enter opens Review, Tab
reaches Cancel form and Submit answers, the first Enter on Submit sends nothing, the second sends once, Escape cancels once.

Frames (`OUT/crops/<case>-<label>.png`, 1:1 native pixels, the Activity column; `hidden` is the whole pane): `question`, `focus`
(keyboard focus on the first option, reached with Tab, nothing chosen; the ring is drawn for keyboard focus only, so the `chosen`,
`review` and `confirm` frames reached by clicks show none),
`chosen`, `review`, `confirm`, `hidden`, `disconnected`, `restarted`, `composer-before`, `composer-after`.

Known differences from the mockup (not defects of this slice): the mockup draws controls of later slices (pending pill, sheet and
maximize, note icons, Allow multiple, Write your own, Skip, context Open); the mod's text is 11/13 of the App's UI size
(`rpc-typography.js`), so it is about 15% smaller than the mockup's 13 px.
