import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CheckpointState, RepoAuditResult, StepArtifactEntry } from "./types.js";

export type AuditStepStage = "scan" | "crosscheck" | "fix";

export interface CheckpointLoadOptions {
  checkpointPath?: string;
  reset?: boolean;
}

export interface CheckpointLoadResult {
  state: CheckpointState;
  checkpointPath: string;
  recovered: boolean;
  resumedFrom: string | null;
}

export function defaultCheckpointPath(): string {
  return path.resolve(process.cwd(), "runs", "checkpoint.json");
}

export function makeRepoCycleKey(cycle: number, repoName: string): string {
  return `cycle-${cycle}:${repoName}`;
}

export function makeStepKey(cycle: number, repoName: string, stage: AuditStepStage): string {
  return `${makeRepoCycleKey(cycle, repoName)}:${stage}`;
}

export function createFreshCheckpoint(): CheckpointState {
  const now = new Date().toISOString();
  const suffix = crypto.randomBytes(4).toString("hex");
  return {
    runId: `shift-${now.replace(/[:.]/g, "-")}-${suffix}`,
    startedAt: now,
    lastUpdatedAt: now,
    status: "running",
    completedSteps: [],
    currentCycle: 1,
    crashRecoveries: [],
    results: [],
    stepArtifacts: {}
  };
}

export function saveCheckpointAtomic(
  state: CheckpointState,
  checkpointPath: string = defaultCheckpointPath()
): void {
  const dir = path.dirname(checkpointPath);
  mkdirSync(dir, { recursive: true });

  state.lastUpdatedAt = new Date().toISOString();
  const tmpPath = `${checkpointPath}.tmp`;
  const serialized = `${JSON.stringify(state, null, 2)}\n`;

  writeFileSync(tmpPath, serialized, "utf8");
  renameSync(tmpPath, checkpointPath);
}

export function resetCheckpoint(checkpointPath: string = defaultCheckpointPath()): void {
  rmSync(checkpointPath, { force: true });
  rmSync(`${checkpointPath}.tmp`, { force: true });
}

function parseCheckpointFile(filePath: string): CheckpointState | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<CheckpointState>;
    if (
      typeof parsed.runId !== "string" ||
      typeof parsed.startedAt !== "string" ||
      !Array.isArray(parsed.completedSteps) ||
      typeof parsed.currentCycle !== "number"
    ) {
      return null;
    }

    return {
      runId: parsed.runId,
      startedAt: parsed.startedAt,
      lastUpdatedAt: typeof parsed.lastUpdatedAt === "string" ? parsed.lastUpdatedAt : parsed.startedAt,
      status: parsed.status === "completed" ? "completed" : "running",
      completedSteps: parsed.completedSteps.filter((step): step is string => typeof step === "string"),
      currentCycle: parsed.currentCycle,
      crashRecoveries: Array.isArray(parsed.crashRecoveries) ? parsed.crashRecoveries : [],
      results: Array.isArray(parsed.results) ? parsed.results : [],
      stepArtifacts:
        parsed.stepArtifacts && typeof parsed.stepArtifacts === "object"
          ? parsed.stepArtifacts
          : {}
    };
  } catch {
    return null;
  }
}

export function loadOrInitializeCheckpoint(
  options: CheckpointLoadOptions = {}
): CheckpointLoadResult {
  const checkpointPath = options.checkpointPath ?? defaultCheckpointPath();

  if (options.reset) {
    resetCheckpoint(checkpointPath);
    const fresh = createFreshCheckpoint();
    saveCheckpointAtomic(fresh, checkpointPath);
    return {
      state: fresh,
      checkpointPath,
      recovered: false,
      resumedFrom: null
    };
  }

  if (existsSync(checkpointPath)) {
    const existing = parseCheckpointFile(checkpointPath);
    if (existing && existing.status !== "completed") {
      const resumedFrom =
        existing.completedSteps.length > 0
          ? existing.completedSteps[existing.completedSteps.length - 1]
          : "run-start";

      existing.crashRecoveries.push({
        detectedAt: new Date().toISOString(),
        resumedFrom
      });
      saveCheckpointAtomic(existing, checkpointPath);

      return {
        state: existing,
        checkpointPath,
        recovered: true,
        resumedFrom
      };
    }
  }

  const fresh = createFreshCheckpoint();
  saveCheckpointAtomic(fresh, checkpointPath);
  return {
    state: fresh,
    checkpointPath,
    recovered: false,
    resumedFrom: null
  };
}

export function isStepCompleted(state: CheckpointState, stepKey: string): boolean {
  return state.completedSteps.includes(stepKey);
}

export function getStepArtifact(
  state: CheckpointState,
  cycle: number,
  repoName: string
): StepArtifactEntry {
  const key = makeRepoCycleKey(cycle, repoName);
  state.stepArtifacts ??= {};
  state.stepArtifacts[key] ??= {};
  return state.stepArtifacts[key];
}

export function markStepCompleted(
  state: CheckpointState,
  stepKey: string,
  checkpointPath: string = defaultCheckpointPath()
): void {
  if (!state.completedSteps.includes(stepKey)) {
    state.completedSteps.push(stepKey);
  }
  saveCheckpointAtomic(state, checkpointPath);
}

export function upsertAuditResult(
  state: CheckpointState,
  result: RepoAuditResult,
  checkpointPath: string = defaultCheckpointPath()
): void {
  const existingIndex = state.results.findIndex(
    (entry) => entry.repoName === result.repoName && entry.timestamp === result.timestamp
  );
  if (existingIndex >= 0) {
    state.results[existingIndex] = result;
  } else {
    state.results.push(result);
  }
  saveCheckpointAtomic(state, checkpointPath);
}

export function markShiftCompleted(
  state: CheckpointState,
  checkpointPath: string = defaultCheckpointPath()
): void {
  state.status = "completed";
  saveCheckpointAtomic(state, checkpointPath);
}
