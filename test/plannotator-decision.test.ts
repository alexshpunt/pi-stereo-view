import { describe, expect, test } from "vitest";
import { plannotatorDecision } from "../herdr/mods/stereo-view/rpc-message-text.js";

describe("Plannotator decisions", () => {
  test("extracts bundle targets and preserves the prompt", () => {
    const text = "Plannotator: 2 files: one.md, two.md (pn-e452b8) — Feedback · 2 comments.\nTargets:\n- /docs/one.md\n- /docs/two.md\n\n## Feedback\n\nPlease revise.\n";
    expect(plannotatorDecision(text)).toEqual({
      id: "pn-e452b8", subject: "2 files: one.md, two.md", outcome: "Feedback", comments: 2,
      targets: ["/docs/one.md", "/docs/two.md"], body: "## Feedback\n\nPlease revise.\n", switchedSession: null,
    });
  });

  test.each([
    ["file.md", "Approved", "Target: /docs/file.md", "/docs/file.md"],
    ["docs", "Approved with notes", "Target: /docs", "/docs"],
    ["PR #318", "Changes requested", "Target: https://example.com/pull/318", "https://example.com/pull/318"],
    ["example.com/page", "Review posted", "Target: https://example.com/page", "https://example.com/page"],
  ])("extracts a single target for %s", (subject, outcome, line, target) => {
    const decision = plannotatorDecision(`Plannotator: ${subject} (pn-12ab) — ${outcome} · 1 comment.\n${line}\n\nThe prompt.`);
    expect(decision).toEqual({ id: "pn-12ab", subject, outcome, comments: 1, targets: [target], body: "The prompt.", switchedSession: null });
  });

  test("extracts a last-message decision after a session-switch paragraph", () => {
    const paragraph = "This Plannotator feedback was submitted from a browser tab opened before Pi switched sessions. It is being delivered to current active Pi session because the original Pi session is no longer active.";
    expect(plannotatorDecision(`${paragraph}\n\nPlannotator: last message (pn-abc) — Approved.\n\nThe user approved.`)).toEqual({
      id: "pn-abc", subject: "last message", outcome: "Approved", comments: 0,
      targets: [], body: "The user approved.", switchedSession: paragraph,
    });
  });

  test("preserves ordinary prompt text following a valid heading", () => {
    const body = "Please review the examples below.\n\nTarget: this is part of the prompt, not a target.\n\nPlannotator: example.md (pn-12ab) — Approved.\n";
    expect(plannotatorDecision(`Plannotator: notes.md (pn-12ab) — Feedback.\n\n${body}`)).toEqual({
      id: "pn-12ab", subject: "notes.md", outcome: "Feedback", comments: 0,
      targets: [], body, switchedSession: null,
    });
  });

  test.each([
    ["missing final punctuation", "Plannotator: notes.md (pn-12ab) — Approved"],
    ["extra text after the outcome", "Plannotator: notes.md (pn-12ab) — Approved. Please review"],
    ["an unknown outcome", "Plannotator: notes.md (pn-12ab) — Approved pending changes."],
    ["an invalid identifier", "Plannotator: notes.md (pn-12AB) — Approved."],
    ["a malformed comment count", "Plannotator: notes.md (pn-12ab) — Feedback · two comments."],
    ["a missing subject", "Plannotator:  (pn-12ab) — Approved."],
    ["a prefixed heading", "> Plannotator: notes.md (pn-12ab) — Approved."],
  ])("treats a complete message with %s as ordinary user text", (_description, heading) => {
    const message = `${heading}\nTarget: /docs/notes.md\n\nPlease revise the document.\n`;
    expect(plannotatorDecision(message)).toBeNull();
  });

  test("does not recognize a valid-looking heading embedded in a user message", () => {
    const message = "Please investigate this example:\n\nPlannotator: notes.md (pn-12ab) — Approved.\nTarget: /docs/notes.md\n\nThe user approved.";
    expect(plannotatorDecision(message)).toBeNull();
  });

  test.each([
    "Plannotator: test (pn-12ab) — Approved",
    "Plannotator: test (pn-12AB) — Approved.",
    "prefix\nPlannotator: test (pn-12ab) — Approved.",
    "Plannotator: test (pn-12ab) — Unknown.",
    "Plannotator: test (pn-12ab) — Approved. extra",
    "This Plannotator feedback was submitted elsewhere.\n\nNot a heading",
  ])("leaves nonmatching text as a user message", text => {
    expect(plannotatorDecision(text)).toBeNull();
  });
});
