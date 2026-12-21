// sundown.targets.yml loader. A hand-written parser for the small YAML subset we use:
// nested maps by 2-space indentation, `- item` lists, quoted and plain scalars, `#` comments.
import { readFileSync } from "node:fs";
import type { TargetAdapter } from "./adapter.ts";
import { resolveInside, safeFlagName, safeRef } from "../validate.ts";
import { trimEndChars } from "../text.ts";
import { createGoAdapter } from "./go.ts";
import { adapterNames, getAdapter } from "./index.ts";

export interface FlagDiscovery {
  globs: string[];
  /** Free text: how Scout detects a flag that is on by default. */
  onByDefault: string;
  /** Free text: where a flag's age comes from. */
  ageSource: string;
  /** Flag card: regex source (flags "gm") with group `name` and optional group `stage`; replaces the onByDefault finder. */
  entryPattern?: string;
  /** Stages that allow removal; default DEFAULT_STAGE_OK. */
  stageOk?: string[];
  /** How tests force a flag on; {flag} is replaced. */
  forceOnHint?: string;
}

export const DEFAULT_STAGE_OK: readonly string[] = ["GeneralAvailability"];

/** How a target's pull requests are titled, branched and labelled. */
export interface PrConfig {
  /** Title template; placeholders {flag} and {area}. */
  titleTemplate: string;
  area: string;
  /** Branch name prefix, ends with "/". */
  branchPrefix: string;
  /** Extra labels. */
  labels: string[];
  bodyFooter?: string;
}

export const DEFAULT_PR: PrConfig = {
  titleTemplate: "Remove feature flag {flag}",
  area: "Feature toggles",
  branchPrefix: "sundown/",
  labels: [],
};

export interface TargetConfig {
  repo: string;
  adapter: string;
  localDir: string;
  container: string;
  flagDiscovery: FlagDiscovery;
  regenerate: string[];
  generatedPaths: string[];
  baseline?: string;
  /** Build check command words; falls back to the adapter's. */
  build?: string[];
  buildTimeoutSec?: number;
  /** Scout holds flags read in more files than this; default 12. */
  maxReadSiteFiles?: number;
  /** Heavy Court checks (behaviour tests, leftovers) that may run at once, 1 to 4; default 2, 1 = fully serial. */
  courtParallel?: number;
  /** Seconds Court waits for the SonarQube gate; default 600. */
  sonarWaitSec?: number;
  /** SonarQube project key; default `<owner>_<repo>` from `repo`. */
  sonarProjectKey?: string;
  /** Branch PRs target and branches start from; default "main". */
  baseBranch: string;
  /** Pull request conventions, defaulted. */
  pr: PrConfig;
  /** Repo-relative directory commands run in (e.g. a Go module subdir); "" = repo root. */
  workDir?: string;
  /** Run in workDir before every container command: a shell string, or one argv list. */
  setup?: string | string[];
  /** docker --network value. */
  network?: string;
  /** Extra container environment. */
  containerEnv?: Record<string, string>;
}

export type Targets = Record<string, TargetConfig>;

type Value = string | Value[] | { [key: string]: Value };
type Dict = { [key: string]: Value };
interface Line { indent: number; text: string; no: number }

const KEY_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/** `key: value` -> [key, value-or-empty]; null if the line is not a key line. String methods only. */
function splitKeyLine(text: string): [string, string] | null {
  const i = text.indexOf(":");
  if (i < 1) return null;
  const key = text.slice(0, i);
  if (!KEY_NAME_RE.test(key)) return null;
  const rest = text.slice(i + 1);
  if (rest !== "" && rest.trimStart().length === rest.length) return null;
  return [key, rest.trim()];
}
const BAD_START = new Set(["[", "{", "|", ">", "&", "*", "!", "%", "@", "`"]);

function fail(src: string, no: number, msg: string): never {
  throw new Error(`${src}:${no}: ${msg}`);
}

