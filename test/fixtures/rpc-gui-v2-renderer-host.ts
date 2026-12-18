import { readFileSync } from "node:fs";

export const defaultTypography = JSON.parse(readFileSync(new URL("./herdr-typography.json", import.meta.url), "utf8")).snapshot;
let appliedTypography = defaultTypography;
export function setHostTypography(next = defaultTypography) { appliedTypography = next; }

type Handler = (...args: unknown[]) => unknown;
type Child = Element | string;

let nativeSummaryFit = false;
let textViewTypography = true;
let scrollChange = false;
let userScroll = false;
let cancelPendingScroll = false;
export function setUserScroll(supported: boolean, cancelSupported = supported) {
  userScroll = supported;
  cancelPendingScroll = cancelSupported;
}
let nativeTextViewMaxLines = false;
let oldTextViewBridge = false;
export function setTextViewTypography(supported: boolean) { textViewTypography = supported; }
export function setScrollChange(supported: boolean, nestedReveal = supported) {
  scrollChange = supported;
  base.supports_nested_scroll_reveal = nestedReveal;
}
export function setOldTextViewBridge(old: boolean) { oldTextViewBridge = old; }
export function setNativeTextViewMaxLines(supported: boolean) { nativeTextViewMaxLines = supported; }

export function setNativeSummaryFit(supported: boolean) {
  nativeSummaryFit = supported;
}

// A recorder for the native builder boundary. It retains layout, paint, text and
// interactive nodes, but does not estimate native font shaping or rasterization.
export class Element {
  readonly nodes: Child[] = [];
  readonly styles = new Map<string, unknown[]>();
  readonly handlers = new Map<string, Handler>();

  readonly kind: string;
  readonly args: unknown[];
  constructor(kind: string, args: unknown[] = []) {
    this.kind = kind;
    this.args = args;
    return new Proxy(this, {
      has(node, property) {
        if (property === "max_lines") return nativeTextViewMaxLines && !oldTextViewBridge;
        if (property === "focus_ring_color") return !oldTextViewBridge;
        if (property === "scrollable") return true;
        return (nativeSummaryFit && property === "text_ellipsis_fit") || Reflect.has(node, property);
      },
      get(node, property, receiver) {
        if (typeof property !== "string" || property in node) return Reflect.get(node, property, receiver);
        if (property === "then" || property === "toJSON" || (property === "on_scroll_change" && !scrollChange) ||
            (property === "on_user_scroll" && !userScroll)) return undefined;
        if (!textViewTypography && node.kind.startsWith("TextView.") && property === "typography") return undefined;
        if (node.kind.startsWith("TextView.") && oldTextViewBridge && ["focus_ring_color", "max_lines"].includes(property)) {
          return () => { throw new Error(`unknown element method ${property}`); };
        }
        if (property === "max_lines" && (!nativeTextViewMaxLines || oldTextViewBridge)) return undefined;
        return (...args: unknown[]) => {
          const last = args.at(-1);
          if (property.startsWith("on_") && typeof last === "function") {
            node.handlers.set(property, last as Handler);
          } else if (["hover", "focus", "focus_visible", "active"].includes(property) && typeof last === "function") {
            const style = new Element("style");
            last(style);
            node.styles.set(property, [Object.fromEntries(style.styles)]);
          } else if (property === "track_focus" || property === "track_scroll") {
            node.styles.set(property, []);
          } else {
            node.styles.set(property, args);
          }
          return receiver;
        };
      },
    });
  }

  child(value: Child) {
    if (!(value instanceof Element) && typeof value !== "string") {
      throw new Error(`${this.kind} received an invalid child: ${String(value)}`);
    }
    this.nodes.push(value);
    return this;
  }

  children(values: Child[]) {
    for (const value of values) this.child(value);
    return this;
  }

  when(condition: unknown, apply: (node: Element) => Element) {
    return condition ? apply(this) : this;
  }

  get identifier() {
    return this.styles.get("id")?.[0] ?? (this.kind === "Button" ? this.args[0] : undefined);
  }

  *walk(): IterableIterator<Element> {
    yield this;
    for (const child of this.nodes) if (child instanceof Element) yield* child.walk();
  }

  byId(id: string) {
    const node = [...this.walk()].find(element => element.identifier === id);
    if (!node) throw new Error(`GPUI did not render ${id}`);
    return node;
  }

  fire(event: string, ...args: unknown[]) {
    const handler = this.handlers.get(event);
    if (!handler) throw new Error(`${this.identifier ?? this.kind} did not register ${event}`);
    return handler(...args);
  }

  snapshot() {
    return this.snapshotLines("").join("\n");
  }

