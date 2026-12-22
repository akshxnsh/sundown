import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { checkBehaviour, checkBuild, createRunner, type RunnerDeps } from "./court.ts";
import { goAdapter } from "../targets/go.ts";
import { stepStorage } from "../crew/stepAbort.ts";

const cwd = tmpdir();
const container = { image: "golang:1.27" };
const run = { cwd, timeoutSec: 60, container };

/** Fake docker: `codes` are the exit codes of successive `docker run` clients (null: runs until killed). */
function fake(codes: (number | null)[], up: () => boolean = () => true) {
  const runs: string[][] = [];
  const calls: string[][] = [];
  const children: EventEmitter[] = [];
  const deps: RunnerDeps = {
    spawn: ((_bin: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined });
      const code = codes[runs.length];
      runs.push(args);
      children.push(child);
      if (code !== null) setImmediate(() => child.emit("close", code));
      return child;
    }) as unknown as typeof spawn,
    docker: async (args) => {
      calls.push(args);
      if (args[0] === "kill") children.at(-1)!.emit("close", 137);
      return { exitCode: args[0] === "info" && !up() ? 1 : 0, output: "" };
    },
  };
  const nameOf = (i: number) => runs[i]![runs[i]!.indexOf("--name") + 1]!;
  const kills = () => calls.filter((c) => c[0] === "kill");
  return { deps, runs, calls, kills, nameOf };
}

/** A clock that only the fake sleep moves. */
function clock() {
  const c = { t: 0, sleeps: [] as number[] };
  return { c, now: () => c.t, sleep: async (ms: number) => { c.sleeps.push(ms); c.t += ms; } };
}

test("a timeout issues docker kill with the container's own name", async () => {
  const f = fake([null]);
  const r = await createRunner(f.deps)(["go", "build"], { ...run, timeoutSec: 0.01 });
  assert.equal(r.timedOut, true);
  assert.match(f.nameOf(0), /^sundown-[0-9a-f]+$/);
  assert.deepEqual(f.kills(), [["kill", f.nameOf(0)]]);
});

test("aborting the step kills the container, and an aborted step starts none", async () => {
  const f = fake([null]);
  const runner = createRunner(f.deps);
  const controller = new AbortController();
  await stepStorage.run(controller.signal, async () => {
    const pending = runner(["go", "build"], run);
    setImmediate(() => controller.abort());
    await pending;
    await runner(["go", "build"], run);
  });
  assert.equal(f.runs.length, 1);
  assert.deepEqual(f.kills(), [["kill", f.nameOf(0)]]);
  assert.ok(!f.calls.some((c) => c[0] === "info"));
});

test("a code failure with Docker up is not rerun or marked infra", async () => {
  const f = fake([1]);
  const r = await createRunner(f.deps)(["go", "build"], run);
  assert.equal(r.exitCode, 1);
  assert.equal(r.infra, undefined);
  assert.equal(f.runs.length, 1);
});

test("daemon down then up: waits, reruns once under a new name and passes", async () => {
  const k = clock();
  const f = fake([1, 0], () => k.c.t >= 90_000);
  const r = await createRunner({ ...f.deps, ...k })(["go", "build"], run);
  assert.equal(r.exitCode, 0);
  assert.equal(r.infra, undefined);
  assert.equal(f.runs.length, 2);
  assert.notEqual(f.nameOf(0), f.nameOf(1));
  assert.deepEqual(k.c.sleeps, [30_000, 30_000, 30_000]);
});

test("daemon stays down: gives up after 15 minutes with infra=true, and the checks report infra", async () => {
  const k = clock();
  const f = fake([1, 1, 1], () => false);
  const runner = createRunner({ ...f.deps, ...k });
  const r = await runner(["go", "build"], run);
  assert.equal(r.infra, true);
  assert.equal(k.c.t, 15 * 60_000);
  assert.equal(f.runs.length, 1);

  const adapter = { ...goAdapter, containerImage: "golang:1.27" };
  const build = await checkBuild({ repoDir: cwd, adapter, runner });
  const behaviour = await checkBehaviour({ repoDir: cwd, adapter, runner, baselineTests: [], units: ["./a"] });
  for (const c of [build, behaviour]) {
    assert.equal(c.passed, false);
    assert.equal(c.infra, true);
    assert.match(c.detail, /Docker was not available/);
  }
});

test("the wait for Docker stops when the step is aborted", async () => {
  const k = clock();
  const f = fake([1], () => false);
  const controller = new AbortController();
  const sleep = async (ms: number) => { await k.sleep(ms); controller.abort(); };
  const r = await stepStorage.run(controller.signal, () => createRunner({ ...f.deps, now: k.now, sleep })(["go", "build"], run));
  assert.equal(r.infra, true);
  assert.equal(k.c.sleeps.length, 1);
  assert.equal(f.runs.length, 1);
});
