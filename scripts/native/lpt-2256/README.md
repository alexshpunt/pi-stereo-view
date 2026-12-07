# LPT-2256 native harness: how terminals end in GUI v2

Runs in a real isolated Herdr App on ZinPC (own `HERDR_APP_HOME`, `HC_SESSION` and Core, 150% DPI), with the offline scripted model of the LPT-2253 harness (`../lpt-2253/provider.ts`). Synthetic content only. Prerequisites and arguments are those of `../lpt-2253/README.md`; the Agent IDE checkout must contain the LPT-2256 stop change (`stopByUser`).

```
bash run.sh --out /mnt/c/Users/user/lpt2256-run-N --app <herdr-app.exe> --stand <stand dir> --ide <Agent IDE checkout> \
  [--themes paper,ink] [--sizes wide,280] [--mockup <pierdr 35034b9>/mockups/background-terminals/index.html --playwright <dir> --chrome <exe>]
```

One chain per theme and size:

1. Three background terminals start through the scripted agent: `ok`, `bad`, `stopme` (rows say `running`, dock lists three). Frame `running`.
2. `ok` exits 0, `bad` exits 1: each wakes the agent (one scripted request), the original rows say `exit 0` / `exit 1`, the dock keeps `stopme`, no extra rows. Frame `finish`, compared with the mockup preset `finish` ("A terminal finishes") by `compare.mjs`.
3. `stopme` prints `STOP-NOW`; the staged view then calls the bridge `stop` (the dock has no Stop button before LPT-2254's popup, and only the composer's owner may stop): no model request, hub status `stopped`, row `stopped`, dock empty. Frame `stopped`.
4. The session file holds one saved ending per terminal on its launch call; the ended output of `ok` reads through the harness's second view.
5. The App restarts: rows keep their state. Frame `reconnect`.
6. Pi restarts on the same session (the space is closed, a spare space keeps the App alive): rows show the same endings from the saved session alone, the hub has no terminal, and a read of `ok` answers `expired`. Frame `reopened`.

`stage-probe.mjs` patches only the staged copy of the mod: it logs the shown rows (`shownRow`) and runs the Stop hook. `probe-client.mjs` is the harness's own second view of the terminal channel and answers `read` requests.
