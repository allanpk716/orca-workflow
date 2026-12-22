import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  decideNext,
  dispatchTemplate,
  dispatchTemplateValues,
  dispatchTitle,
  flowTasks,
  parseRetryIntents,
  parseRoutes,
  renderDispatchSpec,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

const routes = parseRoutes(ROUTE_TABLE_TEXT);
const checks = [
  {
    name: "build",
    url: "https://ci.test/actions/runs/123",
    runId: "123",
  },
];
const failedRollup = [
  {
    name: "build",
    status: "COMPLETED",
    conclusion: "FAILURE",
    detailsUrl: "https://ci.test/actions/runs/123",
    startedAt: null,
  },
];
const pr = (overrides = {}) => ({
  state: "OPEN",
  mergeable: "MERGEABLE",
  statusCheckRollup: failedRollup,
  ...overrides,
});

function snapshot({ flow, ...overrides } = {}) {
  return {
    flow: { id: 7, kind: "feature", status: "active", stage: "pr", ...flow },
    tickets: [],
    commitRefs: [],
    fixRounds: [],
    gateChoices: [],
    pendingGate: null,
    awaitHumans: [],
    designDone: true,
    changeRequested: false,
    designSessions: [],
    reviews: [],
    commits: 1,
    pr: pr(),
    supportsPullRequests: true,
    lastEvent: null,
    routes,
    run: { id: "run_1" },
    tasks: [],
    retryIntents: [],
    now: new Date("2026-12-22T12:00:00Z").getTime(),
    ...overrides,
  };
}

function task(overrides = {}) {
  return {
    id: "task_1",
    stage: "pr",
    attempt: 1,
    ciFix: true,
    status: "done",
    result: null,
    ...overrides,
  };
}

test("PR MERGEABLE 且 CI failed 时派修 CI Worker", () => {
  assert.deepEqual(decideNext(snapshot()), {
    type: "dispatch",
    stage: "pr",
    ciFix: true,
    checks,
    attempt: 1,
    route: routes.routes.implement,
  });
});

test("draft PR 维持现状：MERGEABLE 直接 finish，不等 CI 也不派修 CI", () => {
  assert.deepEqual(decideNext(snapshot({ pr: pr({ isDraft: true }) })), { type: "finish" });
  const rollup = [
    { status: "IN_PROGRESS", conclusion: null, startedAt: "2026-12-22T11:55:00Z" },
  ];
  assert.deepEqual(
    decideNext(snapshot({ pr: pr({ isDraft: true, statusCheckRollup: rollup }) })),
    { type: "finish" },
  );
});

test("PR MERGEABLE 且 CI failed 时先等活跃的初次 PR Worker，不并发派修 CI", () => {
  assert.deepEqual(decideNext(snapshot({
    tasks: [{ id: "task_pr", stage: "pr", attempt: 1, status: "active", result: null }],
  })), { type: "wait" });
});

test("CI running 时每 60 秒重查，超过 60 分钟才 finish", () => {
  const now = new Date("2026-12-22T12:00:00Z").getTime();
  const rollup = [
    { status: "IN_PROGRESS", conclusion: null, startedAt: new Date(now - 59 * 60_000).toISOString() },
  ];
  assert.deepEqual(decideNext(snapshot({ pr: pr({ statusCheckRollup: rollup }) })), {
    type: "wait",
    reason: "ci",
    waitMs: 60_000,
  });

  const stale = [
    { status: "IN_PROGRESS", conclusion: null, startedAt: new Date(now - 60_001_000).toISOString() },
  ];
  assert.deepEqual(decideNext(snapshot({ pr: pr({ statusCheckRollup: stale }), now })), { type: "finish" });

  const noStartedAt = [{ status: "IN_PROGRESS", conclusion: null, startedAt: null }];
  assert.deepEqual(
    decideNext(snapshot({ pr: pr({ statusCheckRollup: noStartedAt }), now })),
    { type: "wait", reason: "ci", waitMs: 60_000 },
  );

  const zeroValueStartedAt = [{ status: "IN_PROGRESS", conclusion: null, startedAt: "0001-01-01T00:00:00Z" }];
  assert.deepEqual(
    decideNext(snapshot({ pr: pr({ statusCheckRollup: zeroValueStartedAt }), now })),
    { type: "wait", reason: "ci", waitMs: 60_000 },
  );

  const mixed = [
    { conclusion: "SUCCESS", state: "SUCCESS", startedAt: new Date(now - 2 * 60 * 60_000).toISOString() },
    { status: "IN_PROGRESS", conclusion: null, startedAt: new Date(now - 5 * 60_000).toISOString() },
  ];
  assert.deepEqual(decideNext(snapshot({ pr: pr({ statusCheckRollup: mixed }), now })), {
    type: "wait",
    reason: "ci",
    waitMs: 60_000,
  });
});

