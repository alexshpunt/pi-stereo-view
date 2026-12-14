import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { Message } from "./rpc-preview-history.ts";
import { COMPLETION_MESSAGE } from "./rpc-terminal-notices.ts";

export type SessionCard = { text: string; title: string; caption?: string; herdr?: true; customType?: string;
  parentToolCallId?: string; requestId?: string; sender?: { name?: string; address?: string }; noticeStatus?: string; agentKind?: "replica" | "sub-agent"; chatOnly?: true };

function label(value: unknown): string | undefined {
  return typeof value === "string" ? stripTerminalSequences(value).replace(/\s+/gu, " ").trim().slice(0, 160) || undefined : undefined;
}

/** Pi's display flag is the opt-in. Do not copy extension details or model-only messages to the GUI. */
export function sessionCard(message: Message, hasTool: (id: string) => boolean): SessionCard | undefined {
  if (message.display !== true) return;
  const details = message.details as Record<string, unknown> | undefined;
  // Already represented by the launching tool's terminal status in saved history.
  const parent = details?.parentToolCallId;
  if (message.customType === COMPLETION_MESSAGE && typeof parent === "string" && hasTool(parent)) return;
  const { content } = message;
  const text = stripTerminalSequences(typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n")
    : "");
  if (!text.trim()) return;
  const customType = label(message.customType);
  const parentToolCallId = label(details?.parentToolCallId);
  const requestId = label(details?.requestId);
  const status = label(details?.status);
  const metadata = { ...(customType ? { customType } : {}), ...(parentToolCallId ? { parentToolCallId } : {}),
    ...(requestId ? { requestId } : {}), ...(status ? { noticeStatus: status } : {}) };
  if (message.customType === "stereo-ask-answer") return { text, title: "User answer", chatOnly: true, ...metadata };
  if (message.customType === "herdr-replica") {
    const kind = details?.kind === "subagent" ? "Sub-agent" : "Replica";
    const title = details?.reminded === true ? `${kind} idle reminder`
      : details?.status === "failed" ? `${kind} failed` : `${kind} stopped`;
    const name = label(details?.name);
    const terminal = label(details?.currentTerminal) ?? label(details?.terminal);
    const address = terminal && (terminal.startsWith("herdr:") ? terminal : `herdr:${terminal}`);
    return { text, title, caption: [name, address].filter(Boolean).join(" · ") || undefined, herdr: true, ...metadata,
      agentKind: details?.kind === "subagent" ? "sub-agent" : "replica",
      ...(name || address ? { sender: { name, address } } : {}) };
  }
  if (message.customType === "herdr-agents-wait") {
    const title = details?.status === "failed" ? "Herdr wait failed" : "Herdr agents stopped";
    const agents = Array.isArray(details?.agents) ? details.agents.slice(0, 20).map(label).filter(Boolean).join(", ") : undefined;
    return { text, title, caption: agents || undefined, herdr: true, ...metadata };
  }
  return { text, title: "Message", caption: label(message.customType), ...metadata };
}
