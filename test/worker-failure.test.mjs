import assert from "node:assert/strict";
import test from "node:test";

import {
  FATAL_QUIET_MS,
  FAILURE_OPTIONS_STAGE,
  STALL_MS,
  decideNext,
  parseRetryIntents,
  parseRoutes,
  progressReport,
  resolveGatePlan,
  skipCascade,
  withWorkerState,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

const routes = parseRoutes(ROUTE_TABLE_TEXT);
const now = 1_700_000_000_000;
const ticketFailureOptions = [
  { id: "retry", label: "再试一次" },
  { id: "reroute", label: "先改 Route 再试" },
  { id: "skip", label: "放下 #5，其他票继续" },
];

function ticket(number, overrides = {}) {
  return { number, state: "open", skipped: false, blockedBy: [], ...overrides };
}

function snapshot({ flow, ...overrides } = {}) {
  return {
    flow: { id: 7, kind: "feature", status: "active", stage: "implement", ...flow },
    tickets: [], commitRefs: [], fixRounds: [], gateChoices: [], pendingGate: null,
    designDone: false, designSessions: [], reviews: [], commits: 0, pr: null,
    lastEvent: null, routes, run: { id: "run_1" }, tasks: [], now, ...overrides,
  };
}

function task(overrides = {}) {
  return {
    id: "task_1", stage: "implement", ticket: 5, attempt: 1,
    status: "failed", result: "worker crashed", ...overrides,
  };
}

test("票实现第 1 次失败 → 同参数重派第 2 次并带 previous", () => {
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)], tasks: [task({ status: "failed", result: "worker crashed" })],
  })), {
    type: "dispatch", stage: "implement", ticket: 5, attempt: 2,
    route: routes.routes.implement, previous: "worker crashed",
  });
});

test("票实现第 2 次仍失败 → 打开失败 Gate，可重试到第 3 次", () => {
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)], tasks: [task({ attempt: 2, result: "worker crashed" })],
  })), {
    type: "open_gate", kind: "failure",
    question: "票 #5 实现 第 2 次失败：worker crashed\n系统建议：再试一次",
    options: ticketFailureOptions, routeKey: "implement", ticket: 5,
    retry: { type: "dispatch", stage: "implement", ticket: 5, attempt: 3, route: routes.routes.implement, previous: "worker crashed" },
  });
});

test("失败 Gate 的 skip 文案写明连带放下的票", () => {
  const action = decideNext(snapshot({
    tickets: [ticket(5), ticket(6, { blockedBy: [5] }), ticket(7, { blockedBy: [6] })],
    tasks: [task({ attempt: 2 })],
  }));
  assert.deepEqual(action.options, [
    { id: "retry", label: "再试一次" },
    { id: "reroute", label: "先改 Route 再试" },
    { id: "skip", label: "放下 #5（连带放下 #6、#7），其他票继续" },
  ]);
});

test("失败 Gate 的 skip 文案在无下游票时写明当前票", () => {
  const action = decideNext(snapshot({ tickets: [ticket(5)], tasks: [task({ attempt: 2 })] }));
  assert.equal(action.options.find((option) => option.id === "skip")?.label, "放下 #5，其他票继续");
});

test("已有 pending Gate 时失败 Gate 变为 await_gate 并带 gateId", () => {
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)], tasks: [task({ attempt: 2 })], pendingGate: { id: "gate_9" },
  })), {
    type: "await_gate", gateId: "gate_9", kind: "failure",
    question: "票 #5 实现 第 2 次失败：worker crashed\n系统建议：再试一次",
    options: ticketFailureOptions, routeKey: "implement", ticket: 5,
    retry: { type: "dispatch", stage: "implement", ticket: 5, attempt: 3, route: routes.routes.implement, previous: "worker crashed" },
  });
});

test("parseRetryIntents 从 Flow 评论读出重试意图", () => {
  const body = [
    "<!-- flow:gate-retry run=run_1 stage=implement ticket=5 attempt=3 choice=retry -->",
    "用户选择：再试一次；已记录重试意图，排队时不重复询问。",
  ].join("\n");
  assert.deepEqual(parseRetryIntents([{ body }]), [
    { run: "run_1", stage: "implement", ticket: 5, attempt: 3, choice: "retry" },
  ]);
  assert.deepEqual(
    parseRetryIntents([{ body: "<!-- flow:gate-retry run=run_1 stage=review round=2 attempt=1 choice=reroute -->" }]),
    [{ run: "run_1", stage: "review", round: 2, attempt: 1, choice: "reroute" }],
  );
  assert.deepEqual(parseRetryIntents([{ body: "<!-- flow:gate round=2 choice=fix -->" }]), []);
});