test("CI running 时活跃修 CI Worker 先过卡死检测，不再先等 CI", () => {
  const now = new Date("2026-12-22T12:00:00Z").getTime();
  const rollup = [
    { status: "IN_PROGRESS", conclusion: null, startedAt: new Date(now - 5 * 60_000).toISOString() },
  ];
  assert.deepEqual(decideNext(snapshot({
    tasks: [task({ status: "active" })],
    pr: pr({ statusCheckRollup: rollup }),
    now,
  })), { type: "wait" });
  assert.deepEqual(decideNext(snapshot({
    tasks: [task({
      id: "task_stale",
      status: "active",
      lastOutputAt: now - 3 * 60 * 60_000,
      dispatchId: "dispatch_1",
    })],
    pr: pr({ statusCheckRollup: rollup }),
    now,
  })), {
    type: "stop_worker",
    taskId: "task_stale",
    dispatchId: "dispatch_1",
    reason: "Worker 已 180 分钟无输出",
  });
});

test("PR 回到 MERGEABLE 且 CI failed 时活跃 rebase Worker 也先 settle", () => {
  assert.deepEqual(decideNext(snapshot({
    tasks: [{ id: "task_rebase", stage: "pr", attempt: 1, rebase: true, status: "active", result: null }],
  })), { type: "wait" });
});

test("CI green 或空 rollup 时 finish，冲突优先走 rebase，文件 Tracker 不触发修 CI", () => {
  assert.deepEqual(
    decideNext(snapshot({ pr: pr({ statusCheckRollup: [{ conclusion: "SUCCESS", state: "SUCCESS" }] }) })),
    { type: "finish" },
  );
  assert.deepEqual(decideNext(snapshot({ pr: pr({ statusCheckRollup: [] }) })), { type: "finish" });
  assert.deepEqual(decideNext(snapshot({ pr: pr({ mergeable: "CONFLICTING" }) })), {
    type: "dispatch",
    stage: "pr",
    rebase: true,
    attempt: 1,
    route: routes.routes.implement,
  });
  assert.deepEqual(decideNext(snapshot({ supportsPullRequests: false, pr: pr({ local: true, statusCheckRollup: [] }) })), {
    type: "finish",
  });
});

test("修 CI 第 1 次 done 后仍失败自动重派，第 2 次后开失败 Gate", () => {
  assert.deepEqual(decideNext(snapshot({ tasks: [task()] })), {
    type: "dispatch",
    stage: "pr",
    ciFix: true,
    checks,
    attempt: 2,
    route: routes.routes.implement,
    previous: "修 CI Worker 已结束，但 PR CI 仍失败：build",
  });

  const gate = decideNext(snapshot({ tasks: [task({ attempt: 2, id: "task_2" })] }));
  assert.equal(gate.type, "open_gate");
  assert.equal(gate.kind, "failure");
  assert.match(gate.question, /^修 CI 第 2 次失败：修 CI Worker 已结束，但 PR CI 仍失败：build/);
  assert.equal(gate.routeKey, "implement");
  assert.deepEqual(gate.retry, {
    type: "dispatch",
    stage: "pr",
    ciFix: true,
    checks,
    attempt: 3,
    route: routes.routes.implement,
    previous: "修 CI Worker 已结束，但 PR CI 仍失败：build",
  });
});

test("修 CI Worker failed 时第 1 次带原文自动重派，重试意图可解除 Gate", () => {
  assert.deepEqual(decideNext(snapshot({ tasks: [task({ status: "failed", result: "cannot diagnose" })] })), {
    type: "dispatch",
    stage: "pr",
    ciFix: true,
    checks,
    attempt: 2,
    route: routes.routes.implement,
    previous: "cannot diagnose",
  });
});

