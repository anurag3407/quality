// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";

export interface GitHubAppCredentials {
  appId: string;
  privateKey: string;
  appSlug?: string;
}

export async function mintInstallationToken(
  creds: GitHubAppCredentials,
  installationId: number
): Promise<string> {
  const auth = createAppAuth({
    appId: creds.appId,
    privateKey: creds.privateKey.replace(/\\n/g, "\n"),
    installationId,
  });
  const result = await auth({ type: "installation" });
  return result.token;
}

export type PosterGitHubClient = {
  rest: {
    issues: Pick<Octokit["rest"]["issues"], "listComments" | "createComment" | "updateComment">;
    pulls: Pick<
      Octokit["rest"]["pulls"],
      "get" | "listFiles" | "listReviewComments" | "listReviews" | "createReview" | "createReplyForReviewComment"
    >;
    checks?: Pick<Octokit["rest"]["checks"], "create" | "update">;
    users: {
      getAuthenticated: () => Promise<{ data: { login: string } }>;
    };
  };
  graphql: Octokit["graphql"];
};

/**
 * Wraps an @octokit/rest instance so scripts/github-actions/post-review-comments.js
 * can resolve the App bot login cleanly even though installation tokens cannot call
 * GET /user directly.
 */
export function createOctokitAdapter(token: string, appSlug = "quality"): { octokit: Octokit; github: PosterGitHubClient } {
  const octokit = new Octokit({ auth: token });
  const botLogin = appSlug ? `${appSlug}[bot]` : "";

  const github: PosterGitHubClient = {
    rest: {
      issues: octokit.rest.issues,
      pulls: octokit.rest.pulls,
      checks: octokit.rest.checks,
      users: {
        getAuthenticated: async () => {
          try {
            const res = await octokit.rest.users.getAuthenticated();
            return { data: { login: res.data.login } };
          } catch (err) {
            if (botLogin) {
              return { data: { login: botLogin } };
            }
            throw err;
          }
        },
      },
    },
    graphql: octokit.graphql.bind(octokit),
  };

  return { octokit, github };
}
