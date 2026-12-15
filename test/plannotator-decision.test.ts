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
