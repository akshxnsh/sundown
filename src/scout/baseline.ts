// Scout part 2: record which tests pass with the flag in its default state.
import { execFileSync } from "node:child_process";
import type { TargetAdapter } from "../targets/adapter.ts";
import { adapterRun, defaultRunner, moduleRunsOf } from "../agents/court.ts";
import type { Runner } from "../agents/court.ts";
import { isGeneratedPath } from "../targets/glob.ts";
import { GIT_BIN } from "../tools/bins.ts";
import { resolveInside, safeFlagName } from "../validate.ts";

export interface Baseline {
  units: string[];
  passing: string[];
  failing: string[];
  usable: boolean;
  detail: string;
  /** Files mentioning the flag, minus its definition file, generated files and docs-like files. */
  readSites: string[];
  /** Read-site files plus distinct units: a rough measure of how much a removal touches. */
  blastRadius?: number;
}

const DOCS_LIKE_RE = /\.(md|mdx|csv|json)$/i;

export function isDocsLike(p: string): boolean {
  return DOCS_LIKE_RE.test(p) || p.startsWith("docs/") || p.includes("/docs/");
}

const MAX_UNITS = 6;
const MAX_PASSING = 30;

export function filesMentioning(repoDir: string, flag: string): string[] {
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
  /** The target's configured generatedPaths globs. */
  generatedPaths?: string[];
  runner?: Runner;
  timeoutSec?: number;
}): Promise<Baseline> {
  const flag = safeFlagName(o.flag);
  resolveInside(o.repoDir, o.flagFile);
  const flagFile = o.flagFile.replace(/\\/g, "/");
  const mentions = filesMentioning(o.repoDir, flag).map((f) => f.replace(/\\/g, "/"));
  const files = [...new Set([...mentions, flagFile])];
  const readSites = [...new Set(mentions)].filter((f) => f !== flagFile && !isGeneratedPath(o.adapter, f, o.generatedPaths) && !isDocsLike(f));
  const units = [...new Set(o.adapter.unitsFor(files))];
  const blastRadius = readSites.length + units.length;
  const none = (detail: string): Baseline => ({ units, passing: [], failing: [], usable: false, detail, readSites, blastRadius });
  if (!readSites.length) return none("no read site in this repo");
  if (!units.length) return none("no tests reference this flag");
  for (const u of units) o.adapter.validateUnit(u);

  const run = o.runner ?? defaultRunner;
  const ran = units.slice(0, MAX_UNITS);
  const skipped = units.length - ran.length;
  const note = skipped > 0 ? `; ${skipped} unit(s) skipped (limit ${MAX_UNITS})` : "";
  const passingAll: string[] = [];
  const failing: string[] = [];
  let timedOut = false;
  let withTests = 0;
  for (const u of ran) {
    const m = moduleRunsOf(o.adapter, o.repoDir, [u])[0]!; // one unit, one module
    const r = await run(m.wrap(o.adapter.testCommand({ units: m.units, verbose: true })), adapterRun(o.adapter, o.repoDir, o.timeoutSec ?? 600));
    if (r.infra) return none("Docker was not available");
    if (r.timedOut) timedOut = true;
    if (!r.timedOut && o.adapter.noTestsRan(r.output)) continue;
    withTests++;
    for (const n of o.adapter.parseTestResults(r.output)) passingAll.push(`${u}:${n}`);
    failing.push(...o.adapter.parseTestFailures(r.output));
  }
  const uniqPassing = [...new Set(passingAll)];
  const passing = uniqPassing.slice(0, MAX_PASSING);
  const failingU = [...new Set(failing)];
  const result = (usable: boolean, detail: string): Baseline => ({ units, passing, failing: failingU, usable, detail: detail + note, readSites, blastRadius });
  if (timedOut) return result(false, "the test run timed out");
  if (!withTests) return result(false, "no tests ran for the units that mention the flag");
  if (!passing.length) return result(false, "no test passed in the baseline run");
  const capped = uniqPassing.length > MAX_PASSING ? ` (capped at ${MAX_PASSING})` : "";
  return result(true, `${uniqPassing.length} test(s) passed${capped}, ${failingU.length} failed across ${ran.length} unit(s)`);
}
