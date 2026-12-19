// Companion Playground controls and telemetry for the real Stereo View GUI v2
// renderer. Runs in the native Windows Herdr App (GPUI + QuickJS) and talks to
// the isolated broker over its private Unix control socket.

import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, exec, frameStats, props, theme, uiSize, uiText } from "herdr";

const CONTROL = `const net=require('node:net');
const socket=process.argv[1], request=process.argv[2];
if(!/^\\/tmp\\/lpt3061-[A-Za-z0-9]+\\/control$/.test(socket)||Buffer.byteLength(request)>4096)process.exit(2);
let result='',done=false;const c=net.createConnection(socket);c.setEncoding('utf8');
const fail=()=>{if(!done){done=true;c.destroy();process.exitCode=1}};
c.setTimeout(180000,fail);c.on('error',fail);c.on('connect',()=>c.end(request+'\\n'));
c.on('data',b=>{result+=b;if(Buffer.byteLength(result)>16777216)return fail();let i=result.indexOf('\\n');if(i>=0&&!done){done=true;process.stdout.write(result.slice(0,i));c.end();}});
c.on('end',()=>{if(!done)fail()});`;

const POLL_MS = 250;

export default class PlaygroundControl extends View {
  init(_props, cx) {
    this.controlSocket = props()?.controlSocket;
    this.openProbe = props()?.openProbe === true;
    this.frameEvents = [];
    this.probeReported = false;
    this.pendingProbeReport = undefined;
    this.status = null;
    this.sessions = [];
    this.frame = null;
    this.error = undefined;
    this.inFlight = false;
    this.pendingAction = undefined;
    if (!checking()) {
      frameStats();
      if (this.openProbe) {
        cx.timer.every(16, () => {
          try {
            const stats = frameStats();
            if (stats.count > 0) {
              const now = Date.now();
              this.frameEvents.push(now);
              while (this.frameEvents.length && now - this.frameEvents[0] > 10000) this.frameEvents.shift();
            }
          } catch {}
        });
      }
      this.request("sessions", undefined, cx);
      cx.timer.every(POLL_MS, (timerCx) => {
        if (!this.inFlight) this.refresh(timerCx);
      });
    }
  }

  request(op, extra, cx) {
    if (checking() || !this.controlSocket) return;
    if (this.pendingAction) {
      // One user action at a time; coalesce double-clicks instead of queueing.
      this.pendingAction = { op, extra };
      return;
    }
    this.pendingAction = { op, extra };
    this.inFlight = true;
    const payload = JSON.stringify({ op, ...(extra ?? {}) });
    const request = this.pendingAction;
    this.pendingAction = undefined;
    const waitMs = op === "scan" || op === "open" ? 180000 : 5000;
    cx.spawn(async (taskCx) => {
      try {
        const result = await exec("node", ["-e", CONTROL, this.controlSocket, payload], { timeout: waitMs });
        const line = (result.stdout ?? "").trim();
        if (!line) throw new Error(result.stderr?.trim() || `control socket returned no answer (${result.code})`);
        const parsed = JSON.parse(line);
        if (Array.isArray(parsed.sessions)) this.sessions = parsed.sessions;
        if (parsed.status && typeof parsed.status === "object") this.status = parsed.status;
        else if (parsed.scenario !== undefined || parsed.rows !== undefined) this.status = parsed;
        else if (parsed.ok !== undefined && !parsed.status) this.status = parsed;
        if (parsed.ok === false) this.error = parsed.error || "Control refused";
        else this.error = undefined;
        if (request.op !== "status") this.pendingAction = undefined;
        this.observeOpenProbe(parsed);
      } catch (error) {
        this.error = String(error?.message ?? error);
      } finally {
        this.inFlight = false;
        taskCx.notify();
        if (this.pendingProbeReport) {
          const probe = this.pendingProbeReport;
          this.pendingProbeReport = undefined;
          this.request("open-frame-report", probe, taskCx);
        } else if (this.pendingAction) {
          const next = this.pendingAction;
          this.pendingAction = undefined;
          this.request(next.op, next.extra, taskCx);
        }
      }
    });
  }

