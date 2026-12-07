// LPT-2252 spike: a synthetic terminal source with the interface the popup reads from.
//
//   read({ before?, limit })   -> Promise<{ text, nextBefore?, truncated, ended }>  an older page, whole lines only
//   subscribe(onAppend, onEnded) -> unsubscribe                                      live text after the backlog
//   input(text), key("interrupt"), stop()                                            user actions, acknowledged
//
// Everything here is generated. No real terminal content is used or logged.

const WORDS = ["build", "compile", "link", "test", "cache", "fetch", "unpack", "verify", "emit", "bundle"];

/** One deterministic line, mixing plain text, tabs and, now and then, Unicode and a long run. */
export function fixtureLine(n) {
  const word = WORDS[n % WORDS.length];
  const head = `[${String(n).padStart(7, "0")}] ${word.padEnd(8)}`;
  switch (n % 37) {
    case 5: return `${head}\tcolumns\tand\ttabs\there`;
    case 11: return `${head} 漢字かな交じり文 emoji 😀🚀 e\u0301 accent Привет`;
    case 17: return `${head} ${"x".repeat(240)} end`;
    case 23: return `${head} progress [${"#".repeat(n % 10)}${".".repeat(10 - (n % 10))}]`;
    default: return `${head} step ${n} of the synthetic run, took ${(n * 7) % 997} ms`;
  }
}

/** A progress bar that redraws in place with CR, as a download or build tool does. */
export function progressFrames(count = 20) {
  let out = "";
  for (let i = 0; i <= count; i++) out += `\rDownloading [${"#".repeat(i)}${" ".repeat(count - i)}] ${String(i * 5).padStart(3)}%`;
  return `${out}\n`;
}

/**
 * @param {{ backlogChars?: number, ratePerSecond?: number, tickMs?: number, cx: { timer: { after(ms: number, f: () => void): unknown } },
 *   onAction?: (what: string, detail?: unknown) => void }} options
 */
export class FixtureTerminalSource {
  constructor({ backlogChars = 1_000_000, ratePerSecond = 0, tickMs = 100, cx, onAction = () => {} }) {
    this.cx = cx;
    this.onAction = onAction;
    this.tickMs = tickMs;
    this.ratePerSecond = ratePerSecond;
    this.next = 0;
    this.pages = []; // Older text, oldest page first, each a whole number of lines.
    this.live = new Set();
    this.ended = false;
    this.disposed = false;
    // Build the retained backlog as pages of about 64 KiB, the unit `read` hands out.
    let page = "", chars = 0;
    const PAGE = 64 * 1024;
    for (; chars < backlogChars; this.next++) {
      const line = `${fixtureLine(this.next)}\n`;
      page += line;
      chars += line.length;
      if (this.next === 40) page += progressFrames();
      if (page.length >= PAGE) { this.pages.push(page); page = ""; }
    }
    if (page) this.pages.push(page);
    this.initialTail = Math.min(this.pages.length, 2); // The popup first asks for the newest pages.
    this.cursor = this.pages.length; // `before` cursors count pages from the oldest.
    this.inputs = [];
    this.#schedule();
  }

  /** Newest page first on the first call; then older ones as the cursor walks back. */
  async read({ before, limit = 1 } = {}) {
    const end = before === undefined ? this.pages.length : before;
    const start = Math.max(0, end - limit);
    const text = this.pages.slice(start, end).join("");
    return { text, nextBefore: start > 0 ? start : undefined, truncated: false, ended: this.ended };
  }

  subscribe(onAppend, onEnded) {
    const subscriber = { onAppend, onEnded };
    this.live.add(subscriber);
    return () => this.live.delete(subscriber);
  }

  setRate(ratePerSecond) { this.ratePerSecond = ratePerSecond; }

  emit(text) {
    for (const subscriber of this.live) subscriber.onAppend(text);
  }

  end(info = { exitCode: 0, status: "completed" }) {
    if (this.ended) return;
    this.ended = true;
    for (const subscriber of this.live) subscriber.onEnded(info);
  }

  async input(text) { this.inputs.push(text.length); this.onAction("input", { length: text.length }); }
  async key(name) { this.onAction("key", { name }); }
  async stop() { this.onAction("stop"); this.end({ exitCode: null, status: "stopped" }); }

  dispose() { this.disposed = true; this.live.clear(); }

  #schedule() {
    if (this.disposed) return;
    this.cx.timer.after(this.tickMs, () => {
      if (this.disposed) return;
      if (!this.ended && this.ratePerSecond > 0 && this.live.size) {
        const count = Math.max(1, Math.round(this.ratePerSecond * this.tickMs / 1000));
        let text = "";
        for (let i = 0; i < count; i++) text += `${fixtureLine(this.next++)}\n`;
        this.emit(text);
      }
      this.#schedule();
    });
  }
}
