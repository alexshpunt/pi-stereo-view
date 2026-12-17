import { statSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HISTORY_COMMAND, HISTORY_STATUS, isEntryId, startupHistoryProof, type HistoryHead } from "./rpc-history-head.ts";
import { STARTUP_CONTEXT_STATUS, startupContext } from "./rpc-startup-context.ts";

/** RPC-only and opt-in by the broker. The TUI never registers the command or emits history state. */
export function registerHistoryBridge(pi: ExtensionAPI) {
  let sequence = 0;
  function send(ctx: ExtensionContext, phase: HistoryHead["phase"], check?: { request: string; baseLeaf?: string | null; headless?: boolean }) {
    if (ctx.mode !== "rpc") return;
    const manager = ctx.sessionManager;
    const file = manager.getSessionFile();
    const saved = file ? statSync(file, { throwIfNoEntry: false }) : undefined;
    const boundary = saved?.isFile() ? { dev: saved.dev, ino: saved.ino, size: saved.size } : null;
    const leafId = manager.getLeafId();
    const proof = check?.baseLeaf !== undefined ? startupHistoryProof(check.baseLeaf, leafId, id => manager.getEntry(id), check.headless === true) : undefined;
    const head: HistoryHead = { version: 1, sequence: ++sequence, phase, sessionId: manager.getSessionId(), leafId, boundary,
      ...(check ? { request: check.request } : {}), ...(proof !== undefined ? { proof } : {}) };
    ctx.ui.setStatus(HISTORY_STATUS, JSON.stringify(head));
  }
  pi.on("session_start", (_event, ctx) => send(ctx, "startup"));
  // Pi emits message_end before persisting its entry. Its agent_settled extension hook follows persistence
  // and precedes the public agent_settled event; the broker can capture exactly that provisional suffix.
  pi.on("agent_settled", (_event, ctx) => send(ctx, "settled"));
  // Tool results have been persisted before the turn_end hook. Long agent runs do not keep every completed turn provisional.
  pi.on("turn_end", (_event, ctx) => send(ctx, "turn"));
  pi.on("session_compact", (_event, ctx) => send(ctx, "compaction"));
  pi.on("session_tree", (_event, ctx) => send(ctx, "tree"));
  pi.registerCommand(HISTORY_COMMAND, {
    description: "Internal: report the active saved history boundary to the GUI v2 broker",
    handler: async (args, ctx) => {
      if (ctx.mode !== "rpc" || args.length > 1024) return;
      let check: { request: string; baseLeaf?: string | null; headless?: boolean };
      try { check = JSON.parse(args); } catch { return; }
      if (!isEntryId(check?.request) || (check.baseLeaf != null && !isEntryId(check.baseLeaf))) return;
      // Reuse the already requested checkpoint; never issue a second prompt for context metadata.
      let options: unknown;
      try {
        const source = ctx as typeof ctx & { getSystemPromptOptions?: () => unknown };
        options = source.getSystemPromptOptions?.();
      } catch { /* Older or invalidated Pi contexts have no trusted catalogue. */ }
      ctx.ui.setStatus(STARTUP_CONTEXT_STATUS, JSON.stringify(startupContext(ctx.sessionManager.getSessionId(), check.request, options)));
      send(ctx, "requested", check);
    },
  });
}
