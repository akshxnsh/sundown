// One-time setup, run by a person: node src/cli/learn.ts --target <name> [--targets-file f]
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { resolveInside, workspaceRoot } from "../validate.ts";
import { formatReport, learnCard, readTargetInfo, saveCard } from "../scout/card.ts";
import type { CardDeps } from "../scout/card.ts";

const TARGET_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/;

export interface LearnIo {
  isTTY: boolean;
  out: (line: string) => void;
  ask: (question: string) => Promise<string>;
}

async function askTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

const terminal = (): LearnIo => ({ isTTY: process.stdin.isTTY === true, out: (l) => console.log(l), ask: askTerminal });

export async function main(argv: string[], io: LearnIo = terminal(), deps: CardDeps = {}): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { target: { type: "string" }, "targets-file": { type: "string" } },
    allowPositionals: false,
    strict: true,
  });
  if (!values.target) throw new Error("missing required --target");
  const tm = TARGET_KEY_RE.exec(values.target);
  if (!tm) throw new Error(`invalid --target ${JSON.stringify(values.target)}`);
  const file = resolveInside(workspaceRoot(), values["targets-file"] ?? "sundown.targets.yml");
  const info = readTargetInfo(readFileSync(file, "utf8"), tm[0], file);
  const learned = await learnCard({ ...info, deps });
  io.out(formatReport(learned));
  if (!io.isTTY) {
    io.out("not saved: run this in a terminal to approve");
    return 0;
  }
  const answer = (await io.ask(`Save this card to ${file}? [y/N] `)).trim().toLowerCase();
  if (answer !== "y" && answer !== "yes") {
    io.out("not saved");
    return 0;
  }
  saveCard(file, tm[0], learned.card);
  io.out(`saved to ${file}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
      process.exit(1);
    },
  );
}
