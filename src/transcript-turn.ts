export interface TranscriptTurnState {
  readonly turn: number;
  readonly worked: boolean;
}

/** A standalone input, new transcript work, or an event such as an update to an earlier block. */
export type TranscriptTurnEvent = "input" | "work" | "none";

/** Both panes start in turn zero, before any standalone input. */
export const INITIAL_TRANSCRIPT_TURN: TranscriptTurnState = { turn: 0, worked: false };

/** Assign turns before projecting either pane, so successive inputs share a turn until the agent does work. */
export function advanceTranscriptTurn(state: TranscriptTurnState, event: TranscriptTurnEvent): TranscriptTurnState {
  if (event === "input" && (state.turn === 0 || state.worked)) {
    return { turn: state.turn + 1, worked: false };
  }
  if (event === "work" && state.turn > 0 && !state.worked) {
    return { turn: state.turn, worked: true };
  }
  return state;
}
