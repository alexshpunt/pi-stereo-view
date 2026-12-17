// Moving answer images between the form and the extension (LPT-2301, slice C; ask bridge v1 "Images"). No drawing.
//
// Four things happen here, each bounded and each safe to repeat:
//   - paste:  the extension reads the clipboard image on Pi's machine and stages it (`image-paste`, one image per name the view makes;
//             the same name again is the lost reply and never reads the clipboard twice);
//   - upload: this view holds the bytes (a view that read them itself) and sends them in chunks of at most 64 KiB of base64
//             (`image`, idempotent per chunk, so a chunk whose reply was lost is simply sent again);
//   - drop:   the reader removed an image (`image-drop`, best effort: a staged image that is never dropped goes with its flow);
//   - thumbnails: the picture of a staged image for the tile and the preview, published to the App's image cache from bytes this
//             view already holds or read back with `image-read` (after a reload the bytes are only in the extension).
//
// Image bytes may be private: nothing here logs or traces them, errors carry words, never data.
import { IMAGE_LIMITS, IMAGE_TYPES, decodedBytes } from "./rpc-ask-images.js";

const RETRIES = 2;
const RETRY_MS = [400, 1200];
const READS_AT_ONCE = 2;
/** Base64 characters kept in memory for uploads that may still need a retry. */
const KEEP_CHARS = Math.ceil((IMAGE_LIMITS.answerBytes / 3) * 4);

const wording = {
  "no-image": "The clipboard holds no image.",
  "bad-request": "That image cannot be used.",
  "too-large": "That image is too large.",
  "too-many": "This form already holds as many images as it can.",
  closed: "This form has ended.",
  "not-connected": "Not connected to Pi. Nothing was sent.",
  busy: "Pi is busy. Try again.",
};

/** A reader-facing sentence for a refused call. */
export function imageError(reply, fallback = "The image could not be added.") {
  if (reply === null || reply === undefined || reply?.error?.code === "unknown-outcome") return "Pi did not confirm the image. Check the form and try again.";
  const code = reply?.error?.code;
  if (code === "clipboard-failed") return String(reply.error.message ?? fallback).slice(0, 200);
  return wording[code] ?? fallback;
}

const uncertain = reply => reply === null || reply === undefined || reply?.error?.code === "unknown-outcome";

export class AskImages {
  /**
   * @param {{ call: (name: string, fields: object) => Promise<object | null>, wake: () => void,
   *   publish: (sha256: string, mimeType: string, base64: string) => Promise<{ path: string }>,
   *   collect: (read: (offset: number) => Promise<object>) => Promise<string>,
   *   after?: (ms: number, task: () => void) => void, newId?: () => string }} options
   */
  constructor({ call, wake, publish, collect, after = (ms, task) => setTimeout(task, ms), newId }) {
    this.call = call;
    this.wake = wake;
    this.publish = publish;
    this.collect = collect;
    this.after = after;
    this.counter = 0;
    this.nonce = Math.random().toString(36).slice(2, 8);
    this.newId = newId ?? (() => `m${this.nonce}${(++this.counter).toString(36)}`);
    /** Uploads of this view: `${flowId}/${id}` -> { state: "uploading" | "failed", sent, count, error, mimeType, data, bytes }. */
    this.uploads = new Map();
    /** Thumbnails by flow and content hash: `${flowId}/${sha256}` -> { state: "loading" | "ready" | "failed", path?, error? }. */
    this.assets = new Map();
    this.reading = 0;
    this.waiting = [];
    this.closed = false;
  }

  close() {
    this.closed = true;
    this.uploads.clear();
    this.assets.clear();
    this.waiting.length = 0;
  }

  // Paste -------------------------------------------------------------------------------------------------------------------------

