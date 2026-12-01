// Fetch raw replies only for the existing viewport buffer. Keep the last complete
// result on screen while the next streamed revision is in flight.
const FETCH_LIMIT = 4;
const REPLY_FONT = "Arial";

export class RichReplies {
  constructor(view, notify) {
    this.view = view;
    this.notify = notify;
    this.entries = new Map();
    this.pending = 0;
  }

  get(id) { return this.entries.get(id)?.markdown; }

  reset() {
    let heightsChanged = false;
    for (const id of this.entries.keys()) heightsChanged = this.view.layout.setRichRows(id, null) || heightsChanged;
    this.entries.clear();
    return heightsChanged;
  }

  sync(epoch) {
    let heightsChanged = false;
    if (this.epoch !== epoch) {
      heightsChanged = this.reset();
      this.epoch = epoch;
    }
    const { view } = this;
    for (const id of this.entries.keys()) {
      if (view.inBuffer(id)) continue;
      heightsChanged = view.layout.setRichRows(id, null) || heightsChanged;
      this.entries.delete(id);
    }
    const { first, last } = view.buffer;
    const visible = view.layout.locate(view.top).index;
    for (const [from, to] of [[visible, last], [first, visible - 1]]) {
      for (let i = from; i <= to && this.pending < FETCH_LIMIT; i++) {
        const item = view.model.items[i];
        if (item?.k !== "md" || !item.m?.projected) continue;
        const previous = this.entries.get(item.id);
        if (previous?.item === item || previous?.pending) continue;
        this.fetch(item, previous?.markdown);
      }
    }
    return heightsChanged;
  }

  fetch(item, markdown) {
    const { view } = this;
    const entry = { item, markdown, pending: true };
    this.entries.set(item.id, entry);
    this.pending++;
    view.client.replyMarkdown(item.id).then(result => {
      this.pending--;
      if (this.entries.get(item.id) === entry) {
        entry.pending = false;
        entry.markdown = result;
        if (!result) view.layout.setRichRows(item.id, null);
      }
      this.notify();
    });
  }
}

/** Port the stand's selectable, proportional native TextView with static code. */
export function replyMarkdown(TextView, id, source, fontSize) {
  return TextView.markdown(id, source).raw_html(false).static_code(true)
    .selectable(true).scrollable(false).font_family(REPLY_FONT).text_size(fontSize).w_full();
}
