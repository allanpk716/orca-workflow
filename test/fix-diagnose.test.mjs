import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  DIAGNOSIS_MARKER,
  decideNext,
  dispatchTemplate,
  dispatchTitle,
  flowFromIssue,
  flowTasks,
  parseCheckOutput,
  parseRunReceipt,
  parseWorkerReceipt,
  parseReviewMarkers,
  parseRoutes,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

function text(name) {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

function json(name) {
  return JSON.parse(text(name));
}

function snapshot({ flow, ...overrides } = {}) {
  return {
    flow: { id: 7, kind: "fix", status: "active", stage: "diagnose", diagnosis: false, ...flow },
    tickets: [], reviews: [], commits: 0, fixRounds: [], gateChoices: [], pendingGate: null, pr: null, lastEvent: null,
    routes: parseRoutes(ROUTE_TABLE_TEXT),
    run: { id: "run_6dec4d2e47b7" }, tasks: [],
    ...overrides,
  };
}

function task(stage, status, result = null) {
  return { id: `task_${stage}_${status}`, stage, attempt: 1, status, result };
}

test("any implemented fix-Flow Stage with no bound Run → bind_run", () => {
  for (const stage of ["diagnose", "implement", "review", "pr"]) {
    assert.deepEqual(decideNext(snapshot({ flow: { stage }, run: null })), { type: "bind_run" });
  }
});

test("fix Flow in stage:diagnose with the diagnosis marker → set_stage implement", () => {
  const action = decideNext(snapshot({ flow: { diagnosis: true } }));
  assert.deepEqual(action, { type: "set_stage", stage: "implement" });
});

test("fix Flow with an active diagnose task → wait", () => {
  const tasks = [{ id: "task_1", stage: "diagnose", attempt: 1, status: "active", result: null }];
  assert.deepEqual(decideNext(snapshot({ tasks })), { type: "wait" });
});

test("diagnose task completed without the marker → retry attempt 2", () => {
  const tasks = [{ id: "task_1", stage: "diagnose", attempt: 1, status: "done", result: null }];
  const action = decideNext(snapshot({ tasks }));
  assert.equal(action.type, "dispatch");
  assert.equal(action.attempt, 2);
  assert.match(action.previous, new RegExp(`正文里没有 ${DIAGNOSIS_MARKER} 标记`));
});

test("diagnose task failed → retry with the raw task result", () => {
  const tasks = [{ id: "task_1", stage: "diagnose", attempt: 1, status: "failed", result: '{"outcome":"failed","body":"worker crashed"}' }];
  const action = decideNext(snapshot({ tasks }));
  assert.deepEqual(action, {
    type: "dispatch", stage: "diagnose", attempt: 2,
    route: parseRoutes(ROUTE_TABLE_TEXT).routes.diagnose, previous: '{"outcome":"failed","body":"worker crashed"}',
  });
});

test("fix Flow in stage:diagnose with no tasks → dispatch diagnose attempt 1", () => {
  const action = decideNext(snapshot());
  assert.deepEqual(action, {
    type: "dispatch", stage: "diagnose", attempt: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("stage:implement with no tasks → dispatch implement attempt 1", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "implement", diagnosis: true } })), {
    type: "dispatch", stage: "implement", attempt: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("stage:implement with an active implement task → wait", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "implement" }, tasks: [task("implement", "active")] })), { type: "wait" });
});

test("implement done with commits → set_stage review", () => {
  const action = decideNext(snapshot({ flow: { stage: "implement" }, commits: 2, tasks: [task("implement", "done")] }));
  assert.deepEqual(action, { type: "set_stage", stage: "review" });
});

test("implement done without commits → retry attempt 2", () => {
  const action = decideNext(snapshot({ flow: { stage: "implement" }, commits: 0, tasks: [task("implement", "done")] }));
  assert.equal(action.type, "dispatch");
  assert.equal(action.attempt, 2);
  assert.match(action.previous, /flow-7 上没有引用 #7 的提交/);
});

test("implement task failed → retry with the raw task result", () => {
  const action = decideNext(snapshot({ flow: { stage: "implement" }, tasks: [task("implement", "failed", "worker crashed")] }));
  assert.deepEqual(action, {
    type: "dispatch", stage: "implement", attempt: 2,
    route: parseRoutes(ROUTE_TABLE_TEXT).routes.implement, previous: "worker crashed",
  });
});

test("stage:review with no tasks → dispatch review attempt 1", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "review" } })), {
    type: "dispatch", stage: "review", attempt: 1, round: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("stage:review with an active review task → wait", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "review" }, tasks: [task("review", "active")] })), { type: "wait" });
});

