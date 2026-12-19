// Fake target adapter for the judge plug test and hermetic tests (SUNDOWN_FAKE=1). Not registered in index.ts.
import type { TargetAdapter } from "./adapter.ts";

export const fakeAdapter: TargetAdapter = {
  name: "fake",
  testFileHint: "`*.spec.txt` file",
  isTestFile: (path) => path.endsWith(".spec.txt"),
  isGeneratedFile: () => false,
  isBuildArtifact: (path) => path.endsWith(".bin"),
  buildCommand: () => ["true"],
  testCommand: () => ["true"],
  parseTestResults: () => [],
  parseTestFailures: () => [],
  noTestsRan: () => false,
  validateUnit: (unit) => unit,
  unitsFor: () => [],
  forceFlagOnTests: (flag) => `Tests force ${flag} on.`,
  deadCodeCommand: () => null,
  regenerateCommand: () => null,
};
