import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";

export interface OmegaSwitches { tirionWorker: boolean; runStore: boolean; courtGraph: boolean; scoutGraph: boolean; liveView: boolean }

export const ALL_OFF: OmegaSwitches = Object.freeze({ tirionWorker: false, runStore: false, courtGraph: false, scoutGraph: false, liveView: false });

/** Per-run Omega switches from sundown.omega.json; SUNDOWN_OMEGA_OFF=1 or a missing file means everything off. */
export function loadOmegaSwitches(path = "sundown.omega.json", env: NodeJS.ProcessEnv = process.env): OmegaSwitches {
  if (env.SUNDOWN_OMEGA_OFF === "1" || !existsSync(path)) return ALL_OFF;
  const name = basename(path);
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const out: OmegaSwitches = { ...ALL_OFF };
  for (const [k, v] of Object.entries(raw)) {
    if (!(k in ALL_OFF)) throw new Error(`unknown key "${k}" in ${name}`);
    if (typeof v !== "boolean") throw new Error(`key "${k}" in ${name} must be a boolean`);
    out[k as keyof OmegaSwitches] = v;
  }
  return out;
}
