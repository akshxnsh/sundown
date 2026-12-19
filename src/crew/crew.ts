// The Sundown crew: five roles and the handoffs between them.
// Omega's crew API (crew-tasks) models model-driven task delegation; Sundown steps are plain tool steps that run
// through src/crew/omega.ts, so the crew is a plain data description tied to the step names in src/crew/steps.ts.
import type { LogEvent } from "../types.ts";
import type { NewLogEvent } from "../log.ts";

export type RoleId = "scout" | "surgeon" | "testMedic" | "court" | "nightEditor";

export interface CrewRole {
  id: RoleId;
  name: string;
  /** Agent name used in run log events. */
  agent: LogEvent["agent"];
  /** Name of the Omega step this role runs (see flagSteps in steps.ts). */
  step: string;
  purpose: string;
}

export interface CrewHandoff {
  from: RoleId;
  to: RoleId;
  /** What the sender's output gives the receiver as context. */
  carries: string;
}

export interface SundownCrew {
  name: string;
  roles: CrewRole[];
  handoffs: CrewHandoff[];
}

export function defineSundownCrew(): SundownCrew {
  const roles: CrewRole[] = [
    { id: "scout", name: "Scout", agent: "scout", step: "scout", purpose: "Find stale flags and queue the safe ones with evidence." },
    { id: "surgeon", name: "Surgeon", agent: "surgeon", step: "surgeon", purpose: "Remove the flag on a branch, never touching tests." },
    { id: "testMedic", name: "Test Medic", agent: "testMedic", step: "testMedic", purpose: "Repair tests the removal broke, touching only test files." },
    { id: "court", name: "Court", agent: "court", step: "court", purpose: "Run the five checks and send work back with a specific reason." },
    { id: "nightEditor", name: "Night Editor", agent: "nightEditor", step: "report", purpose: "Record the verdict and the pull request for the morning." },
  ];
  const handoffs: CrewHandoff[] = [
    { from: "scout", to: "surgeon", carries: "flag, evidence links and baseline tests" },
    { from: "surgeon", to: "testMedic", carries: "branch, changed files and session id" },
    { from: "testMedic", to: "court", carries: "test repair result" },
    { from: "court", to: "nightEditor", carries: "verdict, checks and pull request url" },
  ];
  return { name: "sundown", roles, handoffs };
}

/**
 * Wraps a log so that each finished step (the system step_done event from the Omega worker) is followed by a
 * `handoff` event for the next role. Skipped steps on resume never finish again, so they never hand off twice.
 */
export function handoffLog<L extends { write(event: NewLogEvent): unknown }>(log: L, crew: SundownCrew = defineSundownCrew()): L {
  const roleOfStep = new Map(crew.roles.map((r) => [r.step, r.id] as const));
  return {
    ...log,
    write(event: NewLogEvent) {
      const stored = log.write(event);
      if (event.agent === "system" && event.event === "step_done") {
        const step = (event.data as { step?: unknown } | undefined)?.step;
        const from = typeof step === "string" ? roleOfStep.get(step) : undefined;
        for (const h of crew.handoffs.filter((x) => x.from === from)) {
          log.write({ agent: "system", event: "handoff", ...(event.flag ? { flag: event.flag } : {}), data: { from: h.from, to: h.to } });
        }
      }
      return stored;
    },
  };
}
