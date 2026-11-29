import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Color, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { toolHeaderLayout } from "../herdr/mods/stereo-view/tool-header.js";
import type { ToolSummary } from "./content.ts";
import { durationLabel, metricRows, usageLabel, type MetricDisplay } from "./recorded-metrics.ts";

const singleLine = (text: string): string => stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const glyphCache = new Map<string, [string, number][]>();
/** Widths from Pi's terminal renderer travel with the text, so the GUI need not guess grapheme widths. */
function headerGlyphs(text: string): [string, number][] {
  if (!/[^\x20-\x7e]/.test(text)) return [];
  const cached = glyphCache.get(text);
  if (cached) return cached;
  const glyphs = new Map<string, number>();
  for (const { segment } of segmenter.segment(text)) if (/[^\x20-\x7e]/.test(segment)) glyphs.set(segment, visibleWidth(segment));
  const result = [...glyphs];
  if (glyphCache.size >= 512) glyphCache.clear();
  glyphCache.set(text, result);
  return result;
}

/** Prefer the useful argument, falling back to a bounded preview of custom input. */
export function toolDescription(args: unknown): string {
  if (typeof args === "string") return singleLine(args);
  if (!args || typeof args !== "object") return args == null ? "" : String(args);
  const record = args as Record<string, unknown>;
  const values = ["command", "query", "pattern", "url", "path", "file_path", "file", "description", "code"];
  for (const key of values) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return singleLine(value);
  }
  // Streamed args are JSON values; don't stringify a large file body just to label a call.
  return Object.entries(record).slice(0, 3).map(([key, value]) => {
    const preview = typeof value === "string" ? value.slice(0, 160) :
      value === null || typeof value !== "object" ? String(value) : Array.isArray(value) ? "[…]" : "{…}";
    return `${singleLine(key)}: ${singleLine(preview)}`;
  }).join(" ");
}

interface CompactToolOptions {
  alignControl?: boolean;
  metrics?: MetricDisplay;
  clock?(): string;
  gutter?(): number;
  count?(): number;
  expanded?(): boolean;
  toggle?(): void;
  /** Turn color behind the clock. */
  clockBackground?(): Color | undefined;
  /** When it returns an action, clicking the clock runs it instead of toggling the row. */
  clockAction?(): (() => void) | undefined;
}

interface HeaderInputs {
  width: number; name: string; args: unknown; status: ToolSummary["status"]; images: number; count?: number; expanded?: boolean;
  label: string; duration: string; usage: string; background?: Color; theme: Theme; themeColors: unknown; appearance: unknown; colorMode: unknown;
}
const sameInputs = (a: HeaderInputs, b: HeaderInputs): boolean => a.width === b.width && a.name === b.name &&
  a.args === b.args && a.status === b.status && a.images === b.images && a.count === b.count && a.expanded === b.expanded && a.label === b.label && a.duration === b.duration && a.usage === b.usage && a.background === b.background && a.theme === b.theme && a.themeColors === b.themeColors && a.appearance === b.appearance && a.colorMode === b.colorMode;

/** A display-only call or group header; the original renderer owns the body. */
export class CompactTool implements Component {
  // Headers are rebuilt every frame for the whole history. Completed calls keep their
  // argument object, so reuse the row until a displayed input changes.
  private cached?: { inputs: HeaderInputs; lines: string[] };
  /** Columns of the clock in the last row, which a click may open in the other panel. */
  private clockSpan?: { start: number; end: number };
  private clockPressed = false;

  constructor(private readonly summary: () => ToolSummary, private readonly theme: () => Theme,
    private readonly options: CompactToolOptions = {}) {}

  /** Semantic header state for views that draw the same disclosure without terminal glyphs. */
  projection() {
    const summary = this.summary();
    const count = this.options.count?.();
    const name = singleLine(summary.name), description = count ? "" : toolDescription(summary.args);
    const theme = this.theme();
    const styles = { dot: theme.fg(summary.status === "running" ? "warning" : summary.status === "unknown" ? "dim" : summary.status, "●"),
      muted: theme.fg("muted", "x"), dim: theme.fg("dim", "x"), accent: theme.fg("accent", "x") };
    return { name, status: summary.status, images: summary.images ?? 0, count, description, styles,
      glyphs: headerGlyphs(name + " " + description),
      expanded: this.options.toggle ? !!this.options.expanded?.() : undefined, alignControl: !!this.options.alignControl,
      clock: this.options.clock?.() ?? "",
      duration: summary.status !== "running" && this.options.metrics?.durations() ? durationLabel(summary.durationMs) : "",
      usage: summary.status !== "running" && this.options.metrics?.usage() ? usageLabel(summary.usage, summary.inclusive ? "inclusive" : "tool") : "" };
  }
  /** Invoke the same disclosure or clock action as a terminal click. */
  activate(): void { this.options.toggle?.(); }
  activateClock(): void { this.options.clockAction?.()?.(); }

