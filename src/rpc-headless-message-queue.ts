export type MessageOutcome = { v: 1; id: string; outcome: "queued" | "submitted" | "failed" | "refused" | "unknown"; reason?: string };
type Entry = { result: MessageOutcome; done: Promise<void>; resolve: () => void };

/** Serializes headless prompt submissions and retains their outcomes for this broker's lifetime. */
export class HeadlessMessageQueue {
  private readonly entries = new Map<string, Entry>();
  private tail = Promise.resolve();
  private ready = false;
  private release!: () => void;
  private readonly startup = new Promise<void>(resolve => { this.release = resolve; });

  private readonly deliver: (text: string) => Promise<unknown>;

  constructor(deliver: (text: string) => Promise<unknown>) { this.deliver = deliver; }

  start(): void { this.ready = true; this.release(); }

  status(id: string): MessageOutcome {
    return this.entries.get(id)?.result ?? { v: 1, id, outcome: "unknown" };
  }

  send(id: string, text: string, deliver = () => this.deliver(text)): Entry {
    const existing = this.entries.get(id);
    if (existing) return existing;
    let resolve!: () => void;
    const done = new Promise<void>(finish => { resolve = finish; });
    const entry: Entry = { result: { v: 1, id, outcome: "queued" }, done, resolve };
    this.entries.set(id, entry);
    this.tail = this.tail.then(async () => {
      await this.startup;
      try {
        await deliver();
        entry.result = { v: 1, id, outcome: "submitted" };
      } catch (error) {
        entry.result = { v: 1, id, outcome: "failed", reason: error instanceof Error ? error.message : String(error) };
      } finally { entry.resolve(); }
    });
    return entry;
  }

  async answer(id: string, text: string, deadline: number): Promise<MessageOutcome> {
    const entry = this.send(id, text);
    if (!this.ready || entry.result.outcome !== "queued" || deadline <= Date.now()) return entry.result;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([entry.done, new Promise<void>(resolve => { timer = setTimeout(resolve, Math.min(deadline - Date.now(), 2_147_483_647)); })]);
    clearTimeout(timer);
    return entry.result;
  }
}
