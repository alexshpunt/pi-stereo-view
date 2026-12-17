type FocusHandle = { focus(): void; release(): void };
export class ToolImageFocus<T extends FocusHandle> {
  constructor(createHandle: () => T);
  open(row: string, key: string): void;
  handle(row: string, key: string): T | undefined;
  restore(isMounted: (row: string) => boolean): boolean;
  clear(): void;
}
