// Runs the plug test once per kill point (scripts/plug-test.mjs --kill-at <point>); exits 1 if any fails.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const plug = fileURLToPath(new URL("./plug-test.mjs", import.meta.url));
const POINTS = ["examine-001", "scout", "surgeon", "courtCheck", "testMedic", "courtVerdict", "surgeon@2", "report"];

const failed = [];
for (const point of POINTS) {
  console.log(`=== kill at ${point} ===`);
  const r = spawnSync(process.execPath, [plug, "--kill-at", point], { stdio: "inherit", windowsHide: true });
  if (r.status !== 0) failed.push(point);
}
console.log(failed.length === 0 ? "plug-all: all PASS" : `plug-all: FAILED at ${failed.join(", ")}`);
process.exit(failed.length === 0 ? 0 : 1);
