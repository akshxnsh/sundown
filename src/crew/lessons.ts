// Cross-flag memory for the night: send-back lessons from earlier flags feed later Surgeon prompts.
// Stored in an Omega Memory SQLite store so lessons persist across nights and are repo-aware.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { SqliteMemoryStore, createMemoryRecord } from "@future-agi/omega-core";
import { redact } from "../log.ts";
import { resolveInside, safeFlagName } from "../validate.ts";

export interface Lesson { flag: string; check: string; text: string; repo?: string }

export const LESSON_MAX_CHARS = 200;
const CHECK_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const WORKSPACE_ID = "sundown";

function dbFile(dir: string): string {
  return resolveInside(dir, join(dir, "lessons.sqlite"));
}

interface Clean { flag: string; check: string; text: string; scopeTag: string }

function clean(raw: unknown): Clean | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = redact(raw) as Record<string, unknown>;
  if (typeof r.flag !== "string" || typeof r.check !== "string" || typeof r.text !== "string") return undefined;
  try {
    const flag = safeFlagName(r.flag);
    if (!CHECK_RE.test(r.check)) return undefined;
    const text = r.text.replace(/\s+/g, " ").trim().slice(0, LESSON_MAX_CHARS);
    if (!text) return undefined;
    if (r.check === "sonar") return { flag, check: r.check, text, scopeTag: "general" };
    // The repo is the caller's own string, not redacted text: validate the original.
    const repo = (raw as { repo?: unknown }).repo;
    if (typeof repo !== "string" || !REPO_RE.test(repo)) return undefined;
    return { flag, check: r.check, text, scopeTag: `repo:${repo}` };
  } catch {
    return undefined;
  }
}

/** Appends one lesson. Returns false when it is invalid or a duplicate (same scope, check and text). */
export async function appendLesson(dir: string, lesson: Lesson): Promise<boolean> {
  const l = clean(lesson);
  if (!l) return false;
  const file = dbFile(dir);
  mkdirSync(dir, { recursive: true });
  const store = await SqliteMemoryStore.open(file);
  try {
    const existing = await store.list("workspace");
    if (existing.some((e) => e.tags.includes(l.scopeTag) && e.tags.includes(l.check) && e.content === l.text)) return false;
    await store.put(
      createMemoryRecord({
        scope: "workspace",
        workspaceId: WORKSPACE_ID,
        content: l.text,
        tags: ["lesson", l.check, `flag:${l.flag}`, l.scopeTag],
        importance: 0.6,
      }),
    );
    return true;
  } finally {
    await store.close();
  }
}

/** The newest `max` distinct lesson texts of `repo` plus general ones, oldest first; lessons written by `excludeFlag` are never returned. */
export async function loadLessons(dir: string, repo: string, max = 3, excludeFlag?: string): Promise<string[]> {
  if (!REPO_RE.test(repo)) return [];
  const file = dbFile(dir);
  if (!existsSync(file)) return [];
  const store = await SqliteMemoryStore.open(file);
  try {
    const all = (await store.list("workspace"))
      .filter((r) => r.tags.includes("lesson") && (r.tags.includes(`repo:${repo}`) || r.tags.includes("general")))
      .map((r, i) => ({ r, i }))
      .sort((a, b) => Date.parse(a.r.createdAt) - Date.parse(b.r.createdAt) || a.i - b.i)
      .map((x) => x.r);
    const seen = new Set<string>();
    const picked: string[] = [];
    for (let i = all.length - 1; i >= 0 && picked.length < max; i--) {
      const l = all[i]!;
      if (excludeFlag !== undefined && l.tags.includes(`flag:${excludeFlag}`)) continue;
      if (seen.has(l.content)) continue;
      seen.add(l.content);
      picked.push(l.content);
    }
    return picked.reverse();
  } finally {
    await store.close();
  }
}
