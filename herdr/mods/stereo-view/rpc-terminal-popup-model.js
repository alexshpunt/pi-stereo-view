// What the terminal popup decides, without a pixel: confirmation of Stop, Send, Ctrl+C, Copy and the notices that go with them.
//
// The popup's view (rpc-terminal-popup.js) draws `view()` and forwards clicks and keys here. Every action that reaches the
// terminal goes through the TerminalFeed; none of them is retried by itself. Notices are fixed sentences: terminal text, the
// command and the typed input never enter them.
import { ENTER, terminalState } from "./rpc-terminal-feed.js";

const COPIED_MS = 2500;

export class TerminalPopupModel {
  /**
   * @param {{ id: string, feed: import("./rpc-terminal-feed.js").TerminalFeed, store: import("./rpc-terminal-store.js").TerminalStore,
   *   changed: () => void, now?: () => number }} options
   */
  constructor({ id, feed, store, changed, now = () => Date.now() }) {
    this.id = id;
    this.feed = feed;
    this.store = store;
    this.changed = changed;
    this.now = now;
    this.confirming = false;
    this.following = true;
    /** "idle" | "busy" | "copied" */
    this.copying = "idle";
    this.copyUntil = 0;
    this.notice = "";
    this.expired = false;
    this.disposed = false;
    /** The last picture of the terminal: the header stays when the manager forgets it. */
    this.last = store.get(id);
    this.chain = Promise.resolve();
  }

  item() {
    const item = this.store.get(this.id);
    if (item) this.last = item;
    return item;
  }

  state() { return terminalState(this.item(), this.store, this.expired); }

  /** Everything the view draws. */
  view() {
    const state = this.state();
    const item = this.last;
    return {
      state,
      item,
      confirming: this.confirming && state.canStop,
      following: this.following,
      copyLabel: this.copying === "busy" ? "Copying…" : this.copying === "copied" && this.now() < this.copyUntil ? "Copied" : "Copy output",
      copyBusy: this.copying === "busy",
      notice: this.notice,
      placeholder: state.canInput ? "Type input…" : "Input unavailable",
    };
  }

  /** Called every tick: closes what no longer applies (a confirmation for a terminal that ended meanwhile). */
  sync() {
    const state = this.state();
    let changed = false;
    if (this.confirming && !state.canStop) { this.confirming = false; changed = true; }
    if (this.copying === "copied" && this.now() >= this.copyUntil) { this.copying = "idle"; changed = true; }
    // A notice about a request is stale once the terminal has moved on to an ended state.
    if (changed) this.changed();
  }

  setFollowing(value) {
    if (this.following === value) return;
    this.following = value;
    this.changed();
  }

  /** The log is gone: older pages cannot load, and a copy can only take what is loaded. */
  markExpired() {
    if (this.expired) return;
    this.expired = true;
    this.notice = "The rest of this terminal's output is no longer kept.";
    this.changed();
  }

  askStop() {
    if (this.confirming || !this.state().canStop) return false;
    this.confirming = true;
    this.notice = "";
    this.changed();
    return true;
  }

  cancelStop() {
    if (!this.confirming) return false;
    this.confirming = false;
    this.changed();
    return true;
  }

  /** Stop through the bridge: the output and the exit status stay. Never retried by itself. */
  async confirmStop() {
    if (!this.confirming) return;
    this.confirming = false;
    this.notice = "";
    this.changed();
    const result = await this.feed.stop();
    if (this.disposed) return;
    if (!result.ok) this.notice = result.uncertain ? `${result.message} It may still be stopping.` : result.message;
    this.changed();
  }

  /**
   * Send one line of input. Requests are chained, so two quick sends reach the terminal in the order they were made.
   * @returns {Promise<{ ok: boolean }>} `ok: false` means the text did not reach the terminal for certain or maybe not at all
   */
  send(text) {
    const run = async () => {
      if (this.disposed) return { ok: false };
      if (!this.state().canInput) {
        this.notice = "The terminal is not accepting input.";
        this.changed();
        return { ok: false };
      }
      const result = await this.feed.input(text + ENTER);
      if (this.disposed) return { ok: result.ok };
      this.notice = result.ok ? "" : result.uncertain ? `Input was not confirmed. ${result.message}` : `Input was not delivered. ${result.message}`;
      this.changed();
      return { ok: result.ok, uncertain: !result.ok && result.uncertain };
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  /** Ctrl+C to the terminal. Does not stop it by itself and does not close the popup. */
  async interrupt() {
    if (!this.state().canInput) return { ok: false };
    const result = await this.feed.key("interrupt");
    if (this.disposed) return { ok: result.ok };
    this.notice = result.ok ? "" : `Ctrl+C was not delivered. ${result.message}`;
    this.changed();
    return { ok: result.ok };
  }

  /**
   * Copy the whole retained output: the log is read page by page, so the text in the transcript (the newest part) is not
   * all. Without a log (expired) it falls back to the loaded text and says so.
   * @param {{ write: (text: string) => void, loaded: () => string, yieldTurn?: () => Promise<void> }} io
   */
  async copy({ write, loaded, yieldTurn }) {
    if (this.copying === "busy") return;
    this.copying = "busy";
    this.notice = "";
    this.changed();
    let text;
    let note = "";
    const all = await this.feed.readAll({ yieldTurn, cancelled: () => this.disposed });
    if (this.disposed) return;
    if (all.ok) {
      text = all.text;
      if (all.truncated) note = "Copied the newest part: the output is longer than the clipboard takes.";
    } else if (all.code === "expired") {
      this.markExpired();
      text = loaded();
      note = "Copied what is still loaded: the rest of the output is no longer kept.";
    } else {
      this.copying = "idle";
      this.notice = `Could not read the output. ${all.message}`;
      this.changed();
      return;
    }
    try {
      write(text);
      this.copying = "copied";
      this.copyUntil = this.now() + COPIED_MS;
      this.notice = note;
    } catch {
      this.copying = "idle";
      this.notice = "The clipboard could not take the output.";
    }
    this.changed();
  }

  dispose() {
    this.disposed = true;
    this.feed.close();
  }
}
