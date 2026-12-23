import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createProviderFromModel,
  defineCrew,
  echoModel,
  secretsCheck,
  type ModelProvider,
  type OmegaApp
} from "@future-agi/omega-core";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "@future-agi/omega-memory";
import { agent, createOmega, tool } from "@future-agi/omega-sdk";
import {
  getStepArtifact,
  isStepCompleted,
  makeStepKey,
  markStepCompleted,
  upsertAuditResult
} from "./checkpoint.js";
import { crossCheckRepository } from "./crosscheck.js";
import { scanRepository } from "./scanner.js";
import { checkSonarStatus, type SonarStatus } from "./sonar-check.js";
import { runTirionFixer, type TirionFixResult } from "./tirion-worker.js";
import type { CheckpointState, DriftFinding, RepoAuditResult, ScanResult } from "./types.js";

const DEFAULT_GOOGLE_MODEL = "google:gemini-2.5-flash";
const FALLBACK_MODEL_ID = "deterministic-fallback";

export interface CrewLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface AuditTarget {
  repoName: string;
  repoPath: string;
}

export interface OmegaCrewContext {
  app: OmegaApp;
  fallbackApp: OmegaApp;
  memoryStore: MemoryStore;
  primaryModelId: string;
  usingLiveGoogleModel: boolean;
}

