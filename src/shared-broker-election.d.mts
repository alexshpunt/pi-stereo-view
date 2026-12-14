import type { ChildProcess } from "node:child_process";

export function processIncarnation(pid: number): string;
export function brokerDirectory(coreEndpoint: string): string;
export function serviceKey(identity: { coreEndpoint: string; corePid: number; runtime: string }): string;
export function privateDirectory(path: string): void;
export function startWatchdog(options: {
  directory: string; key: string; brokerModule: string; watchdogModule?: string; brokerArgs?: string[]; coreGeneration?: string;
  heartbeatMs?: number; timeoutMs?: number; restartMs?: number;
}): ChildProcess;
