#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import path from "node:path";

const stages = ["design", "diagnose", "implement", "ticket", "human-ticket", "review", "review-fix", "pr"];
const [stage] = process.argv.slice(2);

if (stage !== undefined && !stages.includes(stage)) {
  console.error(`usage: npm run try -- [${stages.join("|")}]`);
  process.exit(2);
}

const args = ["--test", "--test-concurrency=1"];
if (stage !== undefined) args.push("--test-name-pattern", `^stage: ${stage}$`);
args.push("e2e/try.test.mjs");
const result = spawnSync(process.execPath, args, {
  cwd: path.resolve(import.meta.dirname, ".."),
  stdio: "inherit",
});
process.exit(result.status ?? 1);
