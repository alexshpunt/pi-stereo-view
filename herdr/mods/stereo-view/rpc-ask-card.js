// A question flow's compact Chat card. The form remains a dock occupant; this
// card only opens it and stays in history once the flow has been answered.
import { div } from "gpui-kit";
import { Button, h_flex } from "gpui-base";
import { askPalette, ASK_PALETTES } from "./rpc-ask-form.js";
import { focusRing } from "./rpc-terminal-dock.js";
import { paintRole, roleControlHeight } from "./rpc-typography.js";

// The question mark tracks the cap height of the adjacent body text.
const ICON_CAP_HEIGHT = 0.75;

/**
 * @param {{ id: string, title: string, questionCount: number, answered: boolean,
 *   onAnswer: () => void, t: any, typography: any,
 *   icon: (name: string, color: string) => any, focusHandle?: any }} options
 */
export function renderAskCard({ id, title, questionCount, answered, onAnswer, t, typography, icon, focusHandle }) {
  const palette = askPalette(t);
  const dark = palette === ASK_PALETTES.dark;
  const surface = answered ? t.surface : dark ? "#302721" : "#fff8f4";
  const border = answered ? t.border : dark ? "#694c3c" : "#f2c5ad";
  const role = typography.roles["composer.body"];
  const text = () => paintRole(div(), role);
  const count = `${questionCount} ${questionCount === 1 ? "question" : "questions"}`;
  const label = `${answered ? "Answered" : "Waiting for answer"}: ${title}`;
  const card = h_flex().id(`rpc-ask-card-${id}`).role("group").accessibility_label(label).w_full().min_w(0).items_center().gap(10)
    .px(12).py(10).rounded(8).border_1().border_color(border).bg(surface)
    .child(icon("ask-question", answered ? t.muted : t.working).size(Math.round(role.sizeDip * ICON_CAP_HEIGHT)).flex_none())
    .child(h_flex().min_w(0).flex_1().items_center().gap(4)
      .child(text().min_w(0).truncate().font_weight(typography.weights.strong).text_color(t.foreground)
        .child(`${answered ? "Answered" : "Waiting for answer"}: ${title}`))
      .child(text().flex_none().text_color(t.muted).child(`· ${count}`)));
  if (answered) return card;

  const buttonId = `rpc-ask-card-answer-${id}`;
  let button = Button.new(buttonId).h(roleControlHeight(role, 28, 5)).flex_none().px(10).rounded(6)
    .items_center().justify_center().border_1().border_color(palette.solid).bg(palette.solid)
    .tab_stop(true).cursor_pointer().hover(style => style.bg(palette.solidHover));
  if (focusHandle) button = button.track_focus(focusHandle);
  button = focusRing(button, { accent: palette.focus }).accessibility_label(`Answer ${title}`)
    .on_key_down((event, click) => {
      const stroke = String(event.keystroke ?? event.key ?? "");
      if (stroke === "enter" || stroke === "space") { click?.stop_propagation?.(); onAnswer(); }
    })
    .on_click(() => onAnswer())
    .child(text().whitespace_nowrap().text_color(palette.solidText).child("Answer"));
  return card.child(button);
}
