// Ambient context of the current Omega-run step, so a Tirion call can name the flag, node and role it works for.
import { AsyncLocalStorage } from "node:async_hooks";

export interface OmegaContext {
  nightRunId?: string;
  flag?: string;
  workflowRunId?: string;
  nodeId?: string;
  role?: string;
}

export const omegaContext = new AsyncLocalStorage<OmegaContext>();

/** The context of the running step; an empty object outside any run. */
export function currentOmegaContext(): OmegaContext {
  return omegaContext.getStore() ?? {};
}
