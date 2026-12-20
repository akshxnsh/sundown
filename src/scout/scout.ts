// Scout part 4: walk a target's candidate flags, record baselines, decide, and write the queue.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { adapterFor, DEFAULT_PR } from "../targets/config.ts";
import { createGithub } from "../tools/github.ts";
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

const DEFAULT_MAX_READ_SITE_FILES = 12;
const ISSUE_LINK_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+/;

export async function runScout(o: ScoutOptions): Promise<QueueEntry[]> {
  if (!Object.hasOwn(o.targets, o.targetName)) {
    throw new Error(`unknown target ${JSON.stringify(o.targetName)}; known: ${Object.keys(o.targets).join(", ")}`);
  }
  const target = o.targets[o.targetName]!;
  const discover = o.discover ?? discoverFlags;
  const baseline = o.baseline ?? recordBaseline;
  const decide = o.decide ?? decideFlag;
  const readIssue = o.readIssue ?? (() => undefined);
  const now = o.now ?? new Date();
  const limit = o.limit ?? Infinity;
  const repoDir = resolve(o.baseDir ?? ".", target.localDir);
  const adapter = adapterFor(target);
  const branchPrefix = target.pr?.branchPrefix ?? DEFAULT_PR.branchPrefix;

  const countFiles = o.countFiles ?? ((dir: string, flag: string) => filesMentioning(dir, flag).length);
  const maxFiles = target.maxReadSiteFiles ?? DEFAULT_MAX_READ_SITE_FILES;
  const fileCount = new Map<string, number>();
  // Fewest files first (cheap to finish), then oldest; unknown age goes last.
  const ranked = discover({ repoDir, target, now })
    .map((c, i) => {
      let n = 0; // unusable names are held without any work, so they cost nothing
      try {
        n = countFiles(repoDir, safeFlagName(c.name));
      } catch {
        // keep 0
      }
      fileCount.set(c.name, n);
      return { c, i, n };
    })
    .sort((a, b) => a.n - b.n || (b.c.ageDays ?? -1) - (a.c.ageDays ?? -1) || a.i - b.i);
  const candidates = ranked.map((x) => x.c);
  o.log.write({
    agent: "scout",
    event: "scout_rank",
    data: { target: o.targetName, flags: ranked.slice(0, 10).map((x) => ({ flag: x.c.name, files: x.n })) },
  });

  const listOpen =
    o.listOpenBranches ??
    (process.env.SUNDOWN_FAKE === "1" ? () => [] : (repo: string) => createGithub().listOpenSundownBranches(repo, branchPrefix));
  let openBranches = new Set<string>();
  try {
    openBranches = new Set(await listOpen(target.repo));
  } catch (e) {
    o.log.write({ agent: "scout", event: "open_pr_lookup_failed", data: { repo: target.repo, error: e instanceof Error ? e.message : String(e) } });
  }

  const entries: QueueEntry[] = [];
  let queued = 0;
  for (const [idx, c] of candidates.entries()) {
    if (queued >= limit) break;
    if (o.shouldStop?.()) {
      o.log.write({ agent: "scout", event: "scout_stopped_early", data: { target: o.targetName, unexamined: candidates.length - idx } });
      break;
    }
    const evidence = [`${c.file}:${c.line}`, "on by default"];
    if (c.ageDays !== undefined) evidence.push(`age ${c.ageDays} days`);
    if (c.owner !== undefined) evidence.push(`owner ${c.owner}`);
    const owner = c.owner !== undefined ? { owner: c.owner } : {};
    let entry: QueueEntry;
    try {
      try {
        safeFlagName(c.name);
      } catch {
        entry = { repo: o.targetName, flag: c.name, decision: "held", evidence, baselineTests: [], holdReason: "flag name not supported (namespaced or unusual)", ...owner };
        throw entry;
      }
      const files = fileCount.get(c.name) ?? 0;
      if (files > maxFiles) {
        entry = { repo: o.targetName, flag: c.name, decision: "held", evidence, baselineTests: [], holdReason: `too large: ${files} files read this flag (limit ${maxFiles})`, ...owner };
        throw entry;
      }
      if (openBranches.has(`${branchPrefix}${c.name}`)) {
        entry = { repo: o.targetName, flag: c.name, decision: "held", evidence, baselineTests: [], holdReason: "pull request already open", ...owner };
        throw entry;
      }
      let base: Awaited<ReturnType<typeof recordBaseline>>;
      try {
        base = await baseline({ repoDir, flag: c.name, flagFile: c.file, adapter, generatedPaths: target.generatedPaths });
      } catch (e) {
        base = { units: [], passing: [], failing: [], usable: false, readSites: [], detail: `baseline failed: ${e instanceof Error ? e.message : String(e)}` };
      }
      const issueText = await readIssue(c);
      const d = await decide({ candidate: c, baseline: base, ...(issueText !== undefined ? { issueText } : {}), log: o.log });

      const link = issueText !== undefined ? ISSUE_LINK_RE.exec(issueText)?.[0] : undefined;
      if (link) evidence.splice(1, 0, link);

      entry = {
        repo: o.targetName,
        flag: c.name,
        decision: d.decision === "remove" ? "queued" : "held",
        evidence,
        baselineTests: base.passing,
        ...(d.decision === "hold" ? { holdReason: d.reason } : {}),
        ...owner,
      };
    } catch (e) {
      if (e && typeof e === "object" && "holdReason" in e && "decision" in e) {
        entry = e as QueueEntry;
      } else {
        const msg = e instanceof Error ? e.message : String(e);
        o.log.write({ agent: "scout", event: "candidate_error", flag: c.name, data: { error: msg } });
        entry = { repo: o.targetName, flag: c.name, decision: "held", evidence, baselineTests: [], holdReason: msg, ...owner };
      }
    }
    if (entry.decision === "queued") queued++;
    entries.push(entry);
    o.log.write({ agent: "scout", event: "queue_entry", flag: c.name, data: { decision: entry.decision, holdReason: entry.holdReason, evidence } });
  }

  const runsDir = resolve(o.runsDir ?? "runs");
  const file = resolveInside(runsDir, `${now.toISOString().slice(0, 10)}/queue.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(entries, null, 2) + "\n");
  return entries;
}
