import { readFile } from "node:fs/promises";
import path from "node:path";
import { isRiskyFallback, SENSITIVE_VAR_PATTERN } from "./scanner.js";
import type { DriftFinding, DriftSeverity, EnvReference, ScanResult } from "./types.js";

export interface ParsedEnvSources {
  hasEnvExample: boolean;
  envExampleVars: Set<string>;
  composeVars: Set<string>;
  samVars: Set<string>;
  readmeVars: Set<string>;
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export function parseDotEnvExample(content: string): Set<string> {
  const vars = new Set<string>();
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(withoutExport);
    if (match) {
      vars.add(match[1]);
    }
  }

  return vars;
}

function leadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") {
    count += 1;
  }
  return count;
}

function extractYamlBlockEnvVars(content: string, blockHeader: RegExp): Set<string> {
  const vars = new Set<string>();
  const lines = content.split(/\r?\n/);
  let blockIndent: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    const indent = leadingSpaces(line);
    if (blockIndent !== null) {
      const isListAtSameIndent = indent === blockIndent && trimmed.startsWith("- ");
      if (indent <= blockIndent && !isListAtSameIndent) {
        blockIndent = null;
      } else {
        const listMatch = /^-\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*=.*)?$/.exec(trimmed);
        if (listMatch) {
          vars.add(listMatch[1]);
          continue;
        }
        const mapMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(trimmed);
        if (mapMatch) {
          vars.add(mapMatch[1]);
          continue;
        }
      }
    }

    if (blockHeader.test(trimmed)) {
      blockIndent = indent;
    }
  }

  return vars;
}

export function parseDockerCompose(content: string): Set<string> {
  return extractYamlBlockEnvVars(content, /^environment\s*:/);
}

export function parseSamTemplate(content: string): Set<string> {
  return extractYamlBlockEnvVars(content, /^Variables\s*:/);
}

export function parseReadmeEnvVars(content: string): Set<string> {
  const vars = new Set<string>();
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    for (const match of line.matchAll(/`([A-Z][A-Z0-9]*_[A-Z0-9_]+)`/g)) {
      vars.add(match[1]);
    }
    for (const match of line.matchAll(/\b([A-Z][A-Z0-9_]{1,})=/g)) {
      vars.add(match[1]);
    }
    const tableMatch = /^\|\s*`?([A-Z][A-Z0-9_]{1,})`?\s*\|/.exec(line.trim());
    if (tableMatch && tableMatch[1] !== "VARIABLE" && tableMatch[1] !== "NAME") {
      vars.add(tableMatch[1]);
    }
  }

  return vars;
}

export async function parseEnvSources(targetDir: string): Promise<ParsedEnvSources> {
  const resolvedRoot = path.resolve(targetDir);

  const [envExampleContent, composeYml, composeYaml, templateYaml, templateYml, readmeContent] =
    await Promise.all([
      readOptionalFile(path.join(resolvedRoot, ".env.example")),
      readOptionalFile(path.join(resolvedRoot, "docker-compose.yml")),
      readOptionalFile(path.join(resolvedRoot, "docker-compose.yaml")),
      readOptionalFile(path.join(resolvedRoot, "template.yaml")),
      readOptionalFile(path.join(resolvedRoot, "template.yml")),
      readOptionalFile(path.join(resolvedRoot, "README.md"))
    ]);

  const composeContent = composeYml ?? composeYaml;
  const templateContent = templateYaml ?? templateYml;

  return {
    hasEnvExample: envExampleContent !== null,
    envExampleVars: envExampleContent !== null ? parseDotEnvExample(envExampleContent) : new Set(),
    composeVars: composeContent !== null ? parseDockerCompose(composeContent) : new Set(),
    samVars: templateContent !== null ? parseSamTemplate(templateContent) : new Set(),
    readmeVars: readmeContent !== null ? parseReadmeEnvVars(readmeContent) : new Set()
  };
}

function groupReferencesByVar(references: EnvReference[]): Map<string, EnvReference[]> {
  const grouped = new Map<string, EnvReference[]>();
  for (const ref of references) {
    const existing = grouped.get(ref.name);
    if (existing) {
      existing.push(ref);
    } else {
      grouped.set(ref.name, [ref]);
    }
  }
  return grouped;
}

