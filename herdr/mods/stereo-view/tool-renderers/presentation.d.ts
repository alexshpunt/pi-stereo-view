type Theme = { background: string; foreground: string; surface: string; danger?: string; error?: string; success?: string; ansi1?: string; ansi2?: string };
export function detailColors(theme: Theme, card: string): Record<"panel" | "foldRest" | "foldHover" | "dangerText" | "metadata" | "panelMetadata" | "jsonString" | "jsonScalar" | "gripBlock" | "icon" | "iconHover" | "iconPressed" | "thumbnailEdge" | "thumbnailHover" | "added" | "removed" | "addedStrong" | "removedStrong", string>;
export function mutedToolStatus(theme: Theme & { muted?: string }, hue?: string): string;
export function terminalColors(theme: Theme & { accent?: string }, card: string): {
  surface: string; foreground: string; palette: readonly string[];
  hover: string; pressed: string; accent: string; danger: string;
};
export function toolCardSurface(theme: Theme, surface: string): string;
export function toolHoverSurface(theme: Pick<Theme, "background" | "surface"> & { hover: string }, card: string): string;
export function nestedCopyLayers(theme: Pick<Theme, "background" | "foreground"> & { hover: string }, rowHover: string): { hover: string; pressed: string };
export function imageCloseColors(theme: Theme & { hover: string; accent?: string }): { plate: string; hover: string; ink: string; hoverInk: string; focus: string };
export function wrapProseRows(source: string, columns: number): string[];
export function inertMarkdown(source: string): string;
export function jsonRows(source: string, colors: { jsonString: string; jsonScalar: string }): string[];
export function fitImage(bitmap: { w: number; h: number }, maxWidth: number, maxHeight: number): { w: number; h: number } | null;
export function changeRange(before: string, after: string): [number, number];
