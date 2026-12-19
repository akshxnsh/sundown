// Cross-flag memory for the night: send-back lessons from earlier flags feed later Surgeon prompts.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redact } from "../log.ts";
import { resolveInside, safeFlagName } from "../validate.ts";

export interface Lesson { flag: string; check: string; text: string }

export const LESSON_MAX_CHARS = 200;
const CHECK_RE = /^[A-Za-z0-9_.-]{1,40}$/;

function lessonsFile(dir: string): string {
  return resolveInside(dir, join(dir, "lessons.jsonl"));
}

function clean(raw: unknown): Lesson | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = redact(raw) as Record<string, unknown>;
  if (typeof r.flag !== "string" || typeof r.check !== "string" || typeof r.text !== "string") return undefined;
  try {
    const flag = safeFlagName(r.flag);
    if (!CHECK_RE.test(r.check)) return undefined;
    const text = r.text.replace(/\s+/g, " ").trim().slice(0, LESSON_MAX_CHARS);
    if (!text) return undefined;
    return { flag, check: r.check, text };
  } catch {
    return undefined;
  }
}

function readAll(dir: string): Lesson[] {
  const p = lessonsFile(dir);
  if (!existsSync(p)) return [];
  const out: Lesson[] = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const l = clean(JSON.parse(line));
      if (l) out.push(l);
    } catch {
      // a torn line is skipped
    }
  }
  return out;
}

/** Appends one lesson as a single JSONL line. Returns false when it is invalid or a duplicate (same check and text). */
export function appendLesson(dir: string, lesson: Lesson): boolean {
  const l = clean(lesson);
  if (!l) return false;
  if (readAll(dir).some((e) => e.check === l.check && e.text === l.text)) return false;
  mkdirSync(dir, { recursive: true });
  appendFileSync(lessonsFile(dir), JSON.stringify(l) + "\n");
  return true;
}

/** The newest `max` distinct lesson texts, oldest first; lessons written by `excludeFlag` are never returned. */
export function loadLessons(dir: string, max = 3, excludeFlag?: string): string[] {
  const seen = new Set<string>();
  const picked: string[] = [];
  const all = readAll(dir);
  for (let i = all.length - 1; i >= 0 && picked.length < max; i--) {
    const l = all[i]!;
    if (excludeFlag !== undefined && l.flag === excludeFlag) continue;
    if (seen.has(l.text)) continue;
    seen.add(l.text);
    picked.push(l.text);
  }
  return picked.reverse();
}
