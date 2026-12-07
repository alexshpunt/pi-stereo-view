// LPT-2252 spike host: a pane that opens the terminal popup and can be driven by a control file, so a native run can
// start scenarios and read back counts. The harness copies rpc-terminal-*.js beside this file before the run.
// Only counts, hashes and names are written out: never terminal text.
import { View, div } from "gpui-kit";
import { Button, Editor, EditorState, TextView, h_flex, v_flex } from "gpui-base";
import { appHome, closeOverlay, openOverlay, props as modProps, settings, theme } from "herdr";
import { readFile, writeFile } from "fs/promises";
import { TerminalPopup, Stat, hashText } from "./rpc-terminal-popup.js";
import { FixtureTerminalSource, fixtureLine } from "./rpc-terminal-fixture-source.js";

const DIR = () => `${appHome()}/data/terminal-spike`;
const performance = globalThis.performance ?? { now: () => Date.now() };
/** Module state is shared by every copy of this mod: the host pane hands the source to the overlay copy through it. */
const shared = { source: undefined, hooks: undefined, opener: undefined, rowKind: "ansi", popup: undefined, overlayId: undefined };

export default class TerminalSpikeHost extends View {
  init(props, cx) {
    const overlay = modProps()?.overlay;
    if (overlay) {
      // The popup copy: a Herdr overlay dialog. It builds the popup with its own cx and renders its panel.
      this.popup = new TerminalPopup({ cx, source: shared.source, overlay, opener: shared.opener, hooks: shared.hooks, rowKind: shared.rowKind });
      shared.popup = this.popup;
      this.popup.start(cx);
      return;
    }
    this.cx = cx;
    this.events = [];
    this.seq = 0;
    this.opener = cx.focus_handle();
    this.toggle = cx.focus_handle();
    this.mode = "popup";
    this.clipboard = [];
    this.probe = {};
    this.writes = 0;
    this.#poll();
    this.#publish();
  }

  event(name, data = {}) {
    this.n = (this.n ?? 0) + 1;
    this.events.push({ n: this.n, t: Date.now(), name, ...data });
    if (this.events.length > 120) this.events.shift();
    // The opener's own view restores focus (from its poll tick): the overlay's own call did not move it.
    if (name === "closed") this.restoreOpener = true;
  }

