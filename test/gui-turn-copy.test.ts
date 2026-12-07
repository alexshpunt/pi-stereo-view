import { expect, test } from "vitest";
import { Text } from "@earendil-works/pi-tui";
import { CompactMessage } from "../src/timestamps.ts";
import { GuiTree } from "../src/gui-tree.ts";

const theme: any = { fg: (_: string, text: string) => text, style: (text: string) => text };

test("copying a projected native rows fallback requests the native saved block", () => {
  const source = new Text("visible custom block", 0, 0);
  const entry: any = { source, owner: source, component: source, kind: "tool", compact: true, search: () => ({ text: "saved block" }) };
  const component = new CompactMessage(source, () => "12:34:56", () => theme, () => 0, () => true, () => {});
  component.prepare(80, false);
  const copied: unknown[] = [];
  const index: any = { beginFrame() {}, entries: () => [entry], copy: (candidate: any, width: number) => { copied.push([candidate, width]); return "saved block"; } };
  const tree = new GuiTree(() => index, () => 80, () => "", () => [{ kind: "body", source, entry, component, depth: 0, turn: 1 }]);
  const stream = tree.open("activity"), snap = stream.snapshot()[0];
  if (snap.t !== "snap") throw new Error("expected snapshot");
  expect(snap.items[0].k).toBe("rows");
  const response = stream.bodies(17, [snap.items[0].id], true);
  expect(response).toMatchObject({ t: "bodies", rq: 17, bodies: { [snap.items[0].id]: { t: "saved block" } } });
  expect(copied).toEqual([[entry, 80]]);
  component.dispose();
});
