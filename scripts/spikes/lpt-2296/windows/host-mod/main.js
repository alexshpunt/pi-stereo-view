// LPT-2296 spike host: a mock of GUI v2's Chat | Activity | dock-form | composer layout, driven by a control file, that opens F's floating
// windows through window-kit.js. The pane (`tab: active`) is the workspace; a second block under it is the composer (`role: "composer"`),
// a separate pane exactly as the paste composer is. Overlay copies (`props().overlay`) draw one floating window.
// Only counts, rectangles and names are written out: the texts are synthetic.
import { View, div } from "gpui-kit";
import { Button, Editor, EditorState, h_flex, v_flex } from "gpui-base";
import { appHome, props as modProps, settings, theme } from "herdr";
import { readFile, writeFile } from "fs/promises";
import * as kit from "./window-kit.js";
import { KitCopy, copyOf } from "./window-kit.js";

const MOD = "ask-window-spike";
const DIR = () => `${appHome()}/data/${MOD}`;
const now = () => (globalThis.performance ?? Date).now();
const ACTIVITY = { wide: 520, narrow: 280 };

/** Module state shared by the pane, the composer block and every window copy. */
const host = {
  activity: "wide", // wide | narrow | hidden
  pane: { w: 0, h: 0 }, // size of the pane view, from on_size_change
  paneOrigin: undefined, // absolute origin of the pane, from a pointer event
  formSize: { w: 0, h: 0 },
  formOrigin: undefined,
  view: undefined, // the pane's view, for notify
  seq: 0,
  events: [],
  focus: {}, // opener focus handles by kind
  timers: [],
  answer: undefined, // EditorState of the answer window, created by the pane
  clicks: [],
  rects: {},
  bodyClicks: 0,
  sel: undefined,
  probe: {},
  frames: undefined,
};

const event = (name, data = {}) => { host.events.push({ t: Date.now(), name, ...data }); if (host.events.length > 150) host.events.shift(); };