  private snapshotLines(indent: string): string[] {
    // Native measurement probes are not visible content. Keep zero-opacity
    // icons because hover-revealed actions deliberately render them that way.
    if (this.styles.get("opacity")?.[0] === 0 && this.kind !== "svg") return [];
    const id = this.styles.get("id")?.[0];
    const ownText = this.nodes.filter((node): node is string => typeof node === "string" && node.length > 0);
    // Keep anonymous spacing wrappers, particularly the Activity tool body
    // whose start/end insets and separation from its heading are visual contracts.
    const spacing = ["w", "pl", "pr", "px", "pt", "pb", "mr"].filter(style => this.styles.has(style));
    const box = spacing.length >= 2 || (this.styles.has("w") && this.nodes.some(node =>
      node instanceof Element && node.styles.get("id")?.[0] === "rpc-preview-history-viewport"));
    const visible = box || this.args.length > 0 || ownText.length > 0 || (id && !isMeasurementId(String(id)))
      || ["bg", "tooltip", "shadow"].some(style => this.styles.has(style));
    const childIndent = visible ? indent + "  " : indent;
    const body = this.nodes.flatMap(node => node instanceof Element ? node.snapshotLines(childIndent) : []);
    if (!visible) return body;
    // Native row clipping changes layout cost, not the visual contract.
    const args = this.args.map((arg, index) => {
      if (this.kind === "AnsiRows" && index === 1) {
        const { clipRows: _, ...appearance } = arg as Record<string, unknown>;
        // A2 uses role in preference to the compatibility font fields.
        if (appearance.role) {
          const { fontFamily: _family, fontSize: _size, lineHeight: _line, ...roleAppearance } = appearance;
          return format(roleAppearance);
        }
        return format(appearance);
      }
      return format(arg);
    });
    const styles = [...this.styles]
      .filter(([key]) => snapshotStyles.has(key))
      .map(([key, values]) => values.length ? `${key}=${values.map(format).join(",")}` : key);
    if (this.handlers.has("on_click")) styles.push("on_click");
    return [indent + [this.kind, ...args, ...styles, ...ownText.map(format)].join(" "), ...body];
  }
}

// Track renderer decisions instead of every default on its intermediary flex
// wrappers. Native screenshots cover the resulting geometry and font metrics.
const snapshotStyles = new Set([
  "id", "accessibility_label", "tooltip", "bg", "text_color", "border_color", "shadow", "rounded", "rounded_full",
  "font_family", "font_weight", "font_semibold", "font_bold", "italic", "text_size", "line_height", "tabular_numbers", "typography",
  "w", "h", "size", "max_w", "gap", "px", "py", "pl", "pr", "pt", "pb", "ml", "mr", "mt", "mb", "left", "right", "top",
  "opacity", "active", "hover", "focus", "focus_visible", "tab_stop", "disabled", "overflow_x_scroll", "overflow_y_scroll",
  "selectable", "scrollable", "line_clamp", "truncate",
]);

const isMeasurementId = (id: string) => /(?:^rpc-row-size-|\/measure$|\/source-size$)/.test(id);

function format(value: unknown) {
  return JSON.stringify(value, (_key, item) => typeof item === "number" && Number.isFinite(item)
    ? Number(item.toFixed(3)) : item) ?? "undefined";
}

const element = (kind: string) => (...args: unknown[]) => new Element(kind, args);
const div = element("div");
const h_flex = element("h_flex");
const v_flex = element("v_flex");

class PathBuilder {
  private readonly commands: unknown[][] = [];
  move_to(...args: unknown[]) { this.commands.push(["move_to", ...args]); return this; }
  line_to(...args: unknown[]) { this.commands.push(["line_to", ...args]); return this; }
  close() { this.commands.push(["close"]); return this; }
  build() { return this.commands; }
}

export const kit = {
  div,
  image: element("image"),
  svg: element("svg"),
  PathBuilder: { fill: () => new PathBuilder() },
  Background: {
    linear_gradient: (...args: unknown[]) => ({ linear_gradient: args }),
    stop: (color: string, at: number) => ({ color, at }),
  },
};

let rendering = false;

export function renderInHost<T>(render: () => T): T {
  rendering = true;
  try { return render(); } finally { rendering = false; }
}

function scrollHandle() {
  return {
    offset: () => ({ x: 0, y: 0 }),
    viewport_size: () => ({ width: 0, height: 0 }),
    content_size: () => ({ width: 0, height: 0 }),
    scroll_to_offset: () => {},
    scroll_to_item: () => {},
    scroll_to_bottom: () => {},
    ...(cancelPendingScroll ? { cancel_pending_scroll: () => {} } : {}),
    release: () => {},
  };
}

