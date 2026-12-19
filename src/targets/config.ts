// sundown.targets.yml loader. A hand-written parser for the small YAML subset we use:
// nested maps by 2-space indentation, `- item` lists, quoted and plain scalars, `#` comments.
import { readFileSync } from "node:fs";
import type { TargetAdapter } from "./adapter.ts";
import { adapterNames, getAdapter } from "./index.ts";

export interface FlagDiscovery {
  globs: string[];
  /** Free text: how Scout detects a flag that is on by default. */
  onByDefault: string;
  /** Free text: where a flag's age comes from. */
  ageSource: string;
}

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
  /** Seconds Court waits for the SonarQube gate; default 600. */
  sonarWaitSec?: number;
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

const TARGET_KEYS = ["repo", "adapter", "localDir", "container", "flagDiscovery", "regenerate", "generatedPaths", "baseline", "build", "buildTimeoutSec", "sonarWaitSec"];
const DISCOVERY_KEYS = ["globs", "onByDefault", "ageSource"];
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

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
      },
      regenerate: strList(t.regenerate, `${where} regenerate`),
      generatedPaths: strList(t.generatedPaths, `${where} generatedPaths`),
    };
    if (t.baseline !== undefined) cfg.baseline = str(t.baseline, `${where} baseline`, false);
    const build = strList(t.build, `${where} build`);
    if (build.length) cfg.build = build;
    if (t.buildTimeoutSec !== undefined && t.buildTimeoutSec !== "") {
      const raw = str(t.buildTimeoutSec, `${where} buildTimeoutSec`);
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`${where} buildTimeoutSec must be a positive whole number, got ${JSON.stringify(raw)}`);
      }
      cfg.buildTimeoutSec = n;
    }
    if (t.sonarWaitSec !== undefined && t.sonarWaitSec !== "") {
      const raw = str(t.sonarWaitSec, `${where} sonarWaitSec`);
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`${where} sonarWaitSec must be a positive whole number, got ${JSON.stringify(raw)}`);
      }
      cfg.sonarWaitSec = n;
    }
    out[name] = cfg;
  }
  return out;
}

export function loadTargets(path: string): Targets {
  return parseTargets(readFileSync(path, "utf8"), path);
}

/** The target's adapter with container, regenerate command and generated paths taken from config. */
export function adapterFor(target: TargetConfig): TargetAdapter {
  const base = getAdapter(target.adapter);
  const regen = target.regenerate.length ? target.regenerate : base.regenerateCommand();
  const build = target.build?.length ? target.build : null;
  return {
    ...base,
    buildCommand: build ? () => [...build] : base.buildCommand.bind(base),
    ...(target.buildTimeoutSec !== undefined ? { buildTimeoutSec: target.buildTimeoutSec } : {}),
    containerImage: target.container || base.containerImage,
    regenerateCommand: () => (regen ? [...regen] : null),
    generatedPaths: [...(base.generatedPaths ?? []), ...target.generatedPaths],
  };
}
