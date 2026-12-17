import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";

const imagePlacement = (line: string): boolean => line.includes("\x1b_G") || line.includes("\x1b]1337;File=");

function nativeLines(component: Component, width: number): readonly string[] {
  const lines = component.render(width);
  const tool = component as Component & {
    toolDefinition?: { renderShell?: string; renderCall?: unknown; renderResult?: unknown };
    selfRenderHeight?: number;
  };
  const definition = tool.toolDefinition;
  const height = tool.selfRenderHeight;
  if (component.constructor.name !== "ToolExecutionComponent" || definition?.renderShell !== "self" ||
    typeof definition.renderCall !== "function" || typeof definition.renderResult !== "function" ||
    typeof height !== "number" || !Number.isInteger(height) || height < 0) return lines;
  // Native self shells prepend one row, then append result images outside the custom UI.
  // An intentionally empty custom UI must not be made visible by those automatic images.
  const content = height ? lines.slice(1, height + 1) : [];
  return content.some(line => imagePlacement(line) || stripTerminalSequences(line).trim().length > 0) ? lines : [];
}

interface Subscription {
  original: Component["invalidate"];
  own?: PropertyDescriptor;
  wrapped: Component["invalidate"];
  listeners: Set<() => void>;
}
const subscriptions = new WeakMap<Component, Subscription>();

function subscribe(component: Component, changed: () => void): (() => void) | undefined {
  let entry = subscriptions.get(component);
  if (entry && component.invalidate !== entry.wrapped) return undefined;
  if (!entry) {
    const original = component.invalidate;
    const listeners = new Set<() => void>();
    const wrapped = function (this: Component): void {
      for (const listener of listeners) listener();
      original.call(this);
    };
    const own = Object.getOwnPropertyDescriptor(component, "invalidate");
    try { component.invalidate = wrapped; }
    catch { return undefined; }
    entry = { original, own, wrapped, listeners };
    subscriptions.set(component, entry);
  }
  entry.listeners.add(changed);
  const subscribed = entry;
  return () => {
    subscribed.listeners.delete(changed);
    if (subscribed.listeners.size) return;
    if (component.invalidate === subscribed.wrapped) {
      if (subscribed.own) Object.defineProperty(component, "invalidate", subscribed.own);
      else Reflect.deleteProperty(component, "invalidate");
    }
    subscriptions.delete(component);
  };
}

// Native setters can rebuild children or clear Text/Markdown caches without calling invalidate.
// Custom renderer state follows invalidate instead.
const inputs = ["text", "paddingX", "paddingY", "customBgFn", "bgFn", "theme", "cachedText", "cachedWidth", "cachedLines"];
const shellInputs = ["lastMessage", "args", "result", "isPartial", "expanded", "outputPad",
  "hideComponent", "showImages", "imageWidthCells"];
