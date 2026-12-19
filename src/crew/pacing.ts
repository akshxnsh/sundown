// Pacing and usage-limit handling for Tirion calls (subscription use: no API key, so waits replace spend caps).
import type { NewLogEvent } from "../log.ts";

export type Sleep = (ms: number) => Promise<void>;

export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export interface PacerOpts {
  maxCallsPerHour: number;
  cooldownSecBetweenFlags: number;
  sleep?: Sleep;
  /** Clock in ms; tests inject a fake that the fake sleep advances. */
  now?: () => number;
}

const HOUR_MS = 3_600_000;

export class Pacer {
  private readonly calls: number[] = [];
  private readonly opts: PacerOpts;
  private readonly sleep: Sleep;
  private readonly now: () => number;

  constructor(opts: PacerOpts) {
    this.opts = opts;
    this.sleep = opts.sleep ?? realSleep;
    this.now = opts.now ?? Date.now;
  }

  /** Waits while the rolling hour already holds maxCallsPerHour calls, then records this call. */
  async beforeTirionCall(): Promise<void> {
    const max = Math.max(1, Math.floor(this.opts.maxCallsPerHour));
    for (;;) {
      const t = this.now();
      while (this.calls.length > 0 && t - this.calls[0]! >= HOUR_MS) this.calls.shift();
      if (this.calls.length < max) {
        this.calls.push(t);
        return;
      }
      await this.sleep(Math.max(1, this.calls[0]! + HOUR_MS - t));
    }
  }

  async betweenFlags(): Promise<void> {
    if (this.opts.cooldownSecBetweenFlags > 0) await this.sleep(this.opts.cooldownSecBetweenFlags * 1000);
  }
}

const LIMIT_RE = /usage limit|rate limit|limit reached|overloaded|\b429\b|try again later|quota/i;

/** True for usage-limit and rate-limit messages from Tirion. */
export function isLimitError(text: unknown): boolean {
  return typeof text === "string" && LIMIT_RE.test(text);
}

/** Thrown when Tirion reports a usage limit; resetAt is the stated reset time, if known. */
export class LimitError extends Error {
  readonly resetAt?: Date;
  constructor(message = "usage limit hit", resetAt?: Date) {
    super(/usage limit/i.test(message) ? message : `usage limit hit: ${message}`);
    this.name = "LimitError";
    if (resetAt) this.resetAt = resetAt;
  }
}

/** Thrown when limit waiting exceeded maxWaitSec; the flag is then held. */
export class LimitNotCleared extends Error {
  constructor() {
    super("usage limit did not clear");
    this.name = "LimitNotCleared";
  }
}

export interface PausableTimer {
  pause(): void;
  resume(): void;
}

export interface LimitPauseOpts<T> {
  log: { write(event: NewLogEvent): unknown };
  sleep?: Sleep;
  backoffSec?: number[];
  /** Clock in ms for resetAt; tests inject one. */
  now?: () => number;
  maxWaitSec?: number;
  flag?: string;
  /** The step time limit; paused while waiting so waiting never counts against it. */
  timer?: PausableTimer;
  /** Optional: turn a "successful" result that is really a limit or early stream error into error text. */
  resultError?: (result: T) => string | undefined;
}

/** Retries fn after a growing wait whenever it fails with a limit error; never fails fast or spins. */
export async function withLimitPause<T>(fn: () => Promise<T>, opts: LimitPauseOpts<T>): Promise<T> {
  const sleep = opts.sleep ?? realSleep;
  const backoff = opts.backoffSec ?? [60, 300, 900, 1800, 3600];
  const maxWaitSec = opts.maxWaitSec ?? 14400;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    let errText: string | undefined;
    let resetAt: Date | undefined;
    try {
      const r = await fn();
      errText = opts.resultError?.(r);
      if (errText === undefined || !isLimitError(errText)) return r;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!isLimitError(msg)) throw e;
      errText = msg;
      if (e instanceof LimitError) resetAt = e.resetAt;
    }
    let waitSec = backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 60;
    let until: Date | undefined;
    if (resetAt) {
      const ms = resetAt.getTime() - (opts.now ?? Date.now)();
      if (ms > 0) {
        waitSec = Math.ceil(ms / 1000) + 60;
        until = new Date(resetAt.getTime() + 60_000);
      }
    }
    if (waited + waitSec > maxWaitSec) throw new LimitNotCleared();
    opts.log.write({ agent: "system", event: "limit_pause", ...(opts.flag ? { flag: opts.flag } : {}), data: { waitSec, attempt, ...(until ? { until: until.toISOString() } : {}) } });
    opts.timer?.pause();
    try {
      await sleep(waitSec * 1000);
    } finally {
      opts.timer?.resume();
    }
    waited += waitSec;
  }
}
