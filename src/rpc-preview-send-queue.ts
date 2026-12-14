import { withoutImageResizeNotes, type Message, type TextRow } from "./rpc-preview-history.ts";
import { displayPasteAttachments } from "./rpc-paste-attachments.ts";

export type SendMode = "steer" | "followUp";
export type PendingSend = { mode: SendMode; state: "sending" | "queued" };
export type SendReceipt = { mode: SendMode; at: number; pendingId?: string };
export type QueuedAttachment = { name: string; image: boolean; source?: string };
type Item = { id: string; text: string; mode: SendMode; attachments?: QueuedAttachment[] };

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text => typeof text === "string");

/** Queue snapshots track pending sends; a removed item remains visible until delivery or settlement. */
export class RpcPreviewSendQueue {
  private queues: Record<SendMode, Item[]> = { steer: [], followUp: [] };
  private nextId = 0;
  private sending?: Item;
  private delivering: Item[] = [];

  begin(text: string, mode: SendMode, attachments?: QueuedAttachment[]): void {
    this.sending = { ...this.item(text, mode), attachments };
  }

  finish(): void {
    this.sending = undefined;
  }

  settle(): void {
    this.delivering = [];
  }

  clear(): void {
    this.finish();
    this.delivering = [];
    this.queues = { steer: [], followUp: [] };
  }

  update(steering: unknown, followUp: unknown): boolean {
    if (!strings(steering) || !strings(followUp)) return false;
    const removed: Item[] = [];
    for (const [mode, texts] of [["steer", steering], ["followUp", followUp]] as const) {
      const previous = this.queues[mode];
      // A delivery removes the first matching occurrence, including when two
      // adjacent entries have identical text. A new send appends at the end.
      if (texts.length === previous.length - 1) {
        let i = texts.length;
        while (i > 0 && texts[i - 1] === previous[i]!.text) i--;
        if (texts.slice(0, i).every((text, index) => text === previous[index]!.text)) {
          removed.push(previous[i]!);
          this.queues[mode] = [...previous.slice(0, i), ...previous.slice(i + 1)];
          continue;
        }
      }
      const byText = new Map<string, { items: Item[]; used: number }>();
      for (const item of previous) {
        const group = byText.get(item.text);
        if (group) group.items.push(item);
        else byText.set(item.text, { items: [item], used: 0 });
      }
      this.queues[mode] = texts.map(text => {
        const group = byText.get(text);
        const existing = group?.items[group.used++];
        if (existing) return existing;
        if (this.sending?.mode !== mode) return this.item(text, mode);
        const accepted = { ...this.sending, text };
        this.finish();
        return accepted;
      });
      for (const { items, used } of byText.values()) removed.push(...items.slice(used));
    }
    this.delivering.push(...removed);
    return true;
  }

  /** A dequeue alone is not delivery (for example after clearing the queue). */
  messageStarted(message: Message, at: number): SendReceipt | undefined {
    if (message.role !== "user") return;
    const content = message.content;
    const text = typeof content === "string" ? content : content?.find(block => block.type === "text")?.text;
    // Pi can append resize hints when it normalizes a queued image at delivery.
    const index = this.delivering.findIndex(candidate => text === candidate.text ||
      (Array.isArray(content) && content.some(block => block.type === "image") && text?.startsWith(`${candidate.text}\n\n`)));
    if (index < 0) return;
    const [candidate] = this.delivering.splice(index, 1);
    return { mode: candidate!.mode, at, pendingId: candidate!.id };
  }

  rows(): TextRow[] {
    const { steer, followUp } = this.queues;
    const make = ({ id, text, mode, attachments }: Item, state: PendingSend["state"]): TextRow => {
      const imageCount = attachments?.filter(item => item.image).length ?? 0;
      const display = displayPasteAttachments(withoutImageResizeNotes(text, imageCount), 0);
      const queuedPreviews = attachments?.flatMap(item => item.source ? [{ name: item.name, source: item.source }] : []);
      const fileAttachments = attachments?.length ? attachments.filter(item => !item.source).map(item => item.name) : display.fileAttachments;
      return { id, kind: "user", text: display.text, pendingSend: { state, mode },
        ...(queuedPreviews?.length ? { queuedPreviews } : {}), ...(fileAttachments?.length ? { fileAttachments } : {}) };
    };
    const pending = this.sending;
    return [
      ...this.delivering.filter(item => item.mode === "steer").map(item => make(item, "queued")),
      ...steer.map(item => make(item, "queued")),
      ...(pending?.mode === "steer" ? [make(pending, "sending")] : []),
      ...this.delivering.filter(item => item.mode === "followUp").map(item => make(item, "queued")),
      ...followUp.map(item => make(item, "queued")),
      ...(pending?.mode === "followUp" ? [make(pending, "sending")] : []),
    ];
  }

  private item(text: string, mode: SendMode): Item {
    return { id: `pending-send-${++this.nextId}`, text, mode };
  }
}
