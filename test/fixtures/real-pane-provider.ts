import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setTimeout as sleep } from "node:timers/promises";

const model = (id: string, reasoning = true) => ({
  id, name: id, reasoning, input: ["text"] as ("text")[], contextWindow: 128_000, maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

/** A model-only double: deterministic local streams for real Pi and real His processes. */
export default function paneModelProvider(pi: ExtensionAPI): void {
  const streamSimple = (selected: Parameters<Parameters<ExtensionAPI["registerProvider"]>[1]["streamSimple"] & {}>[0],
    context: Parameters<NonNullable<Parameters<ExtensionAPI["registerProvider"]>[1]["streamSimple"]>>[1]) => {
    const output: AssistantMessage = {
      role: "assistant", content: [], api: selected.api, provider: selected.provider, model: selected.id,
      timestamp: Date.now(), stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    void (async () => {
      const delay = Number(process.env.PANE_TEST_STREAM_DELAY_MS ?? 0);
      if (delay > 0) await sleep(delay);
      const user = context.messages.filter(message => message.role === "user").at(-1);
      const content = user?.content;
      const prompt = typeof content === "string" ? content
        : content?.map(part => part.type === "text" ? part.text : "").join("") ?? "";
      const text = `Synthetic response to ${prompt}`;
      output.content.push({ type: "text", text });
      stream.push({ type: "start", partial: output });
      stream.push({ type: "text_start", contentIndex: 0, partial: output });
      stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
      stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
      stream.push({ type: "done", reason: "stop", message: output });
      stream.end();
    })();
    return stream;
  };

  pi.registerProvider("offline", {
    name: "Offline pane fixture", baseUrl: "http://127.0.0.1:1", apiKey: "fixture", api: "openai-completions",
    models: [model("fixture"), model("slow")], streamSimple,
  });
  // A later selection proves that a switch and a recovered headless launch keep the new model and reasoning level.
  pi.registerProvider("new", {
    name: "New pane fixture", baseUrl: "http://127.0.0.1:1", apiKey: "fixture", api: "openai-completions",
    models: [model("second")], streamSimple,
  });
  // A model whose provider has no configured credential makes real Pi reject a prompt synchronously.
  pi.registerProvider("authless", {
    name: "Authless pane fixture", baseUrl: "http://127.0.0.1:1", apiKey: "$PANE_TEST_ABSENT_API_KEY",
    api: "openai-completions", models: [model("locked")], streamSimple,
  });
}