class Popover extends Element {
  private isOpen = false;

  constructor(id: string) { super("Popover", [id]); }
  open(value: boolean) { this.isOpen = value; return this; }
  trigger(value: Element) { return this.child(value); }
  content(value: Element) { if (this.isOpen) this.child(value); return this; }
}

export const base = {
  supports_nested_scroll_reveal: false,
  h_flex,
  v_flex,
  Button: { new: element("Button") },
  Popover: { new: (id: string) => new Popover(id) },
  Scrollbar: { horizontal: element("Scrollbar.horizontal"), vertical: element("Scrollbar.vertical") },
  ScrollHandle: { new: () => {
    if (rendering) throw new Error("Native scroll handles cannot be created during render");
    const { scroll_to_offset: _offset, scroll_to_bottom: _bottom, ...plain } = scrollHandle();
    return plain;
  } },
  TextView: { html: element("TextView.html"), markdown: element("TextView.markdown") },
  // This fixture represents a host without native block-action support.
  TextViewBlockActionsHandle: undefined,
  AnsiRows(lines: unknown, options: { fontFamily?: string; fontSize?: number; lineHeight?: number }) {
    if (!textViewTypography && (typeof options.fontFamily !== "string" ||
      typeof options.fontSize !== "number" || typeof options.lineHeight !== "number")) {
      throw new Error("The pre-A2 AnsiRows host requires explicit font metrics");
    }
    return new Element("AnsiRows", [lines, options]);
  },
  VirtualListScrollHandle: { new: scrollHandle },
  v_virtual_list(id: string, count: number, _sizes: ArrayLike<number>, _key: (index: number) => string,
    render: (range: { start: number; end: number }) => Element[],
    options?: { item_cache?: (range: { start: number; end: number }) => string[] }) {
    const list = new Element("v_virtual_list", [id]);
    if (options?.item_cache) {
      list.handlers.set("item_cache", (start, end) => options.item_cache!({ start: Number(start), end: Number(end) }));
    }
    return list.children(render({ start: 0, end: count }));
  },
  Input: { new: element("Input") },
  Textarea: { new: element("Textarea") },
  InputState: { new: element("InputState") },
  TextareaState: { new: element("TextareaState") },
};

let appearance: Readonly<Record<string, string>>;
let activityWidth: number;
const pane = "renderer-fixture";

export function setHostTheme(theme: typeof appearance, width: number) {
  appearance = theme;
  activityWidth = width;
}

let rpcMountHost: { version?: number; checking?: boolean; machine?: string } = {};
export const rpcMountCommands: { name: string; args: unknown }[] = [];

export function setRpcMountHost(options: typeof rpcMountHost = {}) {
  rpcMountHost = options;
  rpcMountCommands.length = 0;
}

let appTerminals: { address: string; state: string }[] = [];
export function setAppTerminals(value: typeof appTerminals = []) { appTerminals = value; }

export const host = {
  panes: () => [],
  terminals: () => appTerminals,
  props: () => ({ view: "gui-v2", pane, rpcSocket: "/tmp/pi-rpc-preview-ABCDEF/s", rpcViewResults: rpcMountHost.version, rpcMachine: rpcMountHost.machine }),
  checking: () => rpcMountHost.checking === true,
  run: (name: string, args: unknown) => { rpcMountCommands.push({ name, args }); },
  theme: () => appearance,
  typography: () => appliedTypography,
  settings: () => ({ zoom: 1, ui_font_family: "Segoe UI", ui_font_size: 14, font_family: "CaskaydiaCove Nerd Font", font_size: 12 }),
  layoutOptions: () => ({ stereo_divider: "shadow" }),
  shared: () => JSON.stringify({ open: true, lastActivityWidth: activityWidth }),
  setShared: () => {},
  focused: () => ({ pane }),
  appHome: () => { throw new Error("This test uses a cached image and must not read the app home"); },
  exec: () => { throw new Error("The renderer fixture must not run a command"); },
  openOverlay: () => {},
  closeOverlay: () => {},
  window: () => (globalThis as { window?: unknown }).window,
};

export const windowHost = {
  mouse_position: () => ({ x: -1, y: -1 }),
  paint_path: (_path: unknown, background: unknown) => element("paint_path")(background),
};

export function viewContext() {
  return {
    notify: () => {},
    bind_keys: () => {},
    focus_handle: () => ({ focus: () => {}, is_focused: () => false, release: () => {} }),
    // Composer, browser and timers use native scheduling. This suite renders
    // committed history synchronously and drives its disclosure callbacks.
    spawn: () => {},
    timer: { after: () => {} },
    stop_propagation: () => {},
  };
}
