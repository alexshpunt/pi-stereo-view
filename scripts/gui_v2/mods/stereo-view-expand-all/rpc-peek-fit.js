/** Coalesce natural-height and optional natural-width reports until the view's next render. */
export class PeekFit {
  constructor(send, wake) {
    this.send = send;
    this.wake = wake;
    this.pending = undefined;
    this.lastHeight = undefined;
    this.lastWidth = undefined;
    this.closed = false;
  }

  measure(height, width) {
    if (this.closed || !Number.isFinite(height) || height <= 0) return;
    if (width !== undefined && (!Number.isFinite(width) || width <= 0)) return;
    if (this.pending && this.pending.height === height && this.pending.width === width) return;
    if (this.pending === undefined && height === this.lastHeight && width === this.lastWidth) return;
    const needsWake = this.pending === undefined && (height !== this.lastHeight || width !== this.lastWidth);
    this.pending = { height, width };
    if (needsWake) this.wake();
  }

  flush() {
    const pending = this.pending;
    this.pending = undefined;
    if (this.closed || pending === undefined) return;
    if (pending.height === this.lastHeight && pending.width === this.lastWidth) return;
    this.lastHeight = pending.height;
    this.lastWidth = pending.width;
    this.send(pending.height, pending.width);
  }

  close() {
    this.closed = true;
    this.pending = undefined;
  }
}
