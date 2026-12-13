export interface TurnPreferences {
  turns: boolean;
  turnClock: boolean;
  turnStripe: "off" | "line" | "block";
  turnBackground: boolean;
  turnSeparator: boolean;
  turnClockMix: number;
  turnStripeMix: number;
  turnBackgroundMix: number;
  turnHoverMix: number;
  turnHoverColor: string;
  turnHover: boolean;
}

export interface RpcTurnColors {
  clock?: { hue: [number, number, number]; strength: number };
  stripe?: string;
  line?: string;
  /** Turn tint before block hover. */
  tint?: string;
  /** Effective block fill, including block hover when present. */
  fill?: string;
  /** Separator before this turn, unaffected by hover and turn background. */
  rule?: string;
}

interface NativeTheme {
  background: string;
}

/** Theme-aware or configured Chat bubble, tinted with the same hue as its turn stripe. */
export function rpcBubbleSurface(
  theme: NativeTheme & { foreground: string; accent?: string }, turn: number, role: "user" | "assistant",
  preferences: { turns?: boolean; userBubbleColor?: string; agentBubbleColor?: string },
): string;
export function rpcRowSurface(theme: NativeTheme & { foreground: string }, parent?: string): string;
export function rpcReplySurface(theme: NativeTheme & { foreground: string }, parent?: string): string;
export function rpcActivityBandSurface(
  theme: NativeTheme & { foreground: string }, parent: string | undefined, onCard: boolean,
): string;
export function rpcClockLayers(theme: NativeTheme, turn: RpcTurnColors, parent?: string, rowHighlighted?: boolean): {
  rest?: string; hot?: string; down?: string;
};
export function rpcDividerColor(theme: NativeTheme & { muted: string }, style: "double" | "shadow", active: boolean): string;
export function rpcActionColor(theme: NativeTheme & { foreground: string; muted: string }, hovered?: boolean, pressed?: boolean): string;
/** Go to or Copy glyph over its painted hover or pressed plate. */
export function rpcPlatedActionColor(
  theme: NativeTheme & { foreground: string; muted: string }, plate: string, pressed?: boolean,
): string;
/** Chevron ink over the effective row surface; resting ink uses the shared action color. */
export function rpcFoldChevronColor(
  theme: NativeTheme & { foreground: string; muted: string }, parent?: string, hovered?: boolean, pressed?: boolean,
): string;
export function rpcActionLayers(
  theme: NativeTheme & { foreground: string }, parent?: string,
): { hot: string; down: string };
export function rpcMarkdownCodeSurface(theme: NativeTheme & { foreground: string }, parent: string): string;
export function rpcReasoningColor(theme: NativeTheme & { muted: string }, parent?: string): `#${string}`;
export function rpcStatusColor(theme: NativeTheme & { muted: string }, status?: string): string;
export function rpcNoticeSignalColor(theme: { muted: string }, signal?: string): string;
export function rpcToolErrorSurface(theme: NativeTheme & { danger?: string; error?: string; ansi1?: string }, parent?: string): string;
export function rpcCardSurface(theme: NativeTheme, color?: string, parent?: string): string;

/** CSS colors of the enabled marks for a one-based turn number against a native theme background. */
export function rpcTurnColors(
  turn: number, theme: NativeTheme, preferences: TurnPreferences, hovered?: boolean,
): RpcTurnColors;
