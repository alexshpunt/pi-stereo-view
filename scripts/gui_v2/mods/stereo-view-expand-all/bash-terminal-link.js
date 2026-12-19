// The tool result names the terminal; the App's live snapshot decides whether it can be opened.
export function bashTerminalAddress(row, terminals, machine) {
  const address = row?.kind === "tool" && row.name === "bash" ? row.herdrTerminal : undefined;
  if (typeof address !== "string") return undefined;
  const appAddress = machine && !address.includes("/") ? `${machine}/${address}` : address;
  return terminals.some(terminal => terminal.address === appAddress && terminal.state === "live")
    ? appAddress : undefined;
}
