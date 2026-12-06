# Deploying `quality`

`quality` ships as a multi-tenant SaaS platform (`platform/`) backed by the enhanced Go CLI (`dist/quality`), PostgreSQL + `pgvector`, and Redis (`BullMQ`).

## Option A: Self-Hosted Docker Compose (Recommended for Teams & Local E2E)

### 1. Prerequisites
- Docker + Docker Compose v2
- A registered **GitHub App** with:
  - **Permissions**: Pull requests (`Read & write`), Contents (`Read`), Issues (`Read & write`), Metadata (`Read`)
  - **Subscribed events**: `installation`, `installation_repositories`, `pull_request`, `issue_comment`, `pull_request_review_comment`, `push`
  - **Webhook URL**: `https://<your-domain>/webhooks/github`
- (Optional) A GitHub OAuth App (or the GitHub App's OAuth credentials) for dashboard login.

### 2. Configure & Launch
```bash
cd platform
cp .env.example .env
# Edit .env with your GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET,
# QUALITY_MASTER_KEY (32-byte hex), SESSION_SECRET, and INTERNAL_SERVICE_TOKEN.

docker compose up --build -d
```

Verify services:
- Control Plane API: `curl http://localhost:8080/healthz`
- Graph Indexer: `curl http://localhost:8081/healthz`
- Dashboard Web UI: `http://localhost:3000`

### 3. Local End-to-End Verification (Without Docker)
Run the Go CLI and Node platform test suites directly:
```bash
make check && make quality && make test
cd platform && npm test
```

---

## Option B: Edge Webhook Proxy (Cloudflare Workers) + Oracle ARM / VPS Workers

For low-cost production hosting with a globally available webhook ingress:

1. **Provision a 4-OCPU / 24GB ARM64 VPS** (e.g. Oracle Cloud Always Free `VM.Standard.A1.Flex` or Hetzner `CAX21`).
   - Run `postgres` (`pgvector/pgvector:pg16`), `redis`, `api`, `indexer`, `worker`, and `web` via `docker compose up -d`.
   - Restrict port `8081` (indexer) to the private Docker/WireGuard network only; expose port `8080` behind TLS (Caddy / Cloudflare Tunnel) for the webhook proxy and dashboard API.
2. **Deploy a thin Cloudflare Worker** in front of `/webhooks/github`:
   - Terminates TLS at the Cloudflare edge, enforces rate limits, verifies `X-Hub-Signature-256` at the edge before forwarding to your origin (`https://api.yourdomain.com/webhooks/github`), and protects your VPS origin IP via Cloudflare Tunnel (`cloudflared`).
3. **Horizontal Scaling**:
   - Increase `worker` replicas (`docker compose up -d --scale worker=4`) to process concurrent PR reviews in isolated `/tmp/quality-jobs/<job_id>` workspaces with independent `OCR_HOME` directories.
   - Optionally install `semgrep` and `gitleaks` in the `worker` image so `runDeterministicSAST` enriches `--context-file` before every review.

---

## Security Checklist
- Never run untrusted repository scripts or hooks: `quality` workers always invoke `git -c core.hooksPath=/dev/null` and never execute `npm install` or build scripts inside PR clones.
- Store `QUALITY_MASTER_KEY` in a secret manager; tenant BYOK LLM keys are AES-256-GCM envelope-encrypted in PostgreSQL (`tenants` / `repositories.settings.byok`) and passed to `quality` solely via ephemeral subprocess environment variables.
- Rotate `INTERNAL_SERVICE_TOKEN` and `GITHUB_WEBHOOK_SECRET` periodically.
