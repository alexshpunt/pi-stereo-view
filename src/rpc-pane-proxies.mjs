// Dependencies are supplied by the supervisor so this source can be staged before exec.
// Listener names are stable for the lifetime of the pane, not of a broker generation.
export async function createPaneProxies(fs, net, path, directory, uid, onError) {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) throw new Error("Invalid pane proxy directory");
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== uid || fs.realpathSync(directory) !== directory) {
    throw new Error("Unsafe pane proxy directory");
  }
  if (typeof onError !== "function") throw new Error("Pane proxy error handler is required");

  const paths = Object.freeze({
    gui: path.join(directory, "s"),
    terminal: path.join(directory, "t"),
    ask: path.join(directory, "a"),
    process: path.join(directory, "p"),
  });
  const servers = [];
  const pairs = new Set();
  const bridgeNames = ["terminal", "ask", "process"];
  const observed = Object.fromEntries(bridgeNames.map(name => [name, { everConnected: false, clients: new Set() }]));
  let targets;
  let closePromise;

  function clearTargets() {
    targets = undefined;
    for (const pair of pairs) {
      pair.client.destroy();
      pair.upstream.destroy();
    }
    pairs.clear();
  }

  function forward(name, client) {
    const bridge = observed[name];
    if (bridge) {
      bridge.everConnected = true;
      bridge.clients.add(client);
      client.once("close", () => bridge.clients.delete(client));
    }
    const target = targets?.[name];
    if (!target || closePromise) { client.destroy(); return; }
    let upstream;
    try { upstream = net.createConnection({ path: target, allowHalfOpen: true }); }
    catch { client.destroy(); return; }
    const pair = { client, upstream };
    pairs.add(pair);
    function closePair() {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    }
    client.on("error", closePair);
    upstream.on("error", closePair);
    // A normal half-close must flush the opposite direction before either socket
    // is destroyed. An abrupt close cannot leave the other side hanging.
    function ended(side, other) {
      if (!side.readableEnded || !side.writableFinished) other.destroy();
      if (client.destroyed && upstream.destroyed) pairs.delete(pair);
    }
    client.once("close", () => ended(client, upstream));
    upstream.once("close", () => ended(upstream, client));
    client.pipe(upstream);
    upstream.pipe(client);
  }

  async function closeServers() {
    clearTargets();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(() => resolve()))));
  }

  try {
    for (const [name, endpoint] of Object.entries(paths)) {
      const server = net.createServer({ allowHalfOpen: true }, client => forward(name, client));
      await new Promise((resolve, reject) => {
        let listening = false;
        server.on("error", error => {
          if (!listening) reject(error);
          else { clearTargets(); onError(error); }
        });
        server.listen(endpoint, () => { listening = true; resolve(); });
      });
      servers.push(server);
    }
  } catch (error) {
    await closeServers();
    throw error;
  }

  return {
    paths,
    bridgeState() {
      return Object.fromEntries(bridgeNames.map(name => [name, {
        connected: [...observed[name].clients].some(client => !client.destroyed),
        everConnected: observed[name].everConnected,
      }]));
    },
    /** Caller authenticates and fences the broker generation before publishing targets. */
    setTargets(generation, next) {
      clearTargets();
      if (closePromise) throw new Error("Pane proxies are closed");
      if (typeof generation !== "string" || !generation || !next || typeof next !== "object") {
        throw new Error("Invalid pane proxy targets");
      }
      for (const name of Object.keys(paths)) {
        const target = next[name];
        if (name === "process" && target === undefined) continue;
        if (typeof target !== "string" || !path.isAbsolute(target) || path.resolve(target) !== target || target.includes("\0")) {
          throw new Error("Invalid pane proxy target");
        }
        const relative = path.relative(directory, target);
        if (!relative || (relative !== ".." && !relative.startsWith(`..${path.sep}`))) {
          throw new Error("Pane proxy target must be outside the stub directory");
        }
      }
      targets = { gui: next.gui, terminal: next.terminal, ask: next.ask, process: next.process };
    },
    clearTargets,
    close() {
      if (!closePromise) closePromise = closeServers();
      return closePromise;
    },
  };
}
