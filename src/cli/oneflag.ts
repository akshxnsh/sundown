// One-flag CLI: Surgeon, then Court checks 1 to 3. Never pushes, never opens a PR.
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runSurgeon } from "../agents/surgeon.ts";
import { checkBoundaries, runChecks123 } from "../agents/court.ts";
import type { Check } from "../agents/court.ts";
import { runTestMedic } from "../agents/testMedic.ts";
import type { TestMedicResult } from "../agents/testMedic.ts";
import { execFileSync } from "node:child_process";
import { GIT_BIN } from "../tools/bins.ts";
import { createRunLog } from "../log.ts";
import { getAdapter } from "../targets/index.ts";
import type { TargetAdapter } from "../targets/index.ts";
import { adapterFor, loadTargets } from "../targets/config.ts";

export const DEFAULT_TARGETS_FILE = "sundown.targets.yml";

export interface OneFlagArgs {
  repoDir: string;
  /** gitaly or mattermost, or owner/name when --target is used. */
  repo: string;
  flag: string;
  flagFile: string;
  evidence: string[];
  baseline: string[];
  retryReason?: string;
  runId?: string;
  testMedic: boolean;
  adapter: string;
  /** Set by --target; the adapter with config overrides applied. */
  target?: string;
  resolvedAdapter: TargetAdapter;
}

export function parseOneFlagArgs(argv: string[]): OneFlagArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      "repo-dir": { type: "string" },
      repo: { type: "string" },
      flag: { type: "string" },
      "flag-file": { type: "string" },
      evidence: { type: "string" },
      baseline: { type: "string" },
      "retry-reason": { type: "string" },
      "run-id": { type: "string" },
      "test-medic": { type: "boolean" },
      adapter: { type: "string" },
      target: { type: "string" },
      "targets-file": { type: "string" },
    },
    allowPositionals: false,
    strict: true,
  });
  const required = values.target ? ["repo-dir", "flag", "flag-file", "evidence"] : ["repo-dir", "repo", "flag", "flag-file", "evidence"];
  for (const k of required as ("repo-dir" | "repo" | "flag" | "flag-file" | "evidence")[]) {
    if (!values[k]) throw new Error(`missing required --${k}`);
  }
  let repo: string;
  let resolvedAdapter: TargetAdapter;
  if (values.target) {
    const targets = loadTargets(resolve(values["targets-file"] ?? DEFAULT_TARGETS_FILE));
    if (!Object.hasOwn(targets, values.target)) {
      throw new Error(`unknown target ${JSON.stringify(values.target)}; known: ${Object.keys(targets).join(", ")}`);
    }
    const t = targets[values.target]!;
    if (values.adapter !== undefined && values.adapter !== t.adapter) {
      throw new Error(`--adapter ${values.adapter} conflicts with target ${values.target} (adapter ${t.adapter})`);
    }
    if (values.repo !== undefined && values.repo !== t.repo) {
      throw new Error(`--repo ${values.repo} conflicts with target ${values.target} (repo ${t.repo})`);
    }
    repo = t.repo;
    resolvedAdapter = adapterFor(t);
  } else {
    if (values.repo !== "gitaly" && values.repo !== "mattermost") {
      throw new Error(`--repo must be gitaly or mattermost, got ${values.repo}`);
    }
    repo = values.repo;
    resolvedAdapter = getAdapter(values.adapter ?? "go");
  }
  return {
    repoDir: values["repo-dir"]!,
    repo,
    target: values.target,
    resolvedAdapter,
    flag: values.flag!,
    flagFile: values["flag-file"]!,
    evidence: [values.evidence!],
    baseline: (values.baseline ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    retryReason: values["retry-reason"],
    runId: values["run-id"],
    testMedic: values["test-medic"] === true,
    adapter: resolvedAdapter.name,
  };
}

async function main(): Promise<number> {
  const a = parseOneFlagArgs(process.argv.slice(2));
  const runId = a.runId ?? `oneflag-${a.flag}-${Date.now()}`;
  const day = new Date().toISOString().slice(0, 10);
  const log = createRunLog(resolve("runs", day, `${runId}.jsonl`), runId);
  const repoDir = resolve(a.repoDir);
  const adapter = a.resolvedAdapter;

  const surgery = await runSurgeon({
    repoDir,
    baseBranch: "main",
    flag: a.flag,
    flagFile: a.flagFile,
    evidence: a.evidence,
    retryReason: a.retryReason,
    adapter,
    log: log as { write: (e: any) => unknown },
  });
  if (surgery.noChanges) {
    console.log(JSON.stringify({ ok: false, reason: "no changes", branch: surgery.branch, tirionOk: surgery.tirionOk }));
    return 1;
  }
  const branch = `sundown/${a.flag}`;
  const surgeonCommit = execFileSync(GIT_BIN, ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim();
  let checks: Check[] = await runChecks123({
    repoDir,
    baseRef: "main",
    branch,
    role: "surgeon",
    baselineTests: a.baseline,
    adapter,
  });
  let medic: TestMedicResult | undefined;
  let expected = 3;
  const behaviour = checks.find((c) => c.name === "behaviour");
  if (a.testMedic && behaviour && !behaviour.passed) {
    medic = await runTestMedic({
      repoDir,
      flag: a.flag,
      failureOutput: behaviour.detail,
      adapter,
      log: log as { write: (e: any) => unknown },
    });
    if (!medic.noChanges) {
      // Surgeon commits: non-test files only. Test Medic commits: test files only.
      checks = await runChecks123({
        repoDir,
        baseRef: "main",
        branch: surgeonCommit,
        role: "surgeon",
        baselineTests: a.baseline,
        adapter,
      });
      const medicBoundary = await checkBoundaries({ repoDir, baseRef: surgeonCommit, branch: "HEAD", role: "testMedic", adapter });
      checks = [...checks, { ...medicBoundary, detail: `testMedic commits: ${medicBoundary.detail}` }];
      expected = 4;
    }
  }
  const ok = checks.length === expected && checks.every((c) => c.passed);
  console.log(JSON.stringify({
    branch: surgery.branch,
    tirionSessionId: surgery.tirionSessionId,
    filesChanged: surgery.filesChanged,
    linesRemoved: surgery.linesRemoved,
    linesAdded: surgery.linesAdded,
    checks: checks.map((c) => ({ ...c })),
    ...(medic ? { testMedic: { filesChanged: medic.filesChanged, linesRemoved: medic.linesRemoved, linesAdded: medic.linesAdded, tirionSessionId: medic.tirionSessionId, tirionOk: medic.tirionOk, noChanges: medic.noChanges } } : {}),
    ok,
  }));
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      process.exit(1);
    },
  );
}