/** Parses one scalar; strips a trailing comment. Empty string for no value. */
function scalar(raw: string, src: string, no: number): string {
  const s = raw.trim();
  const q = s[0];
  if (q === '"' || q === "'") {
    let out = "";
    let i = 1;
    for (; i < s.length; i++) {
      const c = s[i]!;
      if (q === '"' && c === "\\") {
        const n = s[++i];
        if (n === '"' || n === "\\") out += n;
        else if (n === "n") out += "\n";
        else if (n === "t") out += "\t";
        else fail(src, no, `unsupported escape \\${n ?? ""} in quoted scalar`);
      } else if (c === q) {
        if (q === "'" && s[i + 1] === "'") { out += "'"; i++; } else break;
      } else {
        out += c;
      }
    }
    if (i >= s.length) fail(src, no, "unterminated quoted scalar");
    const rest = s.slice(i + 1).trim();
    if (rest && !rest.startsWith("#")) fail(src, no, `unexpected text after quoted scalar: ${rest}`);
    return out;
  }
  if (s && BAD_START.has(s[0]!)) fail(src, no, `unsupported YAML syntax starting with "${s[0]}"`);
  const hash = s.search(/(^|\s)#/);
  return (hash < 0 ? s : s.slice(0, hash)).trim();
}

function tokenize(text: string, src: string): Line[] {
  const lines: Line[] = [];
  text.replace(/^\uFEFF/, "").split(/\r?\n/).forEach((raw, idx) => {
    const no = idx + 1;
    if (/^\s*(#.*)?$/.test(raw)) return;
    if (/^\s*\t/.test(raw)) fail(src, no, "tabs are not allowed for indentation");
    const indent = raw.length - raw.trimStart().length;
    if (indent % 2 !== 0) fail(src, no, `bad indentation (${indent} spaces); use multiples of 2`);
    lines.push({ indent, text: raw.trim(), no });
  });
  return lines;
}

export function parseYamlSubset(text: string, src = "targets"): Dict {
  const lines = tokenize(text, src);
  let pos = 0;

  const isItem = (t: string) => t === "-" || t.startsWith("- ");

  function block(indent: number): Value {
    return isItem(lines[pos]!.text) ? list(indent) : map(indent);
  }

  function list(indent: number): Value[] {
    const out: Value[] = [];
    while (pos < lines.length && lines[pos]!.indent === indent) {
      const l = lines[pos]!;
      if (!isItem(l.text)) fail(src, l.no, "expected a `- item` list entry");
      const v = scalar(l.text.slice(1), src, l.no);
      if (!v && !/^-\s*(""|'')/.test(l.text)) fail(src, l.no, "empty list item");
      if (!/^\s*["']/.test(l.text.slice(1)) && /:(\s|$)/.test(v)) fail(src, l.no, "maps inside lists are not supported; quote the item");
      out.push(v);
      pos++;
    }
    return out;
  }

  function map(indent: number): Dict {
    const out: Dict = Object.create(null) as Dict;
    while (pos < lines.length && lines[pos]!.indent === indent) {
      const l = lines[pos]!;
      if (isItem(l.text)) fail(src, l.no, "list item where a `key: value` was expected");
      const m = splitKeyLine(l.text);
      if (!m) fail(src, l.no, `cannot parse line: ${l.text}`);
      const key = m[0];
      if (key === "__proto__") fail(src, l.no, "forbidden key __proto__");
      if (key in out) fail(src, l.no, `duplicate key "${key}"`);
      pos++;
      const rest = m[1];
      if (rest && !rest.startsWith("#")) {
        out[key] = scalar(rest, src, l.no);
      } else if (pos < lines.length && lines[pos]!.indent > indent) {
        if (lines[pos]!.indent !== indent + 2) fail(src, lines[pos]!.no, `bad indentation; expected ${indent + 2} spaces`);
        out[key] = block(indent + 2);
      } else {
        out[key] = "";
      }
    }
    if (pos < lines.length && lines[pos]!.indent > indent) {
      fail(src, lines[pos]!.no, "bad indentation: unexpected deeper line");
    }
    return out;
  }

  if (!lines.length) return Object.create(null) as Dict;
  if (lines[0]!.indent !== 0) fail(src, lines[0]!.no, "bad indentation: top level must start at column 0");
  const root = block(0);
  if (pos < lines.length) fail(src, lines[pos]!.no, "bad indentation: line does not match any enclosing block");
  if (typeof root === "string" || Array.isArray(root)) fail(src, lines[0]!.no, "top level must be a map of targets");
  return root;
}

const TARGET_KEYS = ["repo", "adapter", "localDir", "container", "flagDiscovery", "regenerate", "generatedPaths", "baseline", "build", "buildTimeoutSec", "maxReadSiteFiles", "courtParallel", "sonarWaitSec", "sonarProjectKey", "baseBranch", "workDir", "setup", "network", "containerEnv", "pr"];
const PR_KEYS = ["titleTemplate", "area", "branchPrefix", "labels", "bodyFooter"];
const TITLE_MAX = 200;
const AREA_MAX = 60;
const PREFIX_MAX = 40;
const LABEL_MAX = 50;
const MAX_LABELS = 20;
const FOOTER_MAX = 2000;
const PREFIX_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]*(\/[A-Za-z0-9_-]+)*\/$/;
const MD_LINK_RE = /\]\s*\(|\[[^\]]*\]\s*\[|<?https?:\/\/|<[^>]*>/i;

function oneLine(v: string, where: string, max: number): string {
  if (/[\0\r\n]/.test(v)) throw new Error(`${where} must be a single line`);
  if (v.length > max) throw new Error(`${where} is too long (max ${max} characters)`);
  return v;
}

function parsePr(raw: Value, where: string): PrConfig {
  const d = dict(raw, where);
  noUnknown(d, PR_KEYS, where);
  const pr: PrConfig = { ...DEFAULT_PR, labels: [] };
  if (d.titleTemplate !== undefined && d.titleTemplate !== "") {
    const t = oneLine(str(d.titleTemplate, `${where}.titleTemplate`), `${where}.titleTemplate`, TITLE_MAX);
    for (const m of t.matchAll(/[{}][^{}]*[{}]?/g)) {
      if (m[0] !== "{flag}" && m[0] !== "{area}") {
        throw new Error(`${where}.titleTemplate has an unknown placeholder or stray brace: ${JSON.stringify(m[0])}; allowed: {flag}, {area}`);
      }
    }
    if (MD_LINK_RE.test(t)) throw new Error(`${where}.titleTemplate must not contain links`);
    pr.titleTemplate = t;
  }
  if (d.area !== undefined && d.area !== "") {
    const a = oneLine(str(d.area, `${where}.area`), `${where}.area`, AREA_MAX);
    if (MD_LINK_RE.test(a) || /[{}]/.test(a)) throw new Error(`${where}.area must be plain text`);
    pr.area = a;
  }
  if (d.branchPrefix !== undefined && d.branchPrefix !== "") {
    const p = oneLine(str(d.branchPrefix, `${where}.branchPrefix`), `${where}.branchPrefix`, PREFIX_MAX);
    if (!PREFIX_RE.test(p)) throw new Error(`${where}.branchPrefix must be safe words ending in "/", got ${JSON.stringify(p)}`);
    pr.branchPrefix = p;
  }
  const labels = strList(d.labels, `${where}.labels`);
  if (labels.length > MAX_LABELS) throw new Error(`${where}.labels has too many entries (max ${MAX_LABELS})`);
  pr.labels = labels.map((l, i) => {
    const s = oneLine(l, `${where}.labels[${i}]`, LABEL_MAX);
    if (!s.trim() || s.includes(",")) throw new Error(`${where}.labels[${i}] must be non-empty and contain no commas`);
    return s;
  });
  if (d.bodyFooter !== undefined && d.bodyFooter !== "") {
    const f = str(d.bodyFooter, `${where}.bodyFooter`);
    if (f.length > FOOTER_MAX || f.includes("\0")) throw new Error(`${where}.bodyFooter is too long or has a NUL (max ${FOOTER_MAX} characters)`);
    pr.bodyFooter = f;
  }
  return pr;
}

/** Pull request title for a flag from the target's `pr` config. */
export function renderPrTitle(pr: Pick<PrConfig, "titleTemplate" | "area">, flag: string): string {
  const f = safeFlagName(flag);
  return pr.titleTemplate.replace(/\{(flag|area)\}/g, (_m, k: string) => (k === "flag" ? f : pr.area));
}
const DISCOVERY_KEYS = ["globs", "onByDefault", "ageSource", "entryPattern", "stageOk", "forceOnHint"];
const ENTRY_PATTERN_MAX = 500;
const HINT_MAX = 500;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const NETWORK_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WORKDIR_SEG_RE = /^[\w.-]+$/;

/** Repo-relative directory without `..`, absolute or odd characters; "" is the root. */
export function safeWorkDir(v: string, where: string): string {
  const p = trimEndChars(v, "/");
  if (p === "") return "";
  const segs = p.split("/");
  if (segs.some((s) => s === "." || s === ".." || !WORKDIR_SEG_RE.test(s))) {
    throw new Error(`${where} must be a relative directory inside the repo, got ${JSON.stringify(v)}`);
  }
  return segs.join("/");
}

function str(v: Value | undefined, where: string, required = true): string {
  if (v === undefined) {
    if (required) throw new Error(`${where} is required`);
    return "";
  }
  if (typeof v !== "string") throw new Error(`${where} must be a text value`);
  if (required && !v) throw new Error(`${where} must not be empty`);
  return v;
}

function strList(v: Value | undefined, where: string, required = false): string[] {
  if (v === undefined || v === "") {
    if (required) throw new Error(`${where} is required and must be a list`);
    return [];
  }
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`${where} must be a list of text items`);
  return v as string[];
}

function dict(v: Value | undefined, where: string): Dict {
  if (v === undefined || typeof v === "string" || Array.isArray(v)) throw new Error(`${where} must be a map`);
  return v;
}

function noUnknown(d: Dict, allowed: string[], where: string) {
  for (const k of Object.keys(d)) {
    if (!allowed.includes(k)) throw new Error(`unknown key "${k}" in ${where}; allowed: ${allowed.join(", ")}`);
  }
}

/** The optional flag card keys of flagDiscovery. */
function parseCard(fd: Dict, where: string): Pick<FlagDiscovery, "entryPattern" | "stageOk" | "forceOnHint"> {
  const out: Pick<FlagDiscovery, "entryPattern" | "stageOk" | "forceOnHint"> = {};
  const stageOk = strList(fd.stageOk, `${where}.stageOk`);
  if (stageOk.some((s) => !s.trim())) throw new Error(`${where}.stageOk items must not be empty`);
  if (stageOk.length) out.stageOk = stageOk;
  const pattern = str(fd.entryPattern, `${where}.entryPattern`, false);
  if (pattern) {
    if (pattern.length > ENTRY_PATTERN_MAX) throw new Error(`${where}.entryPattern is too long (max ${ENTRY_PATTERN_MAX} characters)`);
    let groups: object;
    try {
      new RegExp(pattern, "gm");
      // The empty alternative always matches, which exposes the pattern's group names.
      groups = new RegExp(`${pattern}|`, "gm").exec("")?.groups ?? {};
    } catch (e) {
      throw new Error(`${where}.entryPattern does not compile: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!Object.hasOwn(groups, "name")) throw new Error(`${where}.entryPattern must contain the named group (?<name>...)`);
    if (Object.hasOwn(groups, "stage") && !stageOk.length) {
      throw new Error(`${where}.stageOk is required when entryPattern has a (?<stage>...) group`);
    }
    out.entryPattern = pattern;
  }
  const hint = str(fd.forceOnHint, `${where}.forceOnHint`, false);
  if (hint) out.forceOnHint = oneLine(hint, `${where}.forceOnHint`, HINT_MAX);
  return out;
}

export function parseTargets(text: string, src = "targets"): Targets {
  const root = parseYamlSubset(text, src);
  const out: Targets = Object.create(null) as Targets;
  for (const [name, raw] of Object.entries(root)) {
    const where = `target "${name}"`;
    const t = dict(raw, where);
    noUnknown(t, TARGET_KEYS, where);
    const adapter = str(t.adapter, `${where} adapter`);
    if (!adapterNames().includes(adapter)) {
      throw new Error(`${where}: unknown adapter ${JSON.stringify(adapter)}; known: ${adapterNames().join(", ")}`);
    }
    const repo = str(t.repo, `${where} repo`);
    if (!REPO_RE.test(repo)) throw new Error(`${where}: repo must be owner/name, got ${JSON.stringify(repo)}`);
    const fd = dict(t.flagDiscovery, `${where} flagDiscovery`);
    noUnknown(fd, DISCOVERY_KEYS, `${where} flagDiscovery`);
    const cfg: TargetConfig = {
      repo,
      adapter,
      localDir: str(t.localDir, `${where} localDir`),
      container: str(t.container, `${where} container`, false),
      flagDiscovery: {
        globs: strList(fd.globs, `${where} flagDiscovery.globs`, true),
        onByDefault: str(fd.onByDefault, `${where} flagDiscovery.onByDefault`),
        ageSource: str(fd.ageSource, `${where} flagDiscovery.ageSource`),
        ...parseCard(fd, `${where} flagDiscovery`),
      },
      regenerate: strList(t.regenerate, `${where} regenerate`),
      generatedPaths: strList(t.generatedPaths, `${where} generatedPaths`),
      baseBranch: "main",
      pr: { ...DEFAULT_PR, labels: [] },
    };
    if (t.pr !== undefined && t.pr !== "") cfg.pr = parsePr(t.pr, `${where} pr`);
    if (t.baseBranch !== undefined && t.baseBranch !== "") {
      const b = str(t.baseBranch, `${where} baseBranch`);
      try { cfg.baseBranch = safeRef(b); } catch { throw new Error(`${where} baseBranch is not a safe git ref: ${JSON.stringify(b)}`); }
    }
    if (t.workDir !== undefined) {
      const w = safeWorkDir(str(t.workDir, `${where} workDir`, false), `${where} workDir`);
      if (w) cfg.workDir = w;
    }
    if (t.setup !== undefined && t.setup !== "") {
      if (typeof t.setup === "string") {
        if (/[\0\r\n]/.test(t.setup)) throw new Error(`${where} setup must be a single line`);
        cfg.setup = t.setup;
      } else {
        const words = strList(t.setup, `${where} setup`);
        if (words.some((w) => /[\0\r\n]/.test(w))) throw new Error(`${where} setup items must be single-line`);
        cfg.setup = words;
      }
    }
    if (t.network !== undefined && t.network !== "") {
      const n = str(t.network, `${where} network`);
      if (!NETWORK_RE.test(n)) throw new Error(`${where} network has unsafe characters: ${JSON.stringify(n)}`);
      cfg.network = n;
    }
    if (t.containerEnv !== undefined && t.containerEnv !== "") {
      const envd = dict(t.containerEnv, `${where} containerEnv`);
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(envd)) {
        if (!ENV_KEY_RE.test(k)) throw new Error(`${where} containerEnv key ${JSON.stringify(k)} is not a safe name`);
        const val = str(v, `${where} containerEnv.${k}`, false);
        if (/[\0\r\n]/.test(val)) throw new Error(`${where} containerEnv.${k} must be a single line`);
        env[k] = val;
      }
      if (Object.keys(env).length) cfg.containerEnv = env;
    }
    if (t.baseline !== undefined) cfg.baseline = str(t.baseline, `${where} baseline`, false);
    const build = strList(t.build, `${where} build`);
    if (build.length) cfg.build = build;
    if (t.maxReadSiteFiles !== undefined && t.maxReadSiteFiles !== "") {
      const raw = str(t.maxReadSiteFiles, `${where} maxReadSiteFiles`);
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`${where} maxReadSiteFiles must be a positive whole number, got ${JSON.stringify(raw)}`);
      }
      cfg.maxReadSiteFiles = n;
    }
    if (t.buildTimeoutSec !== undefined && t.buildTimeoutSec !== "") {
      const raw = str(t.buildTimeoutSec, `${where} buildTimeoutSec`);
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`${where} buildTimeoutSec must be a positive whole number, got ${JSON.stringify(raw)}`);
      }
      cfg.buildTimeoutSec = n;
    }
    if (t.courtParallel !== undefined && t.courtParallel !== "") {
      const raw = str(t.courtParallel, `${where} courtParallel`);
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1 || n > 4) {
        throw new Error(`${where} courtParallel must be a whole number from 1 to 4, got ${JSON.stringify(raw)}`);
      }
      cfg.courtParallel = n;
    }
    if (t.sonarWaitSec !== undefined && t.sonarWaitSec !== "") {
      const raw = str(t.sonarWaitSec, `${where} sonarWaitSec`);
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`${where} sonarWaitSec must be a positive whole number, got ${JSON.stringify(raw)}`);
      }
      cfg.sonarWaitSec = n;
    }
    if (t.sonarProjectKey !== undefined && t.sonarProjectKey !== "") {
      const k = str(t.sonarProjectKey, `${where} sonarProjectKey`);
      if (!SONAR_KEY_RE.test(k)) throw new Error(`${where} sonarProjectKey has unsafe characters: ${JSON.stringify(k)}`);
      cfg.sonarProjectKey = k;
    }
    out[name] = cfg;
  }
  return out;
}

const SONAR_KEY_RE = /^[A-Za-z0-9_.:-]+$/;

/** SonarQube project key for a target: its `sonarProjectKey`, else `<owner>_<repo>`. Never read from the environment. */
export function sonarProjectKeyFor(t: Pick<TargetConfig, "repo" | "sonarProjectKey">): string {
  return t.sonarProjectKey || t.repo.replace("/", "_");
}

export function loadTargets(path: string, base: string = process.cwd()): Targets {
  const safe = resolveInside(base, path);
  return parseTargets(readFileSync(safe, "utf8"), safe);
}

export interface NightConfig {
  repos: string[];
  endTime: string;
  flagEstimateMin: number;
  /** Minimum run length in hours (0.5 to 12); unset means the night may end as soon as the repos are done. */
  minHours?: number;
}

const NIGHT_KEYS = ["repos", "endTime", "flagEstimateMin", "minHours"];
const END_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DEFAULT_FLAG_ESTIMATE_MIN = 40;

/** Loads the night plan (ordered repo list, end time, per-flag estimate); every repo must be a known target. */
export function loadNightConfig(path: string, targets: Targets, base: string = process.cwd()): NightConfig {
  const safe = resolveInside(base, path);
  const root = parseYamlSubset(readFileSync(safe, "utf8"), safe);
  noUnknown(root, NIGHT_KEYS, "night file");
  const repos = strList(root.repos, "repos", true);
  if (repos.length === 0) throw new Error("repos must list at least one target");
  const seen = new Set<string>();
  repos.forEach((r, i) => {
    if (!Object.hasOwn(targets, r)) throw new Error(`repos[${i}] is not a known target: ${JSON.stringify(r)}; known: ${Object.keys(targets).join(", ")}`);
    if (seen.has(r)) throw new Error(`repos[${i}] is a duplicate: ${JSON.stringify(r)}`);
    seen.add(r);
  });
  const endTime = str(root.endTime, "endTime");
  if (!END_TIME_RE.test(endTime)) throw new Error(`endTime must be HH:MM (00:00 to 23:59), got ${JSON.stringify(endTime)}`);
  let flagEstimateMin = DEFAULT_FLAG_ESTIMATE_MIN;
  if (root.flagEstimateMin !== undefined && root.flagEstimateMin !== "") {
    const raw = str(root.flagEstimateMin, "flagEstimateMin");
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 5 || n > 240) {
      throw new Error(`flagEstimateMin must be a whole number from 5 to 240, got ${JSON.stringify(raw)}`);
    }
    flagEstimateMin = n;
  }
  let minHours: number | undefined;
  if (root.minHours !== undefined && root.minHours !== "") {
    const raw = str(root.minHours, "minHours");
    const n = Number(raw);
    if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(n) || n < 0.5 || n > 12) {
      throw new Error(`minHours must be a number from 0.5 to 12, got ${JSON.stringify(raw)}`);
    }
    minHours = n;
  }
  return { repos: [...repos], endTime, flagEstimateMin, ...(minHours !== undefined ? { minHours } : {}) };
}

/** The target's adapter with container, regenerate command and generated paths taken from config. */
export function adapterFor(target: TargetConfig): TargetAdapter {
  const build = target.build?.length ? target.build : null;
  const wrapped = target.adapter === "go" && (!!target.workDir || target.setup !== undefined);
  const base = wrapped
    ? createGoAdapter({ workDir: target.workDir ?? "", ...(target.setup !== undefined ? { setup: target.setup } : {}), ...(build ? { build } : {}) })
    : getAdapter(target.adapter);
  const regen = target.regenerate.length ? target.regenerate : base.regenerateCommand();
  const env = { ...(base.containerOpts?.env ?? {}), ...(target.containerEnv ?? {}) };
  const containerOpts = (base.containerOpts || target.network || target.containerEnv)
    ? { ...base.containerOpts, ...(Object.keys(env).length ? { env } : {}), ...(target.network ? { network: target.network } : {}) }
    : undefined;
  const hint = target.flagDiscovery.forceOnHint;
  return {
    ...base,
    ...(hint ? { forceFlagOnTests: (flag: string) => hint.replaceAll("{flag}", () => flag) } : {}),
    ...(containerOpts ? { containerOpts } : {}),
    buildCommand: build && !wrapped ? () => [...build] : base.buildCommand.bind(base),
    ...(target.buildTimeoutSec !== undefined ? { buildTimeoutSec: target.buildTimeoutSec } : {}),
    containerImage: target.container || base.containerImage,
    regenerateCommand: () => (regen ? [...regen] : null),
    generatedPaths: [...(base.generatedPaths ?? []), ...target.generatedPaths],
  };
}
