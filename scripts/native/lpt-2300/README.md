# Native background question queue (LPT-2300)

Run the real Stereo mod, Paste Composer, ask extension, and RPC Pi in an isolated Herdr App and Core. The provider is scripted and offline; the session and all question and answer data are synthetic. The test drives the isolated App by its accessibility tree and `ui.key` on a private Windows desktop. Do not use the running user's App or Core.

```bash
bash scripts/native/lpt-2297/run.sh \
  --driver scripts/native/lpt-2300/driver.py \
  --out /mnt/c/Users/user/lpt2300-run --app /path/to/isolated/herdr-app.exe \
  --stand /path/to/stand --ide /path/to/pi-agent-ide --ask /path/to/pi-agent-ask \
  --paste /path/to/pi-agent-paste \
  --desktop lpt2300 --pd-tool /path/to/private-desktop.sh --owner lpt2300 \
  --themes paper,ink --sizes wide,280,hidden
```

The fixture checks the immediate queued receipt, exclusive FIFO surface with the terminal dock, current/queued/aside rows, pending count and focus, put aside and Resume with a draft, and a foreground ask sharing the queue. The first case also checks the explicit wait: Stop with an empty composer, rejection of an unmarked prompt from the writable client, preservation of a refused composer draft, and a real composer prompt sent exactly once with the `user_message` defer. It checks hidden defer, idle wake, cancel without wake, consumption by a wait without an extra answer message, reconnect, App restart with the queue aside, and preservation of the draft. The queue probe exposes counts and row IDs and states, not question or answer text. The composer probe compares against fixture strings without logging field contents.

Compare the captures with the accepted F/Mix mockup from `pierdr/mockups/ask-user-styles`:

```bash
node scripts/native/lpt-2300/compare.mjs \
  --run /path/to/captures --mockup /path/to/mockup/index.html \
  --pw /path/to/playwright-core --chrome /path/to/chromium
```

Output: `compare/<theme>-<width>-<state>.png`, native on the left, mockup on the right, one image pixel per native capture pixel. The Activity crops are 520 and 280 DIP; hidden captures show the whole Chat pane. The Resume questions strip is horizontal by design: the vertically stacked strip in the mockup comes from its container CSS. The real terminal dock and chat history are not drawn by the mockup. The composer wait/refusal frames are native-only, as the mockup does not reproduce RPC command refusal.