  observeOpenProbe(status) {
    if (!this.openProbe || this.probeReported || !status || typeof status !== "object") return;
    const id = status.openActionId;
    const actionAt = status.openActionAtMs;
    const rowsAt = status.openRowsAtMs;
    const nowMs = status.nowMs;
    if (!Number.isInteger(id) || id < 1 || !Number.isFinite(actionAt) || !Number.isFinite(rowsAt)) return;
    const offset = Number.isFinite(nowMs) ? Date.now() - nowMs : 0;
    const start = actionAt + offset;
    const rowsReady = rowsAt + offset;
    const frameAt = this.frameEvents.find(at => at >= rowsReady);
    if (frameAt === undefined) return;
    this.probeReported = true;
    this.pendingProbeReport = { openActionId: id, ms: Math.max(0, frameAt - start) };
  }

  refresh(cx) {
    this.request("status", undefined, cx);
    if (this.openProbe) return;
    try {
      const stats = frameStats();
      this.frame = {
        count: stats.count,
        p50: stats.p50,
        p95: stats.p95,
        max: stats.max,
        dropped: stats.dropped,
        presented: stats.presented,
        gapMax: stats.gapMax,
        seconds: stats.seconds,
      };
    } catch {
      this.frame = null;
    }
  }

  button(id, label, action, cx, active = false) {
    const t = theme();
    return div()
      .id(id)
      .role("button").accessibility_label(label)
      .h(24).px(7).rounded(4).border_1()
      .border_color(active ? t.accent : t.border)
      .bg(active ? t.selected : t.surface)
      .text_color(t.foreground)
      .text_size(uiSize(11))
      .cursor_pointer()
      .hover(style => style.bg(t.hover))
      .on_click((_event, cx) => this.request(action.op, action.extra, cx))
      .child(label);
  }

  actionsRow(cx, t) {
    return h_flex().w_full().items_center().gap(5).flex_wrap()
      .child(this.button("lpt-play", "Play / Pause", { op: "toggle" }, cx))
      .child(this.button("lpt-restart", "Restart", { op: "restart" }, cx))
      .child(this.button("lpt-history", "History", { op: "scenario", extra: { value: "history" } }, cx,
        this.status?.scenario === "history"))
      .child(this.button("lpt-streaming", "Streaming", { op: "scenario", extra: { value: "streaming" } }, cx,
        this.status?.scenario === "streaming"))
      .child(this.button("lpt-mixed", "Mixed", { op: "scenario", extra: { value: "mixed" } }, cx,
        this.status?.scenario === "mixed"));
  }

