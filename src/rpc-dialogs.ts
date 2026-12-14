const METHODS = ["select", "confirm", "input", "editor"] as const;
type Method = typeof METHODS[number];
type Dialog = { id: string; method: Method; title: string; message?: string; options?: string[]; placeholder?: string; prefill?: string; expires?: number };
type Response = { type: "extension_ui_response"; id: string } & ({ cancelled: true } | { confirmed: boolean } | { value: string });

function isMethod(value: unknown): value is Method {
  return typeof value === "string" && METHODS.some(method => method === value);
}

/** Keep extension UI requests at the broker so a view can disconnect without answering for the user. */
export class RpcDialogs {
  private readonly dialogs = new Map<string, { dialog: Dialog; timer?: ReturnType<typeof setTimeout> }>();

  private readonly changed: () => void;
  private readonly now: () => number;

  constructor(changed: () => void, now = Date.now) {
    this.changed = changed;
    this.now = now;
  }

  get current(): Dialog | undefined {
    return this.dialogs.values().next().value?.dialog;
  }

  add(packet: Record<string, unknown>): boolean {
    const { id, method } = packet;
    if (typeof id !== "string" || !isMethod(method)) return false;
    const field = (value: unknown) => typeof value === "string" ? value : undefined;
    const dialog: Dialog = { id, method, title: field(packet.title) ?? "Pi needs your input" };
    if (method === "confirm") dialog.message = field(packet.message);
    if (method === "select" && Array.isArray(packet.options) && packet.options.every(option => typeof option === "string")) dialog.options = packet.options;
    if (method === "input") dialog.placeholder = field(packet.placeholder);
    if (method === "editor") dialog.prefill = field(packet.prefill);
    const delay = typeof packet.timeout === "number" && packet.timeout > 0 ? packet.timeout : undefined;
    if (delay !== undefined) dialog.expires = this.now() + delay;
    const previous = this.dialogs.get(id);
    if (previous?.timer) clearTimeout(previous.timer);
    const timer = delay === undefined ? undefined : setTimeout(() => this.remove(id), delay);
    this.dialogs.set(id, { dialog, timer });
    this.changed();
    return true;
  }

  answer(id: unknown, answer: unknown): Response {
    const dialog = this.current;
    if (!dialog || dialog.id !== id) throw new Error("This Pi dialog is no longer active.");
    if (dialog.expires !== undefined && dialog.expires <= this.now()) {
      this.remove(dialog.id);
      throw new Error("This Pi dialog has expired.");
    }
    const value = typeof answer === "object" && answer !== null ? answer as Record<string, unknown> : {};
    const base = { type: "extension_ui_response" as const, id: dialog.id };
    let response: Response;
    if (value.cancelled === true) response = { ...base, cancelled: true };
    else if (dialog.method === "confirm" && typeof value.confirmed === "boolean") response = { ...base, confirmed: value.confirmed };
    else if (dialog.method !== "confirm" && typeof value.value === "string" &&
      (dialog.method !== "select" || dialog.options?.includes(value.value))) response = { ...base, value: value.value };
    else throw new Error("Choose a valid answer for this Pi dialog.");
    this.remove(dialog.id);
    return response;
  }

  remove(id: string): void {
    const entry = this.dialogs.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.dialogs.delete(id);
    this.changed();
  }

  close(): void {
    for (const { timer } of this.dialogs.values()) clearTimeout(timer);
    this.dialogs.clear();
  }
}
