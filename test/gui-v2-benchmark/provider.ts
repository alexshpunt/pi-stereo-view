import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sampleProcess } from "./guest-probe.mjs";

const name = "rpc-preview-fixture";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const CHUNKS = ["### Inventory\n\n", "**Status:** ", "ready for checks.\n\n", "- Redwood\n", "- Willow\n",
  "- Cedar\n\n", "```typescript\n", "const total = 3;\n", "const status = 'ready';\n", "```\n\n", "Final fixture text."];
const PROMPT = "Benchmark reply";

export default function install(pi: ExtensionAPI) {
  const root = process.env.STEREO_BENCH_TRACE;
  if (!root) throw new Error("The offline provider requires a private benchmark runtime.");
  sampleProcess(process.argv.includes("rpc") ? "pi-rpc" : "pi-tui");
  const log = join(root, "guest.jsonl");
  const emit = (event: string) => appendFileSync(log, JSON.stringify({
    event, role: "provider", pid: process.pid, epochMs: Date.now(),
  }) + "\n", { mode: 0o600 });
  pi.on("session_start", (_event, ctx) => {
    emit(ctx.model?.provider === name && ctx.model?.id === "fixture" ? "fixtureSelected" : "fixtureNotSelected");
  });

  pi.registerProvider(name, {
    name: "Offline benchmark fixture", api: "openai-completions",
    apiKey: "offline-fixture", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], cost,
      contextWindow: 2_000_000, maxTokens: 4096 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const content = context.messages.slice().reverse().find(message => message.role === "user")?.content;
      const prompt = typeof content === "string" ? content
        : content?.filter(part => part.type === "text").map(part => part.text).join("").trim();
      const output: AssistantMessage = {
        role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost }, stopReason: "stop",
      };
      void (async () => {
        if (prompt?.trim() !== PROMPT) throw new Error("Expected the benchmark prompt.");
        emit("providerStart");
        const block = { type: "text" as const, text: "" };
        stream.push({ type: "start", partial: output });
        output.content.push(block);
        stream.push({ type: "text_start", contentIndex: 0, partial: output });
        for (const delta of CHUNKS) {
          await sleep(145, undefined, { signal: options?.signal });
          block.text += delta;
          stream.push({ type: "text_delta", contentIndex: 0, delta, partial: output });
          emit("providerDelta");
        }
        stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: output });
        stream.push({ type: "done", reason: "stop", message: output });
        stream.end();
        emit("providerDone");
      })().catch((error: Error) => {
        output.stopReason = options?.signal?.aborted ? "aborted" : "error";
        output.errorMessage = error.message;
        stream.push({ type: "error", reason: output.stopReason, error: output });
        stream.end();
        emit("providerError");
      });
      return stream;
    },
  });
}
