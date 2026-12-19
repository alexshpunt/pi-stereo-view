type HoverRow = { id: string; turn?: number; kind: string };
type HoverSlot = "block" | "header" | "clock" | "action";

type Pointer = { x: number; y: number };
type Hitbox = { left: number; top: number; width: number; height: number };
type FocusControl = { is_focused(): boolean };

export class RpcActivityKeyboardFocus {
  record(controls: FocusControl[]): void;
  clear(): boolean;
  owns(controls: (FocusControl | undefined)[]): boolean;
}

export class RpcTurnHover {
  enter(slot: HoverSlot, row: HoverRow, id?: string, bounds?: Hitbox): boolean;
  pointsAtAction(id: string, point: Pointer): boolean;
  rowActionState(rowId: string, point: Pointer): [id: string, hot: boolean] | undefined;
  pointsAtRow(rowId: string, point: Pointer): boolean;
  retireOutside(point: Pointer): boolean;
  leave(slot: HoverSlot, id: string): boolean;
  clear(rowId?: string): boolean;
  owns(slot: HoverSlot, id: string): boolean;
  ownsRow(slot: HoverSlot, rowId: string): boolean;
  highlightsTurn(turn: number): boolean;
  highlightsRow(row: HoverRow): boolean;
}
