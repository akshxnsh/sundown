// Opt-in Docker mode: run any command in a container image (generalised from the Go-only helper).
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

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

/** Pure: builds the docker argv (argv[0] is the bare `docker` name) that runs `cmd` in a container with cwd mounted at /src. */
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
