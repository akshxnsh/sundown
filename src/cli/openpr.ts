// Court-only half of one flag: checks 1 to 4, then push, PR, SonarQube gate and verdict. No Surgeon, no Tirion.
//   node src/cli/openpr.ts --target <name> --repo-dir <dir> --flag <flag> --flag-file <path> --evidence "<text>" --baseline "<unit:Test1|Test2,...>"
// Prints one JSON line. Exit 0 when the PR was opened; exit 1 when a check failed (nothing pushed) or on error.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildPrBody, checkBranchBoundaries, checkLeftovers, checkSonar, decideVerdict, runChecks123 } from "../agents/court.ts";
import type { Check } from "../agents/court.ts";
import { verdictLogData } from "../agents/courtLoop.ts";
import { createRunLog } from "../log.ts";
import { createGithub, defaultCommandRunner } from "../tools/github.ts";
import type { CommandRunner } from "../tools/github.ts";
import { createSonar } from "../tools/sonar.ts";
import type { Sonar } from "../tools/sonar.ts";
import { parseOneFlagArgs } from "./oneflag.ts";
import { renderPrTitle } from "../targets/config.ts";
import { branchFor } from "../validate.ts";

export interface OpenPrDeps {
  /** Runs gh and git commands. */
  run: CommandRunner;
  runChecks123: typeof runChecks123;
  checkBranchBoundaries: typeof checkBranchBoundaries;
  checkLeftovers: typeof checkLeftovers;
  makeSonar: (o: { organization: string; projectKey: string }) => Sonar;
  runsRoot: string;
  now: () => Date;
}

export function realDeps(): OpenPrDeps {
  return {
    run: defaultCommandRunner,
    runChecks123,
    checkBranchBoundaries,
    checkLeftovers,
    makeSonar: ({ projectKey }) => createSonar({ projectKey }),
    runsRoot: resolve("runs"),
    now: () => new Date(),
  };
}

const short = (c: Check) => ({ name: c.name, passed: c.passed, detail: c.detail.length > 300 ? c.detail.slice(0, 300) + "..." : c.detail });

/** Sonar gate status as far as the Check reveals it. */
function sonarStatus(c: Check): string {
  if (c.passed) return "OK";
  if (!c.infra) return "ERROR";
  const m = /^gate status (\w+):/.exec(c.detail);
  return m ? m[1]! : "PENDING";
}

async function git(run: CommandRunner, repoDir: string, args: string[]): Promise<string> {
  const r = await run(["git", "-C", repoDir, ...args]);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed (${r.code}): ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** Returns the exit code; prints one JSON line through `print`. */
export async function runOpenPr(argv: string[], deps: OpenPrDeps, print: (line: string) => void = console.log): Promise<number> {
  const a = parseOneFlagArgs(argv);
  const adapter = a.resolvedAdapter;
  const runId = a.runId ?? `openpr-${a.flag}-${deps.now().getTime()}`;
  const day = deps.now().toISOString().slice(0, 10);
  const log = createRunLog(resolve(deps.runsRoot, day, `${runId}.jsonl`), runId, deps.runsRoot);
  const branch = branchFor(a.flag, a.pr.branchPrefix);
  const base = { repoDir: a.repoDir, baseRef: a.baseBranch, branch, adapter };

  // Boundaries per commit range, so the Test Medic commit (test files only) is not a surgeon breach.
  const bb = await deps.checkBranchBoundaries(base);
  const checks: Check[] = [bb.check];
  if (bb.check.passed) {
    const rest = await deps.runChecks123({ ...base, branch: bb.surgeonRef, role: "surgeon", baselineTests: a.baseline });
    checks.push(...rest.slice(1));
  }
  if (checks.length === 3 && checks.every((c) => c.passed)) checks.push(await deps.checkLeftovers(base));
  log.write({ agent: "court", event: "checks", flag: a.flag, data: { checks: checks.map(short) } });
  if (checks.length !== 4 || !checks.every((c) => c.passed)) {
    print(JSON.stringify({ ok: false, checks: checks.map(short) }));
    return 1;
  }

  const repo = a.repo;
  const github = createGithub(deps.run, { allowedRepos: [repo], baseBranch: a.baseBranch });
  await github.pushBranch({ repoDir: a.repoDir, repo, branch, branchPrefix: a.pr.branchPrefix });
  log.write({ agent: "court", event: "push", flag: a.flag, data: { branch } });

  const numstat = (await git(deps.run, a.repoDir, ["diff", "--numstat", `${a.baseBranch}...${branch}`])).split(/\r?\n/).filter(Boolean);
  let linesAdded = 0;
  let linesRemoved = 0;
  const filesChanged: string[] = [];
  for (const l of numstat) {
    const [add, del, ...file] = l.split("\t");
    linesAdded += Number(add) || 0;
    linesRemoved += Number(del) || 0;
    filesChanged.push(file.join("\t"));
  }
  const headSha = await git(deps.run, a.repoDir, ["rev-parse", branch]);

  const pr = await github.openPullRequest({
    repo,
    base: a.baseBranch,
    head: branch,
    title: renderPrTitle(a.pr, a.flag),
    body:
      buildPrBody({
        flag: a.flag,
        evidence: a.evidence,
        filesChanged,
        linesRemoved,
        linesAdded,
        testsKept: a.baseline,
        testsChanged: [],
        gate: "pending",
        retries: 0,
        tirionSessionId: "none (Court only)",
        review: { adapter, changedPaths: filesChanged, repoDir: a.repoDir },
        tail: "\nOpened by Sundown. Not merged: a person merges.\n",
        ...(a.pr.bodyFooter ? { bodyFooter: a.pr.bodyFooter } : {}),
        runId,
      }),
  });
  // Extra labels from the target's config; a missing label is skipped with a warning by the github tool.
  if (a.pr.labels.length) await github.addLabels({ repo, number: pr.number, labels: a.pr.labels });
  log.write({ agent: "court", event: "pr_opened", flag: a.flag, data: { prNumber: pr.number, prUrl: pr.url } });

  const organization = process.env.SONAR_ORGANIZATION || "akshxnsh";
  const projectKey = a.sonarProjectKey ?? `akshxnsh_${repo.split("/")[1]}`;
  const sonar = await checkSonar({ sonar: deps.makeSonar({ organization, projectKey }), prNumber: pr.number, headSha });
  const verdict = decideVerdict({ checks: [...checks, sonar], attempt: 1 });
  log.write({ agent: "court", event: "court_verdict", flag: a.flag, data: { ...verdictLogData(verdict), sonar: short(sonar) } });

  print(JSON.stringify({
    prNumber: pr.number,
    prUrl: pr.url,
    sonarStatus: sonarStatus(sonar),
    sonarIssueKeys: sonar.sonarIssueKeys ?? [],
    verdict: { status: verdict.outcome, reason: verdict.reasonForSurgeon ?? "" },
  }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runOpenPr(process.argv.slice(2), realDeps()).then(
    (code) => process.exit(code),
    (e) => {
      console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      process.exit(1);
    },
  );
}
