import { describe, expect, test } from "vitest";
import { RpcActivityKeyboardFocus, RpcTurnHover } from "../herdr/mods/stereo-view/rpc-turn-hover.js";

const reply = { id: "reply", kind: "assistant", turn: 3 };
const tool = { id: "tool", kind: "tool", turn: 4 };
const delivery = { id: "delivery", kind: "delivery", turn: 3 };
const toolHitbox = { left: 20, top: 20, width: 120, height: 24 };
const deliveryHitbox = { ...toolHitbox, top: 44 };

describe("collapsed Activity action visibility", () => {
  test("a direct enter on a hidden action lights its plate before any parent hover", () => {
    const hover = new RpcTurnHover();
    hover.enter("header", delivery, delivery.id, deliveryHitbox);
    hover.enter("action", tool, "jump-tool");
    // The first native enter has no bounds yet; the action is already the
    // target even if the previous header has not sent its exit.
    expect(hover.pointsAtAction("jump-tool", { x: 120, y: 30 })).toBe(true);
    hover.leave("header", delivery.id);
    hover.enter("header", tool, tool.id, toolHitbox);
    expect(hover.pointsAtAction("jump-tool", { x: 120, y: 30 })).toBe(true);
    expect(hover.pointsAtAction("copy-tool", { x: 120, y: 30 })).toBe(false);

    hover.enter("action", tool, "jump-tool", { left: 92, top: 20, width: 24, height: 24 });
    expect(hover.pointsAtAction("jump-tool", { x: 120, y: 30 })).toBe(false);
    expect(hover.pointsAtRow(tool.id, { x: 120, y: 30 })).toBe(true);
  });

  test("does not keep another row's overlay when a virtual hitbox misses its leave event", () => {
    const hover = new RpcTurnHover();
    hover.enter("action", delivery, "jump-delivery", deliveryHitbox);
    expect(hover.pointsAtRow(delivery.id, { x: 120, y: 58 })).toBe(true);
    expect(hover.pointsAtRow(delivery.id, { x: 120, y: 32 })).toBe(false);
    expect(hover.retireOutside({ x: 120, y: 32 })).toBe(true);
    expect(hover.highlightsTurn(delivery.turn)).toBe(false);

    hover.enter("header", tool, tool.id, toolHitbox);
    expect(hover.pointsAtRow(tool.id, { x: 120, y: 32 })).toBe(true);
    expect(hover.pointsAtRow(delivery.id, { x: 120, y: 32 })).toBe(false);
  });

  test("does not carry keyboard visibility to a newly mouse-focused control", () => {
    const keyboard = new RpcActivityKeyboardFocus();
    let focused = "delivery";
    const deliveryControl = { is_focused: () => focused === "delivery" };
    const toolControl = { is_focused: () => focused === "tool" };

    keyboard.record([deliveryControl, toolControl]);
    expect(keyboard.owns([deliveryControl])).toBe(true);
    focused = "tool";
    expect(keyboard.owns([deliveryControl])).toBe(false);
    expect(keyboard.owns([toolControl])).toBe(false);
    keyboard.record([deliveryControl, toolControl]);
    expect(keyboard.owns([toolControl])).toBe(true);

    // Clicking an already keyboard-focused button should hide the overlay
    // on exit even when the native button keeps its focus handle.
    expect(keyboard.clear()).toBe(true);
    expect(keyboard.owns([toolControl])).toBe(false);
    expect(keyboard.clear()).toBe(false);
  });
});

describe("GUI history hover", () => {
  test("keeps a notice row highlighted while its Copy action owns the pointer", () => {
    const notice = { id: "notice", kind: "extension-notice", turn: 3 };
    const hover = new RpcTurnHover();
    hover.enter("block", notice);
    hover.enter("action", notice, "copy-notice");
    hover.leave("block", notice.id);
    expect(hover.highlightsRow(notice)).toBe(true);
    hover.leave("action", "copy-notice");
    expect(hover.highlightsRow(notice)).toBe(false);
  });

  test("keeps the reply and both panels highlighted under Go to during navigation", () => {
    const hover = new RpcTurnHover();
    hover.enter("block", reply);
    hover.enter("action", reply, "go-to-reply");

    // The parent hitbox can leave during a virtual-list redraw without the
    // pointer leaving the Go to button.
    hover.leave("block", reply.id);
    expect(hover.owns("action", "go-to-reply")).toBe(true);
    expect(hover.highlightsRow(reply)).toBe(true);
    expect(hover.highlightsTurn(3)).toBe(true);

    hover.leave("action", "go-to-reply");
    expect(hover.highlightsRow(reply)).toBe(false);
    expect(hover.highlightsTurn(3)).toBe(false);
  });

  test("uses the current row even if an old hitbox leaves or releases after it", () => {
    const hover = new RpcTurnHover();
    hover.enter("action", reply, "go-to-reply");
    hover.enter("header", tool);
    hover.leave("action", "go-to-reply");
    hover.clear(reply.id);

    expect(hover.highlightsTurn(3)).toBe(false);
    expect(hover.highlightsTurn(4)).toBe(true);
    expect(hover.highlightsRow(tool)).toBe(true);
    expect(hover.clear()).toBe(true);
    expect(hover.highlightsTurn(4)).toBe(false);
  });

  test("a delivery body action highlights the turn without hovering the header", () => {
    const hover = new RpcTurnHover();
    hover.enter("action", delivery, "copy-delivery");
    expect(hover.highlightsTurn(3)).toBe(true);
    expect(hover.highlightsRow(delivery)).toBe(false);

    hover.enter("clock", delivery);
    expect(hover.highlightsRow(delivery)).toBe(true);
  });
});
