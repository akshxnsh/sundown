// One-flag CLI: Surgeon, then Court checks 1 to 3. Never pushes, never opens a PR.
import { parseArgs } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runSurgeon } from "../agents/surgeon.ts";
import { checkBranchBoundaries, runChecks123 } from "../agents/court.ts";
import type { Check } from "../agents/court.ts";
import { runTestMedic } from "../agents/testMedic.ts";
import type { TestMedicResult } from "../agents/testMedic.ts";
import { execFileSync } from "node:child_process";
import { GIT_BIN } from "../tools/bins.ts";
import { createRunLog } from "../log.ts";
import { getAdapter } from "../targets/index.ts";
import type { TargetAdapter } from "../targets/index.ts";
import { adapterFor, DEFAULT_PR, loadTargets, sonarProjectKeyFor } from "../targets/config.ts";
import type { PrConfig } from "../targets/config.ts";
import { branchFor } from "../validate.ts";

export const DEFAULT_TARGETS_FILE = "sundown.targets.yml";

const FLAG_NAME_RE = /^[A-Za-z0-9_]{1,80}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const TARGET_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/;
const BASELINE_RE = /^[\w@+./:=[\]-]{1,300}$/;
/** Free text with a length limit (any character, including newlines). */
const TEXT_RE = /^[\s\S]{0,20000}$/;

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
  /** The target's baseBranch; "main" without --target. */
  baseBranch: string;
  /** The target's SonarQube project key; unset without --target. */
  sonarProjectKey?: string;
  /** The target's `pr` config (defaults without --target). */
  pr: PrConfig;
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
  // ---- Trust boundary: every CLI value is converted here into a rebuilt, trusted value. ----
  const root = path.resolve(process.env.SUNDOWN_WORKSPACE_ROOT ?? process.cwd() + "/..");

  // (a) names and ids: explicit regex guard, then rebuild from the matched text.
  const flagMatch = FLAG_NAME_RE.exec(values.flag!);
  if (!FLAG_NAME_RE.test(values.flag!) || !flagMatch) throw new Error("invalid --flag");
  const flag = flagMatch[0];

  let runId: string | undefined;
  if (values["run-id"] !== undefined) {
    const m = RUN_ID_RE.exec(values["run-id"]);
    if (!RUN_ID_RE.test(values["run-id"]) || !m) throw new Error("invalid --run-id");
    runId = m[0];
  }

  let retryReason: string | undefined;
  if (values["retry-reason"] !== undefined) {
    const m = TEXT_RE.exec(values["retry-reason"]);
    if (!TEXT_RE.test(values["retry-reason"]) || !m) throw new Error("invalid --retry-reason (too long)");
    retryReason = m[0];
  }

  const evidenceMatch = TEXT_RE.exec(values.evidence!);
  if (!TEXT_RE.test(values.evidence!) || !evidenceMatch) throw new Error("invalid --evidence (too long)");
  const evidence = evidenceMatch[0];

  const baseline: string[] = [];
  for (const part of (values.baseline ?? "").split(",")) {
    const item = part.trim();
    if (!item) continue;
    const m = BASELINE_RE.exec(item);
    if (!BASELINE_RE.test(item) || !m) throw new Error(`invalid --baseline entry ${JSON.stringify(item)}`);
    baseline.push(m[0]);
  }

  let adapterName: string | undefined;
  if (values.adapter !== undefined) {
    const m = NAME_RE.exec(values.adapter);
    if (!NAME_RE.test(values.adapter) || !m) throw new Error(`invalid --adapter ${JSON.stringify(values.adapter)}`);
    adapterName = m[0];
  }

  // (b) directories and files: resolve against the trusted root and check containment in this function.
  const repoFull = path.resolve(root, values["repo-dir"]!);
  if (!(repoFull === root || repoFull.startsWith(root + path.sep))) {
    throw new Error("--repo-dir escapes the workspace root");
  }
  if (!fs.existsSync(repoFull)) throw new Error("--repo-dir does not exist");
  const repoDir = path.relative(root, repoFull) === "" ? root : path.join(root, path.relative(root, repoFull));

  let targetsFile = path.resolve(DEFAULT_TARGETS_FILE);
  if (values["targets-file"] !== undefined) {
    const tfFull = path.resolve(root, values["targets-file"]);
    if (!(tfFull === root || tfFull.startsWith(root + path.sep))) {
      throw new Error("--targets-file escapes the workspace root");
    }
    targetsFile = path.join(root, path.relative(root, tfFull));
  }

  // (c) flag file: relative, no `..`, inside repoDir.
  const rawFlagFile = values["flag-file"]!;
  if (path.isAbsolute(rawFlagFile) || rawFlagFile.split(/[\\/]/).includes("..")) {
    throw new Error("--flag-file must be a relative path inside the repo without '..'");
  }
  const flagFull = path.resolve(repoDir, rawFlagFile);
  if (!(flagFull === repoDir || flagFull.startsWith(repoDir + path.sep))) {
    throw new Error("--flag-file escapes the repo directory");
  }
  const flagFile = path.relative(repoDir, flagFull).split(path.sep).join("/");
  if (flagFile === "") throw new Error("--flag-file must name a file");

  let repo: string;
  let target: string | undefined;
  let resolvedAdapter: TargetAdapter;
  let baseBranch = "main";
  let sonarProjectKey: string | undefined;
  let pr: PrConfig = { ...DEFAULT_PR, labels: [] };
  if (values.target) {
    const tm = TARGET_KEY_RE.exec(values.target);
    if (!TARGET_KEY_RE.test(values.target) || !tm) throw new Error(`invalid --target ${JSON.stringify(values.target)}`);
    const targetKey = tm[0];
    const targets = loadTargets(targetsFile, values["targets-file"] !== undefined ? root : process.cwd());
    if (!Object.hasOwn(targets, targetKey)) {
      throw new Error(`unknown target ${JSON.stringify(targetKey)}; known: ${Object.keys(targets).join(", ")}`);
    }
    const t = targets[targetKey]!;
    if (adapterName !== undefined && adapterName !== t.adapter) {
      throw new Error(`--adapter ${adapterName} conflicts with target ${targetKey} (adapter ${t.adapter})`);
    }
    if (values.repo !== undefined && values.repo !== t.repo) {
      throw new Error(`--repo conflicts with target ${targetKey} (repo ${t.repo})`);
    }
    target = targetKey;
    repo = t.repo;
    resolvedAdapter = adapterFor(t);
    baseBranch = t.baseBranch;
    sonarProjectKey = sonarProjectKeyFor(t);
    pr = t.pr;
  } else {
    if (values.repo === "gitaly") repo = "gitaly";
    else if (values.repo === "mattermost") repo = "mattermost";
    else throw new Error(`--repo must be gitaly or mattermost, got ${JSON.stringify(values.repo)}`);
    resolvedAdapter = getAdapter(adapterName ?? "go");
  }
  return {
    repoDir,
    repo,
    target,
    resolvedAdapter,
    baseBranch,
    pr,
    ...(sonarProjectKey ? { sonarProjectKey } : {}),
    flag,
    flagFile,
    evidence: [evidence],
    baseline,
    retryReason,
    runId,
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
    baseBranch: a.baseBranch,
    flag: a.flag,
    flagFile: a.flagFile,
    evidence: a.evidence,
    retryReason: a.retryReason,
    adapter,
    branchPrefix: a.pr.branchPrefix,
    log: log as { write: (e: any) => unknown },
  });
  if (surgery.noChanges) {
    console.log(JSON.stringify({ ok: false, reason: "no changes", branch: surgery.branch, tirionOk: surgery.tirionOk }));
    return 1;
  }
  const branch = branchFor(a.flag, a.pr.branchPrefix);
  const surgeonCommit = execFileSync(GIT_BIN, ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8", windowsHide: true }).trim();
  let checks: Check[] = await runChecks123({
    repoDir,
    baseRef: a.baseBranch,
    branch,
    role: "surgeon",
    baselineTests: a.baseline,
    adapter,
  });
  let medic: TestMedicResult | undefined;
  const behaviour = checks.find((c) => c.name === "behaviour");
  if (a.testMedic && behaviour && !behaviour.passed) {
    medic = await runTestMedic({
      repoDir,
      flag: a.flag,
      failureOutput: behaviour.detail,
      adapter,
      branchPrefix: a.pr.branchPrefix,
      log: log as { write: (e: any) => unknown },
    });
    if (!medic.noChanges) {
      // Surgeon commits: non-test files only. Test Medic commits: test files only.
      const bb = await checkBranchBoundaries({ repoDir, baseRef: a.baseBranch, branch, adapter });
      checks = [bb.check];
      if (bb.check.passed) {
        const rest = await runChecks123({
          repoDir,
          baseRef: a.baseBranch,
          branch: bb.surgeonRef,
          role: "surgeon",
          baselineTests: a.baseline,
          adapter,
        });
        checks = [bb.check, ...rest.slice(1)];
      }
    }
  }
  const ok = checks.length === 3 && checks.every((c) => c.passed);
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
