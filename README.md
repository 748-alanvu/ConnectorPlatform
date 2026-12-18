# Connector Platform V2.0

Independent **Modular Monolith Integration Middleware** (REST API `/v1` + Webhook Ingress + Async Queue Worker + 9-Screen Connector Console + Independent Demo CRM) engineered for **Oracle Cloud Always Free VM (1 OCPU / 1 GB RAM)**, **Supabase PostgreSQL/Queue**, and **Vercel**.

## Source of Truth & Documentation
- Technical Specification: [`docs/connector_platform_technical_specification_v2_0.md`](docs/connector_platform_technical_specification_v2_0.md)
- Provider Dossiers:
  - [`docs/provider-dossiers/zalo-oa.md`](docs/provider-dossiers/zalo-oa.md)
  - [`docs/provider-dossiers/facebook.md`](docs/provider-dossiers/facebook.md)
  - [`docs/provider-dossiers/tiktok.md`](docs/provider-dossiers/tiktok.md)
- Hardening & Acceptance Reports:
  - [`docs/runbooks/phase8-hardening-report.md`](docs/runbooks/phase8-hardening-report.md)
  - [`docs/runbooks/poc-v2-acceptance-report.md`](docs/runbooks/poc-v2-acceptance-report.md)

## Monorepo Architecture
- **Oracle VM Runtime Processes (1 OCPU / 1 GB RAM, Zero Next.js on VM):**
  - `connector-server`: `apps/api` mounting `apps/webhook-gateway` in 1 Fastify process (`--max-old-space-size=300`, port `3000`, 1 MB body limit, 10s inbound timeout, bounded in-memory per-tenant rate limiter).
  - `connector-worker`: `apps/worker` (`concurrency = 1`, `--max-old-space-size=256`, graceful `SIGTERM`, `pgmq` / transactional `queue_jobs` fallback).
- **Vercel Frontend Applications (Independent Deployments):**
  - `apps/dashboard`: Next.js 15 Connector Console (9 Developer/Ops screens under `/admin/*`, strictly isolated to `SysAdmin` per `DEC-012`).
  - `apps/demo-crm`: Independent Next.js 15 Demo CRM Consumer (HMAC-SHA256 webhook receiver, outbound reply via `/v1/messages`, and human-confirmed `MANUAL_CAPTURE` Quick Capture Form per `OQ-13`).
- **Shared Logical Packages:** `packages/{contracts,canonical-events,connector-core,database,queue,auth,credentials,observability,simulator}`
- **Provider Adapters:** `connectors/{zalo-oa,facebook,tiktok}` (governed by `CapabilityGuard` & 5-state capability matrix).
- **Infrastructure & Migrations:** `infrastructure/migrations/` (6 reversible `up`/`down` SQL pairs, `22/22` `FORCE RLS` tables + `connector_app` `NOBYPASSRLS`) and `infrastructure/deployment/` (`Caddyfile`, systemd units, logrotate, 2 GB swap setup, resource check script).

## Quick Start & Verification
1. Copy `.env.example` to `.env` and fill Supabase dev `DATABASE_URL` + `MASTER_ENCRYPTION_KEY` (never commit `.env`):
   ```bash
   cp .env.example .env
   ```
2. Install, typecheck, and build all 17 workspace packages/apps:
   ```bash
   pnpm install
   pnpm typecheck
   pnpm build
   ```
3. Run database migrations & full automated test suites (`83/83` tests):
   ```bash
   pnpm migrate:up
   pnpm test:unit          # 13 files / 45 tests
   pnpm test:integration   # 10 files / 29 tests (includes SCN-01..SCN-12, 10k stress, crash recovery, migrations up/down/up)
   pnpm test:security      # 3 files / 9 tests (22/22 FORCE RLS, NOBYPASSRLS, SysAdmin isolation, per-tenant rate limit)
   ```
4. Run services locally:
   ```bash
   # Terminal 1: connector-server (API + Webhook Gateway on :3000)
   pnpm start:server

   # Terminal 2: connector-worker (Async queue consumer, concurrency=1)
   pnpm start:worker

   # Terminal 3: Connector Console (:3001) & Demo CRM (:3002)
   pnpm --filter @connector-platform/dashboard dev
   pnpm --filter @connector-platform/demo-crm dev
   ```
5. Run Provider Simulator CLI:
   ```bash
   pnpm simulate -- --provider zalo --count 10 --dry-run
   ```

## CI/CD & Production Deployment
- **CI (`.github/workflows/ci.yml`):** Runs `typecheck`, `build`, `test:unit`, `test:integration`, and `test:security` on GitHub Actions runners (NEVER builds on Oracle VM).
- **Oracle VM Deploy (`.github/workflows/deploy-oracle-vm.yml`):** Builds only backend/worker packages (explicitly excludes Next.js apps), ships prebuilt `release.tar.gz` over SSH, runs filtered `pnpm install --prod`, restarts systemd units, and verifies `/healthz`.
- **Vercel:** Deploy `apps/dashboard` and `apps/demo-crm` as two separate Vercel projects with their respective root directories and environment variables from `.env.example`.
