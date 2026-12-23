import { appendFileSync, mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  defaultCheckpointPath,
  loadOrInitializeCheckpoint,
  markShiftCompleted,
  saveCheckpointAtomic
} from "./checkpoint.js";
import { createEnvDriftCrew, runRepoAuditPipeline, type AuditTarget, type CrewLogger } from "./crew.js";
import { generateMorningReport } from "./morning-report.js";

const DEFAULT_SHIFT_HOURS = 6;
const DEFAULT_CYCLE_INTERVAL_MINUTES = 12;
const DEMO_STEP_PAUSE_MS = 3_000;

interface CliOptions {
  hours: number;
  demo: boolean;
  reset: boolean;
  intervalMinutes: number;
}

function parsePositiveNumber(rawValue: string | undefined, fallback: number, flagName: string): number {
  if (rawValue === undefined) {
    return fallback;
  }
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid value for ${flagName}: "${rawValue}" (expected a positive number).`);
  }
  return parsed;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let hours = DEFAULT_SHIFT_HOURS;
  let demo = false;
  let reset = false;
  let intervalMinutes = DEFAULT_CYCLE_INTERVAL_MINUTES;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--demo") {
      demo = true;
    } else if (arg === "--reset") {
      reset = true;
    } else if (arg === "--hours") {
      hours = parsePositiveNumber(argv[i + 1], DEFAULT_SHIFT_HOURS, "--hours");
      i += 1;
    } else if (arg.startsWith("--hours=")) {
      hours = parsePositiveNumber(arg.slice("--hours=".length), DEFAULT_SHIFT_HOURS, "--hours");
    } else if (arg === "--interval-minutes") {
      intervalMinutes = parsePositiveNumber(
        argv[i + 1],
        DEFAULT_CYCLE_INTERVAL_MINUTES,
        "--interval-minutes"
      );
      i += 1;
    } else if (arg.startsWith("--interval-minutes=")) {
      intervalMinutes = parsePositiveNumber(
        arg.slice("--interval-minutes=".length),
        DEFAULT_CYCLE_INTERVAL_MINUTES,
        "--interval-minutes"
      );
    }
  }

  return { hours, demo, reset, intervalMinutes };
}

function createShiftLogger(logFilePath: string): CrewLogger {
  mkdirSync(path.dirname(logFilePath), { recursive: true });

  const writeLine = (level: "INFO" | "WARN", message: string): void => {
    const line = `[${new Date().toISOString()}] [${level}] ${message}`;
    appendFileSync(logFilePath, `${line}\n`, "utf8");
    console.log(line);
  };

  return {
    info: (message: string) => writeLine("INFO", message),
    warn: (message: string) => writeLine("WARN", message)
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function discoverAuditTargets(workspaceRoot: string): Promise<AuditTarget[]> {
  const targets: AuditTarget[] = [];
  const fixturesDir = path.join(workspaceRoot, "fixtures");

  try {
    const entries = await readdir(fixturesDir, { withFileTypes: true });
    const fixtureNames = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    for (const fixtureName of fixtureNames) {
      targets.push({
        repoName: fixtureName,
        repoPath: path.join(fixturesDir, fixtureName)
      });
    }
  } catch {
    // Proceed even if fixtures/ is absent.
  }

  targets.push({
    repoName: path.basename(workspaceRoot) || "env-drift-auditor",
    repoPath: workspaceRoot
  });

  return targets;
}

function registerSignalHandlers(logger: CrewLogger): void {
  const onSignal = (signal: NodeJS.Signals): void => {
    logger.warn(
      `INTERRUPT RECEIVED (${signal}): Exiting cleanly without finalizing shift so next start triggers CRASH RECOVERY.`
    );
    process.exit(130);
  };

  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));
}

async function refreshMorningReport(runsDir: string, logger: CrewLogger): Promise<void> {
  try {
    const report = await generateMorningReport({ runsDir });
    logger.info(
      `MORNING REPORT UPDATED: ${path.relative(process.cwd(), report.markdownPath)} & ${path.relative(process.cwd(), report.htmlPath)}`
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Morning Report refresh failed non-fatally: ${message}`);
  }
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const workspaceRoot = process.cwd();
  const runsDir = path.resolve(workspaceRoot, "runs");
  const logFilePath = path.join(runsDir, "night-shift.log");
  const checkpointPath = defaultCheckpointPath();
  const logger = createShiftLogger(logFilePath);

  registerSignalHandlers(logger);

  const loaded = loadOrInitializeCheckpoint({
    checkpointPath,
    reset: options.reset
  });
  const checkpoint = loaded.state;

  const modeLabel = options.demo
    ? `DEMO (single cycle, ${DEMO_STEP_PAUSE_MS / 1000}s pause between steps)`
    : `OVERNIGHT (${options.hours}h target, ${options.intervalMinutes}m cycle interval)`;

  logger.info("==================================================================");
  logger.info(`NIGHT SHIFT START | runId=${checkpoint.runId} | mode=${modeLabel}`);

  if (options.reset) {
    logger.info("CHECKPOINT RESET: Cleared previous checkpoint and started fresh shift.");
  }

  if (loaded.recovered) {
    const recoveryCount = checkpoint.crashRecoveries.length;
    logger.warn(
      `CRASH RECOVERY #${recoveryCount} DETECTED | runId=${checkpoint.runId} | resumedFrom=${String(loaded.resumedFrom)} | completedSteps=${checkpoint.completedSteps.length} (skipping all already-completed steps)`
    );
  }

  const targets = await discoverAuditTargets(workspaceRoot);
  logger.info(
    `Audit targets (${targets.length}): ${targets.map((item) => item.repoName).join(", ")}`
  );

  const crewContext = createEnvDriftCrew(logger, path.join(runsDir, "omega-memory.json"));
  const startedAtMs = Date.parse(checkpoint.startedAt);
  const deadlineMs = (Number.isFinite(startedAtMs) ? startedAtMs : Date.now()) + options.hours * 3_600_000;
  const cycleIntervalMs = options.intervalMinutes * 60_000;

  while (true) {
    const cycle = checkpoint.currentCycle;
    logger.info(`--- CYCLE ${cycle} START (targets=${targets.length}) ---`);

    for (const target of targets) {
      await runRepoAuditPipeline({
        crewContext,
        checkpoint,
        checkpointPath,
        cycle,
        target,
        logger,
        beforeNextStep: options.demo
          ? async () => {
              logger.info(`DEMO PAUSE: waiting ${DEMO_STEP_PAUSE_MS / 1000}s before next step...`);
              await sleep(DEMO_STEP_PAUSE_MS);
            }
          : undefined
      });
    }

    const totalFindingsInRun = checkpoint.results.reduce(
      (sum, entry) => sum + entry.findings.length,
      0
    );
    logger.info(
      `--- CYCLE ${cycle} COMPLETE | completedSteps=${checkpoint.completedSteps.length} | recordedAudits=${checkpoint.results.length} | cumulativeFindings=${totalFindingsInRun} ---`
    );
    await refreshMorningReport(runsDir, logger);

    if (options.demo) {
      break;
    }

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      break;
    }

    const waitMs = Math.min(cycleIntervalMs, remainingMs);
    checkpoint.currentCycle = cycle + 1;
    saveCheckpointAtomic(checkpoint, checkpointPath);
    logger.info(
      `PACING SLEEP: waiting ${Math.round(waitMs / 1000)}s before Cycle ${checkpoint.currentCycle} (${Math.round(remainingMs / 60_000)}m remaining in shift)...`
    );
    await sleep(waitMs);
  }

  markShiftCompleted(checkpoint, checkpointPath);
  await refreshMorningReport(runsDir, logger);
  logger.info(
    `NIGHT SHIFT COMPLETE | runId=${checkpoint.runId} | cycles=${checkpoint.currentCycle} | completedSteps=${checkpoint.completedSteps.length} | crashRecoveries=${checkpoint.crashRecoveries.length}`
  );
  logger.info("==================================================================");
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[${new Date().toISOString()}] [ERROR] Night shift fatal error: ${message}`);
  process.exitCode = 1;
});
