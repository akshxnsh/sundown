// Scout part 4: walk a target's candidate flags, record baselines, decide, and write the queue.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { adapterFor, DEFAULT_PR } from "../targets/config.ts";
import { createGithub } from "../tools/github.ts";
import type { TargetAdapter } from "../targets/adapter.ts";
import type { Targets } from "../targets/config.ts";
import type { QueueEntry } from "../types.ts";
import { resolveInside, safeFlagName } from "../validate.ts";
import { filesMentioning, recordBaseline } from "./baseline.ts";
import { decideFlag } from "./decide.ts";
import { discoverFlags } from "./discover.ts";
import type { Candidate } from "./discover.ts";

type ScoutLog = { write: (e: any) => unknown };

export interface ScoutOptions {
  targetName: string;
  targets: Targets;
  limit?: number;
  log: ScoutLog;
  discover?: typeof discoverFlags;
  baseline?: typeof recordBaseline;
  /** Files mentioning a flag (cheap cost estimate); default is one `git grep -l -F` call. */
  countFiles?: (repoDir: string, flag: string) => number;
  decide?: typeof decideFlag;
  /** Issue text for a flag, or undefined when none is known. */
  readIssue?: (c: Candidate) => string | undefined | Promise<string | undefined>;
  /** Base directory for the local checkout; localDir is resolved against it. Default: the current directory. */
  baseDir?: string;
  runsDir?: string;
  now?: Date;
  /** Open PR head refs under the target's branch prefix (default `sundown/`). Default: `gh pr list` (empty under SUNDOWN_FAKE=1). */
  listOpenBranches?: (repo: string) => Promise<string[]> | string[];
  /** Checked before each candidate; true stops scanning (the queue so far is still written). */
  shouldStop?: () => boolean;
}

/** Everything examineCandidate needs besides the candidate itself. */
export interface ExamineContext {
  o: ScoutOptions;
  repoDir: string;
  adapter: TargetAdapter;
  branchPrefix: string;
  maxFiles: number;
  fileCount: Map<string, number>;
  openBranches: Set<string>;
}

const DEFAULT_MAX_READ_SITE_FILES = 12;
const ISSUE_LINK_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+/;

/** Validates the target and builds a context with no file counts and no open branches yet. */
function makeContext(o: ScoutOptions): ExamineContext {
  if (!Object.hasOwn(o.targets, o.targetName)) {
    throw new Error(`unknown target ${JSON.stringify(o.targetName)}; known: ${Object.keys(o.targets).join(", ")}`);
  }
  const target = o.targets[o.targetName]!;
  return {
    o,
    repoDir: resolve(o.baseDir ?? ".", target.localDir),
    adapter: adapterFor(target),
    branchPrefix: target.pr?.branchPrefix ?? DEFAULT_PR.branchPrefix,
    maxFiles: target.maxReadSiteFiles ?? DEFAULT_MAX_READ_SITE_FILES,
    fileCount: new Map<string, number>(),
    openBranches: new Set<string>(),
  };
}

/** Counts files mentioning each candidate (unusable names cost nothing) and stores the counts in the context. */
function countCandidates(ctx: ExamineContext, candidates: Candidate[]): number[] {
  const countFiles = ctx.o.countFiles ?? ((dir: string, flag: string) => filesMentioning(dir, flag).length);
  return candidates.map((c) => {
    let n = 0;
    try {
      n = countFiles(ctx.repoDir, safeFlagName(c.name));
    } catch {
      // keep 0
    }
    ctx.fileCount.set(c.name, n);
    return n;
  });
}

async function loadOpenBranches(ctx: ExamineContext): Promise<void> {
  const { o, branchPrefix } = ctx;
  const repo = o.targets[o.targetName]!.repo;
  const listOpen =
    o.listOpenBranches ??
    (process.env.SUNDOWN_FAKE === "1" ? () => [] : (r: string) => createGithub().listOpenSundownBranches(r, branchPrefix));
  try {
    ctx.openBranches = new Set(await listOpen(repo));
  } catch (e) {
    o.log.write({ agent: "scout", event: "open_pr_lookup_failed", data: { repo, error: e instanceof Error ? e.message : String(e) } });
  }
}

/** Rebuilds the cheap parts of the context for a saved candidate list (no discovery). */
export async function rebuildContext(o: ScoutOptions, candidates: Candidate[]): Promise<ExamineContext> {
  const ctx = makeContext(o);
  countCandidates(ctx, candidates);
  await loadOpenBranches(ctx);
  return ctx;
}

