import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

const flowctl = path.resolve("skills/flow/flowctl.mjs");
const usage = "usage: flowctl <routes|setup|preflight|install|uninstall|start|issue|pr|tracker|next|status|stop|watch|merge|resume|switch|exec|wait|verify|version|upgrade|plugin> [args]\n";

function runFlowctl(args) {
  return spawnSync(process.execPath, [flowctl, ...args], { encoding: "utf8" });
}

function assertHelpOutput(run) {
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  assert.match(run.stdout, /^usage: flowctl </);
  assert.equal(run.stdout, usage);
}

for (const arg of ["--help", "-h", "help"]) {
  test(`flowctl ${arg} prints usage and exits zero`, () => {
    assertHelpOutput(runFlowctl([arg]));
  });
}

test("flowctl without arguments prints usage and exits two", () => {
  const run = runFlowctl([]);

  assert.equal(run.status, 2);
  assert.match(run.stderr, /usage: flowctl /);
});

test("flowctl with an unknown command keeps the error and appends usage", () => {
  const run = runFlowctl(["definitely-not-a-command"]);

  assert.equal(run.status, 2);
  assert.match(run.stderr, /not implemented: definitely-not-a-command/);
  assert.match(run.stderr, /usage: flowctl /);
});

test("flowctl report is no longer advertised after the debug command was removed", () => {
  const run = runFlowctl(["report"]);

  assert.equal(run.status, 2);
  assert.equal(run.stderr, `not implemented: report\n${usage}`);
});
