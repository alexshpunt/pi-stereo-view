# LPT-2296 composer spike: findings

Question: can the real paste composer (GUI v2) host the ask_user answer editor natively, with one authoritative draft shared with a floating
answer window, and never send an answer as a message? Short answer: **yes, no App gap blocks an accepted F behavior.** The defects the runs found in my
prototype (retry after an outage, the line break Enter adds) are fixed and re-verified; none needed an App change. One check stays open (image chip display after Ctrl+V).

## Setup and evidence

- App `herdr-app 0.1.20-fork.172.1`, sha256 prefix `1125b58b56c6470e`, 150% render, fixture Core `hc 0.1.23`, ZinPC, own private Win32 desktop
  (no lock) via `windows-desktops/scripts/private-desktop.sh`. Input is posted by the private-desktop tool (key, chars, mouse).
- Sources: pi-agent-paste `lpt-2296-ask-spike` (`herdr/mods/paste-composer/answer-*.js`, `main.js`, `tests/answer-mode.test.ts`) and
  pi-stereo-view `lpt-2296-ask-spike` (`composer-route.js`, `test/composer-route.test.ts`, this folder). Nothing is committed (the original commits).
- Evidence on ZinPC: `C:\Users\user\.tmp\lpt-2296-composer\pd4\` (`report.json`, `native/`, `crops/`, `build.txt`, per-case `app.log`). Earlier
  visible-desktop runs: `smoke2`, `full2`. Crops for review: `C:\Users\ZinLaptop\dev\pierdr-review\LPT-2296\composer\` (README there).
- Unit tests: paste `tests/answer-mode.test.ts` 12/12, `tsc --noEmit` clean; stereo `composer-route.test.ts` 5/5. Paste full `npm test` had one
  unrelated flaky failure under load (`composer-bridge.test.ts:373`, passes alone).
- The spike host uses a fake runtime (`host-mod/fake-runtime.js`); the real ask runtime, broker and Activity form are not involved.
  Every check below was run in 6 cases (Paper/Ink x wide 520 / narrow 280 / hidden), same result in all unless noted.

## Results per item

| # | Item | Result |
| --- | --- | --- |
| 1 | Answer mode in the composer: pin (subject, "Question N of M · Label", whole prompt, "Option ..."), field, multiline, Save draft / Save & continue, enlarge icon, no Write/Preview | **PASS** (crops 1). Missing vs F: "@ File" button and word count in the composer row (word count exists in the window); `@` completion is wired through `transport.complete`, unit-tested only. Image attach (Ctrl+V -> `ask-image`): routing native-verified in 2c, chip display not. |
| 2a | Ordinary draft (94 chars, 4 lines, hash `714b7693`) and 2 staged attachments identical after enter -> leave (Esc), question/option/review notes, and after rebuilding the composer (mod reconnect) | **PASS** in 6/6 (`ordinaryEqual`, `staged == [s1,s2]`) |
| 2b | Never an ordinary send: Enter, Esc, Save, Save & continue, window Save, remount during answer mode | **PASS**: `prompts` stayed 0 in every case; Enter produced `ask-commit`, never `prompt`. Ctrl+Enter chord: `prompts` 0 in the earlier visible-desktop run `full2`. |
| 2c | Real chords (SendInput, visible desktop, desktop lock held 20 s, run `chords2`, Paper wide, clipboard held a real 64x64 bitmap) | **Alt+Q PASS**: `suspended` true, answer stays open, ordinary box shows the 94-char draft, field focused; second Alt+Q: `suspended` false, answer field focused. **Ctrl+Enter PASS (never sends)**: `prompts` 0, ordinary draft hash/length and 2 staged attachments unchanged, but it does not save either (`committed` empty): in answer mode it is ignored; Enter is the save key. **Ctrl+V with an image on the clipboard: routing PASS**: staged stayed `[s1,s2]`, no control call (`controls` 0), the image went to the answer's draft in the runtime (`images` 1). Open: the editor's own image count stayed 0 after 1.5 s, so the host's snapshot push did not reach the editor (the fake runtime's push, not the composer; the chip display is therefore not shown by this run). |
| 3a | One authoritative draft across composer and floating window (`kind:"window"` overlay, copy of the mod, module state shared) | **PASS**: typing AAA in the composer, BBB in the window, CCC back in the composer gives 3, 6, 9 characters in one draft; restore keeps text and caret. Chat and Activity do not move (crops 3). |
| 3b | Esc in the window keeps the text, closes the window, ends answer mode, keyboard returns | **PASS**: after Esc the window is gone, `composerFocused` true, draft text kept (opener calls `focus()` from its poll tick, 150 ms). My "type a D after Esc" check timed out only because the probe counts answer-field characters and answer mode had ended. |
| 3c | State between overlays | **Module state shared by every copy of the mod works**: `registerAnswerRoute(pane, route)` / `answerRouteOf(pane)` in `composer-route.js`; overlay copy reads the route by `props().pane`. No message passing needed. |
| 4a | Stale edit cannot overwrite a newer draft | **PASS**: remote revision wins in the runtime, the local edit is refused (`stale`), kept as a conflict with "keep both" (`conflict: true`, runtime draft not overwritten). |
| 4b | Uncertain delivery (applied, reply lost) | **PASS** in 2 of 6 logs where the 40-entry window shows it: same `opId` sent again (`flow-1:34` x3), applied once (replay cache). The other 4 logs had scrolled past it; not a failure. |
| 4c | Connection down 3 s while typing | Run `pd4`: **FAIL in 4 of 6**: after 6 s the runtime held 1 of 3 typed characters and the client stayed `dirty`, because nothing retried. Fixed in `answer-editor.js` (`retryLater`: retry after 0.5 s, doubling to 5 s, timer injected by the composer's tick). Rerun `pd5` (paper/ink x wide/narrow, 10 s wait): **PASS 4/4**, runtime 3 of 3 characters, `dirty: false`. |
| 4d | Enter inserts a line break | Run `pd4`: **FAIL**, the saved draft was 22 characters for 21 typed (the field adds the break of Enter, in either order with `submit`; my first two guards looked at a caret that is not updated yet). Fixed: `AnswerDraftClient.dropEnterNewline()` takes out the last edit when it is exactly one added `\n` (only when it arrived within 150 ms of the Enter, so a Shift+Enter break stays); the editor calls it from both `submit` and `change`. Unit test added (13/13). Rerun `pd6` (paper/ink x wide/hidden): **PASS 4/4**: saved draft 21 of 21, reopen shows it, Esc keeps text, ordinary draft equal, prompts 0. |
| 5 | Placements | **PASS** visually in Paper and Ink, wide 520, narrow 280, hidden (crops 1-3). Composer width is the chat column, not the window. |

## Proposed contract (ready to freeze)

Everything is pane-scoped. One route per pane (`createAnswerRoute`), registered under the pane id; without `route.answer` the composer is unchanged.

**Spec the Activity form hands to the composer** (`route.answer.open(spec)`; parsed and bounded by `parseAnswerSpec`):
`{ v: 1, flowId, target: { kind: "custom"|"question-note"|"option-note"|"review-note", questionId?, optionValue? }, revision: int, text, images: [{ id, mime, bytes, name? }], subject, number, total, label, prompt, option?, title?, allow: { images, completion } }`.
The editor key is `flow|kind|questionId|optionValue`. A snapshot with a lower revision than the editor's base is ignored; a higher one replaces a clean editor, and goes to the conflict path when the editor is dirty.

**Operations** (`ANSWER_OPS` in `composer-route.js`, each one request on the existing view socket, relayed by the broker to the ask runtime; never `prompt`):
- `ask-edit { flowId, target, opId, baseRevision, text, selection }` -> `{ revision }` or `{ error: "stale", current: { revision, text } }`.
- `ask-commit { flowId, target, baseRevision, text }` -> `{}` (Save / Save & continue; `advance` is the form's decision).
- `ask-image { flowId, target, op: "clipboard"|"remove", id? }` -> `{}`; the new image arrives in the next snapshot (the runtime pushes one).
- `ask-complete { prefix }` -> `{ items: string[] }`.
- Snapshots (draft changed elsewhere, image added) travel broker -> view -> `route.answer.open(spec)` with a higher revision.

**Revision rules**: the draft lives in the ask runtime; the composer holds a cached copy. Each edit carries `baseRevision` and a unique `opId`. The runtime applies an edit only if `baseRevision == current` and replays the stored reply for a repeated `opId`. A lost reply is retried with the same `opId`. A stale reply keeps the local text as a conflict (never overwrites). Commit is refused if the editor is dirty or over the limits.

**Mapping onto the ask bridge** (`docs/ask-user/ask-bridge-v1.md`): there is no second revision scheme. The broker maps `ask-edit` onto the
bridge's revisioned `draft` call (one revision per flow; the draft is opaque and owned by the form), so `baseRevision`/`revision` above are
the flow's draft revision and a `stale` reply is the bridge's revision conflict. `ask-commit` is the form's own save. `ask-image` and
`ask-complete` are additive bridge calls (slice LPT-2302). In the spike's fake runtime the revision is kept per editor key only because the
fake has no form.

**State ownership**: answer text, caret, images and revision: ask runtime (cache in `AnswerDraftClient`); the editor widget (`AnswerEditor.input`) is one object shared by composer and window; ordinary draft: composer (localStorage per session, unchanged); ordinary attachments: Pi extension state (unchanged); window open/closed: the route.

**Limits** (same as the ask worktree's `REMOTE_ASK_LIMITS`): text 64 * 1024 UTF-16 units; 5 images per editor; 8 MiB per image; 24 MiB total; png, jpeg, webp, gif. Over a limit the editor blocks Save and shows why.

**Changes by repository**:
- pi-agent-paste: new `answer-mode.js`, `answer-editor.js`, `answer-route.js`, `answer-window.js`, three SVGs; `main.js` edits that are all keyed on `this.rpc?.answer` (inert without GUI v2: the 12 answer tests and the existing suite pass; TUI untouched).
- pi-stereo-view: `composer-route.js` (ops, transport, per-pane registry; tested); the real view must (1) create the route with `request` = the broker client, (2) pass it as `route.answer` to `createRpcComposer`, (3) implement `openWindow`/`closeWindow` with `openOverlay({ mod: "stereo-view", kind: "window", props: { pane } })` and an overlay branch that builds `AnswerWindow` from `answerRouteOf(props().pane)`, (4) call `focus()` from its own tick after the window closes, (5) feed snapshots to `route.answer.open`. The broker/channel side of the four ops and the runtime's draft store belong to the original.

## App gaps

None blocking. Notes: the App does not return focus when an overlay closes (the opener's tick does it: measured to work); a copy of the mod in an overlay shares module state (relied on); overlay `kind:"window"` works in 172.1.

## Left

Image chip display after Ctrl+V (the host must push the runtime's snapshot to `route.answer.open`; check with the real broker); `@` completion natively; a pixel comparison against the F mockup (none was made); the real view, broker and Activity form wiring.

## Unit and suite results (final)

pi-agent-paste: `npm test` 256 tests, 256 pass, 0 fail; `npx tsc --noEmit` exit 0; `tests/answer-mode.test.ts` 13/13. pi-stereo-view: `npx vitest run test/composer-route.test.ts` 5/5.

## ZinPC cleanup list

`/home/user/dev/lpt-2296-composer/` (snapshot `snapshots/a`, `stand/`, `paste-composer.tgz`, jobs in `snapshots/a/.tmp/jobs/`), `C:\Users\user\.tmp\lpt-2296-composer\` (private App copy `app\`, run output `pd1`-`pd6`, `smoke*`, `full*`, `chords*`), and the lock file `lpt2296-chords.lock` under `~/.tmp/pi-worker/locks/` is empty and shared-folder owned (leave). No private desktop of mine is live (`reap --owner laptop-wsl/t362` reports none).
