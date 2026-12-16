import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  DEFAULT_ROUTES_TEXT,
  DIAGNOSIS_MARKER,
  decideNext,
  flowFromIssue,
  flowTasks,
  parseCheckOutput,
  parseRunReceipt,
  parseWorkerReceipt,
  parseRoutes,
} from "../skills/flow/flowctl.mjs";

function text(name) {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

function json(name) {
  return JSON.parse(text(name));
}

function snapshot({ flow, ...overrides } = {}) {
  return {
    flow: { id: 7, kind: "fix", status: "active", stage: "diagnose", diagnosis: false, ...flow },
    tickets: [], reviews: [], pr: null, lastEvent: null,
    routes: parseRoutes(DEFAULT_ROUTES_TEXT),
    run: { id: "run_6dec4d2e47b7" }, tasks: [],
    ...overrides,
  };
}

test("fix Flow in stage:diagnose with no bound Run → bind_run", () => {
  assert.deepEqual(decideNext(snapshot({ run: null })), { type: "bind_run" });
});

test("fix Flow in stage:diagnose with the diagnosis marker → set_stage implement", () => {
  const action = decideNext(snapshot({ flow: { diagnosis: true } }));
  assert.deepEqual(action, { type: "set_stage", stage: "implement" });
});

test("fix Flow with an active diagnose task → wait", () => {
  const tasks = [{ id: "task_1", stage: "diagnose", attempt: 1, status: "active", result: null }];
  assert.deepEqual(decideNext(snapshot({ tasks })), { type: "wait" });
});

test("diagnose task completed without the marker → escalate", () => {
  const tasks = [{ id: "task_1", stage: "diagnose", attempt: 1, status: "done", result: null }];
  const action = decideNext(snapshot({ tasks }));
  assert.equal(action.type, "escalate");
  assert.match(action.message, new RegExp(`正文里没有 ${DIAGNOSIS_MARKER} 标记`));
});

test("diagnose task failed → escalate with the raw task result", () => {
  const tasks = [{ id: "task_1", stage: "diagnose", attempt: 1, status: "failed", result: '{"outcome":"failed","body":"quota exceeded"}' }];
  const action = decideNext(snapshot({ tasks }));
  assert.deepEqual(action, { type: "escalate", message: '{"outcome":"failed","body":"quota exceeded"}' });
});

test("fix Flow in stage:diagnose with no tasks → dispatch diagnose attempt 1", () => {
  const action = decideNext(snapshot());
  assert.deepEqual(action, {
    type: "dispatch", stage: "diagnose", attempt: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("stopped Flow → exit", () => {
  const action = decideNext(snapshot({ flow: { status: "stopped" } }));
  assert.deepEqual(action, { type: "exit", reason: "Flow #7 is stopped" });
});

test("stage:implement → escalate not implemented", () => {
  const action = decideNext(snapshot({ flow: { stage: "implement", diagnosis: true } }));
  assert.deepEqual(action, { type: "escalate", message: "stage:implement 尚未实现（见 #6/#8）" });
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
