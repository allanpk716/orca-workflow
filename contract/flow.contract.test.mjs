import assert from "node:assert/strict";
import test from "node:test";

import { callGh, callOrca, ticketsFromGraphql } from "../skills/flow/flowctl.mjs";

test("gh issue view keeps the Flow snapshot fields", async () => {
  const issue = JSON.parse(
    await callGh(["issue", "view", "1", "--json", "labels,state,body,title,url,comments"]),
  );

  assert.equal(typeof issue.title, "string");
  assert.ok(issue.title.length > 0);
  assert.ok(["OPEN", "CLOSED"].includes(issue.state));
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

test("gh graphql sub-issues keep the ticket snapshot fields", async () => {
  const query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){subIssues(first:100){nodes{number state labels(first:20){nodes{name}} blockedBy(first:50){nodes{number}}}}}}}";
  const result = JSON.parse(await callGh([
    "api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-F", "number=1", "-f", `query=${query}`,
  ]));
  const nodes = result.data.repository.issue.subIssues.nodes;
  assert.ok(Array.isArray(nodes));
  assert.ok(nodes.length > 0);
  for (const node of nodes) {
    assert.equal(typeof node.number, "number");
    assert.ok(["OPEN", "CLOSED"].includes(node.state));
    assert.ok(Array.isArray(node.labels.nodes));
    for (const label of node.labels.nodes) assert.equal(typeof label.name, "string");
    assert.ok(Array.isArray(node.blockedBy.nodes));
    for (const blocker of node.blockedBy.nodes) assert.equal(typeof blocker.number, "number");
  }
  assert.deepEqual(ticketsFromGraphql(result), nodes.map((node) => ({
    number: node.number,
    state: node.state.toLowerCase() === "closed" ? "closed" : "open",
    skipped: node.labels.nodes.some((label) => label.name === "flow:skipped"),
    human: node.labels.nodes.some((label) => label.name === "ready-for-human"),
    blockedBy: node.blockedBy.nodes.map((entry) => entry.number),
  })));
});

test("gh pr list by Flow branch returns the fields flowctl reads", async () => {
  const prs = JSON.parse(
    await callGh(["pr", "list", "--head", "flow-999999", "--state", "all", "--json", "number,url,state", "--limit", "1"]),
  );
  assert.ok(Array.isArray(prs));
  assert.equal(prs.length, 0);

  const toy = JSON.parse(
    await callGh(["-R", "allanpk716/orca-workflow-toy", "pr", "list", "--head", "flow-26", "--state", "all", "--json", "number,url,state", "--limit", "1"]),
  );
  assert.equal(toy.length, 1);
  assert.equal(typeof toy[0].number, "number");
  assert.match(toy[0].url, /^https:\/\/github\.com\/allanpk716\/orca-workflow-toy\/pull\/\d+$/);
  assert.ok(["OPEN", "CLOSED", "MERGED"].includes(toy[0].state));

  const detail = JSON.parse(
    await callGh(["-R", "allanpk716/orca-workflow-toy", "pr", "view", String(toy[0].number), "--json", "number,url,state,isDraft,mergeable,statusCheckRollup"]),
  );
  assert.equal(typeof detail.isDraft, "boolean");
  assert.ok(["MERGEABLE", "CONFLICTING", "UNKNOWN"].includes(detail.mergeable));
  assert.ok(Array.isArray(detail.statusCheckRollup));
});

test("gh label list and issue list by label keep the Flow fields", async () => {
  const labels = JSON.parse(await callGh(["label", "list", "--json", "name", "--limit", "200"]));
  assert.ok(Array.isArray(labels));
  assert.ok(labels.length > 0);
  for (const label of labels) {
    assert.equal(typeof label.name, "string");
    assert.ok(label.name.length > 0);
  }

  const active = JSON.parse(
    await callGh(["issue", "list", "--state", "open", "--label", "flow:active", "--json", "number,title,labels,url"]),
  );
  assert.ok(Array.isArray(active));
  // 当前仓库没有进行中的 Flow；用玩具仓库的同类查询覆盖非空行的字段形状。
  const rows = JSON.parse(
    await callGh(["-R", "allanpk716/orca-workflow-toy", "issue", "list", "--state", "closed", "--label", "flow:done", "--json", "number,title,labels,url"]),
  );
  assert.ok(rows.length > 0);
  for (const issue of rows) {
    assert.equal(typeof issue.number, "number");
    assert.equal(typeof issue.title, "string");
    assert.ok(Array.isArray(issue.labels));
    for (const label of issue.labels) assert.equal(typeof label.name, "string");
    assert.match(issue.url, /^https:\/\/github\.com\/allanpk716\/orca-workflow-toy\/issues\/\d+$/);
  }
});

test("gh issue sub_issues_summary keeps the ticket counters", async () => {
  const summary = JSON.parse(
    await callGh(["api", "repos/allanpk716/orca-workflow-toy/issues/26", "--jq", ".sub_issues_summary"]),
  );
  assert.equal(typeof summary.completed, "number");
  assert.equal(typeof summary.total, "number");
  assert.ok(summary.total > 0);
  assert.ok(summary.completed <= summary.total);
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
