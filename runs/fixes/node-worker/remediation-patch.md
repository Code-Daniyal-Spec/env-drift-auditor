# Remediation Plan: node-worker

Generated at: 2026-12-23T07:06:03.620Z
Mode: deterministic-fallback

> Headless Tirion fallback note: Failed to spawn tirion: spawn tirion ENOENT

## Summary

- Risky fallback defaults: 2
- Undocumented variables: 3
- Orphaned template keys: 3

## 1. Remove Hardcoded Risky Fallbacks

- **VITE_METRICS_TOKEN** (high): Hardcoded fallback default detected at src/index.ts:13 via import.meta.env (redacted length 17).
  - Action: Remove the hardcoded default literal and fail fast if `VITE_METRICS_TOKEN` is unset.
- **WORKER_API_KEY** (high): Hardcoded fallback default detected at src/index.ts:11 via process.env.bracket (redacted length 17).
  - Action: Remove the hardcoded default literal and fail fast if `WORKER_API_KEY` is unset.

## 2. Document Missing Environment Variables

- **SLACK_ALERT_WEBHOOK** (high): Referenced at src/index.ts:14, but missing from .env.example and documentation.
- **VITE_METRICS_TOKEN** (high): Referenced at src/index.ts:13, but missing from .env.example and documentation.
- **WORKER_API_KEY** (high): Referenced at src/index.ts:11, but missing from .env.example and documentation.
  - Action: Merge the generated `.env.example.proposed` stub into `.env.example` with empty secret placeholders.

## 3. Prune Orphaned `.env.example` Keys

- **OLD_SIGNING_TOKEN** (medium): Declared in .env.example, but never referenced in scanned source or YAML files.
- **LEGACY_BATCH_SIZE** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **LEGACY_SQS_ENDPOINT** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
  - Action: Confirm no external scripts consume these keys, then delete the commented-out entries.