/** Push the native shell inputs of one block; offscreen blocks compare these instead of a deep check. */
export function pushShellInputs(component: Component, into: unknown[]): void {
  for (const key of shellInputs) into.push(Reflect.get(component, key));
}
/** Whether two input lists hold the same values in the same order, compared by identity. */
export function sameValues<T>(a: readonly T[] | undefined, b: readonly T[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
}
interface NodeLinks {
  children?: Component[];
  child?: Component;
  wrapped?: Component;
}
interface NodeState extends NodeLinks {
  component: Component;
  render: Component["render"];
  box: boolean;
  background: unknown;
  values: unknown[];
  members: Component[];
}
interface State { nodes: NodeState[]; shell: unknown[] }

function isBox(component: Component): boolean {
  for (let prototype = Object.getPrototypeOf(component); prototype; prototype = Object.getPrototypeOf(prototype)) {
    if (prototype.constructor?.name === "Box") return true;
  }
  return false;
}

function background(component: Component): unknown {
  const color = Reflect.get(component, "bgFn") as ((text: string) => string) | undefined;
  return color?.("test");
}

function components(root: Component, links?: NodeLinks[]): Component[] {
  const seen = new Set<Component>();
  const nodes: Component[] = [];
  const visit = (component: Component): void => {
    if (seen.has(component)) return;
    seen.add(component);
    const index = nodes.length;
    nodes.push(component);
    const children = Reflect.get(component, "children") as Component[] | undefined;
    if (Array.isArray(children)) for (const child of children) if (child && typeof child.render === "function") visit(child);
    const child = Reflect.get(component, "child") as Component | undefined;
    if (child && typeof child.render === "function") visit(child);
    const wrapped = Reflect.get(component, "component") as Component | undefined;
    if (wrapped && typeof wrapped.render === "function") visit(wrapped);
    if (links) links[index] = { children, child, wrapped };
  };
  visit(root);
  return nodes;
}

function snapshot(root: Component, nodes: Component[], links: NodeLinks[]): State {
  return {
    nodes: nodes.map((component, index) => {
      const { children, child, wrapped } = links[index];
      const box = isBox(component);
      return { component, render: component.render, values: inputs.map(key => Reflect.get(component, key)),
        box, background: box ? background(component) : undefined, children,
        members: Array.isArray(children) ? children.slice() : [], child, wrapped };
    }),
    shell: shellInputs.map(key => Reflect.get(root, key)),
  };
}

function matches(root: Component, state: State): boolean {
  for (let index = 0; index < shellInputs.length; index++) {
    if (Reflect.get(root, shellInputs[index]) !== state.shell[index]) return false;
  }
  for (const node of state.nodes) {
    const { component } = node;
    if (component.render !== node.render || component.invalidate !== subscriptions.get(component)?.wrapped ||
      Reflect.get(component, "child") !== node.child || Reflect.get(component, "component") !== node.wrapped ||
      (node.box && background(component) !== node.background)) return false;
    for (let index = 0; index < inputs.length; index++) {
      if (Reflect.get(component, inputs[index]) !== node.values[index]) return false;
    }
    const children = Reflect.get(component, "children") as Component[] | undefined;
    if (children !== node.children) return false;
    if (Array.isArray(children)) {
      if (children.length !== node.members.length) return false;
      for (let index = 0; index < children.length; index++) {
        if (children[index] !== node.members[index]) return false;
      }
    }
  }
  return true;
}

/**
 * Reuse a native block by width, theme, shell inputs and component invalidation.
 * Native state changes must invalidate before requesting a frame. Images and
 * unobservable components always render. Dispose restores subscribed methods.
 */
export class NativeRenderCache {
  private invalidations = 0;
  private outputVersion = 0;
  private imagePlacement = false;
  private readonly changed = (): void => { this.invalidations++; this.cached = undefined; this.notify?.(); };
  private readonly watched = new Map<Component, () => void>();
  private cached?: { width: number; theme: object; state: State; lines: readonly string[] };

  private readonly component: Component;
  private readonly notify?: () => void;

  /** notify runs when an observed native node invalidates, before the next render. */
  constructor(component: Component, notify?: () => void) {
    this.component = component;
    this.notify = notify;
  }

  /** Changes after each native render, even when it reuses a mutable row array. */
  get version(): number { return this.outputVersion; }

  /** Changes whenever an observed native node invalidates; cheap to compare for offscreen blocks. */
  get revision(): number { return this.invalidations; }

  /** Whether the latest native output contains placement-dependent image rows. */
  get hasImagePlacement(): boolean { return this.imagePlacement; }

  private watch(nodes: Component[]): boolean {
    let observable = true;
    let presentCount = 0;
    // Graph collection already deduplicates nodes. Count owned entries during observation.
    for (const component of nodes) {
      if (!this.watched.has(component)) {
        const stop = subscribe(component, this.changed);
        if (stop) { this.watched.set(component, stop); presentCount++; }
        else observable = false;
      } else {
        presentCount++;
        if (component.invalidate !== subscriptions.get(component)?.wrapped) observable = false;
      }
    }
    // Only changed sets need a membership index and a scan for removed observers.
    if (this.watched.size !== presentCount) {
      const present = new Set(nodes);
      for (const [component, stop] of this.watched) if (!present.has(component)) {
        stop();
        this.watched.delete(component);
      }
    }
    return observable;
  }

  /** Render current native state, or reuse only an unchanged, observable block. */
  render(width: number, theme: object): readonly string[] {
    const cached = this.cached;
    if (cached?.width === width && cached.theme === theme && matches(this.component, cached.state)) return cached.lines;
    this.cached = undefined;
    const initial = components(this.component);
    const observed = this.watch(initial);
    const before = this.invalidations;
    const lines = nativeLines(this.component, width);
    this.outputVersion++;
    this.imagePlacement = lines.some(imagePlacement);
    const links: NodeLinks[] = [];
    const after = components(this.component, links);
    const stableGraph = initial.length === after.length &&
      after.every((component, index) => component === initial[index]);
    // Stable trees already have subscriptions; rendering can still replace a wrapper.
    const observable = stableGraph ? observed && after.every(component =>
      component.invalidate === subscriptions.get(component)?.wrapped) : this.watch(after);
    // A newly created child could invalidate during its first render, before observation.
    if (observable && stableGraph && this.invalidations === before && !this.imagePlacement) {
      this.cached = { width, theme, state: snapshot(this.component, after, links), lines };
    }
    return lines;
  }

  /** Clear output and remove only this cache's native invalidation subscribers. */
  dispose(): void {
    this.cached = undefined;
    for (const stop of this.watched.values()) stop();
    this.watched.clear();
  }
}
