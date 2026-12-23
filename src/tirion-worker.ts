import { spawn } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseDotEnvExample } from "./crosscheck.js";
import type { DriftFinding } from "./types.js";

const DEFAULT_TIRION_TIMEOUT_MS = 45_000;
const MAX_CAPTURE_BYTES = 16_384;
const RATE_LIMIT_PATTERN = /rate[\s_-]?limit|too many requests|quota|429/i;

export interface TirionWorkerOptions {
  repoName: string;
  repoPath: string;
  findings: DriftFinding[];
  outputRoot?: string;
  timeoutMs?: number;
  tirionCommand?: string;
  logger?: (message: string) => void;
}

export interface TirionFixResult {
  repoName: string;
  mode: "tirion" | "deterministic-fallback" | "skipped";
  applied: boolean;
  outputDir: string;
  proposedEnvPath: string;
  remediationPatchPath: string;
  durationMs: number;
  error?: string;
}

interface SpawnOutcome {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  errorMessage?: string;
}

function sanitizeSegment(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : "repository";
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readOptionalUtf8(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function appendBounded(current: string, chunk: Buffer): string {
  if (current.length >= MAX_CAPTURE_BYTES) {
    return current;
  }
  const text = chunk.toString("utf8");
  const remaining = MAX_CAPTURE_BYTES - current.length;
  return current + text.slice(0, remaining);
}

function buildTargetedFixPrompt(
  repoName: string,
  findings: DriftFinding[],
  proposedEnvPath: string,
  remediationPatchPath: string
): string {
  const summaryLines = findings.map(
    (finding) => `- [${finding.severity.toUpperCase()}] (${finding.type}) ${finding.varName}: ${finding.details}`
  );

  return [
    `Draft safe remediation artifacts for repository "${repoName}" without modifying tracked source code.`,
    `Write ONLY these two files:`,
    `1. "${proposedEnvPath}": clean .env.example stub adding undocumented keys (empty values, never real secrets) and commenting out orphaned keys.`,
    `2. "${remediationPatchPath}": concise markdown remediation guide addressing risky fallback defaults and drift findings.`,
    `Findings:`,
    ...summaryLines
  ].join("\n");
}

function spawnHeadlessTirion(
  command: string,
  prompt: string,
  cwd: string,
  timeoutMs: number
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let killGraceTimer: NodeJS.Timeout | undefined;

    const finish = (outcome: SpawnOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      if (killGraceTimer) {
        clearTimeout(killGraceTimer);
      }
      resolve(outcome);
    };

    const child = spawn(command, ["--prompt", prompt], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killGraceTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 2_000);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk);
    });

    child.on("error", (error: Error) => {
      finish({
        ok: false,
        exitCode: null,
        timedOut,
        stdout,
        stderr,
        errorMessage: `Failed to spawn ${command}: ${error.message}`
      });
    });

    child.on("close", (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (timedOut) {
        finish({
          ok: false,
          exitCode,
          timedOut: true,
          stdout,
          stderr,
          errorMessage: `${command} timed out after ${timeoutMs}ms`
        });
        return;
      }

      const combinedOutput = `${stderr}\n${stdout}`.trim();
      if (RATE_LIMIT_PATTERN.test(combinedOutput)) {
        finish({
          ok: false,
          exitCode,
          timedOut: false,
          stdout,
          stderr,
          errorMessage: `${command} hit rate limit: ${combinedOutput.slice(0, 240)}`
        });
        return;
      }

      if (exitCode !== 0) {
        const detail = combinedOutput.length > 0 ? combinedOutput.slice(0, 240) : `signal=${String(signal)}`;
        finish({
          ok: false,
          exitCode,
          timedOut: false,
          stdout,
          stderr,
          errorMessage: `${command} exited with code ${String(exitCode)} (${detail})`
        });
        return;
      }

      finish({
        ok: true,
        exitCode: 0,
        timedOut: false,
        stdout,
        stderr
      });
    });
  });
}

function buildProposedEnvExampleContent(
  existingContent: string | null,
  findings: DriftFinding[]
): string {
  const orphanedSet = new Set(
    findings.filter((item) => item.type === "orphaned").map((item) => item.varName)
  );
  const undocumentedNames = Array.from(
    new Set(findings.filter((item) => item.type === "undocumented").map((item) => item.varName))
  ).sort((a, b) => a.localeCompare(b));

  const outputLines: string[] = [
    "# Proposed .env.example generated by env-drift-auditor",
    "# Review before replacing the repository's tracked .env.example.",
    ""
  ];

  const existingVars = existingContent ? parseDotEnvExample(existingContent) : new Set<string>();
  if (existingContent) {
    for (const rawLine of existingContent.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      const keyMatch = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(trimmed);
      if (keyMatch && orphanedSet.has(keyMatch[1])) {
        outputLines.push(`# ORPHANED (verify removal): ${rawLine}`);
      } else {
        outputLines.push(rawLine);
      }
    }
  }

  const missingToAppend = undocumentedNames.filter((name) => !existingVars.has(name));
  if (missingToAppend.length > 0) {
    if (outputLines[outputLines.length - 1] !== "") {
      outputLines.push("");
    }
    outputLines.push("# Added undocumented environment variables (populate via secret manager)");
    for (const varName of missingToAppend) {
      outputLines.push(`${varName}=`);
    }
  }

  return `${outputLines.join("\n").trimEnd()}\n`;
}

