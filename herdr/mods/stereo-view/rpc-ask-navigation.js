// Navigation is a picture of the open forms advertised by each terminal, not the authority for their contents.
// A form is identified by both terminal and flowId; different terminals can use the same flowId.

const sameAsk = (a, b) => !!a && !!b && a.terminal === b.terminal && a.flowId === b.flowId;
const time = value => Number.isFinite(value) ? value
  : typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
const valid = form => typeof form?.flowId === "string" && !!form.flowId && Number.isFinite(time(form.createdAt));

/** Prefer the sidebar's full-tree order. Without its shared picture, keep host terminal order stable across peeks. */
export function openAskNavigation(terminals, _currentTerminal, tree) {
  if (tree !== undefined && tree !== null) {
    if (tree?.version !== 1 || !Array.isArray(tree.forms)) return [];
    return tree.forms.filter(form => form?.kind === "ask" && typeof form.terminal === "string" && form.terminal && valid(form))
      .map(form => ({ terminal: form.terminal, flowId: form.flowId, title: typeof form.title === "string" && form.title ? form.title : "Questions", createdAt: form.createdAt }));
  }
  if (!Array.isArray(terminals)) return [];
  const result = [];
  for (const terminal of terminals) {
    if (typeof terminal?.address !== "string" || !terminal.address) continue;
    let label;
    try { label = JSON.parse(terminal.labels?.["pi.ask.open"]); } catch { continue; }
    if (label?.version !== 1 || !Array.isArray(label.forms)) continue;
    const forms = label.forms.filter(valid)
      .map(form => ({ terminal: terminal.address, flowId: form.flowId, title: typeof form.title === "string" && form.title ? form.title : "Questions", createdAt: form.createdAt }));
    forms.sort((a, b) => time(a.createdAt) - time(b.createdAt) || (a.flowId < b.flowId ? -1 : a.flowId > b.flowId ? 1 : 0));
    result.push(...forms);
  }
  return result;
}

/** A live targeted form is navigable even before its metadata reaches the tree. */
export function includeCurrentAsk(list, current, flow) {
  if (!flow || !current?.terminal || !current.flowId || list.some(item => sameAsk(item, current))) return list;
  // Its position among the advertised forms is unknown; do not invent an order.
  return [{ terminal: current.terminal, flowId: current.flowId, title: flow.title ?? "Questions", createdAt: flow.createdAt }];
}

/** Move through a supplied ordering without wrapping. */
export function adjacentAsk(list, current, direction) {
  if (!Array.isArray(list) || (direction !== -1 && direction !== 1)) return null;
  const index = list.findIndex(item => sameAsk(item, current));
  return index < 0 ? null : list[index + direction] ?? null;
}

/** Resolve a closed form against its old ordering and the latest set of open forms. */
export function askAfterClose(snapshot, remaining, closed) {
  if (!Array.isArray(snapshot) || !Array.isArray(remaining)) return null;
  const index = snapshot.findIndex(item => sameAsk(item, closed));
  if (index < 0) return null;
  for (let i = index + 1; i < snapshot.length; i++) {
    const match = remaining.find(item => sameAsk(item, snapshot[i]));
    if (match) return match;
  }
  for (let i = index - 1; i >= 0; i--) {
    const match = remaining.find(item => sameAsk(item, snapshot[i]));
    if (match) return match;
  }
  return null;
}
