// Input validators for values that reach the filesystem, git or child processes.
import { isAbsolute, relative, resolve } from "node:path";

const FLAG_RE = /^[a-z0-9_]+$/i;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const BRANCH_REST_RE = /^[A-Za-z0-9_/-]+$/;
const REF_RE = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const PACKAGE_PATH_RE = /^\.(\/[\w.-]+)*$/;

export function safeFlagName(name: string): string {
  if (typeof name !== "string" || name.length === 0 || name.length > 80 || !FLAG_RE.test(name)) {
    throw new Error("invalid flag name");
  }
  return name;
}

export function safeSessionId(id: string): string {
  if (typeof id !== "string" || !SESSION_ID_RE.test(id)) throw new Error("invalid session id");
  return id;
}

const BRANCH_PREFIX_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]*(\/[A-Za-z0-9_-]+)*\/$/;

/** A branch prefix such as "sundown/": safe words ending in "/". Comes from target config, never from model output. */
export function safeBranchPrefix(prefix: string): string {
  if (typeof prefix !== "string" || prefix.length > 40 || !BRANCH_PREFIX_RE.test(prefix)) throw new Error("invalid branch prefix");
  return prefix;
}

/** `<prefix><flag>`, validated. The prefix defaults to "sundown/". */
export function branchFor(flag: string, prefix: string = "sundown/"): string {
  return safeBranch(`${safeBranchPrefix(prefix)}${safeFlagName(flag)}`, prefix);
}

export function safeBranch(branch: string, prefix: string = "sundown/"): string {
  safeBranchPrefix(prefix);
  if (typeof branch !== "string" || !branch.startsWith(prefix) || !BRANCH_REST_RE.test(branch.slice(prefix.length))) {
    throw new Error("invalid branch name");
  }
  return branch;
}

/** A git ref such as "main" or "sundown/x": never starts with "-" and has no ".." or odd characters. */
export function safeRef(ref: string): string {
  if (typeof ref !== "string" || !REF_RE.test(ref) || ref.includes("..") || ref.length > 200) {
    throw new Error("invalid git ref");
  }
  return ref;
}

/** A Go package path relative to the repo, e.g. "." or "./internal/foo". */
export function safePackagePath(p: string): string {
  if (typeof p !== "string" || !PACKAGE_PATH_RE.test(p)) throw new Error("invalid package path");
  return p;
}

/** Trusted root for CLI-supplied files: SUNDOWN_WORKSPACE_ROOT, else the parent of the working directory. */
export function workspaceRoot(): string {
  return resolve(process.env.SUNDOWN_WORKSPACE_ROOT ?? process.cwd() + "/..");
}

/** Resolve `p` against `base`; throw if the result is not `base` or inside it. */
export function resolveInside(base: string, p: string): string {
  const root = resolve(base);
  const full = resolve(root, p);
  const rel = relative(root, full);
  if (rel === "" ) return full;
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("path escapes base directory");
  return full;
}
