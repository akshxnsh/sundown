import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { dockerCommand, dockerGoCommand, killLabelledContainers } from "./godocker.ts";

const cwd = tmpdir();

test("builds docker argv with quoted go command", () => {
  const argv = dockerGoCommand("golang:1.27", cwd, ["go", "test", "./pkg", "-run", "^(A|B)$"]);
  assert.equal(argv[0], "docker");
  assert.ok(argv.includes(`${cwd}:/src`));
  assert.equal(argv[argv.indexOf("-w") + 1], "/src");
  assert.equal(argv[argv.length - 4], "golang:1.27");
  assert.deepEqual(argv.slice(-3, -1), ["sh", "-c"]);
  assert.equal(
    argv.at(-1),
    "git config --global --add safe.directory /src; 'go' 'test' './pkg' '-run' '^(A|B)$'",
  );
});

test("dockerGoCommand mounts the v2 cache volumes and nothing under /root", () => {
  const argv = dockerGoCommand("golang:1.27", cwd, ["go", "build"]);
  const mounts = argv.flatMap((a, i) => (argv[i - 1] === "-v" ? [a] : []));
  assert.ok(mounts.includes("sundown-gocache-v2:/cache/go-build"));
  assert.ok(mounts.includes("sundown-gomod-v2:/cache/go-mod"));
  assert.ok(!argv.slice(0, -1).some((a) => a.includes("/root")));
});

test("dockerCommand adds --network and validates it", () => {
  const argv = dockerCommand({ image: "golang:1.27", network: "container:sundown-pg" }, cwd, ["go", "build"]);
  const i = argv.indexOf("--network");
  assert.equal(argv[i + 1], "container:sundown-pg");
  assert.ok(i < argv.indexOf("golang:1.27"));
  assert.ok(!dockerCommand({ image: "golang:1.27" }, cwd, ["go"]).includes("--network"));
  assert.throws(() => dockerCommand({ image: "golang:1.27", network: "x; rm" }, cwd, ["go"]), /invalid docker network/);
});

test("every container gets a unique name and the checkout label", () => {
  const value = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]!;
  const a = dockerCommand({ image: "golang:1.27" }, cwd, ["go"]);
  const b = dockerCommand({ image: "golang:1.27" }, cwd, ["go"]);
  assert.match(value(a, "--name"), /^sundown-[0-9a-f]+$/);
  assert.notEqual(value(a, "--name"), value(b, "--name"));
  assert.equal(value(a, "--label"), `sundown.checkout=${process.cwd()}`);
});

test("startup kills only the containers labelled with this checkout", async () => {
  const calls: string[][] = [];
  await killLabelledContainers(async (args) => {
    calls.push(args);
    return { exitCode: 0, output: args[0] === "ps" ? "abc123\r\ndef456\n" : "" };
  });
  assert.deepEqual(calls, [
    ["ps", "-q", "--filter", `label=sundown.checkout=${process.cwd()}`],
    ["kill", "abc123"],
    ["kill", "def456"],
  ]);
});

test("startup cleanup ignores docker failures", async () => {
  const calls: string[][] = [];
  await killLabelledContainers(async (args) => { calls.push(args); return { exitCode: 1, output: "abc123\n" }; });
  assert.equal(calls.length, 1);
  await killLabelledContainers(async () => { throw new Error("no docker"); });
});

test("escapes single quotes in args", () => {
  const argv = dockerGoCommand("golang:1.27", cwd, ["go", "test", "a'b"]);
  assert.ok(argv.at(-1)!.endsWith(`'a'\\''b'`));
});

test("rejects bad image, bad cwd, non-go command", () => {
  assert.throws(() => dockerGoCommand("Golang:1", cwd, ["go"]), /invalid docker image/);
  assert.throws(() => dockerGoCommand("x; rm -rf /", cwd, ["go"]), /invalid docker image/);
  assert.throws(() => dockerGoCommand("-v", cwd, ["go"]), /invalid docker image/);
  assert.throws(() => dockerGoCommand("golang:1.27", "relative/dir", ["go"]), /absolute directory/);
  assert.throws(() => dockerGoCommand("golang:1.27", `${cwd}\\does-not-exist-xyz`, ["go"]), /absolute directory/);
  assert.throws(() => dockerGoCommand("golang:1.27", cwd, ["git"]), /only wraps go/);
});
