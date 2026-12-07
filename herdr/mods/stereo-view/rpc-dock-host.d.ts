export type DockMode = "expanded" | "strip" | "hidden";
export type DockPlacement = "activity" | "chat";

/** What the view gives an occupant to render with. */
export interface DockContext {
  t: Record<string, string>;
  typography: { ui: string; mono: string; uiSize: number; monoSize: number };
  placement: DockPlacement;
  width: number;
  wake(): void;
  /**
   * The focus handle the view made for a key (undefined until it exists: the view makes them outside a render), so an occupant
   * can track focus on its controls and move it between them.
   */
  focusHandle?(key: string): { focus(): void; is_focused(): boolean } | undefined;
  /** A mod icon by file name (without extension), tinted with the given color. */
  icon?(name: string, color: string): any;
  /** The Activity rows' fold glyph, open (down) or closed (right), in a given color. */
  fold(open: boolean, color: string): unknown;
  /** The view's budget for the whole stack, in logical pixels; the host turns it into `height`. */
  maxHeight?: number;
  /** A normal occupant is a strip only because an exclusive occupant is shown (set by the host). */
  forced?: boolean;
  /** The room one occupant may fill: `maxHeight` minus the stack's padding and gaps (set by the host). */
  height?: number;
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
  resolve(): { occupant: DockOccupant; mode: DockMode; forced: boolean }[];
  readonly shown: boolean;
  /** A visible occupant is exclusive (a blocking form), so the view gives the stack more room. */
  readonly exclusiveShown: boolean;
  render(ctx: Partial<DockContext> & { placement: DockPlacement }): unknown;
  snapshotForProbe(): { occupants: Record<string, unknown>[] };
}
