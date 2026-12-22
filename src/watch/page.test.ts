import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

type Step = { name: string; cls: string };
type CrewClasses = (s: unknown, v?: unknown) => Step[];

const html = readFileSync(new URL("./page.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");

function extract(pattern: RegExp): string {
  const found = pattern.exec(html);
  assert.ok(found, `page.html has no match for ${pattern}`);
  return found[0];
}

const source = [
  extract(/^var NODES = \[.*\];$/m),
  extract(/^function graphState\b[\s\S]*?^\}$/m),
  extract(/^function crewClasses\b[\s\S]*?^\}$/m),
].join("\n");
const crewClasses = new Function(`${source}\nreturn crewClasses;`)() as CrewClasses;

const NODES = ["scout", "surgeon", "courtCheck", "testMedic", "courtVerdict", "report"];
const working = { live: true, idle: false, workerDown: false };

function stateAt(step: string, ended = false) {
  return { current: { flag: "f", step }, flags: [{ flag: "f", sendBacks: 0, attempt: 1 }], ended };
}

const lit = (steps: Step[]) => steps.filter((c) => c.cls === "on").map((c) => c.name);
const classes = (steps: Step[]) => steps.map((c) => c.cls);

test("only the current step is lit; earlier steps are done", () => {
  NODES.forEach((node, i) => {
    const steps = crewClasses(stateAt(node), working);
    assert.deepEqual(steps.map((c) => c.name), NODES);
    assert.deepEqual(classes(steps), NODES.map((_, j) => (j < i ? "done" : j === i ? "on" : "")));
  });
});

test("graph state lights the next node", () => {
  const s = { graph: { flag: "f", completedNodeIds: ["scout", "surgeon"], nextNodeIds: ["courtCheck"] }, flags: [], ended: false };
  assert.deepEqual(classes(crewClasses(s, working)), ["done", "done", "on", "", "", ""]);
});

test("after a send-back only Surgeon is lit and nothing is marked back", () => {
  const s = {
    graph: {
      flag: "f", completedNodeIds: ["scout", "surgeon", "courtCheck"], nextNodeIds: ["surgeon"],
      sentBackNow: true, sendBacks: 2, loopPass: 3, maxPasses: 3,
    },
    flags: [],
    ended: false,
  };
  const steps = crewClasses(s, working);
  assert.deepEqual(lit(steps), ["surgeon"]);
  assert.ok(steps.every((c) => !c.cls.includes("back")));
});

test("nothing is lit while the worker is down", () => {
  assert.deepEqual(lit(crewClasses(stateAt("surgeon"), { ...working, workerDown: true })), []);
});

test("nothing is lit once the night has ended or the view is idle", () => {
  assert.deepEqual(lit(crewClasses(stateAt("report", true), working)), []);
  assert.deepEqual(lit(crewClasses(stateAt("surgeon"), { ...working, idle: true })), []);
});

const scan = { current: { repo: "r", step: "examine-000" } };

test("a scan lights only Scout", () => {
  assert.deepEqual(classes(crewClasses(scan, working)), ["on", "", "", "", "", ""]);
});

test("a scan ignores the previous flag's finished graph", () => {
  const graph = { flag: "f", completedNodeIds: NODES, nextNodeIds: [], sendBacks: 1 };
  const s = { ...scan, graph, graphFlag: "f", flags: [{ flag: "f", sendBacks: 1, attempt: 2 }] };
  assert.deepEqual(classes(crewClasses(s, working)), ["on", "", "", "", "", ""]);
});

test("a scan lights nothing while the worker is down", () => {
  assert.deepEqual(lit(crewClasses(scan, { ...working, workerDown: true })), []);
});

test("no state gives six plain steps", () => {
  for (const s of [null, undefined]) {
    assert.deepEqual(classes(crewClasses(s, working)), ["", "", "", "", "", ""]);
  }
});

test("at most one step is lit in every state", () => {
  const bools = [false, true];
  for (const node of NODES) {
    for (const ended of bools) {
      for (const idle of bools) {
        for (const workerDown of bools) {
          for (const live of bools) {
            const steps = crewClasses(stateAt(node, ended), { idle, workerDown, live });
            assert.ok(lit(steps).length <= 1);
            assert.ok(steps.every((c) => !c.cls.includes("back")));
          }
        }
      }
    }
  }
});

test("the crew row has no amber styling", () => {
  const css = extract(/<style>[\s\S]*?<\/style>/);
  assert.doesNotMatch(css, /span\.back/);
  const crewRules = css.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("#crew"));
  assert.ok(crewRules.length > 0);
  for (const rule of crewRules) assert.doesNotMatch(rule, /--warn/);
});
