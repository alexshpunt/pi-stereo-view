const MAX_ENTRIES = 256;
const MAX_NAME = 256;
const MAX_DESCRIPTION = 512;

type Command = { name: string; source: string; description?: string };
type Entry = { name: string; source: "skill" | "prompt"; description?: string };

/** Pi's live skill and prompt catalogue, bounded independently from its extension commands. */
export function startupCatalogue(commands: readonly Command[]): { complete: boolean; entries: Entry[] } {
  const entries: Entry[] = [];
  let complete = true;
  for (const command of commands) {
    if (command.source !== "skill" && command.source !== "prompt") continue;
    if (entries.length >= MAX_ENTRIES || typeof command.name !== "string" || command.name.length === 0 ||
        command.name.length > MAX_NAME || (command.description !== undefined &&
          (typeof command.description !== "string" || command.description.length > MAX_DESCRIPTION))) {
      complete = false;
      continue;
    }
    entries.push({ name: command.name, source: command.source,
      ...(command.description !== undefined ? { description: command.description } : {}) });
  }
  return { complete, entries };
}
