import { replyMarkdown, replyParts } from "./rich-replies.js";
import { diagramBox, diagramColors } from "./reply-diagrams.js";
import { REPLY_PART_GAP, liveSourceMarkdown } from "./reply-live-pages.js";
import { markdownTypography, textTypography } from "./rpc-typography.js";
import { rpcMarkdownCodeSurface } from "./rpc-turn-colors.js";

// Diagram placeholders align with the native code panel insets.
const DIAGRAM_RADIUS = 6;
const DIAGRAM_LABEL_INSET = 12;
const DIAGRAM_FALLBACK_GAP = 6;
const INLINE_CODE_PADDING_EM = 0.175; // Each side, inside the chip; the native default is 4 px.
const BODY_WEIGHT = 400;
export function renderMarkdown(TextView, id, source, ctx, inheritSize = !!ctx.fontFamily) {
  const view = ctx.type
    ? textTypography(TextView.markdown(id, source).raw_html(false), markdownTypography(ctx.type, ctx.markdownCategory))
      .static_code("panel").selectable(true).scrollable(false).w_full()
    : replyMarkdown(TextView, id, source, ctx.fontSize, ctx.fontFamily, inheritSize, ctx.unifiedTypography ? ctx.monoSize : undefined);
  if (!ctx.inlineCode || typeof view.inline_code_style !== "function") return view;
  const { foreground, raised, surface } = ctx.theme;
  const background = ctx.markdownParent === undefined
    ? raised ?? surface
    : rpcMarkdownCodeSurface(ctx.theme, ctx.markdownParent);
  return view.inline_code_style(background, INLINE_CODE_PADDING_EM, foreground);
}

function renderSource(TextView, id, source, ctx) {
  return ctx.type ? renderMarkdown(TextView, id, source, ctx)
    : renderMarkdown(TextView, id, source, { ...ctx, fontSize: ctx.codeSize ?? ctx.fontSize }, false);
}

/** Selectable delivery text, without Chat's rich reply expansion or link navigation. */
export function renderInertMarkdown(TextView, id, source, ctx) {
  // The host gates Markdown images on a network GET grant, which Stereo does not have.
  // Keep the source intact for native selection; no link labels or code are rewritten.
  return renderMarkdown(TextView, id, source, ctx, false).min_w(0).on_link_click(() => {});
}

