export function treeRenderSignature(entry: any, ctx: any, hoveredTurn: number, itemCache?: boolean): string;
export function treeItemCacheKey(generation: number, contentKey: number, index: number, item: any, win: { from: number; to: number }, preferences: any, hoveredTurn: number): string;
export function treeItemWindow(height: number, viewport: number, geometry: { offset: number; size: number } | null, lineHeight: number): { from: number; to: number };
export function createTreePanels(gpui: { div: any; h_flex: any; v_flex: any; v_virtual_list: any }, deps: {
  spawnStream: (command: string, args: string[], options?: any) => any;
  target: (name: string) => { socket: string; on?: string; machine?: string; cwd?: string } | null;
  parseAnsi?: (line: string) => any[];
}): {
  active(name: string): boolean;
  claim(name: string): boolean;
  [method: string]: any;
};
