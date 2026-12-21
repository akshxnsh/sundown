// Scout part 3: decide whether a candidate flag is removed or held, with one small model call at most.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Candidate } from "./discover.ts";
import { DEFAULT_STAGE_OK } from "../targets/config.ts";
import { limitErrorFrom, runTirion } from "../tools/tirion.ts";
import type { TirionOpts } from "../tools/tirion.ts";
import { safeFlagName } from "../validate.ts";

export interface Decision {
  decision: "remove" | "hold";
  reason: string;
  source: "rule" | "model";
}

const MAX_ISSUE_CHARS = 6000;
const DEFAULT_MIN_AGE_DAYS = 180;

/** Prompt for the remove-or-hold question; the issue text is trimmed to 6000 characters. */
export function buildIssuePrompt(flag: string, issueText: string): string {
  const text = issueText.length > MAX_ISSUE_CHARS ? issueText.slice(0, MAX_ISSUE_CHARS) : issueText;
  return [
    `Feature flag "${flag}" is on by default and is a candidate for removal.`,
    "Below is the linked issue (body and comments). Decide whether the flag can be removed now or must be held.",
    "Hold if the issue says the flag is still needed, a rollout or fix is pending, or the evidence is unclear.",
    "",
    "--- issue text ---",
    text,
    "--- end issue text ---",
    "",
    'Reply with a single JSON object and nothing else: {"decision":"remove"|"hold","reason":"<one sentence naming the evidence>"}',
  ].join("\n");
}

const UNUSABLE: Decision = { decision: "hold", reason: "model answer unusable", source: "model" };

function parseAnswer(text: string): Decision {
  let v: unknown;
  try { v = JSON.parse(text.trim()); } catch { return UNUSABLE; }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return UNUSABLE;
  const { decision, reason } = v as Record<string, unknown>;
  if (decision !== "remove" && decision !== "hold") return UNUSABLE;
  if (typeof reason !== "string" || reason.trim() === "") return UNUSABLE;
  return { decision, reason: reason.trim(), source: "model" };
}

export async function decideFlag(o: {
  candidate: Candidate;
  baseline: { usable: boolean; detail: string; readSites?: string[] };
  issueText?: string;
  minAgeDays?: number;
  /** Stages that allow removal; default DEFAULT_STAGE_OK. */
  stageOk?: readonly string[];
  askModel?: (prompt: string) => Promise<string>;
  log: { write: (e: any) => unknown };
}): Promise<Decision> {
  const flag = safeFlagName(o.candidate.name);
  const minAge = o.minAgeDays ?? DEFAULT_MIN_AGE_DAYS;
  const c = o.candidate;

  const finish = (d: Decision): Decision => {
    o.log.write({ agent: "scout", event: "decision", flag, data: { decision: d.decision, reason: d.reason, source: d.source } });
    return d;
  };
  const hold = (reason: string) => finish({ decision: "hold", reason, source: "rule" });

  if (!o.baseline.usable) return hold(`baseline not usable: ${o.baseline.detail}`);
  if (o.baseline.readSites !== undefined && o.baseline.readSites.length === 0) {
    return hold("no read site in this repo; plugins outside it may still read the flag");
  }
  if (c.ageDays === undefined) return hold("age unknown: no age source for this flag, so it can't be proven old enough");
  if (c.ageDays !== undefined && c.ageDays < minAge) return hold(`too new: ${c.ageDays} days old, minimum ${minAge}`);
  const stageOk = o.stageOk ?? DEFAULT_STAGE_OK;
  if (c.stage !== undefined && !stageOk.includes(c.stage)) return hold(`stage is ${c.stage}, not ${stageOk.join(" or ")}`);

  if (o.issueText === undefined) {
    return finish({ decision: "remove", reason: "on by default, old enough, baseline tests recorded; no linked issue", source: "rule" });
  }
  if (!o.askModel) return hold("linked issue present but no model available");

  const prompt = buildIssuePrompt(flag, o.issueText);
  o.log.write({ agent: "scout", event: "model_call", flag, data: { prompt } });
  let answer: string;
  try { answer = await o.askModel(prompt); } catch { return finish(UNUSABLE); }
  return finish(parseAnswer(answer));
}

/** askModel backed by headless Tirion in a scratch directory; the prompt forbids edits. */
export function tirionAskModel(opts: {
  scratchDir?: string; // default: a fresh temp directory, removed afterwards
  bin?: string;
  binArgs?: string[];
  timeoutSec?: number;
  log?: TirionOpts["log"];
  flag?: string;
}): (prompt: string) => Promise<string> {
  return async (prompt) => {
    const own = opts.scratchDir === undefined;
    const cwd = opts.scratchDir ?? mkdtempSync(join(tmpdir(), "scout-model-"));
    try {
      const res = await runTirion({
        prompt: `${prompt}\n\nDo not edit any files. Reply with the JSON only.`,
        cwd,
        timeoutSec: opts.timeoutSec ?? 120,
        maxRetries: 0,
        agent: "scout",
        ...(opts.bin ? { bin: opts.bin } : {}),
        ...(opts.binArgs ? { binArgs: opts.binArgs } : {}),
        ...(opts.log ? { log: opts.log } : {}),
        ...(opts.flag ? { flag: opts.flag } : {}),
      });
      if (res.limited) throw limitErrorFrom(res);
      return res.finalText;
    } finally {
      if (own) rmSync(cwd, { recursive: true, force: true });
    }
  };
}
