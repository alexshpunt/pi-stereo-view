// The body of the floating answer window (F "Mix": the enlarged answer editor). It draws the SAME editor the composer draws, so
// the text, the caret and the images are one object: opening and restoring change where the field is drawn, nothing else.
//
// The frame (title bar with the grip, move, eight resize grips, clamping, z-order, memory) belongs to the host's window kit
// (Stereo's rpc-window-kit.js, kind `answer`): the host defines the kind with `build: copy => body.render()`. This file only
// draws what is inside the frame and binds the window's keys.
//
//   const body = new AnswerWindowBody({ route, cx: copy.cx, assetRoot, mode });
//   define("answer", { title: () => route.editor.pin()?.subject ?? "", build: () => body.render(), ... });

import { div, svg } from "gpui-kit";
import { Button, Textarea, h_flex, v_flex } from "gpui-base";
import * as herdr from "herdr";
import { readableTheme } from "./protocol.js";
import { answerCompletionMenu } from "./answer-menu.js";
import { detachedAnswerRoles, textRole } from "./typography.js";

const BUTTON = 28;
const PAD = 12;

/** The key bindings of the window's field, bound once per copy of the mod. */
export function bindAnswerWindowKeys(cx) {
  cx.bind_keys([
    { keystroke: "escape", action: "answer_window_escape", context: "AnswerWindow > Input" },
    { keystroke: "ctrl-v", action: "answer_window_paste", context: "AnswerWindow > Input" },
    { keystroke: "shift-insert", action: "answer_window_paste", context: "AnswerWindow > Input" },
    { keystroke: "alt-q", action: "answer_window_swap", context: "AnswerWindow > Input" },
    { keystroke: "ctrl-enter", action: "answer_window_ignore", context: "AnswerWindow > Input" },
    { keystroke: "cmd-enter", action: "answer_window_ignore", context: "AnswerWindow > Input" },
    ...["up", "down", "enter", "tab"].map(keystroke => ({
      keystroke, action: `answer_window_menu_${keystroke}`, context: "(AnswerWindow && answerMenu) > Input",
    })),
  ]);
}

export class AnswerWindowBody {
  /** @param {{ route: object, cx: object, assetRoot: string, mode?: "gui-v1" | "gui-v2" }} options */
  constructor({ route, cx, assetRoot, mode = "gui-v1" }) {
    this.route = route;
    this.cx = cx;
    this.assetRoot = assetRoot;
    this.mode = mode;
    // The body is made while the window renders, where the App refuses `bind_keys`: bind from the timer's task, with the focus.
    // The App does not move the keyboard into a new window by itself.
    cx.timer.after(0, () => { try { bindAnswerWindowKeys(cx); } catch { /* the copy is already gone */ } });
    cx.timer.after(50, () => {
      if (!route.windowOpen()) return;
      route.editor.input.focus();
      cx.notify();
    });
  }

  icon(name, size) {
    return svg(`${this.assetRoot}/${name}.svg`).w(size).h(size).flex_none();
  }

  button(t, role, id, label, { primary = false, tip, onClick }) {
    const palette = this.route.palette?.(t);
    return textRole(Button.new(id).h(BUTTON).px(12).flex_none().flex().items_center().justify_center().rounded(BUTTON / 2), role)
      .whitespace_nowrap().bg(primary ? palette?.solid ?? t.solid : t.hover).text_color(primary ? palette?.solidText ?? t.solid_foreground : t.foreground)
      .cursor_pointer().hover((s) => s.bg(primary ? palette?.solidHover ?? t.hover : t.hover)).accessibility_label(tip ?? label)
      .focus_visible((s) => s.border_2().border_color(palette?.focus ?? t.accent)).on_click((_e, cx) => onClick(cx)).child(label);
  }

  iconButton(t, id, name, tip, onClick) {
    return Button.new(id).w(BUTTON).h(BUTTON).flex_none().flex().items_center().justify_center().rounded(BUTTON / 2)
      .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(tip).tooltip(tip)
      .focus_visible((s) => s.border_2().border_color(this.route.palette?.(t)?.focus ?? t.accent))
      .on_click((_e, cx) => onClick(cx)).child(this.icon(name, 14));
  }

  /** The window kit mounts this in the title bar; Tab and Enter work like any other button. */
  restoreControl(press) {
    const t = readableTheme(herdr.theme());
    return Button.new("answer-window-restore").size(24).flex_none().p(0).rounded(6).items_center().justify_center()
      .tab_stop(true).cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .focus_visible(s => s.border_2().border_color(this.route.palette?.(t)?.focus ?? t.accent))
      .accessibility_label("Back to the message box").tooltip("Back to the message box").on_click(press)
      .child(this.icon("answer-restore", 14));
  }

  async save(advance, cx) {
    await this.route.save({ advance });
    cx.notify();
  }

