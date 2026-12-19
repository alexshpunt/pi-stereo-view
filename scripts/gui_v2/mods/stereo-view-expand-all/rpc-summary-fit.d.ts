export const SUMMARY_ELLIPSIS: "…";
export function activityMetricBudget(body: number, leading: number): number;
export function thoughtUsageLabels(usage: string): string[];
export function fitThoughtUsage(labels: string[], widths: ReadonlyMap<string, number>, budget: number, previewReserve: number): string;

export class SummaryFit {
  constructor(text: string);
  available: number | undefined;
  widths: Map<number, number>;
  source(index: number): string;
  fits(available?: number): boolean;
  layout(options?: { allowBareEllipsis?: boolean }): {
    text: string;
    pending: boolean;
    elided: boolean;
    probe?: number;
  };
}