  /**
   * Ask the extension to read the clipboard image and stage it. Resolves `{ ok: true, id, info }` or `{ ok: false, message }`.
   * A lost reply is asked again with the same name, which the extension answers without reading the clipboard again.
   */
  async paste(flowId) {
    const id = this.newId();
    for (let attempt = 0; ; attempt++) {
      const reply = await this.call("image-paste", { flowId, imageId: id });
      if (reply?.image) return { ok: true, id, info: reply.image };
      if (uncertain(reply) && attempt < RETRIES && !this.closed) { await this.#pause(RETRY_MS[attempt]); continue; }
      return { ok: false, code: reply?.error?.code ?? "unknown-outcome", message: imageError(reply, "The clipboard image could not be read.") };
    }
  }

  // Upload ------------------------------------------------------------------------------------------------------------------------

  /** Check an image this view holds before it is sent: a supported type, base64 text and a size the bridge accepts. */
  check({ mimeType, data }) {
    if (!IMAGE_TYPES.includes(mimeType)) return "Only PNG, JPEG, WebP and GIF images can be added.";
    if (typeof data !== "string" || !data.length || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return "That image cannot be read.";
    const bytes = decodedBytes(data);
    if (bytes > IMAGE_LIMITS.imageBytes) return `That image is larger than ${IMAGE_LIMITS.imageBytes / (1024 * 1024)} MB.`;
    return "";
  }

  /**
   * Start sending an image in chunks. Returns `{ ok: true, id }` at once (the id names the upload; its progress is `tile`) or
   * `{ ok: false, message }` when the image itself is not acceptable. The result of the transfer arrives as `onDone`.
   */
  upload(flowId, { mimeType, data }, onDone = () => {}) {
    const refusal = this.check({ mimeType, data });
    if (refusal) return { ok: false, message: refusal };
    let held = 0;
    for (const item of this.uploads.values()) held += item.data?.length ?? 0;
    if (held + data.length > KEEP_CHARS) return { ok: false, message: "Too many images are being sent. Wait for them to finish." };
    const id = this.newId();
    const count = Math.ceil(data.length / IMAGE_LIMITS.chunk);
    this.uploads.set(`${flowId}/${id}`, { state: "uploading", sent: 0, count, error: "", mimeType, data, bytes: decodedBytes(data) });
    void this.#send(flowId, id, onDone);
    return { ok: true, id };
  }

  /** Send a failed upload again from its first missing chunk (every chunk is idempotent). */
  retry(flowId, id, onDone = () => {}) {
    const item = this.uploads.get(`${flowId}/${id}`);
    if (!item || item.state !== "failed") return false;
    item.state = "uploading";
    item.error = "";
    this.wake();
    void this.#send(flowId, id, onDone);
    return true;
  }

  async #send(flowId, id, onDone) {
    const key = `${flowId}/${id}`;
    const item = this.uploads.get(key);
    const active = () => this.uploads.get(key) === item && !this.closed;
    try {
      let last = {};
      for (let index = item.sent; index < item.count; index++) {
        const data = item.data.slice(index * IMAGE_LIMITS.chunk, (index + 1) * IMAGE_LIMITS.chunk);
        const reply = await this.#chunk(flowId, { imageId: id, mimeType: item.mimeType, index, count: item.count, data }, active);
        if (!active()) return;
        if (!reply || reply.error) throw new Error(imageError(reply, "The image could not be sent."));
        item.sent = index + 1;
        last = reply;
        this.wake();
      }
      if (!last.complete) {
        item.sent = 0;
        throw new Error("Pi did not receive the whole image.");
      }
      // The bytes stay only as long as a thumbnail needs them: it is published from here, then they are dropped.
      await this.#thumbnailFrom(flowId, last.sha256, item.mimeType, item.data);
      if (!active()) return;
      // Kept as "staged" until the flow record lists it. The thumbnail no longer needs the upload bytes.
      item.state = "staged";
      item.data = "";
      this.wake();
      onDone({ ok: true, id, info: { id, mimeType: item.mimeType, bytes: last.bytes, sha256: last.sha256 } });
    } catch (error) {
      if (!active()) return;
      item.state = "failed";
      item.error = String(error?.message ?? error).slice(0, 200);
      this.wake();
      onDone({ ok: false, id, message: item.error });
    }
  }

  /** One chunk, sent again with the same bytes when its reply is lost (the extension answers a repeated chunk without staging it twice). */
  async #chunk(flowId, fields, active) {
    for (let attempt = 0; active(); attempt++) {
      const reply = await this.call("image", { flowId, ...fields });
      if (!uncertain(reply) || attempt >= RETRIES || this.closed) return reply;
      await this.#pause(RETRY_MS[attempt]);
    }
  }

  #pause(ms) { return new Promise(resolve => this.after(ms, resolve)); }

  // Remove ------------------------------------------------------------------------------------------------------------------------

