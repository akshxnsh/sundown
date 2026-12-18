import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { dockerGoCommand } from "./godocker.ts";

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