function buildRemediationPatchMarkdown(
  repoName: string,
  findings: DriftFinding[],
  fallbackReason?: string
): string {
  const riskyFallbacks = findings.filter((item) => item.type === "risky-fallback");
  const undocumented = findings.filter((item) => item.type === "undocumented");
  const orphaned = findings.filter((item) => item.type === "orphaned");

  const lines: string[] = [
    `# Remediation Plan: ${repoName}`,
    "",
    `Generated at: ${new Date().toISOString()}`,
    `Mode: ${fallbackReason ? "deterministic-fallback" : "tirion"}`,
    ""
  ];

  if (fallbackReason) {
    lines.push(`> Headless Tirion fallback note: ${fallbackReason}`, "");
  }

  lines.push("## Summary", "");
  lines.push(`- Risky fallback defaults: ${riskyFallbacks.length}`);
  lines.push(`- Undocumented variables: ${undocumented.length}`);
  lines.push(`- Orphaned template keys: ${orphaned.length}`);
  lines.push("");

  if (riskyFallbacks.length > 0) {
    lines.push("## 1. Remove Hardcoded Risky Fallbacks", "");
    for (const finding of riskyFallbacks) {
      lines.push(`- **${finding.varName}** (${finding.severity}): ${finding.details}`);
      lines.push(`  - Action: Remove the hardcoded default literal and fail fast if \`${finding.varName}\` is unset.`);
    }
    lines.push("");
  }

  if (undocumented.length > 0) {
    lines.push("## 2. Document Missing Environment Variables", "");
    for (const finding of undocumented) {
      lines.push(`- **${finding.varName}** (${finding.severity}): ${finding.details}`);
    }
    lines.push("  - Action: Merge the generated `.env.example.proposed` stub into `.env.example` with empty secret placeholders.");
    lines.push("");
  }

  if (orphaned.length > 0) {
    lines.push("## 3. Prune Orphaned `.env.example` Keys", "");
    for (const finding of orphaned) {
      lines.push(`- **${finding.varName}** (${finding.severity}): ${finding.details}`);
    }
    lines.push("  - Action: Confirm no external scripts consume these keys, then delete the commented-out entries.");
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export async function runTirionFixer(options: TirionWorkerOptions): Promise<TirionFixResult> {
  const startedAt = Date.now();
  const outputRoot = options.outputRoot ?? path.resolve(process.cwd(), "runs", "fixes");
  const outputDir = path.join(outputRoot, sanitizeSegment(options.repoName));
  const proposedEnvPath = path.join(outputDir, ".env.example.proposed");
  const remediationPatchPath = path.join(outputDir, "remediation-patch.md");

  const actionableFindings = options.findings.filter(
    (finding) => finding.severity === "high" || finding.severity === "medium"
  );

  if (actionableFindings.length === 0) {
    options.logger?.(`Tirion worker skipped for ${options.repoName}: no high/medium drift findings.`);
    return {
      repoName: options.repoName,
      mode: "skipped",
      applied: false,
      outputDir,
      proposedEnvPath,
      remediationPatchPath,
      durationMs: Date.now() - startedAt
    };
  }

  await mkdir(outputDir, { recursive: true });

  const command = options.tirionCommand ?? process.env.TIRION_BIN ?? "tirion";
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIRION_TIMEOUT_MS;
  const prompt = buildTargetedFixPrompt(
    options.repoName,
    options.findings,
    proposedEnvPath,
    remediationPatchPath
  );

  options.logger?.(
    `Invoking headless Tirion worker (${command}) for ${options.repoName} (${actionableFindings.length} high/medium findings, timeout ${timeoutMs}ms)`
  );

  const outcome = await spawnHeadlessTirion(command, prompt, options.repoPath, timeoutMs);
  const tirionProducedFiles =
    outcome.ok && (await fileExists(proposedEnvPath)) && (await fileExists(remediationPatchPath));

  if (tirionProducedFiles) {
    options.logger?.(
      `Headless Tirion drafted remediation artifacts for ${options.repoName} in ${outputDir}`
    );
    return {
      repoName: options.repoName,
      mode: "tirion",
      applied: true,
      outputDir,
      proposedEnvPath,
      remediationPatchPath,
      durationMs: Date.now() - startedAt
    };
  }

  const fallbackReason =
    outcome.errorMessage ??
    "Headless tirion exited cleanly but did not emit both .env.example.proposed and remediation-patch.md";

  options.logger?.(
    `Headless Tirion unavailable for ${options.repoName}: ${fallbackReason}. Falling back to deterministic remediation stub.`
  );

  const existingEnvExample = await readOptionalUtf8(path.join(options.repoPath, ".env.example"));
  const proposedContent = buildProposedEnvExampleContent(existingEnvExample, options.findings);
  const remediationMarkdown = buildRemediationPatchMarkdown(
    options.repoName,
    options.findings,
    fallbackReason
  );

  await Promise.all([
    writeFile(proposedEnvPath, proposedContent, "utf8"),
    writeFile(remediationPatchPath, remediationMarkdown, "utf8")
  ]);

  options.logger?.(
    `Deterministic fallback artifacts written for ${options.repoName}: ${proposedEnvPath} & ${remediationPatchPath}`
  );

  return {
    repoName: options.repoName,
    mode: "deterministic-fallback",
    applied: true,
    outputDir,
    proposedEnvPath,
    remediationPatchPath,
    durationMs: Date.now() - startedAt,
    error: fallbackReason
  };
}
