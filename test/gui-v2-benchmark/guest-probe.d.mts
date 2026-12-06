export function sampleProcess(role: "broker" | "pi-rpc" | "pi-tui"): <T>(event: string, fn: () => T) => T;
