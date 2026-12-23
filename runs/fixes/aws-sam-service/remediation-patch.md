# Remediation Plan: aws-sam-service

Generated at: 2026-12-23T13:57:40.284Z
Mode: deterministic-fallback

> Headless Tirion fallback note: tirion hit rate limit: tirion: session sess_9140691049bf566d
tirion: failed after 2s · no tool calls · gemini-4-hydrogen · 2,361 input and 1 output tokens · $0.000591 · session sess_9140691049bf566d
error: provider request failed: Google rejected request (RESOURC

## Summary

- Risky fallback defaults: 2
- Undocumented variables: 3
- Orphaned template keys: 3

## 1. Remove Hardcoded Risky Fallbacks

- **INTERNAL_API_TOKEN** (high): Hardcoded fallback default detected at src/handler.ts:9 via process.env.dot (redacted length 15).
  - Action: Remove the hardcoded default literal and fail fast if `INTERNAL_API_TOKEN` is unset.
- **TAX_PROVIDER_KEY** (high): Hardcoded fallback default detected at src/billing.py:6 via os.getenv (redacted length 12).
  - Action: Remove the hardcoded default literal and fail fast if `TAX_PROVIDER_KEY` is unset.

## 2. Document Missing Environment Variables

- **AUDIT_SIGNING_KEY** (high): Referenced at src/handler.ts:10, but missing from .env.example and documentation.
- **TAX_PROVIDER_KEY** (high): Referenced at src/billing.py:6, but missing from .env.example and documentation.
- **INTERNAL_API_TOKEN** (low): Referenced at src/handler.ts:9, template.yaml:21 and listed in template.yaml, but missing from .env.example.
  - Action: Merge the generated `.env.example.proposed` stub into `.env.example` with empty secret placeholders.

## 3. Prune Orphaned `.env.example` Keys

- **LEGACY_STRIPE_KEY** (medium): Declared in .env.example, but never referenced in scanned source or YAML files.
- **DEPRECATED_INVOICE_BUCKET** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **OLD_SNS_TOPIC_ARN** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
  - Action: Confirm no external scripts consume these keys, then delete the commented-out entries.
