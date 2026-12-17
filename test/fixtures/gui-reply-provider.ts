import { appendFileSync } from "node:fs";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Record only the presence of the instruction in the actual provider context, not the prompt. */
export default function guiReplyProvider(pi: ExtensionAPI): void {
  pi.registerProvider("gui-reply-test", {
    name: "Offline GUI reply test", api: "openai-completions", apiKey: "offline",
    baseUrl: "http://gui-reply-test.invalid",
    models: [{ id: "offline", name: "Offline GUI reply test", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
    streamSimple(model, context) {
      const prompts = context.messages.filter(message => message.role === "system").map(message => message.content).join("\n");
      const count = prompts.split("## Rich replies in Stereo View").length - 1;
      const formats = ["`mermaid`", "`vega-lite`", "html live id=<name> height=<px>", "/assets/chart-4.5.1.umd.min.js",
        "/assets/beautiful-mermaid-1.1.3.mjs", "pierdr.saveState(value)", "pierdr.loadState()", "avoid hardcoded white backgrounds"];
      const evidence = { count, complete: formats.every(format => prompts.includes(format)) };
      const receipt = process.env.GUI_REPLY_RECEIPT;
      if (receipt) appendFileSync(receipt, JSON.stringify(evidence) + "\n");
      const stream = createAssistantMessageEventStream();
      const output: AssistantMessage = {
        role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: output });
      const block = { type: "text" as const, text: "" };
      output.content.push(block);
      stream.push({ type: "text_start", contentIndex: 0, partial: output });
      block.text = `Rich reply instruction: ${count}`;
      stream.push({ type: "text_delta", contentIndex: 0, delta: block.text, partial: output });
      stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: output });
      stream.push({ type: "done", reason: "stop", message: output });
      stream.end();
      return stream;
    },
  });
}