test("失败 Gate 已记录 retry 意图时直接重派，不再重复开 Gate", () => {
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({ attempt: 2, result: "worker crashed" })],
    retryIntents: [{ run: "run_1", stage: "implement", ticket: 5, attempt: 3, choice: "retry" }],
  })), {
    type: "dispatch", stage: "implement", ticket: 5, attempt: 3,
    route: routes.routes.implement, previous: "worker crashed",
  });
});

test("retry 意图只匹配同一 Run、同一单元的下一次 attempt", () => {
  for (const overrides of [
    { run: "run_2" },
    { attempt: 4 },
    { ticket: 6 },
    { stage: "review" },
  ]) {
    const action = decideNext(snapshot({
      tickets: [ticket(5)],
      tasks: [task({ attempt: 2, result: "worker crashed" })],
      retryIntents: [{ run: "run_1", stage: "implement", ticket: 5, attempt: 3, choice: "retry", ...overrides }],
    }));
    assert.equal(action.type, "open_gate", `intent ${JSON.stringify(overrides)} should not match`);
  }
});

test("全局排队时带 retry 意图的 next 返回 wait，不返回 await_gate", () => {
  const action = decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({ attempt: 2, result: "worker crashed" })],
    retryIntents: [{ run: "run_1", stage: "implement", ticket: 5, attempt: 3, choice: "retry" }],
    globalWorkers: { running: 1, limit: 1, full: true },
  }));
  assert.deepEqual(action, {
    type: "wait", reason: "global_worker_limit", running: 1, limit: 1, retryAfterMs: 15_000,
  });
});

test("retry 意图已记录但 Gate 还没 resolve 时，next 按过时 Gate 放行，不重复询问", () => {
  const action = decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({ attempt: 2, result: "worker crashed" })],
    pendingGate: { id: "gate_9" },
    retryIntents: [{ run: "run_1", stage: "implement", ticket: 5, attempt: 3, choice: "retry" }],
  }));
  assert.deepEqual(action, {
    type: "resolve_gate",
    choice: "stale",
    stale: true,
    gateId: "gate_9",
    resolution: "stale",
    say: "Gate 已过时（情况已变化），已继续",
  });
});

test("额度错误第 1 次失败也直接打开 Gate，不自动重试", () => {
  for (const result of ["usage limit exceeded", "quota exceeded"]) {
    const action = decideNext(snapshot({ tickets: [ticket(5)], tasks: [task({ result })] }));
    assert.equal(action.type, "open_gate");
    assert.equal(action.kind, "failure");
    assert.match(action.question, /额度用尽，未自动重试/);
    assert.match(action.question, /系统建议：等一会儿再重试/);
    assert.equal(action.retry.attempt, 2);
  }
});

test("stalled：无输出 16 分钟或 Worker 已退出则停止，14 分钟或无 Worker 信息则等待", () => {
  const active = { status: "active" };
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)], tasks: [task({ ...active, lastOutputAt: now - STALL_MS - 60_000, dispatchId: "dispatch_1" })],
  })), { type: "stop_worker", taskId: "task_1", dispatchId: "dispatch_1", reason: "Worker 已 16 分钟无输出" });
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)], tasks: [task({ ...active, lastOutputAt: now - 14 * 60_000 })],
  })), { type: "wait" });
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)], tasks: [task({ ...active, liveness: "exited", dispatchId: "dispatch_1" })],
  })), { type: "stop_worker", taskId: "task_1", dispatchId: "dispatch_1", reason: "Worker 进程已退出但任务仍是 active" });
  assert.deepEqual(decideNext(snapshot({ tickets: [ticket(5)], tasks: [task(active)] })), { type: "wait" });
});

