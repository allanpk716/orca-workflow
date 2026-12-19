import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowPath = path.join(repoRoot, ".github", "workflows", "ci.yml");

async function readWorkflow() {
  return fsp.readFile(workflowPath, "utf8");
}

test("CI workflow triggers on every PR and push to main", async () => {
  const workflow = await readWorkflow();

  assert.match(workflow, /pull_request:/);
  assert.match(workflow, /push:\s*\n\s*branches:\s*\[\s*main\s*\]/);
});

test("CI workflow runs L0 tests then the budget check on ubuntu-latest with Node LTS", async () => {
  const workflow = await readWorkflow();

  assert.match(workflow, /^\s*runs-on:\s*ubuntu-latest\s*$/m);
  assert.match(workflow, /node-version:\s*["']?lts\/\*["']?/);
  assert.doesNotMatch(workflow, /runs-on:\s*(macos|windows)/);
  assert.doesNotMatch(workflow, /continue-on-error:/);

  const l0Tests = workflow.search(/node --test ["']?test\/\*\.test\.mjs["']?/);
  const budget = workflow.search(/node test\/budget\.mjs/);
  assert.notEqual(l0Tests, -1, "workflow must run the L0 tests with node --test");
  assert.notEqual(budget, -1, "workflow must run node test/budget.mjs");
  assert.ok(l0Tests < budget, "L0 tests must run before the budget check");
});

test("CI workflow installs no dependencies", async () => {
  const workflow = await readWorkflow();

  assert.doesNotMatch(workflow, /npm\s+(install|ci|test)\b/);
  assert.doesNotMatch(workflow, /\b(yarn|pnpm|bun)\s+(install|add)\b/);
});
