import type { TerminalItem } from "./terminal-bridge-hub.ts";

const GENERIC = "Pi has a pending turn, dialog, or extension operation.";

/** Background terminals that still run. Switching the pane view restarts Pi's writer and would end them. */
export function runningBackground(items: Iterable<Pick<TerminalItem, "background" | "status">>): number {
  let count = 0;
  for (const item of items) if (item.background && (item.status === "running" || item.status === "stopping")) count++;
  return count;
}

/** A reason belongs only to the same reservation, never a delayed status from another request. */
export function switchRefusalCode(status: string | undefined, reservation: string, running: number): string {
  const prefix = `${reservation}:`;
  return status?.startsWith(prefix) ? status.slice(prefix.length) : running ? "terminal-running" : "pending-work";
}

/**
 * The message for a switch that Pi's fence refused. `fence` is the status Pi answered with and `reservation` the token the
 * broker sent. A refusal while background terminals run names them and the way out; any other refusal keeps the generic text.
 */
export function switchRefusal(fence: string | undefined, reservation: string, running: number, mode: "gui" | "tui"): string {
  if (fence !== `refused:${reservation}` || running === 0) return GENERIC;
  const noun = running === 1 ? "1 background terminal is running" : `${running} background terminals are running`;
  return `${noun}. Stop ${running === 1 ? "it" : "them"}, or wait for ${running === 1 ? "it" : "them"} to finish, then switch to ${mode === "tui" ? "the TUI" : "GUI v1"}.`;
}
