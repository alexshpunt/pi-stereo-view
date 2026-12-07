export type DockMode = "expanded" | "strip" | "hidden";
export type DockPlacement = "activity" | "chat";

/** What the view gives an occupant to render with. */
export interface DockContext {
  t: Record<string, string>;
  typography: { ui: string; mono: string; uiSize: number; monoSize: number };
  placement: DockPlacement;
  width: number;
  wake(): void;
  /** The Activity rows' fold glyph, open (down) or closed (right), in a given color. */
  fold(open: boolean, color: string): unknown;
}

export interface DockOccupant {
  id: string;
  order: number;
  priority: "normal" | "exclusive";
  visible(): boolean;
  preferredMode?(): "expanded" | "strip" | undefined;
  render(mode: "expanded" | "strip", ctx: DockContext): unknown;
  probe?(): object;
}

export const DOCK_GAP: number;
export const DOCK_PAD: { top: number; side: number; bottom: number };
export const DOCK_CHAT_MAX_WIDTH: number;

export class DockHost {
  register(occupant: DockOccupant): () => void;
  resolve(): { occupant: DockOccupant; mode: DockMode }[];
  readonly shown: boolean;
  render(ctx: Partial<DockContext> & { placement: DockPlacement }): unknown;
  snapshotForProbe(): { occupants: Record<string, unknown>[] };
}
