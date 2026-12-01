export function treeRenderSignature(entry: any, ctx: any, hoveredTurn: number, itemCache?: boolean): string;
export function treeItemCacheKey(generation: number, contentKey: number, index: number, item: any, win: { from: number; to: number }, preferences: any, hoveredTurn: number): string;
export function treeItemWindow(height: number, viewport: number, geometry: { offset: number; size: number } | null, lineHeight: number): { from: number; to: number };
import type { InspectAnsiRows } from "./tree-layout.js";
export interface NativeAnsiRows {
  (lines: readonly string[], options: { bg?: readonly (string | null)[]; foreground: string; palette: readonly string[]; inverseBackground: string; fontFamily: string; fontSize: number; lineHeight: number }): any;
  inspect: InspectAnsiRows;
}
export function createTreePanels(gpui: { div: any; h_flex: any; v_flex: any; v_virtual_list: any; AnsiRows?: NativeAnsiRows; TextView?: any }, deps: {
  spawnStream: (command: string, args: string[], options?: any) => any;
  target: (name: string) => { socket: string; on?: string; machine?: string; cwd?: string } | null;
  imageReady?: (id: string) => boolean;
  liveBrowser?: () => import("./reply-live-pages.js").LiveBrowser | undefined;
}): {
  active(name: string): boolean;
  claim(name: string): boolean;
  setVisibleLivePanes(names: ReadonlySet<string>): void;
  tickLivePages(shown: boolean): boolean;
  [method: string]: any;
};
