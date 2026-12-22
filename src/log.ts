// Timestamped JSON-lines run log.
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { LogEvent } from "./types.ts";
import { resolveInside } from "./validate.ts";

const SECRET_KEY = /^(token|apikey|api_key|secret|password|authorization|sonar_token|github_token)$|(token|secret)$/i;

/** Deep-copy `value`, replacing values of secret-looking keys with "[redacted]". */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(v);
    }
    return out;
  }
  return value;
}

/** Read every event from a JSON-lines log; empty array if the file is missing. Unparsable lines are skipped. */
export function readLog(filePath: string): LogEvent[] {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as LogEvent];
      } catch {
        return []; // blank, or a half line left by a kill mid-write
      }
    });
}

/** True when the file has content that does not end with a newline. */
function endsMidLine(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  const fd = openSync(filePath, "r");
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

export type NewLogEvent = Omit<LogEvent, "ts" | "runId"> & Partial<Pick<LogEvent, "ts">>;

export function createRunLog(rawPath: string, runId: string, runsDir: string = resolve("runs")) {
  const filePath = resolveInside(runsDir, rawPath);
  return {
    /** Append one event line and return the stored event. */
    write(event: NewLogEvent): LogEvent {
      const stored: LogEvent = { ts: new Date().toISOString(), runId, ...event };
      if (stored.data !== undefined) stored.data = redact(stored.data);
      mkdirSync(dirname(filePath), { recursive: true });
      appendFileSync(filePath, (endsMidLine(filePath) ? "\n" : "") + JSON.stringify(stored) + "\n");
      return stored;
    },
    read(): LogEvent[] {
      return readLog(filePath);
    },
  };
}
