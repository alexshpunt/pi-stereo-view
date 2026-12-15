import { paintRole } from "../rpc-typography.js";
import { FOLD_MAJOR, rpcFold } from "../rpc-fold.js";
import { CALL_LABEL_GAP, callDisclosureLabel, callLabelHeight, paintCallLabel } from "./call-label.js";
import { DETAIL_DISCLOSURE_GAP } from "./detail-group.js";
import { detailColors, toolHoverSurface } from "./presentation.js";
import { LINE_RATIO } from "./render.js";

export const DETAIL_FOLD_TARGET = 24;
export const DETAIL_FOLD_ICON = FOLD_MAJOR;
export const DETAIL_FOLD_GAP = 4;
const FOCUS_STROKE = 2;
const FOLD_PADDING = 6; // Air from the focus stroke to the arrow.
export const DETAIL_FOLD_OUTSET = FOLD_PADDING + FOCUS_STROKE;
export const DETAIL_FOLD_NARROW_INSET = 6;
const RADIUS = 6;

export function paintDetailLabel(gpui, ctx, label) {
  const { theme, fontFamily, fontSize } = ctx;
  const { metadata } = detailColors(theme, ctx.toolSurface ?? theme.surface);
  const role = ctx.sectionRole;
  const height = Math.ceil(role?.lineHeightDip ?? fontSize * LINE_RATIO);
  const el = gpui.div().min_w(0).h(height).truncate();
  return (role ? paintRole(el, role) : el.font_family(fontFamily).text_size(fontSize).line_height(`${height}px`))
    .text_color(metadata).child(label);
}

export function paintDetailDisclosure(gpui, id, label, open, onClick, ctx, state, { call, width, firstLineEndInset }) {
  const { Button, h_flex } = gpui;
  const { theme: t } = ctx;
  const colors = detailColors(t, ctx.toolSurface ?? t.surface);
  const caption = call ? callDisclosureLabel(call, open, ctx.showDuration) : `${open ? "Collapse" : "Expand"} ${label}`;
  const hot = state?.hotFold === id;
  const fold = ctx.paintSpecialtyFold?.(open, hot, ctx.toolSurface) ?? rpcFold(gpui, open, hot ? colors.foldHover : colors.foldRest);
  const callCtx = { ...ctx, width: width - DETAIL_FOLD_OUTSET - DETAIL_FOLD_ICON - CALL_LABEL_GAP, firstLineEndInset };
  const height = call ? callLabelHeight(call, callCtx) : Math.max(DETAIL_FOLD_TARGET, Math.ceil(ctx.sectionRole?.lineHeightDip ?? 0));
  const content = call ? paintCallLabel(gpui, call, callCtx) : paintDetailLabel(gpui, ctx, label);
  return Button.new(id).flex_1().min_w(0).h(height).ml(-DETAIL_FOLD_OUTSET).justify_start().rounded(RADIUS)
    .border_2().border_color("#00000000").px(FOLD_PADDING)
    .cursor_pointer().accessibility_label(caption)
    .focus_visible(el => el.border_color(t.accent))
    .on_click(onClick).child(h_flex().w_full().min_w(0).gap(call ? CALL_LABEL_GAP : DETAIL_FOLD_GAP)
      .when(!!call, el => el.items_start()).when(!call, el => el.items_center())
      .child(call ? h_flex().flex_none().h(ctx.callHeight ?? 26).items_center().child(fold) : fold).child(content));
}

/** The fold and its Copy action are siblings; opening the body never shifts
 * the Copy column or renders hidden content. */
export function paintDetailSection(gpui, row, ctx, key, label, initial, renderContent, { copy, field } = {}) {
  const { div, h_flex, v_flex } = gpui;
  const { detailState, theme, copyEnd = 0 } = ctx;
  const id = "rpc-tool-section-" + row.id + "/" + key;
  const open = detailState?.isOpen(row.id, key, initial) ?? initial;
  const surface = ctx.toolSurface ?? theme.surface;
  const hoverSurface = detailState?.hotFold === id ? toolHoverSurface(theme, surface) : undefined;
  const action = copy?.(open, { surface, hoverSurface });
  const actionWidth = field && ctx.fieldBlock ? Math.max(copyEnd + DETAIL_FOLD_TARGET, 2 * 22 + 8) : copyEnd + DETAIL_FOLD_TARGET;
  const inset = ctx.narrowSpecialty ? DETAIL_FOLD_NARROW_INSET : DETAIL_FOLD_OUTSET;
  const header = h_flex().id(id + "/row").relative().w_full().min_w(0).pl(inset).items_start()
    .when(!!detailState, el => el.on_hover(hovered => {
      if (hovered === (detailState.hotFold === id)) return;
      detailState.hotFold = hovered ? id : undefined;
      ctx.wake();
    }))
    .when(!!hoverSurface, el => el.child(div().absolute()
      .inset_0().rounded(RADIUS).bg(hoverSurface)))
    .child(paintDetailDisclosure(gpui, id, label, open, () => {
      if (!detailState) return;
      if (!open) ctx.revealToolSection?.();
      detailState.setOpen(row.id, key, !open);
      ctx.wake();
    }, ctx, detailState, { width: ctx.width - inset }));
  // Reserve the same trailing column in every section. Copy cannot move the
  // label or overlap its fold target when opening Result details reveals it.
  header.child(div().w(actionWidth).flex_none()
    .when(!!action, el => el.child(action)));
  const section = v_flex().w_full().min_w(0).child(header);
  if (open) section.child(div().w_full().min_w(0).pt(DETAIL_DISCLOSURE_GAP).child(renderContent()));
  const sectionField = typeof field === "function" ? field() : field;
  return open && sectionField && ctx.fieldBlock ? ctx.fieldBlock({ ...sectionField, content: section, section: true }, ctx, row) : section;
}