  seekRow(cx, t) {
    const row = h_flex().w_full().items_center().gap(5).flex_wrap();
    row.child(div().text_size(uiSize(11.301)).text_color(t.muted).child("Seek"));
    for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
      row.child(this.button(`lpt-seek-${Math.round(fraction * 100)}`, `${Math.round(fraction * 100)}%`,
        { op: "seek", extra: { fraction } }, cx));
    }
    return row;
  }

  speedRow(cx, t) {
    const row = h_flex().w_full().items_center().gap(5).flex_wrap();
    row.child(div().text_size(uiSize(11.301)).text_color(t.muted).child("Speed"));
    for (const speed of [20, 40, 80, 160, 320]) {
      row.child(this.button(`lpt-speed-${speed}`, `${speed}/s`, { op: "speed", extra: { value: speed } }, cx,
        Math.round(this.status?.speed ?? 80) === speed));
    }
    return row;
  }

  sessionList(cx, t) {
    const items = [];
    for (const [index, entry] of (this.sessions ?? []).entries()) {
      const selected = entry.selected === true || this.status?.sessionPath === entry.path;
      const titleColor = entry.error ? t.muted : t.foreground;
      const metaText = entry.sizeText ?? `${entry.bytes} B${entry.error ? " · Read error" : entry.messageCount == null ? "" : ` · ${entry.messageCount} messages`}`;
      items.push(
        h_flex().id(`lpt-session-${index}`).w_full().items_center().gap(8).px(7).py(4).rounded(4)
          .border_1().border_color(selected ? t.accent : t.border)
          .bg(selected ? t.selected : t.surface)
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().text_size(uiSize(11.5)).font_semibold().text_color(titleColor).child(entry.label ?? entry.path))
            .child(div().text_size(uiSize(9.5)).text_color(t.muted).child(entry.path))
            .child(div().text_size(uiSize(10)).text_color(t.muted).child(metaText)))
          .child(
            this.button(`lpt-open-${index}`, "Open read-only", { op: "open", extra: { path: entry.path } }, cx, selected)
              .when(selected, el => el.accessibility_label(`Open read-only (opened): ${entry.label ?? entry.path}`))
          )
      );
    }
    if (!items.length) {
      items.push(div().text_size(uiSize(11)).text_color(t.muted).child("No sessions listed."));
    }
    return v_flex().w_full().gap(5).children(items);
  }

  render(cx) {
    const t = theme();
    const s = this.status;
    const statusLine = s
      ? `${s.scenarioLabel} · ${s.status} · ${s.tokens}/${s.maxTokens} tokens · ${Math.round((s.progress ?? 0) * 100)}% · ${s.speed}/s · revision ${s.revision} · ${s.rows} rows`
      : "Connecting to isolated broker…";
    const hashLine = s
      ? `adapter ${s.adapter} · events ${s.eventsHash} · rows ${s.rowsHash} · source: ${s.source ?? "saved session (read-only)"}`
      : "source: saved session (read-only)";
    const f = this.frame;
    const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    const frameLine = f
      ? `frameStats (window paint proxy, includes chrome): frames ${num(f.count)}, p50 ${num(f.p50).toFixed(1)} ms, p95 ${num(f.p95).toFixed(1)} ms, max ${num(f.max).toFixed(1)} ms, dropped ${num(f.dropped)}, presented ${num(f.presented)}, gapMax ${num(f.gapMax).toFixed(0)} ms`
      : "frameStats unavailable";
    return v_flex().id("lpt3061-controls").size_full().bg(t.surface).text_color(t.foreground)
      .p(uiSize(10)).gap(uiSize(5))
      .child(v_flex().w_full().gap(1)
        .child(div().text_size(uiSize(15.304)).font_semibold().child("LPT-3061 · Pi GUI v2 renderer Playground"))
        .child(div().text_size(uiSize(10)).text_color(t.muted)
          .child("Native Windows GPUI + QuickJS · GUI v2 016102fb + expand-all patch")))
      .child(this.actionsRow(cx, t))
      .child(this.seekRow(cx, t))
      .child(this.speedRow(cx, t))
      .child(div().id("lpt-status").role("group").accessibility_label(statusLine).text_size(uiSize(11.301)).child(statusLine))
      .child(div().id("lpt-hashes").role("group").accessibility_label(hashLine).text_size(uiSize(9.5)).text_color(t.muted).child(hashLine))
      .child(div().id("lpt-frame").role("group").accessibility_label(frameLine).text_size(uiSize(9.5)).text_color(t.muted).child(frameLine))
      .child(div().text_size(uiSize(9.5)).text_color(t.muted)
        .child("Metrics boundaries: local telemetry is a window paint proxy, not an event→display latency; the controlled benchmark uses external PresentMon/ETW and OS process counters. frameStats here includes window chrome; renderer CPU/RAM and standalone event→display are unavailable in this isolated host. Pause: Play/Pause · Seek: percentage buttons · Speed: adjustable /s · Scenarios: History / Streaming / Mixed."))
      .when(!!this.error, el => el.child(div().text_size(uiSize(9.5)).text_color(t.muted).child(`Control error: ${this.error}`)))
      .child(h_flex().w_full().items_center().gap(8)
        .child(div().text_size(uiSize(11.5)).font_semibold().child("Sessions"))
        .child(div().text_size(uiSize(9.5)).text_color(t.muted).child("Read-only saved sessions."))
        .child(this.button("lpt-scan", "Scan Pi sessions", { op: "scan" }, cx)))
      .child(div().id("lpt-session-list").w_full().h(uiSize(128)).overflow_y_scroll()
        .child(this.sessionList(cx, t)));
  }
}
