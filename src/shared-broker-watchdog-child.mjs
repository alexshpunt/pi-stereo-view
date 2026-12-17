// setpriv installs PDEATHSIG before exec. The parent check closes the race where
// the watchdog dies before setpriv can install it. fd 3 holds the election lock.
const expectedParent = Number(process.argv[2]);
if (!Number.isSafeInteger(expectedParent) || process.ppid !== expectedParent || !process.connected) process.exit(1);
process.on("disconnect", () => process.exit(1));
process.on("message", message => {
  if (message?.type === "watchdog-ping" && Number.isSafeInteger(message.sequence) && process.connected) {
    process.send({ type: "watchdog-pong", sequence: message.sequence }, error => { if (error) process.exit(1); });
  }
});
// The service starts outside Pi's loader and may come from a peer-free installed
// snapshot. Anchor only Stereo's Pi SDK peers to this broker's canonical runtime.
if (process.argv[3] === new URL("./shared-broker-service.ts", import.meta.url).href) {
  const identity = JSON.parse(process.argv[4] ?? "null");
  if (!identity || typeof identity.runtime !== "string") throw new Error("Shared broker runtime is missing");
  const { registerPiPeerHooks } = await import("./rpc-peer-hooks.ts");
  registerPiPeerHooks(identity.runtime);
}
// Import only after the parent fence is checked. A broker module owns its own
// lifecycle; it must not disconnect the watchdog IPC channel.
await import(process.argv[3]);
