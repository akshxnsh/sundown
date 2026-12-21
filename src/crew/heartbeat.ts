// Periodic "still alive" events for long quiet runs.
import type { NewLogEvent } from "../log.ts";

export interface HeartbeatOpts {
  log: { write(event: NewLogEvent): unknown };
  intervalMs?: number;
  now?: () => number;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: any) => void;
}

export interface Heartbeat {
  setPhase(phase: string, flag?: string): void;
  stop(): void;
}

export function startHeartbeat(o: HeartbeatOpts): Heartbeat {
  const now = o.now ?? Date.now;
  const setI = o.setIntervalFn ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clearI = o.clearIntervalFn ?? ((h: any) => clearInterval(h));
  const startMs = now();
  let phase = "running";
  let flag: string | undefined;
  const handle = setI(() => {
    o.log.write({
      agent: "system",
      event: "heartbeat",
      data: { phase, ...(flag ? { flag } : {}), elapsedSec: Math.floor((now() - startMs) / 1000) },
    });
  }, o.intervalMs ?? 600_000);
  if (handle && typeof (handle as { unref?: unknown }).unref === "function") (handle as { unref(): void }).unref();
  let stopped = false;
  return {
    setPhase(p, f) {
      phase = p;
      flag = f;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearI(handle);
    },
  };
}