  render() {
    const t = readableTheme(herdr.theme());
    const { body, meta, code } = detachedAnswerRoles(herdr.typography(), this.mode);
    const route = this.route;
    const editor = route.editor;
    const spec = editor.client.spec;
    if (!spec) return div().id("answer-window").size_full();
    const pin = editor.pin();
    const kind = spec.target.kind;
    const note = editor.message ?? editor.client.notice;
    const words = editor.client.text.trim() ? editor.client.text.trim().split(/\s+/).length : 0;
    const buttons = kind === "custom"
      ? [this.button(t, body, "answer-window-save", "Save draft", { tip: "Save the answer", onClick: (cx) => this.save(false, cx) }),
        this.button(t, body, "answer-window-save-next", "Save & continue", { primary: true, tip: "Save the answer and go to the next question", onClick: (cx) => this.save(true, cx) })]
      : [this.button(t, body, "answer-window-save", kind === "review-note" ? "Save note" : "Save", { primary: true, tip: "Save the note", onClick: (cx) => this.save(false, cx) })];
    const menu = editor.menuItems();
    const images = route.renderImages?.(t);
    return textRole(v_flex().id("answer-window").key_context(menu ? "AnswerWindow answerMenu" : "AnswerWindow").size_full().min_h(0), body)
      .text_color(t.foreground)
      .on_action("answer_window_escape", (_e, cx) => {
        if (menu?.length) editor.menu.dismissed = true;
        else route.leave("esc");
        cx.notify();
      })
      .on_action("answer_window_ignore", () => {})
      .on_action("answer_window_menu_up", (_e, cx) => { if (menu) editor.menu.index = Math.max(0, editor.menu.index - 1); cx.notify(); })
      .on_action("answer_window_menu_down", (_e, cx) => { if (menu) editor.menu.index = Math.min(menu.length - 1, editor.menu.index + 1); cx.notify(); })
      .on_action("answer_window_menu_enter", () => { if (menu) editor.pickMenuItem(menu[editor.menu.index]); })
      .on_action("answer_window_menu_tab", () => { if (menu) editor.pickMenuItem(menu[editor.menu.index]); })
      .on_action("answer_window_swap", (_e, cx) => { editor.toggleSuspended(); route.restoreQuiet(); cx.notify(); })
      .on_action("answer_window_paste", (_e, cx) => {
        const text = cx.read_from_clipboard();
        if (text) editor.input.replace(text);
        else editor.attachClipboard();
        cx.notify();
      })
      .child(v_flex().id("answer-window-body").flex_1().min_h(0).gap(8).p(PAD)
        // The pin: the question with its number and the whole prompt, and the option of an option note.
        .child(v_flex().id("answer-window-pin").flex_none().max_h(140).overflow_y_scroll().gap(1)
          .child(textRole(div(), meta).text_color(t.dim).child(pin.where))
          .when(pin.prompt !== undefined, (el) => el.child(div().child(pin.prompt)))
          .when(pin.option !== undefined, (el) => el.child(h_flex().gap(6).child(div().text_color(t.dim).child("Option")).child(div().min_w(0).child(pin.option)))))
        .child(div().id("answer-window-field").flex_1().min_h(0).flex().p(10).rounded(8).border_1().border_color(t.border).focus_visible(s => s.border_color(route.palette?.(t)?.focus ?? t.accent)).bg(t.background)
          .child(textRole(Textarea.new(editor.input).flex_1(), body)))
        .when(Boolean(menu), el => el.child(answerCompletionMenu({ t, editor, items: menu, role: code, focus: route.palette?.(t)?.focus, onPick: item => editor.pickMenuItem(item) })))
        .when(Boolean(images), el => el.child(images))
        .when(!route.renderImages && spec.images.length > 0, (el) => el.child(h_flex().flex_none().flex_wrap().gap(6).children(spec.images.map((image, i) =>
          h_flex().id(`answer-window-image-${image.id}`).h(BUTTON).px(8).gap(6).items_center().rounded(6).bg(t.raised ?? t.hover)
            .child(div().truncate().max_w(200).child(image.name ?? `image ${i + 1}`))
            .child(Button.new(`answer-window-image-x-${image.id}`).text_color(t.muted).accessibility_label("Remove image").on_click((_e, cx) => { editor.removeImage(image.id); cx.notify(); }).child("×"))))))
        .when(note, (el) => el.child(div().id("answer-window-note").flex_none().text_color(t.accent).child(note)))
        .when(editor.client.conflict, (el) => el.child(h_flex().flex_none().child(this.button(t, body, "answer-window-keep-both", "Keep both", { tip: "Keep both versions", onClick: (cx) => { editor.keepBoth(); cx.notify(); } }))))
        .child(h_flex().flex_none().flex_wrap().gap(6).items_center()
          .when(spec.allow.images, (el) => el.child(this.iconButton(t, "answer-window-attach", "paperclip", "Paste an image", () => editor.attachClipboard())))
          .when(spec.allow.completion, el => el.child(this.button(t, body, "answer-window-file", "@ File", {
            tip: "Reference a file", onClick: () => editor.insertFileReference(),
          }).tooltip("Reference a file")))
          .child(div().flex_1())
          .child(textRole(div(), meta).text_color(t.dim).child(words ? `${words} ${words === 1 ? "word" : "words"}` : ""))
          .children(buttons)));
  }
}
