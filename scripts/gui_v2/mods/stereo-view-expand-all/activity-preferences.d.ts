export const DEFAULT_ACTIVITY_GAP: number;
export function fitActivityGap(requested: number, paneWidth: number, minimumBodyWidth: number): number;
export function fitsToolDuration(available: number, monoSize: number, name: string, duration: string | undefined, gap: number): boolean;
