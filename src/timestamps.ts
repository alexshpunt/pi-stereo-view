import { parseSkillBlock, sessionEntryToContextMessages, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Container, stripTerminalSequences, visibleWidth, wrapTextWithAnsi,
  type Color, type Component, type TuiMouseEvent,
} from "@earendil-works/pi-tui";

import { NativeRenderCache, sameValues } from "./render-cache.ts";
import { nativeToolText } from "./content.ts";
import type { SearchClock } from "./search-highlight.ts";
import { messageChrome } from "../herdr/mods/stereo-view/message-chrome.js";
import { semanticBody, type SemanticBody } from "./gui-semantic-body.ts";
import { TOOL_START_ENTRY } from "./tool-start-entry.ts";
import { timestampLabel, validTime } from "./timestamp-label.ts";
type Message = ReturnType<typeof sessionEntryToContextMessages>[number];
type TimedSource = { message: Message; time: unknown };
type UserSlot = { kind: string; text?: string; time: unknown };
interface BranchTimes {
  messageTimes: WeakMap<object, unknown>; users: TimedSource[]; bash: TimedSource[];
  starts: Map<string, number>; owners: Map<string, unknown>;
}

// Identical native padding is common across cold blocks. Keep only a few short blank rows.
const blankRows = new Set<string>();
const blank = (line: string): boolean => {
  if (blankRows.has(line)) return true;
  if (stripTerminalSequences(line).trim().length !== 0) return false;
  if (line.length <= 4096) {
    if (blankRows.size >= 32) blankRows.delete(blankRows.values().next().value!);
    blankRows.add(line);
  }
  return true;
};

export { TOOL_START_ENTRY } from "./tool-start-entry.ts";

export { timestampLabel } from "./timestamp-label.ts";

const userSlots = ({ message, time }: TimedSource): UserSlot[] => {
  if (message.role !== "user") return [];
  const text = typeof message.content === "string" ? message.content :
    message.content.filter(block => block.type === "text").map(block => block.text).join("");
  if (!text) return [];
  const skill = parseSkillBlock(text);
  if (!skill) return [{ kind: "UserMessageComponent", text, time }];
  return [
    { kind: "SkillInvocationMessageComponent", time },
    ...(skill.userMessage ? [{ kind: "UserMessageComponent", text: skill.userMessage, time }] : []),
  ];
};

const MESSAGE_COMPONENTS = new Set(["CustomMessageComponent", "BranchSummaryMessageComponent", "CompactionSummaryMessageComponent"]);
/** Older history blocks whose metadata is checked again per frame, in rotation. */
const CHECK_SWEEP = 64;

/** Correlate only the active history, using order/identity rather than text keys. */
export class TranscriptTimestamps {
  private orderedLabels = new WeakMap<Component, string>();
  private orderedTimes = new WeakMap<Component, number>();
  private messageTimes = new WeakMap<object, unknown>();
  private starts = new Map<string, number>();
  private owners = new Map<string, unknown>();
  private readonly liveCalls = new Set<string>();
  private pendingUser?: { source: TimedSource; before: number; ended: boolean };
  private readonly liveUsers = new Map<number, TimedSource>();
  private frameActive = false;
  private preparedComponents?: Component[];
  private preparedKey?: unknown[];
  private checkedHistory: readonly Component[] = [];
  private checkSweep = 0;

  private readonly session: ExtensionContext["sessionManager"];

  constructor(session: ExtensionContext["sessionManager"]) {
    this.session = session;
  }

  private branch?: { leaf: object; sources: TimedSource[]; derived?: BranchTimes };

