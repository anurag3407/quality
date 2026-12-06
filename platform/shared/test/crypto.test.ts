// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import test from "node:test";
import assert from "node:assert/strict";
import {
  encryptSecret,
  decryptSecret,
  localHashEmbedding,
  toPgVectorLiteral,
  EMBEDDING_DIM,
  MetricsRegistry,
  normalizeBitbucketWebhook,
  normalizeGitLabWebhook,
  verifyBitbucketSignature,
  verifyGitLabWebhookToken,
} from "../src";
import crypto from "node:crypto";

test("encryptSecret and decryptSecret round-trip with AES-256-GCM envelope", () => {
  const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const secret = JSON.stringify({ provider: "anthropic", apiKey: "sk-ant-secret-123" });
  const encrypted = encryptSecret(secret, masterKey, "tenant:123");
  assert.notEqual(encrypted, secret);
  assert.ok(!encrypted.includes("sk-ant-secret-123"));

  const decrypted = decryptSecret(encrypted, masterKey, "tenant:123");
  assert.equal(decrypted, secret);

  assert.throws(() => decryptSecret(encrypted, "wrong-key", "tenant:123"));
  assert.throws(() => decryptSecret(encrypted, masterKey, "tenant:other"));
});

test("localHashEmbedding returns normalized deterministic vector", () => {
  const a = localHashEmbedding("VerifyToken checks jwt signature");
  const b = localHashEmbedding("VerifyToken checks jwt signature");
  assert.equal(a.length, EMBEDDING_DIM);
  assert.deepEqual(a, b);
  const literal = toPgVectorLiteral(a);
  assert.ok(literal.startsWith("[") && literal.endsWith("]"));
});

test("MetricsRegistry renders Prometheus counters and VCS adapters normalize GitLab/Bitbucket events", () => {
  const reg = new MetricsRegistry();
  reg.inc("quality_reviews_total", "Total reviews", { status: "completed" }, 2);
  const out = reg.render();
  assert.ok(out.includes('quality_reviews_total{status="completed"} 2'));

  assert.equal(verifyGitLabWebhookToken("tok123", "tok123"), true);
  assert.equal(verifyGitLabWebhookToken("bad", "tok123"), false);

  const gl = normalizeGitLabWebhook("Merge Request Hook", {
    object_kind: "merge_request",
    project: { id: 55, path_with_namespace: "acme/api", default_branch: "main" },
    object_attributes: {
      iid: 14,
      action: "open",
      title: "Add JWT",
      target_branch: "main",
      diff_refs: { base_sha: "aaa", head_sha: "bbb" },
    },
    user: { username: "alice" },
  });
  assert.equal(gl.eventType, "pull_request");
  assert.equal(gl.action, "opened");
  assert.equal(gl.prNumber, 14);

  const body = Buffer.from('{"test":1}');
  const sig = "sha256=" + crypto.createHmac("sha256", "sec").update(body).digest("hex");
  assert.equal(verifyBitbucketSignature(body, sig, "sec"), true);

  const bb = normalizeBitbucketWebhook("pullrequest:created", {
    repository: { uuid: "{abc}", full_name: "acme/web", mainbranch: { name: "main" } },
    pullrequest: {
      id: 9,
      title: "Fix auth",
      destination: { branch: { name: "main" }, commit: { hash: "111" } },
      source: { commit: { hash: "222" } },
    },
    actor: { nickname: "bob" },
  });
  assert.equal(bb.eventType, "pull_request");
  assert.equal(bb.prNumber, 9);
  assert.equal(bb.headSha, "222");
});
