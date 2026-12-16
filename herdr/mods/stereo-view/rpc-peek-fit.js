/** Coalesce natural-height reports until the view's next render. */
export class PeekFit {
  constructor(send, wake) {
    this.send = send;
    this.wake = wake;
    this.pending = undefined;
    this.last = undefined;
    this.closed = false;
  }

  measure(height) {
    if (this.closed || !Number.isFinite(height) || height <= 0 || height === this.pending || (this.pending === undefined && height === this.last)) return;
    const needsWake = this.pending === undefined && height !== this.last;
    this.pending = height;
    if (needsWake) this.wake();
  }

  flush() {
    const height = this.pending;
    this.pending = undefined;
    if (this.closed || height === undefined || height === this.last) return;
    this.last = height;
    this.send(height);
  }

  close() {
    this.closed = true;
    this.pending = undefined;
  }
}
