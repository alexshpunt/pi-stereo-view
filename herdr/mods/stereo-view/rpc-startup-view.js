import * as gpui from "gpui-kit";
import { APP_SCROLLBAR_GUTTER } from "./scrollbar-gutter.js";
import * as base from "gpui-base";
import { Button, h_flex, v_flex, ScrollHandle, Input, InputState } from "gpui-base";
import { startupData, initialStartupDetails, initialStartupOpen, nextStartupRow, visibleStartupTabs } from "./rpc-startup-model.js";

const { div, image } = gpui;

const SPACE = 8;
const SECTION = 20;
const CONTROL_HEIGHT = 28;
const RADIUS = 6;
const MAX_SCOPE_ITEMS = 16;
const SCOPE_CHIP_GAP = 4;
const LOGO_SIZE = 56;
const QUIET_MAX_WIDTH = 360;
const QUIET_TOP = 40;
const QUIET_LOGO_OPACITY = 0.35;
const QUIET_ACTIVE_LOGO_OPACITY = 0.9;
const TAB_FADE_WIDTH = 28; // Match the approved D3 overflow mask.
const TAB_FADE_END_ANGLE = 90;
const TAB_FADE_START_ANGLE = 270;
const TAB_END_SLOP = 1;
const tabZoom = () => typeof settings === "function" ? settings().zoom || 1 : 1;
// Older hosts can render the tabs without the optional gradient-path API.
const RECT_SHAPE = gpui.PathBuilder?.fill && gpui.Background?.linear_gradient
  ? gpui.PathBuilder.fill().move_to(0, 0).line_to("100%", 0)
    .line_to("100%", "100%").line_to(0, "100%").close().build()
  : undefined;
const LIST_MAX_HEIGHT = 340;
const PAGE_ROWS = 8;
const TABS = ["Context", "Skills", "Prompts", "Extensions", "What's New", "Updates"];
const PREFIX = "stereo-view.startup.v1:";

export class RpcStartupView {
  constructor(cx, pane, wake, requestCatalogue, requestContext, beforeTabChange) {
    this.cx = cx;
    this.pane = pane;
    this.wake = wake;
    this.requestCatalogue = requestCatalogue;
    this.requestContext = requestContext;
    this.beforeTabChange = beforeTabChange;
    this.entryFocus = cx.focus_handle();
    this.retryFocus = cx.focus_handle();
    this.listFocus = cx.focus_handle();
    this.selectedRow = 0;
    this.tabFocus = TABS.map(() => cx.focus_handle());
    this.tabScroll = ScrollHandle.new();
    this.tabFadeStart = false;
    this.tabFadeEnd = false;
    this.tabWidths = new Map();
    this.listScroll = ScrollHandle.new();
    this.filters = TABS.map(name => InputState.new({ placeholder: `Filter ${name.toLowerCase()}` }));
    for (const filter of this.filters) filter.on("change", () => { this.selectedRow = 0; this.revision++; this.wake(); });
    this.revision = 0;
  }

  sync(sessionId, projection, model, storage) {
    const data = startupData(projection, sessionId);
    if (this.sessionId !== sessionId) {
      this.sessionId = sessionId;
      this.catalogue = undefined;
      this.context = undefined;
      this.contextToken = {};
      this.catalogueToken = {};
      this.revision++;
      this.key = this.pane && sessionId ? PREFIX + JSON.stringify([this.pane, sessionId]) : undefined;
      let saved;
      try { saved = this.key ? storage.getItem(this.key) : null; } catch { /* Storage is optional. */ }
      this.saved = saved === "open" || saved === "closed";
      this.open = saved === "open" ? true : saved === "closed" ? false : initialStartupOpen(data);
      this.touched = this.saved;
      this.details = initialStartupDetails(data);
      this.detailsTouched = false;
      this.tab = -1;
      for (const filter of this.filters) if (filter.value()) filter.set_value("");
    }
    if (!this.touched && this.open !== initialStartupOpen(data)) { this.open = initialStartupOpen(data); this.revision++; }
    if (!this.detailsTouched && this.details !== initialStartupDetails(data)) { this.details = initialStartupDetails(data); this.revision++; }
    if (this.tab === 3 && !data?.configured) { this.tab = -1; this.revision++; }
    const signature = JSON.stringify([data, model]);
    if (this.signature !== signature) { this.signature = signature; this.data = data; this.model = model; this.revision++; }
    if (this.open && this.details) this.loadCatalogue();
  }

