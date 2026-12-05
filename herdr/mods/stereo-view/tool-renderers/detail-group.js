import { toolDetailGroupSurface } from "./presentation.js";

// The renderer can paint its own panels 8 DIP to the left of their contents.
const START_PADDING = 12;
const END_PADDING = 8;
const INSET = 6;
const RADIUS = 6;

export function paintToolDetailGroup(gpui, ctx, details) {
  const surface = toolDetailGroupSurface(ctx.theme, ctx.toolSurface ?? ctx.theme.surface);
  const scoped = { ...ctx, toolSurface: surface, width: Math.max(1, ctx.width - INSET - START_PADDING - END_PADDING) };
  return gpui.div().self_stretch().min_w(0).ml(INSET).pl(START_PADDING).pr(END_PADDING).py(INSET)
    .rounded(RADIUS).bg(surface).child(details(scoped));
}