  render(width: number): string[] {
    width = Math.max(0, width - (this.options.gutter?.() ?? 0));
    const { name, args, status, images = 0, durationMs, usage, inclusive } = this.summary();
    const theme = this.theme();
    const colorMode = typeof theme.getColorMode === "function" ? theme.getColorMode() : undefined;
    const inputs: HeaderInputs = { width, name, args, status, images, count: this.options.count?.(),
      expanded: this.options.toggle ? this.options.expanded?.() : undefined, label: this.options.clock?.() ?? "",
      duration: status !== "running" && this.options.metrics?.durations() ? durationLabel(durationMs) : "",
      usage: status !== "running" && this.options.metrics?.usage() ? usageLabel(usage, inclusive ? "inclusive" : "tool") : "",
      background: this.options.clockBackground?.(), theme, themeColors: Reflect.get(theme, "colors"), appearance: Reflect.get(theme, "appearance"), colorMode };
    // Streamed arguments may be updated in place, so running calls always rebuild.
    if (this.cached && status !== "running" && sameInputs(this.cached.inputs, inputs)) return this.cached.lines;
    const lines = this.header(inputs);
    this.cached = { inputs, lines };
    return lines;
  }
  private header({ width, name, args, status, images, count, expanded, label, duration, usage, background, theme }: HeaderInputs): string[] {
    const plan = toolHeaderLayout({ name: singleLine(name), description: toolDescription(args), count, expanded: this.options.toggle ? !!expanded : undefined,
      alignControl: !!this.options.alignControl, images, clock: label, duration, usage }, width, visibleWidth, wrapTextWithAnsi, truncateToWidth);
    const dot = theme.fg(status === "running" ? "warning" : status === "unknown" ? "dim" : status, "●");
    const control = this.options.toggle ? theme.fg("muted", expanded ? "▾" : "▸") + " " : this.options.alignControl ? "  " : "";
    const attachment = images ? " " + theme.fg("accent", `(${images} ${images === 1 ? "image" : "images"})`) : "";
    const title = `${dot} ${control}${singleLine(name)}${count ? ` ×${count}` : ""}`;
    const time = plan.inline ? " " + theme.fg("dim", duration) : "";
    const text = title + time + attachment + (plan.description ? " " + theme.fg("muted", plan.description) : "");
    const body = truncateToWidth(text, plan.available, "…");
    const gutter = width > 0 ? 1 : 0;
    this.clockSpan = plan.clock ? { start: gutter, end: gutter + visibleWidth(plan.clock) } : undefined;
    const shown = !plan.clock ? "" : background ? theme.style(plan.clock, { fg: "text", bg: background }) : theme.fg("dim", plan.clock);
    const notes = !plan.inline && duration ? (usage ? duration + " · " + usage : duration) : usage;
    return [(gutter ? " " : "") + (plan.clock ? shown + " " : "") + body, ...metricRows(notes, width, theme)];
  }
  handleMouse(event: TuiMouseEvent): ReturnType<NonNullable<Component["handleMouse"]>> {
    if (event.button !== "left" || (event.type === "press" && event.y !== 0)) return undefined;
    const span = this.clockSpan;
    const action = span && event.y === 0 && event.x >= span.start && event.x < span.end ? this.options.clockAction?.() : undefined;
    if (!this.options.toggle && !action && !this.clockPressed) return undefined;
    if (event.type === "press") {
      this.clockPressed = action !== undefined;
      return { capture: true };
    }
    if (event.type === "click") {
      const pressed = this.clockPressed;
      this.clockPressed = false;
      if (event.x < 0 || event.x >= event.width || event.y !== 0) return { handled: true };
      if (pressed) {
        if (action) action();
        return { handled: true, render: true };
      }
      this.options.toggle?.();
      return { handled: true, render: true };
    }
    return { handled: true };
  }
  invalidate(): void { this.cached = undefined; }
}
