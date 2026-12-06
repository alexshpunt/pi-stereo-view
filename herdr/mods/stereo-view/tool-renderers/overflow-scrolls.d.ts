type ScrollPosition = {
  viewport_size(): { width: number };
  content_size(): { width: number };
  offset(): { x: number };
  release(): void;
};
type Panel<T> = { readonly handle: T; readonly startClipped: boolean; readonly endClipped: boolean };
export class ToolOverflowScrolls<T extends ScrollPosition> {
  constructor(createHandle: () => T);
  get(row: string, panel: string): Panel<T> | undefined;
  attach(row: string, panel: string): Panel<T>;
  sync(active: (row: string) => boolean): boolean;
  clear(): void;
}
