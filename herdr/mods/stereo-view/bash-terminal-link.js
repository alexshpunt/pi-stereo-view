// The tool result names the terminal; the App's live snapshot decides whether it can be opened.
export function bashTerminalAddress(row, terminals) {
  const address = row?.kind === "tool" && row.name === "bash" ? row.herdrTerminal : undefined;
  return typeof address === "string" && terminals.some(terminal => terminal.address === address && terminal.state === "live")
    ? address : undefined;
}
