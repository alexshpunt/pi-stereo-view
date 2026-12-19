import { div } from "gpui-kit";
import { Button, v_flex } from "gpui-base";
import { textRole } from "./typography.js";

const MAX_ROWS = 4;
const ROW_HEIGHT = 24;

/** The in-editor file list in both answer surfaces. Keyboard selection stays in the answer field. */
export function answerCompletionMenu({ t, editor, items, role, focus, onPick }) {
  const selected = editor.menu.index;
  const first = Math.max(0, Math.min(selected - MAX_ROWS + 1, items.length - MAX_ROWS));
  return v_flex().flex_none().w_full().min_w(0).gap(2).p(3).rounded(6).border_1().border_color(t.border).bg(t.background)
    .children(items.slice(first, first + MAX_ROWS).map((item, index) => {
      const current = first + index === selected;
      return Button.new(`answer-file-result-${first + index}`).w_full().min_w(0).h(ROW_HEIGHT).px(6).justify_start()
        .rounded(4).border_1().border_color(current ? focus ?? t.accent : t.background)
        .bg(current ? t.hover : t.background).text_color(t.foreground).cursor_pointer().hover(style => style.bg(t.hover))
        .accessibility_label(item.label).on_click((_e, cx) => onPick(item, cx))
        .child(textRole(div().min_w(0).truncate(), role).child(`@${item.label}`));
    }));
}