test("review round=1 findings=2 → dispatch review-fix Worker", () => {
  const action = decideNext(snapshot({
    flow: { stage: "review" }, reviews: [{ round: 1, findings: 2, tradeoff: false }], tasks: [task("review", "done")],
  }));
  assert.deepEqual(action, {
    type: "dispatch", stage: "implement", attempt: 1, findingsRound: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("review done without a round=1 marker → retry attempt 2", () => {
  const action = decideNext(snapshot({ flow: { stage: "review" }, reviews: [], tasks: [task("review", "done")] }));
  assert.equal(action.type, "dispatch");
  assert.equal(action.attempt, 2);
  assert.match(action.previous, /没有 flow:review round=1 标记/);
});

test("review round=5 findings=1 → open a Gate", () => {
  const action = decideNext(snapshot({
    flow: { stage: "review" },
    reviews: [{ round: 5, findings: 1, tradeoff: false, details: "仍有类型问题" }],
    fixRounds: [1, 2, 3, 4], tasks: [task("review", "done")],
  }));
  assert.equal(action.type, "open_gate");
});

test("review task failed → retry with the raw task result", () => {
  const action = decideNext(snapshot({ flow: { stage: "review" }, tasks: [task("review", "failed", "review crashed")] }));
  assert.deepEqual(action, {
    type: "dispatch", stage: "review", round: 1, attempt: 2,
    route: parseRoutes(ROUTE_TABLE_TEXT).routes.review, previous: "review crashed",
  });
});

test("stage:pr with no tasks → dispatch pr with the implement Route", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" } })), {
    type: "dispatch", stage: "pr", attempt: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("stage:pr with an active pr task and no PR → wait", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" }, pr: null, tasks: [task("pr", "active")] })), { type: "wait" });
});

test("open or merged PR → finish", () => {
  for (const state of ["OPEN", "MERGED"]) {
    const action = decideNext(snapshot({
      flow: { stage: "pr" }, pr: { number: 9, url: "https://github.com/allanpk716/orca-workflow/pull/9", state, mergeable: "MERGEABLE" },
    }));
    assert.deepEqual(action, { type: "finish" });
  }
});

test("PR mergeable=UNKNOWN → wait instead of finish", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "pr" }, pr: { number: 9, url: "https://github.com/allanpk716/orca-workflow/pull/9", state: "OPEN", mergeable: "UNKNOWN" },
  })), { type: "wait" });
});

test("PR conflicting → dispatch a rebase Worker separate from the PR Worker", () => {
  const pr = { number: 9, url: "https://example.test/pull/9", state: "OPEN", mergeable: "CONFLICTING" };
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" }, pr })), {
    type: "dispatch", stage: "pr", rebase: true, attempt: 1,
    route: parseRoutes(ROUTE_TABLE_TEXT).routes.implement,
  });
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" }, pr, tasks: [task("pr", "done")] })), {
    type: "dispatch", stage: "pr", rebase: true, attempt: 1,
    route: parseRoutes(ROUTE_TABLE_TEXT).routes.implement,
  });
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "pr" }, pr, tasks: [{ id: "task_1", stage: "pr", attempt: 1, rebase: true, status: "active", result: null }],
  })), { type: "wait" });
});

test("PR conflicting while the initial PR Worker is active → wait", () => {
  const pr = { number: 9, url: "https://example.test/pull/9", state: "OPEN", mergeable: "CONFLICTING" };
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" }, pr, tasks: [task("pr", "active")] })), { type: "wait" });
});

