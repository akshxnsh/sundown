// Opt-in Docker mode for `go` commands (SUNDOWN_GO_DOCKER=<image>), for repos that cannot build natively on Windows.
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

const IMAGE_RE = /^[a-z0-9][a-z0-9._/:-]*$/;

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

/** Pure: builds the docker argv (argv[0] is the bare `docker` name) that runs a go command in a container. */
export function dockerGoCommand(image: string, cwd: string, cmd: string[]): string[] {
  if (!IMAGE_RE.test(image)) throw new Error(`invalid docker image: ${JSON.stringify(image)}`);
  if (!isAbsolute(cwd) || !isDirectory(cwd)) throw new Error(`cwd must be an existing absolute directory: ${cwd}`);
  if (cmd[0] !== "go") throw new Error("dockerGoCommand only wraps go commands");
  const script = `git config --global --add safe.directory /src; ${cmd.map(shQuote).join(" ")}`;
  return [
    "docker", "run", "--rm",
    "-e", "GITALY_TESTING_GIT_BINARY=/usr/bin/git",
    "-v", `${cwd}:/src`,
    "-v", "sundown-gomod:/go/pkg/mod",
    "-v", "sundown-gocache:/root/.cache/go-build",
    "-w", "/src",
    image,
    "sh", "-c", script,
  ];
}
