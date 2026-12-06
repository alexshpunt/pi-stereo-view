export function softWrapThoughtHtml(html: string, columns: number): string;
export function compactThoughtText(source: string, html: string | undefined): string;
export function thoughtPreviewParts(source: string, html: string | undefined): { title: string; tail: string };
export function thoughtMarkdown<T>(textView: { html(id: string, source: string): T }, id: string, source: string, options: {
  ui: string;
  uiSize: number;
  monoSize: number;
  line: number;
  width: number;
  color: `#${string}`;
  codeSurface?: string;
  codeColor?: `#${string}`;
  html?: string;
}): T;
