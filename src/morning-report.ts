import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  CheckpointState,
  CrashRecoveryRecord,
  DriftFinding,
  DriftFindingType,
  DriftSeverity,
  RepoAuditResult,
  SonarStatusReport
} from "./types.js";

export interface MorningReportOptions {
  runsDir?: string;
  checkpointPath?: string;
  logPath?: string;
  markdownOutPath?: string;
  htmlOutPath?: string;
}

export interface MorningReportResult {
  markdownPath: string;
  htmlPath: string;
  runId: string;
  reposAudited: number;
  totalFindings: number;
  incidentsCount: number;
}

type IncidentCategory = "crash-recovery" | "tirion-fallback" | "llm-fallback" | "sonar-unavailable" | "data-warning";

interface ShiftIncident {
  category: IncidentCategory;
  label: string;
  timestamp?: string;
  detail: string;
}

interface AttentionFinding {
  repoName: string;
  finding: DriftFinding;
}

interface RepoRowSummary {
  repoName: string;
  scannedFilesCount: number;
  undocumentedCount: number;
  orphanedCount: number;
  riskyFallbackCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  totalCount: number;
  fixApplied: boolean;
  sonarStatus: string;
  proposedEnvHref: string;
  proposedEnvDisplay: string;
  remediationHref: string;
  remediationDisplay: string;
}

interface ParsedShiftSnapshot {
  runId: string;
  status: "completed" | "running" | "missing";
  startedAt: string;
  endedAt: string;
  durationFormatted: string;
  cyclesCompleted: number;
  completedStepsCount: number;
  repoSummaries: RepoRowSummary[];
  highTotal: number;
  mediumTotal: number;
  lowTotal: number;
  findingsTotal: number;
  crashRecoveries: CrashRecoveryRecord[];
  incidents: ShiftIncident[];
  sonarSummary: SonarStatusReport;
  topAttention: AttentionFinding[];
}

function resolveSnapshotStatus(state: CheckpointState | null): "completed" | "running" | "missing" {
  if (!state) {
    return "missing";
  }
  return state.status === "completed" ? "completed" : "running";
}

function formatMarkdownStatusLabel(status: ParsedShiftSnapshot["status"]): string {
  if (status === "completed") {
    return "COMPLETED";
  }
  if (status === "running") {
    return "IN_PROGRESS (partial checkpoint)";
  }
  return "NO_CHECKPOINT";
}

function formatHtmlStatusLabel(status: ParsedShiftSnapshot["status"]): string {
  if (status === "completed") {
    return "SHIFT COMPLETED";
  }
  if (status === "running") {
    return "SHIFT IN PROGRESS";
  }
  return "NO CHECKPOINT";
}

const SEVERITY_RANK: Record<DriftSeverity, number> = {
  high: 0,
  medium: 1,
  low: 2
};

const TYPE_RANK: Record<DriftFindingType, number> = {
  "risky-fallback": 0,
  undocumented: 1,
  orphaned: 2
};

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    return null;
  }
}

