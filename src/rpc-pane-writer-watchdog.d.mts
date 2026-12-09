export function watchPiWriter(options: {
  readStat(): Promise<string | undefined> | undefined;
  onTimeout(kind: "idle" | "cap"): void;
}): { output(): void; stop(): void };
