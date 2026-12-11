// Only slots in the existing rich-reply buffer have records. Native states and
// HTML requests have separate, much smaller limits, including for a tall reply.

const NATIVE_LIMIT = 8;
const REQUEST_LIMIT = 2;
const MAX_HTML = 128 * 1024;
export const REPLY_PART_GAP = 6;

function entryKey(reply) {
  const { liveSession, liveEntry } = reply;
  return [liveSession, liveEntry].every(id => typeof id === "string" && id.length > 0 && id.length <= 128)
    ? JSON.stringify([liveSession, liveEntry]) : null;
}

export function livePageHeight(declared, reported, viewport) {
  return Number.isFinite(reported) && reported > 0 && viewport > 0
    ? Math.max(1, Math.min(Math.ceil(reported), Math.floor(viewport * 0.8))) : declared;
}

export function livePageProximity(top, height, offset, viewport) {
  const distance = Math.max(offset - top - height, top - offset - viewport, 0);
  return { distance, near: distance <= viewport, retain: distance <= 2 * viewport };
}

/** Native Markdown code panels omit the info string (including a file-only fence's path). */
export function liveSourceMarkdown(source) {
  let fenceLength = 3;
  for (const run of source.matchAll(/^ {0,3}(`{3,})[\t ]*$/gm)) fenceLength = Math.max(fenceLength, run[1].length + 1);
  const fence = "`".repeat(fenceLength);
  return `${fence}\n${source.trimEnd()}\n${fence}`;
}

export class ReplyLivePages {
  constructor(client, browser, notify) {
    this.client = client;
    this.browser = browser;
    this.notify = notify;
    this.rows = new Map();
    this.loaded = new Set();
    this.pending = 0;
    this.generation = 0;
  }

  /** Prepare render data only. Window-scoped native calls belong to update(), not the list renderer. */
  prepare(id, reply, parts, header, gap = REPLY_PART_GAP, geometry) {
    const previous = this.rows.get(id);
    if (previous?.reply === reply) {
      previous.header = header;
      if (previous.geometry !== geometry) {
        previous.geometry = geometry;
        previous.serial = ++this.generation;
      }
      return previous;
    }
    const lastPage = parts.findLastIndex(part => part.livePage);
    if (lastPage < 0) return null;
    const identity = entryKey(reply);
    const slots = new Map();
    const byKey = new Map();
    for (let i = 0; i <= lastPage; i++) {
      const spec = parts[i].livePage;
      if (!spec) continue;
      const key = JSON.stringify([identity, spec.id, spec.hash]);
      const slot = previous?.byKey.get(key) ?? { height: spec.height };
      slot.spec = spec;
      slot.position = i;
      slots.set(i, slot);
      byKey.set(key, slot);
    }
    const row = { id, reply, identity, header, gap, geometry, slots, byKey, lastPage, measured: new Map(), serial: ++this.generation };
    this.rows.set(id, row);
    return row;
  }

  measure(row, index, height, serial = row.serial) {
    if (this.rows.get(row.id) === row && serial === row.serial && Number.isFinite(height) && height >= 0) {
      row.measured.set(index, height);
    }
  }

  /** Forget late HTML when the slot is no longer in scope. In-flight requests still count toward the limit. */
  stop(slot) {
    slot.request = null;
    slot.html = undefined;
    if (!this.loaded.delete(slot)) return false;
    const state = slot.state;
    slot.state = null;
    slot.near = false;
    try { state.unload(); } catch { /* the native window may already be closing */ }
    return true;
  }

  hide(clear = false) {
    let changed = false;
    for (const slot of this.loaded) changed = this.stop(slot) || changed;
    for (const row of this.rows.values()) for (const slot of row.slots.values()) this.stop(slot);
    if (clear) this.rows.clear();
    return changed;
  }

  request(row, slot) {
    const token = {};
    slot.request = token;
    this.pending++;
    this.client.replyLivePage(row.id, slot.spec).then(result => {
      if (slot.request !== token) return;
      if (typeof result?.html === "string" && result.html.length > 0 && result.html.length <= MAX_HTML) slot.html = result.html;
      else slot.error = true;
    }).catch(() => {
      if (slot.request === token) slot.error = true;
    }).finally(() => {
      this.pending--;
      if (slot.request === token) {
        slot.request = null;
        this.notify();
      }
    });
  }

  load(row, slot) {
    try {
      const { liveSession, liveEntry } = row.reply;
      slot.state = this.browser.LivePageState(liveSession, liveEntry, slot.spec.id, slot.html);
      this.loaded.add(slot);
      slot.state.setNear(true);
      slot.state.load();
      slot.near = true;
      slot.html = undefined;
    } catch {
      this.stop(slot);
      slot.error = true;
    }
  }

  /** Locate each page, not its containing reply: one reply may span many screens. */
  update(offset, viewport, placement, adjustAnchor) {
    if (!(viewport > 0)) return this.hide();
    const eligible = [];
    let changed = false;
    for (const [id, row] of this.rows) {
      const bounds = placement(id, row.reply);
      if (!bounds) {
        for (const slot of row.slots.values()) changed = this.stop(slot) || changed;
        this.rows.delete(id);
        continue;
      }
      let top = bounds.top + row.header;
      for (let i = 0; i <= row.lastPage; i++) {
        const slot = row.slots.get(i);
        const failure = slot && (slot.error || (!bounds.streaming && (!slot.spec.closed || !row.identity)));
        const height = slot && !failure ? slot.height : row.measured.get(i);
        if (height === undefined) break; // an earlier part has not been measured at this width yet
        if (slot && !failure) {
          const proximity = livePageProximity(top, height, offset, viewport);
          if (row.identity && slot.spec.closed && (proximity.near || (slot.state && proximity.retain))) {
            eligible.push({ row, slot, ...proximity });
          }
          if (slot.state && proximity.retain) {
            try {
              if (slot.state.error()) throw new Error("Native live page failed");
              const reported = slot.state.height();
              if (Number.isFinite(reported) && reported > 0) slot.reported = reported;
            } catch {
              this.stop(slot);
              slot.error = true;
              changed = true;
            }
          }
          const next = livePageHeight(slot.spec.height, slot.reported, viewport);
          if (height !== next) {
            if (top + height <= offset) adjustAnchor?.(id, next - height);
            slot.height = next;
            changed = true;
          }
        }
        // Use the previous layout for all comparisons until this frame is drawn.
        top += height + row.gap;
      }
    }
    // A visible page takes precedence over offscreen residents under load.
    eligible.sort((a, b) => a.distance - b.distance || Number(!!b.slot.state) - Number(!!a.slot.state));
    const selected = eligible.slice(0, NATIVE_LIMIT).filter(({ slot }) => !slot.error);
    const keep = new Set(selected.map(({ slot }) => slot));
    for (const slot of this.loaded) if (!keep.has(slot)) changed = this.stop(slot) || changed;
    for (const row of this.rows.values()) for (const slot of row.slots.values()) if (!keep.has(slot)) this.stop(slot);
    for (const { row, slot, near } of selected) {
      if (slot.state) {
        if (slot.near !== near) {
          try {
            slot.state.setNear(near);
            slot.near = near;
          } catch {
            this.stop(slot);
            slot.error = true;
            changed = true;
          }
        }
      } else if (slot.html !== undefined) {
        this.load(row, slot);
        changed = true;
      } else if (!slot.request && this.pending < REQUEST_LIMIT) {
        this.request(row, slot);
      }
    }
    return changed;
  }
}