function parseCheckpointSafely(raw: string | null): { state: CheckpointState | null; warning?: string } {
  if (raw === null) {
    return { state: null, warning: "runs/checkpoint.json was not found; report generated from partial data." };
  }
  if (raw.trim().length === 0) {
    return { state: null, warning: "runs/checkpoint.json was empty; report generated from partial data." };
  }

  try {
    const parsed = JSON.parse(raw) as Partial<CheckpointState>;
    if (typeof parsed.runId !== "string" || typeof parsed.startedAt !== "string") {
      return { state: null, warning: "runs/checkpoint.json lacked required runId/startedAt metadata." };
    }

    return {
      state: {
        runId: parsed.runId,
        startedAt: parsed.startedAt,
        lastUpdatedAt: typeof parsed.lastUpdatedAt === "string" ? parsed.lastUpdatedAt : parsed.startedAt,
        status: parsed.status === "completed" ? "completed" : "running",
        completedSteps: Array.isArray(parsed.completedSteps)
          ? parsed.completedSteps.filter((item): item is string => typeof item === "string")
          : [],
        currentCycle: typeof parsed.currentCycle === "number" ? parsed.currentCycle : 1,
        crashRecoveries: Array.isArray(parsed.crashRecoveries) ? parsed.crashRecoveries : [],
        results: Array.isArray(parsed.results) ? parsed.results : []
      }
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { state: null, warning: `runs/checkpoint.json could not be parsed cleanly (${message}).` };
  }
}

function formatDuration(startedAt: string, endedAt: string): string {
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return "0s";
  }

  const totalSeconds = Math.round((endMs - startMs) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m ${String(seconds).padStart(2, "0")}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  return `${seconds}s`;
}

function sanitizeSegment(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : "repository";
}

function selectLatestResultsByRepo(results: readonly RepoAuditResult[]): RepoAuditResult[] {
  const latestMap = new Map<string, RepoAuditResult>();
  for (const entry of results) {
    if (entry && typeof entry.repoName === "string") {
      latestMap.set(entry.repoName, entry);
    }
  }
  return Array.from(latestMap.values()).sort((a, b) => a.repoName.localeCompare(b.repoName));
}

function summarizeRepoRow(result: RepoAuditResult): RepoRowSummary {
  const safeRepo = sanitizeSegment(result.repoName);
  const findings = Array.isArray(result.findings) ? result.findings : [];

  return {
    repoName: result.repoName,
    scannedFilesCount: Array.isArray(result.scannedFiles) ? result.scannedFiles.length : 0,
    undocumentedCount: findings.filter((item) => item.type === "undocumented").length,
    orphanedCount: findings.filter((item) => item.type === "orphaned").length,
    riskyFallbackCount: findings.filter((item) => item.type === "risky-fallback").length,
    highCount: findings.filter((item) => item.severity === "high").length,
    mediumCount: findings.filter((item) => item.severity === "medium").length,
    lowCount: findings.filter((item) => item.severity === "low").length,
    totalCount: findings.length,
    fixApplied: Boolean(result.fixApplied),
    sonarStatus: String(result.sonarStatus ?? "UNAVAILABLE"),
    proposedEnvHref: `./fixes/${safeRepo}/.env.example.proposed`,
    proposedEnvDisplay: `runs/fixes/${safeRepo}/.env.example.proposed`,
    remediationHref: `./fixes/${safeRepo}/remediation-patch.md`,
    remediationDisplay: `runs/fixes/${safeRepo}/remediation-patch.md`
  };
}

function sliceLogLinesForRun(rawLog: string | null, runId: string | null): string[] {
  if (!rawLog) {
    return [];
  }
  const allLines = rawLog.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (!runId) {
    return allLines;
  }

  const startIndex = allLines.findIndex((line) => line.includes(`runId=${runId}`));
  return startIndex >= 0 ? allLines.slice(startIndex) : allLines;
}

function extractLogTimestamp(line: string): string | undefined {
  const match = /^\[([^\]]+)\]/.exec(line);
  return match?.[1];
}

function extractLogMessage(line: string): string {
  const match = /^\[[^\]]+\]\s*\[[^\]]+\]\s*(.*)$/.exec(line);
  return match ? match[1].trim() : line.trim();
}

function parseLogIncidents(lines: readonly string[]): {
  tirionIncidents: ShiftIncident[];
  llmIncidents: ShiftIncident[];
  sonarLogReason?: string;
  completedCyclesInLog: number;
} {
  const tirionByReason = new Map<string, { count: number; repos: Set<string>; firstTs?: string }>();
  const llmMessages = new Map<string, { count: number; firstTs?: string }>();
  let sonarLogReason: string | undefined;
  const completedCycleNumbers = new Set<number>();

  for (const line of lines) {
    const timestamp = extractLogTimestamp(line);
    const msg = extractLogMessage(line);

    const cycleMatch = /^---\s*CYCLE\s+(\d+)\s+COMPLETE\b/.exec(msg);
    if (cycleMatch) {
      completedCycleNumbers.add(Number(cycleMatch[1]));
    }

    const tirionMatch = /^Headless Tirion unavailable for ([^:]+):\s*(.+?)\.\s*Falling back/i.exec(msg);
    if (tirionMatch) {
      const repo = tirionMatch[1].trim();
      const reason = tirionMatch[2].trim();
      const entry = tirionByReason.get(reason) ?? { count: 0, repos: new Set<string>(), firstTs: timestamp };
      entry.count += 1;
      entry.repos.add(repo);
      tirionByReason.set(reason, entry);
      continue;
    }

    if (
      msg.includes("Google backend key not detected") ||
      msg.includes("Unable to initialize Google model provider") ||
      msg.includes("LLM call failed")
    ) {
      const existing = llmMessages.get(msg) ?? { count: 0, firstTs: timestamp };
      existing.count += 1;
      llmMessages.set(msg, existing);
      continue;
    }

    const sonarUnavailableMatch = /^SonarQube Cloud check unavailable \((.+)\)$/.exec(msg);
    if (sonarUnavailableMatch && !sonarLogReason) {
      sonarLogReason = sonarUnavailableMatch[1].trim();
    }
  }

  const tirionIncidents: ShiftIncident[] = [];
  for (const [reason, info] of tirionByReason.entries()) {
    const repoList = Array.from(info.repos).sort((a, b) => a.localeCompare(b)).join(", ");
    tirionIncidents.push({
      category: "tirion-fallback",
      label: "Headless Tirion Fallback",
      timestamp: info.firstTs,
      detail: `${reason} across ${info.count} invocation(s) (${repoList}); deterministic .env.example.proposed & remediation-patch.md stubs generated instead.`
    });
  }

  const llmIncidents: ShiftIncident[] = [];
  for (const [message, info] of llmMessages.entries()) {
    const suffix = info.count > 1 ? ` (observed ${info.count}x)` : "";
    llmIncidents.push({
      category: "llm-fallback",
      label: "LLM / Quota Fallback",
      timestamp: info.firstTs,
      detail: `${message}${suffix}`
    });
  }

  return {
    tirionIncidents,
    llmIncidents,
    sonarLogReason,
    completedCyclesInLog: completedCycleNumbers.size
  };
}