/** Native reply content shared by both history surfaces. Callers own layout and data fetching. */
export function createReplyRenderer({ div, h_flex, v_flex, TextView }, deps) {
  function renderDiagram(entry, item, { diagram, source }, available, ctx) {
    const id = `stereo-diagram-${item.id}-${diagram.from}`;
    const nativeSource = () => renderSource(TextView, id, source, ctx);
    if (!entry.diagrams || !ctx.drawDiagram) return nativeSource();
    const t = ctx.theme;
    const label = diagram.kind === "mermaid" ? "Mermaid diagram" : "Vega-Lite chart";
    const current = entry.diagrams.get(item.id, diagram, JSON.stringify(diagramColors(t)));
    const note = current?.error ?? (!diagram.closed && !item.m?.replyStreaming ? "The diagram fence was not closed" : undefined);
    if (note) return v_flex().w_full().gap(DIAGRAM_FALLBACK_GAP)
      .child(div().text_color(t.muted).child(`${note}. Showing source.`)).child(nativeSource());
    if (current?.path) {
      const box = diagramBox(diagram, available, current.asset);
      // Height reserves space while the fence is open or the SVG is loading.
      // A settled picture only takes its own height (capped by the hint).
      return ctx.drawDiagram(current.path, box.width, box.height, label);
    }
    const box = diagramBox(diagram, available);
    return h_flex().w(box.width).h(box.height).flex_none().items_center()
      .px(DIAGRAM_LABEL_INSET).rounded(DIAGRAM_RADIUS).bg(t.raised ?? t.surface).text_color(t.muted)
      .child(diagram.closed ? `Rendering ${label}…` : `${label} · reply still streaming…`);
  }

  function renderLivePage(item, part, slot, width, ctx, row) {
    const { livePage: page, source } = part;
    const label = `Live page: ${page.id}`;
    const reason = slot?.error ? "Could not load live page"
      : !slot ? "Live pages are not supported here"
      : !item.m?.replyStreaming && !page.closed ? "The live page fence was not closed"
      : !item.m?.replyStreaming && !row.identity ? "Live page needs a saved reply" : null;
    if (reason) return renderLiveSource(item, page.id, source, reason, ctx);
    const t = ctx.theme;
    const box = div().w(Math.min(width, page.width ?? width)).h(slot.height).flex_none()
      .overflow_hidden().rounded(DIAGRAM_RADIUS);
    if (slot.state) return box.child(deps.liveBrowser().LivePage(slot.state));
    const status = !page.closed ? "reply still streaming" : !row.identity ? "waiting for the reply to finish" : "loading";
    return box.bg(t.raised ?? t.surface).child(h_flex().size_full().items_center()
      .px(DIAGRAM_LABEL_INSET).text_color(t.muted).child(`${label} · ${status}…`));
  }
  function renderLiveSource(item, key, source, reason, ctx) {
    return v_flex().w_full().gap(REPLY_PART_GAP)
      .child(div().text_color(ctx.theme.muted).child(`${reason}. Showing source.`))
      .child(renderSource(TextView, `stereo-live-source-${item.id}-${key}`, liveSourceMarkdown(source), ctx));
  }

  return function renderReply(entry, item, reply, width, ctx, { pages, headerHeight = 0, inset = 0, textKey, onSize }) {
    const partGap = ctx.richPartGap ?? REPLY_PART_GAP;
    const rich = v_flex().id(`stereo-rich-body-${item.id}`).w_full().flex_none().px(inset).gap(partGap)
      .when(!!ctx.fontFamily, body => body.text_size(ctx.fontSize))
      .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
      .on_size_change(onSize);
    const parts = replyParts(reply);
    const geometry = `${width}/${ctx.type?.revision ?? ""}`;
    const liveRow = pages?.prepare(item.id, reply, parts, headerHeight, partGap, geometry);
    for (const [i, part] of parts.entries()) {
      const slot = liveRow?.slots.get(i);
      let element;
      if (typeof part === "string") {
        element = renderMarkdown(TextView, `stereo-rich-reply-${item.id}-${i}${textKey ? `-${textKey}` : ""}`, part, ctx);
        if (ctx.replyBlockActions) element = ctx.replyBlockActions(element, `${item.id}/${i}`);
      } else if (part.diagram) {
        element = renderDiagram(entry, item, part, width, ctx);
      } else if (part.livePage) {
        element = renderLivePage(item, part, slot, width, ctx, liveRow);
      } else if (part.liveSource) {
        element = renderLiveSource(item, `unsupported-${i}`, part.liveSource, "Unsupported live page fence", ctx);
      } else if (part.bitmap && ctx.replyImage) {
        const imageWidth = Math.min(width, part.bitmap.w);
        element = ctx.replyImage(part.bitmap, imageWidth, imageWidth * part.bitmap.h / part.bitmap.w, part.alt);
      } else {
        element = div().text_color(ctx.theme.muted).child(part.alt ? `[Image unavailable: ${part.alt}]` : "[Image unavailable]");
      }
      // Measure the actual preceding parts (including fallbacks), not their
      // ANSI equivalents. One reply can contain pages several screens apart.
      const needsMeasurement = liveRow && i <= liveRow.lastPage && (!slot || slot.error ||
        (!item.m?.replyStreaming && (!slot.spec.closed || !liveRow.identity)));
      if (needsMeasurement) {
        const serial = liveRow.serial;
        const probe = div().id(`stereo-live-measure-${item.id}-${serial}-${i}`).absolute().inset_0()
          .on_size_change(size => pages.measure(liveRow, i, size.height / (ctx.scale || 1), serial));
        element = div().relative().w_full().flex_none().child(probe).child(element);
      }
      rich.child(element);
    }
    return rich;
  };
}
