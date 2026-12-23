export type EnvPatternKind =
  | "process.env.dot"
  | "process.env.bracket"
  | "import.meta.env"
  | "os.getenv"
  | "os.environ.bracket"
  | "os.environ.get"
  | "yaml-interpolation";

export interface EnvReference {
  name: string;
  file: string;
  line: number;
  pattern: EnvPatternKind;
  hasFallback: boolean;
  fallbackValue?: string;
}

export type DriftSeverity = "high" | "medium" | "low";

export type DriftFindingType = "undocumented" | "orphaned" | "risky-fallback";

export interface DriftFinding {
  severity: DriftSeverity;
  type: DriftFindingType;
  varName: string;
  details: string;
}

export type SonarGateStatus = "OK" | "WARN" | "ERROR" | "UNAVAILABLE";

export interface SonarStatusReport {
  status: SonarGateStatus;
  openIssues: number | null;
  projectKey: string | null;
  checkedAt: string;
  reason?: string;
}

export type SonarStatus = "passed" | "failed" | "skipped" | "pending" | SonarGateStatus;

export interface RepoAuditResult {
  repoName: string;
  scannedFiles: string[];
  findings: DriftFinding[];
  sonarStatus: SonarStatus;
  sonarReport?: SonarStatusReport;
  fixApplied: boolean;
  fixArtifacts?: string[];
  agentSummary?: string;
  timestamp: string;
}

export interface CrashRecoveryRecord {
  detectedAt: string;
  resumedFrom: string;
}

export interface StepArtifactEntry {
  scanResult?: ScanResult;
  findings?: DriftFinding[];
  sonarReport?: SonarStatusReport;
}

export interface CheckpointState {
  runId: string;
  startedAt: string;
  lastUpdatedAt: string;
  status?: "running" | "completed";
  completedSteps: string[];
  currentCycle: number;
  crashRecoveries: CrashRecoveryRecord[];
  results: RepoAuditResult[];
  stepArtifacts?: Record<string, StepArtifactEntry>;
}

export interface ScanResult {
  rootDir: string;
  scannedFiles: string[];
  references: EnvReference[];
}
