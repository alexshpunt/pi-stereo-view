export class ReasoningGlide {
  constructor(initial?: string);
  setTarget(target: string): void;
  advance(elapsed: number): { text: string; pending: boolean };
}

export function reasoningHtml(clock: string, text: string): string;

interface ReasoningTextView {
  raw_html(value: boolean): this;
  italic(): this;
  static_code(value: boolean): this;
  inline_code_style(background: string, opacity: number, foreground: string): this;
  selectable(value: boolean): this;
  scrollable(value: boolean): this;
  text_color(value: string): this;
  w_full(): this;
  min_w(value: number): this;
  flex_none(): this;
}

export function renderChatReasoning<T extends ReasoningTextView>(
  TextView: { html(id: string, html: string): T; markdown(id: string, markdown: string): T },
  row: { id: string; clock: string; text: string; source: string; html?: string },
  style: { muted: string; width: number; size: number; codeSurface: string; textRole(view: T): T },
): T;
