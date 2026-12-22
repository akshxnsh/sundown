// Opt-in Docker mode: run any command in a container image (generalised from the Go-only helper).
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DOCKER_BIN } from "./bins.ts";

const IMAGE_RE = /^[a-z0-9][a-z0-9._/:-]*$/;
const NETWORK_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

/** POSIX single-quote a string for `sh -c`. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export interface ContainerOpts {
  image: string;
  /** `-e NAME=value` pairs. */
  env?: Record<string, string>;
  /** `-v` mounts, "source:target". */
  volumes?: string[];
  /** docker `--network` value, e.g. "container:sundown-pg". */
  network?: string;
}

/** Runs one short docker CLI command (not `run`); never rejects. `output` is stdout only. */
export type DockerExec = (args: string[]) => Promise<{ exitCode: number | null; output: string }>;

export const dockerExec: DockerExec = (args) =>
  new Promise((resolve) => {
    execFile(DOCKER_BIN, args, { encoding: "utf8", timeout: 30_000, windowsHide: true }, (error, stdout) => {
      resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : -1) : 0, output: stdout });
    });
  });

/** Label on every container started from this checkout (the run's working directory). */
export function checkoutLabel(checkout: string = process.cwd()): string {
  return `sundown.checkout=${checkout}`;
}

/** Kills containers an earlier run of this checkout left running. Docker failures are ignored. */
export async function killLabelledContainers(exec: DockerExec = dockerExec): Promise<void> {
  try {
    const listed = await exec(["ps", "-q", "--filter", `label=${checkoutLabel()}`]);
    if (listed.exitCode !== 0) return;
    const ids = listed.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // One at a time: a container that just exited must not stop the others being killed.
    for (const id of ids) await exec(["kill", id]);
  } catch {
    // Best effort.
  }
}

/** Builds the docker argv (argv[0] is the bare `docker` name) that runs `cmd` in a uniquely named container with cwd mounted at /src. */
export function dockerCommand(c: ContainerOpts, cwd: string, cmd: string[]): string[] {
  if (!IMAGE_RE.test(c.image)) throw new Error(`invalid docker image: ${JSON.stringify(c.image)}`);
  if (!isAbsolute(cwd) || !isDirectory(cwd)) throw new Error(`cwd must be an existing absolute directory: ${cwd}`);
  if (cmd.length === 0) throw new Error("empty command");
  if (c.network !== undefined && !NETWORK_RE.test(c.network)) throw new Error(`invalid docker network: ${JSON.stringify(c.network)}`);
  const script = `git config --global --add safe.directory /src; ${cmd.map(shQuote).join(" ")}`;
  const envArgs = Object.entries(c.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const volArgs = (c.volumes ?? []).flatMap((v) => ["-v", v]);
  return [
    "docker", "run", "--rm",
    "--name", `sundown-${randomBytes(8).toString("hex")}`,
    "--label", checkoutLabel(),
    ...(c.network ? ["--network", c.network] : []),
    ...envArgs,
    "-v", `${cwd}:/src`,
    ...volArgs,
    "-w", "/src",
    c.image,
    "sh", "-c", script,
  ];
}

/** Go flavour kept for compatibility: wraps only `go` commands, with Go module and build caches. */
export function dockerGoCommand(image: string, cwd: string, cmd: string[]): string[] {
  if (!IMAGE_RE.test(image)) throw new Error(`invalid docker image: ${JSON.stringify(image)}`);
  if (!isAbsolute(cwd) || !isDirectory(cwd)) throw new Error(`cwd must be an existing absolute directory: ${cwd}`);
  if (cmd[0] !== "go") throw new Error("dockerGoCommand only wraps go commands");
  return dockerCommand(
    {
      image,
      env: { GITALY_TESTING_GIT_BINARY: "/usr/bin/git" },
      volumes: ["sundown-gomod-v2:/cache/go-mod", "sundown-gocache-v2:/cache/go-build"],
    },
    cwd,
    cmd,
  );
}