  /** Session entries are append-only, so one leaf entry identifies the whole active branch. */
  private leaf(): object | undefined {
    const leaf = typeof this.session.getLeafEntry === "function" ? this.session.getLeafEntry() : undefined;
    return leaf && typeof leaf === "object" ? leaf : undefined;
  }
  private sources(): TimedSource[] {
    const leaf = this.leaf();
    if (leaf && this.branch?.leaf === leaf) return this.branch.sources;
    const sources = this.session.buildContextEntries().flatMap(entry =>
      sessionEntryToContextMessages(entry).map(message => ({
        message, time: validTime("timestamp" in message ? message.timestamp : undefined) ?? entry.timestamp,
      })));
    this.branch = leaf ? { leaf, sources } : undefined;
    return sources;
  }
  /** Branch-derived lookups are rebuilt only when the active branch changes. */
  private times(): BranchTimes {
    const sources = this.sources();
    if (this.branch?.sources === sources && this.branch.derived) return this.branch.derived;
    const users = sources.filter(source => source.message.role === "user");
    const starts = new Map<string, number>();
    for (const entry of this.session.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== TOOL_START_ENTRY || !entry.data || typeof entry.data !== "object") continue;
      const data = entry.data as { toolCallId?: unknown; time?: unknown };
      const time = validTime(data.time);
      if (typeof data.toolCallId === "string" && time !== undefined) starts.set(data.toolCallId, time);
    }
    const owners = new Map<string, unknown>();
    for (const { message, time } of sources) {
      if (message.role !== "assistant") continue;
      for (const block of message.content) if (block.type === "toolCall") owners.set(block.id, time);
    }
    const derived = {
      messageTimes: new WeakMap(sources.map(source => [source.message, source.time])), users,
      bash: sources.filter(source => source.message.role === "bashExecution"), starts, owners,
    };
    if (this.branch?.sources === sources) this.branch.derived = derived;
    return derived;
  }

  /** Include the current unpersisted user and streamed tool IDs before UI delivery. */
  observe(message: Message, ended = false): void {
    this.preparedComponents = undefined;
    this.preparedKey = undefined;
    if (message.role === "user") {
      if (!ended) {
        this.pendingUser = {
          source: { message: { ...message, content: typeof message.content === "string" ? message.content : message.content.map(block => ({ ...block })) }, time: message.timestamp },
          before: this.sources().filter(source => source.message.role === "user").length,
          ended: false,
        };
        this.liveUsers.set(this.pendingUser.before, this.pendingUser.source);
      } else if (this.pendingUser) {
        this.pendingUser.ended = true;
      }
    }
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall") this.liveCalls.add(block.id);
      }
    }
  }

  /** Forget ephemeral identities when the selected history changes. */
  reset(): void {
    this.preparedComponents = undefined;
    this.preparedKey = undefined;
    this.pendingUser = undefined;
    this.liveCalls.clear();
    this.liveUsers.clear();
    this.orderedLabels = new WeakMap();
    this.orderedTimes = new WeakMap();
    this.messageTimes = new WeakMap();
    this.branch = undefined;
    this.starts = new Map();
    this.owners = new Map();
  }

  /** Share one history correlation across the panels measured in a native frame. */
  beginFrame(): void {
    this.frameActive = true;
    this.preparedComponents = undefined;
  }
  /** Rebuild from the current branch, never abandoned entries elsewhere in the file. */
  prepare(components: Component[]): void {
    if (this.frameActive && this.preparedComponents === components) return;
    this.preparedComponents = components;
    const derived = this.times();
    // Pi appends to native history, replaces it, inserts custom entries before the streaming answer
    // or removes that answer. None of these reorders user or bash blocks, and each changes the length,
    // an end child or the branch. Skip the per-frame scan while none of them changed.
    const key = [components, components.length, components[0], components.at(-1), derived,
      this.pendingUser, this.pendingUser?.ended, this.liveUsers.size];
    if (sameValues(this.preparedKey, key)) return;
    this.preparedKey = key;
    const { messageTimes, users, bash, starts, owners } = derived;
    this.messageTimes = messageTimes;
    if (this.pendingUser?.ended && users.length > this.pendingUser.before) this.pendingUser = undefined;
    const nativeUsers = components.filter(component =>
      component.constructor.name === "UserMessageComponent" || component.constructor.name === "SkillInvocationMessageComponent");
    const sources = users.slice();
    if (this.pendingUser && users.length === this.pendingUser.before) sources.push(this.pendingUser.source);
    const associations: Array<{ component: Component; time: unknown }> = [];
    let position = 0;
    let matched = true;
    for (const [index, source] of sources.entries()) {
      const live = this.liveUsers.get(index);
      // An extension may replace a message after Pi rendered it. Use the observed
      // version only for the same timestamp and only if it matches native text.
      const candidates = [userSlots(source)];
      if (live && validTime(live.time) !== undefined && validTime(live.time) === validTime(source.time)) {
        candidates.push(userSlots(live));
      }
      const slots = candidates.find(candidate => candidate.every((slot, offset) => {
        const component = nativeUsers[position + offset];
        return component?.constructor.name === slot.kind &&
          (slot.text === undefined || (component as Component & { text?: unknown }).text === slot.text);
      }));
      if (!slots) { matched = false; break; }
      slots.forEach((slot, offset) => associations.push({ component: nativeUsers[position + offset], time: slot.time }));
      position += slots.length;
    }
    this.orderedLabels = new WeakMap();
    this.orderedTimes = new WeakMap();
    if (matched && position === nativeUsers.length) {
      for (const { component, time } of associations) {
        this.orderedLabels.set(component, timestampLabel(time));
        const value = validTime(time);
        if (value !== undefined) this.orderedTimes.set(component, value);
      }
    }
    const nativeBash = components.filter(component => component.constructor.name === "BashExecutionComponent");
    if (nativeBash.length === bash.length && nativeBash.every((component, index) =>
      (component as Component & { command?: unknown }).command === (bash[index].message as { command: string }).command)) {
      nativeBash.forEach((component, index) => this.orderedLabels.set(component, timestampLabel(bash[index].time)));
    }
    this.starts = starts;
    this.owners = owners;
  }

  /**
   * Check the metadata of new history blocks, of the last one, which streaming updates in place, and of a rotating
   * slice of older blocks. Metadata shape comes from Pi's component classes, so older blocks rarely need it.
   */
  checkHistory(components: readonly Component[]): void {
    const checked = this.checkedHistory;
    let same = 0;
    const limit = Math.min(components.length, checked.length);
    while (same < limit && components[same] === checked[same]) same++;
    for (let index = Math.max(0, Math.min(same, components.length - 1)); index < components.length; index++) this.check(components[index]);
    if (same !== components.length || same !== checked.length) this.checkedHistory = components.slice();
    const sweep = Math.min(same, CHECK_SWEEP);
    for (let step = 0; step < sweep; step++) this.check(components[(this.checkSweep + step) % same]);
    this.checkSweep = same ? (this.checkSweep + sweep) % same : 0;
  }

  /** Reject changed private metadata before relying on it for a label. */
  check(component: Component): void {
    const name = component.constructor.name;
    const native = component as Component & { text?: unknown; lastMessage?: unknown; toolCallId?: unknown; message?: unknown; entry?: unknown; command?: unknown };
    const hasMessage = MESSAGE_COMPONENTS.has(name);
    if ((name === "UserMessageComponent" && typeof native.text !== "string") ||
        (name === "BashExecutionComponent" && typeof native.command !== "string") ||
        (name === "AssistantMessageComponent" && (!("lastMessage" in native) ||
          (native.lastMessage !== undefined && (!native.lastMessage || typeof native.lastMessage !== "object")))) ||
        (name === "ToolExecutionComponent" && typeof native.toolCallId !== "string") ||
        (hasMessage && (!native.message || typeof native.message !== "object")) ||
        (name === "CustomEntryComponent" && (!native.entry || typeof native.entry !== "object"))) {
      throw new Error("Pi's message timestamp metadata is not supported");
    }
  }

  /** The timestamp of an associated user message, for matching chrono prefixes. */
  userTime(component: Component): number | undefined { return this.orderedTimes.get(component); }

  /** Resolve original time or an explicit unknown/legacy approximation. */
  label(component: Component): string {
    const name = component.constructor.name;
    const native = component as Component & {
      lastMessage?: object & { timestamp?: unknown };
      message?: object & { timestamp?: unknown };
      entry?: { timestamp?: unknown };
      toolCallId?: string;
    };
    if (name === "UserMessageComponent" || name === "SkillInvocationMessageComponent" || name === "BashExecutionComponent") {
      return this.orderedLabels.get(component) ?? "";
    }
    if (name === "ToolExecutionComponent") {
      const id = native.toolCallId!;
      const start = this.starts.get(id);
      if (start !== undefined) return timestampLabel(start);
      if (this.liveCalls.has(id)) return "";
      const owner = this.owners.get(id);
      return validTime(owner) === undefined ? "" : "~" + timestampLabel(owner);
    }
    const message = name === "AssistantMessageComponent" ? native.lastMessage : native.message;
    return timestampLabel(message ? validTime(message.timestamp) ?? this.messageTimes.get(message) : native.entry?.timestamp);
  }
}


