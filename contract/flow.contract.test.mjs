import assert from "node:assert/strict";
import test from "node:test";

import { callGh, callOrca } from "../skills/flow/flowctl.mjs";

test("gh issue view keeps the Flow snapshot fields", async () => {
  const issue = JSON.parse(
    await callGh(["issue", "view", "1", "--json", "labels,body,title,url,comments"]),
  );

  assert.equal(typeof issue.title, "string");
  assert.ok(issue.title.length > 0);
  assert.equal(typeof issue.body, "string");
  assert.match(issue.url, /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/);
  assert.ok(Array.isArray(issue.labels));
  for (const label of issue.labels) {
    assert.equal(typeof label.name, "string");
    assert.ok(label.name.length > 0);
  }
  assert.ok(Array.isArray(issue.comments));
  for (const comment of issue.comments) {
    assert.equal(typeof comment.body, "string");
  }
});

test("gh pr list by Flow branch returns an array", async () => {
  const prs = JSON.parse(
    await callGh(["pr", "list", "--head", "flow-999999", "--state", "all", "--json", "number,url,state", "--limit", "1"]),
  );
  assert.ok(Array.isArray(prs));
});

test("orchestration run-list and task-list keep the Flow fields", async () => {
  const runs = await callOrca("orchestration", ["run-list", "--json", "--limit", "10"]);
  assert.ok(Array.isArray(runs.runs));
  assert.ok(runs.runs.length > 0);
  for (const run of runs.runs) {
    assert.equal(typeof run.id, "string");
    assert.ok(run.id.length > 0);
    assert.equal(typeof run.objective, "string");
  }

  let taskRow = null;
  let fullRow = null;
  for (const run of runs.runs) {
    const list = await callOrca("orchestration", ["task-list", "--run", run.id, "--json"]);
    assert.ok(Array.isArray(list.tasks));
    if (list.tasks.length > 0 && taskRow === null) {
      taskRow = list.tasks[0];
      const full = await callOrca("orchestration", [
        "task-list", "--run", run.id, "--full", "--json",
      ]);
      fullRow = full.tasks.find((task) => task.id === taskRow.id) ?? null;
    }
    if (taskRow !== null) break;
  }
  assert.ok(taskRow, "no run with tasks found");
  assert.equal(typeof taskRow.id, "string");
  assert.equal(typeof taskRow.status, "string");
  assert.equal(typeof taskRow.title, "string");

  assert.ok(fullRow, "task-list --full did not return the concise-view task");
  assert.equal(typeof fullRow.task_title, "string");
  assert.equal(fullRow.status, taskRow.status);
  assert.ok(fullRow.spec === undefined || typeof fullRow.spec === "string");
  assert.ok(fullRow.result === undefined || fullRow.result === null || typeof fullRow.result === "string");
});