/** Discovers and ranks the candidates (fewest files first, then oldest; unknown age last), logs scout_rank, looks up open PRs. */
export async function prepareScout(o: ScoutOptions): Promise<{ ctx: ExamineContext; candidates: Candidate[] }> {
  const ctx = makeContext(o);
  const discover = o.discover ?? discoverFlags;
  const found = discover({ repoDir: ctx.repoDir, target: o.targets[o.targetName]!, now: o.now ?? new Date() });
  const counts = countCandidates(ctx, found);
  const ranked = found
    .map((c, i) => ({ c, i, n: counts[i]! }))
    .sort((a, b) => a.n - b.n || (b.c.ageDays ?? -1) - (a.c.ageDays ?? -1) || a.i - b.i);
  o.log.write({
    agent: "scout",
    event: "scout_rank",
    data: { target: o.targetName, total: ranked.length, flags: ranked.slice(0, 10).map((x) => ({ flag: x.c.name, files: x.n })) },
  });
  await loadOpenBranches(ctx);
  return { ctx, candidates: ranked.map((x) => x.c) };
}

function heldEntry(ctx: ExamineContext, c: Candidate, evidence: string[], holdReason: string): QueueEntry {
  const owner = c.owner !== undefined ? { owner: c.owner } : {};
  return { repo: ctx.o.targetName, flag: c.name, decision: "held", evidence, baselineTests: [], holdReason, ...owner };
}

/** A reason to hold the candidate without any work, or undefined. */
function holdWithoutWork(ctx: ExamineContext, c: Candidate): string | undefined {
  try {
    safeFlagName(c.name);
  } catch {
    return "flag name not supported (namespaced or unusual)";
  }
  const files = ctx.fileCount.get(c.name) ?? 0;
  if (files > ctx.maxFiles) return `too large: ${files} files read this flag (limit ${ctx.maxFiles})`;
  if (ctx.openBranches.has(`${ctx.branchPrefix}${c.name}`)) return "pull request already open";
  return undefined;
}

async function baselineOf(ctx: ExamineContext, c: Candidate): Promise<Awaited<ReturnType<typeof recordBaseline>>> {
  const baseline = ctx.o.baseline ?? recordBaseline;
  const target = ctx.o.targets[ctx.o.targetName]!;
  try {
    return await baseline({ repoDir: ctx.repoDir, flag: c.name, flagFile: c.file, adapter: ctx.adapter, generatedPaths: target.generatedPaths });
  } catch (e) {
    return { units: [], passing: [], failing: [], usable: false, readSites: [], detail: `baseline failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function decideEntry(ctx: ExamineContext, c: Candidate, evidence: string[]): Promise<QueueEntry> {
  const o = ctx.o;
  const decide = o.decide ?? decideFlag;
  const readIssue = o.readIssue ?? (() => undefined);
  const base = await baselineOf(ctx, c);
  const issueText = await readIssue(c);
  const stageOk = o.targets[o.targetName]!.flagDiscovery.stageOk;
  const d = await decide({ candidate: c, baseline: base, ...(issueText !== undefined ? { issueText } : {}), ...(stageOk ? { stageOk } : {}), log: o.log });
  const link = issueText !== undefined ? ISSUE_LINK_RE.exec(issueText)?.[0] : undefined;
  if (link) evidence.splice(1, 0, link);
  return {
    repo: o.targetName,
    flag: c.name,
    decision: d.decision === "remove" ? "queued" : "held",
    evidence,
    baselineTests: base.passing,
    ...(d.decision === "hold" ? { holdReason: d.reason } : {}),
    ...(c.owner !== undefined ? { owner: c.owner } : {}),
  };
}

/** Examines one candidate (baseline, decision) and writes its queue_entry event. */
export async function examineCandidate(ctx: ExamineContext, c: Candidate): Promise<QueueEntry> {
  const evidence = [`${c.file}:${c.line}`, "on by default"];
  if (c.ageDays !== undefined) evidence.push(`age ${c.ageDays} days`);
  if (c.owner !== undefined) evidence.push(`owner ${c.owner}`);
  let entry: QueueEntry;
  try {
    const reason = holdWithoutWork(ctx, c);
    entry = reason !== undefined ? heldEntry(ctx, c, evidence, reason) : await decideEntry(ctx, c, evidence);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    ctx.o.log.write({ agent: "scout", event: "candidate_error", flag: c.name, data: { error: msg } });
    entry = heldEntry(ctx, c, evidence, msg);
  }
  ctx.o.log.write({ agent: "scout", event: "queue_entry", flag: c.name, data: { decision: entry.decision, holdReason: entry.holdReason, evidence } });
  return entry;
}

export async function runScout(o: ScoutOptions): Promise<QueueEntry[]> {
  const { ctx, candidates } = await prepareScout(o);
  const now = o.now ?? new Date();
  const limit = o.limit ?? Infinity;
  const entries: QueueEntry[] = [];
  let queued = 0;
  for (const [idx, c] of candidates.entries()) {
    if (queued >= limit) break;
    if (o.shouldStop?.()) {
      o.log.write({ agent: "scout", event: "scout_stopped_early", data: { target: o.targetName, unexamined: candidates.length - idx } });
      break;
    }
    const entry = await examineCandidate(ctx, c);
    if (entry.decision === "queued") queued++;
    entries.push(entry);
  }

  const runsDir = resolve(o.runsDir ?? "runs");
  const file = resolveInside(runsDir, `${now.toISOString().slice(0, 10)}/queue.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(entries, null, 2) + "\n");
  return entries;
}
