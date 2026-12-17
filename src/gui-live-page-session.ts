import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

type Session = Pick<ExtensionContext["sessionManager"], "getCwd" | "getSessionId" | "getLeafEntry" | "getEntry">;

/** A live page must have the same storage identity when recreated from Pi's saved session. */
export class LivePageSession {
  readonly sessionId: string;
  readonly cwd: string;
  private readonly ids = new WeakMap<object, string>();
  private leaf: string | undefined;

  private readonly session: Session;

  constructor(session: Session) {
    this.session = session;
    this.sessionId = session.getSessionId();
    this.cwd = session.getCwd();
    this.resetBranch();
  }

  resetBranch(): void { this.leaf = this.session.getLeafEntry()?.id; }

  /** Restored components carry Pi's ID; map only new entries for components created during streaming. */
  capture(): void {
    if (this.session.getSessionId() !== this.sessionId) return;
    const leaf = this.session.getLeafEntry();
    let entry = leaf;
    while (entry && entry.id !== this.leaf) {
      if (entry.type === "message" && entry.message.role === "assistant") this.ids.set(entry.message, entry.id);
      entry = entry.parentId ? this.session.getEntry(entry.parentId) : undefined;
    }
    this.leaf = leaf?.id;
  }

  entryId(source: Component): string | undefined {
    if (!this.sessionId || this.session.getSessionId() !== this.sessionId || source.constructor.name !== "AssistantMessageComponent") return undefined;
    const native = source as Component & { messageId?: unknown; lastMessage?: unknown; isStreaming?: boolean };
    const message = native.lastMessage;
    if (native.isStreaming || !message || typeof message !== "object") return undefined;
    let id = typeof native.messageId === "string" ? native.messageId : this.ids.get(message);
    // Pi appends after message_end handlers and native UI listeners; a request can be the first call after the append.
    if (!id) { this.capture(); id = this.ids.get(message); }
    const entry = id ? this.session.getEntry(id) : undefined;
    return entry?.type === "message" && entry.message.role === "assistant" && entry.message === message ? entry.id : undefined;
  }
}
