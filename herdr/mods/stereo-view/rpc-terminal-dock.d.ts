import type { DockContext, DockOccupant } from "./rpc-dock-host.js";
import type { TerminalItem, TerminalStore } from "./rpc-terminal-store.js";

export const TERMINAL_DOCK_ID: string;
export const DOCK_TITLE: string;
/** More running terminals than this turn the cards into a compact list. */
export const LIST_AFTER: number;
/** A focus ring that shows for keyboard focus only where the App has `focus_visible`, and on any focus otherwise. */
export function focusRing<T>(element: T, t: Record<string, string>): T;
export function formatElapsed(ms: number): string;
export function promptGlyph(shell: string, family?: "posix" | "powershell" | "cmd"): string;
export function dockCount(count: number): string;
export function stateText(item: Pick<TerminalItem, "status">, elapsedMs: number): string;

export class TerminalDock implements DockOccupant {
  constructor(options: { store: TerminalStore; onOpen?: (item: TerminalItem) => void; focusHandle?: (id: string) => unknown; now?: () => number });
  store: TerminalStore;
  id: string;
  order: number;
  priority: "normal";
  open: boolean;
  onOpen?: (item: TerminalItem) => void;
  visible(): boolean;
  preferredMode(): "expanded" | "strip";
  toggle(): void;
  layout(): "cards" | "list";
  probe(): { open: boolean; count: number; stale: boolean; layout: "cards" | "list" };
  render(mode: "expanded" | "strip", ctx: DockContext): unknown;
}
