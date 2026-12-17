const IDLE_MS = 5_000;
const TRIM_INTERVAL_MS = 1_500;
const FADE_MS = 450;
const FRAME_MS = 16;

/**
 * The state of one live strip. The renderer owns the six-row clipping and
 * supplies the index of the first item at least partly visible in that clip.
 * Call update on content/hover changes and at nextAt, using a monotonic clock.
 * `activity` is a stable primitive which changes when streamed text grows.
 */
export class WorkStrip {
  constructor() {
    this.ids = undefined;
    this.activity = undefined;
    this.start = 0;
    this.time = 0;
    this.lastNow = undefined;
    this.hovered = false;
    this.nextTrim = IDLE_MS;
    this.fade = undefined;
  }

  update({ ids, activity, now, hovered, visibleStart }) {
    if (this.lastNow !== undefined && !this.hovered) this.time += Math.max(0, now - this.lastNow);
    this.lastNow = now;
    this.hovered = hovered;

    const changedItems = this.ids !== undefined &&
      (ids.length !== this.ids.length || ids.some((id, index) => id !== this.ids[index]));
    const changedText = this.ids !== undefined && activity !== this.activity;
    if (changedItems || changedText) {
      if (changedItems) this.start = 0;
      this.fade = undefined;
      this.nextTrim = this.time + IDLE_MS;
    }
    this.ids = [...ids];
    this.activity = activity;
    this.start = Math.min(this.start, Math.max(0, ids.length - 1));

    if (!hovered && this.fade && this.time >= this.fade.started + FADE_MS) {
      this.start = this.fade.index + 1;
      this.nextTrim = Math.max(this.fade.started + TRIM_INTERVAL_MS, this.time + TRIM_INTERVAL_MS - FADE_MS);
      this.fade = undefined;
    }
    if (!hovered && !this.fade && this.time >= this.nextTrim && this.start < ids.length - 1) {
      this.start = Math.max(this.start, Math.min(visibleStart, ids.length - 1));
      if (this.start < ids.length - 1) this.fade = { index: this.start, started: this.time };
    }

    const fraction = this.fade ? Math.min(1, (this.time - this.fade.started) / FADE_MS) : 0;
    const progress = fraction * fraction * (3 - 2 * fraction);
    let nextAt;
    if (!hovered && this.fade) nextAt = now + Math.min(FRAME_MS, FADE_MS - (this.time - this.fade.started));
    else if (!hovered && this.start < ids.length - 1) nextAt = now + Math.max(0, this.nextTrim - this.time);
    return { start: this.start, fading: this.fade?.index ?? null, progress, nextAt };
  }
}
