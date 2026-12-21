// Offline-run helpers for the plug test (SUNDOWN_FAKE=1): hold inside a chosen step, send Court back once, fake Scout scan.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { StepLog } from "../crew/steps.ts";
import type { OmegaRunExtras } from "../crew/omega.ts";
import { examineStepName, runScoutAsWorkflow } from "../scout/scoutGraph.ts";
import type { Candidate } from "../scout/discover.ts";
import type { TargetConfig } from "../targets/config.ts";
import type { QueueEntry } from "../types.ts";

const HOLD_MS = 120_000;
const seen = new Map<string, number>();

/**
 * SUNDOWN_FAKE_HOLD=<step>[@n]: the n-th time (default 1st) the offline env reaches <step> it sleeps up to 120 s,
 * so the plug test can kill the process while that step runs. Nothing else changes.
 */
export async function fakeHold(step: string): Promise<void> {
  const spec = process.env.SUNDOWN_FAKE_HOLD;
  if (!spec) return;
  const [name, nth = "1"] = spec.split("@");
  if (name !== step) return;
  const n = (seen.get(step) ?? 0) + 1;
  seen.set(step, n);
  if (n === Number(nth)) await new Promise<void>((r) => setTimeout(r, HOLD_MS));
}

/** True the first time only (per marker file, so it survives a restart) when SUNDOWN_FAKE_SENDBACK=1. */
export function fakeSendBackOnce(markerFile: string): boolean {
  if (process.env.SUNDOWN_FAKE_SENDBACK !== "1" || existsSync(markerFile)) return false;
  mkdirSync(dirname(markerFile), { recursive: true });
  writeFileSync(markerFile, "sent\n");
  return true;
}

const FAKE_TARGET: TargetConfig = {
  repo: "fake/fake",
  adapter: "go",
  localDir: ".",
  container: "",
  flagDiscovery: { globs: [], onByDefault: "", ageSource: "" },
  regenerate: [],
  generatedPaths: [],
  baseBranch: "main",
  pr: { titleTemplate: "Remove feature flag {flag}", area: "Feature toggles", branchPrefix: "sundown/", labels: [] },
};

/** Three fake candidates; the first is the real fake flag and is queued, the others are held. */
function fakeCandidates(flag: string): Candidate[] {
  return [flag, "fake_second", "fake_third"].map((name, i) => ({ name, file: "flags.txt", line: i + 1 }));
}

/**
 * Scout's real checkpointed scan (runScoutAsWorkflow) over fake candidates. Each candidate's decision holds
 * under SUNDOWN_FAKE_HOLD=examine-NNN; resuming reads candidates.json, so discovery runs once.
 */
export async function fakeScoutScan(o: { repoDir: string; flag: string; scoutDir: string; log: StepLog; extras?: OmegaRunExtras }): Promise<QueueEntry[]> {
  let examined = 0;
  return runScoutAsWorkflow({
    targetName: "fake",
    targets: { fake: FAKE_TARGET },
    baseDir: o.repoDir,
    storeDir: o.scoutDir,
    log: o.log,
    ...(o.extras ? { extras: o.extras } : {}),
    discover: () => fakeCandidates(o.flag),
    countFiles: () => 1,
    listOpenBranches: () => [],
    baseline: async () => ({ units: [], passing: [], failing: [], usable: true, readSites: [], detail: "" }),
    decide: async ({ candidate }) => {
      await fakeHold(examineStepName(examined++));
      return candidate.name === o.flag ? { decision: "remove", reason: "fake", source: "rule" } : { decision: "hold", reason: "fake hold", source: "rule" };
    },
  });
}