interface GoogleBackendConfig {
  apiKey: string;
  modelSpec: string;
  source: "env" | "omega-connect";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function readStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function normalizeGoogleModelSpec(rawModel: string | undefined): string {
  if (!rawModel || rawModel.trim().length === 0) {
    return DEFAULT_GOOGLE_MODEL;
  }
  const trimmed = rawModel.trim();
  if (trimmed.includes(":")) {
    return trimmed;
  }
  return `google:${trimmed}`;
}

function extractGoogleEntryFromConnectJson(rawJson: unknown): { apiKey?: string; model?: string } {
  const root = asRecord(rawJson);
  if (!root) {
    return {};
  }

  const containers = [
    asRecord(root.backends),
    asRecord(root.providers),
    asRecord(root.connections),
    root
  ].filter((item): item is Record<string, unknown> => item !== null);

  for (const container of containers) {
    const candidate = asRecord(container.google) ?? asRecord(container.gemini);
    if (!candidate) {
      continue;
    }

    const nestedAuth = asRecord(candidate.auth) ?? asRecord(candidate.credentials);
    const apiKey =
      readStringField(candidate, ["apiKey", "api_key", "key", "token"]) ??
      (nestedAuth ? readStringField(nestedAuth, ["apiKey", "api_key", "key", "token"]) : undefined);
    const model = readStringField(candidate, ["model", "defaultModel", "default_model"]);

    if (apiKey) {
      return { apiKey, model };
    }
  }

  return {};
}

function resolveGoogleBackendConfig(): GoogleBackendConfig | null {
  const envKey = (process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "").trim();
  if (envKey.length > 0) {
    return {
      apiKey: envKey,
      modelSpec: normalizeGoogleModelSpec(process.env.OMEGA_GOOGLE_MODEL ?? process.env.OMEGA_MODEL),
      source: "env"
    };
  }

  const connectPath = path.join(os.homedir(), ".omega", "connect.json");
  try {
    const raw = readFileSync(connectPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const entry = extractGoogleEntryFromConnectJson(parsed);
    if (entry.apiKey) {
      return {
        apiKey: entry.apiKey,
        modelSpec: normalizeGoogleModelSpec(entry.model ?? process.env.OMEGA_GOOGLE_MODEL),
        source: "omega-connect"
      };
    }
  } catch {
    // ~/.omega/connect.json may be absent or denied under local confinement; fall back cleanly.
  }

  return null;
}

function createAuditMemoryStore(memoryPath: string, logger: CrewLogger): MemoryStore {
  try {
    return new FileMemoryStore(memoryPath, { encryption: false });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`FileMemoryStore unavailable (${message}); using InMemoryMemoryStore.`);
    return new InMemoryMemoryStore();
  }
}

function buildCrewAgents(modelId: string) {
  const noSecretsGuardrail = {
    id: "no-secrets",
    description: "Never reveal credentials, raw tokens, private keys, or hidden system data.",
    severity: "block" as const,
    check: secretsCheck({ action: "redact" })
  };

  const scanTool = tool({
    name: "scan_repository",
    description: "Scan source files in a repository directory for environment variable references.",
    inputSchema: { repoPath: "string" },
    annotations: { readOnly: true },
    execute: async ({ repoPath }) => {
      const scanResult = await scanRepository(String(repoPath));
      return {
        scannedFilesCount: scanResult.scannedFiles.length,
        referencesCount: scanResult.references.length,
        uniqueVars: Array.from(new Set(scanResult.references.map((ref) => ref.name))).sort((a, b) =>
          a.localeCompare(b)
        )
      };
    }
  });

  const crossCheckTool = tool({
    name: "crosscheck_repository",
    description: "Cross-check scanned references against .env.example, docker-compose, SAM template, and README.",
    inputSchema: { repoPath: "string" },
    annotations: { readOnly: true },
    execute: async ({ repoPath }) => {
      const scanResult = await scanRepository(String(repoPath));
      const findings = await crossCheckRepository(String(repoPath), scanResult);
      return {
        totalFindings: findings.length,
        high: findings.filter((item) => item.severity === "high").length,
        medium: findings.filter((item) => item.severity === "medium").length,
        low: findings.filter((item) => item.severity === "low").length
      };
    }
  });

  const sonarTool = tool({
    name: "check_sonar_status",
    description: "Query SonarQube Cloud quality gate and open issue count.",
    annotations: { readOnly: true },
    execute: async () => {
      const report = await checkSonarStatus();
      return {
        status: report.status,
        openIssues: report.openIssues ?? -1,
        checkedAt: report.checkedAt
      };
    }
  });

  const fixerTool = tool({
    name: "draft_remediation_plan",
    description: "Draft safe remediation artifacts under runs/fixes/<repoName>/.",
    inputSchema: { repoName: "string", findingsCount: "number" },
    annotations: { readOnly: true },
    execute: async ({ repoName, findingsCount }) => ({
      repoName: String(repoName),
      findingsCount: Number(findingsCount),
      artifactRoot: `runs/fixes/${String(repoName)}`
    })
  });

  const scannerAgent = agent({
    id: "scanner-agent",
    name: "Scanner Agent",
    model: modelId,
    instructions:
      "You are the Scanner Agent for env-drift-auditor. Summarize discovered environment variable references concisely in 1-2 sentences without ever emitting secret values.",
    tools: [scanTool],
    guardrails: [noSecretsGuardrail],
    memory: {
      enabled: true,
      scopes: ["agent", "workspace"],
      kinds: ["episodic", "semantic"],
      topK: 4
    }
  });

  const crossCheckAgent = agent({
    id: "crosscheck-agent",
    name: "Cross-Check Agent",
    model: modelId,
    instructions:
      "You are the Cross-Check Agent for env-drift-auditor. Prioritize undocumented, orphaned, and risky-fallback findings alongside SonarQube Cloud quality gate status in 1-2 sentences.",
    tools: [crossCheckTool, sonarTool],
    guardrails: [noSecretsGuardrail],
    memory: {
      enabled: true,
      scopes: ["agent", "workspace"],
      kinds: ["episodic", "semantic"],
      topK: 4
    }
  });

  const fixerReporterAgent = agent({
    id: "fixer-reporter-agent",
    name: "Fixer / Reporter Agent",
    model: modelId,
    instructions:
      "You are the Fixer / Reporter Agent for env-drift-auditor. Summarize remediation artifacts drafted under runs/fixes/<repoName>/ and overall shift health in 1-2 sentences.",
    tools: [fixerTool],
    guardrails: [noSecretsGuardrail],
    memory: {
      enabled: true,
      scopes: ["agent", "workspace"],
      kinds: ["episodic", "semantic"],
      topK: 4
    }
  });

  return [scannerAgent, crossCheckAgent, fixerReporterAgent];
}

export function createEnvDriftCrew(
  logger: CrewLogger,
  memoryPath: string = path.resolve(process.cwd(), "runs", "omega-memory.json")
): OmegaCrewContext {
  const memoryStore = createAuditMemoryStore(memoryPath, logger);
  const googleConfig = resolveGoogleBackendConfig();

  const providers: ModelProvider[] = [echoModel(FALLBACK_MODEL_ID)];
  let primaryModelId = FALLBACK_MODEL_ID;
  let usingLiveGoogleModel = false;

  if (googleConfig) {
    try {
      const googleProvider = createProviderFromModel(googleConfig.modelSpec, {
        apiKey: googleConfig.apiKey,
        timeoutMs: 25_000,
        retry: { maxRetries: 1 }
      });
      providers.push(googleProvider);
      primaryModelId = googleProvider.id;
      usingLiveGoogleModel = true;
      logger.info(
        `Omega crew configured with Google backend (${primaryModelId}, source=${googleConfig.source}).`
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `Unable to initialize Google model provider (${message}); using deterministic fallback model.`
      );
    }
  } else {
    logger.info(
      "Google backend key not detected in env or ~/.omega/connect.json; Omega crew running with deterministic fallback provider."
    );
  }

  const app = createOmega({
    providers,
    agents: buildCrewAgents(primaryModelId),
    memory: memoryStore,
    maxTurns: 2
  });

  const fallbackApp = createOmega({
    providers: [echoModel(FALLBACK_MODEL_ID)],
    agents: buildCrewAgents(FALLBACK_MODEL_ID),
    memory: memoryStore,
    maxTurns: 1
  });

  return {
    app,
    fallbackApp,
    memoryStore,
    primaryModelId,
    usingLiveGoogleModel
  };
}

async function runSingleAgentCrewTask(
  crewContext: OmegaCrewContext,
  agentId: "scanner-agent" | "crosscheck-agent" | "fixer-reporter-agent",
  taskId: string,
  description: string,
  expectedOutput: string,
  sessionId: string,
  deterministicSummary: string,
  logger: CrewLogger
): Promise<string> {
  const runOnApp = async (targetApp: OmegaApp): Promise<string> => {
    const crew = defineCrew({
      app: targetApp,
      tasks: [
        {
          id: taskId,
          agent: agentId,
          description,
          expectedOutput
        }
      ]
    });

    const result = await crew.kickoff(
      {},
      {
        sessionId,
        workspaceId: "env-drift-auditor",
        userId: "night-shift-runner"
      }
    );
    return typeof result.output === "string" ? result.output : JSON.stringify(result.output);
  };

  if (!crewContext.usingLiveGoogleModel) {
    await runOnApp(crewContext.fallbackApp);
    return deterministicSummary;
  }

  try {
    const llmReply = await runOnApp(crewContext.app);
    return llmReply.trim().length > 0 ? llmReply.trim() : deterministicSummary;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `${agentId} LLM call failed (${message}); falling back to deterministic summary so shift continues.`
    );
    await runOnApp(crewContext.fallbackApp);
    return deterministicSummary;
  }
}

