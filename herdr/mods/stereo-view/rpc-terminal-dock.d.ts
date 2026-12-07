import type { DockContext, DockOccupant } from "./rpc-dock-host.js";
import type { TerminalItem, TerminalStore } from "./rpc-terminal-store.js";

export const TERMINAL_DOCK_ID: string;
export const DOCK_TITLE: string;
export function formatElapsed(ms: number): string;
export function promptGlyph(shell: string, family?: "posix" | "powershell" | "cmd"): string;
export function dockCount(count: number): string;
export function stateText(item: Pick<TerminalItem, "status">, elapsedMs: number): string;

export class TerminalDock implements DockOccupant {
  constructor(options: { store: TerminalStore; onOpen?: (item: TerminalItem) => void; focusHandle?: (id: string) => unknown; now?: () => number });
  id: string;
  order: number;
  priority: "normal";
  open: boolean;
  onOpen?: (item: TerminalItem) => void;
  visible(): boolean;
  preferredMode(): "expanded" | "strip";
  toggle(): void;
  probe(): { open: boolean; count: number; stale: boolean };
  render(mode: "expanded" | "strip", ctx: DockContext): unknown;
}
