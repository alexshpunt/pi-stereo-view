# LPT-2298 native harness: the questions, notes, skips, jump menu and Review of the ask_user form (slice Q)

Adapted from the [LPT-2297 harness](../lpt-2297/README.md): the same isolated Core, scripted offline Pi (the
[LPT-2253 provider](../lpt-2253/README.md), no paid model), real `pi-agent-ask`, Agent IDE terminal bridge, Paste Composer and
real Stereo View mod, in a fresh Herdr App (release fork-0.1.20-192) at 150% DPI on a private Win32 desktop (no desktop lock; the
user's App is never touched). Clicks are posted window messages to controls found by accessibility name (UI Automation); keys
**and typed text** go through the App's test surface (`HERDR_TEST_INPUT=1`, `ui.key keys=` / `ui.key text=`), so the real pointer and
keyboard never move. Nothing is sent as a prompt: every answer is a `submit`/`cancel` of the bridge and the agent gets it as the
tool result of its `ask_user` call.

```bash
HERDR_NATIVE_PYTHON=WINDOWS_PYTHON_EXE bash scripts/native/lpt-2298/run.sh \
  --out OUT \
  --app APP/herdr-app.exe \
  --stand ISOLATED_TEMPLATE \
  --ide IDE_CHECKOUT --ask ASK_CHECKOUT \
  --desktop lpt2298-a --pd-tool PATH/private-desktop.sh --owner OWNER \
  [--themes paper,ink] [--sizes wide,280,hidden] [--scenarios q]

node scripts/native/lpt-2298/compare.mjs --run OUT --mockup MOCKUP/index.html --pw node_modules/playwright-core \
  [--themes paper,ink] [--sizes wide,280,hidden]
```

Start `run.sh` as a job (`start-job.sh`, `PI_WORKER_MEM=4G PI_WORKER_THREADS=4 PI_WORKER_WINDOWS_MEM=3G`). Copy `OUT/crops` next to the
repository before `compare.mjs` (it needs Pillow and the repository's `playwright-core`). Set `LPT2297_FONT_DIRS` to include additional font directories in the comparison. The `--ask` checkout must have the `types`
field of `RemoteAskResponse` (pi-agent-ask PR #64).

## Scenarios (every theme x size; `driver.py`)

The questions are the accepted mockup's fixtures (pierdr `mockups/ask-user-styles/data.js`), so the frames compare with it.

- **notes** ("Greenhouse opening plan", a single question, then a multiple one): the controls exist; Tab reaches the question's note button,
  walks the type toggle, every option and its note button, the "Write your own" row, Skip and Next; a pick selects and does not advance;
  a note on an unselected option (real typed text, Enter makes a new line, the Save button is visible while writing, Save closes it);
  notes on the other options; a question note closed with Escape (Escape saves, focus returns to the note button); two picks on the
  multiple question, "Allow only one" asks first ("Confirm switch") and clears the choices, "Allow multiple" again; "Write your own"
  typed with real keys and closed with "Save & continue" (goes to Review); both Review notes typed; Submit with the second press.
  Checked at the agent: one tool result carrying the chosen options, the option notes (also of unselected options), the question note,
  the own answer and the submit note and **not** the cancel note; no prompt (user messages and model requests).
- **skips** ("Greenhouse opening plan" with three questions): Skip button, keys `t` (type) and `d` (skip), counter, Review with skipped
  questions, the question menu lists only the question that is left and Review, a click on a menu row, Escape closes the menu before
  anything else, "Note if cancelled", Cancel with the second press: the agent gets "cancelled" with the comment.
- **all-skipped** (first case only): every question skipped, Review with nothing answered, Submit: the agent gets an answer without options.
- **types** (first case only): a single question changed to "Allow multiple" with two choices: the agent gets both and the presented type.
- **many** ("Spring opening checklist", fourteen questions): the menu opens on the current row. Arrow keys wrap, Home and End reveal
  rows, Enter chooses, and Escape, Tab and Shift+Tab close to the crumb. A mouse jump leaves answers and skips unchanged. Inspect the
  answered-row mark and the full Review trail at 280 DIP. Escape closes the editor, then asks to dismiss the form.
- **tooltip** (opt-in): posted pointer motion over a clipped question label and over Review. Inspect the before and hover frames; only
  the clipped question label should show a tooltip.

- **hidden** (both themes with Activity hidden): the form sits in Chat and takes one pick and one skip. Show Activity moves the live
  form into that dock. Submit delivers a single tool result to the original call and finishes the same history row in Activity.

Use `--scenarios notes` for an editor smoke run or `--scenarios many` to test the menu independently. The default `q` runs the full
matrix; explicit selections can be comma-separated. A case stops at a failed input if the form is still open, rather than retrying it.

Frames (`OUT/crops/<case>-<label>.png`, 1:1 native pixels, the Activity column): `q1-question`, `q1-focus-note`, `q1-focus-own`,
`q1-pick`, `q1-option-editor`, `q1-notes`, `q1-signage`, `q1-type-confirm`, `q1-own-editor`, `q1-review`, `q1-review-notes`,
`q1-review-confirm`, `q2-skipped`, `q2-review-skipped`, `q2-jump-skipped`, `q2-cancel-confirm`, `q3-all-skipped`, `q5-jump`,
`q5-jumped`, `q5-jump-answered`, `q5-review14`, `q5-dismiss-confirm`, and `failure-<scenario>` when a scenario broke.
`compare.mjs` renders the mockup (variant F, the default form, the "Notes" preset and the "Extra many tabs" preset) in the states that
have a counterpart (`q1-question`, `q1-pick`, `q1-notes`, `q1-signage`, `q1-type-confirm`, `q5-jump`, `q5-jumped`, `q5-jump-answered`)
and writes native | mockup to `OUT/compare/`.

Known differences from the mockup (not defects of this slice): the mod's text is 11/13 of the App's UI size, so it is about 15% smaller
than the mockup's 13 px; context Open, images, and the composer editor's `@ Files` and Markdown preview belong to later slices. The
interim editor is a text box inside the form.
