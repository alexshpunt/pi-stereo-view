# Native floating-window spike (LPT-2296, slice W)

What is here
- `window-kit/geometry.js` (+ `geometry.test.mjs`, `node --test`): pure geometry. `window-kit/window-kit.js`: the shared floating-window kit.
- `host-mod/`: mod `ask-window-spike` (mock Chat | Activity with a dock form, a separate composer pane, debug buttons).
- `driver/harness.py`, `driver/driver.py`: start a Core + the App with an isolated profile on a private Windows desktop, post mouse/keys (PostMessage, DIP coordinates), shoot the client area; `serve: true` runs a file REPL (`repl/cmd-N.py` → `cmd-N.out`). `driver/repl-scenario.py` is the scenario used for the 3 placements × 2 themes (open / edge drag / resize / shrink).
- `private-desktop/`, `stage.sh`, `run-native.sh`: launch the run on ZinPC on a hidden desktop named `lpt-2296-win-<name>`.
- `evidence/`: results JSON of the runs (e7 Paper, e8 Ink), driver logs, review README.
- `windows-findings.md`: results per item, design, App gaps.

Rerun
1. `node --test window-kit/geometry.test.mjs` (no App needed).
2. `bash stage.sh` stages mod + driver + private-desktop scripts; copy to ZinPC `C:\Users\user\.tmp\lpt-2296\win\{mod,driver,pd}` with the App (`herdr-app.exe`, a build with `kind:"window"`) in `app\` and the Core path in the config.
3. Config `pd/lpt-2296-win-<run>.config.json`: `{ python, driver, app, core, mod, out, theme: "paper"|"ink", activity: "wide", size: [1280,860], scenarios: [], serve: true, serve_seconds: 1700 }`.
4. Start it through the job runner (admission queue, heavy-work rules) with `run-native.sh lpt-2296-win-<run>`; wait for `driver.log` to say `started`.
5. Drive it by writing `runs/<run>/repl/cmd-N.py` (globals: `H`; `exec` `repl-scenario.py` for `scenario(tag)`, `hover()`, `W()`, `S()`); stop with a file `repl/stop`. Hot reload: copy changed mod files into `runs/<run>/cases/<case>/app/mods/ask-window-spike/` (close all windows first: an overlay of the old code stays on screen).
6. Layout/theme: debug buttons 520/280/hidden in the Chat column; theme comes from the config (`app.theme` does not switch Paper/Ink).

Real keyboard input (item 7): `driver/scenarios/realinput.py` with a config that has `"visible": true` runs the App on the visible desktop (`private-desktop/visible-schedule.ps1`, run id `lpt-2296-win-vis<N>`); hold the desktop lock for the whole run (`desktop-lock.sh run --agent … --issue … --expect 5m -- bash run-visible.sh`) and keep other windows out of the foreground. The scenario sends a key only while the App window is in the foreground. Result: `evidence/real-input.json`.

Notes: do not launch browsers with a fresh `--user-data-dir` on the Windows machines. Tailscale stays off.