test("PR conflicting with an exited PR Worker → stop the stale Worker", () => {
  const pr = { number: 9, url: "https://example.test/pull/9", state: "OPEN", mergeable: "CONFLICTING" };
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "pr" }, pr,
    tasks: [{ ...task("pr", "active"), liveness: "exited", dispatchId: "dispatch_1" }],
  })), {
    type: "stop_worker", taskId: "task_pr_active", dispatchId: "dispatch_1",
    reason: "Worker 进程已退出但任务仍是 active",
  });
});

test("rebase Worker done while the PR is still conflicting → retry attempt 2", () => {
  const action = decideNext(snapshot({
    flow: { stage: "pr" }, pr: { number: 9, url: "https://example.test/pull/9", state: "OPEN", mergeable: "CONFLICTING" },
    tasks: [{ id: "task_1", stage: "pr", attempt: 1, rebase: true, status: "done", result: null }],
  }));
  assert.deepEqual(action, {
    type: "dispatch", stage: "pr", rebase: true, attempt: 2,
    route: parseRoutes(ROUTE_TABLE_TEXT).routes.implement, previous: "rebase Worker 已结束，但 PR 仍与 base 冲突",
  });
});

test("PR and rebase failure Gates advise retry without evidence", () => {
  const pr = { number: 9, url: "https://example.test/pull/9", state: "OPEN", mergeable: "CONFLICTING" };
  const prGate = decideNext(snapshot({
    flow: { stage: "pr" },
    tasks: [{ ...task("pr", "done"), attempt: 2 }],
  }));
  assert.equal(
    prGate.question,
    "PR 第 2 次失败：PR Worker 已结束，但没有找到 Flow PR\n系统建议：再试一次",
  );
  const rebaseGate = decideNext(snapshot({
    flow: { stage: "pr" }, pr,
    tasks: [{ ...task("pr", "done"), attempt: 2, rebase: true }],
  }));
  assert.equal(
    rebaseGate.question,
    "rebase 解冲突 第 2 次失败：rebase Worker 已结束，但 PR 仍与 base 冲突\n系统建议：再试一次",
  );
});

test("rebase Worker done and the PR is mergeable again → finish on the next tick", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "pr" }, pr: { number: 9, url: "https://example.test/pull/9", state: "OPEN", mergeable: "MERGEABLE" },
    tasks: [{ id: "task_1", stage: "pr", attempt: 1, rebase: true, status: "done", result: null }],
  })), { type: "finish" });
});

test("PR mergeable missing → wait instead of finish", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "pr" }, pr: { number: 9, url: "https://example.test/pull/9", state: "OPEN" },
  })), { type: "wait" });
});

test("rebase template tells the Worker how to give up without leaving a mess", () => {
  const template = readFileSync(new URL("../skills/flow/stages/rebase.md", import.meta.url), "utf8");
  assert.match(template, /git rebase --abort/);
  assert.match(template, /leave the worktree clean/);
  assert.match(template, /--outcome failed/);
});

test("pr done without a PR → retry attempt 2", () => {
  const action = decideNext(snapshot({ flow: { stage: "pr" }, pr: null, tasks: [task("pr", "done")] }));
  assert.equal(action.type, "dispatch");
  assert.equal(action.attempt, 2);
  assert.match(action.previous, /没有找到 Flow PR/);
});

test("pr done with a closed PR → retry attempt 2", () => {
  const action = decideNext(snapshot({
    flow: { stage: "pr" }, pr: { number: 9, url: "https://example.com", state: "CLOSED" }, tasks: [task("pr", "done")],
  }));
  assert.equal(action.type, "dispatch");
  assert.equal(action.attempt, 2);
});

test("pr task failed → retry with the raw task result", () => {
  const action = decideNext(snapshot({ flow: { stage: "pr" }, tasks: [task("pr", "failed", "push rejected")] }));
  assert.deepEqual(action, {
    type: "dispatch", stage: "pr", attempt: 2,
    route: parseRoutes(ROUTE_TABLE_TEXT).routes.implement, previous: "push rejected",
  });
});

test("active tasks from another Stage do not affect the current Stage", () => {
  const reviewBlocked = decideNext(snapshot({ flow: { stage: "review" }, tasks: [task("diagnose", "active"), task("implement", "done")] }));
  assert.equal(reviewBlocked.type, "dispatch");
  const advanced = decideNext(snapshot({
    flow: { stage: "implement" }, commits: 1, tasks: [task("review", "active"), task("implement", "done")],
  }));
  assert.deepEqual(advanced, { type: "set_stage", stage: "review" });
});

