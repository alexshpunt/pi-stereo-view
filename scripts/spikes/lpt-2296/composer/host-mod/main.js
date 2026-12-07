// LPT-2296 composer spike host: a pane laid out like the GUI v2 view (Chat column, optional Activity column) around the
// REAL paste composer (`createRpcComposer`) and the answer mode. The ask runtime and Pi are FakeRuntime (fake-runtime.js).
// A control file drives scenarios; state.json reports counts, lengths and hashes, never answer text.
// The stage script copies paste-composer/, composer-route.js and rpc-typography.js beside this file.
import { View, div } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { appHome, closeOverlay, openOverlay, props as modProps, settings, theme } from "herdr";
import { readFile, writeFile } from "fs/promises";
import { FakeRuntime } from "./fake-runtime.js";
import { answerRouteOf, createAnswerTransport, registerAnswerRoute } from "./composer-route.js";
import { guiTypography } from "./rpc-typography.js";

const MOD = "composer-spike";
const DIR = () => `${appHome()}/data/${MOD}`;
const ASSETS = `mods/${MOD}/paste-composer`;
const MAX_TRANSCRIPT_WIDTH = 760;
const INSET = 20;
const PANE = "spike-pane";
const ACTIVITY = { wide: 520, narrow: 280, hidden: 0 };

/** Module state is shared by every copy of this mod (the host pane, the composer, the floating answer window). */
const shared = { runtime: new FakeRuntime(), route: undefined, layout: "wide", windowRect: { width: 560, height: 380 } };

const hash = (text) => { let h = 5381; for (let i = 0; i < text.length; i += 1) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0; return h.toString(16); };

export default class ComposerSpikeHost extends View {
  init(props, cx) {
    const own = modProps() ?? {};
    if (own.overlay !== undefined) {
      // The floating answer window: a copy of this mod in an overlay. It draws the SAME editor as the composer.
      this.overlayId = own.overlay;
      this.route = answerRouteOf(own.pane ?? PANE) ?? shared.route;
      import("./paste-composer/answer-window.js").then(({ AnswerWindow }) => {
        this.window = new AnswerWindow({
          route: this.route, cx, overlay: this.overlayId, assetRoot: ASSETS,
          typography: () => guiTypography(settings(), undefined, undefined),
        });
        cx.notify();
      });
      return;
    }
    this.cx = cx;
    this.runtime = shared.runtime;
    this.seq = 0;
    this.events = [];
    this.layout = own.layout ?? "wide";
    shared.layout = this.layout;
    this.sleep = (ms) => new Promise((resolve) => cx.timer.after(ms, resolve));
    this.#buildRoute();
    this.#mountComposer();
    this.#poll();
    this.#publish();
  }

  event(name, data = {}) {
    this.events.push({ t: Date.now(), name, ...data });
    if (this.events.length > 100) this.events.shift();
  }

