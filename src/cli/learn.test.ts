import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_BIN } from "../tools/bins.ts";
import type { CardDeps } from "../scout/card.ts";
import { main } from "./learn.ts";

const root = mkdtempSync(join(tmpdir(), "learn-"));
process.env.SUNDOWN_WORKSPACE_ROOT = root;
test.after(() => rmSync(root, { recursive: true, force: true }));

const repoDir = join(root, "repo").replace(/\\/g, "/");
execFileSync(GIT_BIN, ["init", "-q", repoDir]);
writeFileSync(join(repoDir, "flags.txt"), "newMenu\n");
writeFileSync(join(repoDir, "app.txt"), "newMenu\n");
execFileSync(GIT_BIN, ["-C", repoDir, "add", "."]);

const file = join(root, "sundown.targets.yml");
const YAML = `t:\n  repo: o/r\n  adapter: go\n  localDir: '${repoDir}'\n`;

const deps: CardDeps = {
  tirion: async () => ({
    sessionId: undefined, exitCode: 0, attempts: 1, outcomeStatus: "completed", limited: false, stderrTail: "", ok: true,
    finalText: JSON.stringify({ globs: ["flags.txt"], entryPattern: "(?<name>\\w+)", stageOk: [], forceOnHint: "Set {flag}." }),
  }),
  readEntries: () => [{ name: "newMenu", file: "flags.txt", line: 1, ok: true }],
};

async function run(isTTY: boolean, answer: string) {
  writeFileSync(file, YAML);
  const out: string[] = [];
  const code = await main(["--target", "t"], { isTTY, out: (l) => out.push(l), ask: async () => answer }, deps);
  return { code, out: out.join("\n"), saved: readFileSync(file, "utf8") !== YAML };
}

test("without a terminal it prints the flags and saves nothing", async () => {
  const r = await run(false, "y");
  assert.equal(r.code, 0);
  assert.match(r.out, /newMenu {2}flags\.txt:1/);
  assert.match(r.out, /1 found, 1 will be scanned, 0 skipped/);
  assert.match(r.out, /not saved: run this in a terminal to approve/);
  assert.equal(r.saved, false);
});

test("saves only on y or yes", async () => {
  for (const [answer, saved] of [["", false], ["n", false], ["yep", false], ["y", true], ["YES", true]] as const) {
    assert.equal((await run(true, answer)).saved, saved, JSON.stringify(answer));
  }
});