  loadCatalogue() {
    if (!this.data || this.catalogue || !this.sessionId) return;
    const token = this.catalogueToken;
    const session = this.sessionId;
    this.catalogue = { pending: true };
    this.revision++; this.wake();
    Promise.resolve().then(() => this.requestCatalogue(session)).then(result => {
      if (this.catalogueToken !== token || this.sessionId !== session) return;
      const valid = typeof result?.complete === "boolean" && Array.isArray(result.entries) && result.entries.every(item =>
        item && typeof item.name === "string" && ["skill", "prompt"].includes(item.source) &&
        (item.description === undefined || typeof item.description === "string"));
      this.catalogue = valid ? result : { error: result?.error || "Catalogue unavailable." };
      this.revision++; this.wake();
      this.cx.timer.after(0, () => { this.revision++; this.wake(); });
    }, () => {
      if (this.catalogueToken !== token) return;
      this.catalogue = { error: "Could not load slash commands." };
      this.revision++; this.wake();
    });
  }

  loadContext() {
    if (!this.sessionId || this.context) return;
    const token = this.contextToken = {};
    const session = this.sessionId;
    this.context = { pending: true };
    this.revision++; this.wake();
    Promise.resolve().then(() => this.requestContext(session)).then(result => {
      if (this.contextToken !== token || this.sessionId !== session) return;
      const valid = result?.available === true && typeof result.complete === "boolean" && Array.isArray(result.entries) &&
        result.entries.every(item => item && typeof item.name === "string" && Number.isSafeInteger(item.bytes) && item.bytes >= 0);
      this.context = valid ? { complete: result.complete, entries: result.entries.map(item =>
        ({ name: item.name, source: "context", description: `${item.bytes} bytes` })) } :
        { error: result?.error || "Context files unavailable. Retry when the session is idle." };
      this.revision++; this.wake();
    }, () => {
      if (this.contextToken !== token || this.sessionId !== session) return;
      this.context = { error: "Could not load context files." };
      this.revision++; this.wake();
    });
  }

  setTab(index) {
    this.beforeTabChange?.();
    this.tab = this.tab === index ? -1 : index;
    this.selectedRow = 0;
    if (this.tab >= 0) this.listScroll.scroll_to_item(0);
    if (this.tab === 0) { this.context = undefined; this.loadContext(); }
    if (this.tab === 1 || this.tab === 2) this.loadCatalogue();
    this.revision++; this.wake();
  }

  revealTab(index, visibleTabs, labels, padded) {
    const position = visibleTabs.indexOf(index);
    if (position < 0) return;
    const widths = visibleTabs.map((tab, i) => {
      const measured = this.tabWidths.get(tab);
      return measured?.label === labels[i] && measured.zoom === tabZoom() ? measured.width : undefined;
    });
    const viewport = this.tabScroll.viewport_size().width;
    if (!padded || !viewport || widths.some(width => !(width > 0))) {
      this.tabScroll.scroll_to_item(position);
      return;
    }
    const offset = this.tabScroll.offset();
    const extent = Math.max(0, this.tabScroll.content_size().width - viewport);
    const start = widths.slice(0, position).reduce((sum, width) => sum + width, 0);
    const end = start + widths[position];
    const left = position === 0 ? 0 : TAB_FADE_WIDTH;
    const right = position === visibleTabs.length - 1 ? 0 : TAB_FADE_WIDTH;
    let target = offset.x;
    if (start - left < target) target = start - left;
    else if (end + right > target + viewport) target = end + right - viewport;
    target = Math.max(0, Math.min(extent, target));
    if (Math.abs(target - offset.x) > TAB_END_SLOP) this.tabScroll.set_offset({ x: target, y: offset.y });
  }

  setOpen(open, storage) {
    this.open = open;
    this.entryHovered = false;
    this.touched = true;
    if (open && this.details) this.loadCatalogue();
    try { if (this.key) storage.setItem(this.key, open ? "open" : "closed"); } catch { /* Keep this instance's state. */ }
    this.revision++;
    this.wake();
    if (!open) this.cx.timer.after(0, () => { if (!this.closed) this.entryFocus.focus(); });
  }

