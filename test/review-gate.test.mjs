import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_ROUTES_TEXT,
  FAILURE_OPTIONS_STAGE,
  GATE_OPTIONS,
  decideNext,
  flowTasks,
  parseGateMarkers,
  parseReviewMarkers,
  parseRoutes,
} from "../skills/flow/flowctl.mjs";

function snapshot({ flow, ...overrides } = {}) {
  return {
    flow: { id: 7, kind: "fix", status: "active", stage: "review", diagnosis: true, ...flow },
    tickets: [], reviews: [], commits: 1, commitRefs: [], fixRounds: [],
    gateChoices: [], pendingGate: null, pr: null, lastEvent: null,
    routes: parseRoutes(DEFAULT_ROUTES_TEXT), run: { id: "run_1" }, tasks: [],
    ...overrides,
  };
}

function review(round, findings, tradeoff = false, url = null) {
  return { round, findings, tradeoff, url };
}

function task(stage, status, result = null, extra = {}) {
  return { id: `task_${stage}_${status}`, stage, attempt: 1, status, result, ...extra };
}

test("第 1 轮 findings>0 → 派发第 1 轮修复", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [review(1, 2)], tasks: [task("review", "done")],
  })), {
    type: "dispatch", stage: "implement", attempt: 1, findingsRound: 1,
    route: { agent: "codex", model: "glm-5.3", effort: "high" },
  });
});

test("第 1 轮修复任务 active/done/failed 的三种结果", () => {
  const fixTask = (status, result = null) => task("implement", status, result, { findingsRound: 1 });
  assert.deepEqual(decideNext(snapshot({ reviews: [review(1, 2)], tasks: [fixTask("active")] })), { type: "wait" });
  const invalid = decideNext(snapshot({ reviews: [review(1, 2)], tasks: [fixTask("done")] }));
  assert.deepEqual(invalid, {
    type: "dispatch", stage: "implement", findingsRound: 1, attempt: 2,
    route: parseRoutes(DEFAULT_ROUTES_TEXT).routes.implement,
    previous: "第 1 轮修复 Worker 已结束，但 flow-7 上没有 review-fix round=1 的提交",
  });
  assert.equal(decideNext(snapshot({ reviews: [review(1, 2)], tasks: [fixTask("failed", "quota exceeded")] })).type, "open_gate");
});

test("第 1 轮修复第 2 次失败 → 失败 Gate", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [review(1, 2)], tasks: [task("implement", "failed", "worker crashed", { findingsRound: 1, attempt: 2 })],
  })), {
    type: "open_gate", kind: "failure", question: "第 1 轮修复 第 2 次失败：worker crashed",
    options: FAILURE_OPTIONS_STAGE, routeKey: "implement",
    retry: { type: "dispatch", stage: "implement", findingsRound: 1, attempt: 3, route: parseRoutes(DEFAULT_ROUTES_TEXT).routes.implement, previous: "worker crashed" },
  });
});

test("第 1 轮修复提交后 → 派发第 2 轮审查；第 2 轮审查 active → wait", () => {
  assert.deepEqual(decideNext(snapshot({ reviews: [review(1, 2)], fixRounds: [1] })), {
    type: "dispatch", stage: "review", attempt: 1, round: 2,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
  assert.deepEqual(decideNext(snapshot({
    reviews: [review(1, 2)], fixRounds: [1], tasks: [task("review", "active", null, { round: 2 })],
  })), { type: "wait" });
});

test("第 2 轮审查任务 done 但没有 round=2 标记 → retry attempt 2", () => {
  const action = decideNext(snapshot({
    reviews: [review(1, 2)], fixRounds: [1], tasks: [task("review", "done", null, { round: 2 })],
  }));
  assert.deepEqual(action, {
    type: "dispatch", stage: "review", round: 2, attempt: 2,
    route: parseRoutes(DEFAULT_ROUTES_TEXT).routes.review,
    previous: "审查 Worker 已结束，但评论里没有 flow:review round=2 标记",
  });
});

test("第 2 轮 findings=0 → 进入 pr", () => {
  assert.deepEqual(decideNext(snapshot({ reviews: [review(2, 0)], fixRounds: [1] })), {
    type: "set_stage", stage: "pr",
  });
});

test("第 2 轮仍有 findings 且没有 pending Gate → open_gate", () => {
  const action = decideNext(snapshot({
    reviews: [review(2, 3, false, "https://example.test/comments/8")], fixRounds: [1],
  }));
  assert.deepEqual(action, {
    type: "open_gate", kind: "review", round: 2,
    question: "审查第 2 轮后仍有 3 条 findings：https://example.test/comments/8",
    options: GATE_OPTIONS,
  });
  assert.deepEqual(GATE_OPTIONS, [
    { id: "pr", label: "带遗留 findings 开 PR" },
    { id: "fix", label: "再修一轮" },
    { id: "stop", label: "停止" },
  ]);
});

test("第 2 轮仍有 findings 且已有 pending Gate → await_gate", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [review(2, 3)], fixRounds: [1], pendingGate: { id: "gate_1" },
  })), {
    type: "await_gate", gateId: "gate_1", kind: "review", round: 2,
    question: "审查第 2 轮后仍有 3 条 findings", options: GATE_OPTIONS,
  });
});

