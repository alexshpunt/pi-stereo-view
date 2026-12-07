import { expect, test } from "vitest";
import { advanceTranscriptTurn, INITIAL_TRANSCRIPT_TURN, type TranscriptTurnEvent } from "../src/transcript-turn.ts";

function turns(events: readonly TranscriptTurnEvent[]): number[] {
  let state = INITIAL_TRANSCRIPT_TURN;
  return events.map(event => (state = advanceTranscriptTurn(state, event)).turn);
}

test("queued inputs share one turn until the agent has done work", () => {
  expect(turns([
    "input", "input", "none", "input",
    "work", "work", "none", "work",
    "input", "input", "work",
    "input",
  ])).toEqual([
    1, 1, 1, 1,
    1, 1, 1, 1,
    2, 2, 2,
    3,
  ]);
});

test("startup work has no turn and an update to earlier output does not split queued inputs", () => {
  expect(turns(["work", "none", "input", "none", "input", "work", "input"])).toEqual([0, 0, 1, 1, 1, 1, 2]);
});

test("a history checkpoint can be reused after live work is discarded", () => {
  const checkpoint = advanceTranscriptTurn(INITIAL_TRANSCRIPT_TURN, "input");
  const liveWork = advanceTranscriptTurn(checkpoint, "work");
  expect(advanceTranscriptTurn(liveWork, "input").turn).toBe(2);
  expect(advanceTranscriptTurn(checkpoint, "input").turn).toBe(1);
});
