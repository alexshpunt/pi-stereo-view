import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** A deterministic offline model: only an explicit synthetic prompt starts a move. */
export default function teleportProvider(pi: ExtensionAPI): void {
  if (process.env.PI_STEREO_TEST_RECORD_ARGV === "1") {
    writeFileSync(join(process.env.HOME!, `argv-${process.pid}.json`), JSON.stringify(process.argv));
  }
  const record = process.env.PI_HERDR_TELEPORT_RECORD;
  const targetProcess = process.cwd() === join(process.env.HOME!, "target") && !!record;
  const restoredSource = process.cwd() === join(process.env.HOME!, "source") && !!record;
  const targetFailure = targetProcess && existsSync(join(process.env.HOME!, "fail-target"));
  // Pi silently falls back when a model is unavailable; terminate the arriving
  // target process instead, so the real broker must recover the source.
  if (targetFailure) process.exit(83);
  // A real Teleport destination validation abort: the target lacks the source's selected model.
  const abortTarget = targetProcess && existsSync(join(process.env.HOME!, "abort-target"));
  const holdArrival = targetProcess && existsSync(join(process.env.HOME!, "hold-arrival"));
  if (process.env.PI_STEREO_TEST_RECORD_ARGV === "1") {
    const lifecycle = join(process.env.HOME!, "teleport-lifecycle.jsonl");
    if (restoredSource) appendFileSync(lifecycle, JSON.stringify({ event: "source-start", pid: process.pid }) + "\n");
    if (targetProcess) process.on("exit", code => {
      try { appendFileSync(lifecycle, JSON.stringify({ event: "target-exit", pid: process.pid, code }) + "\n"); } catch { /* The fixture home may already be removed. */ }
    });
  }
  pi.on("session_start", () => {
    // The target starts normally but never reports its arrival to the broker.
    if (holdArrival) delete process.env.PI_HERDR_TELEPORT_RECORD;
  });
  const model = (id: string, reasoning: boolean) => ({ id, name: id, reasoning, input: ["text"] as ("text")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4096 });
  pi.registerProvider("teleport-fixture", {
    name: "Teleport fixture", baseUrl: "http://unused.invalid", apiKey: abortTarget ? "$TELEPORT_ABSENT_API_KEY" : "fixture", api: "openai-completions",
    models: [model("base", false), model("thinking", true)],
    streamSimple(selected, context) {
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      const user = context.messages.filter(message => message.role === "user").at(-1);
      const content = user?.content;
      const prompt = typeof content === "string" ? content : content?.map(part => part.type === "text" ? part.text : "").join("") ?? "";
      const action = last?.role === "user" && (prompt.includes("TELEPORT_TO_TARGET") || prompt.includes("TELEPORT_SAME_CWD")) ? "jump"
        : last?.role === "user" && prompt.includes("TELEPORT_BACK") ? "back" : undefined;
      const destination = prompt.includes("TELEPORT_SAME_CWD") ? process.cwd() : join(process.env.HOME!, "target");
      const message: AssistantMessage = {
        role: "assistant", content: action ? [{ type: "toolCall", id: `move-${context.messages.length}`, name: "teleport",
          arguments: action === "jump" ? { action, target: destination } : { action } }]
          : [{ type: "text", text: "Synthetic continuation completed." }],
        api: selected.api, provider: selected.provider, model: selected.id, stopReason: action ? "toolUse" : "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      queueMicrotask(() => { stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: action ? "toolUse" : "stop", message }); stream.end(); });
      return stream;
    },
  });
}
