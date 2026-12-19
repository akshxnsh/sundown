// In-memory memo of PASSED court checks, keyed by `${treeSha}:${checkName}:${commandJson}`.
// Never stores failed, skipped or infra results. Cleared whenever the working tree differs from the key's tree.
import type { NewLogEvent } from "../log.ts";
import type { Check } from "./court.ts";
import { headTreeSha, isDirty } from "../tools/git.ts";
import type { GitRun } from "../tools/git.ts";

export interface CheckMemo {
  /**
   * Returns a remembered pass for this tree, check and command, else runs `fn` and remembers a pass.
   * `carryForward` reuses a pass from the tree before the latest change (build after a Test Medic commit on a
   * target whose build does not cover tests).
   */
  run(name: string, command: unknown, fn: () => Promise<Check>, opts?: { carryForward?: boolean | ((fromTree: string, toTree: string) => Promise<boolean>) }): Promise<Check>;
}

export function createCheckMemo(o: { git: GitRun; log: { write(event: NewLogEvent): unknown }; flag?: string }): CheckMemo {
  let cur = new Map<string, Check>();
  let prev = new Map<string, Check>();
  let curTree: string | undefined;
  const reused = (name: string, tree: string) =>
    o.log.write({ agent: "court", event: "check_reused", ...(o.flag ? { flag: o.flag } : {}), data: { check: name, treeSha: tree } } as NewLogEvent);

  return {
    async run(name, command, fn, opts) {
      let tree: string | undefined;
      try {
        tree = (await isDirty(o.git)) ? undefined : await headTreeSha(o.git);
      } catch { tree = undefined; }
      if (tree === undefined) {
        cur = new Map();
        prev = new Map();
        curTree = undefined;
        return fn();
      }
      if (tree !== curTree) {
        prev = curTree !== undefined ? cur : new Map();
        cur = new Map();
        curTree = tree;
      }
      const cmd = JSON.stringify(command);
      const key = `${tree}:${name}:${cmd}`;
      const hit = cur.get(key);
      if (hit) { reused(name, tree); return hit; }
      if (opts?.carryForward) {
        const old = [...prev.entries()].find(([k]) => k.endsWith(`:${name}:${cmd}`));
        if (old) {
          let allowed = true;
          if (typeof opts.carryForward === "function") {
            try { allowed = await opts.carryForward(old[0].slice(0, old[0].indexOf(":")), tree); } catch { allowed = false; }
          }
          if (allowed) { cur.set(key, old[1]); reused(name, tree); return old[1]; }
        }
      }
      const result = await fn();
      if (result.passed && !result.skipped && !result.infra) cur.set(key, result);
      return result;
    },
  };
}