test("fatal provider errors stop the worker only after a quiet minute", () => {
  const authScreen = [
    "Pi worker started",
    "",
    '\u001B[31m401 {"type":"error","error":{"type":"authentication_error","message":"invalid api key"}}\u001B[0m',
    "",
  ].join("\n");
  const quietFor = FATAL_QUIET_MS + 1_000;
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({
      status: "active",
      lastOutputAt: now - quietFor,
      dispatchId: "dispatch_1",
      screen: authScreen,
    })],
  })), {
    type: "stop_worker",
    taskId: "task_1",
    dispatchId: "dispatch_1",
    reason: "Worker 遇到厂商认证错误（401 invalid api key），请检查该 Route 的 key",
  });

  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({
      status: "active",
      lastOutputAt: now - 10_000,
      dispatchId: "dispatch_1",
      screen: authScreen,
    })],
  })), { type: "wait" });

  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({
      status: "active",
      dispatchId: "dispatch_1",
      screen: authScreen,
    })],
  })), { type: "wait" });

  const noisyScreen = [
    "request took 402ms",
    "PR #402",
    "expect(res.status).toBe(401) // unauthorized",
  ].join("\n");
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({
      status: "active",
      lastOutputAt: now - quietFor,
      dispatchId: "dispatch_1",
      screen: noisyScreen,
    })],
  })), { type: "wait" });

  const balanceScreen =
    '402 {"type":"error","error":{"type":"insufficient_balance_error","message":"insufficient balance (1008)"}}';
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({
      status: "active",
      lastOutputAt: now - quietFor,
      dispatchId: "dispatch_1",
      screen: balanceScreen,
    })],
  })), {
    type: "stop_worker",
    taskId: "task_1",
    dispatchId: "dispatch_1",
    reason: "Worker 遇到厂商余额错误（insufficient balance），请检查该 Route 的账户余额",
  });

  const outsideWindow = [
    "401 authentication_error",
    ...Array.from({ length: 14 }, (_, index) => `normal output ${index}`),
  ].join("\n");
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({
      status: "active",
      lastOutputAt: now - quietFor,
      dispatchId: "dispatch_1",
      screen: outsideWindow,
    })],
  })), { type: "wait" });

  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({ status: "active", lastOutputAt: now - 14 * 60_000, screen: "normal output" })],
  })), { type: "wait" });
});

test("fatal provider errors match folded lines in terminal tail and prefer tail over preview", () => {
  const realPiTail = [
    "只回复 OK",
    "",
    '\u001B[31mError: 401 {"type":"error","error":{"type":"authentication_error",' +
      '"message":"invalid api ',
    'key"},"request_id":"077d1fed11684b440d08a1fb92b9126a"}\u001B[0m',
    " If this looks like a pi bug, use /bug to send a report to the developers.",
    "──────────────",
    "──────────────",
    "/private/tmp",
    "1 0.2%/1.0M (auto)            (minimax) MiniMax-M4 • medium",
  ].join("\n");
  const preview = [
    "1 0.2%/1.0M (auto)            (minimax) MiniMax-M4 • medium",
    "/private/tmp",
    "──────────────",
    "──────────────",
  ].join("\n");

  const action = decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({
      status: "active",
      lastOutputAt: now - 61_000,
      dispatchId: "dispatch_1",
      screen: preview,
      tail: realPiTail,
    })],
  }));
  assert.equal(action.type, "stop_worker");
  assert.match(action.reason, /401/);

  const foldedTail = [
    'Error: 401 {"message":"invalid api ',
    'key"}',
  ].join("\n");
  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({
      status: "active",
      lastOutputAt: now - 61_000,
      dispatchId: "dispatch_1",
      tail: foldedTail,
    })],
  })), {
    type: "stop_worker",
    taskId: "task_1",
    dispatchId: "dispatch_1",
    reason: "Worker 遇到厂商认证错误（401 invalid api key），请检查该 Route 的 key",
  });

  assert.deepEqual(decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({
      status: "active",
      lastOutputAt: now - 61_000,
      dispatchId: "dispatch_1",
      tail: "request took 402ms",
    })],
  })), { type: "wait" });
});

