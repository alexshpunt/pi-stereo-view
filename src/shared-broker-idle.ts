// The grace matches the default pane recovery window, giving disconnected stubs
// time to reconnect before the service releases its election lock.
export const SHARED_BROKER_IDLE_GRACE_MS = 60_000;

/** Serializes service retirement with accepted connections on the event loop. */
export class SharedBrokerIdle {
  private connections = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retired = false;

  private readonly onIdle: () => void;
  private readonly graceMs: number;

  constructor(onIdle: () => void, graceMs = SHARED_BROKER_IDLE_GRACE_MS) {
    this.onIdle = onIdle;
    this.graceMs = graceMs;
  }

  start(): void { this.schedule(); }

  connected(): void {
    if (this.retired) throw new Error("Shared broker is retiring");
    clearTimeout(this.timer);
    this.timer = undefined;
    this.connections++;
  }

  disconnected(): void {
    if (--this.connections === 0) this.schedule();
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.retired = true;
      this.onIdle();
    }, this.graceMs);
  }
}
