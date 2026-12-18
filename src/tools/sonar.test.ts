import { test } from "node:test";
import assert from "node:assert/strict";
import { createSonar } from "./sonar.ts";

const TOKEN = "s3cr3t-token-xyz";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function sonarWith(handler: (url: string, init: any) => Response | Promise<Response>) {
  const calls: { url: string; init: any }[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    calls.push({ url, init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { sonar: createSonar({ token: TOKEN, projectKey: "proj", fetchImpl }), calls };
}

test("gate OK maps status and sends bearer token", async () => {
  const { sonar, calls } = sonarWith(() => json({ projectStatus: { status: "OK", conditions: [] } }));
  assert.deepEqual(await sonar.getPullRequestGate(5), { status: "OK", conditions: [] });
  assert.equal(calls[0]!.url, "https://sonarcloud.io/api/qualitygates/project_status?projectKey=proj&pullRequest=5");
  assert.equal(calls[0]!.init.headers.Authorization, `Bearer ${TOKEN}`);
});

test("gate ERROR maps conditions; issues are mapped", async () => {
  const { sonar } = sonarWith((url) =>
    url.includes("project_status")
      ? json({ projectStatus: { status: "ERROR", conditions: [{ metricKey: "new_bugs", status: "ERROR", actualValue: "2" }] } })
      : json({ issues: [{ key: "K1", rule: "r", severity: "MAJOR", message: "m", component: "c", line: 4 }, { key: "K2", rule: "r", severity: "MINOR", message: "n", component: "c" }] }),
  );
  const g = await sonar.getPullRequestGate(1);
  assert.equal(g.status, "ERROR");
  assert.deepEqual(g.conditions, [{ metric: "new_bugs", status: "ERROR", actual: "2" }]);
  const issues = await sonar.getPullRequestIssues(1);
  assert.deepEqual(issues, [
    { key: "K1", rule: "r", severity: "MAJOR", message: "m", component: "c", line: 4 },
    { key: "K2", rule: "r", severity: "MINOR", message: "n", component: "c" },
  ]);
});

test("404 and empty analysis map to PENDING", async () => {
  assert.equal((await sonarWith(() => json({}, 404)).sonar.getPullRequestGate(1)).status, "PENDING");
  assert.equal((await sonarWith(() => json({ projectStatus: {} })).sonar.getPullRequestGate(1)).status, "PENDING");
});

test("token never appears in thrown errors", async () => {
  const { sonar } = sonarWith(() => json({ message: TOKEN }, 401));
  for (const p of [sonar.getPullRequestGate(1), sonar.getPullRequestIssues(1)]) {
    await assert.rejects(p, (e: Error) => !e.message.includes(TOKEN) && /401/.test(e.message));
  }
  const boom = sonarWith(() => { throw new Error(`failed with ${TOKEN}`); }).sonar;
  await assert.rejects(boom.getPullRequestGate(1), (e: Error) => !e.message.includes(TOKEN));
});

test("waitForGate polls until OK", async () => {
  let n = 0;
  const { sonar } = sonarWith(() => (++n < 3 ? json({}, 404) : json({ projectStatus: { status: "OK" } })));
  const sleeps: number[] = [];
  const g = await sonar.waitForGate(1, { pollSec: 2, sleep: async (ms) => void sleeps.push(ms) });
  assert.equal(g.status, "OK");
  assert.deepEqual(sleeps, [2000, 2000]);
});

test("waitForGate times out as PENDING with timedOut", async () => {
  const { sonar } = sonarWith(() => json({}, 404));
  const g = await sonar.waitForGate(1, { timeoutSec: 60, pollSec: 20, sleep: async () => {} });
  assert.equal(g.status, "PENDING");
  assert.equal(g.timedOut, true);
});
