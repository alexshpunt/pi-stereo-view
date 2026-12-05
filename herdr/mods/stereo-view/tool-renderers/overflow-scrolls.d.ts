type ScrollPosition = {
  viewport_size(): { width: number; height: number };
  content_size(): { width: number; height: number };
  offset(): { x: number; y: number };
  release(): void;
};
type Panel<T> = {
  readonly handle: T;
  readonly measured: boolean;
  readonly startClipped: boolean;
  readonly endClipped: boolean;
  readonly topClipped: boolean;
  readonly bottomClipped: boolean;
};
export class ToolOverflowScrolls<T extends ScrollPosition> {
  constructor(createHandle: () => T);
  get(row: string, panel: string): Panel<T> | undefined;
  attach(row: string, panel: string): Panel<T>;
  sync(active: (row: string) => boolean): boolean;
  clear(): void;
}
