// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { RepositorySettings, VCSProviderKind } from "@quality/shared";
import { PosterGitHubClient } from "../github-auth";
import { BitbucketVCSAdapter } from "./bitbucket-adapter";
import { GitHubVCSAdapter } from "./github-adapter";
import { GitLabVCSAdapter } from "./gitlab-adapter";
import { VCSAdapter } from "./types";

export interface VCSAdapterFactoryInput {
  vcsProvider?: VCSProviderKind;
  tenantId: string;
  installationId: number;
  settings: RepositorySettings;
  masterKey: string;
  appId: string;
  privateKey: string;
  appSlug: string;
  mintToken?: (installationId: number) => Promise<string>;
  createGitHubClient?: (token: string) => PosterGitHubClient;
  fetchImpl?: typeof fetch;
}

export function createVCSAdapter(input: VCSAdapterFactoryInput): VCSAdapter {
  const provider = input.vcsProvider || "github";
  if (provider === "gitlab") {
    return GitLabVCSAdapter.fromSettings(
      input.tenantId,
      input.masterKey,
      input.settings.vcs_auth,
      process.env.GITLAB_DEFAULT_TOKEN || "",
      input.fetchImpl
    );
  }
  if (provider === "bitbucket") {
    return BitbucketVCSAdapter.fromSettings(
      input.tenantId,
      input.masterKey,
      input.settings.vcs_auth,
      process.env.BITBUCKET_DEFAULT_TOKEN || "",
      input.fetchImpl
    );
  }
  return new GitHubVCSAdapter({
    appId: input.appId,
    privateKey: input.privateKey,
    appSlug: input.appSlug,
    installationId: input.installationId,
    mintToken: input.mintToken,
    createGitHubClient: input.createGitHubClient,
  });
}
