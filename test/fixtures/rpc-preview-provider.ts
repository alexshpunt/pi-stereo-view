import { setTimeout as sleep } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const SAVED_PROMPT = "# Review the sample\nKeep **this** and `that` literal.\n<sample> & [labels]";
export const LIVE_PROMPT = "Run the file, command, and custom tools.";
export const FOCUS_PROMPT = "Open the keyboard focus fixture.";
export const FOLLOW_PROMPT = "Exercise a streaming follow fixture.";
export const RICH_FOLLOW_PROMPT = "Exercise a rich streaming follow fixture.";
export const LIVE_PAGE_HTML = '<!doctype html><style>body{margin:0;padding:12px;background:#1a5668;color:white;border-radius:6px}strong{font-size:20px}</style><strong>Release summary</strong><br>Three stages in this preview.<br><button onclick="this.textContent=&quot;Click received&quot;">Click to verify</button>';
export const REASONING_PROMPT = "Review the reasoning activity.";
export const DURATION_PROMPT = "Measure the inventory call.";
export const NOTICES_PROMPT = "Observe the helper stop and background wait.";
export const REPLICA_NOTICE = '<hc from="t5 check-helper">Sub-agent in herdr:t5 stopped (idle).\n\nreply: HELPER_CHECKED</hc>';
export const WAIT_NOTICE = '<hc from="t5 check-helper">herdr:t5 stopped.\n\nreply: WAIT_CHECKED</hc>';

const REASONING_PARTS = [
  "I’ll compare the inventory with the **review checklist** before I report the result. ",
  "The list combines the saved artifact and its validation report. I need to check both records rather than infer the state of one from the other.\n\n",
  "- The artifact should identify the selected candidate.\n- The report should name the checks that ran. A successful check alone is not evidence that the final file is present.\n\n",
  "I’ll make one local `preview_inventory` call, keep its result separate from the reasoning, and use the exact returned names in the reply.  ",
];
export const REASONING_SOURCE = REASONING_PARTS.join("");
export const RICH_REPLY = [
  "## Release checklist", "**Candidate B** is ready. This is native Markdown with a `fixture` value.",
  "```typescript\nconst candidate = { name: 'B', ready: true };\n```",
  "![Candidate alignment](./candidate.png)",
  "```mermaid width=360 height=106\nflowchart LR\n  Build --> Verify --> Review\n```",
  '```vega-lite width=360 height=130\n{"data":{"values":[{"stage":"Build","count":4},{"stage":"Verify","count":3},{"stage":"Review","count":2}]},"mark":"bar","encoding":{"x":{"field":"stage","type":"nominal"},"y":{"field":"count","type":"quantitative"}}}\n```',
  '```html live id=release-summary width=360 height=70\n' + LIVE_PAGE_HTML + '\n```',
].join("\n\n");

const FOCUS_REPLY = [
  "## Keyboard focus fixture",
  "The live text box and the Pi composer should both accept input without hiding this page.",
  '```html live id=keyboard-focus width=400 height=110\n<!doctype html><style>body{margin:0;padding:12px;background:#1a5668;color:white;border-radius:6px}label,output{display:block;margin-bottom:6px}input{font:inherit}</style><label>Live text <input autocomplete="off" spellcheck="false" aria-label="Live text" oninput="document.querySelector(\'output\').textContent=this.value"></label><output aria-label="Live text value"></output>\n```',
].join("\n\n");

const calls: ToolCall[] = [
  { type: "toolCall", id: "preview-read", name: "read", arguments: { path: "preview.txt", offset: 1, limit: 3 } },
  { type: "toolCall", id: "preview-bash", name: "bash", arguments: { command: "printf 'Build: ready\\nChecks: passed\\n'" } },
  { type: "toolCall", id: "preview-custom", name: "preview_inventory", arguments: { batch: "release-B", filter: { active: true } } },
];

