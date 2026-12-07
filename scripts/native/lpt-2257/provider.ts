import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * A scripted offline model for the LPT-2254 native harness. Synthetic content only.
 *
 * - A user message "tool <name> <json arguments>" makes the model call that tool once; the next request after
 *   its result answers "done". Any other request answers "done" at once, so a terminal-completion notice that
 *   wakes the agent costs one scripted turn and nothing else.
 * - The harness starts a terminal without typing into the composer: it writes `lpt2254-trigger-<session>.json`
 *   (`<session>` = the name of the `--session` file without `.jsonl`; `{ "tool": "bash", "arguments": {...} }`)
 *   into the agent directory; this extension polls for it and
 *   sends the corresponding user message, exactly as if it had been typed. The model request count goes to
 *   LPT2254_REQUEST_LOG (set in the Pi environment by the harness) when present.
 */
const WATCH = Symbol.for("lpt2254.trigger-watch");

export default function lpt2254Provider(pi: ExtensionAPI): void {
  let calls = 0;
  pi.on("session_start", () => {
    const directory = process.env.PI_CODING_AGENT_DIR;
    const holder = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;
    if (!directory || holder[WATCH]) return;
    // One request file per session file (`--session …/<case>.jsonl`), so a Pi that outlives its case cannot take the
    // next case's request.
    const sessionArg = process.argv.indexOf("--session");
    const sessionName = sessionArg >= 0 ? basename(process.argv[sessionArg + 1] ?? "", ".jsonl") : "";
    const file = join(directory, sessionName ? `lpt2254-trigger-${sessionName}.json` : "lpt2254-trigger.json");
    const timer = setInterval(() => {
      if (!existsSync(file)) return;
      let request: { tool?: string; arguments?: object } | undefined;
      try { request = JSON.parse(readFileSync(file, "utf8")); unlinkSync(file); } catch { return; }
      if (!request?.tool) return;
      pi.sendUserMessage(`tool ${request.tool} ${JSON.stringify(request.arguments ?? {})}`);
    }, 250);
    timer.unref?.();
    holder[WATCH] = timer;
  });
  pi.on("session_shutdown", () => {
    const holder = globalThis as unknown as Record<symbol, ReturnType<typeof setInterval> | undefined>;
    if (holder[WATCH]) clearInterval(holder[WATCH]);
    holder[WATCH] = undefined;
  });
  pi.registerProvider("lpt2254", {
    name: "LPT-2254 scripted", api: "openai-completions", apiKey: "scripted", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "scripted", name: "Scripted", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 4096 }],
    streamSimple(model, context) {
      if (process.env.LPT2254_REQUEST_LOG) appendFileSync(process.env.LPT2254_REQUEST_LOG, `${Date.now()}\n`);
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      let call: ToolCall | undefined;
      if (last?.role === "user") {
        const trailing: string[] = [];
        for (let i = context.messages.length - 1; i >= 0 && context.messages[i]!.role === "user"; i--) {
          const content = context.messages[i]!.content;
          trailing.unshift(typeof content === "string" ? content : content.map(block => block.type === "text" ? block.text : "").join(""));
        }
        const source = trailing.find(text => /tool \w+ \{/u.test(text)) ?? "";
        const match = /tool (\w+) (\{[\s\S]*\})\s*$/u.exec(source);
        if (match) call = { type: "toolCall", id: `scripted-${Date.now().toString(36)}-${++calls}`, name: match[1]!, arguments: JSON.parse(match[2]!) };
      }
      const output: AssistantMessage = {
        role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: call ? "toolUse" : "stop",
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: output });
        if (call) {
          const index = output.content.push(call) - 1;
          stream.push({ type: "toolcall_start", contentIndex: index, partial: output });
          stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: output });
        } else {
          const text = "Done. The background terminal keeps running; its output stays in the dock.";
          const block = { type: "text" as const, text };
          const index = output.content.push(block) - 1;
          stream.push({ type: "text_start", contentIndex: index, partial: output });
          stream.push({ type: "text_delta", contentIndex: index, delta: text, partial: output });
          stream.push({ type: "text_end", contentIndex: index, content: text, partial: output });
        }
        stream.push({ type: "done", reason: call ? "toolUse" : "stop", message: output });
        stream.end();
      });
      return stream;
    },
  });
}
