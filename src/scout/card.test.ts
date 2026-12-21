import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { parseTargets, parseYamlSubset } from "../targets/config.ts";
import type { TirionResult } from "../tools/tirion.ts";
import { GIT_BIN } from "../tools/bins.ts";
import { learnCard, parseCardReply, readTargetInfo, saveCard, withDiscovery } from "./card.ts";
import type { Card, CardDeps, CardEntry } from "./card.ts";

const CARD: Card = {
  globs: ["flags/*.txt"],
  entryPattern: "^on '(?<name>\\w+)' (?<stage>\\w+)$",
  stageOk: ["ga"],
  forceOnHint: "Call force('{flag}').",
};
const ENTRIES: CardEntry[] = [
  { name: "newMenu", file: "flags/a.txt", line: 1, stage: "ga", ok: true },
  { name: "oldSearch", file: "flags/a.txt", line: 2, stage: "beta", ok: false },
];

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "card-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(dir: string, file: string, text: string): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

function repo(t: TestContext): string {
  const dir = tempDir(t);
  put(dir, "flags/a.txt", "on 'newMenu' ga\non 'oldSearch' beta\n");
  put(dir, "app.txt", "if (newMenu) {}\n");
  execFileSync(GIT_BIN, ["-C", dir, "init", "-q"]);
  execFileSync(GIT_BIN, ["-C", dir, "add", "."]);
  return dir;
}

function reply(finalText: string, extra: Partial<TirionResult> = {}): TirionResult {
  return { sessionId: undefined, exitCode: 0, finalText, attempts: 1, outcomeStatus: "completed", limited: false, stderrTail: "", ok: true, ...extra };
}

function deps(card: unknown = CARD, entries: CardEntry[] = ENTRIES): CardDeps {
  return { tirion: async () => reply(JSON.stringify(card)), readEntries: () => entries };
}

const learn = (dir: string, d: CardDeps) => learnCard({ repoDir: dir, ageSource: "git log", deps: d });

test("learnCard returns a checked card and passes the repo to Tirion", async (t) => {
  const dir = repo(t);
  let seen: unknown;
  const out = await learn(dir, {
    ...deps(),
    tirion: async (o) => {
      seen = [o.cwd, o.timeoutSec];
      return reply(`Here it is:\n\`\`\`json\n${JSON.stringify(CARD)}\n\`\`\``);
    },
  });
  assert.deepEqual(seen, [dir, 900]);
  assert.deepEqual(out, { card: CARD, entries: ENTRIES });
});

test("parseCardReply accepts only the expected keys and types", () => {
  assert.deepEqual(parseCardReply(`I looked at {braces}. ${JSON.stringify(CARD)} Done.`), CARD);
  assert.throws(() => parseCardReply("no json here"), /no JSON card/);
  // An object nested in a parsed one is not a card of its own.
  assert.throws(() => parseCardReply(JSON.stringify({ ...CARD, more: { entryPattern: "x" } })), /unknown keys/);
  assert.throws(() => parseCardReply(JSON.stringify({ ...CARD, more: 1 })), /unknown keys/);
  assert.throws(() => parseCardReply(JSON.stringify({ ...CARD, globs: "a" })), /globs/);
  assert.throws(() => parseCardReply(JSON.stringify({ ...CARD, stageOk: [1] })), /stageOk/);
  assert.throws(() => parseCardReply(JSON.stringify({ ...CARD, forceOnHint: "a\nb" })), /forceOnHint/);
});

test("learnCard refuses bad cards with a reason", async (t) => {
  const dir = repo(t);
  const bad: Array<[Partial<Card>, RegExp]> = [
    [{ entryPattern: "(" }, /bad entryPattern/],
    [{ entryPattern: `(?<name>a)${"a".repeat(500)}` }, /over 500/],
    [{ entryPattern: "on (\\w+)" }, /no \(\?<name>\)/],
    [{ stageOk: [] }, /stageOk is empty/],
    [{ globs: ["/etc/x"] }, /absolute/],
    [{ globs: ["../x"] }, /"\.\."/],
    [{ globs: ["none/*.go"] }, /matches no file/],
  ];
  for (const [change, why] of bad) await assert.rejects(learn(dir, deps({ ...CARD, ...change })), why);
});

