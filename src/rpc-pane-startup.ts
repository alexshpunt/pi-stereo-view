const messages = {
  spawn: "Could not launch the Pi RPC process.",
  exited: "Pi RPC exited during startup.",
  controls: "Pi did not report its RPC startup state and controls.",
  "controls-timeout": "Timed out waiting for the Pi RPC startup state and controls.",
  selection: "Pi RPC did not reopen the saved session with the selected model and reasoning level.",
  composer: "Pi RPC is missing the Paste Composer command. Check that the Paste extension loaded in Pi.",
  history: "Pi RPC could not load the saved session history.",
  "history-bridge": "Pi RPC did not report the active session’s history boundary. Check that Stereo View loaded in Pi.",
  "history-timeout": "Timed out loading the saved Pi session history over RPC.",
  "writer-stalled": "No progress for 10 seconds while opening the saved session in Pi RPC.",
  "history-stalled": "No progress for 10 seconds while reading the saved history window.",
  position: "Pi RPC reopened a different history position.",
  oversized: "A Pi RPC startup response exceeded its size limit.",
  malformed: "Pi returned invalid RPC data during startup.",
  socket: "Could not open the private GUI v2 connection.",
  route: "Could not connect the Pi RPC process to Herdr.",
  "route-timeout": "Timed out waiting for the Pi RPC controls.",
};

/** Only fixed messages may reach Herdr labels. RPC errors can contain private session data. */
export class RpcPaneStartupError extends Error {
  constructor(kind: keyof typeof messages) {
    super(messages[kind]);
  }
}
