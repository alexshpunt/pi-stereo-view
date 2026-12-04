export const COMPOSER_COMMAND = "paste-composer-control";

export type RpcCommand = { name: string; source: string };
type Input =
  | { type: "prompt"; fields: { message: string }; command?: true }
  | { type: "compact"; fields: { customInstructions?: string } }
  | { type: "bash"; fields: { command: string; excludeFromContext: boolean } };

/** Interpret direct input as Pi does. A missing slash command is never sent as a prompt. */
export function routeRpcInput(input: string, commands: readonly RpcCommand[]): Input {
  const text = input.trimStart();
  if (text.startsWith("!")) {
    const excludeFromContext = text.startsWith("!!");
    const command = text.slice(excludeFromContext ? 2 : 1).trim();
    if (!command) throw new Error("Enter a shell command after !");
    return { type: "bash", fields: { command, excludeFromContext } };
  }
  if (!text.startsWith("/")) return { type: "prompt", fields: { message: input } };
  const name = text.slice(1).split(/\s/, 1)[0]!;
  if (name === COMPOSER_COMMAND) throw new Error("Use the attachment controls in the composer.");
  if (name === "herdr-rpc-fence") throw new Error("Use the pane mode switch to change the Pi view.");
  if (name === "compact") return { type: "compact", fields: { customInstructions: text.slice(name.length + 1).trim() || undefined } };
  const command = commands.find(entry => entry.name === name);
  if (!command) throw new Error(`/${name} is unavailable in GUI v2. Copy the draft and switch to TUI or GUI v1 to use it.`);
  return command.source === "extension"
    ? { type: "prompt", fields: { message: text }, command: true }
    : { type: "prompt", fields: { message: text } };
}