test("learnCard refuses bad flag lists", async (t) => {
  const dir = repo(t);
  const one = (name: string, ok = true): CardEntry => ({ name, file: "flags/a.txt", line: 1, ok });
  const bad: Array<[CardEntry[], RegExp]> = [
    [[], /no flag found/],
    [[one("newMenu", false)], /no ok flag/],
    [Array.from({ length: 1001 }, (_, i) => one(`flag${i}`)), /more than 1000/],
    [[one("ab")], /usable flag name/],
    [[one("Default")], /usable flag name/],
    [[one("a-b-c")], /usable flag name/],
    [[one("newMenu"), one("ghostOne"), one("ghostTwo")], /only 1 of 3/],
  ];
  for (const [entries, why] of bad) await assert.rejects(learn(dir, deps(CARD, entries)), why);
});

test("learnCard refuses when the repo changes, on a usage limit and on a failed call", async (t) => {
  const dir = repo(t);
  await assert.rejects(
    learn(dir, { ...deps(), tirion: async () => reply("", { ok: false, limited: true, limitLine: "usage limit reached" }) }),
    /usage limit hit: usage limit reached/,
  );
  await assert.rejects(learn(dir, { ...deps(), tirion: async () => reply("", { ok: false, exitCode: 2, stderrTail: "boom" }) }), /exit 2.*boom/);
  await assert.rejects(
    learn(dir, {
      ...deps(),
      tirion: async () => {
        put(dir, "new.txt", "x");
        return reply(JSON.stringify(CARD));
      },
    }),
    /repo changed/,
  );
});

const YAML = `# header
t:
  repo: o/r
  adapter: go
  localDir: clone # where
  flagDiscovery:
    # inside
    globs:
      - old
    onByDefault: old
    ageSource: ages.csv

  # about regenerate
  regenerate:
    - make
# next
u:
  repo: o/u
  adapter: go
  localDir: u
  flagDiscovery:
    globs:
      - a
    onByDefault: x
    ageSource: y
`;

test("withDiscovery replaces only the target's block and keeps comments", () => {
  const card = { ...CARD, entryPattern: "name: '(?<name>\\w+)'" };
  const next = withDiscovery(YAML, "t", { ...card, stageOk: [] }, "ages.csv");
  const [head, tail] = YAML.split("    globs:\n      - old\n    onByDefault: old\n    ageSource: ages.csv\n") as [string, string];
  assert.ok(next.startsWith(head));
  assert.ok(next.endsWith(tail));
  assert.match(next, /entryPattern: 'name: ''\(\?<name>\\w\+\)'''\n/);
  const t = parseYamlSubset(next).t as { flagDiscovery: Record<string, unknown> };
  assert.equal(t.flagDiscovery.entryPattern, card.entryPattern);
});

test("withDiscovery adds a missing block and keeps CRLF", () => {
  const text = "t:\r\n  localDir: c\r\n# after\r\nu:\r\n  localDir: d";
  const next = withDiscovery(text, "t", CARD, "git log");
  assert.ok(next.startsWith("t:\r\n  localDir: c\r\n  flagDiscovery:\r\n    globs:\r\n"));
  assert.ok(next.endsWith("\r\n# after\r\nu:\r\n  localDir: d"));
  assert.ok(withDiscovery(text, "u", CARD, "git log").includes("  localDir: d\r\n  flagDiscovery:\r\n"));
});

test("saveCard writes a file that parses and keeps the existing ageSource", (t) => {
  const file = join(tempDir(t), "targets.yml");
  writeFileSync(file, YAML);
  saveCard(file, "t", CARD);
  const saved = readFileSync(file, "utf8");
  assert.equal(parseTargets(saved).t!.flagDiscovery.ageSource, "ages.csv");
  assert.equal(parseTargets(saved).t!.flagDiscovery.onByDefault, "flag card (entryPattern)");
  assert.equal(readTargetInfo(saved, "t").ageSource, "ages.csv");
});

test("saveCard writes nothing when the new text does not parse", (t) => {
  const file = join(tempDir(t), "targets.yml");
  const text = "t:\n  localDir: c\n"; // no repo or adapter
  writeFileSync(file, text);
  assert.throws(() => saveCard(file, "t", CARD), /not saved/);
  assert.equal(readFileSync(file, "utf8"), text);
});