/** Opening the same point of history in the other panel from a block's clock or its button. */
export interface BlockGoTo {
  clock(): boolean;
  button(): boolean;
  go(): void;
}
/** A supplemental row above a compact block. */
export interface BlockAnnotation {
  text: string;
  standalone?: boolean;
  /** Share the clock row when the annotation fits. */
  inline?: boolean;
}

/** Keep message text full-width, with a clock above and copy action below. */
export class CompactMessage extends Container {
  private top = 0;
  private contentWidth = 0;
  private contentHeight = 0;
  private hasClock = false;
  private headerRows = 0;
  private bodyRows = 0;
  private bodyText?: string;
  private nativeText?: string;
  private semanticCache?: { version: number; colors: unknown; value: SemanticBody };
  private copyRow?: number;
  private copyColumn?: number;
  private copyWidth = 0;
  private goToColumn?: number;
  private goToWidth = 0;
  private clockWidth = 0;
  private pressed?: "copy" | "goTo" | "clock";
  private leadingRows = 0;
  private projectedChrome?: Parameters<typeof messageChrome>[0];
  private prepared?: { width: number; content: string[]; lines: string[] };
  private readonly nativeCache: NativeRenderCache;
  private formatted?: {
    width: number; time: string; annotation: string; inline: boolean; background?: Color; copy: string; goTo: string; gutter: number; theme: Theme; version: number; top: number; lines: string[];
  };