test("修 CI 任务标题和重试意图标记都能往返解析", () => {
  assert.deepEqual(flowTasks(7, { tasks: [
    { id: "task_1", task_title: "flow-7 pr attempt=2 cifix", status: "completed", result: null },
  ] }), [
    { id: "task_1", stage: "pr", attempt: 2, ciFix: true, status: "done", result: null },
  ]);
  const intents = parseRetryIntents([
    { body: "<!-- flow:gate-retry run=run_1 stage=pr cifix=true attempt=3 choice=retry -->" },
  ]);
  assert.deepEqual(intents, [
    { run: "run_1", stage: "pr", ciFix: true, attempt: 3, choice: "retry" },
  ]);
  assert.deepEqual(
    decideNext(snapshot({ tasks: [task({ attempt: 2, id: "task_2" })], retryIntents: intents })),
    {
      type: "dispatch",
      stage: "pr",
      ciFix: true,
      checks,
      attempt: 3,
      route: routes.routes.implement,
      previous: "修 CI Worker 已结束，但 PR CI 仍失败：build",
    },
  );
});

test("修 CI 派发渲染失败 check、run id、日志命令和 Worker 出口", () => {
  const action = { stage: "pr", ciFix: true, attempt: 2, checks };
  const issue = { url: "https://example.test/issues/7" };
  assert.equal(dispatchTemplate(action), "ci-fix.md");
  assert.equal(dispatchTitle(7, action), "flow-7 pr attempt=2 cifix");

  const values = dispatchTemplateValues(7, issue, action, {
    repo: "git@example.test:fixture/flow.git",
    worktree: "/worktrees/flow-7",
    skipped: "无",
    pushStep: "git push --force-with-lease origin flow-7",
  });
  const template = readFileSync(new URL("../skills/flow/stages/ci-fix.md", import.meta.url), "utf8");
  const rendered = renderDispatchSpec(template, values);
  assert.ok(rendered.includes("Input: the body and comments of https://example.test/issues/7"));
  assert.ok(rendered.includes("- build — https://ci.test/actions/runs/123 — run 123"));
  assert.ok(rendered.includes("gh run view 123 --log-failed"));
  assert.match(rendered, /run the project's\s+tests/);
  assert.ok(rendered.includes("git push --force-with-lease origin flow-7"));
  assert.ok(rendered.includes("`ci-fix #7: <one-line summary>`"));
  assert.ok(rendered.includes("at most 3 minutes"));
  assert.equal(rendered.includes("{{ISSUE_URL}}"), false);
  assert.equal(rendered.includes("，"), false);
  assert.equal(rendered.includes("；"), false);
  assert.equal(rendered.includes("{{CI_CHECKS}}"), false);
  assert.equal(rendered.includes("{{CI_LOG_COMMANDS}}"), false);
});

test("同一 run 的多个失败 job 只列一条拉日志命令", () => {
  const action = {
    stage: "pr",
    ciFix: true,
    attempt: 1,
    checks: [
      { name: "unit", url: "https://ci.test/actions/runs/123/job/1", runId: "123" },
      { name: "lint", url: "https://ci.test/actions/runs/123/job/2", runId: "123" },
    ],
  };
  const values = dispatchTemplateValues(7, { url: "https://example.test/issues/7" }, action, {
    repo: "git@example.test:fixture/flow.git",
    worktree: "/worktrees/flow-7",
    skipped: "无",
  });
  assert.equal(values.CI_LOG_COMMANDS, "gh run view 123 --log-failed");
  assert.ok(values.CI_CHECKS.includes("unit"));
  assert.ok(values.CI_CHECKS.includes("lint"));
});

test("PR Worker 创建 PR 后也等待 check 出现", () => {
  const issue = { url: "https://example.test/issues/7" };
  const values = dispatchTemplateValues(7, issue, { stage: "pr", attempt: 1 }, {
    repo: "git@example.test:fixture/flow.git",
    worktree: "/worktrees/flow-7",
    skipped: "无",
  });
  const template = readFileSync(new URL("../skills/flow/stages/pr.md", import.meta.url), "utf8");
  const rendered = renderDispatchSpec(template, values);
  assert.ok(rendered.includes("gh pr checks"));
  assert.ok(rendered.includes("at most 3 minutes"));
  assert.equal(rendered.includes("，最多 3 分钟"), false);
});

test("coordinator.md 写明带 waitMs 的 CI 等待命令", () => {
  const script = readFileSync(new URL("../skills/flow/coordinator.md", import.meta.url), "utf8");
  assert.match(script, /If `wait`\s+has `waitMs`, run `flowctl wait <ID> --wait-ms <waitMs>`/);
});
