import assert from "node:assert/strict";
import test from "node:test";

import { callGh, callGit, callOrca } from "../skills/flow/flowctl.mjs";
import { githubTracker } from "../skills/flow/tracker-github.mjs";

const tracker = githubTracker({ gh: callGh, git: callGit });
const FLOW_ISSUE = 89; // 有评论、子 issue 和依赖的活跃 Flow，字段覆盖最全。

test("github tracker getIssue keeps the Flow snapshot fields", async () => {
  const issue = await tracker.getIssue(FLOW_ISSUE);

  assert.equal(issue.number, FLOW_ISSUE);
  assert.equal(typeof issue.title, "string");
  assert.ok(issue.title.length > 0);
  assert.ok(["OPEN", "CLOSED"].includes(issue.state));
  assert.equal(typeof issue.body, "string");
  assert.match(issue.url, /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/);
  assert.ok(Array.isArray(issue.labels));
  for (const label of issue.labels) assert.equal(typeof label, "string");
  assert.ok(issue.parent === null || typeof issue.parent === "number");
  assert.ok(Array.isArray(issue.comments));
  assert.ok(issue.comments.length > 0);
  for (const comment of issue.comments) {
    assert.ok(comment.id === null || ["string", "number"].includes(typeof comment.id));
    assert.equal(typeof comment.body, "string");
    assert.ok(comment.createdAt === null || typeof comment.createdAt === "string");
    assert.ok(comment.url === null || /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+#issuecomment-\d+$/.test(comment.url));
  }
});

test("github tracker lists tickets, summary, and issue states", async () => {
  const tickets = await tracker.listTickets(FLOW_ISSUE);
  assert.ok(Array.isArray(tickets));
  assert.ok(tickets.length > 0);
  for (const ticket of tickets) {
    assert.equal(typeof ticket.number, "number");
    assert.ok(["OPEN", "CLOSED"].includes(ticket.state));
    assert.equal(typeof ticket.title, "string");
    assert.match(ticket.url, /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/);
    assert.ok(Array.isArray(ticket.labels));
    assert.ok(Array.isArray(ticket.blockedBy));
    for (const blocker of ticket.blockedBy) assert.equal(typeof blocker, "number");
  }

  const summary = await tracker.ticketSummary(FLOW_ISSUE);
  assert.equal(typeof summary.completed, "number");
  assert.equal(typeof summary.total, "number");
  assert.ok(summary.total > 0);
  assert.ok(summary.completed <= summary.total);

  const states = await tracker.issueStates([FLOW_ISSUE, 999999]);
  assert.ok(states instanceof Map);
  assert.ok(["OPEN", "CLOSED"].includes(states.get(FLOW_ISSUE)));
  assert.equal(states.get(999999), null);
});

test("github tracker listIssues and ref keep the Flow fields", async () => {
  const rows = await tracker.listIssues({ state: "closed", label: "flow:done" });
  assert.ok(Array.isArray(rows));
  assert.ok(rows.length > 0);
  for (const issue of rows) {
    assert.equal(typeof issue.number, "number");
    assert.equal(typeof issue.title, "string");
    assert.ok(["OPEN", "CLOSED"].includes(issue.state));
    assert.ok(Array.isArray(issue.labels));
    assert.ok(issue.labels.includes("flow:done"));
    assert.match(issue.url, /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/);
    assert.ok(issue.parent === null || typeof issue.parent === "number");
  }

  const issue = await tracker.getIssue(FLOW_ISSUE);
  assert.equal(tracker.ref(FLOW_ISSUE), issue.url);
  assert.match(tracker.ref(FLOW_ISSUE + 1), /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/);
});

test("github tracker finds merged and missing pull requests read-only", async () => {
  assert.equal(tracker.kind, "github");
  assert.equal(tracker.supportsPullRequests, true);
  await tracker.check();

  const merged = await tracker.findPullRequest("flow-77");
  assert.ok(merged !== null);
  assert.equal(typeof merged.number, "number");
  assert.match(merged.url, /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/);
  assert.ok(["OPEN", "CLOSED", "MERGED"].includes(merged.state));

  assert.equal(await tracker.findPullRequest("flow-999999"), null);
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