  private readonly component: Component;
  private readonly label: () => string;
  private readonly theme: () => Theme;
  private readonly gutter: () => number;
  private readonly show: () => boolean;
  private readonly copy?: () => void;
  private readonly showCopy: () => boolean;
  private readonly buttonStyle: () => "icons" | "text";
  private readonly clockBackground: () => Color | undefined;
  private readonly goTo?: BlockGoTo;
  private readonly annotation?: () => BlockAnnotation | undefined;

  constructor(component: Component, label: () => string,
    theme: () => Theme, gutter: () => number,
    show: () => boolean, copy?: () => void,
    showCopy: () => boolean = () => true,
    buttonStyle: () => "icons" | "text" = () => "text", changed?: () => void,
    clockBackground: () => Color | undefined = () => undefined, goTo?: BlockGoTo,
    annotation?: () => BlockAnnotation | undefined) {
    super();
    this.component = component;
    this.label = label;
    this.theme = theme;
    this.gutter = gutter;
    this.show = show;
    this.copy = copy;
    this.showCopy = showCopy;
    this.buttonStyle = buttonStyle;
    this.clockBackground = clockBackground;
    this.goTo = goTo;
    this.annotation = annotation;
    this.addChild(component);
    this.nativeCache = new NativeRenderCache(component, changed);
  }

  /** Changes when an observed native node of this block invalidates. */
  get revision(): number { return this.nativeCache.revision; }

  /** Prepare one visible block and its separator once per document render. */
  prepare(width: number, separate: boolean): boolean {
    const lines = this.renderContent(width);
    const leading = separate && lines.length > 0 ? 1 : 0;
    if (this.prepared?.width !== width || this.prepared.content !== lines || this.leadingRows !== leading) {
      this.prepared = { width, content: lines, lines: leading ? ["", ...lines] : lines };
    }
    this.leadingRows = leading;
    return lines.length > 0;
  }

  override render(width: number): string[] {
    if (this.prepared?.width === width) return this.prepared.lines;
    this.leadingRows = 0;
    return this.renderContent(width);
  }

  /** Render an independent GUI fallback without replacing the TUI wrapper's geometry or prepared rows. */
  preview(width: number): string[] {
    if (this.prepared?.width === width) return this.prepared.lines;
    const originalWidth = this.contentWidth;
    const preview = new CompactMessage(this.component, this.label, this.theme, this.gutter, this.show, this.copy,
      this.showCopy, this.buttonStyle, undefined, this.clockBackground, this.goTo, this.annotation);
    try {
      const lines = preview.render(width);
      return this.leadingRows && lines.length ? ["", ...lines] : lines;
    } finally {
      preview.dispose();
      // The underlying native components also keep width-dependent render and mouse state.
      if (originalWidth > 0) this.component.render(originalWidth);
    }
  }

