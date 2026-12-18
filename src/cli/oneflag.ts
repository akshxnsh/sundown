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
import type { Repo } from "../types.ts";
import { getAdapter } from "../targets/index.ts";

export interface OneFlagArgs {
  repoDir: string;
  repo: Repo;
  flag: string;
  flagFile: string;
  evidence: string[];
  baseline: string[];
  retryReason?: string;
  runId?: string;
  testMedic: boolean;
  adapter: string;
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
    },
    allowPositionals: false,
    strict: true,
  });
  for (const k of ["repo-dir", "repo", "flag", "flag-file", "evidence"] as const) {
    if (!values[k]) throw new Error(`missing required --${k}`);
  }
  if (values.repo !== "gitaly" && values.repo !== "mattermost") {
    throw new Error(`--repo must be gitaly or mattermost, got ${values.repo}`);
  }
  return {
    repoDir: values["repo-dir"]!,
    repo: values.repo,
    flag: values.flag!,
    flagFile: values["flag-file"]!,
    evidence: [values.evidence!],
    baseline: (values.baseline ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    retryReason: values["retry-reason"],
    runId: values["run-id"],
    testMedic: values["test-medic"] === true,
    adapter: getAdapter(values.adapter ?? "go").name,
  };
}

async function main(): Promise<number> {
  const a = parseOneFlagArgs(process.argv.slice(2));
  const runId = a.runId ?? `oneflag-${a.flag}-${Date.now()}`;
  const day = new Date().toISOString().slice(0, 10);
  const log = createRunLog(resolve("runs", day, `${runId}.jsonl`), runId);
  const repoDir = resolve(a.repoDir);
  const adapter = getAdapter(a.adapter);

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