  close() {
    this.closed = true;
    this.catalogueToken = {};
    this.contextToken = {};
    this.entryFocus.release();
    this.retryFocus.release();
    this.listFocus.release();
    for (const handle of this.tabFocus) handle.release();
    this.tabScroll.release();
    this.listScroll.release();
    for (const filter of this.filters) filter.release();
  }

  render(t, metadataSize, storage, empty) {
    const data = this.data;
    const version = data?.piVersion ? `Pi ${data.piVersion}` : "Pi · version unavailable";
    const logo = (quiet = false) => div().size(LOGO_SIZE).flex_none()
      .when(quiet, el => el.opacity(this.entryHovered || this.entryFocus.is_focused() ? QUIET_ACTIVE_LOGO_OPACITY : QUIET_LOGO_OPACITY))
      .child(image("mods/stereo-view/icons/pi-logo.svg").size(LOGO_SIZE));
    const button = (id, label, action, handle, leading) => {
      const control = Button.new(id).role("button").flex_none().px(SPACE).rounded(RADIUS)
        .when(!!leading, el => el.py(SPACE).child(v_flex().items_center().gap(SPACE).child(leading()).child(label)))
        .when(!leading, el => el.h(CONTROL_HEIGHT).child(label))
        .cursor_pointer().hover(el => el.bg(t.hover)).track_focus(handle).tab_stop(true)
        .accessibility_label(label).on_click(action)
        .when(!!leading, el => el.on_hover(hovered => {
          if (this.entryHovered === hovered) return;
          this.entryHovered = hovered; this.revision++; this.wake();
        }));
      return typeof control.focus_visible === "function" ? control.focus_visible(el => el.border_2().border_color(t.accent))
        : control.focus(el => el.border_2().border_color(t.accent));
    };
    const root = v_flex().w_full().min_w(0).items_center().gap(SECTION);
    if (!this.open) {
      root.child(button("rpc-startup-show", `${version} · Show startup`, () => this.setOpen(true, storage), this.entryFocus, () => logo(true))
        .w_full().max_w(QUIET_MAX_WIDTH).mt(QUIET_TOP));
    } else {
      const head = v_flex().w_full().items_center().gap(SPACE)
        .child(logo()).child(div().child(version))
        .child(div().text_size(metadataSize).text_color(t.muted).child("Pi can explain its features and look up its documentation."));
      if (this.details) {
        const model = this.model;
        const current = typeof model === "string" && model ? model : "unavailable";
        head.child(div().text_size(metadataSize).text_color(t.muted).child(`Current model: ${current}`));
        const scope = data?.scope;
        if (!scope?.length) {
          head.child(div().text_size(metadataSize).text_color(t.muted)
            .child(scope ? "Model scope: all available models" : "Model scope unavailable"));
        } else {
          const chips = h_flex().w_full().min_w(0).justify_center().flex_wrap().gap(SCOPE_CHIP_GAP);
          for (const [index, item] of scope.slice(0, MAX_SCOPE_ITEMS).entries()) {
            const label = `${item.provider}/${item.id}${item.thinking ? ` (${item.thinking})` : ""}`;
            chips.child(div().id(`rpc-startup-scope-${index}`).min_w(0).max_w_full().px(SPACE).rounded(RADIUS).bg(t.surface).text_size(metadataSize).text_color(t.muted)
              .truncate().tooltip(label).child(label));
          }
          if (scope.length > MAX_SCOPE_ITEMS) chips.child(div().text_size(metadataSize).text_color(t.muted)
            .child(`and ${scope.length - MAX_SCOPE_ITEMS} more`));
          head.child(chips);
        }
        head.child(div().text_size(metadataSize).text_color(t.muted).child("Keyboard shortcuts unavailable"));
      } else {
        head.child(button("rpc-startup-details", "Show details", () => {
          this.details = true; this.detailsTouched = true; this.loadCatalogue(); this.revision++; this.wake();
          this.cx.timer.after(0, () => { if (!this.closed) this.tabFocus[0].focus(); });
        }, this.retryFocus));
      }
      head.child(button("rpc-startup-hide", "Hide startup", () => this.setOpen(false, storage), this.entryFocus));
      root.child(head);
      if (this.details) {
        // Older hosts cannot reliably reveal a focused tab inside a virtual row.
        // Wrap there so every tab remains visible and keyboard-reachable.
        const canReveal = base.supports_nested_scroll_reveal === true;
        const visibleTabs = visibleStartupTabs(data);
        const labels = visibleTabs.map(index => {
          const source = index === 1 ? "skill" : index === 2 ? "prompt" : undefined;
          const count = source && Array.isArray(this.catalogue?.entries)
            ? this.catalogue.entries.filter(item => item.source === source).length : undefined;
          return index === 3 && data.configured.complete ? `${TABS[index]} · ${data.configured.entries.length} configured` :
            count === undefined ? TABS[index] : `${TABS[index]} ${this.catalogue.complete ? "" : "≥"}${count}`;
        });
        const zoom = tabZoom();
        const tabsFit = this.tabScroll.content_size().width <= this.tabScroll.viewport_size().width;
        const tabs = h_flex().id("rpc-startup-tabs").w_full().min_w(0).role("tab_list")
          .when(canReveal, el => el.overflow_x_scroll().track_scroll(this.tabScroll))
          .when(!canReveal, el => el.flex_wrap().justify_center())
          .when(canReveal && tabsFit, el => el.justify_center())
          .on_size_change(size => {
            const dimensions = `${size.width}:${size.height}`;
            if (this.tabDimensions === dimensions) return;
            this.tabDimensions = dimensions;
            this.cx.timer.after(0, () => {
              if (this.closed) return;
              if (canReveal && this.tab >= 0 && this.tabFocus[this.tab].is_focused()) {
                this.revealTab(this.tab, visibleTabs, labels, observeScroll && typeof this.tabScroll.set_offset === "function");
              }
              this.revision++; this.wake();
            });
          });
        const observeScroll = canReveal && typeof tabs.on_scroll_change === "function" &&
          typeof this.tabScroll.set_offset === "function";
        if (observeScroll) tabs.on_scroll_change(({ offset, content_size, viewport_size }) => {
          const start = offset.x > TAB_END_SLOP;
          const end = content_size.width - viewport_size.width - offset.x > TAB_END_SLOP;
          if (start === this.tabFadeStart && end === this.tabFadeEnd) return;
          this.tabFadeStart = start;
          this.tabFadeEnd = end;
          this.revision++; this.wake();
        });
        const paddedReveal = observeScroll && typeof this.tabScroll.set_offset === "function";
        visibleTabs.forEach((index, position) => {
          const selected = this.tab === index;
          const select = () => this.setTab(index);
          const label = labels[position];
          const tab = button(`rpc-startup-tab-${index}`, label, select, this.tabFocus[index])
            .on_size_change(size => {
              const width = size.width / zoom;
              const old = this.tabWidths.get(index);
              if (old?.width === width && old.label === label && old.zoom === zoom) return;
              this.tabWidths.set(index, { width, label, zoom });
              if (paddedReveal && this.tab >= 0 && this.tabFocus[this.tab].is_focused()) {
                this.cx.timer.after(0, () => {
                  if (!this.closed && this.tab >= 0 && this.tabFocus[this.tab].is_focused()) {
                    this.revealTab(this.tab, visibleTabs, labels, true);
                  }
                });
              }
            })
            .when(selected, el => el.bg(t.selected ?? t.surface))
            .on_key_down((event, cx) => {
              if (event.key !== "left" && event.key !== "right") return;
              const position = visibleTabs.indexOf(index);
              const nextPosition = (position + (event.key === "right" ? 1 : visibleTabs.length - 1)) % visibleTabs.length;
              const next = visibleTabs[nextPosition];
              this.tab = -1; this.setTab(next); this.tabFocus[next].focus();
              if (canReveal) this.revealTab(next, visibleTabs, labels, paddedReveal);
              this.cx.timer.after(0, () => { this.revision++; this.wake(); }); cx.stop_propagation();
            });
          tabs.child(tab);
        });
        const tabViewport = div().relative().w_full().min_w(0).child(tabs);
        if (observeScroll && RECT_SHAPE && typeof window.paint_path === "function") {
          const transparent = `${t.background.slice(0, 7)}00`;
          const fade = angle => window.paint_path(RECT_SHAPE, gpui.Background.linear_gradient(angle, transparent, t.background))
            .absolute().top_0().h_full().w(TAB_FADE_WIDTH);
          if (this.tabFadeStart) tabViewport.child(fade(TAB_FADE_START_ANGLE).left_0());
          if (this.tabFadeEnd) tabViewport.child(fade(TAB_FADE_END_ANGLE).right_0());
        }
        root.child(tabViewport);
        if (this.tab >= 0) {
          const source = this.tab === 0 ? "context" : this.tab === 1 ? "skill" : this.tab === 2 ? "prompt" : this.tab === 3 ? "configured" : undefined;
          const commands = source === "context" ? this.context : source === "configured" && data?.configured
            ? { complete: data.configured.complete, entries: data.configured.entries.map(name => ({ name, source })) }
            : source && this.catalogue;
          if (!commands || commands.pending || commands.error) {
            const state = v_flex().w_full().px(SPACE).py(SPACE).text_size(metadataSize).text_color(t.muted)
              .child(commands?.pending ? `Loading ${source === "context" ? "context" : "slash commands"}…` : commands?.error || `${TABS[this.tab]} unavailable for this Pi session.`);
            if (commands?.error) state.child(button("rpc-startup-retry", "Retry", () => {
              if (source === "context") { this.context = undefined; this.loadContext(); }
              else { this.catalogue = undefined; this.loadCatalogue(); }
            }, this.retryFocus));
            root.child(state);
          } else {
            const all = commands.entries.filter(item => item.source === source);
            const filter = this.filters[this.tab];
            const query = filter.value().trim().toLowerCase();
            const shown = all.filter(item => `${item.name} ${item.description ?? ""}`.toLowerCase().includes(query));
            const panel = v_flex().w_full().gap(SPACE);
            if (source === "configured") panel.child(div().text_size(metadataSize).text_color(t.muted)
              .child(commands.complete ? "Configured packages and extensions" : "Configured packages and extensions · incomplete"));
            const count = source === "configured" ? `${shown.length} of ${all.length} configured` :
              `${shown.length} of ${all.length}${commands.complete ? "" : " · incomplete"}`;
            panel.child(h_flex().w_full().items_center().gap(SPACE)
              .child(Input.new(filter).flex_1().min_w(0).h(CONTROL_HEIGHT).px(SPACE).border_1().border_color(t.input).bg(t.background))
              .when(source !== "context" && (source !== "configured" || commands.complete), el => el.child(div().flex_none().text_size(metadataSize).text_color(t.muted).child(count))));
            const list = v_flex().id("rpc-startup-command-list").w_full().max_h(LIST_MAX_HEIGHT).pr(APP_SCROLLBAR_GUTTER).overflow_y_scrollbar()
              .track_scroll(this.listScroll).track_focus(this.listFocus).tab_stop(true)
              .accessibility_label(source === "context" ? "Context files" : source === "configured" ? "Configured packages and extensions" :
                `Loaded ${source === "skill" ? "skills" : "prompts"}`)
              .focus(el => el.border_2().border_color(t.accent))
              .on_key_down((event, cx) => {
                const next = nextStartupRow(event.key, this.selectedRow, shown.length, PAGE_ROWS);
                if (next === null) return;
                this.selectedRow = next;
                this.listScroll.scroll_to_item(this.selectedRow);
                this.revision++; this.wake(); cx.stop_propagation();
              });
            for (const [index, item] of shown.entries()) list.child(v_flex().w_full().py(SPACE)
              .when(index === this.selectedRow && this.listFocus.is_focused(), el => el.bg(t.selected ?? t.surface))
              .child(item.source === "skill" ? item.name.replace(/^skill:/, "") : item.name)
              .when(!!item.description, el => el.child(div().text_size(metadataSize).text_color(t.muted).child(item.description))));
            if (!shown.length) list.child(div().text_color(t.muted).child(query ? "No matching items." :
              source === "context" ? "Context files unavailable." : source === "configured" && !commands.complete ?
                "Configured entries unavailable." : "No items in this snapshot."));
            panel.child(list); root.child(panel);
          }
        }
      }
      root.on_key_down((event, cx) => {
        if (event.key !== "escape") return;
        this.setOpen(false, storage); cx.stop_propagation();
      });
    }
    if (empty) root.child(div().w_full().text_color(t.muted).child("No messages yet. Type below to start."));
    return root;
  }
}
