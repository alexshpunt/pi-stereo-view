import { toolDetailGroupSurface } from "./presentation.js";
import { PANEL_INSET } from "./render.js";

export const DETAIL_DISCLOSURE_GAP = 4;
const GROUP_INDENT = 6;
const RADIUS = 6;

// Measure the Copy column from the outer body's right edge. The compact card
// keeps its existing inward shift; descendants never establish a new column.
export function detailActionEnd(compact) {
  return compact ? 2 * PANEL_INSET : PANEL_INSET;
}

export function paintToolDetailGroup(gpui, ctx, details) {
  const parentGroup = ctx.detailGroupSurface;
  const surface = parentGroup ?? toolDetailGroupSurface(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  // A nested group starts under its own row, without another surface step.
  // Its right pad shares the parent group's pad instead of compounding it.
  const endOutset = parentGroup ? PANEL_INSET : 0;
  const scoped = {
    ...ctx, toolSurface: surface, detailGroupSurface: surface,
    width: Math.max(1, ctx.width - GROUP_INDENT - 2 * PANEL_INSET + endOutset),
    copyEnd: (ctx.copyEnd ?? PANEL_INSET) - PANEL_INSET + endOutset,
  };
  return gpui.div().self_stretch().min_w(0).ml(GROUP_INDENT).p(PANEL_INSET)
    .when(!!parentGroup, el => el.mr(-endOutset))
    .when(!parentGroup, el => el.rounded(RADIUS).bg(surface))
    .child(details(scoped));
}
