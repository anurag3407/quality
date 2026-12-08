# Cloudflare Free Tier + Neon + GitHub Actions Deployment

Deploy the full multi-tenant Open Code Review platform (`platform/`) for **$0/month with zero VPS** by splitting the architecture across free tiers:

- **Cloudflare Workers + Static Assets (Free):** Web dashboard (`platform/web` static export), API & webhooks (`platform/cloudflare`), Hyperdrive pooling, Queues (`thread_reply` & `feedback_sync`), Workers AI (`@cf/baai/bge-large-en-v1.5`), and ephemeral LLM proxy.
- **Neon Postgres (Free):** Postgres 16 + `pgvector` (0.5 GB free).
- **GitHub Actions (Free):** Ephemeral 7 GB RAM runners executing the Go `quality` binary, `git`, SAST, and AST/SCIP indexing via `.github/workflows/cloudflare-runner.yml`.

## 1. Create Free Infrastructure

1. **Neon Postgres:** Create a free Neon project and copy its pooled/direct `DATABASE_URL`.
2. **Cloudflare Queue & Hyperdrive:**
   ```bash
   cd platform
   npx wrangler queues create quality-jobs
   npx wrangler hyperdrive create quality-pg --connection-string="<NEON_DATABASE_URL>"
   ```
   Put the returned Hyperdrive ID in `platform/cloudflare/wrangler.jsonc` under `hyperdrive[0].id`.
3. **Initialize Schema on Neon:**
   ```bash
   DATABASE_URL="<NEON_DATABASE_URL>" npm run build --workspace=shared --workspace=cloudflare
   DATABASE_URL="<NEON_DATABASE_URL>" npm run db:migrate --workspace=cloudflare
   ```

## 2. Configure Secrets & Vars

Update `vars` in `platform/cloudflare/wrangler.jsonc` (`WEB_BASE_URL`, `GITHUB_APP_SLUG`, `GITHUB_RUNNER_REPO`, `OCR_LLM_*`), then set secrets:

```bash
cd platform/cloudflare
npx wrangler secret put GITHUB_APP_ID
npx wrangler secret put GITHUB_APP_PRIVATE_KEY
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler secret put GITHUB_OAUTH_CLIENT_ID
npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
npx wrangler secret put GITHUB_RUNNER_TOKEN     # PAT with actions:write on GITHUB_RUNNER_REPO
npx wrangler secret put QUALITY_MASTER_KEY      # 32-byte hex: openssl rand -hex 32
npx wrangler secret put SESSION_SECRET
npx wrangler secret put INTERNAL_SERVICE_TOKEN
npx wrangler secret put OCR_LLM_TOKEN           # Optional fallback free LLM key (e.g. Gemini)
```

In your **runner repository** (`GITHUB_RUNNER_REPO`, private recommended), add Actions secrets for repository indexing:
- `DATABASE_URL` (Neon direct connection string)
- `QUALITY_MASTER_KEY` (only needed if indexing non-GitHub VCS repos with encrypted tokens)

## 3. Build & Deploy

```bash
cd platform
npm run build --workspace=shared --workspace=api --workspace=worker --workspace=cloudflare
NEXT_OUTPUT_MODE=export npm run build --workspace=web
npm run deploy --workspace=cloudflare
```
