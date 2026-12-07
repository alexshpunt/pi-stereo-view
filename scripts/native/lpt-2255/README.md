# LPT-2255 native harness: the adaptive terminals dock in GUI v2

It runs the real path of the dock in a real Herdr App window, like the [LPT-2253 harness](../lpt-2253/README.md) (App at 150% DPI,
own Core, real Pi with Agent IDE and the Stereo View mod, scripted model, history from a real saved Pi session, Windows
Python from WSL on ZinPC), and reuses its scripted provider and hub probe client. What it adds:

- `stage-probe.mjs` stages the LPT-2253 probe plus the **form fixture** (`test/fixtures/dock-form-occupant.js`): an exclusive
  dock occupant that stands in for the ask_user form (the real one is LPT-2229). It opens while a foreground terminal named
  `ask-fixture` runs, so the real bridge opens and closes it. Only the staged copy of the mod is patched.
- `driver.py` runs one chain per theme × size (Activity 520 or 280 DIP) and clicks the real controls through posted window
  messages, finding them by accessibility name (UI Automation); the real pointer never moves.
- `compare.mjs` renders the mockup in the same states and writes native | mockup.

```bash
bash scripts/native/lpt-2255/run.sh \
  --out /mnt/c/Users/user/lpt2255-run-N \
  --app /mnt/c/Users/user/lpt-2268/release/herdr-app.exe \
  --stand /home/user/dev/pierdr-gui-review/lpt2139-stand \
  --ide /home/user/dev/pi-agent-ide/checkouts/lpt2255-a \
  [--themes paper,ink] [--sizes wide,280] \
  [--mockup MOCKUP/index.html --playwright DIR_OF_playwright-core --chrome CHROMIUM_EXE]
```

Start it as a job (`start-job.sh`), like the LPT-2253 run. A full matrix (2 themes × 2 sizes) takes about 15 minutes.

## The chain and what it asserts

Frames are `OUT/crops/<case>-<label>.png` (1:1, the Activity column; `hidden*` are the whole pane).

1. **three** – three live shells: the store holds them, the dock is expanded with cards; every dock control lies inside the pane
   (UI Automation rectangles, so nothing overflows at 280). Frame `three`.
2. **form** – the fixture form opens: the dock host turns the terminals into a *forced* strip, the form is expanded; a click on the
   strip's header changes nothing; an option of the form can be chosen; closing the form restores the reader's choice
   (expanded). Frames `form`, `form-chosen`.
3. **strip** – a click on the header collapses the dock to the strip; with a form open it stays a strip; after the form it is
   still the reader's choice (collapsed); a click on the count side of the same header expands it again (the whole header is
   the button). Frame `strip`.
4. **hidden** (wide only) – Activity hidden: the same dock sits above the composer in Chat and Activity gets no dock height;
   Show Activity brings it back below Activity. Frame `hidden`.
5. **many** – five more shells, eight in all: a compact list (rows 26 DIP, the dock stops at its short cap, header + 130 + padding),
   the store holds the eight in start order, nothing paints in the right gutter, a wheel over the list scrolls it inside the
   dock. Frames `many`, `many-scrolled`; wide also `hidden-many`.

Known limits: all shells are bash (the fixture has no PowerShell or remote terminal); the form is a fixture, not the LPT-2229
form; Windows UI Automation reads accessibility names, so a control without one cannot be clicked by the harness.