test("fatal provider failures open a human Gate instead of auto retrying", () => {
  const result = [
    "fatal-provider：Worker 遇到厂商认证错误（401 invalid api key），请检查该 Route 的 key",
    "屏幕末尾：401 invalid api key",
  ].join("；");
  const action = decideNext(snapshot({ tickets: [ticket(5)], tasks: [task({ result })] }));

  assert.equal(action.type, "open_gate");
  assert.equal(action.kind, "failure");
  assert.match(action.question, /票 #5 实现 第 1 次失败（厂商错误，需人工处理）/);
  assert.match(action.question, /Stage：implement/);
  assert.match(action.question, /Route：claude \/ opus \/ high/);
  assert.match(action.question, /原因：fatal-provider：Worker 遇到厂商认证错误（401 invalid api key）/);
  assert.match(action.question, /系统建议：修好 key 后用 \/flow resume 7 继续/);
});

test("产出不合约定按失败处理：各工作单元第 1 次重派", () => {
  const cases = [
    [snapshot({ tickets: [ticket(5)], tasks: [task({ status: "done", result: null })] }), { type: "dispatch", stage: "implement", ticket: 5, attempt: 2 }],
    [snapshot({ flow: { kind: "fix", stage: "diagnose" }, tasks: [{ id: "task_1", stage: "diagnose", attempt: 1, status: "done" }] }), { type: "dispatch", stage: "diagnose", attempt: 2 }],
    [snapshot({ flow: { kind: "fix", stage: "review" }, tasks: [{ id: "task_1", stage: "review", round: 1, attempt: 1, status: "done" }] }), { type: "dispatch", stage: "review", round: 1, attempt: 2 }],
    [snapshot({ flow: { kind: "fix", stage: "review" }, reviews: [{ round: 1, findings: 2, tradeoff: false }], tasks: [{ id: "task_1", stage: "implement", findingsRound: 1, attempt: 1, status: "done" }] }), { type: "dispatch", stage: "implement", findingsRound: 1, attempt: 2 }],
    [snapshot({ flow: { kind: "fix", stage: "pr" }, tasks: [{ id: "task_1", stage: "pr", attempt: 1, status: "done" }] }), { type: "dispatch", stage: "pr", attempt: 2 }],
  ];
  for (const [input, expected] of cases) {
    const action = decideNext(input);
    assert.equal(action.type, "dispatch");
    assert.equal(action.attempt, 2);
    assert.deepEqual(Object.fromEntries(Object.entries(action).filter(([key]) => key !== "route" && key !== "previous")), expected);
    assert.match(action.previous, /已结束|没有/);
  }
});

test("票实现产出不合约定第 2 次仍不合约定 → 失败 Gate", () => {
  const action = decideNext(snapshot({
    tickets: [ticket(5)], tasks: [task({ attempt: 2, status: "done", result: null })],
  }));
  assert.equal(action.type, "open_gate");
  assert.equal(action.kind, "failure");
  assert.match(action.question, /票 #5 实现 第 2 次失败/);
  assert.match(action.question, /系统建议：再试一次$/);
  assert.match(action.question, /flow 分支上没有新提交/);
});

test("非票单元第 2 次失败 → Stage 失败选项和对应 routeKey", () => {
  const cases = [
    ["diagnose", "diagnose"],
    ["review", "review"],
    ["pr", "implement"],
  ];
  for (const [stage, routeKey] of cases) {
    const action = decideNext(snapshot({
      flow: { kind: "fix", stage }, tasks: [{ id: "task_1", stage, attempt: 2, status: "failed", result: "worker crashed" }],
    }));
    assert.deepEqual(action, {
      type: "open_gate", kind: "failure",
      question: `${stage === "diagnose" ? "诊断" : stage === "review" ? "审查第 1 轮" : "PR"} 第 2 次失败：worker crashed\n系统建议：再试一次`,
      options: FAILURE_OPTIONS_STAGE, routeKey, retry: {
        type: "dispatch", stage, ...(stage === "review" ? { round: 1 } : {}), attempt: 3,
        route: routes.routes[routeKey], previous: "worker crashed",
      },
    });
  }
});

test("skipCascade：放下票时连带仍 open 的整条阻塞链", () => {
  const tickets = [
    ticket(5), ticket(6, { blockedBy: [5] }), ticket(7, { blockedBy: [6] }),
    ticket(8), ticket(9, { state: "closed", blockedBy: [5] }),
  ];
  assert.deepEqual(skipCascade(tickets, 5), [5, 6, 7]);
});

test("放下票后其他票继续；全部放下则进入 review", () => {
  const tickets = [
    ticket(5, { skipped: true }), ticket(6, { skipped: true }), ticket(7, { skipped: true }), ticket(8),
  ];
  assert.deepEqual(decideNext(snapshot({ tickets })), {
    type: "dispatch", stage: "implement", ticket: 8, attempt: 1, route: routes.routes.implement,
  });
  assert.deepEqual(decideNext(snapshot({ tickets: tickets.map((entry) => ({ ...entry, skipped: true })) })), { type: "set_stage", stage: "review" });
});

test("resume 到新 Run 时任务为空 → attempt 从 1 重新开始", () => {
  assert.deepEqual(decideNext(snapshot({ tickets: [ticket(5)], run: { id: "run_2" }, tasks: [] })), {
    type: "dispatch", stage: "implement", ticket: 5, attempt: 1, route: routes.routes.implement,
  });
});

test("同一工作单元有多个任务时以 attempt 最大的任务为 last", () => {
  const action = decideNext(snapshot({
    tickets: [ticket(5)],
    tasks: [task({ attempt: 2, status: "failed", result: "worker crashed" }), task({ id: "task_2", attempt: 3, status: "done", result: null })],
  }));
  assert.equal(action.type, "open_gate");
  assert.match(action.question, /票 #5 实现 第 3 次失败/);
  assert.match(action.question, /没有引用 #5 的提交/);
});

test("withWorkerState：按 taskId 和 terminal handle 关联 Worker 状态", () => {
  const tasks = [{ id: "task_1", status: "active" }, { id: "task_2", status: "active" }];
  const workerList = {
    workers: [{
      dispatchId: "dispatch_1", taskId: "task_1", state: "dispatched",
      liveness: "running", terminal: "term_1", workspace: "repo::/worktrees/flow-7",
    }],
  };
  const terminalList = {
    terminals: [{ handle: "term_1", lastOutputAt: 123, preview: "$ ready", verdict: "live" }],
  };
  assert.deepEqual(withWorkerState(tasks, workerList, terminalList), [
    { id: "task_1", status: "active", dispatchId: "dispatch_1", liveness: "running", lastOutputAt: 123, screen: "$ ready" },
    { id: "task_2", status: "active" },
  ]);
});

test("失败 Gate 选项 id：票是 retry/reroute/skip，非票单元是 retry/reroute/stop", () => {
  assert.deepEqual(ticketFailureOptions.map((option) => option.id), ["retry", "reroute", "skip"]);
  assert.deepEqual(FAILURE_OPTIONS_STAGE.map((option) => option.id), ["retry", "reroute", "stop"]);
});

test("resolve_gate：过时 Gate 直接 resolve，真没有待决 Gate 仍报错", () => {
  const movedOn = snapshot({
    tickets: [ticket(5, { state: "closed" }), ticket(8, { blockedBy: [5] })],
  });
  assert.deepEqual(resolveGatePlan({ ...movedOn, pendingGate: { id: "gate_9" } }, "retry"), {
    stale: true, gateId: "gate_9", resolution: "stale", say: "Gate 已过时（情况已变化），已继续",
  });
  assert.deepEqual(resolveGatePlan(movedOn, "retry"), { error: "当前没有待决的 Gate" });
});

test("resolve_gate：人工票通知集合变化时不误判待决 Gate 过时", () => {
  const plan = resolveGatePlan(snapshot({
    tickets: [ticket(61), ticket(60, { human: true, state: "closed" }), ticket(65, { human: true })],
    tasks: [task({ ticket: 61, attempt: 2 })],
    awaitHumans: [{ tickets: [60, 65], createdAt: now - 2 * 60 * 60_000 }],
    pendingGate: { id: "gate_9", createdAt: now - 2 * 60 * 60_000 },
  }), "retry");

  assert.equal(plan.error, undefined);
  assert.equal(plan.stale, undefined);
  assert.equal(plan.choice, "retry");
  assert.equal(plan.gate.type, "await_gate");
  assert.equal(plan.gate.gateId, "gate_9");
});

test("next：有效 Gate 期间人工票集合变化时先 notify_human，不判过时", () => {
  const state = snapshot({
    tickets: [ticket(61), ticket(60, { human: true, state: "closed" }), ticket(65, { human: true })],
    tasks: [task({ ticket: 61, attempt: 2 })],
    awaitHumans: [{ tickets: [60, 65], createdAt: now - 2 * 60 * 60_000 }],
    pendingGate: { id: "gate_9", createdAt: now - 2 * 60 * 60_000 },
  });

  const action = decideNext(state);
  assert.notEqual(action.type, "resolve_gate");
  assert.notEqual(action.choice, "stale");
  assert.deepEqual(action, { type: "notify_human", tickets: [65], blocked: [] });

  state.awaitHumans.push({ tickets: [65], createdAt: now - 60 * 60_000 });
  assert.equal(decideNext(state).type, "await_gate");
});

test("next：过时 Gate 先 resolve，进度不再显示等待 Gate", () => {
  const state = snapshot({
    tickets: [ticket(61, { state: "closed" }), ticket(62)],
    pendingGate: {
      id: "gate_old",
      question: "票 #61 实现 第 2 次失败：boom",
      createdAt: now - 8 * 60 * 60_000,
    },
  });

  assert.deepEqual(decideNext(state), {
    type: "resolve_gate",
    choice: "stale",
    stale: true,
    gateId: "gate_old",
    resolution: "stale",
    say: "Gate 已过时（情况已变化），已继续",
  });

  const report = progressReport({ ...state, pendingGate: null });
  assert.doesNotMatch(report.text, /等待你：Gate/);
  assert.match(report.text, /#61 已完成、#62 待做/);
  assert.deepEqual(decideNext({ ...state, pendingGate: null }), {
    type: "dispatch", stage: "implement", ticket: 62, attempt: 1, route: routes.routes.implement,
  });
});