  #buildRoute() {
    const cx = this.cx;
    import("./paste-composer/answer-route.js").then(({ createAnswerRoute }) => {
      const transport = createAnswerTransport((op, fields) => this.runtime.handle(op, fields, this.sleep));
      shared.route = createAnswerRoute({
        transport,
        openWindow: () => {
          const { width, height } = shared.windowRect;
          const view = window.viewport_size();
          const id = openOverlay({ mod: MOD, kind: "window", width, height, at: { x: Math.max(20, view.width - width - 40), y: 60 }, key: "answer-window", props: { pane: PANE } });
          this.event("window-open", { id });
          return id;
        },
        closeWindow: (id) => {
          closeOverlay(id);
          this.event("window-close", { id });
          // The App does not move the keyboard back when an overlay closes: the opener does it from its own tick.
          this.restoreFocus = true;
        },
        onSaved: (result) => this.event("saved", { ok: result.ok !== false }),
      });
      this.unregister = registerAnswerRoute(PANE, shared.route);
      if (this.composerRoute) this.composerRoute.answer = shared.route;
      cx.notify();
    });
  }

  #mountComposer() {
    const cx = this.cx;
    const runtime = this.runtime;
    this.composerRoute = {
      state: () => runtime.piState(),
      writable: () => true,
      draftKey: (id) => `composer-spike-draft:${id}`,
      width: MAX_TRANSCRIPT_WIDTH,
      viewportWidth: () => Math.min(MAX_TRANSCRIPT_WIDTH + 2 * INSET, window.viewport_size().width - ACTIVITY[this.layout]),
      inset: INSET,
      assetRoot: ASSETS,
      typography: () => guiTypography(settings(), undefined, undefined),
      request: async (op, fields) => {
        const reply = await runtime.handle(op, fields, this.sleep);
        if (op === "prompt") this.event("prompt", { length: fields.message?.length });
        // The runtime pushes a fresh snapshot after an image change; this is that push.
        if (op === "ask-image" && this.lastBase) shared.route?.open(runtime.spec(this.lastBase));
        return reply;
      },
      answer: shared.route,
    };
    cx.spawn(async (next) => {
      const { createRpcComposer } = await import("./paste-composer/main.js");
      this.composer = createRpcComposer(this.composerRoute, next);
      this.composer.syncRpcDraft();
      cx.notify();
    });
  }

  async #poll() {
    this.cx.timer.after(150, async () => {
      if (this.restoreFocus && !shared.route?.windowOpen()) {
        this.restoreFocus = false;
        (shared.route.editor.active() ? shared.route.editor.input : this.composer?.input)?.focus();
        this.event("focus-restore");
      }
      this.composer?.tickUi(this.cx);
      try {
        const command = JSON.parse(await readFile(`${DIR()}/control.json`, "utf8"));
        if (command.seq > this.seq) {
          this.seq = command.seq;
          try { await this.#run(command); } catch (error) { this.event("error", { cmd: command.cmd, message: String(error?.message ?? error).slice(0, 300) }); }
        }
      } catch { /* no control file yet, or a partial write */ }
      this.#poll();
    });
  }

  async #run({ cmd, ...args }) {
    this.event("command", { cmd });
    const route = shared.route;
    const runtime = this.runtime;
    const target = (a) => ({ kind: a.kind ?? "custom", ...(a.questionId ? { questionId: a.questionId } : {}), ...(a.optionValue ? { optionValue: a.optionValue } : {}) });
    const base = (a) => {
      const t = target(a);
      const names = { custom: "Your own answer", "question-note": "Note on the question", "option-note": "Note on an option", "review-note": "Note on the diff" };
      return {
        flowId: "flow-1", target: t, subject: names[t.kind], number: 2, total: 4, label: "Verification",
        prompt: "Which checks should run before this change is merged? Name anything you want skipped and say why, so the next person can follow the reasoning.",
        ...(t.kind === "option-note" ? { option: "Run the full suite" } : {}), title: t.kind === "review-note" ? "src/queue.ts:42" : undefined,
        allow: { images: t.kind !== "review-note", completion: true },
      };
    };
    switch (cmd) {
      case "layout": this.layout = args.layout; shared.layout = args.layout; break;
      case "open": this.lastBase = base(args); route.open(runtime.spec(this.lastBase)); break;
      case "open-with-text": { const spec = base(args); this.lastBase = spec; const draft = runtime.draft(spec); draft.text = args.text; draft.revision += 1; route.open(runtime.spec(spec)); break; }
      case "ordinary": this.composer.input.set_value(args.text); if (args.staged !== undefined) runtime.staged = Array.from({ length: args.staged }, (_, i) => ({ id: `s${i + 1}`, kind: "file", name: `file-${i + 1}.txt`, label: "[file]" })); break;
      case "focus-ordinary": this.composer.input.focus(); break;
      case "remote-edit": { const d = runtime.draft(base(args)); d.text = args.text; d.revision += 1; if (args.push) route.open(runtime.spec(base(args))); break; }
      case "runtime": for (const k of ["latencyMs", "failNext", "blockedUntil"]) if (args[k] !== undefined) runtime[k] = k === "blockedUntil" ? Date.now() + args[k] : args[k]; break;
      case "clipboard-image": runtime.clipboardImage = args.value !== false; break;
      case "enlarge": route.openWindow(); break;
      case "restore": route.restore(); break;
      case "leave": await route.leave(args.reason ?? "esc"); break;
      case "save": await route.save({ advance: !!args.advance }); break;
      case "remount": this.composer?.closeRpc(); this.#mountComposer(); break;
      case "window-rect": shared.windowRect = { width: args.width, height: args.height }; break;
      case "reset-log": runtime.log = []; this.events = []; break;
      default: throw new Error(`unknown command ${cmd}`);
    }
    this.cx.notify();
  }

  #publish() {
    this.cx.timer.after(400, () => {
      this.#publish();
      try {
        const rt = this.runtime;
        const ordinary = this.composer?.input.value() ?? "";
        const probe = shared.route?.editor.probe();
        const drafts = [...rt.drafts].map(([key, d]) => ({ key, revision: d.revision, length: d.text.length, hash: hash(d.text), images: d.images.length }));
        const state = {
          at: Date.now(), seq: this.seq, layout: this.layout, theme: theme().name ?? undefined, view: window.viewport_size(), zoom: settings().zoom,
          ordinary: { length: ordinary.length, hash: hash(ordinary), lines: ordinary.split("\n").length }, staged: rt.staged.map((s) => s.id),
          composerFocused: this.composer?.fieldFocused, answerProbe: probe, windowOpen: shared.route?.windowOpen(), windowId: shared.route?.windowId(),
          prompts: rt.prompts.length, controls: rt.controls.length, committed: rt.committed, drafts, log: rt.log.slice(-40), events: this.events,
          inputValueLength: shared.route?.editor.input.value().length,
        };
        writeFile(`${DIR()}/state.json`, JSON.stringify(state)).catch(() => {});
      } catch (error) { this.event("publish-error", { message: String(error?.message ?? error).slice(0, 200) }); }
    });
  }

  async close() {
    this.window?.close();
    this.unregister?.();
  }

  #card(t, text, own) {
    return div().w_full().p(12).rounded(8).border_1().border_color(t.border).bg(own ? t.hover : t.canvas ?? t.background).child(text);
  }

  #button(t, id, label, onClick) {
    return Button.new(id).h(28).px(12).rounded(6).border_1().border_color(t.border).cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick).child(label);
  }

  render() {
    if (this.window) return this.window.render();
    if (this.overlayId !== undefined) return div();
    const t = theme();
    const ty = guiTypography(settings(), undefined, undefined);
    const route = shared.route;
    const chat = v_flex().flex_1().min_w(0).h_full().items_center().child(
      v_flex().w_full().max_w(MAX_TRANSCRIPT_WIDTH).flex_1().min_h(0).p(INSET).gap(10).overflow_hidden()
        .child(this.#card(t, "Which checks should run before this change is merged?", false))
        .child(this.#card(t, "Pi is waiting for your answer in the question form.", true)),
    ).child(div().w_full().max_w(MAX_TRANSCRIPT_WIDTH + 2 * INSET).child(this.composer?.render() ?? div()));
    const root = h_flex().size_full().bg(t.canvas ?? t.background).text_color(t.foreground).font_family(ty.ui).text_size(ty.uiSize).child(chat);
    const width = ACTIVITY[this.layout];
    if (width > 0) {
      const open = (a) => this.#run({ cmd: "open", ...a });
      root.child(v_flex().w(width).flex_none().h_full().p(12).gap(8).border_l_1().border_color(t.border)
        .child(this.#card(t, "Question 2 of 4 · Verification", true))
        .child(this.#button(t, "form-custom", "Write your own", () => open({ kind: "custom", questionId: "q2" })))
        .child(this.#button(t, "form-question-note", "Note on the question", () => open({ kind: "question-note", questionId: "q2" })))
        .child(this.#button(t, "form-option-note", "Note on an option", () => open({ kind: "option-note", questionId: "q2", optionValue: "full" })))
        .child(this.#button(t, "form-review-note", "Review note", () => open({ kind: "review-note", questionId: "q2" }))));
    }
    return root;
  }
}
