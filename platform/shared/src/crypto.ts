// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import crypto from "crypto";

export interface EncryptedEnvelope {
  v: 1;
  alg: "aes-256-gcm-envelope";
  wrappedKey: string; // base64(iv + tag + encryptedDEK)
  ciphertext: string; // base64(iv + tag + encryptedPayload)
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

function normalizeMasterKey(masterKey: string | Buffer): Buffer {
  if (Buffer.isBuffer(masterKey)) {
    if (masterKey.length === 32) return masterKey;
    return crypto.createHash("sha256").update(masterKey).digest();
  }
  const trimmed = masterKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === 32 && b64.toString("base64").replace(/=+$/, "") === trimmed.replace(/=+$/, "")) {
    return b64;
  }
  return crypto.createHash("sha256").update(trimmed, "utf8").digest();
}

function gcmEncrypt(key: Buffer, plaintext: Buffer, aad: Buffer): string {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

function gcmDecrypt(key: Buffer, encoded: string, aad: Buffer): Buffer {
  const raw = Buffer.from(encoded, "base64");
  if (raw.length < IV_BYTES + TAG_BYTES) {
    throw new Error("Invalid encrypted envelope length");
  }
  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const data = raw.subarray(IV_BYTES + TAG_BYTES);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

export function encryptSecret(plaintext: string, masterKey: string | Buffer, contextAad = "quality-byok"): string {
  if (!masterKey || (typeof masterKey === "string" && masterKey.trim() === "")) {
    throw new Error("Master encryption key is required");
  }
  const kek = normalizeMasterKey(masterKey);
  const dek = crypto.randomBytes(32);
  const aad = Buffer.from(contextAad, "utf8");
  try {
    const wrappedKey = gcmEncrypt(kek, dek, aad);
    const ciphertext = gcmEncrypt(dek, Buffer.from(plaintext, "utf8"), aad);
    const envelope: EncryptedEnvelope = {
      v: 1,
      alg: "aes-256-gcm-envelope",
      wrappedKey,
      ciphertext,
    };
    return JSON.stringify(envelope);
  } finally {
    dek.fill(0);
  }
}

export function decryptSecret(serialized: string, masterKey: string | Buffer, contextAad = "quality-byok"): string {
  if (!masterKey || (typeof masterKey === "string" && masterKey.trim() === "")) {
    throw new Error("Master encryption key is required");
  }
  const parsed = JSON.parse(serialized) as EncryptedEnvelope;
  if (!parsed || parsed.v !== 1 || parsed.alg !== "aes-256-gcm-envelope") {
    throw new Error("Unsupported encrypted envelope format");
  }
  const kek = normalizeMasterKey(masterKey);
  const aad = Buffer.from(contextAad, "utf8");
  const dek = gcmDecrypt(kek, parsed.wrappedKey, aad);
  try {
    const plaintext = gcmDecrypt(dek, parsed.ciphertext, aad);
    return plaintext.toString("utf8");
  } finally {
    dek.fill(0);
  }
}