test("failed task without a result → retry with the default message", () => {
  const action = decideNext(snapshot({ flow: { stage: "pr" }, tasks: [task("pr", "failed")] }));
  assert.deepEqual(action, {
    type: "dispatch", stage: "pr", attempt: 2,
    route: parseRoutes(ROUTE_TABLE_TEXT).routes.implement, previous: "PR Worker 任务失败",
  });
});

test("stopped Flow → exit", () => {
  const action = decideNext(snapshot({ flow: { status: "stopped" } }));
  assert.deepEqual(action, { type: "exit", reason: "Flow #7 is stopped" });
});

test("ready Flow after finish → exit", () => {
  const action = decideNext(snapshot({ flow: { status: "ready" } }));
  assert.deepEqual(action, { type: "exit", reason: "Flow #7 is ready" });
});

test("unknown Stage → escalate not implemented", () => {
  const action = decideNext(snapshot({ flow: { stage: "design" } }));
  assert.deepEqual(action, { type: "escalate", message: "stage:design 尚未实现（见 #6/#8）" });
});

test("literal review markers parse back", () => {
  assert.deepEqual(parseReviewMarkers([
    { body: "Findings:\n<!-- flow:review round=1 findings=3 tradeoff=yes -->\n- x" },
    { body: "<!-- flow:review round=2 findings=0 tradeoff=no -->" },
  ]), [
    { round: 1, findings: 3, tradeoff: true, url: null, details: "- x", tradeoffBlock: null },
    { round: 2, findings: 0, tradeoff: false, url: null, details: "", tradeoffBlock: null },
  ]);
});

test("comments without review markers are ignored", () => {
  assert.deepEqual(parseReviewMarkers([{ body: "LGTM" }, { body: "" }, {}]), []);
  assert.deepEqual(parseReviewMarkers([]), []);
  assert.deepEqual(parseReviewMarkers(undefined), []);
});

test("malformed review markers are ignored", () => {
  const bodies = [
    "<!-- flow:review round=1 findings=2 tradeoff=maybe -->",
    "<!-- flow:review round=x findings=2 tradeoff=yes -->",
    "<!-- flow:review round=1 findings=2 -->",
    "<!-- flow:review -->",
  ];
  assert.deepEqual(parseReviewMarkers(bodies.map((body) => ({ body }))), []);
});

test("gh issue view JSON → Flow snapshot fields", () => {
  const flow = flowFromIssue(7, json("gh-issue-view-flow.json"));
  assert.deepEqual(flow, {
    id: 7, kind: "fix", status: "active", stage: "diagnose", diagnosis: false,
    title: "greet.mjs --times 3 只打印 2 行，不带 --times 时什么都不打印",
    url: "https://github.com/allanpk716/orca-workflow-toy/issues/1",
  });
});

test("task-list --full rows → diagnose tasks with normalized status", () => {
  const result = {
    tasks: [
      { id: "task_a", task_title: "flow-7 diagnose attempt=1", status: "dispatched", result: null },
      { id: "task_b", task_title: "flowctl receipt probe", status: "completed", result: "{\"outcome\":\"succeeded\"}" },
      { id: "task_c", task_title: "flow-7 diagnose attempt=2", status: "completed", result: "{\"outcome\":\"succeeded\"}" },
      { id: "task_d", task_title: "flow-7 diagnose attempt=3", status: "failed", result: "{\"outcome\":\"failed\"}" },
    ],
  };
  assert.deepEqual(flowTasks(7, result), [
    { id: "task_a", stage: "diagnose", attempt: 1, status: "active", result: null },
    { id: "task_c", stage: "diagnose", attempt: 2, status: "done", result: "{\"outcome\":\"succeeded\"}" },
    { id: "task_d", stage: "diagnose", attempt: 3, status: "failed", result: "{\"outcome\":\"failed\"}" },
  ]);
});

