import { setTimeout as sleep } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const SAVED_PROMPT = "# Review the sample\nKeep **this** and `that` literal.\n<sample> & [labels]";
export const LIVE_PROMPT = "Run the file, command, and custom tools.";
export const FOCUS_PROMPT = "Open the keyboard focus fixture.";
export const LIVE_PAGE_HTML = '<!doctype html><style>body{margin:0;padding:12px;background:#1a5668;color:white;border-radius:6px}strong{font-size:20px}</style><strong>Release summary</strong><br>Three stages in this preview.<br><button onclick="this.textContent=&quot;Click received&quot;">Click to verify</button>';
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
  if (process.env.RPC_PREVIEW_FIXTURE_TIMING_FOOTER === "1") {
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.setStatus("paste-composer.footer", JSON.stringify({ footer: [], footerRight: ["status:tps"] }));
    });
  }
  pi.registerTool({ name: "preview_inventory", label: "Inventory", description: "Return the deterministic fixture inventory.",
    parameters: Type.Object({ batch: Type.String(), filter: Type.Object({ active: Type.Boolean() }) }),
    async execute(_id, args) {
      return { content: [{ type: "text", text: "Two records match the fixture filter." }], details: { batch: args.batch, active: 2, records: ["artifact", "report"] } };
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
      const prompt = typeof source === "string" ? source : source?.map(block => block.type === "text" ? block.text : "").join("");
      const stopProbe = prompt?.startsWith("Abort the scripted reply");
      const plain = prompt?.startsWith("History marker ");
      const instantFixture = prompt === SAVED_PROMPT || prompt === FOCUS_PROMPT;
      const plan = last?.role === "user" && !instantFixture && !stopProbe && !plain;
      const text = prompt === SAVED_PROMPT ? RICH_REPLY : prompt === FOCUS_PROMPT ? FOCUS_REPLY : stopProbe
        ? "The first chunk arrived. The scripted turn stays active until Stop is pressed."
        : plain ? "Use the scroll wheel to continue through the sample history. The reply remains readable as the next message reaches the bottom of the view." : plan
        ? "I’ll inspect the saved file, run a local check, and read the custom inventory."
        : "### Checks complete\n\nThe file, command, and inventory returned in order. **Candidate B is ready for review.**";
      const output: AssistantMessage = {
        role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        usage: { input: 35, output: 24, cacheRead: 0, cacheWrite: 0, totalTokens: 59, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: plan ? "toolUse" : "stop",
      };
      void (async () => {
        const startDelay = Number(process.env.RPC_PREVIEW_FIXTURE_START_MS ?? 0);
        if (startDelay) await sleep(startDelay, undefined, { signal: options?.signal });
        stream.push({ type: "start", partial: output });
        const block = { type: "text" as const, text: "" };
        output.content.push(block);
        stream.push({ type: "text_start", contentIndex: 0, partial: output });
        for (const delta of text.match(/[\s\S]{1,14}/g) ?? []) {
          if (!instantFixture && !plain) await sleep(Number(process.env.RPC_PREVIEW_FIXTURE_CHUNK_MS ?? 100), undefined, { signal: options?.signal });
          block.text += delta;
          stream.push({ type: "text_delta", contentIndex: 0, delta, partial: output });
        }
        if (stopProbe) await sleep(30_000, undefined, { signal: options?.signal });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
        if (plan) for (const [index, call] of calls.entries()) {
          const toolCall = { ...call };
          output.content.push(toolCall);
          stream.push({ type: "toolcall_start", contentIndex: index + 1, partial: output });
          stream.push({ type: "toolcall_end", contentIndex: index + 1, toolCall, partial: output });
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
