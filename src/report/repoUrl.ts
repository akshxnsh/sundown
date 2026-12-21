// Repository URL handling for report footer links: only https github.com repositories are accepted.
const HOST = "github.com";
const SEGMENT = /^[A-Za-z0-9_.-]+$/;
const SSH_PREFIX = `git@${HOST}:`;

function pathOf(url: string): string | null {
  if (url.startsWith(SSH_PREFIX)) return url.slice(SSH_PREFIX.length);
  try {
    const u = new URL(url);
    const plain = u.protocol === "https:" && u.hostname === HOST && u.port === "" && u.username === "" && u.password === "";
    return plain && u.search === "" && u.hash === "" ? u.pathname : null;
  } catch {
    return null;
  }
}

function withoutSuffix(path: string, suffix: string): string {
  return path.endsWith(suffix) ? path.slice(0, -suffix.length) : path;
}

/** `https://github.com/owner/repo` from an ssh or https GitHub remote url, or null when it is anything else. */
export function normalizeRepoUrl(raw: string): string | null {
  const path = pathOf(raw.trim());
  if (path === null) return null;
  const trimmed = withoutSuffix(withoutSuffix(path.startsWith("/") ? path.slice(1) : path, "/"), ".git");
  const parts = trimmed.split("/");
  const ok = parts.length === 2 && parts.every((p) => SEGMENT.test(p) && p !== "." && p !== "..");
  return ok ? `https://${HOST}/${parts[0]}/${parts[1]}` : null;
}

/** The url of the `origin` remote in git config text, or undefined. */
export function originUrlOf(configText: string): string | undefined {
  let inOrigin = false;
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/.test(line);
    } else if (inOrigin && line.startsWith("url")) {
      const rest = line.slice(3).trim();
      if (rest.startsWith("=")) return rest.slice(1).trim();
    }
  }
  return undefined;
}
