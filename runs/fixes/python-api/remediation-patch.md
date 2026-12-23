# Remediation Plan: python-api

Generated at: 2026-12-23T13:57:50.441Z
Mode: deterministic-fallback

> Headless Tirion fallback note: tirion hit rate limit: tirion: session sess_60d7bb9d8d948913
tirion: failed after 2s · no tool calls · gemini-4-hydrogen · 2,399 input and 1 output tokens · $0.000600 · session sess_60d7bb9d8d948913
error: provider request failed: Google rejected request (RESOURC

## Summary

- Risky fallback defaults: 4
- Undocumented variables: 3
- Orphaned template keys: 3

## 1. Remove Hardcoded Risky Fallbacks

- **DB_PASS** (high): Hardcoded fallback default detected at db.py:6 via os.getenv (redacted length 8).
  - Action: Remove the hardcoded default literal and fail fast if `DB_PASS` is unset.
- **JWT_SECRET** (high): Hardcoded fallback default detected at app.py:6 via os.getenv (redacted length 14).
  - Action: Remove the hardcoded default literal and fail fast if `JWT_SECRET` is unset.
- **REDIS_HOST** (medium): Hardcoded fallback default detected at app.py:8 via os.environ.get (redacted length 9).
  - Action: Remove the hardcoded default literal and fail fast if `REDIS_HOST` is unset.
- **REDIS_HOST** (medium): Hardcoded fallback default detected at docker-compose.yml:9 via yaml-interpolation (redacted length 9).
  - Action: Remove the hardcoded default literal and fail fast if `REDIS_HOST` is unset.

## 2. Document Missing Environment Variables

- **DB_PASS** (high): Referenced at db.py:6, but missing from .env.example and documentation.
- **JWT_SECRET** (high): Referenced at app.py:6, but missing from .env.example and documentation.
- **STRIPE_WEBHOOK_SECRET** (high): Referenced at app.py:7, but missing from .env.example and documentation.
  - Action: Merge the generated `.env.example.proposed` stub into `.env.example` with empty secret placeholders.

## 3. Prune Orphaned `.env.example` Keys

- **OLD_WEBHOOK_SECRET** (medium): Declared in .env.example, but never referenced in scanned source or YAML files.
- **DEPRECATED_CACHE_TTL** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **LEGACY_REDIS_URL** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
  - Action: Confirm no external scripts consume these keys, then delete the commented-out entries.
