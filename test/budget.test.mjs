import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { calculateBudget, collectBudgetFiles } from "./budget.mjs";

test("code total exceeds 5000 lines → ok with the count as reference", () => {
  const result = calculateBudget([
    { path: "skills/flow/flowctl.mjs", lines: 3900 },
    { path: "install.sh", lines: 1000 },
    { path: "uninstall.sh", lines: 101 },
  ]);

  assert.equal(result.ok, true, `budget violations: ${result.violations.join("; ")}`);
  assert.deepEqual(result.violations, []);
  assert.equal(result.codeLines, 5001);
});

test("code line exceeds 120 Unicode characters → violation", () => {
  const result = calculateBudget([
    { path: "skills/flow/flowctl.mjs", lines: 1, longLines: [{ line: 3, chars: 121 }] },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(
    result.violations[0],
    "line too long: skills/flow/flowctl.mjs:3 (121 chars > 120)",
  );
});

test("a 120 Chinese-character code line is within the line limit", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "orca-budget-"));
  const file = path.join(root, "skills/flow/flowctl.mjs");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${"中".repeat(120)}\n`);

  try {
    const result = calculateBudget(await collectBudgetFiles(root));
    assert.equal(result.ok, true, `budget violations: ${result.violations.join("; ")}`);
    assert.deepEqual(result.violations, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a single SKILL.md exceeds 150 → violation", () => {
  const result = calculateBudget([
    { path: "skills/tmp-oversize/SKILL.md", lines: 151 },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0], /skills\/tmp-oversize\/SKILL\.md/);
  assert.match(result.violations[0], /151 lines/);
});

test("skill markdown total exceeds 650 → violation", () => {
  const result = calculateBudget([
    { path: "skills/a/SKILL.md", lines: 131 },
    { path: "skills/b/SKILL.md", lines: 131 },
    { path: "skills/c/SKILL.md", lines: 131 },
    { path: "skills/d/SKILL.md", lines: 131 },
    { path: "skills/e/SKILL.md", lines: 131 },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0], /skill markdown total exceeds 650 lines/);
  assert.match(result.violations[0], /655 lines/);
});

test("skill markdown total at exactly 650 → ok", () => {
  const result = calculateBudget([
    { path: "skills/a/SKILL.md", lines: 130 },
    { path: "skills/b/SKILL.md", lines: 130 },
    { path: "skills/c/SKILL.md", lines: 130 },
    { path: "skills/d/SKILL.md", lines: 130 },
    { path: "skills/e/SKILL.md", lines: 130 },
  ]);

  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test("within budget → ok", () => {
  const result = calculateBudget([
    { path: "skills/flow/flowctl.mjs", lines: 300 },
    { path: "install.sh", lines: 100 },
    { path: "uninstall.sh", lines: 80 },
    { path: "skills/flow/SKILL.md", lines: 20 },
    { path: "skills/flow/dispatch.md", lines: 30 },
  ]);

  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
  assert.equal(result.codeLines, 300 + 100 + 80);
  assert.equal(result.skillMarkdownLines, 20 + 30);
});

test("budget report prints the code total without a limit", () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "budget.mjs");
  const run = spawnSync(process.execPath, [script], { encoding: "utf8" });

  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /(?:^|\n)code: \d+ lines(?:\n|$)/);
  assert.doesNotMatch(run.stdout, /code: \d+\/\d+ lines/);
});

test("real repository passes the hard limits", async () => {
  const result = calculateBudget(await collectBudgetFiles());
  assert.equal(result.ok, true, `budget violations: ${result.violations.join("; ")}`);
});
