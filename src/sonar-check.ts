import type { SonarGateStatus, SonarStatusReport } from "./types.js";

export type SonarStatus = SonarStatusReport;
export type { SonarGateStatus };

export interface SonarCheckOptions {
  projectKey?: string;
  token?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  logger?: (message: string) => void;
}

const SONAR_CLOUD_BASE_URL = "https://sonarcloud.io";
const DEFAULT_SONAR_TIMEOUT_MS = 10_000;

interface QualityGateResponse {
  projectStatus?: {
    status?: string;
  };
}

interface IssuesSearchResponse {
  total?: number;
  paging?: {
    total?: number;
  };
}

function buildAuthHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json"
  };

  if (token && token.trim().length > 0) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }

  return headers;
}

function normalizeGateStatus(rawStatus: string | undefined): SonarGateStatus {
  if (rawStatus === "OK" || rawStatus === "WARN" || rawStatus === "ERROR") {
    return rawStatus;
  }
  return "UNAVAILABLE";
}

function extractOpenIssueCount(payload: IssuesSearchResponse): number {
  if (typeof payload.total === "number" && Number.isFinite(payload.total)) {
    return payload.total;
  }
  if (typeof payload.paging?.total === "number" && Number.isFinite(payload.paging.total)) {
    return payload.paging.total;
  }
  return 0;
}

async function fetchJsonWithTimeout<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchImpl: typeof fetch
): Promise<T> {
  const response = await fetchImpl(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response.ok) {
    throw new Error(`SonarQube Cloud API returned HTTP ${response.status} for ${new URL(url).pathname}`);
  }

  return (await response.json()) as T;
}

function buildUnavailableResult(
  projectKey: string | null,
  checkedAt: string,
  reason: string,
  logger?: (message: string) => void
): SonarStatus {
  logger?.(`SonarQube Cloud check unavailable (${reason})`);
  return {
    status: "UNAVAILABLE",
    openIssues: null,
    projectKey,
    checkedAt,
    reason
  };
}

export async function checkSonarStatus(options: SonarCheckOptions = {}): Promise<SonarStatus> {
  const checkedAt = new Date().toISOString();
  const projectKey = (options.projectKey ?? process.env.SONAR_PROJECT_KEY ?? "").trim();

  if (projectKey.length === 0) {
    return buildUnavailableResult(null, checkedAt, "SONAR_PROJECT_KEY is not configured", options.logger);
  }

  const token = options.token ?? process.env.SONAR_TOKEN;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SONAR_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = buildAuthHeaders(token);
  const encodedKey = encodeURIComponent(projectKey);

  const gateUrl = `${SONAR_CLOUD_BASE_URL}/api/qualitygates/project_status?projectKey=${encodedKey}`;
  const issuesUrl = `${SONAR_CLOUD_BASE_URL}/api/issues/search?componentKeys=${encodedKey}&resolved=false&ps=1`;

  try {
    const [gatePayload, issuesPayload] = await Promise.all([
      fetchJsonWithTimeout<QualityGateResponse>(gateUrl, headers, timeoutMs, fetchImpl),
      fetchJsonWithTimeout<IssuesSearchResponse>(issuesUrl, headers, timeoutMs, fetchImpl)
    ]);

    const status = normalizeGateStatus(gatePayload.projectStatus?.status);
    const openIssues = extractOpenIssueCount(issuesPayload);
    const reason =
      status === "UNAVAILABLE"
        ? `Unrecognized quality gate status: ${String(gatePayload.projectStatus?.status ?? "missing")}`
        : undefined;

    options.logger?.(
      `SonarQube Cloud check completed for ${projectKey}: status=${status}, openIssues=${openIssues}`
    );

    return {
      status,
      openIssues,
      projectKey,
      checkedAt,
      ...(reason ? { reason } : {})
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return buildUnavailableResult(projectKey, checkedAt, message, options.logger);
  }
}
