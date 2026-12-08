import { DETAIL_DISCLOSURE_GAP, paintToolDetailGroup } from "./tool-renderers/detail-group.js";
import { detailsFor } from "./tool-renderers/model.js";
import { paintToolDetails } from "./tool-renderers/render.js";
import { paintSpecializedTool } from "./tool-renderers/specialties.js";

export const toolStatus = { queued: "Queued", running: "Running", completed: "Done", failed: "Failed", "no-result": "No result" };

export function plainHtml(text) {
  return `<p>${text.replace(/[&<>\r\n]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\n": "<br>", "\r": "" })[char])}</p>`;
}

// The detail group adds its own indent, putting its edge about two digits into the clock.
const ACTIVITY_TOOL_BODY_START = 8;

export function paintActivityToolBody({ div }, width, endInset, bottomInset, paintBody) {
  return div().min_w(0).pl(ACTIVITY_TOOL_BODY_START).mr(endInset)
    .pt(DETAIL_DISCLOSURE_GAP).pb(bottomInset)
    .child(paintBody(width - ACTIVITY_TOOL_BODY_START - endInset));
}

export function renderToolBody(gpui, item, result, ctx) {
  if (result?.ask === true) return renderToolDetails(gpui, item, result, ctx);
  return paintToolDetailGroup(gpui, ctx, scoped => renderToolDetails(gpui, item, result, scoped));
}

function renderToolDetails(gpui, item, result, ctx) {
  if (!result || result.error) {
    return gpui.div().w_full().text_color(ctx.theme.muted).child(result?.error ?? "Loading call…");
  }
  const scoped = {
    ...ctx, plainHtml, requestTool: ctx.requestTool ?? { id: item.id },
    copyClient: result.originalCopy === true ? ctx.copyClient : undefined,
  };
  const rendered = paintSpecializedTool(gpui, item, result, scoped, renderToolBody) ??
    paintToolDetails(gpui, item, detailsFor(item, result), scoped, plainHtml);
  const notices = [
    result.unavailable && "Result unavailable: Pi did not retain this nested tool's result.",
    result.groupedResult && "Combined result for this batch.",
    result.argumentsTruncated && "Some arguments were shortened in saved history.",
  ].filter(Boolean);
  return notices.length ? gpui.v_flex().w_full().min_w(0).gap(4).child(rendered)
    .children(notices.map(message => gpui.div().w_full().min_w(0).whitespace_normal().text_color(ctx.theme.muted).child(message))) : rendered;
}
