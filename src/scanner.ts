import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { EnvPatternKind, EnvReference, ScanResult } from "./types.js";

const IGNORED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "runs"]);

const JS_TS_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts"
]);

const PYTHON_EXTENSIONS = new Set([".py"]);
const YAML_EXTENSIONS = new Set([".yml", ".yaml"]);

export const SENSITIVE_VAR_PATTERN =
  /KEY|SECRET|TOKEN|PASS|PWD|AUTH|CREDENTIAL|PRIVATE|CERT|JWT|SIGNING|SALT|HASH|DSN|DATABASE_URL|WEBHOOK|API_KEY|API_SECRET|API_TOKEN/i;

const SAFE_FALLBACK_VALUES = new Set([
  "development",
  "dev",
  "local",
  "test",
  "info",
  "debug",
  "warn",
  "error",
  "true",
  "false",
  "us-east-1",
  "us-west-2",
  "eu-west-1",
  "3000",
  "4000",
  "5000",
  "8000",
  "8080",
  "0",
  "1",
  "4",
  "10"
]);

const RISKY_VALUE_PATTERN =
  /secret|admin|password|passwd|changeme|default|token|apikey|api_key|private|localhost|127\.0\.0\.1|postgres:\/\/|mysql:\/\/|mongodb:\/\/|redis:\/\//i;

type FileLanguage = "js-ts" | "python" | "yaml-docker" | null;

function classifyFile(fileName: string): FileLanguage {
  const baseName = path.basename(fileName);
  if (baseName === "Dockerfile" || baseName.startsWith("Dockerfile.")) {
    return "yaml-docker";
  }

  const ext = path.extname(fileName).toLowerCase();
  if (JS_TS_EXTENSIONS.has(ext)) {
    return "js-ts";
  }
  if (PYTHON_EXTENSIONS.has(ext)) {
    return "python";
  }
  if (YAML_EXTENSIONS.has(ext)) {
    return "yaml-docker";
  }
  return null;
}

function isCommentLine(trimmedLine: string, language: Exclude<FileLanguage, null>): boolean {
  if (trimmedLine.length === 0) {
    return true;
  }
  if (language === "js-ts") {
    return trimmedLine.startsWith("//") || trimmedLine.startsWith("/*") || trimmedLine.startsWith("*");
  }
  return trimmedLine.startsWith("#");
}

