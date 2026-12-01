// LPT-1943: the GPUI side of the element tree. One TreeClient + TreeView per pane; `list()` returns a virtual list
// whose items are drawn from the local tree: wrapping, heights and scroll position are computed here, so a scroll or
// a resize never waits for Pi. Item kinds: user, md, think, tool, bash (native), rows (Pi's own rendered rows).
import { TreeClient } from "./tree-client.js";
import { skeletonWidth } from "./skeleton.js";
import { TreeView } from "./tree-view.js";
import { ansiRowBatches, fallbackRowRuns, imageBox, uniformAnsiBackground } from "./tree-layout.js";
import { styleMarkdown } from "./md-style.js";
import { TreeInteraction } from "./tree-interact.js";
import { projectedToolHeader } from "./tool-header.js";
import { parseAnsi } from "./ansi.js";
import { RichReplies, replyMarkdown, replyParts } from "./rich-replies.js";
import { ReplyDiagrams, diagramBox, diagramColors } from "./reply-diagrams.js";
import { ReplyLivePages, REPLY_PART_GAP, liveSourceMarkdown } from "./reply-live-pages.js";

/** Content and callbacks captured by a list range. A changed signature gets a new host content key. */
export function treeRenderSignature(entry, ctx, hoveredTurn, itemCache = false) {
  const { view, ui } = entry, selection = ui.selection, find = ui.find;
  return JSON.stringify([entry.contentVersion, view.cacheEpoch, view.model.epoch, view.model.rev, view.layout.version, view.layout.cols, view.viewport,
    ctx.theme, ctx.preferences, ctx.font, ctx.fontSize, ctx.lineHeight, ctx.gutter, ctx.cellWidth,
    itemCache ? null : hoveredTurn, itemCache ? null : entry.hover, selection.anchor, selection.focus, selection.mode,
    find.open, find.query, find.indexed, find.current, find.search.hits.length, find.busy,
    entry.copied?.id, !!entry.copied && Date.now() - entry.copied.at < 1500]);
}
/** The item's hover state belongs in its own key, not in every visible item's key. */
export function treeItemCacheKey(generation, contentKey, index, item, win, preferences, hoveredTurn, showFooter) {
  const hover = !!preferences?.turnHover && item?.m?.turn > 0 && item.m.turn === hoveredTurn;
  return JSON.stringify([generation, contentKey, index, item?.id, win.from, win.to, hover, showFooter]);
}
// Keep a small overscan for smooth scrolling without rebuilding dozens of offscreen styled rows per item.
const ROW_MARGIN = 3;
// Diagram placeholders align with the native code panel insets.
const DIAGRAM_RADIUS = 6;
const DIAGRAM_LABEL_INSET = 12;
const DIAGRAM_FALLBACK_GAP = 6;
const DIAGRAM_OVERSCAN = 16; // Rows around the viewport allowed to start background rendering.
const replyWidth = (layout, ctx) => Math.max(1, (layout.cols - 1) * (ctx.cellWidth ?? 8));

