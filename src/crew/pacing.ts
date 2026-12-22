// Pacing and usage-limit handling for Tirion calls (subscription use: no API key, so waits replace spend caps).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { NewLogEvent } from "../log.ts";
import { resolveInside } from "../validate.ts";
import { writeAtomic } from "./omega.ts";
import { throwIfStopped } from "./stepAbort.ts";

export type Sleep = (ms: number) => Promise<void>;

export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export interface PacerOpts {
  maxCallsPerHour: number;
  cooldownSecBetweenFlags: number;
  sleep?: Sleep;
  /** Clock in ms; tests inject a fake that the fake sleep advances. */
  now?: () => number;
  /** Hard cap on the total seconds spent on the shared limit wall in one run (default 21600). */
  maxTotalWaitSec?: number;
}

const HOUR_MS = 3_600_000;
export const DEFAULT_MAX_TOTAL_WAIT_SEC = 21600;
export const LIMIT_WALL_FILE = "limit-wall.json";

export interface LimitWall {
  noteLimit(untilMs: number): void;
  blockedUntil(): number;
  /** Called when a Tirion call finished without a limit; releases the probe slot. */
  settled?(): void;
}

interface WallFile {
  untilMs: number;
  totalWaitedSec: number;
  setAtIso: string;
}

export class Pacer implements LimitWall {
  private readonly calls: number[] = [];
  private readonly opts: PacerOpts;
  private readonly sleep: Sleep;
  private readonly now: () => number;
  private until = 0;
  private totalWaitedSec = 0;
  private maxTotalWaitSec: number;
  private exhausted = false;
  private needProbe = false;
  private probe: { promise: Promise<void>; release: () => void } | undefined;
  private wallPath: string | undefined;
  private log: { write(event: NewLogEvent): unknown } | undefined;

  constructor(opts: PacerOpts) {
    this.opts = opts;
    this.sleep = opts.sleep ?? realSleep;
    this.now = opts.now ?? Date.now;
    this.maxTotalWaitSec = opts.maxTotalWaitSec ?? DEFAULT_MAX_TOTAL_WAIT_SEC;
  }

  /** Binds the wall to a run store root: loads limit-wall.json (a corrupt or missing file means no wall) and persists later changes. */
  attach(o: { storeRoot: string; log?: { write(event: NewLogEvent): unknown }; maxTotalWaitSec?: number }): void {
    if (o.maxTotalWaitSec !== undefined) this.maxTotalWaitSec = o.maxTotalWaitSec;
    this.log = o.log;
    mkdirSync(o.storeRoot, { recursive: true });
    this.wallPath = resolveInside(o.storeRoot, join(o.storeRoot, LIMIT_WALL_FILE));
    if (!existsSync(this.wallPath)) return;
    try {
      const w = JSON.parse(readFileSync(this.wallPath, "utf8")) as Partial<WallFile>;
      if (typeof w.untilMs !== "number" || !Number.isFinite(w.untilMs)) return;
      const waited = typeof w.totalWaitedSec === "number" && Number.isFinite(w.totalWaitedSec) && w.totalWaitedSec > 0 ? w.totalWaitedSec : 0;
      this.totalWaitedSec = Math.max(this.totalWaitedSec, waited);
      if (w.untilMs > this.now()) {
        this.until = Math.max(this.until, w.untilMs);
        this.needProbe = true;
      } else {
        this.persist(); // passed: ignore the wall, keep the waited total
      }
    } catch {
      // corrupt wall file: no wall
    }
  }

  blockedUntil(): number {
    return this.until;
  }

  waitedSec(): number {
    return this.totalWaitedSec;
  }

  private persist(): void {
    if (!this.wallPath) return;
    const data: WallFile = { untilMs: this.until > this.now() ? this.until : 0, totalWaitedSec: this.totalWaitedSec, setAtIso: new Date(this.now()).toISOString() };
    try {
      writeAtomic(this.wallPath, data);
    } catch {
      // a wall that cannot be saved still works in memory
    }
  }

  private releaseProbe(): void {
    const p = this.probe;
    this.probe = undefined;
    p?.release();
  }

  /** Raises the shared wall to untilMs; throws LimitNotCleared when the run's total wait cap would be passed. */
  noteLimit(untilMs: number): void {
    const t = this.now();
    const extraSec = Math.max(0, untilMs - Math.max(t, this.until)) / 1000;
    if (this.exhausted || this.totalWaitedSec + extraSec > this.maxTotalWaitSec) {
      this.exhausted = true;
      this.releaseProbe();
      this.log?.write({ agent: "system", event: "limit_wall_exhausted", data: { totalWaitedSec: this.totalWaitedSec, maxTotalWaitSec: this.maxTotalWaitSec } });
      throw new LimitNotCleared();
    }
    this.totalWaitedSec += extraSec;
    this.until = Math.max(this.until, untilMs);
    this.needProbe = true;
    this.persist();
    this.releaseProbe();
  }

  settled(): void {
    this.needProbe = false;
    this.releaseProbe();
  }

  /** Waits on the wall (one probe at a time), then for room in the rolling hour, then records this call. */
  async beforeTirionCall(): Promise<void> {
    const max = Math.max(1, Math.floor(this.opts.maxCallsPerHour));
    let mine = false; // this caller holds the probe slot
    for (;;) {
      if (this.exhausted) throw new LimitNotCleared();
      const t = this.now();
      if (this.until > t) {
        const ms = this.until - t;
        this.log?.write({ agent: "system", event: "limit_wait", data: { waitSec: Math.ceil(ms / 1000), totalWaitedSec: this.totalWaitedSec } });
        await this.sleep(ms);
        continue;
      }
      if (this.probe && !mine) {
        await this.probe.promise;
        continue;
      }
      if (this.needProbe && !mine) {
        mine = true;
        let release!: () => void;
        const promise = new Promise<void>((r) => {
          release = r;
        });
        this.probe = { promise, release };
      }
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
  /** Shared limit wall: set when a limit is hit so the next flag's first call waits instead of probing. */
  wall?: LimitWall;
  sleep?: Sleep;
  backoffSec?: number[];
  /** Clock in ms for resetAt; tests inject one. */
  now?: () => number;
  maxWaitSec?: number;
  flag?: string;
  /** The step time limit; paused while waiting so waiting never counts against it. */
  timer?: PausableTimer;
  /** Called with true when a limit wait starts and false when it ends. */
  onWait?: (waiting: boolean) => void;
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
    throwIfStopped();
    try {
      const r = await fn();
      errText = opts.resultError?.(r);
      if (errText === undefined || !isLimitError(errText)) {
        opts.wall?.settled?.();
        return r;
      }
    } catch (e) {
      if (e instanceof LimitNotCleared) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      if (!isLimitError(msg)) {
        opts.wall?.settled?.();
        throw e;
      }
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
    if (opts.wall) {
      const t = (opts.now ?? Date.now)();
      opts.wall.noteLimit(t + waitSec * 1000); // throws LimitNotCleared past the total cap
      waitSec = Math.max(waitSec, Math.ceil((opts.wall.blockedUntil() - t) / 1000));
    }
    opts.log.write({ agent: "system", event: "limit_pause", ...(opts.flag ? { flag: opts.flag } : {}), data: { waitSec, attempt, ...(until ? { until: until.toISOString() } : {}) } });
    opts.timer?.pause();
    opts.onWait?.(true);
    try {
      await sleep(waitSec * 1000);
    } finally {
      opts.onWait?.(false);
      opts.timer?.resume();
    }
    waited += waitSec;
  }
}