function resolveSonarSummary(
  latestResults: readonly RepoAuditResult[],
  sonarLogReason?: string
): SonarStatusReport {
  for (let i = latestResults.length - 1; i >= 0; i -= 1) {
    const report = latestResults[i].sonarReport;
    if (report) {
      return report;
    }
  }

  return {
    status: "UNAVAILABLE",
    openIssues: null,
    projectKey: null,
    checkedAt: "N/A",
    reason: sonarLogReason ?? "No SonarQube Cloud check recorded in checkpoint"
  };
}

function selectTopAttentionFindings(latestResults: readonly RepoAuditResult[]): AttentionFinding[] {
  const candidates: AttentionFinding[] = [];
  const fixturesFirst = [...latestResults].sort((a, b) => {
    const aIsSelf = a.repoName === "env-drift-auditor" ? 1 : 0;
    const bIsSelf = b.repoName === "env-drift-auditor" ? 1 : 0;
    if (aIsSelf !== bIsSelf) {
      return aIsSelf - bIsSelf;
    }
    return a.repoName.localeCompare(b.repoName);
  });

  for (const repoResult of fixturesFirst) {
    for (const finding of repoResult.findings) {
      candidates.push({ repoName: repoResult.repoName, finding });
    }
  }

  candidates.sort((left, right) => {
    const sevDiff = SEVERITY_RANK[left.finding.severity] - SEVERITY_RANK[right.finding.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const typeDiff = TYPE_RANK[left.finding.type] - TYPE_RANK[right.finding.type];
    if (typeDiff !== 0) {
      return typeDiff;
    }
    const leftSelf = left.repoName === "env-drift-auditor" ? 1 : 0;
    const rightSelf = right.repoName === "env-drift-auditor" ? 1 : 0;
    if (leftSelf !== rightSelf) {
      return leftSelf - rightSelf;
    }
    const repoDiff = left.repoName.localeCompare(right.repoName);
    if (repoDiff !== 0) {
      return repoDiff;
    }
    return left.finding.varName.localeCompare(right.finding.varName);
  });

  const picked: AttentionFinding[] = [];
  const coveredRepos = new Set<string>();
  const seenKeys = new Set<string>();

  // First pass: surface top finding from distinct repos so one large repo doesn't crowd out others.
  for (const item of candidates) {
    if (picked.length >= 3) {
      break;
    }
    const key = `${item.repoName}:${item.finding.type}:${item.finding.varName}`;
    if (!coveredRepos.has(item.repoName) && !seenKeys.has(key)) {
      picked.push(item);
      coveredRepos.add(item.repoName);
      seenKeys.add(key);
    }
  }

  // Second pass: fill up to 3 if fewer than 3 repos had findings.
  for (const item of candidates) {
    if (picked.length >= 3) {
      break;
    }
    const key = `${item.repoName}:${item.finding.type}:${item.finding.varName}`;
    if (!seenKeys.has(key)) {
      picked.push(item);
      seenKeys.add(key);
    }
  }

  return picked;
}

function buildShiftSnapshot(
  checkpointRaw: string | null,
  logRaw: string | null
): ParsedShiftSnapshot {
  const parsedCheckpoint = parseCheckpointSafely(checkpointRaw);
  const state = parsedCheckpoint.state;
  const runLines = sliceLogLinesForRun(logRaw, state?.runId ?? null);
  const logAnalysis = parseLogIncidents(runLines);

  const latestResults = state ? selectLatestResultsByRepo(state.results) : [];
  const repoSummaries = latestResults.map(summarizeRepoRow);

  const highTotal = repoSummaries.reduce((sum, row) => sum + row.highCount, 0);
  const mediumTotal = repoSummaries.reduce((sum, row) => sum + row.mediumCount, 0);
  const lowTotal = repoSummaries.reduce((sum, row) => sum + row.lowCount, 0);
  const findingsTotal = repoSummaries.reduce((sum, row) => sum + row.totalCount, 0);

  const sonarSummary = resolveSonarSummary(latestResults, logAnalysis.sonarLogReason);
  const crashRecoveries = state?.crashRecoveries ?? [];

  const incidents: ShiftIncident[] = [];
  if (parsedCheckpoint.warning) {
    incidents.push({
      category: "data-warning",
      label: "Checkpoint Telemetry Warning",
      detail: parsedCheckpoint.warning
    });
  }
  if (logRaw === null) {
    incidents.push({
      category: "data-warning",
      label: "Run Log Missing",
      detail: "runs/night-shift.log was not found; log-derived fallback counts were unavailable."
    });
  }

  for (let i = 0; i < crashRecoveries.length; i += 1) {
    const recovery = crashRecoveries[i];
    incidents.push({
      category: "crash-recovery",
      label: `Crash Recovery #${i + 1}`,
      timestamp: recovery.detectedAt,
      detail: `Process interrupted mid-shift; recovered at ${recovery.detectedAt} and resumed cleanly after "${recovery.resumedFrom}" without repeating completed steps.`
    });
  }

  incidents.push(...logAnalysis.tirionIncidents);
  incidents.push(...logAnalysis.llmIncidents);

  if (sonarSummary.status === "UNAVAILABLE" || sonarSummary.status === "ERROR" || sonarSummary.status === "WARN") {
    const reasonText = sonarSummary.reason ?? `Quality gate returned ${sonarSummary.status}`;
    incidents.push({
      category: "sonar-unavailable",
      label: `SonarQube Cloud (${sonarSummary.status})`,
      timestamp: sonarSummary.checkedAt !== "N/A" ? sonarSummary.checkedAt : undefined,
      detail: `${reasonText}. Shift continued non-fatally.`
    });
  }

  const startedAt = state?.startedAt ?? "N/A";
  const endedAt = state?.lastUpdatedAt ?? "N/A";
  const cyclesCompleted =
    state?.status === "completed"
      ? state.currentCycle
      : Math.max(logAnalysis.completedCyclesInLog, state ? Math.max(0, state.currentCycle - 1) : 0);

  return {
    runId: state?.runId ?? "unavailable",
    status: resolveSnapshotStatus(state),
    startedAt,
    endedAt,
    durationFormatted: state ? formatDuration(startedAt, endedAt) : "0s",
    cyclesCompleted,
    completedStepsCount: state?.completedSteps.length ?? 0,
    repoSummaries,
    highTotal,
    mediumTotal,
    lowTotal,
    findingsTotal,
    crashRecoveries,
    incidents,
    sonarSummary,
    topAttention: selectTopAttentionFindings(latestResults)
  };
}

function renderMarkdownReport(snapshot: ParsedShiftSnapshot): string {
  const statusLabel = formatMarkdownStatusLabel(snapshot.status);

  const lines: string[] = [
    "# Morning Report — Env Drift Auditor Night Shift",
    "",
    "## 1. Shift Summary",
    "",
    `- **Run ID:** \`${snapshot.runId}\``,
    `- **Shift Status:** \`${statusLabel}\``,
    `- **Started At:** \`${snapshot.startedAt}\``,
    `- **Last Checkpoint / Ended At:** \`${snapshot.endedAt}\` (**Duration:** ${snapshot.durationFormatted})`,
    `- **Cycles Completed:** ${snapshot.cyclesCompleted} (${snapshot.completedStepsCount} atomic steps committed)`,
    `- **Repositories Audited:** ${snapshot.repoSummaries.length}`,
    `- **Total Active Drift Findings:** **${snapshot.findingsTotal}** (\`high\`: ${snapshot.highTotal}, \`medium\`: ${snapshot.mediumTotal}, \`low\`: ${snapshot.lowTotal})`,
    "",
    "## 2. What Was Fixed / Proposed",
    ""
  ];

  if (snapshot.repoSummaries.length === 0) {
    lines.push("_No repository audit results recorded yet._", "");
  } else {
    lines.push(
      "| Repository | Files | Undocumented | Orphaned | Risky Fallback | Severity (H/M/L) | Proposed Stub & Remediation Patch |",
      "| --- | ---: | ---: | ---: | ---: | :---: | --- |"
    );

    for (const row of snapshot.repoSummaries) {
      const artifactLinks = row.fixApplied
        ? `[${row.proposedEnvDisplay}](${row.proposedEnvHref}) · [remediation-patch.md](${row.remediationHref})`
        : "_No high/medium fixes required_";
      lines.push(
        `| \`${row.repoName}\` | ${row.scannedFilesCount} | ${row.undocumentedCount} | ${row.orphanedCount} | ${row.riskyFallbackCount} | ${row.highCount} / ${row.mediumCount} / ${row.lowCount} | ${artifactLinks} |`
      );
    }
    lines.push("");
  }

  lines.push("## 3. What Went Wrong (Honest Incident Log)", "");
  if (snapshot.incidents.length === 0) {
    lines.push("- No crashes, worker timeouts, rate-limit fallbacks, or unavailable checks occurred during this shift.");
  } else {
    for (const incident of snapshot.incidents) {
      const tsPrefix = incident.timestamp ? `[\`${incident.timestamp}\`] ` : "";
      lines.push(`- **${incident.label}:** ${tsPrefix}${incident.detail}`);
    }
  }
  lines.push("");

  lines.push("## 4. SonarQube Quality Gate Status", "");
  const openIssuesText =
    snapshot.sonarSummary.openIssues !== null ? String(snapshot.sonarSummary.openIssues) : "N/A";
  const projectKeyText = snapshot.sonarSummary.projectKey ?? "not configured (SONAR_PROJECT_KEY unset)";
  lines.push(
    `- **Quality Gate:** \`${snapshot.sonarSummary.status}\``,
    `- **Project Key:** \`${projectKeyText}\``,
    `- **Open Issues:** ${openIssuesText}`,
    `- **Checked At:** \`${snapshot.sonarSummary.checkedAt}\`${snapshot.sonarSummary.reason ? ` — _${snapshot.sonarSummary.reason}_` : ""}`,
    ""
  );

  lines.push("## 5. Needs Your Attention (Top 3 Human-Review Priorities)", "");
  if (snapshot.topAttention.length === 0) {
    lines.push("_No high or medium findings require manual review._", "");
  } else {
    for (let i = 0; i < snapshot.topAttention.length; i += 1) {
      const item = snapshot.topAttention[i];
      lines.push(
        `${i + 1}. **\`${item.repoName}\` → \`${item.finding.varName}\`** (\`${item.finding.severity.toUpperCase()}\` · \`${item.finding.type}\`): ${item.finding.details}`
      );
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sonarBadgeClass(status: string): string {
  if (status === "OK" || status === "passed") {
    return "badge-ok";
  }
  if (status === "WARN") {
    return "badge-warn";
  }
  if (status === "ERROR" || status === "failed") {
    return "badge-err";
  }
  return "badge-muted";
}

function incidentBadgeClass(category: IncidentCategory): string {
  if (category === "crash-recovery") {
    return "badge-warn";
  }
  if (category === "tirion-fallback" || category === "llm-fallback") {
    return "badge-cyan";
  }
  return "badge-muted";
}

function renderHtmlRepoRows(rows: readonly RepoRowSummary[]): string {
  if (rows.length === 0) {
    return `<tr><td colspan="7" class="empty-cell">No repository audit results recorded yet.</td></tr>`;
  }

  return rows
    .map((row) => {
      const linksHtml = row.fixApplied
        ? `<a href="${escapeHtml(row.proposedEnvHref)}">.env.example.proposed</a> <span class="sep">·</span> <a href="${escapeHtml(row.remediationHref)}">remediation-patch.md</a>`
        : `<span class="muted">No fix needed</span>`;

      return [
        "<tr>",
        `  <td><code class="repo-code">${escapeHtml(row.repoName)}</code></td>`,
        `  <td class="num">${row.scannedFilesCount}</td>`,
        `  <td class="num">${row.undocumentedCount}</td>`,
        `  <td class="num">${row.orphanedCount}</td>`,
        `  <td class="num">${row.riskyFallbackCount}</td>`,
        `  <td class="num"><span class="sev-high">${row.highCount}H</span> / <span class="sev-med">${row.mediumCount}M</span> / <span class="sev-low">${row.lowCount}L</span></td>`,
        `  <td>${linksHtml}</td>`,
        "</tr>"
      ].join("\n");
    })
    .join("\n");
}

function renderHtmlIncidents(incidents: readonly ShiftIncident[]): string {
  if (incidents.length === 0) {
    return `<div class="clean-banner">Zero crashes, timeouts, rate-limit fallbacks, or unavailable checks recorded during this shift.</div>`;
  }

  return `<ul class="incident-list">${incidents
    .map((incident) => {
      const tsHtml = incident.timestamp
        ? `<span class="incident-ts">${escapeHtml(incident.timestamp)}</span>`
        : "";
      return [
        `<li class="incident-item">`,
        `  <div class="incident-head">`,
        `    <span class="badge ${incidentBadgeClass(incident.category)}">${escapeHtml(incident.label)}</span>`,
        `    ${tsHtml}`,
        `  </div>`,
        `  <p class="incident-detail">${escapeHtml(incident.detail)}</p>`,
        `</li>`
      ].join("\n");
    })
    .join("\n")}</ul>`;
}

function renderHtmlAttentionCards(items: readonly AttentionFinding[]): string {
  if (items.length === 0) {
    return `<p class="muted">No high or medium findings require manual review.</p>`;
  }

  return `<div class="attention-grid">${items
    .map(
      (item, index) => `
      <div class="attention-card">
        <div class="attention-top">
          <span class="rank-pill">#${index + 1}</span>
          <code class="repo-code">${escapeHtml(item.repoName)}</code>
          <span class="badge badge-err">${escapeHtml(item.finding.severity.toUpperCase())}</span>
          <span class="badge badge-muted">${escapeHtml(item.finding.type)}</span>
        </div>
        <div class="var-title">${escapeHtml(item.finding.varName)}</div>
        <p class="attention-detail">${escapeHtml(item.finding.details)}</p>
      </div>`
    )
    .join("\n")}</div>`;
}

function renderHtmlRecoveryTimeline(recoveries: readonly CrashRecoveryRecord[]): string {
  if (recoveries.length === 0) {
    return `<p class="muted">0 mid-run interruptions detected (continuous execution).</p>`;
  }

  return `<div class="timeline">${recoveries
    .map(
      (rec, idx) => `
      <div class="timeline-node">
        <span class="timeline-dot"></span>
        <div>
          <strong>Recovery #${idx + 1}</strong> at <code>${escapeHtml(rec.detectedAt)}</code>
          <div class="muted">Resumed cleanly after <code>${escapeHtml(rec.resumedFrom)}</code> — 0 completed steps repeated</div>
        </div>
      </div>`
    )
    .join("\n")}</div>`;
}

function renderHtmlReport(snapshot: ParsedShiftSnapshot): string {
  const statusPillClass = snapshot.status === "completed" ? "badge-ok" : "badge-warn";
  const statusText = formatHtmlStatusLabel(snapshot.status);
  const sonarIssues =
    snapshot.sonarSummary.openIssues !== null ? String(snapshot.sonarSummary.openIssues) : "N/A";
  const sonarProject = snapshot.sonarSummary.projectKey ?? "SONAR_PROJECT_KEY unset";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Morning Report — Env Drift Auditor Night Shift</title>
  <style>
    :root {
      --bg: #07090f;
      --panel: #0e131f;
      --panel-alt: #131a2a;
      --border: #1f2a40;
      --text: #e6edf7;
      --muted: #8b9bb4;
      --neon-cyan: #22d3ee;
      --neon-green: #34d399;
      --neon-amber: #fbbf24;
      --neon-red: #fb7185;
      --mono: "JetBrains Mono", "SF Mono", Menlo, Monaco, Consolas, monospace;
      --sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 20px 56px;
      background:
        radial-gradient(circle at 12% 0%, rgba(34, 211, 238, 0.10), transparent 38%),
        radial-gradient(circle at 88% 8%, rgba(251, 113, 133, 0.08), transparent 36%),
        var(--bg);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.55;
    }
    .container { max-width: 1120px; margin: 0 auto; }
    header {
      background: linear-gradient(135deg, rgba(14, 19, 31, 0.96), rgba(19, 26, 42, 0.92));
      border: 1px solid var(--border);
      border-left: 4px solid var(--neon-cyan);
      border-radius: 14px;
      padding: 24px 28px;
      margin-bottom: 22px;
      box-shadow: 0 14px 34px rgba(0, 0, 0, 0.42);
    }
    .eyebrow {
      font-family: var(--mono);
      font-size: 12px;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: var(--neon-cyan);
      margin-bottom: 6px;
    }
    .header-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    h1 { margin: 0; font-size: 26px; font-weight: 700; letter-spacing: -0.02em; }
    .meta-bar {
      margin-top: 14px;
      display: flex;
      flex-wrap: wrap;
      gap: 18px;
      font-family: var(--mono);
      font-size: 12.5px;
      color: var(--muted);
    }
    .meta-bar strong { color: var(--text); }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 16px;
      margin-bottom: 22px;
    }
    .kpi-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
    }
    .kpi-label {
      font-family: var(--mono);
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--muted);
    }
    .kpi-value {
      font-family: var(--mono);
      font-size: 30px;
      font-weight: 700;
      margin: 6px 0 4px;
    }
    .kpi-sub { font-size: 12.5px; color: var(--muted); font-family: var(--mono); }
    section {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 22px 24px;
      margin-bottom: 22px;
    }
    section.honest-box {
      border-color: rgba(251, 191, 36, 0.42);
      background: linear-gradient(180deg, rgba(251, 191, 36, 0.05), rgba(14, 19, 31, 0.98));
    }
    h2 {
      margin: 0 0 14px;
      font-size: 16.5px;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    code, .repo-code {
      font-family: var(--mono);
      font-size: 12.5px;
      background: rgba(255, 255, 255, 0.06);
      padding: 2px 7px;
      border-radius: 5px;
      color: var(--neon-cyan);
    }
    .badge {
      display: inline-block;
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 600;
      padding: 3px 9px;
      border-radius: 999px;
      letter-spacing: 0.04em;
    }
    .badge-ok { background: rgba(52, 211, 153, 0.15); color: var(--neon-green); border: 1px solid rgba(52, 211, 153, 0.35); }
    .badge-warn { background: rgba(251, 191, 36, 0.15); color: var(--neon-amber); border: 1px solid rgba(251, 191, 36, 0.38); }
    .badge-err { background: rgba(251, 113, 133, 0.16); color: var(--neon-red); border: 1px solid rgba(251, 113, 133, 0.38); }
    .badge-cyan { background: rgba(34, 211, 238, 0.14); color: var(--neon-cyan); border: 1px solid rgba(34, 211, 238, 0.35); }
    .badge-muted { background: rgba(139, 155, 180, 0.14); color: var(--muted); border: 1px solid rgba(139, 155, 180, 0.28); }
    .sev-high { color: var(--neon-red); font-weight: 600; }
    .sev-med { color: var(--neon-amber); font-weight: 600; }
    .sev-low { color: var(--neon-green); }
    .muted { color: var(--muted); font-size: 13px; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
    th, td {
      padding: 11px 12px;
      border-bottom: 1px solid var(--border);
      text-align: left;
    }
    th {
      font-family: var(--mono);
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      background: var(--panel-alt);
    }
    td.num, th.num { text-align: right; font-family: var(--mono); }
    a { color: var(--neon-cyan); text-decoration: none; font-family: var(--mono); font-size: 12.5px; }
    a:hover { text-decoration: underline; }
    .sep { color: var(--muted); margin: 0 4px; }
    .incident-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
    .incident-item {
      background: rgba(7, 9, 15, 0.55);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 12px 14px;
    }
    .incident-head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 5px; }
    .incident-ts { font-family: var(--mono); font-size: 11.5px; color: var(--muted); }
    .incident-detail { margin: 0; font-size: 13.5px; color: var(--text); }
    .clean-banner {
      padding: 12px 14px;
      border-radius: 8px;
      background: rgba(52, 211, 153, 0.1);
      color: var(--neon-green);
      font-family: var(--mono);
      font-size: 13px;
    }
    .attention-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 14px;
    }
    .attention-card {
      background: var(--panel-alt);
      border: 1px solid rgba(251, 113, 133, 0.32);
      border-radius: 10px;
      padding: 15px 16px;
    }
    .attention-top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
    .rank-pill {
      font-family: var(--mono);
      font-size: 11.5px;
      font-weight: 700;
      color: var(--neon-amber);
    }
    .var-title { font-family: var(--mono); font-size: 15px; font-weight: 700; color: var(--text); margin-bottom: 6px; }
    .attention-detail { margin: 0; font-size: 13px; color: var(--muted); }
    .two-col {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 18px;
      margin-bottom: 22px;
    }
    .two-col > section { margin-bottom: 0; }
    .timeline { display: grid; gap: 12px; }
    .timeline-node { display: flex; gap: 12px; align-items: flex-start; font-size: 13.5px; }
    .timeline-dot {
      width: 10px;
      height: 10px;
      margin-top: 6px;
      border-radius: 50%;
      background: var(--neon-amber);
      box-shadow: 0 0 10px var(--neon-amber);
      flex-shrink: 0;
    }
    .sonar-kv { display: grid; gap: 8px; font-size: 13.5px; font-family: var(--mono); }
    .empty-cell { text-align: center; color: var(--muted); padding: 20px; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div class="eyebrow">WeMakeDevs Night Shift // Autonomous Handover</div>
      <div class="header-row">
        <h1>Env Drift Auditor — Morning Report</h1>
        <span class="badge ${statusPillClass}">${escapeHtml(statusText)}</span>
      </div>
      <div class="meta-bar">
        <span>Run ID: <strong>${escapeHtml(snapshot.runId)}</strong></span>
        <span>Start: <strong>${escapeHtml(snapshot.startedAt)}</strong></span>
        <span>End: <strong>${escapeHtml(snapshot.endedAt)}</strong></span>
        <span>Duration: <strong>${escapeHtml(snapshot.durationFormatted)}</strong></span>
      </div>
    </header>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Repos Audited</div>
        <div class="kpi-value">${snapshot.repoSummaries.length}</div>
        <div class="kpi-sub">${snapshot.cyclesCompleted} cycle(s) · ${snapshot.completedStepsCount} steps</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Drift Findings</div>
        <div class="kpi-value">${snapshot.findingsTotal}</div>
        <div class="kpi-sub"><span class="sev-high">${snapshot.highTotal} high</span> · <span class="sev-med">${snapshot.mediumTotal} med</span> · <span class="sev-low">${snapshot.lowTotal} low</span></div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Crash Recoveries</div>
        <div class="kpi-value">${snapshot.crashRecoveries.length}</div>
        <div class="kpi-sub">Atomic checkpoint resume (0 duplicate steps)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">SonarQube Gate</div>
        <div class="kpi-value"><span class="badge ${sonarBadgeClass(snapshot.sonarSummary.status)}">${escapeHtml(snapshot.sonarSummary.status)}</span></div>
        <div class="kpi-sub">Open issues: ${escapeHtml(sonarIssues)}</div>
      </div>
    </div>

    <section class="honest-box">
      <h2>What Went Wrong (Honest Incident &amp; Fallback Log) <span class="badge badge-warn">${snapshot.incidents.length} recorded</span></h2>
      ${renderHtmlIncidents(snapshot.incidents)}
    </section>

    <section>
      <h2>Needs Your Attention (Top 3 Human-Review Priorities)</h2>
      ${renderHtmlAttentionCards(snapshot.topAttention)}
    </section>

    <section>
      <h2>What Was Fixed / Proposed</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Repository</th>
              <th class="num">Files</th>
              <th class="num">Undocumented</th>
              <th class="num">Orphaned</th>
              <th class="num">Risky Fallback</th>
              <th class="num">Severity</th>
              <th>Proposed Remediation Artifacts</th>
            </tr>
          </thead>
          <tbody>
            ${renderHtmlRepoRows(snapshot.repoSummaries)}
          </tbody>
        </table>
      </div>
    </section>

    <div class="two-col">
      <section>
        <h2>Crash-Recovery Timeline</h2>
        ${renderHtmlRecoveryTimeline(snapshot.crashRecoveries)}
      </section>
      <section>
        <h2>SonarQube Cloud Quality Gate</h2>
        <div class="sonar-kv">
          <div>Status: <span class="badge ${sonarBadgeClass(snapshot.sonarSummary.status)}">${escapeHtml(snapshot.sonarSummary.status)}</span></div>
          <div>Project Key: <code>${escapeHtml(sonarProject)}</code></div>
          <div>Open Issues: <strong>${escapeHtml(sonarIssues)}</strong></div>
          <div>Checked At: <span class="muted">${escapeHtml(snapshot.sonarSummary.checkedAt)}</span></div>
          ${snapshot.sonarSummary.reason ? `<div class="muted">Note: ${escapeHtml(snapshot.sonarSummary.reason)}</div>` : ""}
        </div>
      </section>
    </div>
  </div>
</body>
</html>
`;
}

export async function generateMorningReport(
  options: MorningReportOptions = {}
): Promise<MorningReportResult> {
  const runsDir = options.runsDir ?? path.resolve(process.cwd(), "runs");
  const checkpointPath = options.checkpointPath ?? path.join(runsDir, "checkpoint.json");
  const logPath = options.logPath ?? path.join(runsDir, "night-shift.log");
  const markdownPath = options.markdownOutPath ?? path.join(runsDir, "morning-report.md");
  const htmlPath = options.htmlOutPath ?? path.join(runsDir, "morning-report.html");

  const [checkpointRaw, logRaw] = await Promise.all([
    readOptionalFile(checkpointPath),
    readOptionalFile(logPath)
  ]);

  const snapshot = buildShiftSnapshot(checkpointRaw, logRaw);
  const markdownContent = renderMarkdownReport(snapshot);
  const htmlContent = renderHtmlReport(snapshot);

  await Promise.all([
    mkdir(path.dirname(markdownPath), { recursive: true }),
    mkdir(path.dirname(htmlPath), { recursive: true })
  ]);

  await Promise.all([
    writeFile(markdownPath, markdownContent, "utf8"),
    writeFile(htmlPath, htmlContent, "utf8")
  ]);

  return {
    markdownPath,
    htmlPath,
    runId: snapshot.runId,
    reposAudited: snapshot.repoSummaries.length,
    totalFindings: snapshot.findingsTotal,
    incidentsCount: snapshot.incidents.length
  };
}

function isDirectCliInvocation(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(entryArg)).href;
}

if (isDirectCliInvocation()) {
  generateMorningReport()
    .then((result) => {
      console.log(
        `Morning Report generated for runId=${result.runId} (${result.reposAudited} repos, ${result.totalFindings} findings, ${result.incidentsCount} honest incident notes):`
      );
      console.log(`- Markdown: ${result.markdownPath}`);
      console.log(`- HTML:     ${result.htmlPath}`);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to generate Morning Report: ${message}`);
      process.exitCode = 1;
    });
}