// WCAG normal-text contrast, using the resolved sRGB colors supplied by the host and Pi.
function luminance(color) {
  if (typeof color !== "string" || !/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color)) return undefined;
  const hex = color.slice(1);
  const bytes = hex.length === 3 ? [...hex].map(digit => digit + digit) : hex.match(/../g);
  const [r, g, b] = bytes.map(byte => {
    const channel = parseInt(byte, 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function lowContrast(foreground, background) {
  const a = luminance(foreground), b = luminance(background);
  return a !== undefined && b !== undefined && (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 4.5;
}

/** A stable row window for one item. Short items are kept whole; tall ones move in small steps. */
export function treeItemWindow(height, viewport, geometry, lineHeight) {
  const count = Math.max(0, height);
  if (!Number.isFinite(geometry?.offset) || !Number.isFinite(geometry?.size) || count <= viewport + 2 * ROW_MARGIN) return { from: 0, to: count };
  const top = -geometry.offset / lineHeight;
  const from = Math.max(0, Math.min(count, Math.floor(top / ROW_MARGIN) * ROW_MARGIN - ROW_MARGIN));
  const to = Math.max(from, Math.min(count, Math.ceil((top + viewport) / ROW_MARGIN) * ROW_MARGIN + ROW_MARGIN));
  return { from, to };
}
/** The box the layout reserved for an image: [width in cells, height in rows], the same numbers its item height came from. */
const imageArgs = (im, layout) => { const box = imageBox(im, layout.cols, layout.cellRatio); return [box.cols, box.rows]; };

/**
 * @param {{ div: any, h_flex: any, v_flex: any, v_virtual_list: any, AnsiRows?: import("./tree-panel.js").NativeAnsiRows, TextView?: any }} gpui
 * @param {{ spawnStream: any, target: (name: string) => ({ socket: string, on?: string, machine?: string } | null), imageReady?: (id: string) => boolean, liveBrowser?: () => any }} deps
 */
export function createTreePanels(gpui, deps) {
  const { div, h_flex, v_flex, v_virtual_list, AnsiRows, TextView } = gpui;
  let supportsRichMarkdown;
  let visibleLivePanes = new Set();
  const retiredLivePages = new Set();
  const COPIED_MS = 1500;
  const ACTION_WIDTH = 24; // Width of an action on its transcript row.
  const ACTION_ICON = 14; // Edge of an action icon.
  /** @type {Map<string, any>} */
  const panes = new Map();
  // One hovered turn spans both panes, just as in Pi's split terminal view.
  let hoveredTurn = 0, hoveredPane = null, paneGeneration = 0;
  /** Resolve terminal palette entries against this app's active theme. */
  const turnColor = (color, theme) => typeof color === "string" ? color : color ? theme[`ansi${color.ansi}`] : undefined;
  /** Compact header fragments use Pi's own ANSI theme colors, not guessed status colors. */
  function headerFragment(text, style, bold, ctx) {
    const run = style ? parseAnsi(style)[0] : undefined;
    let element = div().flex_none().whitespace_nowrap().text_color(turnColor(run?.fg, ctx.theme) ?? ctx.theme.foreground);
    if (bold || run?.bold) element = element.font_semibold();
    if (run?.dim) element = element.opacity(0.65);
    return element.child(text);
  }

  const RETRIES = 5, RETRY_MS = 1500;
  /** A stream that has died this many times in a row stops supplying the pane: the old pages take over (a Pi without the tree ops never answers). */
  const FALLBACK_AFTER = 2;

  /** A stream that died (Pi was still starting, a restart) is opened again, a few times with growing pauses. */
  function revive(name) {
    const entry = panes.get(name);
    if (!entry?.dead || (entry.retries ?? 0) >= RETRIES || Date.now() - entry.deadAt < RETRY_MS * ((entry.retries ?? 0) + 1)) return entry;
    if (entry.livePages) retiredLivePages.add(entry.livePages);
    panes.delete(name);
    const next = ensure(name, entry.notify);
    if (next) next.retries = (entry.retries ?? 0) + 1;
    return next ?? entry;
  }

  function ensure(name, notify) {
    let entry = panes.get(name);
    if (entry) return entry;
    const target = deps.target(name);
    if (!target) return null;
    entry = { name, generation: ++paneGeneration, view: null, client: null, sizes: [], version: -1, contentVersion: 0, lastTotal: 0, notify };
    // The text width this pane had last time: Pi sends exact heights right behind the snapshot at that width.
    let savedCols = 0;
    try { savedCols = Number(globalThis.localStorage?.getItem(`stereo-tree-cols-${name}`)) || 0; } catch { /* no storage */ }
    entry.savedCols = savedCols;
    const client = new TreeClient(deps.spawnStream, { ...target, on: target.on ?? target.machine, pane: name, cols: savedCols }, {
      change: change => { entry.retries = 0; entry.view.changed(change); entry.ui.changed(); entry.contentVersion++; entry.dirty = true; entry.notify?.(); },
      bodies: ids => { if (!ids?.length) { entry.dirty = true; entry.notify?.(); return; } for (const id of ids) if (entry.view.inBuffer(id)) entry.view.layout.remeasure(id); entry.contentVersion++; entry.dirty = true; entry.notify?.(); },
      heights: message => { if (entry.view.applyHeights(message)) { entry.contentVersion++; entry.dirty = true; entry.notify?.(); } },
      // A stream that ends stays as a dead entry: the old list draws and nothing retries in a loop.
      exit: (code, why) => { entry.dead = true; entry.deadAt = Date.now(); entry.error = `exit ${code ?? "?"}${why ? `: ${why}` : ""}`; entry.notify?.(); },
      error: text => { entry.error = text; },
    });
    entry.client = client;
    entry.view = new TreeView(client, { viewport: 40, cols: savedCols || 100, onRows: () => { entry.contentVersion++; entry.dirty = true; entry.notify?.(); } });
    if (deps.imageReady) entry.view.layout.imageReady = deps.imageReady;
    if (AnsiRows?.inspect) entry.view.layout.inspectAnsiRows = lines => AnsiRows.inspect(lines);
    entry.ui = new TreeInteraction(entry.view);
    entry.ui.wake = () => entry.notify?.();
    client.start();
    if (savedCols) entry.view.awaitingPi = performance.now(); // Pi's heights at the saved width are on their way
    panes.set(name, entry);
    return entry;
  }

  /** Colors of the highlights: the selection, other find hits, the current hit. */
  function markColor(kind, t) {
    return kind === "sel" ? t.selection ?? t.accent ?? "#526b83" : kind === "cur" ? t.findCurrent ?? t.warning ?? "#b8891a" : t.findMatch ?? "#6b5a1f";
  }

  /** Least rows built above and below the viewport inside a tall item (a row builds a styled element, shapes text and costs layout). */
  const SKELETON_HEIGHT_RATIO = 0.55, SKELETON_RADIUS = 3, SKELETON_OPACITY = 0.35; // Muted loading bar within a history row.

  /** An empty stand-in for `count` rows that are not on screen. */
  function spacer(count, ctx) { return div().h(count * ctx.lineHeight).flex_none(); }

  /**
   * Text rows of one body part, as GPUI lines. `opts.marks[i]` lists the highlighted cell ranges of row i
   * (`{ c0, c1, kind }`, from tree-select / tree-find): each is an absolute rectangle under the text.
   * `opts.win` = `{ from, to, at }`: the part starts at row `at` of its item and only rows in [from, to) are built; a run of
   * the others is one spacer of the same height, so the item's height is unchanged and a 100-row item far from the
   * viewport costs a handful of elements.
   */
  function lines(rows, ctx, color, opts = {}) {
    const win = opts.win;
    const out = [];
    let skipped = 0;
    for (let i = 0; i < rows.length; i++) {
      if (win) {
        const row = win.at + i;
        if (row < win.from || row >= win.to) { skipped++; continue; }
        if (skipped) { out.push(spacer(skipped, ctx)); skipped = 0; }
      }
      const text = rows[i];
      const marks = opts.marks?.[i];
      let el = div().h(ctx.lineHeight).flex_none().whitespace_nowrap().font_family(ctx.font).text_size(ctx.fontSize)
        .line_height(`${ctx.lineHeight}px`).text_color(color);
      if (marks) {
        el = el.relative();
        for (const mark of marks) el = el.child(div().absolute().top(0).h(ctx.lineHeight).left(mark.c0 * ctx.cellWidth).w((mark.c1 - mark.c0) * ctx.cellWidth).bg(markColor(mark.kind, ctx.theme)));
      }
      el = el.child(text || " ");
      if (opts.italic) el = el.italic();
      if (opts.bold) el = el.font_semibold();
      out.push(el);
    }
    if (skipped) out.push(spacer(skipped, ctx));
    return out;
  }

  /** Text of one item as the user would paste it: the source text, not the wrapped rows. */
  function itemText(body) {
    if (!body) return "";
    return body.t ?? [body.a, body.o].filter(Boolean).join("\n");
  }

  /** Copy one item's full text; a folded item fetches its full body first. */
  function copyItem(entry, item, cx, ctx) {
    const done = text => {
      entry.copied = { id: item.id, at: Date.now() };
      ctx.notify();
      cx.timer?.after?.(COPIED_MS, next => next.notify());
      return text;
    };
    const reply = entry.rich?.get(item.id);
    if (reply) { cx.write_to_clipboard(done(reply.markdown)); return; }
    cx.spawn(async next => {
      const body = item.k === "rows" ? (await entry.client.get([item.id]), entry.view.model.bodies.get(item.id)) : await entry.view.fullBody(item.id);
      const text = itemText(body);
      if (text) next.write_to_clipboard(done(text));
    });
  }

  /** Go to: Pi names the element of the other pane at the same point; that pane scrolls to it locally. */
  function goTo(entry, item, ctx) {
    entry.client.counterpart(item.id).then(found => {
      const other = found && panes.get(found.pane);
      if (!other?.view.model.ready) return;
      ctx.beforeGoTo?.(found.pane);
      other.jump = found.id;
      other.notify?.();
      ctx.notify();
    });
  }

  /** One small icon button on the message's action row. */
  function iconButton(ctx, item, which, label, icon, active, onClick) {
    const t = ctx.theme;
    return h_flex().id(`stereo-tree-${which}-${item.id}`).accessibility_label(label).tooltip(label)
      .items_center().justify_center().w(ACTION_WIDTH).h(ctx.lineHeight).rounded(4).cursor_pointer().hover(s => s.bg(t.hover))
      .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
      .on_click((_event, cx) => onClick(cx))
      .child(ctx.svg(`mods/stereo-view/icons/${icon}.svg`).id(`stereo-tree-${which}-icon-${item.id}`).size(ACTION_ICON)
        .text_color(active ? t.accent ?? t.foreground : t.foreground));
  }

  /** Expand/fold, Go to and Copy of one item. */
  function buildBar(entry, item, ctx) {
    const copied = entry.copied?.id === item.id && Date.now() - entry.copied.at < COPIED_MS;
    const model = entry.view.model;
    const bar = h_flex().id(`stereo-tree-bar-${item.id}`).items_center().gap(2);
    if (item.x) {
      const folded = model.isFolded(item);
      bar.child(iconButton(ctx, item, "expand", folded ? `Show ${item.x} more lines` : "Fold", folded ? "full" : "compact", false,
        () => { entry.contentVersion++; if (folded) entry.view.expand(item.id).then(() => ctx.notify()); else { entry.view.fold(item.id); ctx.notify(); } }));
    }
    const projected = entry.view.layout.messageChrome(item);
    if (projected ? projected.goTo : ctx.preferences?.turns && ["button", "both"].includes(ctx.preferences.goTo) && entry.name !== "combined") bar.child(iconButton(ctx, item, "goto", "Go to the same point in the other panel", "go-to", false, () => goTo(entry, item, ctx)));
    if (projected ? projected.copy : ctx.preferences?.showCopyButtons) bar.child(iconButton(ctx, item, "copy", copied ? "Copied" : "Copy this item", copied ? "check" : "copy", copied, cx => copyItem(entry, item, cx, ctx)));
    return bar;
  }

  /** The turn's status background, shared by semantic and Pi-rendered messages. */
  function surfaceKey(item) {
    if (item.k === "user") return "user";
    if (item.k !== "native-tool" && !(item.m?.projected && (item.k === "tool" || item.k === "bash"))) return null;
    return item.m?.status === "error" ? "toolError" : item.m?.status === "running" ? "toolPending" : "toolSuccess";
  }

  /** Pi and Herdr can use different appearances. Keep readable Pi card colors, otherwise use Herdr's surface. */
  function userCardSurface(projected, native, theme) {
    const source = turnColor(projected, theme), row = turnColor(native, theme);
    const background = source ?? row;
    const replaceSurface = lowContrast(theme.foreground, background);
    return {
      background: replaceSurface
        ? [theme.raised, theme.background].find(color => color && !lowContrast(theme.foreground, color)) ?? theme.background
        : background,
      replace: replaceSurface || (row !== background && lowContrast(theme.foreground, row)),
      source,
      row,
    };
  }

  function userCardRuns(runs, card, theme, row = card.row) {
    if (!card.replace) return runs;
    return runs.map(run => {
      const bg = turnColor(run.bg, theme);
      // Remap just the card backdrop, not a local ANSI highlight or reverse-video span.
      if (run.inverse || (bg && bg !== row && bg !== card.source)) return run;
      const fg = lowContrast(turnColor(run.fg, theme), card.background) ? undefined : run.fg;
      return run.bg || fg !== run.fg ? { ...run, bg: undefined, fg } : run;
    });
  }

  /** Background used by a semantic message's body, extended behind its action row. */
  function messageSurface(item, body, layer, theme) {
    const key = surfaceKey(item);
    const projected = key && layer?.backgrounds?.[key];
    if (projected) return turnColor(projected, theme);
    const native = body?.s?.at(-1)?.background;
    return turnColor(native ? parseAnsi(native)[0]?.bg : undefined, theme) ??
      (key && !body?.s ? theme.raised ?? theme.background : undefined);
  }

  function nativeMark(mark, row, ctx) {
    return div().absolute().top(row * ctx.lineHeight).h(ctx.lineHeight)
      .left(mark.c0 * ctx.cellWidth).w((mark.c1 - mark.c0) * ctx.cellWidth).bg(markColor(mark.kind, ctx.theme)).opacity(0.45);
  }

  function paintNativeBody(box, fallback, start, end, marks, status, empty, ansiStyle, ctx, userCard) {
    if (start >= end) return;
    const firstBody = fallback.firstBody;
    const body = v_flex().relative().w_full().h((end - start) * ctx.lineHeight).flex_none();
    for (const batch of ansiRowBatches(fallback.lines, start, end)) {
      if (ansiStyle && !batch.oversized && !userCard?.replace) {
        const rows = fallback.lines.slice(batch.start, batch.end);
        // AnsiRows may extend a uniform background behind its text. Do that for the body, but not its chrome.
        const bg = rows.map((line, i) => batch.start + i < firstBody ? "#00000000" : status ?? (line ? null : empty ?? null));
        body.child(AnsiRows(rows, { ...ansiStyle, bg }));
      } else {
        // Use cached JS runs for old hosts, oversized rows, or when inline card colors need remapping.
        for (let n = batch.start; n < batch.end; n++) {
          const line = fallback.lines[n], runs = fallbackRowRuns(fallback, n);
          const row = div().w_full().h(ctx.lineHeight).flex_none();
          const surface = n >= firstBody ? status ?? turnColor(uniformAnsiBackground(runs), ctx.theme) ?? (line ? undefined : empty) : undefined;
          if (surface) row.bg(surface);
          const styled = userCard && n >= firstBody ? userCardRuns(runs, userCard, ctx.theme) : runs;
          body.child(row.child(ctx.styledRow ? ctx.styledRow(styled) : ctx.ansiRow ? ctx.ansiRow(line) : div().h(ctx.lineHeight).child(line)));
        }
      }
    }
    if (marks) for (let n = start; n < end; n++) for (const mark of marks[n - firstBody] ?? []) {
      body.child(nativeMark(mark, n - start, ctx));
    }
    box.child(body);
  }

  function footerRow(entry, item, ctx, background, show) {
    const row = h_flex().w_full().h(ctx.lineHeight).flex_none().items_center().justify_end();
    if (background) row.bg(background);
    if (show) row.child(buildBar(entry, item, ctx));
    return row;
  }
  function renderMessageHeader(box, header, entry, item, ctx, layer) {
    const t = ctx.theme;
    for (const row of header) {
      const clock = item.m?.clock;
      const offset = clock ? row.indexOf(clock) : -1;
      const jump = offset >= 0 && (item.m?.chrome ? item.m.clockAction : ctx.preferences?.turns && entry.name !== "combined" && ["clock", "both"].includes(ctx.preferences.goTo));
      if (offset < 0) { box.child(lines([row], ctx, t.muted)[0]); continue; }
      const clockBg = turnColor(layer?.clock, t);
      let button = div().id(`stereo-tree-clock-${item.id}`).text_color(clockBg ? t.foreground : t.muted);
      if (clockBg) button = button.bg(clockBg);
      if (jump) button = button.cursor_pointer().tooltip("Go to the other pane")
        .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
        .on_click((_event, cx) => { cx.stop_propagation(); goTo(entry, item, ctx); });
      box.child(h_flex().h(ctx.lineHeight).flex_none().font_family(ctx.font).text_size(ctx.fontSize)
        .line_height(`${ctx.lineHeight}px`).text_color(t.muted).child(row.slice(0, offset)).child(button.child(clock)).child(row.slice(offset + clock.length)));
    }
  }

  function renderDiagram(entry, item, { diagram, source }, available, ctx) {
    const id = `stereo-diagram-${item.id}-${diagram.from}`;
    const nativeSource = () => replyMarkdown(TextView, id, source, ctx.fontSize);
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
      .child(replyMarkdown(TextView, `stereo-live-source-${item.id}-${key}`, liveSourceMarkdown(source), ctx.fontSize));
  }

  function renderItem(entry, index, ctx, geometry, ansiStyle) {
    const { view } = entry;
    const model = view.model, layout = view.layout;
    const item = model.items[index];
    const height = layout.heights[index] * ctx.lineHeight;
    const showFooter = !Number.isFinite(geometry?.offset) || geometry.offset + height > ctx.lineHeight;
    const t = ctx.theme, style = item.m?.turnStyle;
    const hovering = !!ctx.preferences?.turnHover && item.m?.turn > 0 && item.m.turn === hoveredTurn;
    const layer = hovering ? style?.hover : style?.normal;
    const stripe = style?.stripe ?? "off";
    const hasStripe = stripe !== "off";
    const box = v_flex().id(`stereo-tree-${entry.name}-${item.id}`).relative().w_full().h(height).flex_none().overflow_hidden().px(ctx.gutter);
    const fill = item.k === "separator" ? undefined : turnColor(layer?.fill, t);
    if (fill) box.bg(fill);
    if (hasStripe) {
      const cell = ctx.cellWidth ?? 8;
      box.pl(ctx.gutter + cell);
      const mark = item.k === "separator" ? turnColor(style?.rule, t) : turnColor(stripe === "block" ? layer?.stripe : layer?.line, t);
      if (mark) box.child(div().absolute().top(0).left(ctx.gutter + (stripe === "line" ? Math.floor(cell / 2) : 0))
        .w(stripe === "line" ? 1 : cell).h(height).bg(mark));
    }
    // Native ToolIndent prefixes every row of an expanded body, including its clock and footer.
    const depth = item.m?.projected && !["tool-header", "gap", "separator"].includes(item.k) ? Math.max(0, Math.floor(Number(item.m.depth) || 0)) : 0;
    if (depth) {
      const cell = ctx.cellWidth ?? 8, base = ctx.gutter + (hasStripe ? cell : 0);
      box.pl(base + (depth * 2 + 1) * cell);
      for (let level = 0; level < depth; level++) box.child(div().absolute().top(0)
        .left(base + (level * 2 + 1.5) * cell).w(1).h(height).bg(t.muted));
    }
    const body = model.bodies.get(item.id);
    if (item.k === "gap") return box;
    if (item.k === "separator") {
      box.child(lines(["─".repeat(layout.cols)], ctx, turnColor(style?.rule, t) ?? t.muted)[0]);
      return box;
    }
    if (item.k === "tool-header") {
      const m = item.m ?? {}, plan = projectedToolHeader(item, layout.cols);
      const first = plan.lines[0];
      let row = h_flex().id(`stereo-tree-activate-${item.id}`).h(ctx.lineHeight).flex_none().whitespace_nowrap()
        .font_family(ctx.font).text_size(ctx.fontSize).line_height(`${ctx.lineHeight}px`).text_color(t.foreground);
      if (typeof m.expanded === "boolean") row = row.cursor_pointer()
        .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
        .on_click((_event, cx) => { cx.stop_propagation(); entry.client.activate(item.id); });
      const jump = plan.clock && ctx.preferences?.turns && entry.name !== "combined" && ["clock", "both"].includes(ctx.preferences.goTo);
      const clockStart = plan.prefix.length + (layout.cols > plan.prefix.length ? 1 : 0);
      row.child(first.slice(0, clockStart));
      let bodyStart = clockStart;
      if (plan.clock) {
        const clockBg = turnColor(layer?.clock, t);
        let button = div().id(`stereo-tree-clock-${item.id}`).text_color(clockBg ? t.foreground : t.muted);
        if (clockBg) button = button.bg(clockBg);
        if (jump) button = button.cursor_pointer().tooltip("Go to the other pane")
          .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
          .on_click((_event, cx) => { cx.stop_propagation(); goTo(entry, item, ctx); });
        row.child(button.child(plan.clock)).child(" ");
        bodyStart += plan.clock.length + 1;
      }
      const body = first.slice(bodyStart);
      const pieces = [
        ["●", m.styles?.dot, false], [" ", null, false], [plan.control, m.styles?.muted, false],
        [(m.name ?? "") + (m.count ? ` ×${m.count}` : ""), null, true],
        [plan.inline ? ` ${m.duration}` : "", m.styles?.dim, false],
        [plan.attachment, m.styles?.accent, false],
        [plan.description ? ` ${plan.description}` : "", m.styles?.muted, false],
      ];
      const ansi = ansiStyle ? [] : null;
      let at = 0;
      for (const [piece, color, bold] of pieces) {
        const part = body.slice(at, at + piece.length);
        at += piece.length;
        if (!part) continue;
        if (ansi) {
          // Pi's projected styles each wrap one sample glyph. Preserve the escapes but draw the clipped text.
          const styled = color ? color.replace(piece === "●" ? "●" : "x", () => part) : part;
          ansi.push(bold ? `\u001b[1m${styled}\u001b[22m` : styled);
        } else row.child(headerFragment(part, color, bold, ctx));
      }
      if (ansi?.length) {
        row.child(div().flex_1().min_w(0).child(AnsiRows([ansi.join("")], ansiStyle)));
      }
      box.child(row);
      const notes = plan.lines.slice(1);
      if (ansiStyle && notes.length) box.child(AnsiRows(notes, { ...ansiStyle, foreground: t.muted }));
      else for (const line of notes) box.child(lines([line], ctx, t.muted)[0]);
      return box;
    }
    const reply = entry.rich?.get(item.id);
    if (reply) {
      const header = layout.headerRows(item);
      renderMessageHeader(box, header, entry, item, ctx, layer);
      const width = replyWidth(layout, ctx);
      const rich = v_flex().id(`stereo-rich-body-${item.id}`).w_full().flex_none().px(ctx.cellWidth ?? 8).gap(REPLY_PART_GAP)
        .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
        .on_size_change((size, cx) => {
          if (entry.rich?.get(item.id) !== reply) return;
          const rows = Math.max(1, Math.ceil(size.height / (ctx.scale || 1) / ctx.lineHeight));
          if (layout.setRichRows(item.id, rows)) cx.notify();
        });
      const pages = entry.liveEnabled ? entry.livePages : undefined;
      const parts = replyParts(reply);
      const liveRow = pages?.prepare(item.id, reply, parts, header.length * ctx.lineHeight);
      for (const [i, part] of parts.entries()) {
        const slot = liveRow?.slots.get(i);
        let element;
        if (typeof part === "string") {
          element = replyMarkdown(TextView, `stereo-rich-reply-${item.id}-${i}`, part, ctx.fontSize);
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
          element = div().text_color(t.muted).child(part.alt ? `[Image unavailable: ${part.alt}]` : "[Image unavailable]");
        }
        // Measure the actual preceding parts (including fallbacks), not their
        // ANSI equivalents. One reply can contain pages several screens apart.
        const needsMeasurement = liveRow && i <= liveRow.lastPage && (!slot || slot.error ||
          (!item.m?.replyStreaming && (!slot.spec.closed || !liveRow.identity)));
        if (needsMeasurement) {
          element = div().id(`stereo-live-measure-${item.id}-${liveRow.serial}-${i}`).w_full().flex_none()
            .on_size_change(size => pages.measure(liveRow, i, size.height / (ctx.scale || 1))).child(element);
        }
        rich.child(element);
      }
      box.child(rich);
      if (layout.footer(item) && ctx.svg) box.child(footerRow(entry, item, ctx, messageSurface(item, body, layer, t), showFooter));
      return box;
    }
    const nativeRows = layout.needsRows(item);
    const fallback = nativeRows ? layout.fallbackRows.get(item.id) : null;
    // A previously rendered semantic body stays visible while a narrow native rendition arrives.
    if ((view.expanded.has(item.id) && !model.full.has(item.id)) || (nativeRows ? !fallback && !body?.s : !body)) {
      // The body is still in flight. Build a bounded window of full-height skeleton rows; spacers retain the item's exact height.
      const count = layout.heights[index];
      if (item.k === "user") box.bg(t.raised ?? t.background);
      const { from, to } = treeItemWindow(count, view.viewport, geometry, ctx.lineHeight);
      if (from) box.child(spacer(from, ctx));
      for (let row = from; row < to; row++) {
        // Preserve the item boundary and the user-message padding; tool output is indented below its header.
        if (count > 2 && (row === count - 1 || (item.k === "user" && row === 0))) { box.child(spacer(1, ctx)); continue; }
        const line = h_flex().id(`stereo-loading-row-${row}`).h(ctx.lineHeight).flex_none().items_center();
        if ((item.k === "tool" || item.k === "bash") && row > 0) line.pl((ctx.cellWidth ?? 8) * 2);
        box.child(line.child(div().w(skeletonWidth(row, index)).h(Math.round(ctx.lineHeight * SKELETON_HEIGHT_RATIO)).rounded(SKELETON_RADIUS).bg(t.muted).opacity(SKELETON_OPACITY)));
      }
      if (to < count) box.child(spacer(count - to, ctx));
      return box;
    }
    if (nativeRows && fallback) {
      const replaceFooter = !!ctx.svg && fallback.actionFooter;
      const bodyEnd = fallback.lines.length - (replaceFooter ? 1 : 0);
      const visual = model.bodyFor(item.id);
      const wrapped = visual?.native ? layout.rowsOf(item, visual) : null;
      const marks = wrapped ? entry.ui.marks(index, item, visual, wrapped)?.t : null;
      const key = surfaceKey(item);
      const card = item.k === "user" ? userCardSurface(layer?.backgrounds?.user, fallback.bodyEndBackground, t) : undefined;
      const status = card?.replace ? card.background : turnColor(key && layer?.backgrounds?.[key], t);
      const empty = key && !body?.s ? t.raised ?? t.background : undefined;
      const { from, to } = treeItemWindow(layout.heights[index], view.viewport, geometry, ctx.lineHeight);
      const start = Math.min(from, bodyEnd), end = Math.min(to, bodyEnd);
      if (start) box.child(spacer(start, ctx));
      paintNativeBody(box, fallback, start, end, marks, status, empty, ansiStyle, ctx, card);
      if (end < bodyEnd) box.child(spacer(bodyEnd - end, ctx));
      // Native image protocol rows carry placements in terminal cells; paint the bitmap over those reserved rows.
      for (const im of fallback.images ?? []) {
        if (!ctx.inlineImage || im.row + im.rows <= from || im.row >= to) continue;
        const cell = ctx.cellWidth ?? 8;
        const left = ctx.gutter + (hasStripe ? cell : 0) + (depth ? (depth * 2 + 1) * cell : 0) + im.column * cell;
        box.child(div().absolute().top(im.row * ctx.lineHeight).left(left)
          .w(im.columns * cell).h(im.rows * ctx.lineHeight).child(ctx.inlineImage(im, im.columns, im.rows)));
      }
      if (replaceFooter) {
        const surface = status ?? turnColor(fallback.bodyEndBackground, t) ?? (fallback.lines[bodyEnd - 1] ? undefined : empty);
        box.child(footerRow(entry, item, ctx, surface, showFooter));
      }
      return box;
    }
    const wrapped = layout.rowsOf(item, body, !layout.measured[index]);
    const rows = wrapped.parts;
    const marks = entry.ui.marks(index, item, body, wrapped); // selection and find highlights: { [part]: rows of { c0, c1, kind }[] }
    // Only the rows near the viewport are built; the item keeps its height, the others are spacers. `from`/`to` are rows of
    // this item (the window is the list's visible rows plus a margin, taken from this frame's top).
    // The host owns list geometry. Its per-item viewport offset remains correct even while a size update is in flight.
    // Measurement callbacks and old hosts provide no geometry; draw the whole body rather than hide visible text.
    const { from, to } = treeItemWindow(layout.heights[index], view.viewport, geometry, ctx.lineHeight);
    const win = at => ({ from, to, at });
    const header = layout.headerRows(item);
    renderMessageHeader(box, header, entry, item, ctx, layer);
    const headerSize = header.length;
    const nativeSurface = item.k === "user" ? body?.s?.at(-1)?.background : undefined;
    const card = item.k === "user" ? userCardSurface(layer?.backgrounds?.user,
      nativeSurface ? parseAnsi(nativeSurface)[0]?.bg : undefined, t) : undefined;
    if (wrapped.styled) {
      let skipped = 0;
      for (let n = 0; n < wrapped.styled.length; n++) {
        if (n + headerSize < from || n + headerSize >= to) { skipped++; continue; }
        if (skipped) { box.child(spacer(skipped, ctx)); skipped = 0; }
        const row = wrapped.styled[n];
        const nativeBg = row.background ? parseAnsi(row.background)[0]?.bg : undefined;
        const shifted = item.k === "native-tool" ? layer?.backgrounds?.[surfaceKey(item)] : undefined;
        const bg = card?.background ?? turnColor(shifted ?? nativeBg, t);
        let el = div().relative().w_full().h(ctx.lineHeight).flex_none();
        if (bg) el = el.bg(bg);
        const runs = card ? userCardRuns(row.runs, card, t, turnColor(nativeBg, t) ?? card.row) : row.runs;
        el = el.child(ctx.styledRow ? ctx.styledRow(runs) : div().h(ctx.lineHeight).child(row.text || " "));
        for (const mark of marks?.t?.[n] ?? []) el = el.child(div().absolute().top(0).h(ctx.lineHeight).left(mark.c0 * ctx.cellWidth).w((mark.c1 - mark.c0) * ctx.cellWidth).bg(markColor(mark.kind, t)).opacity(0.45));
        box.child(el);
      }
      if (skipped) box.child(spacer(skipped, ctx));
    } else if (item.k === "user") {
      const userBg = card?.background ?? t.raised ?? t.background;
      if (!item.m?.projected) box.child(div().h(ctx.lineHeight).flex_none().bg(userBg));
      for (const el of lines(rows.t ?? [], ctx, t.foreground, { marks: marks?.t, win: win(headerSize + (item.m?.projected ? 0 : 1)) })) box.child(el.w_full().bg(userBg));
      if (!item.m?.projected) box.child(div().h(ctx.lineHeight).flex_none().bg(userBg));
    } else if (item.k === "md") {
      const styled = styleMarkdown(rows.t ?? []);
      let skipped = 0;
      for (let n = 0; n < styled.length; n++) {
        if (n + headerSize < from || n + headerSize >= to) { skipped++; continue; }
        if (skipped) { box.child(spacer(skipped, ctx)); skipped = 0; }
        const { text, style } = styled[n];
        const own = { marks: marks?.t?.[n] ? [marks.t[n]] : undefined };
        const [el] = style === "h1" || style === "h2" ? lines([text], ctx, t.accent ?? t.foreground, { bold: true, ...own })
          : style === "h3" ? lines([text], ctx, t.foreground, { bold: true, ...own })
          : style === "quote" ? lines([text], ctx, t.muted, { italic: true, ...own })
          : style === "fence" || style === "rule" ? lines([text], ctx, t.muted, own)
          : lines([text], ctx, t.foreground, own);
        box.child(style === "code" ? el.bg(t.raised ?? t.background) : el);
      }
      if (skipped) box.child(spacer(skipped, ctx));
    } else if (item.k === "native-tool") {
      const key = item.m?.status === "running" ? "toolPending" : item.m?.status === "error" ? "toolError" : "toolSuccess";
      const toolBg = turnColor(layer?.backgrounds?.[key], t) ?? t.raised ?? t.background;
      for (const el of lines(rows.t ?? [], ctx, t.foreground, { marks: marks?.t, win: win(headerSize) })) box.child(el.w_full().bg(toolBg));
    } else if (item.k === "think") {
      if (!item.m?.projected) for (const el of lines(["thinking"], ctx, t.muted, { bold: true })) box.child(el);
      for (const el of lines(rows.t ?? [], ctx, t.muted, { italic: true, marks: marks?.t, win: win(headerSize + (item.m?.projected ? 0 : 1)) })) box.child(el);
    } else {
      // tool and bash: a header line with the name or "$", the call text, then the output.
      const title = item.k === "bash" ? "$ shell" : `${item.m?.name ?? "tool"}${item.m?.status && item.m.status !== "success" ? ` (${item.m.status})` : ""}`;
      for (const el of lines([title], ctx, t.accent ?? t.foreground, { bold: true })) box.child(el);
      for (const el of lines(rows.a ?? [], ctx, t.muted, { marks: marks?.a, win: win(headerSize + 1) })) box.child(el);
      for (const el of lines(rows.o ?? [], ctx, t.foreground, { marks: marks?.o, win: win(headerSize + 1 + (rows.a?.length ?? 0)) })) box.child(el);
    }
    // Images of a tool result under its text (their rows are part of the item's height: layout.chrome).
    if (item.im) for (const im of item.im) box.child(ctx.image ? ctx.image(im, ...imageArgs(im, layout)) : div().h(ctx.lineHeight).text_color(t.muted).child("[image]"));
    if (model.isFolded(item)) for (const el of lines([`… ${item.x} more line${item.x === 1 ? "" : "s"}`], ctx, t.muted, { italic: true })) box.child(el);
    if (layout.footer(item) && ctx.svg) box.child(footerRow(entry, item, ctx,
      card?.background ?? messageSurface(item, body, layer, t), showFooter));
    return box;
  }

  return {
    /** Whether the pane's tree is in use (its stream exists); the old per-page polling stays off then. */
    active(name) { const entry = panes.get(name); return !!entry && !entry.dead; },
    /** Like `active`, but opens the stream first: the old per-page request of a huge history must never run ahead of it. */
    claim(name) { const entry = revive(name) ?? ensure(name, undefined); return !!entry && (!entry.dead || (entry.retries ?? 0) < FALLBACK_AFTER); },
    /** True while a stream delivered something the next frame must draw, or heights/bodies are still settling. */
    wantsRender() {
      for (const entry of panes.values()) {
        if (entry.dead) continue;
        if (entry.dirty || !entry.view.model.ready || entry.view.bufferPending || entry.view.busy || entry.view.rowResizeWaiting || entry.jump || entry.ui.busy) return true;
      }
      return false;
    },
    /**
     * Follow the pointer to the item it is over (handlers cannot live in the virtual list's rows, so the panel calls this).
     * @param {string} name @param {{ handle: any }} state @param {number | null} localY pointer y inside the list, or null when outside
     */
    track(name, state, localY, notify) {
      const entry = panes.get(name);
      if (!entry || entry.dead || !entry.view.model.ready) return;
      let id = null, turn = 0;
      if (localY !== null && state.handle) {
        const row = entry.ui.place(state, 0, localY).row;
        const hit = entry.view.layout.locate(Math.max(0, row));
        const item = entry.view.model.items[hit.index];
        if (item && item.k !== "rows") id = item.id;
        turn = item?.k === "separator" ? 0 : item?.m?.turn ?? 0;
      }
      if (entry.hover !== id) { entry.hover = id; notify?.(); }
      if (localY === null && hoveredPane !== name) return;
      if (hoveredTurn !== turn || hoveredPane !== (localY === null ? null : name)) {
        hoveredTurn = turn; hoveredPane = localY === null ? null : name;
        for (const pane of panes.values()) pane.notify?.();
      }
    },
    /** Pause the tree immediately on a wheel-up, before the next streaming update can pin the bottom. */
    wheel(name, state, up) {
      const entry = panes.get(name);
      if (!entry || entry.dead) return;
      entry.wheelPending = true;
      entry.view.direction = up ? -1 : 1;
      entry.bottomRequests = 0;
      if (up) { entry.view.following = false; state.following = false; }
    },
    /** The native list has applied the wheel delta; capture its actual position. */
    wheelSettled(name, state, up) {
      const entry = panes.get(name);
      if (!entry || entry.dead) return;
      const row = state.handle.offset().y / (entry.lineHeight || 1);
      entry.view.scrollTo(row);
      entry.anchorPixel = state.handle.offset().y - entry.view.top * (entry.lineHeight || 1);
      const viewport = state.handle.viewport_size().height || state.height;
      entry.view.following = !up && state.handle.offset().y + viewport >= state.handle.content_size().height - 1;
      entry.view.pin();
      entry.lastOffsetRow = Math.round(row);
      entry.wheelPending = false;
      state.following = entry.view.following;
    },
    /** Explicit End / Jump to latest resumes following for the tree too. */
    latest(name) {
      const entry = panes.get(name);
      if (!entry || entry.dead) return;
      entry.wheelPending = false;
      entry.view.toBottom();
      entry.anchorPixel = 0;
      entry.latestPending = true;
      entry.bottomRequests = 2;
    },
    // LPT-1943 selection and find (tree-interact.js). Positions are px of the list box, already divided by the zoom.
    /** Press in the list: starts a selection gesture. `pos`: `{ x, y, count, shift, maxX? }`. Returns whether it did. */
    pointerDown(name, state, pos, cx) { const entry = panes.get(name); return !!entry && !entry.dead && entry.ui.down(state, pos, cx); },
    /** Whether a selection gesture is running (the panel then routes window mouse moves and the release here). */
    dragging(name) { return !!panes.get(name)?.ui.dragging; },
    /** Pointer move during the gesture. `pos`: `{ x, y, pressed }`. */
    pointerMove(name, state, pos, cx) { return !!panes.get(name)?.ui.move(state, pos, cx); },
    /** Release: the gesture ends. */
    pointerUp(name) { panes.get(name)?.ui.up(); },
    hasSelection(name) { return !!panes.get(name)?.ui.hasSelection; },
    /** Copy the selected text to the clipboard. Returns whether there was a selection. */
    copySelection(name, cx) { return !!panes.get(name)?.ui.copy(cx); },
    clearSelection(name) { panes.get(name)?.ui.clear(); },
    /**
     * The find bar's callbacks for a tree pane (pass them to `createSearchBar`), or null when the pane has no tree.
     * `hooks`: `{ state(s), closed(cx) }`: `s` is `{ query, count, current, pending, error }` for `bar.render(s, theme)`.
     */
    findActions(name, hooks) { const entry = panes.get(name); return entry && !entry.dead ? entry.ui.findActions(hooks) : null; },
    /** The tree view of a pane, for operations (scroll to, search) and the benchmark. */
    view(name) { return panes.get(name)?.view; },
    /** What the first frame waits for: the tree is ready, Pi's exact heights are still on their way, the stream died. */
    status(name) { const entry = panes.get(name); return entry ? { ready: entry.view.model.ready, awaitingPi: !!entry.view.awaitingPi, dead: !!entry.dead } : null; },
    /** An image's bitmap arrived: the panes that show it re-height the item (a line before, the image's rows now). */
    imageChanged(imageId) { for (const entry of panes.values()) if (!entry.dead) { entry.contentVersion++; entry.view.layout.imageChanged(imageId); entry.notify?.(); } },
    close() {
      for (const entry of panes.values()) {
        entry.livePages?.hide(true);
        entry.client.close();
      }
      panes.clear();
      for (const pages of retiredLivePages) pages.hide(true);
      retiredLivePages.clear();
    },
    setVisibleLivePanes(names) { visibleLivePanes = names; },
    tickLivePages(shown) {
      let redraw = false;
      for (const pages of retiredLivePages) redraw = pages.hide(true) || redraw;
      retiredLivePages.clear();
      for (const [name, entry] of panes) {
        const pages = entry.livePages;
        if (!pages) continue;
        const eligible = entry.liveEnabled && !entry.dead && !entry.client.closed;
        const update = shown && visibleLivePanes.has(name) && eligible;
        const { view, handle, lineHeight } = entry;
        const changed = update ? pages.update(handle.offset().y, handle.viewport_size().height, (id, reply) => {
          if (!view.inBuffer(id) || entry.rich?.get(id) !== reply) return null;
          const index = view.model.indexOf(id);
          if (index < 0) return null;
          return { top: view.layout.prefix(index) * lineHeight, streaming: !!view.model.items[index]?.m?.replyStreaming };
        }, (id, adjustment) => {
          if (!view.following && !entry.wheelPending && id === view.anchorId) {
            entry.anchorPixel = (entry.anchorPixel ?? 0) + adjustment;
            entry.liveAnchorPending = true;
          }
        }) : pages.hide(!eligible);
        if (!changed) continue;
        entry.contentVersion++;
        redraw = true;
      }
      return redraw;
    },

    /**
     * The panel's list for pane `name`, or null when its tree is not available (the caller draws its old list).
     * @param {string} name @param {{ width: number, height: number, handle: any }} state
     * @param {{ theme: any, lineHeight: number, font: string, fontSize: number, gutter: number, notify: () => void, ansiRow?: (line: string) => any }} ctx
     */
    list(name, state, ctx) {
      const entry = revive(name) ?? ensure(name, ctx.notify);
      if (!entry || entry.dead || !entry.view.model.ready || !state.handle) return null;
      entry.notify = ctx.notify;
      entry.handle = state.handle;
      entry.lineHeight = ctx.lineHeight;
      entry.dirty = false;
      const { view } = entry;
      // The fixed-cell path owns Find's match geometry; restore native bodies when Find closes.
      const wantsMarkdown = ctx.preferences?.advancedRendering && entry.client.supportsReplyMarkdown && name !== "activity" && !entry.ui.find.open;
      if (wantsMarkdown && supportsRichMarkdown === undefined) {
        const probe = TextView?.markdown?.("stereo-markdown-capability", "");
        supportsRichMarkdown = typeof probe?.static_code === "function" && typeof probe?.raw_html === "function";
      }
      const browser = deps.liveBrowser?.();
      const liveEnabled = !!(wantsMarkdown && supportsRichMarkdown && entry.client.supportsReplyLivePages && browser);
      if (liveEnabled !== !!entry.liveEnabled) entry.contentVersion++;
      entry.liveEnabled = liveEnabled;
      if (wantsMarkdown && supportsRichMarkdown) {
        const richChange = () => { entry.contentVersion++; entry.dirty = true; entry.notify?.(); };
        entry.rich ??= new RichReplies(view, richChange, entry.client.supportsReplyLivePages);
        if (entry.liveEnabled) entry.livePages ??= new ReplyLivePages(entry.client, browser, richChange);
        if (entry.client.supportsReplyDiagrams && ctx.stageDiagram) entry.diagrams ??= new ReplyDiagrams(entry.client, richChange);
      } else if (entry.rich) {
        entry.rich.reset();
        entry.rich = undefined;
        entry.diagrams?.clear();
        entry.diagrams = undefined;
      }
      view.layout.setPresentation(ctx.preferences ?? {}, name);
      const lineHeight = ctx.lineHeight;
      // GPUI owns the scroll offset; the view follows it (rows from the handle), then plans around it.
      view.setViewport(Math.max(1, Math.floor(state.height / lineHeight)));
      if (state.width > 0) {
        // The TUI reserves one whole terminal cell for a turn stripe, even before the first turn.
        const stripeCells = ctx.preferences?.turns && ctx.preferences?.turnStripe && ctx.preferences.turnStripe !== "off" ? 1 : 0;
        const cols = Math.max(10, state.width - 2 - stripeCells);
        view.setCols(cols);
        if (cols !== entry.savedCols) { entry.savedCols = cols; try { globalThis.localStorage?.setItem(`stereo-tree-cols-${name}`, String(cols)); } catch { /* no storage */ } }
      }
      if (entry.jump) {
        // Go to: the item's top row, then GPUI follows (the view stops reading the handle for two frames).
        const index = view.model.indexOf(entry.jump);
        entry.jump = null;
        if (index >= 0) { view.toItemId(view.model.items[index].id); entry.anchorPixel = 0; state.handle.scroll_to_item?.(index); entry.bottomRequests = 2; }
      }
      const stripeWidth = ctx.preferences?.turns && ctx.preferences?.turnStripe && ctx.preferences.turnStripe !== "off" ? ctx.cellWidth ?? 8 : 0;
      entry.ui.metrics = { lineHeight, cellWidth: ctx.cellWidth ?? 8, textLeft: ctx.gutter + stripeWidth, visibleGeometry: entry.visibleGeometry };
      // The cell's real shape decides how many rows an image's drawn box takes (not an assumed 1:2).
      if (ctx.cellWidth > 0) view.layout.setCellRatio(ctx.cellWidth / lineHeight);
      // Find: one 4 ms slice per render while a pass runs; a hit to show brings its item on screen (a tall item shows its top).
      const found = entry.ui.frame();
      if (found) {
        const fits = view.layout.heights[found.index] <= view.viewport;
        view.toItem(found.index);
        entry.anchorPixel = 0;
        state.handle.scroll_to_item?.(found.index, fits ? "center" : "top");
        entry.bottomRequests = 2;
      }
      const placed = state.handle.content_size().height > 0;
      const preserveAnchor = placed && entry.settled && !view.following && !entry.wheelPending && !entry.bottomRequests &&
        (entry.version !== view.layout.version || entry.liveAnchorPending) && typeof state.handle.scroll_to_offset === "function";
      if (entry.bottomRequests > 0) entry.bottomRequests--;
      else if (placed && entry.settled && !entry.wheelPending && !preserveAnchor) {
        // While following, only a move UP of the offset is the user's scroll: after the content grew, GPUI's offset lags
        // behind the new bottom for a frame or two, and reading that lag as "scrolled away" would stop the follow.
        const offsetRow = Math.round(state.handle.offset().y / lineHeight);
        if (offsetRow !== entry.lastOffsetRow && !(view.following && offsetRow >= (entry.lastOffsetRow ?? 0))) {
          view.scrollTo(offsetRow);
          entry.anchorPixel = state.handle.offset().y - view.top * lineHeight;
          state.following = view.following;
        }
        entry.lastOffsetRow = offsetRow;
      }
      if (placed) entry.settled = true;
      const frame = view.frame(entry.rich ? () => entry.rich.sync(view.model.epoch) : undefined);
      if (entry.diagrams && ctx.stageDiagram && ctx.schedule) {
        if (entry.diagramEpoch !== view.model.epoch) {
          entry.diagramEpoch = view.model.epoch;
          entry.diagrams.clear();
        }
        // Visible replies go first. A small adjacent band warms one screen edge
        // without launching work for the whole data buffer.
        const first = view.layout.locate(view.top).index;
        const last = view.layout.locate(view.top + view.viewport + DIAGRAM_OVERSCAN).index;
        const before = view.layout.locate(Math.max(0, view.top - DIAGRAM_OVERSCAN)).index;
        const jobs = [];
        for (const [from, to] of [[first, last], [before, first - 1]]) {
          for (let i = from; i <= to; i++) {
            const id = view.model.items[i]?.id;
            const source = id ? entry.rich.get(id) : undefined;
            for (const block of source?.diagramBlocks ?? []) jobs.push({ id, block });
          }
        }
        entry.diagrams.sync(jobs, replyWidth(view.layout, ctx), ctx.theme, ctx.schedule, ctx.stageDiagram);
      }
      for (const id of entry.ui.spans.items.keys()) if (!view.inBuffer(id)) entry.ui.spans.items.delete(id);
      // Heights settle and bodies arrive over several frames: the mod's tick asks for the next render (wantsRender).
      // The host's list takes one size per item (up to 1,000,000) as a Float64Array; the same array is handed over again
      // with the changed heights written in place, so nothing is copied across the bridge.
      const layout = view.layout;
      if (entry.version !== layout.version && layout.touched && entry.sizes.length === layout.count) {
        for (const i of layout.touched) entry.sizes[i] = layout.heights[i] * lineHeight; // measuring changes a few heights per frame
        layout.touched.clear();
        entry.version = layout.version;
      } else if (entry.version !== layout.version || entry.sizes.length !== layout.count) {
        layout.touched = new Set();
        const sizes = new Float64Array(layout.count);
        for (let i = 0; i < layout.count; i++) sizes[i] = layout.heights[i] * lineHeight;
        entry.sizes = sizes;
        entry.version = layout.version;
      }
      if (placed && entry.settled && !view.following && !entry.wheelPending && !entry.bottomRequests &&
          typeof state.handle.scroll_to_offset === "function" && (preserveAnchor || layout.version !== entry.anchorVersion)) {
        const offset = Math.max(0, view.top * lineHeight + (entry.anchorPixel ?? 0));
        state.handle.scroll_to_offset(offset);
        entry.lastOffsetRow = Math.round(offset / lineHeight);
      }
      entry.anchorVersion = layout.version;
      entry.liveAnchorPending = false;
      if (view.following && !entry.wheelPending && (entry.latestPending || frame.total !== entry.lastTotal || !entry.settled)) {
        // Native scroll_to_bottom aligns the last item, not the end of one taller than the viewport.
        // The list clamps this requested content-end offset to its actual maximum at prepaint.
        if (typeof state.handle.scroll_to_offset === "function") state.handle.scroll_to_offset(frame.total * lineHeight);
        else state.handle.scroll_to_bottom?.();
        entry.latestPending = false;
        entry.bottomRequests = 2;
      }
      entry.lastTotal = frame.total;
      entry.frame = frame;
      const items = view.model.items;
      const ansiStyle = AnsiRows?.inspect ? {
        foreground: ctx.theme.foreground, inverseBackground: ctx.theme.surface,
        palette: Array.from({ length: 16 }, (_, i) => ctx.theme[`ansi${i}`] ?? ctx.theme.foreground),
        fontFamily: ctx.font, fontSize: ctx.fontSize, lineHeight,
      } : undefined;
      const signature = treeRenderSignature(entry, ctx, hoveredTurn);
      if (entry.contentSignature !== signature) { entry.contentSignature = signature; entry.contentKey = (entry.contentKey ?? 0) + 1; }
      const itemSignature = treeRenderSignature(entry, ctx, hoveredTurn, true);
      if (entry.itemSignature !== itemSignature) { entry.itemSignature = itemSignature; entry.itemContentKey = (entry.itemContentKey ?? 0) + 1; }
      return v_virtual_list(`stereo-tree-${name}`, layout.count, entry.sizes, index => items[index]?.id ?? String(index),
        range => {
          const out = [];
          const geometry = Array.isArray(range.geometry) ? range.geometry : null;
          if (geometry && !entry.itemCacheActive) {
            entry.visibleGeometry = new Map(geometry.map((bounds, n) => [range.start + n, bounds]));
            entry.ui.metrics.visibleGeometry = entry.visibleGeometry;
          }
          for (let i = range.start; i < range.end; i++) out.push(renderItem(entry, i, ctx, geometry?.[i - range.start], ansiStyle));
          return out;
        }, {
          content_key: `${entry.generation}:${entry.contentKey}`,
          item_cache: range => {
            entry.itemCacheActive = true;
            const geometry = Array.isArray(range.geometry) ? range.geometry : null;
            if (geometry) {
              entry.visibleGeometry = new Map(geometry.map((bounds, n) => [range.start + n, bounds]));
              entry.ui.metrics.visibleGeometry = entry.visibleGeometry;
            }
            const keys = [];
            for (let index = range.start; index < range.end; index++) {
              const bounds = geometry?.[index - range.start];
              const win = treeItemWindow(layout.heights[index], view.viewport, bounds, lineHeight);
              const showFooter = !Number.isFinite(bounds?.offset) || bounds.offset + layout.heights[index] * lineHeight > lineHeight;
              keys.push(treeItemCacheKey(entry.generation, entry.itemContentKey, index, items[index], win, ctx.preferences, hoveredTurn, showFooter));
            }
            return keys;
          },
        })
        .h(state.height).track_scroll(state.handle);
    },
  };
}