function parseJsFallback(remainder: string): { hasFallback: boolean; fallbackValue?: string } {
  const match = /^\s*(?:\|\||\?\?)\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`|(\d+|true|false))/.exec(
    remainder
  );
  if (!match) {
    return { hasFallback: false };
  }
  const value = match[1] ?? match[2] ?? match[3] ?? match[4] ?? "";
  return { hasFallback: true, fallbackValue: value };
}

function extractJsTsMatches(
  line: string,
  relativeFile: string,
  lineNumber: number,
  regex: RegExp,
  pattern: EnvPatternKind
): EnvReference[] {
  const refs: EnvReference[] = [];
  for (const match of line.matchAll(regex)) {
    const varName = match[1];
    const matchIndex = match.index ?? 0;
    const matchEnd = matchIndex + match[0].length;
    const fallback = parseJsFallback(line.slice(matchEnd));
    refs.push({
      name: varName,
      file: relativeFile,
      line: lineNumber,
      pattern,
      hasFallback: fallback.hasFallback,
      ...(fallback.fallbackValue !== undefined ? { fallbackValue: fallback.fallbackValue } : {})
    });
  }
  return refs;
}

function extractJsTsLine(line: string, relativeFile: string, lineNumber: number): EnvReference[] {
  return [
    ...extractJsTsMatches(
      line,
      relativeFile,
      lineNumber,
      /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g,
      "process.env.dot"
    ),
    ...extractJsTsMatches(
      line,
      relativeFile,
      lineNumber,
      /\bprocess\.env\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g,
      "process.env.bracket"
    ),
    ...extractJsTsMatches(
      line,
      relativeFile,
      lineNumber,
      /\bimport\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g,
      "import.meta.env"
    )
  ];
}

function extractPythonCallMatches(
  line: string,
  relativeFile: string,
  lineNumber: number,
  regex: RegExp,
  pattern: EnvPatternKind
): EnvReference[] {
  const refs: EnvReference[] = [];
  for (const match of line.matchAll(regex)) {
    const varName = match[1];
    const rawFallback = match[2] ?? match[3] ?? match[4];
    const hasFallback = rawFallback !== undefined;
    refs.push({
      name: varName,
      file: relativeFile,
      line: lineNumber,
      pattern,
      hasFallback,
      ...(hasFallback ? { fallbackValue: rawFallback } : {})
    });
  }
  return refs;
}

function extractPythonLine(line: string, relativeFile: string, lineNumber: number): EnvReference[] {
  const getenvRegex =
    /\bos\.getenv\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*(?:,\s*(?:default\s*=\s*)?(?:'([^']*)'|"([^"]*)"|(\d+|True|False)))?\s*\)/g;
  const environGetRegex =
    /\bos\.environ\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*(?:,\s*(?:default\s*=\s*)?(?:'([^']*)'|"([^"]*)"|(\d+|True|False)))?\s*\)/g;
  const environBracketRegex = /\bos\.environ\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g;

  const refs: EnvReference[] = [
    ...extractPythonCallMatches(line, relativeFile, lineNumber, getenvRegex, "os.getenv"),
    ...extractPythonCallMatches(line, relativeFile, lineNumber, environGetRegex, "os.environ.get")
  ];

  for (const match of line.matchAll(environBracketRegex)) {
    const varName = match[1];
    const matchIndex = match.index ?? 0;
    const matchEnd = matchIndex + match[0].length;
    const orFallback = /^\s+or\s+(?:'([^']*)'|"([^"]*)"|(\d+|True|False))/.exec(
      line.slice(matchEnd)
    );
    const fallbackValue = orFallback
      ? (orFallback[1] ?? orFallback[2] ?? orFallback[3] ?? "")
      : undefined;
    refs.push({
      name: varName,
      file: relativeFile,
      line: lineNumber,
      pattern: "os.environ.bracket",
      hasFallback: fallbackValue !== undefined,
      ...(fallbackValue !== undefined ? { fallbackValue } : {})
    });
  }

  return refs;
}

function extractYamlDockerLine(
  line: string,
  relativeFile: string,
  lineNumber: number
): EnvReference[] {
  const refs: EnvReference[] = [];
  const interpolationRegex = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)([^}]*))?\}/g;
  for (const match of line.matchAll(interpolationRegex)) {
    const varName = match[1];
    const operator = match[2];
    const rawFallback = match[3];
    const hasFallback = operator !== undefined && rawFallback !== undefined;
    refs.push({
      name: varName,
      file: relativeFile,
      line: lineNumber,
      pattern: "yaml-interpolation",
      hasFallback,
      ...(hasFallback ? { fallbackValue: rawFallback } : {})
    });
  }
  return refs;
}

function extractReferencesFromContent(
  content: string,
  relativeFile: string,
  language: Exclude<FileLanguage, null>
): EnvReference[] {
  const lines = content.split(/\r?\n/);
  const references: EnvReference[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (isCommentLine(trimmed, language)) {
      continue;
    }

    const lineNumber = index + 1;
    if (language === "js-ts") {
      references.push(...extractJsTsLine(line, relativeFile, lineNumber));
    } else if (language === "python") {
      references.push(...extractPythonLine(line, relativeFile, lineNumber));
    } else {
      references.push(...extractYamlDockerLine(line, relativeFile, lineNumber));
    }
  }

  return references;
}

async function collectTargetFiles(currentDir: string): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRECTORIES.has(entry.name)) {
        const subFiles = await collectTargetFiles(path.join(currentDir, entry.name));
        files.push(...subFiles);
      }
      continue;
    }

    if (entry.isFile() && classifyFile(entry.name) !== null) {
      files.push(path.join(currentDir, entry.name));
    }
  }

  return files;
}

export function isRiskyFallback(reference: EnvReference): boolean {
  if (!reference.hasFallback) {
    return false;
  }

  const fallback = (reference.fallbackValue ?? "").trim();
  if (fallback.length === 0) {
    return false;
  }

  if (SENSITIVE_VAR_PATTERN.test(reference.name)) {
    return true;
  }

  if (RISKY_VALUE_PATTERN.test(fallback)) {
    return true;
  }

  return !SAFE_FALLBACK_VALUES.has(fallback.toLowerCase());
}

export function detectRiskyFallbacks(references: EnvReference[]): EnvReference[] {
  return references.filter(isRiskyFallback);
}

export async function scanRepository(targetDir: string): Promise<ScanResult> {
  const resolvedRoot = path.resolve(targetDir);
  const absoluteFiles = await collectTargetFiles(resolvedRoot);
  const scannedFiles: string[] = [];
  const references: EnvReference[] = [];

  for (const filePath of absoluteFiles) {
    const language = classifyFile(filePath);
    if (language === null) {
      continue;
    }
    const relativeFile = path.relative(resolvedRoot, filePath).split(path.sep).join("/");
    scannedFiles.push(relativeFile);
    const content = await readFile(filePath, "utf8");
    references.push(...extractReferencesFromContent(content, relativeFile, language));
  }

  return {
    rootDir: resolvedRoot,
    scannedFiles,
    references
  };
}
