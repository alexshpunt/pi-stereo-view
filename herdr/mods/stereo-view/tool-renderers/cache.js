// The broker bounds the projected payload to about 256 KiB. Keep a small hot
// set per connection so opening, folding and scrolling reuse that projection.
const HOT_CALLS = 24;

export class ToolDetailsCache extends Map {
  constructor(limit = HOT_CALLS) {
    super();
    this.limit = limit;
  }

  get(id) {
    const slot = super.get(id);
    if (slot !== undefined) {
      this.delete(id);
      super.set(id, slot);
    }
    return slot;
  }

  set(id, slot) {
    this.delete(id);
    super.set(id, slot);
    if (this.size > this.limit) this.delete(this.keys().next().value);
    return this;
  }
}