  /** Rows and controls from the last native measurement. */
  projection() {
    return { leadingRows: this.leadingRows, headerRows: this.headerRows, bodyRows: this.bodyRows, bodyText: this.bodyText, nativeText: this.nativeText,
      clock: this.hasClock ? this.formatted?.time.trimStart() ?? "" : "",
      annotation: this.formatted?.annotation ?? "", inline: this.formatted?.inline ?? false,
      chrome: this.projectedChrome,
      copy: this.copyColumn !== undefined, goTo: this.goToColumn !== undefined,
      clockAction: this.hasClock && !!this.goTo?.clock() };
  }
  activateCopy(): void { if (this.copyColumn !== undefined) this.copy?.(); }
  activateGoTo(): void { if (this.goToColumn !== undefined || (this.hasClock && this.goTo?.clock())) this.goTo?.go(); }

  /** Lazily extract the same native body, without changing the live component's render cache. */
  semantic(): SemanticBody {
    const version = this.nativeCache.version, colors = Reflect.get(this.theme(), "colors");
    if (this.semanticCache?.version === version && this.semanticCache.colors === colors) return this.semanticCache.value;
    let value = semanticBody(this.component);
    // Pi's assistant always installs a transform wrapper. It is width-independent only when its extension list is empty.
    if (value.kind === "logical" && value.widthDependent === "unknown") {
      const transformers = Reflect.get(this.component, "markdownTransformers");
      if (!Array.isArray(transformers) || transformers.length) value = { kind: "unsupported", reason: "width-dependent Markdown transform" };
    }
    if (value.kind === "logical") {
      const lines = value.lines.slice();
      if (!this.nativeCache.hasImagePlacement) {
        while (lines.length && blank(lines[0].ansi)) lines.shift();
        while (lines.length && blank(lines[lines.length - 1].ansi)) lines.pop();
      }
      value = { ...value, lines };
    }
    this.semanticCache = { version, colors, value };
    return value;
  }

