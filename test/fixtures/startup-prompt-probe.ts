import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

/** Observe prompt lifecycle independently of Stereo, then exercise a real custom dialog. */
export default function startupPromptProbe(pi: ExtensionAPI): void {
  const events: Array<{ type: string; kind: string }> = [];
  pi.on("ui_prompt_start", event => { events.push({ type: event.type, kind: event.kind }); });
  pi.on("ui_prompt_end", event => { events.push({ type: event.type, kind: event.kind }); });
  pi.on("agent_before_settle", async (_event, ctx) => {
    await setImmediate();
    const startup = events.slice();
    let host: (TUI & { handleTerminalInput(data: string): void }) | undefined;
    ctx.ui.setWidget("startup-prompt-probe", tui => {
      host = tui as TUI & { handleTerminalInput(data: string): void };
      return { render: () => [], invalidate() {} };
    });
    ctx.ui.setWidget("startup-prompt-probe", undefined);
    const dialog = ctx.ui.custom<string>((_tui, _theme, _keys, done) => ({
      render: () => ["REAL CUSTOM DIALOG"], invalidate() {},
      handleInput: () => done("accepted"),
    }));
    await setImmediate();
    host!.handleTerminalInput("\r");
    const result = await dialog;
    await setImmediate();
    await writeFile(path.join(ctx.cwd, "startup-prompt-events.json"), JSON.stringify({ startup, events, result }));
  });
}
