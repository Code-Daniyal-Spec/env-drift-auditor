# Remediation Plan: env-drift-auditor

Generated at: 2026-12-23T13:57:53.205Z
Mode: deterministic-fallback

> Headless Tirion fallback note: tirion hit rate limit: tirion: session sess_f00a388f6fc5adf8
tirion: failed after 1s · no tool calls · gemini-4-hydrogen · 4,264 input and 1 output tokens · $0.000609 · session sess_f00a388f6fc5adf8
error: provider request failed: Google rejected request (RESOURC

## Summary

- Risky fallback defaults: 9
- Undocumented variables: 30
- Orphaned template keys: 10

## 1. Remove Hardcoded Risky Fallbacks

- **DB_PASS** (high): Hardcoded fallback default detected at fixtures/python-api/db.py:6 via os.getenv (redacted length 8).
  - Action: Remove the hardcoded default literal and fail fast if `DB_PASS` is unset.
- **INTERNAL_API_TOKEN** (high): Hardcoded fallback default detected at fixtures/aws-sam-service/src/handler.ts:9 via process.env.dot (redacted length 15).
  - Action: Remove the hardcoded default literal and fail fast if `INTERNAL_API_TOKEN` is unset.
- **JWT_SECRET** (high): Hardcoded fallback default detected at fixtures/python-api/app.py:6 via os.getenv (redacted length 14).
  - Action: Remove the hardcoded default literal and fail fast if `JWT_SECRET` is unset.
- **TAX_PROVIDER_KEY** (high): Hardcoded fallback default detected at fixtures/aws-sam-service/src/billing.py:6 via os.getenv (redacted length 12).
  - Action: Remove the hardcoded default literal and fail fast if `TAX_PROVIDER_KEY` is unset.
- **VITE_METRICS_TOKEN** (high): Hardcoded fallback default detected at fixtures/node-worker/src/index.ts:13 via import.meta.env (redacted length 17).
  - Action: Remove the hardcoded default literal and fail fast if `VITE_METRICS_TOKEN` is unset.
- **WORKER_API_KEY** (high): Hardcoded fallback default detected at fixtures/node-worker/src/index.ts:11 via process.env.bracket (redacted length 17).
  - Action: Remove the hardcoded default literal and fail fast if `WORKER_API_KEY` is unset.
- **REDIS_HOST** (medium): Hardcoded fallback default detected at fixtures/python-api/app.py:8 via os.environ.get (redacted length 9).
  - Action: Remove the hardcoded default literal and fail fast if `REDIS_HOST` is unset.
- **REDIS_HOST** (medium): Hardcoded fallback default detected at fixtures/python-api/docker-compose.yml:9 via yaml-interpolation (redacted length 9).
  - Action: Remove the hardcoded default literal and fail fast if `REDIS_HOST` is unset.
- **TIRION_BIN** (medium): Hardcoded fallback default detected at src/tirion-worker.ts:330 via process.env.dot (redacted length 6).
  - Action: Remove the hardcoded default literal and fail fast if `TIRION_BIN` is unset.

## 2. Document Missing Environment Variables

- **AUDIT_SIGNING_KEY** (high): Referenced at fixtures/aws-sam-service/src/handler.ts:10, but missing from .env.example and documentation.
- **BILLING_QUEUE_URL** (high): Referenced at fixtures/aws-sam-service/src/billing.py:5, but missing from .env.example and documentation.
- **bracket** (high): Referenced at src/scanner.ts:133, src/types.ts:3, but missing from .env.example and documentation.
- **DATABASE_URL** (high): Referenced at fixtures/python-api/db.py:5, fixtures/python-api/docker-compose.yml:8, but missing from .env.example and documentation.
- **DB_PASS** (high): Referenced at fixtures/python-api/db.py:6, but missing from .env.example and documentation.
- **dot** (high): Referenced at src/scanner.ts:126, src/types.ts:2, but missing from .env.example and documentation.
- **GEMINI_API_KEY** (high): Referenced at src/crew.ts:116, but missing from .env.example and documentation.
- **GOOGLE_API_KEY** (high): Referenced at src/crew.ts:116, but missing from .env.example and documentation.
- **INTERNAL_API_TOKEN** (high): Referenced at fixtures/aws-sam-service/src/handler.ts:9, fixtures/aws-sam-service/template.yaml:21, but missing from .env.example and documentation.
- **JWT_SECRET** (high): Referenced at fixtures/python-api/app.py:6, but missing from .env.example and documentation.
- **OMEGA_ALLOW_SCAFFOLD_TOOLS** (high): Referenced at scripts/check-scaffold.ts:18, but missing from .env.example and documentation.
- **OMEGA_GOOGLE_MODEL** (high): Referenced at src/crew.ts:120, src/crew.ts:133, but missing from .env.example and documentation.
- **QUEUE_BROKER_URL** (high): Referenced at fixtures/node-worker/docker-compose.yml:5, fixtures/node-worker/src/index.ts:10, but missing from .env.example and documentation.
- **SLACK_ALERT_WEBHOOK** (high): Referenced at fixtures/node-worker/src/index.ts:14, but missing from .env.example and documentation.
- **SONAR_PROJECT_KEY** (high): Referenced at src/sonar-check.ts:96, but missing from .env.example and documentation.
- **SONAR_TOKEN** (high): Referenced at src/sonar-check.ts:102, but missing from .env.example and documentation.
- **STRIPE_WEBHOOK_SECRET** (high): Referenced at fixtures/python-api/app.py:7, but missing from .env.example and documentation.
- **TAX_PROVIDER_KEY** (high): Referenced at fixtures/aws-sam-service/src/billing.py:6, but missing from .env.example and documentation.
- **VITE_METRICS_TOKEN** (high): Referenced at fixtures/node-worker/src/index.ts:13, but missing from .env.example and documentation.
- **WORKER_API_KEY** (high): Referenced at fixtures/node-worker/src/index.ts:11, but missing from .env.example and documentation.
- **AWS_REGION** (medium): Referenced at fixtures/node-worker/docker-compose.yml:7, fixtures/node-worker/src/queue.ts:2, but missing from .env.example and documentation.
- **DB_POOL_SIZE** (medium): Referenced at fixtures/python-api/db.py:7, fixtures/python-api/docker-compose.yml:10, but missing from .env.example and documentation.
- **DEPLOY_STAGE** (medium): Referenced at fixtures/aws-sam-service/template.yaml:12, but missing from .env.example and documentation.
- **EVENT_BUS_NAME** (medium): Referenced at fixtures/aws-sam-service/src/handler.ts:8, but missing from .env.example and documentation.
- **LOG_LEVEL** (medium): Referenced at fixtures/node-worker/docker-compose.yml:8, fixtures/node-worker/src/queue.ts:3, but missing from .env.example and documentation.
- **ORDERS_TABLE** (medium): Referenced at fixtures/aws-sam-service/src/handler.ts:7, but missing from .env.example and documentation.
- **PORT** (medium): Referenced at fixtures/python-api/app.py:5, fixtures/python-api/docker-compose.yml:7, but missing from .env.example and documentation.
- **REDIS_HOST** (medium): Referenced at fixtures/python-api/app.py:8, fixtures/python-api/docker-compose.yml:9, but missing from .env.example and documentation.
- **TIRION_BIN** (medium): Referenced at src/tirion-worker.ts:330, but missing from .env.example and documentation.
- **WORKER_CONCURRENCY** (medium): Referenced at fixtures/node-worker/docker-compose.yml:6, fixtures/node-worker/src/index.ts:12, but missing from .env.example and documentation.
  - Action: Merge the generated `.env.example.proposed` stub into `.env.example` with empty secret placeholders.

## 3. Prune Orphaned `.env.example` Keys

- **OMEGA_MODEL_API_KEY** (medium): Declared in .env.example, but never referenced in scanned source or YAML files.
- **OMEGA_MODEL_BASE_URL** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **OMEGA_TOOL_TERMINAL_EXEC_APPROVAL** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **OMEGA_TOOL_TERMINAL_EXEC_SOURCE** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **OMEGA_TOOL_TERMINAL_LIST_APPROVAL** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **OMEGA_TOOL_TERMINAL_LIST_SOURCE** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **OMEGA_TOOL_TERMINAL_READ_APPROVAL** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **OMEGA_TOOL_TERMINAL_READ_SOURCE** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **OMEGA_TOOL_TERMINAL_WRITE_APPROVAL** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
- **OMEGA_TOOL_TERMINAL_WRITE_SOURCE** (low): Declared in .env.example, but never referenced in scanned source or YAML files.
  - Action: Confirm no external scripts consume these keys, then delete the commented-out entries.
