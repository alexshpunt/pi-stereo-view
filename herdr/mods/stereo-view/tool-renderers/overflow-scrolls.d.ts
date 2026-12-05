type ScrollPosition = {
  viewport_size(): { width: number; height: number };
  content_size(): { width: number; height: number };
  offset(): { x: number; y: number };
  scroll_to_item(index: number): void;
  release(): void;
};
type FocusHandle = {
  is_focused(): boolean;
  release(): void;
};
type Terminal = {
  commandPointerDown: boolean;
  readonly command?: FocusHandle;
  readonly output?: FocusHandle;
  readonly commandFocused: boolean;
  readonly outputFocused: boolean;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
};
type Panel<T> = {
  readonly handle: T;
  readonly measured: boolean;
  readonly startClipped: boolean;
  readonly endClipped: boolean;
  readonly topClipped: boolean;
  readonly bottomClipped: boolean;
  readonly terminal?: Terminal;
};
export class ToolOverflowScrolls<T extends ScrollPosition> {
  constructor(createHandle: () => T, createFocusHandle?: () => FocusHandle);
  get(row: string, panel: string): Panel<T> | undefined;
  attach(row: string, panel: string, terminal?: boolean): Panel<T>;
  sync(active: (row: string) => boolean): boolean;
  clear(): void;
}