  /** The reader removed an image: forget its upload and free it in the extension (best effort; the same call again is harmless). */
  drop(flowId, id) {
    this.uploads.delete(`${flowId}/${id}`);
    void this.call("image-drop", { flowId, imageId: id }).catch(() => {});
    this.wake();
  }

  /** The flow ended: nothing of it is kept here. Thumbnails stay in the App's cache (named by content hash, pruned by the cache). */
  forget(flowId) {
    const prefix = `${flowId}/`;
    for (const key of this.uploads.keys()) if (key.startsWith(prefix)) this.uploads.delete(key);
    for (const key of this.assets.keys()) if (key.startsWith(prefix)) this.assets.delete(key);
  }

  // Thumbnails --------------------------------------------------------------------------------------------------------------------

  /**
   * What the form draws for an image id: its state and, once published, the path of its picture. `info` is the extension's entry for
   * it (the flow's `images`), or undefined when the extension does not list it.
   */
  tile(flowId, id, info) {
    const upload = this.uploads.get(`${flowId}/${id}`);
    // The extension lists the image once it holds all of it: from then on the upload's bytes are not needed here.
    if (upload && info && upload.state === "staged") { this.uploads.delete(`${flowId}/${id}`); }
    else if (upload) return { state: upload.state === "staged" ? "uploading" : upload.state, progress: upload.count ? upload.sent / upload.count : 0, error: upload.error, mimeType: upload.mimeType, bytes: upload.bytes };
    if (!info) return { state: "missing" };
    const asset = this.#asset(flowId, info);
    return { state: asset.state, path: asset.path, error: asset.error, mimeType: info.mimeType, bytes: info.bytes, width: info.width, height: info.height };
  }

  /** The size and transfer state of a local upload, without triggering a thumbnail read. */
  uploadInfo(flowId, id) {
    const item = this.uploads.get(`${flowId}/${id}`);
    return item && { state: item.state, bytes: item.bytes };
  }

  #asset(flowId, info) {
    const key = `${flowId}/${info.sha256}`;
    let asset = this.assets.get(key);
    if (!asset) {
      asset = { state: "loading" };
      this.assets.set(key, asset);
      this.#queueRead(flowId, info, asset);
    }
    return asset;
  }

  /** A thumbnail that failed is read again by the tile's retry. */
  retryThumbnail(flowId, info) {
    const asset = this.assets.get(`${flowId}/${info.sha256}`);
    if (!asset || asset.state !== "failed") return;
    asset.state = "loading";
    asset.error = "";
    this.#queueRead(flowId, info, asset);
    this.wake();
  }

  #queueRead(flowId, info, asset) {
    this.waiting.push(() => this.#read(flowId, info, asset));
    this.#pump();
  }

  #pump() {
    while (this.reading < READS_AT_ONCE && this.waiting.length && !this.closed) {
      this.reading++;
      const job = this.waiting.shift();
      void job().finally(() => { this.reading--; this.#pump(); });
    }
  }

  async #read(flowId, info, asset) {
    try {
      const current = () => this.assets.get(`${flowId}/${info.sha256}`) === asset;
      const encoded = await this.collect(async offset => {
        if (!current()) throw new Error("The form has ended.");
        const reply = await this.call("image-read", { flowId, imageId: info.id, offset });
        if (!reply || reply.error) throw new Error(imageError(reply, "The image could not be read."));
        return { total: reply.total, data: reply.data };
      });
      if (!current()) return;
      const published = await this.publish(info.sha256, info.mimeType, encoded);
      asset.path = published.path;
      asset.state = "ready";
    } catch (error) {
      asset.state = "failed";
      asset.error = String(error?.message ?? error).slice(0, 200);
    }
    this.wake();
  }

  async #thumbnailFrom(flowId, sha256, mimeType, data) {
    const key = `${flowId}/${sha256}`;
    if (!sha256 || this.assets.get(key)?.state === "ready") return;
    const asset = { state: "loading" };
    this.assets.set(key, asset);
    try {
      asset.path = (await this.publish(sha256, mimeType, data)).path;
      asset.state = "ready";
    } catch (error) {
      asset.state = "failed";
      asset.error = String(error?.message ?? error).slice(0, 200);
    }
  }

  /** Counts only, for probes and tests. */
  probe() {
    return { uploads: this.uploads.size, assets: this.assets.size, reading: this.reading, waiting: this.waiting.length };
  }
}