function summarizeFindings(findings: DriftFinding[]): string {
  const high = findings.filter((item) => item.severity === "high").length;
  const medium = findings.filter((item) => item.severity === "medium").length;
  const low = findings.filter((item) => item.severity === "low").length;
  const undocumented = findings.filter((item) => item.type === "undocumented").length;
  const orphaned = findings.filter((item) => item.type === "orphaned").length;
  const risky = findings.filter((item) => item.type === "risky-fallback").length;
  return `total=${findings.length} (high=${high}, medium=${medium}, low=${low}; undocumented=${undocumented}, orphaned=${orphaned}, risky-fallback=${risky})`;
}

async function recordAuditMemory(
  memoryStore: MemoryStore,
  cycle: number,
  result: RepoAuditResult,
  logger: CrewLogger
): Promise<void> {
  try {
    await memoryStore.put({
      scope: "workspace",
      kind: "episodic",
      workspaceId: "env-drift-auditor",
      agentId: "fixer-reporter-agent",
      content: `Cycle ${cycle} audit of ${result.repoName}: ${summarizeFindings(result.findings)}, sonar=${result.sonarStatus}, fixApplied=${result.fixApplied}.`,
      tags: ["env-drift", result.repoName, `cycle-${cycle}`],
      importance: result.findings.some((item) => item.severity === "high") ? 0.9 : 0.6,
      metadata: {
        cycle,
        repoName: result.repoName,
        findingsCount: result.findings.length,
        sonarStatus: result.sonarStatus,
        fixApplied: result.fixApplied
      }
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Failed to write audit record to Omega memory store: ${message}`);
  }
}

export interface RunRepoPipelineOptions {
  crewContext: OmegaCrewContext;
  checkpoint: CheckpointState;
  checkpointPath: string;
  cycle: number;
  target: AuditTarget;
  logger: CrewLogger;
  beforeNextStep?: () => Promise<void>;
  tirionTimeoutMs?: number;
}

async function executeScanStep(
  options: RunRepoPipelineOptions
): Promise<{ scanResult: ScanResult; skipped: boolean }> {
  const { crewContext, checkpoint, checkpointPath, cycle, target, logger } = options;
  const stepKey = makeStepKey(cycle, target.repoName, "scan");
  const artifact = getStepArtifact(checkpoint, cycle, target.repoName);

  if (isStepCompleted(checkpoint, stepKey) && artifact.scanResult) {
    logger.info(
      `SKIP [completed in checkpoint] ${stepKey} (${artifact.scanResult.scannedFiles.length} files, ${artifact.scanResult.references.length} refs)`
    );
    return { scanResult: artifact.scanResult, skipped: true };
  }

  logger.info(`HANDOFF -> [Scanner Agent] starting ${stepKey} on ${target.repoPath}`);
  const scanResult = await scanRepository(target.repoPath);
  const uniqueVars = Array.from(new Set(scanResult.references.map((ref) => ref.name))).sort((a, b) =>
    a.localeCompare(b)
  );
  const deterministicSummary = `Scanned ${scanResult.scannedFiles.length} files in ${target.repoName}, discovered ${scanResult.references.length} env references across ${uniqueVars.length} unique keys.`;

  const agentNote = await runSingleAgentCrewTask(
    crewContext,
    "scanner-agent",
    `scan-${target.repoName}`,
    `Summarize this deterministic scan output for ${target.repoName} without calling tools or printing secrets: ${deterministicSummary} Keys: ${uniqueVars.join(", ")}.`,
    "One concise summary sentence.",
    `${checkpoint.runId}-cycle-${cycle}`,
    deterministicSummary,
    logger
  );

  artifact.scanResult = scanResult;
  markStepCompleted(checkpoint, stepKey, checkpointPath);
  logger.info(`CHECKPOINT SAVED: ${stepKey} | Scanner Agent: ${agentNote}`);
  return { scanResult, skipped: false };
}

async function executeCrossCheckStep(
  options: RunRepoPipelineOptions,
  scanResult: ScanResult
): Promise<{ findings: DriftFinding[]; sonarReport: SonarStatus; skipped: boolean }> {
  const { crewContext, checkpoint, checkpointPath, cycle, target, logger } = options;
  const stepKey = makeStepKey(cycle, target.repoName, "crosscheck");
  const artifact = getStepArtifact(checkpoint, cycle, target.repoName);

  if (isStepCompleted(checkpoint, stepKey) && artifact.findings && artifact.sonarReport) {
    logger.info(
      `SKIP [completed in checkpoint] ${stepKey} (${summarizeFindings(artifact.findings)}, sonar=${artifact.sonarReport.status})`
    );
    return {
      findings: artifact.findings,
      sonarReport: artifact.sonarReport,
      skipped: true
    };
  }

  logger.info(`HANDOFF -> [Cross-Check Agent] starting ${stepKey} for ${target.repoName}`);
  const [findings, sonarReport] = await Promise.all([
    crossCheckRepository(target.repoPath, scanResult),
    checkSonarStatus({ logger: (msg) => logger.info(msg) })
  ]);

  const deterministicSummary = `Cross-check for ${target.repoName}: ${summarizeFindings(findings)}; SonarQube Cloud=${sonarReport.status} (openIssues=${String(sonarReport.openIssues ?? "n/a")}).`;
  const agentNote = await runSingleAgentCrewTask(
    crewContext,
    "crosscheck-agent",
    `crosscheck-${target.repoName}`,
    `Prioritize these env-drift findings for ${target.repoName} in 1-2 sentences without calling tools or printing secrets: ${deterministicSummary}`,
    "Concise prioritization summary.",
    `${checkpoint.runId}-cycle-${cycle}`,
    deterministicSummary,
    logger
  );

  artifact.findings = findings;
  artifact.sonarReport = sonarReport;
  markStepCompleted(checkpoint, stepKey, checkpointPath);
  logger.info(`CHECKPOINT SAVED: ${stepKey} | Cross-Check Agent: ${agentNote}`);

  return { findings, sonarReport, skipped: false };
}

async function executeFixStep(
  options: RunRepoPipelineOptions,
  scanResult: ScanResult,
  findings: DriftFinding[],
  sonarReport: SonarStatus
): Promise<{ auditResult: RepoAuditResult; skipped: boolean }> {
  const { crewContext, checkpoint, checkpointPath, cycle, target, logger, tirionTimeoutMs } = options;
  const stepKey = makeStepKey(cycle, target.repoName, "fix");

  if (isStepCompleted(checkpoint, stepKey)) {
    const existing = [...checkpoint.results]
      .reverse()
      .find((entry) => entry.repoName === target.repoName);
    if (existing) {
      logger.info(`SKIP [completed in checkpoint] ${stepKey} (fixApplied=${existing.fixApplied})`);
      return { auditResult: existing, skipped: true };
    }
  }

  logger.info(`HANDOFF -> [Fixer / Reporter Agent] starting ${stepKey} for ${target.repoName}`);
  const fixResult: TirionFixResult = await runTirionFixer({
    repoName: target.repoName,
    repoPath: target.repoPath,
    findings,
    timeoutMs: tirionTimeoutMs,
    logger: (msg) => logger.info(msg)
  });

  const deterministicSummary = `Reporter verdict for ${target.repoName}: ${summarizeFindings(findings)}, sonar=${sonarReport.status}, fixerMode=${fixResult.mode}, fixApplied=${fixResult.applied}.`;
  const agentSummary = await runSingleAgentCrewTask(
    crewContext,
    "fixer-reporter-agent",
    `fix-report-${target.repoName}`,
    `Produce a 1-2 sentence audit report for ${target.repoName} without calling tools or printing secrets: ${deterministicSummary}`,
    "Concise audit completion summary.",
    `${checkpoint.runId}-cycle-${cycle}`,
    deterministicSummary,
    logger
  );

  const auditResult: RepoAuditResult = {
    repoName: target.repoName,
    scannedFiles: scanResult.scannedFiles,
    findings,
    sonarStatus: sonarReport.status,
    sonarReport,
    fixApplied: fixResult.applied,
    fixArtifacts: fixResult.applied
      ? [
          path.relative(process.cwd(), fixResult.proposedEnvPath),
          path.relative(process.cwd(), fixResult.remediationPatchPath)
        ]
      : [],
    agentSummary,
    timestamp: new Date().toISOString()
  };

  upsertAuditResult(checkpoint, auditResult, checkpointPath);
  markStepCompleted(checkpoint, stepKey, checkpointPath);
  await recordAuditMemory(crewContext.memoryStore, cycle, auditResult, logger);
  logger.info(`CHECKPOINT SAVED: ${stepKey} | Fixer / Reporter Agent: ${agentSummary}`);

  return { auditResult, skipped: false };
}

export async function runRepoAuditPipeline(
  options: RunRepoPipelineOptions
): Promise<RepoAuditResult> {
  const scanOutcome = await executeScanStep(options);
  if (!scanOutcome.skipped && options.beforeNextStep) {
    await options.beforeNextStep();
  }

  const crossCheckOutcome = await executeCrossCheckStep(options, scanOutcome.scanResult);
  if (!crossCheckOutcome.skipped && options.beforeNextStep) {
    await options.beforeNextStep();
  }

  const fixOutcome = await executeFixStep(
    options,
    scanOutcome.scanResult,
    crossCheckOutcome.findings,
    crossCheckOutcome.sonarReport
  );
  if (!fixOutcome.skipped && options.beforeNextStep) {
    await options.beforeNextStep();
  }

  return fixOutcome.auditResult;
}
