// Scout part 2: record which tests pass with the flag in its default state.
import { execFileSync } from "node:child_process";
import type { TargetAdapter } from "../targets/adapter.ts";
import { adapterRun, defaultRunner } from "../agents/court.ts";
import type { Runner } from "../agents/court.ts";
import { GIT_BIN } from "../tools/bins.ts";
import { resolveInside, safeFlagName } from "../validate.ts";

export interface Baseline {
  units: string[];
  passing: string[];
  failing: string[];
  usable: boolean;
  detail: string;
}

function filesMentioning(repoDir: string, flag: string): string[] {
  try {
    const out = execFileSync(GIT_BIN, ["grep", "-l", "-F", "--", flag], {
      cwd: repoDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch (e) {
    if ((e as { status?: number }).status === 1) return []; // git grep: no match
    throw e;
  }
}

export async function recordBaseline(o: {
  repoDir: string;
  flag: string;
  flagFile: string;
  adapter: TargetAdapter;
  runner?: Runner;
  timeoutSec?: number;
}): Promise<Baseline> {
  const flag = safeFlagName(o.flag);
  resolveInside(o.repoDir, o.flagFile);
  const files = [...new Set([...filesMentioning(o.repoDir, flag), o.flagFile.replace(/\\/g, "/")])];
  const units = [...new Set(o.adapter.unitsFor(files))];
  const none = (detail: string): Baseline => ({ units, passing: [], failing: [], usable: false, detail });
  if (!units.length) return none("no tests reference this flag");
  for (const u of units) o.adapter.validateUnit(u);

  const r = await (o.runner ?? defaultRunner)(o.adapter.testCommand({ units, verbose: true }), adapterRun(o.adapter, o.repoDir, o.timeoutSec ?? 600));
  const passing = o.adapter.parseTestResults(r.output);
  const failing = [...new Set(o.adapter.parseTestFailures(r.output))];
  const result = (usable: boolean, detail: string): Baseline => ({ units, passing, failing, usable, detail });
  if (r.timedOut) return result(false, "the test run timed out");
  if (o.adapter.noTestsRan(r.output)) return result(false, "no tests ran for the units that mention the flag");
  if (!passing.length) return result(false, "no test passed in the baseline run");
  return result(true, `${passing.length} test(s) passed, ${failing.length} failed across ${units.length} unit(s)`);
}
