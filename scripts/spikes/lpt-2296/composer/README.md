# LPT-2296 composer spike: answer mode in the paste composer

Proves natively, in a real isolated Herdr App, that the real paste composer (`herdr/mods/paste-composer` of
pi-agent-paste) can host the ask_user answer editor (pinned question, one authoritative draft, floating answer window)
without ever sending the answer as a message. Results and the proposed contract: [composer-findings.md](composer-findings.md).

## What is here

| File | What it is |
| --- | --- |
| `host-mod/main.js`, `mod.json` | A pane laid out like the GUI v2 view (Chat column, optional Activity column of 520 or 280 DIP, or hidden) around `createRpcComposer`. Driven by `control.json`, reports `state.json` (lengths, hashes and counts only, never text). The floating answer window is a copy of this mod in a `kind: "window"` overlay. |
| `host-mod/fake-runtime.js` | Stands in for the ask runtime (authoritative answer drafts, compare-and-set edits, image and `@` fixtures) and for Pi (staged attachments, prompt log). `prompts` must stay 0 during every answer-mode check. |
| `native_spike.py` | Windows Python driver (adapted from LPT-2252): starts the App with its own profile and Core, posts keys to the App window, takes shots, runs the scenarios. |
| `run-native.sh` | Stages the mod (host + paste composer + `composer-route.js` + `rpc-typography.js`) and runs the driver. |

The code under test is not in this folder: `answer-mode.js`, `answer-editor.js`, `answer-route.js`, `answer-window.js` and the
edits of `main.js` live in pi-agent-paste (`herdr/mods/paste-composer/`); the pane-scoped link is in
`herdr/mods/stereo-view/composer-route.js` (`ANSWER_OPS`, `createAnswerTransport`, `registerAnswerRoute`) as it was in the spike. The
production link (LPT-2302) replaced those broker operations: the form owns the draft, so the editor's calls go straight to
`herdr/mods/stereo-view/rpc-ask-answer.js`, and the spike host here no longer runs against `develop`.

## Unit tests

```
cd pi-agent-paste && node --experimental-strip-types --test tests/answer-mode.test.ts   # 12 tests
cd pi-stereo-view && npx vitest run test/composer-route.test.ts
```

## Native run (ZinPC only)

Heavy work: run it on ZinPC from a snapshot with the remote-machines runner, declaring `PI_WORKER_MEM=2G PI_WORKER_THREADS=1
PI_WORKER_WINDOWS_MEM=3G`. The App window is a real window on the interactive desktop, so the whole run holds the desktop
lock (`desktop-lock.sh run ... --`). Keys and mouse are posted to the window handle of the process the driver started; only the
`chords` scenario uses SendInput (Alt+Q, Ctrl+Enter, Ctrl+V need real modifiers).

```
bash run-native.sh --out /mnt/c/Users/user/.tmp/lpt-2296-composer/RUN \
  --app /mnt/c/Users/user/.tmp/lpt-2273-native/scale/release/herdr-app.exe \
  --stand /home/user/dev/lpt2251 --paste /path/to/pi-agent-paste \
  --scenarios modes,window,race,remount,chords,shots --themes paper,ink --sizes wide,narrow,hidden
```

Scenarios: `modes` (enter/leave, byte-equal ordinary draft and attachments, no prompt), `window` (one draft shared by composer
and window, restore, Esc, focus), `race` (stale edit, uncertain delivery, blocked connection), `remount` (composer rebuilt),
`chords` (needs the real foreground), `shots` (the three placements). Output: `report.json`, `native/*.png` (whole window, 1:1),
`crops/*.png` (lower 62%, 1:1), `build.txt` (App path, sha256 prefix, source commits).