test("task-list title with the rebase marker → rebase task", () => {
  assert.deepEqual(flowTasks(7, {
    tasks: [
      { id: "task_pr", task_title: "flow-7 pr attempt=1", status: "completed", result: null },
      { id: "task_rebase", task_title: "flow-7 pr attempt=1 rebase", status: "completed", result: null },
    ],
  }), [
    { id: "task_pr", stage: "pr", attempt: 1, status: "done", result: null },
    { id: "task_rebase", stage: "pr", attempt: 1, rebase: true, status: "done", result: null },
  ]);
});

test("rebase dispatch uses the rebase template and a marked task title", () => {
  assert.equal(dispatchTemplate({ stage: "pr", rebase: true }), "rebase.md");
  assert.equal(dispatchTemplate({ stage: "pr" }), "pr.md");
  assert.equal(dispatchTemplate({ stage: "implement", findingsRound: 1 }), "review-fix.md");
  assert.equal(dispatchTemplate({ stage: "implement", ticket: 5 }), "ticket.md");
  assert.equal(dispatchTitle(7, { stage: "pr", rebase: true, attempt: 2 }), "flow-7 pr attempt=2 rebase");
  assert.equal(dispatchTitle(7, { stage: "pr", attempt: 1 }), "flow-7 pr attempt=1");
  assert.equal(dispatchTitle(7, { stage: "review", round: 3, attempt: 1 }), "flow-7 review attempt=1 round=3");
  assert.equal(dispatchTitle(7, { stage: "implement", ticket: 5, attempt: 2 }), "flow-7 implement attempt=2 ticket=5");
  assert.equal(dispatchTitle(7, { stage: "implement", findingsRound: 1, attempt: 1 }), "flow-7 implement attempt=1 findings=1");
  assert.equal(dispatchTitle(7, { stage: "pr", ciFix: true, attempt: 2 }), "flow-7 pr attempt=2 cifix");
});

test("run-create receipt parses result.runId and rejects result.id", () => {
  assert.deepEqual(parseRunReceipt(json("orca-run-create.json").result), { runId: "run_6dec4d2e47b7" });
  assert.throws(() => parseRunReceipt({ id: "run_6dec4d2e47b7", objective: "x" }), /no result\.runId/);
});

test("worker-start receipt parses result.runId and result.taskId", () => {
  assert.deepEqual(parseWorkerReceipt(json("orca-worker-start.json").result), {
    runId: "run_6dec4d2e47b7", taskId: "task_fa0c9c3d51db", dispatchId: "ctx_f9ebdbb52484",
  });
  assert.throws(() => parseWorkerReceipt({ runId: "run_1", dispatchId: "ctx_1" }), /no result\.taskId/);
});

test("check output with a question → messages with kind question", () => {
  const result = parseCheckOutput(text("orca-check-question.json"));
  assert.deepEqual(result, {
    type: "messages",
    messages: [{
      id: "msg_9346eab8a42a", kind: "question", type: "question",
      from: "ctx_7481dcff614a",
      text: "任务要求我执行 /implement-spec-split 320 --auto-land --parallel 2，但该技能配置了 disable-model-invocation：Skill 工具直接拒绝，并明确指示不要用其他手段复刻其流程（保留给用户显式调用）。请问怎么处理。",
    }],
  });
});

test("check output with worker_done → messages with kind worker_done", () => {
  const result = parseCheckOutput(text("orca-check-worker-done.json"));
  assert.deepEqual(result.messages, [{
    id: "msg_45df515eaf31", kind: "worker_done", type: "worker_done",
    from: "term_b36e3e7a-6d4e-4590-9723-48d01fc68875",
    text: "No-op contract probe completed. No files were modified or read. Nothing is left.",
  }]);
});

test("check timeout JSON → report_due", () => {
  assert.deepEqual(parseCheckOutput('{"ok":true,"result":{"messages":[],"timedOut":true}}'), { type: "report_due" });
});

test("check output filters keepalive lines before parsing", () => {
  assert.deepEqual(parseCheckOutput(text("orca-check-keepalive.txt")), { type: "report_due" });
  assert.deepEqual(parseCheckOutput('Wait timed out; no messages were consumed.\n'), { type: "report_due" });
});
