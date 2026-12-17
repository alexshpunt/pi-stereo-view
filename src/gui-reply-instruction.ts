import { execFile } from "node:child_process";
import { performance } from "node:perf_hooks";
import { HOLD_LABEL } from "./gui-hold.ts";

const INSTRUCTION = [
  "## Rich replies in Stereo View",
  "Use normal Markdown by default. When it helps the reader, use a top-level fenced block: `mermaid` for diagrams, `vega-lite` for charts (a Vega-Lite JSON spec), or `html live id=<name> height=<px>` for an interactive page.",
  "Use a unique ID per live page within the reply and choose a fitting height. Put a complete HTML document and its data inside the fence, or add `src=./path.html` for a file in the workspace and leave the body empty.",
  "Live pages cannot use the network. The bundled scripts are `/assets/chart-4.5.1.umd.min.js` (classic script, global `Chart`) and `/assets/beautiful-mermaid-1.1.3.mjs` (ES module, exports `renderMermaidSVG`). Put external links in the surrounding Markdown.",
  "Let the page inherit Herdr’s theme; avoid hardcoded white backgrounds. If the user changes page state, save it with `pierdr.saveState(value)` and restore it with `pierdr.loadState()` on load.",
].join("\n\n");

// A visible mod refreshes every 700 ms. An old report must not stand in for
// the current pane after the user closes the App or switches spaces.
const GUI_REPORT_TTL_MS = 2500;

export class GuiReplyInstruction {
  private lastGui = -Infinity;

  report(ready: boolean): void {
    this.lastGui = ready ? performance.now() : -Infinity;
  }

  private recent(): boolean {
    return performance.now() - this.lastGui < GUI_REPORT_TTL_MS;
  }

  async prompt(systemPrompt: string, terminal: string, enabled: () => boolean): Promise<string | undefined> {
    if (!enabled() || !this.recent() || systemPrompt.includes(INSTRUCTION)) return undefined;
    // The label alone cannot prove GUI (a new pane may inherit the App default,
    // or a chosen GUI may still be preparing). It can veto an old mod report
    // immediately on a TUI switch, without waiting for the mod's next read.
    const terminalAllowsGui = await new Promise<boolean>(resolve => {
      execFile(process.env.HC_BIN || "hc", ["get", terminal, "--json"],
        { timeout: 500, windowsHide: true }, (error, stdout) => {
          if (error) return resolve(false);
          try {
            const { state, labels } = JSON.parse(stdout);
            resolve(state === "live" && labels != null &&
              (labels["herdr.view"] === undefined || labels["herdr.view"] === "gui") && !labels[HOLD_LABEL]);
          } catch { resolve(false); }
        });
    });
    if (terminalAllowsGui && enabled() && this.recent()) return systemPrompt + "\n\n" + INSTRUCTION;
    return undefined;
  }
}
