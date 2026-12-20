import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

const flowctl = path.resolve("skills/flow/flowctl.mjs");

function runFlowctl(args) {
  return spawnSync(process.execPath, [flowctl, ...args], { encoding: "utf8" });
}

function assertHelpOutput(run) {
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  assert.match(run.stdout, /^usage: flowctl </);
  for (const command of ["routes", "preflight", "install", "uninstall", "start", "next", "status", "stop", "merge", "resume", "switch", "exec", "wait", "report", "verify", "version"]) {
    assert.match(run.stdout, new RegExp(`\\b${command}\\b`));
  }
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
