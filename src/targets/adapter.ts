// Per-target adapter: everything language specific lives behind this interface.
import type { ContainerOpts } from "../tools/godocker.ts";

/** Units that run together in one directory of the repo. */
export interface ModuleRun {
  /** Repo-relative module directory; "" is the repo root. */
  dir: string;
  /** Units relative to `dir`. */
  units: string[];
  /** Makes a command built for `units` run in `dir`. */
  wrap(cmd: string[]): string[];
}

export interface TargetAdapter {
  name: string;
  /** Test files and fixtures. Court's boundaries check and Test Medic use this. */
  isTestFile(path: string): boolean;
  /** Human text describing test files, for agent prompts. */
  testFileHint: string;
  /** Files a tool regenerates; Surgeon may not hand-edit them. */
  isGeneratedFile(path: string): boolean;
  /** Build output or tool state that must never be committed. */
  isBuildArtifact(path: string): boolean;
  buildCommand(): string[];
  /** Build check timeout in seconds (from config); court defaults to 300. */
  buildTimeoutSec?: number;
  /** True when the build command also compiles test files (tsc does, go build does not). Default true when absent. */
  buildCoversTests?: boolean;
  /** `units` are packages or test files touched; `names` are baseline test names to run. */
  testCommand(o: { units: string[]; names?: string[]; verbose?: boolean }): string[];
  /** Top-level tests that passed in the test command's output. */
  parseTestResults(output: string): string[];
  /** Names of tests that failed in the test command's output. */
  parseTestFailures(output: string): string[];
  /** True when the output says the selection matched no tests. */
  noTestsRan(output: string): boolean;
  /** Validates a unit string before it reaches a command line; throws when unsafe. */
  validateUnit(unit: string): string;
  /** Matches a line that asserts something; used to detect weakened tests. Must not be super-linear. */
  assertionPattern?: RegExp;
  /** Matches a line that declares a test function. */
  testDeclPattern?: RegExp;
  /** Changed files to the units whose tests must run. */
  unitsFor(changedFiles: string[]): string[];
  /** Splits units by the module they must be run from; absent: all run from the repo root. */
  moduleRuns?(repoDir: string, units: string[]): ModuleRun[];
  /** Repo-relative names of the `units` the output says have no tests (they were only compiled). */
  untestedUnits?(repoDir: string, units: string[], output: string): string[];
  /** One-line hint on how tests force a feature flag. */
  forceFlagOnTests(flagName: string): string;
  deadCodeCommand(units: string[]): string[] | null;
  regenerateCommand(): string[] | null;
  /** Extra globs (from config) for generated files, on top of `isGeneratedFile`. */
  generatedPaths?: string[];
  /** When set, commands run through Docker with this image. */
  containerImage?: string;
  /** Extra docker env and mounts for the container. */
  containerOpts?: Omit<ContainerOpts, "image">;
}