test("第 1 轮 tradeoff=yes → 直接 open_gate", () => {
  assert.deepEqual(decideNext(snapshot({ reviews: [review(1, 0, true)] })), {
    type: "open_gate", kind: "review", round: 1,
    question: "审查第 1 轮标记需要人取舍", options: GATE_OPTIONS,
  });
});

test("Gate 选择 pr/fix/stop 的后续状态", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [review(2, 1)], gateChoices: [{ round: 2, choice: "pr" }],
  })), { type: "set_stage", stage: "pr" });
  assert.deepEqual(decideNext(snapshot({
    reviews: [review(2, 1)], gateChoices: [{ round: 2, choice: "fix" }],
  })), {
    type: "dispatch", stage: "implement", attempt: 1, findingsRound: 2,
    route: { agent: "codex", model: "glm-5.3", effort: "high" },
  });
  assert.deepEqual(decideNext(snapshot({
    reviews: [review(2, 1)], gateChoices: [{ round: 2, choice: "fix" }], fixRounds: [1, 2],
  })), {
    type: "dispatch", stage: "review", attempt: 1, round: 3,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
  assert.deepEqual(decideNext(snapshot({ flow: { status: "stopped" } })), {
    type: "exit", reason: "Flow #7 is stopped",
  });
});

test("旧轮次已完成审查任务不影响第 2 轮判断", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [review(2, 1)], gateChoices: [{ round: 2, choice: "fix" }],
    tasks: [task("review", "done", null, { round: 1 })],
  })).findingsRound, 2);
});

test("flowTasks 解析 round/findings 尾段，gate 任务被丢弃", () => {
  const tasks = flowTasks(7, { tasks: [
    { id: "task_review", task_title: "flow-7 review attempt=1 round=2", status: "completed", result: null },
    { id: "task_fix", task_title: "flow-7 implement attempt=1 findings=3", status: "completed", result: null },
    { id: "task_gate", task_title: "flow-7 gate round=2", status: "dispatched", result: null },
    { id: "task_failure_gate", task_title: "flow-7 gate failure", status: "dispatched", result: null },
    { id: "task_old", task_title: "flow-7 review attempt=1", status: "completed", result: null },
  ] });
  assert.equal(tasks.find((entry) => entry.id === "task_review").round, 2);
  assert.equal(tasks.find((entry) => entry.id === "task_fix").findingsRound, 3);
  assert.equal(tasks.some((entry) => entry.id === "task_gate" || entry.id === "task_failure_gate"), false);
  assert.equal(tasks.find((entry) => entry.id === "task_old").round, undefined);
  assert.equal(tasks.some((entry) => ["diagnose", "implement", "review", "pr"].includes(entry.stage)), true);
});

test("审查标记与 Gate 决定标记都能解析（gate-open 旧标记被忽略）并保留评论 URL", () => {
  assert.deepEqual(parseReviewMarkers([
    { body: "<!-- flow:review round=2 findings=1 tradeoff=no -->\n- x", url: "https://example.test/c/8" },
  ]), [{ round: 2, findings: 1, tradeoff: false, url: "https://example.test/c/8" }]);
  assert.deepEqual(parseGateMarkers([
    { body: "<!-- flow:gate-open round=2 -->", url: "https://example.test/c/9" },
    { body: "<!-- flow:gate round=2 choice=fix -->\n用户选择：再修一轮", url: "https://example.test/c/10" },
  ]), [
    { round: 2, choice: "fix", url: "https://example.test/c/10" },
  ]);
});
