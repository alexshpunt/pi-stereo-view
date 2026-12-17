import type { Entry } from "./rpc-preview-history.ts";

// How a background terminal ended, as Pi Agent IDE saved it in the session.
//
// When a background terminal finishes, Agent IDE appends a UI-only `terminal-completion-display` entry (the same entry the TUI
// draws as a completion card), and a GUI Stop appends the same entry. Older sessions hold the visible `terminal-completion`
// message instead. Both name the launching tool call in `parentToolCallId`, which Agent IDE sets only when the terminal belongs
// to this very session, so a retained process of another session never attaches to a reused call id.
//
// The result is the durable half of a tool row's terminal status: it survives a restart of Pi and the end of the terminal's
// time in the manager, when the live picture of the terminals is gone. The live picture, when there is one, wins.

export const COMPLETION_ENTRY = "terminal-completion-display";
export const COMPLETION_MESSAGE = "terminal-completion";

const ENDED = new Set(["completed", "failed", "stopped", "cancelled", "lost"]);
const MAX_PER_CALL = 16;
const MAX_CALLS = 512;

/** One terminal that ended. Times are the manager's wall clock in milliseconds. */
export type TerminalEnd = {
  id: string; status: string; exitCode?: number; signal?: number; startedAt?: number; endedAt?: number; elapsedMs?: number;
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const finite = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

function end(raw: unknown): TerminalEnd | undefined {
  const session = record(raw);
  const { id, status } = session;
  if (typeof id !== "string" || !id || id.length > 64 || typeof status !== "string" || !ENDED.has(status)) return;
  const result: TerminalEnd = { id, status };
  for (const key of ["exitCode", "signal", "startedAt", "endedAt", "elapsedMs"] as const) {
    const value = finite(session[key]);
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/**
 * The saved endings by launching tool call id, from one branch of the session. The order of the entries does not matter: a
 * notice may be saved before the tool result of its launch (a call that starts several terminals, or a long one) or after it.
 * A terminal that is named again later in the branch replaces its earlier ending.
 */
export function savedTerminalEnds(branch: readonly Entry[]): Map<string, TerminalEnd[]> {
  const byCall = new Map<string, Map<string, TerminalEnd>>();
  for (const entry of branch) {
    let owner: unknown, sessions: unknown;
    if (entry.type === "custom" && entry.customType === COMPLETION_ENTRY) {
      const data = record(entry.data);
      owner = data.parentToolCallId;
      sessions = data.sessions;
    } else if (entry.type === "custom_message" && entry.customType === COMPLETION_MESSAGE) {
      const details = record(entry.details);
      owner = details.parentToolCallId;
      sessions = details.sessions;
    } else continue;
    if (typeof owner !== "string" || !owner || !Array.isArray(sessions)) continue;
    let ends = byCall.get(owner);
    if (!ends) {
      if (byCall.size >= MAX_CALLS) continue;
      byCall.set(owner, ends = new Map());
    }
    for (const raw of sessions) {
      const item = end(raw);
      if (item && (ends.size < MAX_PER_CALL || ends.has(item.id))) ends.set(item.id, item);
    }
  }
  return new Map([...byCall].map(([call, ends]) => [call, [...ends.values()]]));
}
