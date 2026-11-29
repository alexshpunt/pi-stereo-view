export interface ToolHeaderState {
  name?: string;
  description?: string;
  count?: number;
  expanded?: boolean;
  alignControl?: boolean;
  images?: number;
  clock?: string;
  duration?: string;
  usage?: string;
  glyphs?: [string, number][];
}
export function toolHeaderLayout(state: ToolHeaderState, width: number,
  measure?: (text: string) => number, wrap?: (text: string, cols: number) => string[],
  clip?: (text: string, width: number, ellipsis: string) => string): {
  lines: string[]; noteLines: string[]; title: string; control: string; attachment: string;
  description: string; clock: string; available: number; inline: boolean;
};