  /** Exclude presentation rows when mapping saved-text search matches. */
  searchClock(): SearchClock | undefined {
    if (!this.headerRows && this.copyRow === undefined) return undefined;
    return {
      row: this.hasClock ? this.leadingRows : -1, column: 0,
      ...(this.headerRows ? { headerEnd: this.leadingRows + this.headerRows } : {}),
      ...(this.copyRow === undefined ? {} : { footerRow: this.leadingRows + this.copyRow }),
    };
  }
  private renderContent(width: number): string[] {
    const label = this.label();
    const gutter = this.gutter();
    const theme = this.theme();
    // Only the scrollbar needs a side gutter; controls have their own rows.
    this.contentWidth = Math.max(1, width - gutter);
    const note = this.annotation?.();
    const annotation = note?.text ?? "";
    const inline = !!note?.inline;
    const icons = this.buttonStyle() === "icons";
    const input = { width: this.contentWidth, label, showTime: !!(label && this.show()), annotation, inline,
      copy: !!(label && this.copy && this.showCopy()), goTo: !!(label && this.goTo?.button()), icons,
      hasBody: true, standalone: !!note?.standalone };
    const initial = messageChrome(input, visibleWidth, wrapTextWithAnsi, false);
    this.projectedChrome = input;
    const { time, copy, goTo, copyWidth: controlWidth, goToWidth } = initial;
    const background = time ? this.clockBackground() : undefined;
    const content = this.nativeCache.render(this.contentWidth, theme);
    this.contentHeight = content.length;
    const cached = this.formatted;
    if (cached?.width === width && cached.time === time && cached.annotation === annotation && cached.inline === inline && cached.copy === copy && cached.goTo === goTo && cached.background === background &&
      cached.gutter === gutter && cached.theme === theme &&
      cached.version === this.nativeCache.version) {
      this.top = cached.top;
      return cached.lines;
    }
    this.formatted = undefined;
    this.top = 0;
    this.hasClock = false;
    this.headerRows = 0;
    this.bodyRows = 0;
    this.copyRow = undefined;
    this.copyColumn = undefined;
    this.goToColumn = undefined;
    this.clockWidth = 0;
    let end = content.length;
    // Image protocols need every placement row. Keep their native block intact.
    if (!this.nativeCache.hasImagePlacement) {
      while (this.top < end && blank(content[this.top])) this.top++;
      while (end > this.top && blank(content[end - 1])) end--;
    }
    const body = content.slice(this.top, end);
    // A one-row native body has no ambiguous soft wraps: expose the renderer's actual text, not a second Markdown parse.
    this.bodyText = body.length === 1 && !this.nativeCache.hasImagePlacement ? stripTerminalSequences(body[0]).trim() : undefined;
    this.nativeText = body.length > 0 && !this.nativeCache.hasImagePlacement ? nativeToolText(this.component) : undefined;
    if (!body.length) {
      this.projectedChrome = { ...input, hasBody: false };
      if (!note?.standalone) return body;
      const notes = messageChrome(this.projectedChrome, visibleWidth, wrapTextWithAnsi).notes.map(line => " " + theme.fg("dim", line));
      this.headerRows = notes.length;
      return notes;
    }
    if (!this.nativeCache.hasImagePlacement) {
      // User message zones live on native padding rows. Keep those shell markers.
      const zones = (rows: string[]): string => rows.join("").match(/\x1b\]133;[ABC](?:\x07|\x1b\\)/g)?.join("") ?? "";
      body[0] = zones(content.slice(0, this.top)) + body[0];
      body[body.length - 1] += zones(content.slice(end));
    }
    const chrome = messageChrome(input, visibleWidth, wrapTextWithAnsi);
    this.hasClock = Boolean(time);
    this.clockWidth = chrome.clockWidth;
    const gap = "  ";
    const besideClock = chrome.besideClock;
    const notes = chrome.notes.map(line => " " + theme.fg("dim", line));
    this.headerRows = chrome.headerRows;
    this.bodyRows = body.length;
    const clock = !time ? "" : background ? " " + theme.style(label, { fg: "text", bg: background }) : theme.fg("dim", time);
    const lines = time ? [besideClock ? clock + gap + theme.fg("dim", annotation) : clock, ...notes, ...body] :
      notes.length ? [...notes, ...body] : body;
    if (copy || goTo) {
      this.copyRow = lines.length;
      const style = { fg: "dim" as const, dim: icons };
      let row = "";
      if (goTo) {
        this.goToWidth = goToWidth;
        this.goToColumn = chrome.goToColumn;
        row = " ".repeat(this.goToColumn!) + theme.style(goTo, style) + (copy ? " " : "");
      }
      if (copy) {
        this.copyWidth = controlWidth;
        this.copyColumn = chrome.copyColumn;
        row = (row || " ".repeat(this.copyColumn!)) + theme.style(copy, style);
      }
      lines.push(row);
    }
    this.formatted = { width, time, annotation, inline, background, copy, goTo, gutter, theme, version: this.nativeCache.version, top: this.top, lines };
    return lines;
  }

  override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    const target = { component: this, originX: event.screenX - event.x, originY: event.screenY - event.y,
      width: event.width, height: event.height };
    const footer = this.copyRow !== undefined && event.y === this.leadingRows + this.copyRow;
    const within = (column: number | undefined, width: number): boolean =>
      column !== undefined && event.x >= column && event.x < column + width;
    const control = event.button !== "left" ? undefined :
      footer && within(this.copyColumn, this.copyWidth) ? "copy" as const :
        footer && within(this.goToColumn, this.goToWidth) ? "goTo" as const :
          this.hasClock && this.goTo?.clock() && event.y === this.leadingRows && event.x < this.clockWidth ? "clock" as const : undefined;
    if (control && event.type === "press") {
      this.pressed = control;
      return { handled: true, capture: true, target };
    }
    if (control && event.type === "click" && (this.pressed === undefined || this.pressed === control)) {
      this.pressed = undefined;
      if (control === "copy") this.copy?.();
      else this.goTo?.go();
      return { handled: true, target };
    }
    if (this.pressed && (event.type === "drag" || event.type === "release" || event.type === "click")) {
      // Pi sends the release, then a click when the pointer did not move; a click or the next gesture ends this one.
      if (event.type === "click") this.pressed = undefined;
      return { handled: true, target };
    }
    if (event.type === "press") this.pressed = undefined;
    const bodyRow = event.y - this.leadingRows - this.headerRows;
    if (bodyRow < 0 || bodyRow >= this.bodyRows || event.x >= this.contentWidth) return undefined;
    return super.handleMouse({
      ...event, y: bodyRow + this.top, width: this.contentWidth, height: this.contentHeight,
    });
  }

  /** Release native invalidation subscriptions without changing the source document. */
  dispose(): void {
    this.nativeCache.dispose();
    this.prepared = undefined;
    this.formatted = undefined;
  }
  override invalidate(): void {
    this.prepared = undefined;
    this.formatted = undefined;
    this.component.invalidate();
  }
}
