import { appendFileSync, readFileSync } from "node:fs";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * A scripted model for the LPT-2252 spike. A prompt "tool <name> <json arguments>" makes the model
 * call that tool once; the next model request after its result answers "done". Every request is
 * counted in SPIKE_REQUEST_LOG, which proves that terminal input and stop never reach the model.
 */
export default function spikeProvider(pi: ExtensionAPI): void {
  let calls = 0;
  // Reloads extensions in this Pi process, as the user's /reload does.
  pi.registerCommand("spike-reload", { description: "Reload extensions", handler: async (_args, ctx) => { await ctx.reload(); } });
  pi.registerProvider("spike", {
    name: "Spike", api: "openai-completions", apiKey: "spike", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "spike", name: "Spike", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 4096 }],
    streamSimple(model, context) {
      if (process.env.SPIKE_REQUEST_LOG) appendFileSync(process.env.SPIKE_REQUEST_LOG, `${Date.now()} ${context.messages.slice(-3).map(m => m.role).join(",")}\n`);
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      let call: ToolCall | undefined;
      if (last?.role === "user") {
        // A completion notice for a finished terminal can follow the prompt as another user message.
        const trailing: string[] = [];
        for (let i = context.messages.length - 1; i >= 0 && context.messages[i]!.role === "user"; i--) {
          const content = context.messages[i]!.content;
          trailing.unshift(typeof content === "string" ? content : content.map(block => block.type === "text" ? block.text : "").join(""));
        }
        const source = trailing.find(text => /^tool \w+ \{/u.test(text)) ?? "";
        const match = /tool (\w+) (\{[\s\S]*\})\s*$/u.exec(source);
        if (match) call = { type: "toolCall", id: `spike-${Date.now().toString(36)}-${++calls}`, name: match[1]!, arguments: JSON.parse(match[2]!) };
        // "toolfile <name> <path>": the arguments are too large for a prompt (the broker caps a request line), read them from a file.
        const filed = /^toolfile (\w+) (\S+)\s*$/u.exec(trailing.find(text => /^toolfile \w+ \S+/u.test(text)) ?? "");
        if (filed) call = { type: "toolCall", id: `spike-${Date.now().toString(36)}-${++calls}`, name: filed[1]!, arguments: JSON.parse(readFileSync(filed[2]!, "utf8")) };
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
          const block = { type: "text" as const, text: "done" };
          const index = output.content.push(block) - 1;
          stream.push({ type: "text_start", contentIndex: index, partial: output });
          stream.push({ type: "text_delta", contentIndex: index, delta: "done", partial: output });
          stream.push({ type: "text_end", contentIndex: index, content: "done", partial: output });
        }
        stream.push({ type: "done", reason: call ? "toolUse" : "stop", message: output });
        stream.end();
      });
      return stream;
    },
  });
}
