export function plannotatorDecision(text?: string): {
  id: string;
  subject: string;
  outcome: string;
  comments: number;
  targets: string[];
  body: string;
  switchedSession: string | null;
} | null;
export function herdrDelivery(text?: string): { address: string; name?: string; body: string } | null;
export function displayedText(row: { kind: string; text?: string; timestamp?: number }): string | undefined;
export function deliveryPreviewText(source: string): string;
export function messageClock(timestamp: unknown): string;
