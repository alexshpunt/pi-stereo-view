import { APP_SCROLLBAR_GUTTER } from "./scrollbar-gutter.js";
import { div, svg } from "gpui-kit";
import { Button, Input, InputState, ScrollHandle, h_flex, v_flex } from "gpui-base";
import { checking, props, run, theme, typography } from "herdr";
import { RpcPreviewClient } from "./rpc-preview-client.js";
import { paintRole } from "./rpc-typography.js";
import { recentActivity } from "./headless-mini-model.js";

// Variant A: compact sections above a fixed, single-line composer.
const PAD = 10, GAP = 6, ROW = 24, HEADER = 32, RADIUS = 6;
const REPLIES = 3, TOOLS = 5, HELD = 4, NARROW_HELD = 2, NARROW = 360;
const REPLY_LINES = 4, NARROW_REPLY_LINES = 2;
const TICK = 250, RETRY = 1500, TOAST = 6000, RETAIN = 60000;
const ICON = 14, SPIN_MS = 900;

function icon(name, color) {
  return svg(`mods/stereo-view/icons/${name}.svg`).size(ICON).text_color(color);
}

export class HeadlessMiniView {
  constructor(cx, spawnStream, shown, terminal) {
    this.cx = cx;
    this.spawnStream = spawnStream;
    this.shown = shown;
    this.terminal = terminal;
    this.rows = [];
    this.held = new Map();
    this.expanded = new Set();
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: `Message ${terminal.name || "agent"}…` });
    this.input.on("submit", () => this.send());
    this.input.on("change", () => this.wake());
    this.input.on("focus", () => { this.inputFocused = true; this.wake(); });
    this.input.on("blur", () => { this.inputFocused = false; this.wake(); });
    this.width = 0;
    this.processConnected = false;
    this.processKnown = false;
    this.ready = false;
    if (!checking()) this.tick();
  }

  wake() { if (!this.closed) this.cx.notify(); }

  tick() {
    if (this.closed) return;
    const visible = this.shown();
    if (!visible && this.client) {
      this.client.close();
      this.client = undefined;
      this.ready = false;
      this.processConnected = false;
      this.processKnown = false;
    } else if (visible && !this.client && (!this.retryAt || Date.now() >= this.retryAt)) this.connect();
    const now = Date.now();
    for (const [address, item] of this.held) if (item.endedAt && now - item.endedAt >= RETAIN) this.held.delete(address);
    const toastExpired = this.toast && now >= this.toast.until;
    if (toastExpired) this.toast = undefined;
    if (visible && (toastExpired || this.busy || this.toast || this.held.size)) this.wake();
    this.cx.timer.after(TICK, () => this.tick());
  }

  connect() {
    const { rpcSocket: socket, rpcMachine: machine } = props() ?? {};
    this.retryAt = undefined;
    try {
      const client = this.client = new RpcPreviewClient(this.spawnStream, this.cx, { socket, machine },
        (rows, busy, failure, composer) => {
          if (this.client !== client) return;
          this.rows = rows;
          this.busy = busy;
          this.failure = failure;
          this.composer = composer;
          this.ready = true;
          this.wake();
        }, message => {
          if (this.client !== client) return;
          this.client = undefined;
          this.ready = false;
          this.processConnected = false;
          this.processKnown = false;
          this.failure = message;
          this.retryAt = Date.now() + RETRY;
          this.wake();
        }, undefined, undefined, undefined, packet => this.receiveProcesses(packet));
    } catch (error) {
      this.failure = error.message;
      this.retryAt = Date.now() + RETRY;
      this.wake();
    }
  }

  receiveProcesses(packet) {
    if (packet.type === "processes.state") {
      this.processConnected = packet.connected === true;
      if (!this.processConnected) this.processKnown = false;
    }
    if (packet.type === "processes.snapshot" && Array.isArray(packet.processes)) {
      this.processKnown = true;
      const now = Date.now();
      const active = new Set();
      for (const process of packet.processes) {
        if (!process || typeof process.address !== "string" || typeof process.title !== "string" ||
            typeof process.description !== "string" || typeof process.status !== "string") continue;
        active.add(process.address);
        this.held.set(process.address, { ...process });
      }
      for (const [address, process] of this.held) {
        if (!active.has(address) && !process.endedAt) this.held.set(address, { ...process, status: "exited", endedAt: now });
      }
    }
    this.wake();
  }

  async action(op, fields, success) {
    if (!this.client || this.pending || !this.composer?.writable) return false;
    this.pending = op;
    this.toast = undefined;
    this.wake();
    let result;
    try { result = await this.client.request(op, fields); }
    catch (error) { result = { error: error.message }; }
    this.pending = undefined;
    const error = !result ? "Connection lost; the outcome is unknown." : result.error ||
      (op === "processes-kill" && result.outcome !== "stopped" ? result.message || "The process could not be stopped." : undefined);
    this.toast = { text: error || success, error: !!error, until: Date.now() + TOAST };
    this.wake();
    return !error;
  }

  async send() {
    const value = this.input.value();
    if (!value.trim() || this.pending) return;
    const sent = await this.action("prompt", { message: value, streamingBehavior: "steer", source: "mini" }, "Sent · notifying parent");
    if (sent && !this.closed && this.input.value() === value) this.input.set_value("");
    this.wake();
  }

  stop() {
    if (!this.busy) return;
    const turn = [...this.rows].reverse().find(row => Number.isSafeInteger(row.turn))?.turn;
    void this.action("abort", { source: "mini", ...(turn === undefined ? {} : { turn }) }, "Stopped · notifying parent");
  }

  async kill(address) {
    this.confirm = undefined;
    const stopped = await this.action("processes-kill", { address }, `Killed ${address} · notifying parent`);
    const item = this.held.get(address);
    if (stopped && item) this.held.set(address, { ...item, status: "killed", endedAt: Date.now() });
    this.wake();
  }

  takeFocus() { this.input.focus(); }
  returnTo(_view, reply) { reply?.("refused", "This agent runs headless and has no terminal view."); }
  reportMountedConnection() {
    const connected = this.ready && !this.failure && this.shown();
    if (checking() || props()?.rpcViewResults !== 3 || connected === this.reported) return;
    this.reported = connected;
    run("pane.view_result", { outcome: "ready", connected });
  }
  close() {
    this.closed = true;
    this.client?.close();
    this.input.release();
    this.scroll.release();
  }

  button(id, label, click, disabled = false) {
    const t = theme();
    const button = paintRole(Button.new(`mini-${id}`).h(ROW).px(GAP), typography().roles["settings.control"])
      .disabled(disabled).text_color(disabled ? t.dim : t.muted).child(label);
    if (!disabled) button.cursor_pointer().hover(style => style.bg(t.hover)).focus(style => style.border_2().border_color(t.accent)).on_click(click);
    return button;
  }

  section(title, count, children) {
    const t = theme(), roles = typography().roles;
    const glyph = title === "Replies" ? "mini-reply" : title === "Tools" ? "mini-tool" : "terminal";
    const head = h_flex().h(ROW).items_center().gap(GAP)
      .child(icon(glyph, t.muted))
      .child(paintRole(div(), roles["settings.heading"]).text_color(t.foreground).child(title))
      .child(paintRole(div(), roles["settings.help"]).text_color(t.muted).child(String(count)));
    const body = v_flex().w_full().min_w(0).gap(GAP).child(head);
    for (const child of children) body.child(child);
    return body;
  }

  reply(row, narrow) {
    const t = theme(), roles = typography().roles;
    const expanded = this.expanded.has(row.id);
    const lines = narrow ? NARROW_REPLY_LINES : REPLY_LINES;
    const text = paintRole(div().w_full().min_w(0), roles["chat.body"]).text_color(t.foreground).child(row.text || "");
    const clipped = div().w_full().min_w(0).when(!expanded, el => el.max_h(roles["chat.body"].lineHeightDip * lines).overflow_hidden()).child(text);
    const out = v_flex().w_full().min_w(0).pl(GAP).border_l_2().border_color(t.border)
      .child(paintRole(div(), roles["settings.help"]).text_color(t.muted).child(`${row.clock || ""}${row.streaming ? "  writing…" : ""}`))
      .child(clipped);
    if (row.text) {
      out.child(this.button(`reply-${row.id}`, expanded ? "Show less" : "Show all", () => {
        if (expanded) this.expanded.delete(row.id); else this.expanded.add(row.id);
        this.wake();
      }));
    }
    return out;
  }

  tool(row, narrow) {
    const t = theme(), roles = typography().roles;
    const status = row.status === "running" || row.status === "generating" || row.status === "queued" ? "Working"
      : row.status === "failed" ? "Failed" : row.status === "completed" ? "Done" : "No result";
    const color = status === "Working" ? t.working : status === "Failed" ? t.danger ?? t.ansi1 : status === "Done" ? t.done : t.muted;
    const mark = status === "Working" ? icon("mini-spinner", color).spin(SPIN_MS)
      : icon(status === "Done" ? "check" : "rpc-close", color);
    const result = h_flex().w_full().min_w(0).h(ROW).items_center().gap(GAP)
      .child(div().tooltip(status).child(mark));
    if (!narrow && row.clock) result.child(paintRole(div().flex_none().px(GAP).rounded(RADIUS), roles["settings.help"]).bg(t.raised).text_color(t.muted).child(row.clock));
    result.child(paintRole(div().flex_none(), roles["code.toolName"]).text_color(t.foreground).child(row.name || "tool"));
    if (!narrow) result.child(paintRole(div().flex_1().min_w(0).truncate(), roles["code.toolHint"]).text_color(t.muted).tooltip(row.hint || "").child(row.hint || ""));
    const elapsed = row.status === "running" && row.startedAt ? `${Math.max(0, Math.floor((Date.now() - row.startedAt) / 1000))}s`
      : Number.isFinite(row.durationMs) ? `${(row.durationMs / 1000).toFixed(1)}s` : "";
    if (elapsed) result.child(paintRole(div().flex_none(), roles["settings.help"]).text_color(t.muted).child(elapsed));
    return result;
  }

  process(item, narrow) {
    const t = theme(), roles = typography().roles;
    const ended = !!item.endedAt;
    const row = h_flex().w_full().min_w(0).h(ROW).items_center().gap(GAP)
      .child(icon(item.kind === "debug" ? "mini-debug" : "terminal", ended ? t.dim : t.done))
      .child(paintRole(div().min_w(0).truncate(), roles["code.toolName"]).text_color(ended ? t.muted : t.foreground).tooltip(item.address).child(item.address));
    if (this.confirm === item.address) row.child(paintRole(div().flex_1().min_w(0).truncate(), roles["settings.help"]).text_color(t.danger ?? t.ansi1).tooltip(`Kill ${item.address}?`).child(`Kill ${item.address}?`));
    else if (!narrow) row.child(paintRole(div().flex_1().min_w(0).truncate(), roles["code.toolHint"]).text_color(t.muted).tooltip(item.description).child(item.description));
    else row.child(div().flex_1());
    if (ended) row.child(paintRole(div().flex_none(), roles["settings.help"]).text_color(t.muted).child(item.status));
    if (this.confirm === item.address) {
      row.child(this.button(`confirm-${item.address}`, "Kill", () => this.kill(item.address), !!this.pending));
      row.child(this.button(`cancel-${item.address}`, "Cancel", () => { this.confirm = undefined; this.wake(); }));
    } else if (!ended) row.child(this.button(`kill-${item.address}`, "Kill", () => { this.confirm = item.address; this.wake(); }, !!this.pending || !this.processConnected || !this.composer?.writable));
    return row;
  }

  render() {
    const t = theme(), roles = typography().roles, narrow = this.width > 0 && this.width < NARROW;
    const { replies, tools } = recentActivity(this.rows, REPLIES, TOOLS);
    const held = [...this.held.values()];
    const lastMessage = [...this.rows].reverse().find(row => row.kind === "assistant" || row.kind === "user");
    const waiting = !this.busy && lastMessage?.kind === "assistant" && /(?:^|\n)\s*status:\s*waiting\b/i.test(lastMessage.text || "");
    const cap = narrow ? NARROW_HELD : HELD;
    const heldRows = (this.heldOpen ? held : held.slice(0, cap)).map(item => this.process(item, narrow));
    if (held.length > cap) heldRows.push(this.button("held-more", this.heldOpen ? "Show less" : `+${held.length - cap} more`, () => { this.heldOpen = !this.heldOpen; this.wake(); }));
    const empty = text => paintRole(div().px(GAP), roles["settings.help"]).text_color(t.muted).child(text);
    const header = h_flex().h(HEADER).flex_none().items_center().gap(GAP).px(PAD).bg(t.surface).border_b_1().border_color(t.border)
      .child(paintRole(div().min_w(0).truncate(), roles["settings.heading"]).text_color(t.foreground).child(this.terminal.name || "Agent"));
    if (!narrow && this.composer?.model) header.child(paintRole(div().flex_1().min_w(0).truncate(), roles["settings.help"]).text_color(t.muted).child(this.composer.model));
    else header.child(div().flex_1());
    const status = h_flex().flex_none().items_center().gap(GAP).px(GAP).rounded(RADIUS).bg(t.raised);
    if (this.busy && !this.failure) status.child(icon("mini-spinner", t.working).spin(SPIN_MS));
    status.child(paintRole(div(), roles["settings.help"])
      .text_color(this.failure ? t.danger ?? t.ansi1 : this.busy ? t.working : waiting ? t.blocked : t.muted)
      .child(this.failure ? "Error" : !this.ready ? "Connecting…" : this.busy ? "Working" : waiting ? "Waiting for parent" : "Idle"));
    header.child(status);
    if (this.busy) header.child(this.button("stop", this.pending === "abort" ? "Stopping…" : "Stop", () => this.stop(), !!this.pending || !this.composer?.writable));
    const body = v_flex().id("headless-mini-body").flex_1().min_h(0).min_w(0).w_full().overflow_y_scrollbar().track_scroll(this.scroll).p(PAD).pr(PAD + APP_SCROLLBAR_GUTTER).gap(PAD);
    if (this.failure) body.child(paintRole(div(), roles["settings.help"]).text_color(t.danger ?? t.ansi1).child(this.failure));
    if (!this.ready && !this.rows.length) body.child(empty("Connecting to agent…"));
    else {
      body.child(this.section("Replies", replies.length, replies.length ? replies.map(row => this.reply(row, narrow)) : [empty("No reply yet")]));
      body.child(this.section("Tools", tools.length, tools.length ? tools.map(row => this.tool(row, narrow)) : [empty("No tool calls yet")]));
      body.child(this.section("Held", held.length, heldRows.length ? heldRows : [empty(this.processKnown ? "Holds nothing" : "Connecting to processes…")]));
    }
    const footer = v_flex().w_full().flex_none().px(PAD).pb(GAP);
    if (this.toast) footer.child(paintRole(div(), roles["settings.help"]).text_color(this.toast.error ? t.danger ?? t.ansi1 : t.muted).child(this.toast.text));
    else if (this.composer?.workingMessage) footer.child(paintRole(div().w_full().min_w(0), roles["settings.help"]).text_color(t.muted).child(this.composer.workingMessage));
    else if (this.pending === "prompt") footer.child(paintRole(div(), roles["settings.help"]).text_color(t.muted).child("Sending…"));
    const field = paintRole(Input.new(this.input).size_full(), roles["settings.control"]);
    footer.child(h_flex().w_full().items_center().gap(GAP).rounded(RADIUS).bg(t.input).border_1()
      .border_color(this.inputFocused ? t.accent : t.border)
      .child(div().flex_1().min_w(0).h(ROW).px(GAP).child(field))
      .child(this.button("send", "Send", () => this.send(), !this.input.value().trim() || !!this.pending || !this.ready || !this.composer?.writable).tooltip("Send (Enter)")));
    return v_flex().id("headless-mini").size_full().min_h(0).min_w(0).bg(t.background).text_color(t.foreground)
      .on_size_change(size => { const width = size.width / typography().zoom; if (width !== this.width) { this.width = width; this.wake(); } })
      .on_key_down((event, cx) => { if (event.key === "escape" && this.confirm) { this.confirm = undefined; this.wake(); cx.stop_propagation(); } })
      .child(header).child(body).child(footer);
  }
}
