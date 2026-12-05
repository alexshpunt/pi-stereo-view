import { detailsFor } from "./tool-renderers/model.js";
import { paintToolDetails } from "./tool-renderers/render.js";

export const toolStatus = { queued: "Queued", running: "Running", completed: "Done", failed: "Failed", "no-result": "No result" };

export function plainHtml(text) {
  return `<p>${text.replace(/[&<>\r\n]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\n": "<br>", "\r": "" })[char])}</p>`;
}

export function renderToolBody(gpui, item, result, ctx) {
  if (!result || result.error) {
    return gpui.div().w_full().text_color(ctx.theme.muted).child(result?.error ?? "Loading call…");
  }
  return paintToolDetails(gpui, item, detailsFor(item, result), {
    ...ctx, copyClient: result.originalCopy === true ? ctx.copyClient : undefined,
  }, plainHtml);
}
