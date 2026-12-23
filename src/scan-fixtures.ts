import { readdir } from "node:fs/promises";
import path from "node:path";
import { crossCheckRepository } from "./crosscheck.js";
import { scanRepository } from "./scanner.js";
import type { RepoAuditResult } from "./types.js";

async function listFixtureRepos(fixturesDir: string): Promise<string[]> {
  const entries = await readdir(fixturesDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

export async function auditDirectory(repoPath: string, repoName: string): Promise<RepoAuditResult> {
  const scanResult = await scanRepository(repoPath);
  const findings = await crossCheckRepository(repoPath, scanResult);

  return {
    repoName,
    scannedFiles: scanResult.scannedFiles,
    findings,
    sonarStatus: "skipped",
    fixApplied: false,
    timestamp: new Date().toISOString()
  };
}

async function main(): Promise<void> {
  const fixturesDir = path.resolve(process.cwd(), "fixtures");
  const repoNames = await listFixtureRepos(fixturesDir);
  const results: RepoAuditResult[] = [];

  for (const repoName of repoNames) {
    const repoPath = path.join(fixturesDir, repoName);
    results.push(await auditDirectory(repoPath, repoName));
  }

  const summary = {
    auditedRepos: results.length,
    totalFindings: results.reduce((sum, repo) => sum + repo.findings.length, 0),
    results
  };

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
