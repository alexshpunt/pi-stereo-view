// Executed on the terminal's machine. Stdin passes the address and token without putting the token in argv.
const CLIENT = `
const net = require('node:net');
const input = require('node:readline').createInterface({ input: process.stdin });
input.once('line', (line) => {
  input.close();
  const { port, token } = JSON.parse(line);
  const socket = net.createConnection({ host: '127.0.0.1', port });
  socket.once('connect', () => socket.write(token + '\\n'));
  socket.on('error', () => socket.destroy());
  process.stdout.on('error', () => socket.destroy());
  socket.pipe(process.stdout, { end: false });
});
`;

function decode(text) {
  if (typeof text !== "string") return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

function endpointOf(value) {
  const endpoint = value?.stream;
  if ((value?.v === 1 || value?.v === 2) && Number.isInteger(endpoint?.port) && endpoint.port > 0 && endpoint.port <= 65535 &&
      typeof endpoint.token === "string" && /^[0-9a-f]{48}$/.test(endpoint.token)) return endpoint;
  return undefined;
}

/** A retained copy does not imply the App is showing that pane. */
export function composerReaderVisible(pane, panes, activeTab, windowVisible, view) {
  return Boolean(pane && pane.tab === activeTab && windowVisible !== false && (!view || pane.view === view) &&
    (pane.zoomed || !panes.some((other) => other.tab === pane.tab && other.zoomed)));
}

const revision = (state) => Number.isSafeInteger(state?.rev) ? state.rev : -1;

/**
 * App snapshots carry discovery and fallback, not the live frame. Keep the last complete frame on
 * disconnect until legacy catches up; never let a delayed fallback impersonate a native editor ack.
 */
export class ComposerStateReader {
  /**
   * @param {{changed: (connectionChanged: boolean) => void, defaults?: object, open?: (command: string, args: string[], options: {on: string | null}) => {
   *   onLine: (receive: (line: string) => void) => unknown, onExit: (close: () => void) => unknown,
   *   write: (line: string) => unknown, kill: () => unknown
   * }}} options
   */
  constructor(options) {
    this.options = options;
    this.visible = true;
    this.address = undefined;
    this.text = undefined;
    this.endpoint = undefined;
    this.snapshot = undefined;
    this.current = undefined;
    this.retryAt = 0;
    this.failures = 0;
  }

  /** @param {string | undefined} address @param {string | undefined} text */
  update(address, text) {
    if (address === this.address && text === this.text) return false;
    const value = decode(text);
    const endpoint = endpointOf(value);
    const old = this.snapshot;
    if (address !== this.address || endpoint?.port !== this.endpoint?.port || endpoint?.token !== this.endpoint?.token) {
      const previous = this.current;
      this.current = undefined;
      this.snapshot = undefined;
      this.retryAt = 0;
      this.failures = 0;
      previous?.stream?.kill();
    }
    this.address = address;
    this.text = text;
    this.endpoint = endpoint;
    if (address && value?.v === 1 && (!this.snapshot || revision(value) > revision(this.snapshot) || revision(value) === -1)) {
      this.snapshot = { ...this.options.defaults, ...value };
    }
    if (!address || !value) this.snapshot = undefined;
    this.tick();
    return this.snapshot !== old;
  }

  state(address) {
    return address === this.address ? this.snapshot : undefined;
  }

  connected(address) {
    return address === this.address && this.current?.ready === true;
  }

  /** Stop pulling frames without clearing the last full snapshot or changing the endpoint. */
  setVisible(visible) {
    if (this.visible === visible) return;
    this.visible = visible;
    if (visible) {
      this.tick();
    } else {
      const connection = this.current;
      this.current = undefined;
      this.retryAt = 0;
      this.failures = 0;
      connection?.stream?.kill();
    }
  }

  /** Use the view's existing low-rate local timer for connection deadlines/backoff, never a core read. */
  tick(now = Date.now()) {
    if (!this.visible) return;
    if (this.current) {
      if (!this.current.ready && now >= this.current.deadline) this.current.fail();
      return;
    }
    if (!this.endpoint || !this.address || !this.options.open || now < this.retryAt) return;
    const address = this.address;
    const endpoint = this.endpoint;
    const on = address.includes("/") ? address.split("/")[0] : null;
    const connection = { ready: false, deadline: now + 5000, stream: undefined, fail: () => {} };
    this.current = connection;
    connection.fail = (kill = true) => {
      if (this.current !== connection) return;
      this.current = undefined;
      this.retryAt = Date.now() + Math.min(15_000, 500 * 2 ** Math.min(this.failures++, 5));
      if (kill) connection.stream?.kill();
      if (connection.ready) this.options.changed(true);
    };
    try {
      const stream = connection.stream = this.options.open("node", ["-e", CLIENT], { on });
      stream.onLine((line) => {
        if (this.current !== connection) return;
        const value = decode(line);
        if (value?.v !== 1 || revision(value) < 0) return connection.fail();
        const first = !connection.ready;
        connection.ready = true;
        this.failures = 0;
        const newer = !this.snapshot || revision(value) > revision(this.snapshot);
        if (newer) this.snapshot = { ...this.options.defaults, ...value };
        if (newer || first) this.options.changed(first);
      });
      stream.onExit(() => connection.fail(false));
      if (this.current === connection) stream.write(JSON.stringify(endpoint));
    } catch { connection.fail(); }
  }
}
