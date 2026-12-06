// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 alibaba/open-code-review Contributors

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { runEvalBenchmark } from "../src/eval-runner";

test("PR Review Evaluation Harness verifies recall, line anchoring, false-positive suppression, and blast-radius lift", async () => {
  const binaryPath = path.resolve(__dirname, "../../../..", "dist/quality");
  assert.ok(fs.existsSync(binaryPath), `Expected built quality binary at ${binaryPath}`);

  const card = await runEvalBenchmark({ binaryPath });
  assert.equal(card.totalScenarios, 5);
  assert.equal(card.totalExpectedBugs, 3);
  assert.equal(card.caughtBugs, 3);
  assert.equal(card.recall, 1);
  assert.equal(card.falsePositives, 0);
  assert.equal(card.falsePositiveRate, 0);
  assert.equal(card.lineAnchoringRate, 1);
  assert.equal(card.blastRadiusLift, 1);
});
