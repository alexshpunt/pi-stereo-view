// Diagram work belongs to the existing reply viewport, not to the transcript length.
const WIDTH_SETTLE_MS = 140;
const BUSY_RETRY_MS = 200;
const MAX_IN_FLIGHT = 2;
const MAX_SLOTS = 64;
const MAX_SIDE = 1600;
const MAX_ASSET_SIDE = 8192;
const DEFAULT_HEIGHT = 280;

const slotKey = (id, block) => JSON.stringify([id, block.from, block.hash]);

// Host colors may be #rrggbbaa, particularly the chart's thin grid line.
function color(value, background) {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value)) return background;
  if (value.length === 7) return value.toLowerCase();
  const alpha = parseInt(value.slice(7, 9), 16) / 255;
  return "#" + [1, 3, 5].map(i => {
    const fg = parseInt(value.slice(i, i + 2), 16), bg = parseInt(background.slice(i, i + 2), 16);
    return Math.round(bg * (1 - alpha) + fg * alpha).toString(16).padStart(2, "0");
  }).join("");
}

export function diagramColors(theme) {
  const background = color(theme.background, "#ffffff");
  const foreground = color(theme.foreground, "#19191c");
  const accent = color(theme.accent, foreground);
  const category = [...new Set([accent, ...["ansi6", "ansi2", "ansi5", "ansi3", "ansi1", "ansi4"]
    .filter(role => typeof theme[role] === "string")
    .map(role => color(theme[role], accent))])];
  return { background, foreground, muted: color(theme.muted, foreground), border: color(theme.border, foreground), accent, category };
}

export function diagramFonts(type, legacy = false) {
  const role = name => {
    const { family, sizeDip, weight } = type.roles[name];
    return { family, sizeDip, weight };
  };
  return {
    label: role(legacy ? "legacy.stereoDiagramLabel" : "chat.body"),
    title: role(legacy ? "legacy.stereoDiagramTitle" : "chat.h3"),
    legacy,
  };
}

export function diagramBox(block, available, asset) {
  const width = Math.min(available, block.width ?? MAX_SIDE);
  if (!asset) return { width, height: block.height ?? DEFAULT_HEIGHT };
  const scale = Math.min(1, width / asset.w, (block.height ?? MAX_SIDE) / asset.h);
  return { width: asset.w * scale, height: asset.h * scale };
}

function validAsset(asset) {
  return asset && asset.mime === "image/svg+xml" && typeof asset.id === "string" && /^[0-9a-f]{64}$/.test(asset.id) &&
    [asset.w, asset.h].every(side => typeof side === "number" && Number.isFinite(side) && side >= 1 && side <= MAX_ASSET_SIDE);
}

export class ReplyDiagrams {
  constructor(client, notify) {
    this.client = client;
    this.notify = notify;
    this.slots = new Map();
    this.inFlight = 0;
  }

  clear() { this.slots.clear(); }

  /** The new SVG replaces the old one only once the image cache can draw it. */
  get(id, block, palette) {
    const slot = this.slots.get(slotKey(id, block));
    if (!slot) return undefined;
    if (slot.error && slot.palette === palette && slot.display?.palette !== palette) return { error: slot.error };
    return slot.display?.palette === palette ? { path: slot.display.path, asset: slot.display.asset } : undefined;
  }

  /** Each visible or nearby closed block has a stable, bounded cache slot. */
  sync(jobs, available, theme, fonts, schedule, stage, now = Date.now()) {
    if (!this.client.supportsReplyDiagrams) return false;
    let changed = false;
    const colors = diagramColors(theme);
    const palette = JSON.stringify(colors);
    const width = Math.max(1, Math.min(MAX_SIDE, Math.floor(available)));
    if (this.width !== width) {
      this.settleAt = this.width === undefined ? now : now + WIDTH_SETTLE_MS;
      this.width = width;
    }
    let nextWake = Infinity;
    for (const { id, block } of jobs.slice(0, MAX_SLOTS)) {
      if (!block.closed) continue;
      const slotId = slotKey(id, block);
      const existing = this.slots.get(slotId);
      const slot = existing ?? {};
      const fit = Math.min(width, block.width ?? MAX_SIDE);
      const key = JSON.stringify([fit, block.height, palette, fonts]);
      if (slot.key !== key) {
        slot.key = key;
        slot.palette = palette;
        slot.requestKey = undefined;
        slot.candidate = undefined;
        slot.error = undefined;
        slot.retryAt = undefined;
      }
      this.slots.delete(slotId);
      this.slots.set(slotId, slot);
      if (this.slots.size > MAX_SLOTS) this.slots.delete(this.slots.keys().next().value);
      if (slot.candidate) {
        const local = stage(slot.candidate);
        if (local?.path) {
          if (slot.display?.path !== local.path || slot.display?.palette !== palette) changed = true;
          slot.display = { path: local.path, asset: slot.candidate, palette };
          slot.error = undefined;
        } else if (local?.retryAt > now) nextWake = Math.min(nextWake, local.retryAt);
        else if (local?.failed && !slot.error) { slot.error = "Could not load the rendered diagram"; changed = true; }
      }
      if (slot.requestKey === key) continue;
      const at = Math.max(this.settleAt, slot.retryAt ?? 0);
      if (at > now) { nextWake = Math.min(nextWake, at); continue; }
      if (this.inFlight >= MAX_IN_FLIGHT) continue;
      slot.requestKey = key;
      this.inFlight++;
      this.client.replyDiagram(id, block, fit, { ...colors, fonts }).then(result => {
        this.inFlight--;
        if (this.slots.get(slotId) === slot && slot.key === key) {
          if (result?.busy) {
            slot.requestKey = undefined;
            slot.retryAt = Date.now() + BUSY_RETRY_MS;
          } else if (validAsset(result?.asset)) slot.candidate = result.asset;
          else slot.error = typeof result?.error === "string" && result.error.length <= 120 ? result.error : "Could not render this diagram";
        }
        this.notify();
      });
    }
    if (nextWake < Infinity && (this.wakeAt === undefined || nextWake < this.wakeAt)) {
      this.wakeAt = nextWake;
      schedule(Math.max(1, nextWake - now), () => {
        if (this.wakeAt !== nextWake) return;
        this.wakeAt = undefined;
        this.notify();
      });
    }
    return changed;
  }
}
