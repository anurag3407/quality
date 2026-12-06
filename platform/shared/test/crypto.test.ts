// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import test from "node:test";
import assert from "node:assert/strict";
import { encryptSecret, decryptSecret } from "../src/crypto";
import { localHashEmbedding, toPgVectorLiteral, EMBEDDING_DIM } from "../src/embeddings";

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