function formatReferenceLocations(refs: EnvReference[]): string {
  const uniqueLocations = Array.from(new Set(refs.map((ref) => `${ref.file}:${ref.line}`)));
  if (uniqueLocations.length <= 3) {
    return uniqueLocations.join(", ");
  }
  return `${uniqueLocations.slice(0, 3).join(", ")} (+${uniqueLocations.length - 3} more)`;
}

function classifyUndocumentedSeverity(
  varName: string,
  refs: EnvReference[],
  inSecondaryDocs: boolean
): DriftSeverity {
  if (inSecondaryDocs) {
    return "low";
  }
  const hasNoFallback = refs.some((ref) => !ref.hasFallback);
  if (SENSITIVE_VAR_PATTERN.test(varName) || hasNoFallback) {
    return "high";
  }
  return "medium";
}

function buildUndocumentedFindings(
  groupedRefs: Map<string, EnvReference[]>,
  sources: ParsedEnvSources
): DriftFinding[] {
  const findings: DriftFinding[] = [];
  const sortedNames = Array.from(groupedRefs.keys()).sort((a, b) => a.localeCompare(b));

  for (const varName of sortedNames) {
    if (sources.envExampleVars.has(varName)) {
      continue;
    }

    const refs = groupedRefs.get(varName) ?? [];
    const secondaryLocations: string[] = [];
    if (sources.readmeVars.has(varName)) {
      secondaryLocations.push("README.md");
    }
    if (sources.composeVars.has(varName)) {
      secondaryLocations.push("docker-compose.yml");
    }
    if (sources.samVars.has(varName)) {
      secondaryLocations.push("template.yaml");
    }

    const inSecondaryDocs = secondaryLocations.length > 0;
    if (!sources.hasEnvExample && sources.readmeVars.has(varName)) {
      continue;
    }

    const severity = classifyUndocumentedSeverity(varName, refs, inSecondaryDocs);
    const usedAt = formatReferenceLocations(refs);
    const details = inSecondaryDocs
      ? `Referenced at ${usedAt} and listed in ${secondaryLocations.join(", ")}, but missing from .env.example.`
      : `Referenced at ${usedAt}, but missing from .env.example and documentation.`;

    findings.push({
      severity,
      type: "undocumented",
      varName,
      details
    });
  }

  return findings;
}

function buildOrphanedFindings(
  groupedRefs: Map<string, EnvReference[]>,
  sources: ParsedEnvSources
): DriftFinding[] {
  const findings: DriftFinding[] = [];
  const sortedExampleVars = Array.from(sources.envExampleVars).sort((a, b) => a.localeCompare(b));

  for (const varName of sortedExampleVars) {
    if (groupedRefs.has(varName)) {
      continue;
    }

    const severity: DriftSeverity = SENSITIVE_VAR_PATTERN.test(varName) ? "medium" : "low";
    findings.push({
      severity,
      type: "orphaned",
      varName,
      details: "Declared in .env.example, but never referenced in scanned source or YAML files."
    });
  }

  return findings;
}

function buildRiskyFallbackFindings(references: EnvReference[]): DriftFinding[] {
  const findings: DriftFinding[] = [];

  for (const ref of references) {
    if (!isRiskyFallback(ref)) {
      continue;
    }

    const severity: DriftSeverity = SENSITIVE_VAR_PATTERN.test(ref.name) ? "high" : "medium";
    const fallbackLength = (ref.fallbackValue ?? "").length;
    findings.push({
      severity,
      type: "risky-fallback",
      varName: ref.name,
      details: `Hardcoded fallback default detected at ${ref.file}:${ref.line} via ${ref.pattern} (redacted length ${fallbackLength}).`
    });
  }

  return findings;
}

const SEVERITY_ORDER: Record<DriftSeverity, number> = {
  high: 0,
  medium: 1,
  low: 2
};

export async function crossCheckRepository(
  targetDir: string,
  scanResult: ScanResult
): Promise<DriftFinding[]> {
  const sources = await parseEnvSources(targetDir);
  const groupedRefs = groupReferencesByVar(scanResult.references);

  const findings: DriftFinding[] = [
    ...buildRiskyFallbackFindings(scanResult.references),
    ...buildUndocumentedFindings(groupedRefs, sources),
    ...buildOrphanedFindings(groupedRefs, sources)
  ];

  findings.sort((a, b) => {
    const severityDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (severityDiff !== 0) {
      return severityDiff;
    }
    return a.varName.localeCompare(b.varName);
  });

  return findings;
}
