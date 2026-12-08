// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import { createPool, ensureSchema } from "@quality/shared";

async function main(): Promise<void> {
  const pool = createPool(process.env.DATABASE_URL);
  try {
    await ensureSchema(pool);
    console.log("[cloudflare:migrate] schema ensured successfully");
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[cloudflare:migrate] failed:", err);
    process.exit(1);
  });
}
