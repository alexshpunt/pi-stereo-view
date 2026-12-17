import type { Component } from "@earendil-works/pi-tui";
import { CompactTool } from "./compact-tools.ts";
import type { ContentEntry } from "./content.ts";
import type { NativeProjectionNode } from "./native.ts";
import { NestedTree } from "./nested-tree.ts";
import { CompactMessage } from "./timestamps.ts";

/** One visible node of the native transcript. Component and actions stay in Pi. */
export interface GuiProjectionRow {
  id: string;
  kind: NativeProjectionNode["kind"] | "output" | "notice";
  entry: ContentEntry;
  component: Component;
  depth: number;
  turn: number;
  turnStyle?: NativeProjectionNode["turnStyle"];
  header?: ReturnType<CompactTool["projection"]>;
  message?: ReturnType<CompactMessage["projection"]>;
  activateCopy?: () => void;
  activateGoTo?: () => void;
  activate?: () => void;
  activateClock?: () => void;
}

/** Assign stable wire identities without deciding visibility or disclosure independently. */
export class GuiProjection {
  private readonly ids = new WeakMap<Component, Map<string, string>>();
  private next = 0;
  private readonly pane: string;

  constructor(pane: string) { this.pane = pane; }

  scan(nodes: readonly NativeProjectionNode[]): GuiProjectionRow[] {
    const rows: GuiProjectionRow[] = [];
    const occurrences = new Map<Component, Map<string, number>>();
    const add = (source: Component, key: string, row: Omit<GuiProjectionRow, "id">): void => {
      let counts = occurrences.get(source);
      if (!counts) occurrences.set(source, counts = new Map());
      const ordinal = counts.get(key) ?? 0;
      counts.set(key, ordinal + 1);
      key += `:${ordinal}`;
      let keys = this.ids.get(source);
      if (!keys) this.ids.set(source, keys = new Map());
      let id = keys.get(key);
      if (!id) { id = `${this.pane[0]}p${(++this.next).toString(36)}`; keys.set(key, id); }
      rows.push({ id, ...row });
    };
    const controls = (component: Component) => component instanceof CompactTool ? {
      header: component.projection(),
      activate: () => component.activate(),
      activateClock: () => component.activateClock(),
    } : component instanceof CompactMessage ? {
      message: component.projection(),
      activateCopy: () => component.activateCopy(),
      activateGoTo: () => component.activateGoTo(),
    } : {};
    for (const node of nodes) {
      if (node.kind === "tree" && node.component instanceof NestedTree) {
        for (const child of node.component.projection()) {
          const source = child.source ?? node.source;
          add(source, `nested:${child.kind}:${child.key ?? ""}`, {
            kind: child.kind, entry: child.entry ?? node.entry, component: child.component,
            depth: node.depth + child.depth, turn: node.turn, turnStyle: node.turnStyle, ...controls(child.component),
          });
        }
      } else {
        add(node.source, node.kind, { kind: node.kind, entry: node.entry, component: node.component,
          depth: node.depth, turn: node.turn, turnStyle: node.turnStyle, ...controls(node.component) });
      }
    }
    return rows;
  }
}