const LONG = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}: the quick brown fox jumps over the lazy dog, then reads a long context line that is wide enough to wrap in a narrow window.`).join("\n");

export default class AskWindowSpikeHost extends View {
  init(props, cx) {
    this.cx = cx;
    const own = modProps() ?? props;
    const info = copyOf(own);
    if (info) {
      this.copy = new KitCopy(cx, own);
      this.notice = cx.timer.every(250, cx2 => { try { cx2.notify(); } catch { /* gone */ } });
      return;
    }
    if ((modProps() ?? props)?.role === "composer") { this.role = "composer"; this.sendFocus = cx.focus_handle(); return; }
    this.role = "pane";
    host.view = this;
    host.focus = { sheet: cx.focus_handle(), context: cx.focus_handle(), answer: cx.focus_handle(), reset: cx.focus_handle() };
    host.answer = EditorState.new({ value: "Answer text lives in module state, not in a window copy.\n", soft_wrap: true, line_numbers: false, folding: false });
    host.rootFocus = cx.focus_handle();
    kit.registerHost({
      mod: MOD,
      viewport: () => { const s = window.viewport_size(); return { w: s.width, h: s.height }; },
      form: () => (host.formOrigin ? { l: host.formOrigin.x, t: host.formOrigin.y, r: host.formOrigin.x + host.formSize.w, b: host.formOrigin.y + host.formSize.h } : null),
      notify: () => this.cx.notify(),
      later: (ms, fn) => cx.timer.after(ms, fn),
      event,
    });
    kit.define("sheet", { title: "Questions · sheet", min: [360, 300], pref: [880, 700], build: () => sheetBody(), opener: host.focus.sheet });
    kit.define("context", { title: "Volunteer shifts · Context", min: [220, 200], pref: [560, 460], build: () => contextBody(), opener: host.focus.context });
    kit.define("answer", { title: "Your own answer", min: [280, 240], pref: [720, 560], build: () => answerBody(), opener: host.focus.answer });
    this.#poll();
    this.#publish();
    cx.timer.every(120, () => { kit.tick(); });
  }

  async #poll() {
    this.cx.timer.after(150, async () => {
      try {
        const command = JSON.parse(await readFile(`${DIR()}/control.json`, "utf8"));
        if (command.seq > host.seq) {
          host.seq = command.seq;
          try { await this.#run(command); } catch (error) { event("error", { cmd: command.cmd, message: String(error?.message ?? error).slice(0, 300), stack: String(error?.stack ?? "").slice(0, 500) }); }
        }
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 200);
        if (host.lastPollError !== message) {
          host.lastPollError = message; event("poll-error", { message });
          const base = DIR();
          const variants = { relative: "control.json", relativeState: "state.json", abs: `${base}/state.json`, backslash: base.replaceAll("/", "\\") + "\\state.json" };
          for (const [variant, path] of Object.entries(variants)) {
            readFile(path, "utf8").then(text => event("probe", { variant, ok: true, length: text.length }), err => event("probe", { variant, ok: false, message: String(err?.message ?? err).slice(0, 160) }));
          }
        }
        host.pollErrors = (host.pollErrors ?? 0) + 1;
      }
      this.#poll();
    });
  }

  run(command) { return this.#run(command).catch(error => event("error", { cmd: command.cmd, message: String(error?.message ?? error).slice(0, 300) })); }

  async #run({ cmd, ...args }) {
    event("command", { cmd, args: JSON.stringify(args).slice(0, 160) });
    if (cmd === "layout") host.activity = args.activity;
    else if (cmd === "open") kit.open(args.kind, { opener: host.focus[args.kind], focus: args.focus !== false });
    else if (cmd === "close") kit.close(args.kind);
    else if (cmd === "reset") kit.reset(args.kind);
    else if (cmd === "place") kit.place(args.kind, args.rect, "driver");
    else if (cmd === "options") Object.assign(kit.shared.options, args.options);
    else if (cmd === "focus") host.focus[args.target]?.focus();
    else if (cmd === "viewport") host.probe.viewportAsked = window.viewport_size();
    else if (cmd === "simulate-resize") this.#simulateResize(args);
    else if (cmd === "clear-log") { kit.shared.log.length = 0; host.events.length = 0; }
    this.cx.notify();
  }

  /** Drive swaps without a pointer, as fast as a drag would: the driver counts frames in which the window was missing. */
  #simulateResize({ kind, steps = 40, everyMs = 33, dx = 3, dy = 2 }) {
    const win = kit.shared.wins[kind];
    if (!win) return;
    const def = kit.shared.defs[kind];
    const start = { ...win.rect };
    let i = 0;
    host.probe.simulate = { kind, steps, everyMs, started: now(), swapMs: [] };
    const step = () => {
      if (i++ >= steps) { host.probe.simulate.ended = now(); return; }
      const next = { x: start.x, y: start.y, w: Math.max(def.min[0], start.w + dx * i), h: Math.max(def.min[1], start.h + dy * i) };
      const t0 = now();
      kit.swap(kind, next, "simulate");
      host.probe.simulate.swapMs.push(Math.round((now() - t0) * 10) / 10);
      this.cx.timer.after(everyMs, step);
    };
    step();
  }

  #publish() {
    this.cx.timer.after(300, () => {
      this.#publish();
      try {
        const s = window.viewport_size();
        const state = { at: Date.now(), seq: host.seq, activity: host.activity, viewport: { w: s.width, h: s.height }, pane: host.pane, paneOrigin: host.paneOrigin, formSize: host.formSize,
          formOrigin: host.formOrigin, zoom: settings().zoom, uiFontSize: settings().ui_font_size, kit: kit.snapshot(), probe: host.probe, rects: host.rects, clicks: host.clicks.slice(-20), bodyClicks: host.bodyClicks,
          focus: Object.fromEntries(Object.entries(host.focus).map(([k, h]) => { try { return [k, h.is_focused()]; } catch { return [k, null]; } })), rootFocused: host.rootFocus?.is_focused?.() ?? null,
          answerText: host.answer ? host.answer.value().length : null, events: host.events.slice(-60), pollErrors: host.pollErrors ?? 0 };
        writeFile(`${DIR()}/state.json`, JSON.stringify(state)).catch(() => {});
      } catch (error) { event("publish-error", { message: String(error?.message ?? error).slice(0, 200) }); }
    });
  }

  async close() { /* an overlay copy goes away; the kit decides by the current overlay id whether that was the user's close */ }

  render() {
    if (this.copy) return this.copy.render();
    if (this.role === "composer") return composer(this);
    return workspace(this);
  }
}

const palette = t => ({ plate: t.surface ?? t.background, line: t.border, text: t.foreground, muted: t.muted, accent: t.accent });

function lines(t, n, prefix) {
  const out = v_flex().flex_none();
  for (let i = 0; i < n; i++) out.child(div().h(18).flex_none().truncate().text_color(i % 5 === 0 ? t.foreground : t.muted).child(`${prefix} ${i + 1} — synthetic message text for the layout mock-up`));
  return out;
}

function button(id, label, handle, onClick, t) {
  const b = Button.new(id).h(28).flex_none().px(10).rounded(6).border_1().border_color(t.border).cursor_pointer().tab_stop(true)
    .hover(s => s.bg(t.hover)).focus(s => s.border_2().border_color(t.accent)).on_click(onClick);
  if (handle) b.track_focus(handle);
  b.child(label);
  // The wrapper reports where the button is (absolute origin from a pointer event, size from layout) so the driver can click it.
  return div().id(`wrap-${id}`).flex_none()
    .on_size_change(size => { host.rects[id] = { ...host.rects[id], w: size.width, h: size.height }; })
    .on_window_mouse_move(e => { host.rects[id] = { ...host.rects[id], x: e.position.x - (e.local_position?.x ?? 0), y: e.position.y - (e.local_position?.y ?? 0) }; })
    .child(b);
}

/** The dock form (an exclusive occupant of Activity, or of Chat when Activity is hidden). */
function form(t, view) {
  const p = palette(t);
  const el = v_flex().id("mock-form").flex_none().w_full().h(300).p(12).gap(8).bg(p.plate).border_1().border_color(p.line).rounded(12)
    .on_size_change(size => { host.formSize = { w: size.width, h: size.height }; })
    .on_window_mouse_move(e => { host.formOrigin = { x: e.position.x - (e.local_position?.x ?? 0), y: e.position.y - (e.local_position?.y ?? 0) }; })
    .child(div().font_weight(600).child("Volunteer shifts"))
    .child(div().text_color(p.muted).child("Question 5 of 7 · pick one — mock form, the dock occupant windows are placed beside"))
    .child(h_flex().gap(8).flex_wrap()
      .child(button("open-sheet", "Open as a sheet", host.focus.sheet, () => { kit.open("sheet", { opener: host.focus.sheet }); view.cx.notify(); }, t))
      .child(button("open-context", "Open context", host.focus.context, () => { kit.open("context", { opener: host.focus.context }); view.cx.notify(); }, t))
      .child(button("open-answer", "Write an answer", host.focus.answer, () => { kit.open("answer", { opener: host.focus.answer }); view.cx.notify(); }, t)));
  for (let i = 1; i <= 4; i++) el.child(div().h(24).px(8).flex().items_center().rounded(6).border_1().border_color(p.line).child(`Option ${i}`));
  return el;
}

/** Driver controls as real buttons, because a mod cannot read a control file in this build (see windows-findings.md, "fs read"). */
function debugRow(view, t) {
  const go = fn => () => { fn(); view.cx.notify(); };
  const run = cmd => go(() => view.run(cmd));
  const row = h_flex().flex_none().gap(6).flex_wrap();
  for (const b of [
    button("dbg-520", "520", null, run({ cmd: "layout", activity: "wide" }), t),
    button("dbg-280", "280", null, run({ cmd: "layout", activity: "narrow" }), t),
    button("dbg-hidden", "hidden", null, run({ cmd: "layout", activity: "hidden" }), t),
    button("dbg-sim", "sim", null, run({ cmd: "simulate-resize", kind: "answer" }), t),
    button("dbg-swap", "swap", null, run({ cmd: "options", options: { resizeMode: "swap" } }), t),
    button("dbg-release", "release", null, run({ cmd: "options", options: { resizeMode: "release" } }), t),
    button("dbg-mod", "mod-move", null, run({ cmd: "options", options: { moveMode: "mod" } }), t),
    button("dbg-native", "app-move", null, run({ cmd: "options", options: { moveMode: "native" } }), t),
    button("dbg-clear", "clear", null, run({ cmd: "clear-log" }), t),
    button("dbg-forget", "forget", null, go(() => { for (const k of ["sheet", "context", "answer"]) kit.reset(k); }), t),
  ]) row.child(b);
  return row;
}

function workspace(view) {
  const t = theme();
  const p = palette(t);
  const hidden = host.activity === "hidden";
  const activityW = ACTIVITY[host.activity];
  const chat = v_flex().id("mock-chat").flex_1().min_w(0).h_full().p(12).gap(4).overflow_hidden()
    .child(div().font_weight(600).child("Chat")).child(debugRow(view, t)).child(div().flex_1().min_h(0).overflow_hidden().child(lines(t, 38, "Chat")));
  if (hidden) chat.child(div().flex_none().w_full().max_w(784).mx_auto().child(form(t, view)));
  const row = h_flex().size_full().child(chat);
  if (!hidden) {
    row.child(div().flex_none().w(8).h_full().bg(p.line));
    row.child(v_flex().id("mock-activity").flex_none().w(activityW).h_full().overflow_hidden().p(8).gap(4)
      .child(div().font_weight(600).child("Activity")).child(div().flex_1().min_h(0).overflow_hidden().child(v_flex().gap(2).child(lines(t, 30, "Tool call"))))
      .child(form(t, view)));
  }
  return div().id("mock-root").size_full().relative().bg(t.canvas ?? t.background).text_color(p.text).text_size("0.85rem")
    .on_size_change(size => { host.pane = { w: size.width, h: size.height }; })
    .on_window_mouse_move(e => { host.paneOrigin = { x: e.position.x - (e.local_position?.x ?? 0), y: e.position.y - (e.local_position?.y ?? 0) }; })
    .child(row);
}

function composer(view) {
  const t = theme();
  const p = palette(t);
  return h_flex().size_full().p(12).gap(8).items_center().bg(t.canvas ?? t.background).border_t_1().border_color(p.line).text_color(p.text)
    .child(div().flex_1().h(56).rounded(8).border_1().border_color(p.line).px(10).flex().items_center().text_color(p.muted).child("Message — mock composer, a separate pane under the form"))
    .child(button("composer-send", "Send", view.sendFocus, () => event("composer-send-clicked"), t));
}

function sheetBody() {
  const t = theme();
  return v_flex().size_full().p(12).gap(6).overflow_hidden()
    .child(div().font_weight(600).child("Every question on one page"))
    .child(lines(theme(), 40, "Question"));
}

function contextBody() {
  const t = theme();
  return div().id("ctx-scroll").size_full().overflow_y_scroll().p(12).text_color(t.foreground).on_mouse_down("left", () => { host.bodyClicks++; }).child(div().child(LONG));
}

function answerBody() {
  const t = theme();
  return v_flex().size_full().p(12).gap(8)
    .child(div().flex_1().min_h(80).rounded(8).border_1().border_color(t.border).overflow_hidden().child(Editor.new(host.answer).size_full()))
    .child(div().flex_none().text_color(t.muted).child("Enter keeps the text; Esc closes and keeps it"));
}
