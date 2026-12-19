// SonarCloud client. The token is only ever sent in the Authorization header; it is never logged or put in errors.

export type GateStatus = "OK" | "ERROR" | "NONE" | "PENDING" | "UNAVAILABLE";
export interface GateCondition { metric: string; status: string; actual?: string }
export interface Gate { status: GateStatus; conditions: GateCondition[]; timedOut?: boolean }
export interface SonarIssue { key: string; rule: string; severity: string; message: string; component: string; line?: number }

export interface SonarOpts {
  baseUrl?: string;
  token?: string;
  projectKey: string;
  fetchImpl?: typeof fetch;
}

export function createSonar(o: SonarOpts) {
  let baseUrl = o.baseUrl ?? "https://sonarcloud.io";
  while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);
  const token = o.token ?? process.env.SONAR_TOKEN ?? "";
  const doFetch = o.fetchImpl ?? fetch;

  /** GET a path; errors mention only the path and status, never the token. */
  async function get(path: string): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    } catch {
      throw new Error(`sonar request failed: GET ${path} (network error)`);
    }
    return res;
  }

  async function getPullRequestGate(prNumber: number): Promise<Gate> {
    const q = `projectKey=${encodeURIComponent(o.projectKey)}&pullRequest=${prNumber}`;
    const res = await get(`/api/qualitygates/project_status?${q}`);
    if (res.status === 404) return { status: "PENDING", conditions: [] };
    if (!res.ok) throw new Error(`sonar gate request failed: HTTP ${res.status}`);
    const body = (await res.json()) as { projectStatus?: { status?: string; conditions?: any[] } };
    const ps = body.projectStatus;
    if (!ps || !ps.status) return { status: "PENDING", conditions: [] }; // empty analysis: not finished yet
    const status: GateStatus = ps.status === "OK" || ps.status === "ERROR" || ps.status === "NONE" ? ps.status : "PENDING";
    const conditions = (ps.conditions ?? []).map((c) => ({
      metric: String(c.metricKey ?? c.metric),
      status: String(c.status),
      ...(c.actualValue !== undefined ? { actual: String(c.actualValue) } : {}),
    }));
    return { status, conditions };
  }

  async function getPullRequestIssues(prNumber: number): Promise<SonarIssue[]> {
    const ps = 100;
    const out: SonarIssue[] = [];
    for (let p = 1; ; p++) {
      const q = `componentKeys=${encodeURIComponent(o.projectKey)}&pullRequest=${prNumber}&resolved=false&inNewCodePeriod=true&ps=${ps}&p=${p}`;
      const res = await get(`/api/issues/search?${q}`);
      if (!res.ok) throw new Error(`sonar issues request failed: HTTP ${res.status}`);
      const body = (await res.json()) as { issues?: any[]; total?: number; paging?: { total?: number } };
      const page = body.issues ?? [];
      for (const i of page) {
        out.push({
          key: i.key, rule: i.rule, severity: i.severity, message: i.message, component: i.component,
          ...(i.line !== undefined ? { line: i.line } : {}),
        });
      }
      const total = body.paging?.total ?? body.total;
      if (page.length === 0 || (total !== undefined ? out.length >= total : page.length < ps)) break;
    }
    return out;
  }

  /** True once Sonar has analysed exactly `headSha` for this PR. Throws on HTTP/network errors. */
  async function analysedSha(prNumber: number, headSha: string): Promise<boolean> {
    const res = await get(`/api/project_pull_requests/list?project=${encodeURIComponent(o.projectKey)}`);
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`sonar pull request list failed: HTTP ${res.status}`);
    const body = (await res.json()) as { pullRequests?: any[] };
    const pr = (body.pullRequests ?? []).find((x) => String(x.key) === String(prNumber));
    return !!pr && pr.commit?.sha === headSha && !!pr.analysisDate;
  }

  /** Poll until OK or ERROR for headSha; never throws. On timeout: UNAVAILABLE if errors were seen, else PENDING (timedOut true). */
  async function waitForGate(
    prNumber: number,
    w: { headSha: string; timeoutSec?: number; pollSec?: number; sleep?: (ms: number) => Promise<void> },
  ): Promise<Gate> {
    const timeoutSec = w.timeoutSec ?? 900;
    const pollSec = w.pollSec ?? 20;
    const sleep = w.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let waited = 0;
    let unavailable = false;
    for (;;) {
      try {
        if (await analysedSha(prNumber, w.headSha)) {
          const gate = await getPullRequestGate(prNumber);
          if (gate.status === "OK" || gate.status === "ERROR") return gate;
        }
      } catch {
        unavailable = true;
      }
      if (waited >= timeoutSec) {
        return { status: unavailable ? "UNAVAILABLE" : "PENDING", conditions: [], timedOut: true };
      }
      await sleep(pollSec * 1000);
      waited += pollSec;
    }
  }

  return { getPullRequestGate, getPullRequestIssues, waitForGate };
}

export type Sonar = ReturnType<typeof createSonar>;