/** A local in-process Pi provider. It never uses the model's declared URL. */
export default function rpcPreviewProvider(pi: ExtensionAPI): void {
  let sendFixtureNotices = false;
  pi.on("input", async event => {
    // Let the broker expose the in-flight state before Pi accepts this fixture draft.
    if (event.text === "History marker follow-up") await sleep(250);
  });
  pi.on("before_agent_start", event => {
    if (event.messageType === "user" && event.prompt === NOTICES_PROMPT) sendFixtureNotices = true;
  });
  pi.on("agent_settled", () => {
    if (!sendFixtureNotices) return;
    sendFixtureNotices = false;
    pi.sendMessage({ customType: "herdr-replica", content: REPLICA_NOTICE, display: true,
      details: { kind: "subagent", status: "idle", terminal: "t5", name: "check-helper" } }, { triggerTurn: false });
    pi.sendMessage({ customType: "model-context", content: "HIDDEN_NOTICE_PAYLOAD", display: false });
    pi.sendMessage({ customType: "herdr-agents-wait", content: [{ type: "text", text: WAIT_NOTICE }], display: true,
      details: { status: "stopped", agents: ["herdr:t5"] } }, { triggerTurn: true });
  });
  if (process.env.RPC_PREVIEW_FIXTURE_TIMING_FOOTER === "1") {
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.setStatus("paste-composer.footer", JSON.stringify({ footer: [], footerRight: ["status:tps"] }));
    });
  }
  pi.registerTool({ name: "preview_inventory", label: "Inventory", description: "Return the deterministic fixture inventory.",
    parameters: Type.Object({ batch: Type.String(), filter: Type.Object({ active: Type.Boolean() }) }),
    async execute(_id, args, signal, onUpdate) {
      if (args.batch === "follow-reference") {
        for (const text of ["Follow partial one.", "Follow partial one. Follow partial two grows the result."]) {
          onUpdate?.({ content: [{ type: "text", text }], details: { batch: args.batch } });
          await sleep(2500, undefined, { signal });
        }
      }
      if (args.batch === "duration-reference") await sleep(8_000, undefined, { signal });
      const usage = args.batch === "reasoning-reference" ? {
        input: 13, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 18,
        cost: { input: 0.00042, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.00042 },
      } : undefined;
      return { content: [{ type: "text", text: "Two records match the fixture filter." }], details: { batch: args.batch, active: 2, records: ["artifact", "report"] }, usage };
    } });
  pi.registerProvider("rpc-preview-fixture", {
    name: "RPC preview fixture", api: "openai-completions", apiKey: "fixture", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "fixture", name: "RPC preview fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 4096 },
    { id: "fixture-thinking", name: "Fixture Reasoning", reasoning: true, input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 4096 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const last = context.messages.at(-1);
      const user = context.messages.filter(message => message.role === "user").at(-1);
      const source = user?.content;
      const rawPrompt = typeof source === "string" ? source : source?.map(block => block.type === "text" ? block.text : "").join("");
      // The isolated desktop can load pi-chrono; the model sees the saved prefix.
      const prompt = rawPrompt?.replace(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]\n/, "").trim();
      const richFollow = model.id === "fixture-thinking" && prompt === RICH_FOLLOW_PROMPT;
      const reasoningPrompt = model.id === "fixture-thinking" && (prompt === REASONING_PROMPT || richFollow);
      const reasoningFixture = reasoningPrompt && last?.role === "user";
      const durationPrompt = prompt === DURATION_PROMPT;
      const durationFixture = durationPrompt && last?.role === "user";
      const stopProbe = prompt?.startsWith("Abort the scripted reply");
      const plain = prompt?.startsWith("History marker ");
      const instantFixture = prompt === SAVED_PROMPT || prompt === FOCUS_PROMPT;
      const noticesFixture = prompt === NOTICES_PROMPT || prompt === WAIT_NOTICE;
      const followFixture = prompt === FOLLOW_PROMPT;
      const plan = last?.role === "user" && !instantFixture && !stopProbe && !plain && !noticesFixture && !followFixture;
      const text = followFixture ? "A streaming response grows while the reader follows it. ".repeat(12)
        : noticesFixture ? (prompt === WAIT_NOTICE ? "I received the wait result." : "Waiting for the helper.")
        : reasoningPrompt
        ? reasoningFixture ? "" : richFollow ? ("## Streaming follow\n\nThe **inventory** has a `checked` artifact and report.\n\n" + "- Follow the next item as the answer grows.\n").repeat(8)
          : "The inventory contains an artifact and its validation report."
        : durationPrompt ? durationFixture ? "" : "The timed inventory call finished."
        : prompt === SAVED_PROMPT ? RICH_REPLY : prompt === FOCUS_PROMPT ? FOCUS_REPLY : stopProbe
        ? "The first chunk arrived. The scripted turn stays active until Stop is pressed."
        : plain ? "Use the scroll wheel to continue through the sample history. The reply remains readable as the next message reaches the bottom of the view." : plan
        ? "I’ll inspect the saved file, run a local check, and read the custom inventory."
        : "### Checks complete\n\nThe file, command, and inventory returned in order. **Candidate B is ready for review.**";
      const output: AssistantMessage = {
        role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 35, output: 24, cacheRead: 0, cacheWrite: 0, totalTokens: 59, cost: { input: reasoningFixture ? 0.00061 : 0, output: 0, cacheRead: 0, cacheWrite: 0, total: reasoningFixture ? 0.00061 : 0 } },
        stopReason: plan ? "toolUse" : "stop",
      };
      void (async () => {
        const startDelay = Number(process.env.RPC_PREVIEW_FIXTURE_START_MS ?? 0);
        if (startDelay) await sleep(startDelay, undefined, { signal: options?.signal });
        stream.push({ type: "start", partial: output });
        if (reasoningFixture) {
          const reasoning = { type: "thinking" as const, thinking: "" };
          const delay = Number(process.env.RPC_PREVIEW_REASONING_DELAY_MS ?? 1000);
          output.content.push(reasoning);
          stream.push({ type: "thinking_start", contentIndex: 0, partial: output });
          for (const delta of REASONING_PARTS) {
            await sleep(delay, undefined, { signal: options?.signal });
            reasoning.thinking += delta;
            stream.push({ type: "thinking_delta", contentIndex: 0, delta, partial: output });
          }
          await sleep(delay, undefined, { signal: options?.signal });
          stream.push({ type: "thinking_end", contentIndex: 0, content: reasoning.thinking, partial: output });
        }
        if (text) {
          const block = { type: "text" as const, text: "" };
          const contentIndex = output.content.push(block) - 1;
          stream.push({ type: "text_start", contentIndex, partial: output });
          for (const delta of text.match(/[\s\S]{1,14}/g) ?? []) {
            if (!instantFixture && !plain) await sleep(Number(process.env.RPC_PREVIEW_FIXTURE_CHUNK_MS ?? 100), undefined, { signal: options?.signal });
            block.text += delta;
            stream.push({ type: "text_delta", contentIndex, delta, partial: output });
          }
          if (stopProbe) await sleep(30_000, undefined, { signal: options?.signal });
          stream.push({ type: "text_end", contentIndex, content: text, partial: output });
        }
        if (plan) for (const call of reasoningFixture || durationFixture ? calls.slice(-1) : calls) {
          const toolCall = reasoningFixture || durationFixture ? { ...call, id: `${call.id}-${context.messages.length}`,
            arguments: { ...call.arguments, batch: durationFixture ? "duration-reference" : richFollow ? "follow-reference" : "reasoning-reference" } } : { ...call };
          const callIndex = output.content.push(toolCall) - 1;
          stream.push({ type: "toolcall_start", contentIndex: callIndex, partial: output });
          stream.push({ type: "toolcall_end", contentIndex: callIndex, toolCall, partial: output });
        }
        if (reasoningFixture) {
          const hidden = { type: "thinking" as const, thinking: "[Reasoning redacted]",
            redacted: true, thinkingSignature: "FIXTURE_OPAQUE_REASONING" };
          const hiddenIndex = output.content.push(hidden) - 1;
          stream.push({ type: "thinking_start", contentIndex: hiddenIndex, partial: output });
          stream.push({ type: "thinking_end", contentIndex: hiddenIndex, content: hidden.thinking, partial: output });
        }
        stream.push({ type: "done", reason: plan ? "toolUse" : "stop", message: output });
        stream.end();
      })().catch(error => {
        output.stopReason = options?.signal?.aborted ? "aborted" : "error";
        output.errorMessage = error.message;
        stream.push({ type: "error", reason: output.stopReason, error: output });
        stream.end();
      });
      return stream;
    },
  });
}
