// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import { createPool, ensureSchema } from "@quality/shared";
import IORedis from "ioredis";
import { BullMQDispatcher } from "./queue";
import { buildApp } from "./server";
import { PostgresControlPlaneStore } from "./store";

async function main(): Promise<void> {
  const pool = createPool(process.env.DATABASE_URL);
  await ensureSchema(pool);

  const redis = new IORedis(process.env.REDIS_URL || "redis://localhost:6379", { maxRetriesPerRequest: null });
  const dispatcher = new BullMQDispatcher(redis);
  const store = new PostgresControlPlaneStore(pool);

  const appId = process.env.GITHUB_APP_ID || "";
  const privateKey = (process.env.GITHUB_APP_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  const appSlug = process.env.GITHUB_APP_SLUG || "quality";

  const getOctokit = async (installationId: number): Promise<Octokit> => {
    const auth = createAppAuth({ appId, privateKey, installationId });
    const { token } = await auth({ type: "installation" });
    return new Octokit({ auth: token });
  };

  const app = buildApp({
    store,
    dispatcher,
    webhookSecret: process.env.GITHUB_WEBHOOK_SECRET || "",
    gitlabWebhookSecret: process.env.GITLAB_WEBHOOK_SECRET,
    bitbucketWebhookSecret: process.env.BITBUCKET_WEBHOOK_SECRET,
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    appSlug,
    masterKey: process.env.QUALITY_MASTER_KEY || "",
    sessionSecret: process.env.SESSION_SECRET || "dev-session-secret",
    oauthClientId: process.env.GITHUB_OAUTH_CLIENT_ID,
    oauthClientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET,
    githubAppInstallUrl: process.env.GITHUB_APP_INSTALL_URL,
    webBaseUrl: process.env.WEB_BASE_URL,
    indexerUrl: process.env.INDEXER_URL,
    indexerToken: process.env.INTERNAL_SERVICE_TOKEN,
    fetchPullRequestDetails: async (installationId, owner, repo, prNumber) => {
      const octokit = await getOctokit(installationId);
      const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });
      return {
        baseRef: data.base.ref,
        baseSha: data.base.sha,
        headSha: data.head.sha,
        defaultBranch: data.base.repo.default_branch || "main",
      };
    },
    fetchReviewCommentParent: async (installationId, owner, repo, commentId) => {
      const octokit = await getOctokit(installationId);
      const { data } = await octokit.rest.pulls.getReviewComment({ owner, repo, comment_id: commentId });
      return {
        authorLogin: data.user?.login || "",
        authorType: data.user?.type || "User",
        body: data.body || "",
      };
    },
  });

  const port = Number(process.env.PORT || 8080);
  await app.listen({ host: "0.0.0.0", port });
  console.log(`[api] listening on :${port}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[api] fatal:", err);
    process.exit(1);
  });
}
