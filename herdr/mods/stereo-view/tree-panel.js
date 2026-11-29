// LPT-1943: the GPUI side of the element tree. One TreeClient + TreeView per pane; `list()` returns a virtual list
// whose items are drawn from the local tree: wrapping, heights and scroll position are computed here, so a scroll or
// a resize never waits for Pi. Item kinds: user, md, think, tool, bash (native), rows (Pi's own rendered rows).
import { TreeClient } from "./tree-client.js";
import { skeletonWidth } from "./skeleton.js";
import { TreeView } from "./tree-view.js";
import { imageBox } from "./tree-layout.js";
import { styleMarkdown } from "./md-style.js";
import { TreeInteraction } from "./tree-interact.js";
import { projectedToolHeader } from "./tool-header.js";

/** The box the layout reserved for an image: [width in cells, height in rows], the same numbers its item height came from. */
const imageArgs = (im, layout) => { const box = imageBox(im, layout.cols, layout.cellRatio); return [box.cols, box.rows]; };

/**
 * @param {{ div: any, h_flex: any, v_flex: any, v_virtual_list: any }} gpui
 * @param {{ spawnStream: any, target: (name: string) => ({ socket: string, on?: string } | null), parseAnsi?: (line: string) => any[] }} deps
 */
export function createTreePanels(gpui, deps) {
  const { div, h_flex, v_flex, v_virtual_list } = gpui;
  const COPIED_MS = 1500;
  const ACTION_WIDTH = 24; // Width of an action on its transcript row.
  const ACTION_ICON = 14; // Edge of an action icon.
  /** @type {Map<string, any>} */
  const panes = new Map();

  const RETRIES = 5, RETRY_MS = 1500;
  /** A stream that has died this many times in a row stops supplying the pane: the old pages take over (a Pi without the tree ops never answers). */
  const FALLBACK_AFTER = 2;

  /** A stream that died (Pi was still starting, a restart) is opened again, a few times with growing pauses. */
  function revive(name) {
    const entry = panes.get(name);
    if (!entry?.dead || (entry.retries ?? 0) >= RETRIES || Date.now() - entry.deadAt < RETRY_MS * ((entry.retries ?? 0) + 1)) return entry;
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
    entry = { name, view: null, client: null, sizes: [], version: -1, lastTotal: 0, notify };
    // The text width this pane had last time: Pi sends exact heights right behind the snapshot at that width.
    let savedCols = 0;
    try { savedCols = Number(globalThis.localStorage?.getItem(`stereo-tree-cols-${name}`)) || 0; } catch { /* no storage */ }
    entry.savedCols = savedCols;
    const client = new TreeClient(deps.spawnStream, { ...target, on: target.on ?? target.machine, pane: name, cols: savedCols }, {
      change: change => { entry.retries = 0; entry.view.changed(change); entry.ui.changed(); entry.dirty = true; entry.notify?.(); },
      bodies: () => { entry.ui.changed(); entry.dirty = true; entry.notify?.(); },
      heights: message => { if (entry.view.applyHeights(message)) { entry.dirty = true; entry.notify?.(); } },
      // A stream that ends stays as a dead entry: the old list draws and nothing retries in a loop.
      exit: (code, why) => { entry.dead = true; entry.deadAt = Date.now(); entry.error = `exit ${code ?? "?"}${why ? `: ${why}` : ""}`; entry.notify?.(); },
      error: text => { entry.error = text; },
    });
    entry.client = client;
    entry.view = new TreeView(client, { viewport: 40, cols: savedCols || 100 });
    if (deps.imageReady) entry.view.layout.imageReady = deps.imageReady;
    entry.ui = new TreeInteraction(entry.view);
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
  const ROW_MARGIN = 12;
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
    cx.spawn(async next => {
      const text = itemText(await entry.view.fullBody(item.id));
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
        () => { if (folded) entry.view.expand(item.id).then(() => ctx.notify()); else { entry.view.fold(item.id); ctx.notify(); } }));
    }
    const projected = entry.view.layout.messageChrome(item);
    if (projected ? projected.goTo : ctx.preferences?.turns && ["button", "both"].includes(ctx.preferences.goTo) && entry.name !== "combined") bar.child(iconButton(ctx, item, "goto", "Go to the same point in the other panel", "go-to", false, () => goTo(entry, item, ctx)));
    if (projected ? projected.copy : ctx.preferences?.showCopyButtons) bar.child(iconButton(ctx, item, "copy", copied ? "Copied" : "Copy this item", copied ? "check" : "copy", copied, cx => copyItem(entry, item, cx, ctx)));
    return bar;
  }

  function renderItem(entry, index, ctx) {
    const { view } = entry;
    const model = view.model, layout = view.layout;
    const item = model.items[index];
    const height = layout.heights[index] * ctx.lineHeight;
    const box = v_flex().id(`stereo-tree-${entry.name}-${item.id}`).relative().w_full().h(height).flex_none().overflow_hidden().px(ctx.gutter);
    const body = model.bodies.get(item.id);
    const t = ctx.theme;
    if (item.k === "gap") return box;
    if (item.k === "separator") {
      box.child(lines(["─".repeat(layout.cols)], ctx, t.muted)[0]);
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
      if (jump) {
        const start = plan.prefix.length + 1;
        const button = div().id(`stereo-tree-clock-${item.id}`).cursor_pointer().tooltip("Go to the other pane")
          .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
          .on_click((_event, cx) => { cx.stop_propagation(); goTo(entry, item, ctx); }).child(plan.clock);
        row.child(first.slice(0, start)).child(button).child(first.slice(start + plan.clock.length));
      } else row.child(first || " ");
      box.child(row);
      for (const line of plan.lines.slice(1)) box.child(lines([line], ctx, t.muted)[0]);
      return box;
    }
    const fallback = item.k === "rows" ? layout.fallbackRows.get(item.id) : null;
    if (item.k === "rows" ? !fallback : !body) {
      // The body is still in flight. Build a bounded window of full-height skeleton rows; spacers retain the item's exact height.
      const top = (entry.handle?.offset?.().y ?? 0) / ctx.lineHeight - layout.prefix(index);
      const margin = Math.max(ROW_MARGIN, view.viewport);
      const count = layout.heights[index];
      if (item.k === "user") box.bg(t.raised ?? t.background);
      const from = Math.max(0, Math.min(count, Math.floor(top - margin)));
      const to = Math.max(from, Math.min(count, Math.ceil(top + view.viewport + margin)));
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
    if (item.k === "rows") {
      for (const el of lines(layout.headerRows(item), ctx, t.muted)) box.child(el);
      for (const line of fallback.lines) box.child(ctx.ansiRow ? ctx.ansiRow(line) : div().h(ctx.lineHeight).child(line));
      return box;
    }
    const wrapped = layout.rowsOf(item, body);
    const rows = wrapped.parts;
    const marks = entry.ui.marks(index, item, body, wrapped); // selection and find highlights: { [part]: rows of { c0, c1, kind }[] }
    // Only the rows near the viewport are built; the item keeps its height, the others are spacers. `from`/`to` are rows of
    // this item (the window is the list's visible rows plus a margin, taken from this frame's top).
    const itemTop = layout.prefix(index);
    // The app's live scroll offset when the host asks for these items (it scrolls on its own between our frames);
    // this frame's top otherwise.
    const liveY = entry.handle?.offset?.().y;
    const winTop = Number.isFinite(liveY) ? liveY / ctx.lineHeight : entry.frame?.top ?? view.top;
    // An item whose height is not measured at the current width (a width change moved the window onto it before it was
    // measured) has a stale offset: its window cannot be trusted, so all its rows are built (once; it is measured next frame).
    const stale = !layout.measured[index];
    // The margin is a viewport on each side: the app scrolls the list on its own between two of our frames (a fling moves
    // many rows), and a row outside the built window would show as a blank gap until the next frame.
    const margin = Math.max(ROW_MARGIN, view.viewport);
    const from = stale ? -1e9 : winTop - itemTop - margin, to = stale ? 1e9 : winTop + view.viewport - itemTop + margin;
    const win = at => ({ from, to, at });
    const header = layout.headerRows(item);
    for (const row of header) {
      const clock = item.m?.clock;
      const offset = clock ? row.indexOf(clock) : -1;
      const jump = offset >= 0 && (item.m?.chrome ? item.m.clockAction : ctx.preferences?.turns && entry.name !== "combined" && ["clock", "both"].includes(ctx.preferences.goTo));
      if (!jump) { box.child(lines([row], ctx, t.muted)[0]); continue; }
      const button = div().id(`stereo-tree-clock-${item.id}`).cursor_pointer().tooltip("Go to the other pane")
        .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
        .on_click((_event, cx) => { cx.stop_propagation(); goTo(entry, item, ctx); }).child(clock);
      box.child(h_flex().h(ctx.lineHeight).flex_none().font_family(ctx.font).text_size(ctx.fontSize)
        .line_height(`${ctx.lineHeight}px`).text_color(t.muted).child(row.slice(0, offset)).child(button).child(row.slice(offset + clock.length)));
    }
    const headerSize = header.length;
    if (item.k === "user") {
      box.bg(t.raised ?? t.background);
      box.child(div().h(ctx.lineHeight).flex_none());
      for (const el of lines(rows.t ?? [], ctx, t.foreground, { marks: marks?.t, win: win(headerSize + 1) })) box.child(el);
      box.child(div().h(ctx.lineHeight).flex_none());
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
    } else if (item.k === "think") {
      for (const el of lines(["thinking"], ctx, t.muted, { bold: true })) box.child(el);
      for (const el of lines(rows.t ?? [], ctx, t.muted, { italic: true, marks: marks?.t, win: win(headerSize + 1) })) box.child(el);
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
    if (layout.footer(item) && ctx.svg) box.child(h_flex().h(ctx.lineHeight).flex_none().items_center().justify_end().child(buildBar(entry, item, ctx)));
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
        if (entry.dirty || !entry.view.model.ready || !entry.view.exact || entry.view.busy || entry.jump || entry.ui.busy) return true;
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
      let id = null;
      if (localY !== null && state.handle) {
        const lineHeight = entry.lineHeight ?? 1;
        const row = Math.floor((state.handle.offset().y + localY) / lineHeight);
        const hit = entry.view.layout.locate(Math.max(0, row));
        const item = entry.view.model.items[hit.index];
        if (item && item.k !== "rows") id = item.id;
      }
      if (entry.hover !== id) { entry.hover = id; notify?.(); }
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
    imageChanged(imageId) { for (const entry of panes.values()) if (!entry.dead && entry.view.layout.imageChanged(imageId)) entry.notify?.(); },
    close() { for (const entry of panes.values()) entry.client.close(); panes.clear(); },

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
      view.layout.setPresentation(ctx.preferences ?? {}, name);
      const lineHeight = ctx.lineHeight;
      // GPUI owns the scroll offset; the view follows it (rows from the handle), then plans around it.
      view.setViewport(Math.max(1, Math.floor(state.height / lineHeight)));
      if (state.width > 0) {
        const cols = Math.max(10, state.width - 2);
        view.setCols(cols);
        if (cols !== entry.savedCols) { entry.savedCols = cols; try { globalThis.localStorage?.setItem(`stereo-tree-cols-${name}`, String(cols)); } catch { /* no storage */ } }
      }
      if (entry.jump) {
        // Go to: the item's top row, then GPUI follows (the view stops reading the handle for two frames).
        const index = view.model.indexOf(entry.jump);
        entry.jump = null;
        if (index >= 0) { view.toItemId(view.model.items[index].id); state.handle.scroll_to_item?.(index); entry.bottomRequests = 2; }
      }
      entry.ui.metrics = { lineHeight, cellWidth: ctx.cellWidth ?? 8, textLeft: ctx.gutter };
      // The cell's real shape decides how many rows an image's drawn box takes (not an assumed 1:2).
      if (ctx.cellWidth > 0) view.layout.setCellRatio(ctx.cellWidth / lineHeight);
      // Find: one 4 ms slice per render while a pass runs; a hit to show brings its item on screen (a tall item shows its top).
      const found = entry.ui.frame();
      if (found) {
        const fits = view.layout.heights[found.index] <= view.viewport;
        view.toItem(found.index);
        state.handle.scroll_to_item?.(found.index, fits ? "center" : "top");
        entry.bottomRequests = 2;
      }
      const placed = state.handle.content_size().height > 0;
      if (entry.bottomRequests > 0) entry.bottomRequests--;
      else if (placed && entry.settled) {
        // While following, only a move UP of the offset is the user's scroll: after the content grew, GPUI's offset lags
        // behind the new bottom for a frame or two, and reading that lag as "scrolled away" would stop the follow.
        const offsetRow = Math.round(state.handle.offset().y / lineHeight);
        if (!(view.following && offsetRow >= (entry.lastOffsetRow ?? 0))) view.scrollTo(offsetRow);
        entry.lastOffsetRow = offsetRow;
      }
      if (placed) entry.settled = true;
      const frame = view.frame();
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
      if (view.following && (frame.total !== entry.lastTotal || !entry.settled)) { state.handle.scroll_to_bottom?.(); entry.bottomRequests = 2; }
      entry.lastTotal = frame.total;
      entry.frame = frame;
      const items = view.model.items;
      return v_virtual_list(`stereo-tree-${name}`, layout.count, entry.sizes, index => items[index]?.id ?? String(index),
        range => {
          const out = [];
          for (let i = range.start; i < range.end; i++) out.push(renderItem(entry, i, ctx));
          return out;
        })
        .h(state.height).track_scroll(state.handle);
    },
  };
}
