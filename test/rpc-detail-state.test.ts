import { expect, test } from "vitest";
// @ts-expect-error The Herdr mod loads plain JavaScript.
import { detailViewportSize, ToolDetailState } from "../herdr/mods/stereo-view/tool-renderers/detail-state.js";

test("the detail plate fits short content and caps its initial height at fourteen lines", () => {
  expect(detailViewportSize(36, 18)).toEqual({ min: 36, max: 36, height: 36 });
  expect(detailViewportSize(125, 18)).toEqual({ min: 66, max: 125, height: 125 });
  expect(detailViewportSize(720, 18)).toEqual({ min: 66, max: 720, height: 252 });
});

test("a dragged plate recalls its height and clamps it to new content without changing neighbors", () => {
  const pane = new ToolDetailState();
  const id = "tool-a/result/0";
  const size = pane.viewport(id, 720, 18);
  pane.startResize(id, 40, size);
  pane.moveResize(-200);
  expect(pane.viewport(id, 720, 18).height).toBe(66);
  pane.moveResize(135);
  pane.finishResize();
  expect(pane.viewport(id, 720, 18).height).toBe(347);
  expect(pane.viewport(id, 180, 18).height).toBe(180);
  expect(pane.viewport(id, 720, 18).height).toBe(347);
  expect(pane.viewport("tool-a/result/1", 720, 18).height).toBe(252);
  expect(new ToolDetailState().viewport(id, 720, 18).height).toBe(252);
  expect(pane.moveResize(0)).toBe(false);
});

test("the resize floor reserves the shaped third line and fade without raising the initial cap", () => {
  const size = detailViewportSize(720, 18, 30, 19.42);
  expect(size.height).toBe(71);
  expect(detailViewportSize(36, 18, 30, 19.42).height).toBe(36);
  expect(detailViewportSize(720, 18, undefined, 19.42).height).toBe(252);
});

test("block hover and grip hover stay distinct when crossing adjacent blocks", () => {
  const pane = new ToolDetailState();
  expect(pane.updateGripPointer("read", true, false)).toBe(true);
  expect(pane.gripPointer).toEqual({ name: "read", overGrip: false });
  expect(pane.updateGripPointer("read", false, true)).toBe(true);
  expect(pane.gripPointer).toEqual({ name: "read", overGrip: true });
  expect(pane.updateGripPointer("read", false, true)).toBe(false);
  expect(pane.updateGripPointer("bash", true, false)).toBe(true);
  expect(pane.updateGripPointer("read", false, false)).toBe(false);
  expect(pane.gripPointer).toEqual({ name: "bash", overGrip: false });
  expect(pane.updateGripPointer("bash", false, false)).toBe(true);
  expect(pane.gripPointer).toBeUndefined();
});

test("detail folds remember their choices independently of neighboring folds and panes", () => {
  const pane = new ToolDetailState();
  expect(pane.isOpen("tool-a", "result", true)).toBe(true);
  expect(pane.isOpen("tool-a", "details", false)).toBe(false);
  pane.setOpen("tool-a", "result", false);
  pane.setOpen("tool-a", "details", true);
  expect(pane.isOpen("tool-a", "result", true)).toBe(false);
  expect(pane.isOpen("tool-a", "details", false)).toBe(true);
  expect(pane.isOpen("tool-a", "arguments", true)).toBe(true);
  expect(pane.isOpen("tool-b", "result", true)).toBe(true);
  expect(new ToolDetailState().isOpen("tool-a", "details", false)).toBe(false);
});
