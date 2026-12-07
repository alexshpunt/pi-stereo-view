# LPT-2257 native harness: combined acceptance of background terminals in GUI v2

The checks that the slice harnesses ([LPT-2253](../lpt-2253/README.md), [2254](../lpt-2254/README.md), [2255](../lpt-2255/README.md),
[2256](../lpt-2256/README.md)) do not cover, in a real isolated Herdr App on ZinPC (own `HERDR_APP_HOME`, `HC_SESSION`, Core and agent
directory; 150% DPI; Paper and Ink; the model is the scripted offline provider; the history is a real saved Pi session).

| Scenario | What it checks |
| --- | --- |
| `kinds` | A local Bash, an SSH Bash (a private loopback sshd) and a PowerShell terminal (a real SSH session to the Windows host of the machine) in the dock together, like the three kinds of the mockup. Their popups: scrollback of the remote log, follow, Jump to latest, typed input, a confirmed Stop that keeps the output, and no remote process left behind. |
| `flood` | Two terminals print as fast as they can. The view's tick never stalls, the dock header still answers, the hub sends at most 30 item updates a second per terminal, App and Pi memory stay bounded, the popup follows, stays anchored when scrolled up, Jump to latest, Esc and Stop work, no model request is spent. |
| `keys` | Keyboard and focus: Tab reaches the dock header, Space and Enter toggle it, Tab moves to the items, Enter opens a popup, Tab stays inside the popup, Esc gives the focus back to the item. |
| `switch` | The pane view GUI v2 → TUI → GUI v2 (wide only): history back, dock empty, no stale terminal, no process left behind. One popup after another shows the right terminal each time. |
| `tui` | The TUI box of Agent IDE in a TUI pane: the same scripted launches (local, SSH Bash, PowerShell) with Agent IDE from before the GUI work (`--ide-base`) and now (`--ide`); the screen text, with times normalised, must be identical; native frames side by side. |

Sizes: `wide` is an Activity pane of 520 DIP, `280` is 280 DIP, `hidden` is Activity closed (the dock sits above the composer in Chat).

```bash
bash scripts/native/lpt-2257/run.sh \
  --out /mnt/c/Users/user/lpt2257-run-N \
  --app /mnt/c/Users/user/lpt-2268/release/herdr-app.exe \
  --stand /home/user/dev/pierdr-gui-review/lpt2139-stand \
  --ide /home/user/dev/pi-agent-ide/checkouts/lpt2257-a \
  --ide-base /home/user/dev/pi-agent-ide/checkouts/lpt2257-base \
  [--scenarios kinds,flood,keys,switch,tui] [--themes paper,ink] [--sizes wide,280,hidden] \
  [--mockup MOCKUP/index.html --playwright DIR_OF_playwright-core --chrome CHROMIUM_EXE]
```

Prerequisites are those of the LPT-2253 harness, plus: `ssh`, `ssh-keygen` and `/usr/sbin/sshd` in WSL; password-less SSH from WSL to the
Windows host (`zinpc-win`, override with `LPT2257_WINDOWS_HOST`; the harness creates and removes `LPT2257_WINDOWS_DIR`, default
`C:/Users/user/lpt2257-ps`); for `tui`, an Agent IDE checkout from before the terminal bridge (commit `e21ca4d1`) with its
dependencies installed. Input is posted to the App's own window and the harness never needs the visible desktop, so it takes only its own
lock and the GUI v2 regression runner's lock, not the shared desktop lock.

Frames: `OUT/crops/<theme>-<size>-<label>.png` (1:1; Activity column, or the whole pane when Activity is hidden), popups
`<theme>-<size>-<label>-popup.png`; `compare.mjs` and `compare-popup.mjs` write native | mockup into `OUT/compare/`. Asserts are in
`OUT/asserts.log` and `OUT/asserts.json`; the TUI screens are `OUT/<theme>-tui-{base,head}.txt`.

Known limits: the PowerShell terminal answers typed input through a remote `Read-Host`; Windows UI Automation does not see overlay
dialogs, so popup controls are clicked by geometry; the keyboard check reads the focus through UI Automation names.
