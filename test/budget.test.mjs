import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { calculateBudget, collectBudgetFiles } from "./budget.mjs";

test("code exceeds 3550 lines → violation", () => {
  const result = calculateBudget([
    { path: "skills/flow/flowctl.mjs", lines: 2450 },
    { path: "install.sh", lines: 1000 },
    { path: "uninstall.sh", lines: 101 },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0], /code budget exceeded: 3551 lines > 3550/);
  assert.match(result.violations[0], /flowctl\.mjs/);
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "orca-budget-"));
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

test("skill markdown total exceeds 600 → violation", () => {
  const result = calculateBudget([
    { path: "skills/a/SKILL.md", lines: 130 },
    { path: "skills/b/SKILL.md", lines: 130 },
    { path: "skills/c/SKILL.md", lines: 130 },
    { path: "skills/d/SKILL.md", lines: 130 },
    { path: "skills/e/SKILL.md", lines: 130 },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0], /skill markdown total exceeds 600 lines/);
  assert.match(result.violations[0], /650 lines/);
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

test("real repository stays within budget", async () => {
  const result = calculateBudget(await collectBudgetFiles());
  assert.equal(result.ok, true, `budget violations: ${result.violations.join("; ")}`);
});