  #verifyCopy({ length, hash }) {
    let back;
    try { back = this.cx.read_from_clipboard(); } catch (error) { this.events.push({ t: Date.now(), name: "copy-readback-error", message: String(error.message ?? error) }); return; }
    this.events.push({ t: Date.now(), name: "copy-verify", length, hash, backLength: back?.length ?? null, backHash: back === undefined ? null : hashText(back), match: back !== undefined && back.length === length && hashText(back) === hash });
  }

  async #poll() {
    this.cx.timer.after(200, async () => {
      if (this.restoreOpener) {
        this.restoreOpener = false;
        const before = this.opener.is_focused();
        if (!before) this.opener.focus();
        this.event("host-focus-restore", { alreadyFocused: before });
      }
      try {
        const command = JSON.parse(await readFile(`${DIR()}/control.json`, "utf8"));
        if (command.seq > this.seq) {
          this.seq = command.seq;
          try { await this.#run(command); }
          catch (error) { this.event("error", { cmd: command.cmd, message: String(error?.message ?? error).slice(0, 300), stack: String(error?.stack ?? "").slice(0, 600) }); }
        }
      } catch { /* No control file yet, or a partial write; the next poll tries again. */ }
      this.#poll();
    });
  }

  async #run({ cmd, ...args }) {
    this.event("command", { cmd, args: Object.keys(args) });
    if (cmd === "open") {
      const t0 = performance.now();
      this.source?.dispose();
      this.source = new FixtureTerminalSource({ backlogChars: args.backlogChars ?? 1_000_000, ratePerSecond: args.rate ?? 0, tickMs: args.tickMs ?? 100, cx: this.cx, onAction: (what, detail) => this.event(`source-${what}`, detail) });
      this.buildMs = Math.round(performance.now() - t0);
      shared.source = this.source;
      shared.hooks = { event: (n, d) => this.event(n, d) };
      shared.opener = this.opener;
      shared.rowKind = args.rowKind ?? "ansi";
      const { width, height } = window.viewport_size();
      const w = Math.max(240, Math.min(720, width - 48)), h = Math.max(240, Math.min(548, height - 48));
      shared.overlayId = openOverlay({ mod: "terminal-spike", kind: "dialog", width: args.width ?? w, height: args.height ?? h, props: {} });
      this.event("overlay-opened", { width: args.width ?? w, height: args.height ?? h });
    } else if (cmd === "close") { if (shared.overlayId) closeOverlay(shared.overlayId); }
    else if (cmd === "rate") this.source?.setRate(args.value);
    else if (cmd === "burst") {
      let text = "";
      for (let i = 0; i < args.lines; i++) text += `${fixtureLine(this.source.next++)}\n`;
      const t0 = performance.now();
      this.source.emit(text);
      this.event("burst", { lines: args.lines, chars: text.length, emitMs: Math.round(performance.now() - t0) });
    } else if (cmd === "emit") this.source?.emit(args.text);
    else if (cmd === "end") this.source?.end(args.info);
    else if (cmd === "focus") (args.target === "opener" ? this.opener : this.toggle).focus();
    else if (cmd === "mode") { this.mode = args.value; this.probe = {}; this.#probeSetup(args); }
    else if (cmd === "clipboard") this.#clipboardTest(args.sizes ?? [1024, 65536, 1_000_000, 4_000_000]);
    else if (cmd === "append-editor") this.#editorAppend(args);
    else if (cmd === "editor-range") {
      const length = this.editorText.length;
      this.editor.set_selected_range({ start: args.start < 0 ? length + args.start : args.start, end: args.end < 0 ? length + args.end : args.end });
    } else if (cmd === "editor-copy") {
      const { start, end } = this.editor.selected_range();
      const text = this.editorText.slice(start, end);
      this.cx.write_to_clipboard(text);
      this.probe.copied = { start, end, length: text.length, hash: hashText(text) };
    }
    else if (cmd === "bench") {
      // Interpreter throughput: one pass over a string with a cheap per-unit operation, in a single event.
      let text = "";
      for (let n = 0; text.length < (args.chars ?? 200_000); n++) text += `${fixtureLine(n)}\n`;
      const t0 = performance.now();
      let h = 0;
      for (let i = 0; i < text.length; i++) h = (h + text.charCodeAt(i)) | 0;
      const ms = performance.now() - t0;
      this.probe.bench = { chars: text.length, ms: Math.round(ms * 10) / 10, unitsPerMs: Math.round(text.length / Math.max(ms, 0.1)), h };
    }
    this.cx.notify();
  }

  #clipboardTest(sizes) {
    let base = "";
    for (let n = 0; base.length < 65536; n++) base += `${fixtureLine(n)}\n`;
    for (const size of sizes) {
      const result = { size };
      try {
        const text = base.repeat(Math.ceil(size / base.length)).slice(0, size);
        result.hash = hashText(text);
        const t0 = performance.now();
        this.cx.write_to_clipboard(text);
        result.writeMs = Math.round((performance.now() - t0) * 10) / 10;
        let back;
        for (let attempt = 0; attempt < 3 && back === undefined; attempt++) {
          try { back = this.cx.read_from_clipboard(); } catch (error) { result.readError = String(error.message ?? error).slice(0, 160); }
        }
        result.back = back?.length ?? null;
        result.match = back === text;
      } catch (error) { result.error = String(error.message ?? error).slice(0, 200); }
      this.clipboard.push(result);
    }
  }

  #probeSetup({ value, chars = 1_000_000 }) {
    const { font, font_size: size } = settings();
    let text = "";
    for (let n = 0; text.length < chars; n++) text += `${fixtureLine(n)}\n`;
    this.probe.chars = text.length;
    const t0 = performance.now();
    if (value === "editor") {
      this.editor = EditorState.new({ value: text, readonly: true, line_numbers: false, folding: false, soft_wrap: true, font_family: font, font_size: size });
      this.probe.createMs = Math.round(performance.now() - t0);
      this.editorText = text;
    } else if (value === "textview") {
      this.textviewSource = `\`\`\`\n${text.split("\n").slice(0, args_rows(chars)).join("\n")}\n\`\`\``;
      this.probe.createMs = Math.round(performance.now() - t0);
    }
  }

  #editorAppend({ lines = 200, ticks = 20, tickMs = 100 }) {
    const stat = new Stat();
    let n = 100000;
    let left = ticks;
    const step = () => {
      if (!this.editor || left-- <= 0) { this.probe.append = stat.summary(); this.cx.notify(); return; }
      let add = "";
      for (let i = 0; i < lines; i++) add += `${fixtureLine(n++)}\n`;
      this.editorText += add;
      const t0 = performance.now();
      this.editor.set_value(this.editorText);
      stat.add(performance.now() - t0);
      this.cx.notify();
      this.cx.timer.after(tickMs, step);
    };
    step();
  }

  #publish() {
    this.cx.timer.after(400, () => {
      this.#publish();
      try {
        const focus = { opener: this.opener.is_focused(), toggle: this.toggle.is_focused() };
        if (this.editor) { try { this.probe.range = this.editor.selected_range(); this.probe.editorLength = this.editorText.length; } catch (error) { this.probe.rangeError = String(error.message ?? error).slice(0, 120); } }
        const state = { at: Date.now(), seq: this.seq, mode: this.mode, buildMs: this.buildMs, focus, popup: shared.popup?.snapshot(), events: this.events, clipboard: this.clipboard, probe: this.probe,
          window: window.viewport_size(), zoom: settings().zoom };
        writeFile(`${DIR()}/state.json`, JSON.stringify(state)).catch(() => {});
      } catch (error) { this.events.push({ t: Date.now(), name: "publish-error", message: String(error?.message ?? error).slice(0, 200) }); }
    });
  }

  /** The overlay copy goes away (Esc, backdrop click, closeOverlay, or quit). */
  async close() {
    this.popup?.dispose();
  }

  render() {
    if (this.popup) return this.popup.renderPanel();
    const t = theme();
    const button = (id, label, handle, onClick) => Button.new(id).h(28).px(12).rounded(6).border_1().border_color(t.border).track_focus(handle).tab_stop(true)
      .cursor_pointer().hover(s => s.bg(t.hover)).focus(s => s.border_2().border_color(t.accent)).on_click(onClick).child(label);
    const root = v_flex().size_full().bg(t.canvas ?? t.background).text_color(t.foreground).p(12).gap(8);
    root.child(h_flex().gap(8).child(button("spike-open", "Open terminal", this.opener, () => this.#run({ cmd: "open", rate: 0 })))
      .child(button("spike-toggle", "Activity toggle", this.toggle, () => this.event("toggle-click"))));
    if (this.mode === "editor" && this.editor) {
      root.child(div().id("spike-editor").flex_1().min_h(0).border_1().border_color(t.border).child(Editor.new(this.editor).size_full()));
    } else if (this.mode === "textview" && this.textviewSource) {
      root.child(div().id("spike-textview").flex_1().min_h(0).overflow_y_scrollbar().border_1().border_color(t.border)
        .child(TextView.markdown("spike-tv", this.textviewSource).static_code(true).selectable(true).scrollable(false)));
    } else {
      root.child(div().text_color(t.muted).child(`Terminal popup spike · ${this.events.length} events`));
    }
    return root;
  }
}

function args_rows(chars) { return Math.max(100, Math.floor(chars / 70)); }
