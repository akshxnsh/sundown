// The running step's abort signal: withTimeLimit sets it, and work that outlives the limit checks it.
import { AsyncLocalStorage } from "node:async_hooks";

export const stepStorage = new AsyncLocalStorage<AbortSignal>();

/** The abort signal of the step this code runs in, or undefined outside a time-limited step. */
export function stepSignal(): AbortSignal | undefined {
  return stepStorage.getStore();
}

/** Throws once the step ran over its time limit, so nothing more is done for it. */
export function throwIfStopped(): void {
  if (stepSignal()?.aborted) throw new Error("step stopped after its time limit");
}
