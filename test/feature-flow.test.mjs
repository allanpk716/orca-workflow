import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_ROUTES_TEXT,
  decideNext,
  designState,
  flowTasks,
  parseRoutes,
  ticketOrder,
  ticketsFromGraphql,
} from "../skills/flow/flowctl.mjs";

const routes = parseRoutes(DEFAULT_ROUTES_TEXT);

function ticket(number, overrides = {}) {
  return { number, state: "open", skipped: false, blockedBy: [], ...overrides };
}

function snapshot({ flow, ...overrides } = {}) {
  return {
    flow: { id: 7, kind: "feature", status: "active", stage: "design", ...flow },
    tickets: [], commitRefs: [], fixRounds: [], gateChoices: [], pendingGate: null,
    designDone: false, changeRequested: false, designSessions: [],
    reviews: [], commits: 0, pr: null, lastEvent: null, routes,
    run: { id: "run_1" }, tasks: [], ...overrides,
  };
}

function task(status, result = null) {
  return { id: `task_${status}`, stage: "implement", ticket: 5, attempt: 1, status, result };
}

test("ticketOrder：无依赖按编号排序", () => {
  assert.deepEqual(ticketOrder([ticket(3), ticket(1), ticket(2)]), [1, 2, 3]);
});

test("ticketOrder：链式依赖按拓扑层推进", () => {
  assert.deepEqual(ticketOrder([
    ticket(3, { blockedBy: [2] }), ticket(2, { blockedBy: [1] }), ticket(1),
  ]), [1, 2, 3]);
});

test("ticketOrder：同层按编号排序", () => {
  assert.deepEqual(ticketOrder([ticket(1), ticket(2, { blockedBy: [1] }), ticket(3)]), [1, 3, 2]);
});

test("ticketOrder：集合外 blocker 忽略，已关 blocker 仍决定层号", () => {
  assert.deepEqual(ticketOrder([ticket(1, { blockedBy: [99] })]), [1]);
  assert.deepEqual(ticketOrder([ticket(1, { state: "closed" }), ticket(2, { blockedBy: [1] })]), [1, 2]);
});

test("ticketOrder：有环返回 null", () => {
  assert.equal(ticketOrder([ticket(1, { blockedBy: [2] }), ticket(2, { blockedBy: [1] })]), null);
});

test("ticketsFromGraphql：子 issue 转为票快照", () => {
  assert.deepEqual(ticketsFromGraphql({
    data: { repository: { issue: { subIssues: { nodes: [
      { number: 1, state: "OPEN", labels: { nodes: [{ name: "flow:skipped" }] }, blockedBy: { nodes: [{ number: 2 }] } },
      { number: 2, state: "CLOSED", labels: { nodes: [] }, blockedBy: { nodes: [] } },
    ] } } } },
  }), [
    { number: 1, state: "open", skipped: true, blockedBy: [2] },
    { number: 2, state: "closed", skipped: false, blockedBy: [] },
  ]);
});

test("design：没绑定 Run 时先 bind_run", () => {
  assert.deepEqual(decideNext(snapshot({ run: null })), { type: "bind_run" });
});

test("design：design-done 优先推进到 implement", () => {
  assert.deepEqual(decideNext(snapshot({ run: null, designDone: true })), { type: "set_stage", stage: "implement" });
});

test("design：有 live session 时 wait", () => {
  assert.deepEqual(decideNext(snapshot({ designSessions: [{ handle: "term_1", reason: "initial", live: true }] })), { type: "wait" });
});

test("designState：按评论先后判定改需求与设计完成", () => {
  const comments = [
    { body: "<!-- flow:design-session handle=term_1 reason=initial -->" },
    { body: "<!-- flow:design-done -->" },
  ];
  assert.equal(designState(comments).designDone, true);
  assert.equal(designState(comments).changeRequested, false);
  comments.push({ body: "<!-- flow:change-request -->" });
  assert.equal(designState(comments).designDone, false);
  assert.equal(designState(comments).changeRequested, true);
  comments.push({ body: "<!-- flow:design-session handle=term_2 reason=change_request -->" });
  assert.equal(designState(comments).changeRequested, false);
  assert.deepEqual(designState(comments).designSessions, [
    { handle: "term_1", reason: "initial", live: false },
    { handle: "term_2", reason: "change_request", live: false },
  ]);
  comments.push({ body: "<!-- flow:design-done -->" });
  assert.equal(designState(comments).designDone, true);
});

test("design：changeRequested 时重开 Design session，旧 live session 不阻塞", () => {
  assert.deepEqual(decideNext(snapshot({ changeRequested: true })), {
    type: "launch_design", reason: "change_request",
    route: { agent: "claude", model: "opus", effort: "high" },
  });
  assert.equal(decideNext(snapshot({
    changeRequested: true, designSessions: [{ handle: "term_1", reason: "initial", live: true }],
  })).type, "launch_design");
});

test("design：有 active 实现任务时先 wait，避免并发改 worktree", () => {
  assert.deepEqual(decideNext(snapshot({ tasks: [task("active")] })), { type: "wait" });
});

test("design：没有标记时启动 initial Design session", () => {
  assert.deepEqual(decideNext(snapshot()), {
    type: "launch_design", reason: "initial", route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("design：有标记但都不 live 时启动 resume Design session", () => {
  assert.deepEqual(decideNext(snapshot({ designSessions: [{ handle: "term_1", reason: "initial", live: false }] })), {
    type: "launch_design", reason: "resume", route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("implement：resume 时跳过已关票，派发第一张待做票", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "implement" }, tickets: [ticket(3, { state: "closed" }), ticket(5)],
  })), {
    type: "dispatch", stage: "implement", ticket: 5, attempt: 1,
    route: { agent: "codex", model: "glm-5.3", effort: "high" },
  });
});

test("implement：改需求后按新票图继续，作废 blocker 不影响", () => {
  const tickets = [
    ticket(3, { state: "closed" }),
    ticket(4, { state: "closed" }),
    ticket(5),
    ticket(8, { blockedBy: [3] }),
    ticket(9, { blockedBy: [8] }),
  ];
  assert.equal(decideNext(snapshot({ flow: { stage: "implement" }, tickets })).ticket, 5);
  assert.equal(decideNext(snapshot({
    flow: { stage: "implement" }, tickets: tickets.map((entry) => entry.number === 5 ? { ...entry, state: "closed" } : entry),
  })).ticket, 8);
  assert.equal(decideNext(snapshot({
    flow: { stage: "implement" }, tickets: [ticket(4, { state: "closed" }), ticket(10, { blockedBy: [4] })],
  })).ticket, 10);
});

test("implement：当前票有 active 任务时 wait", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "implement" }, tickets: [ticket(5)], tasks: [task("active")] })), { type: "wait" });
});

test("implement：任务 done 且提交引用当前票时 close_ticket", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "implement" }, tickets: [ticket(5)], commitRefs: [5], tasks: [task("done")],
  })), { type: "close_ticket", ticket: 5 });
});

test("implement：任务 done 但缺少提交引用时按失败重派", () => {
  const action = decideNext(snapshot({ flow: { stage: "implement" }, tickets: [ticket(5)], tasks: [task("done")] }));
  assert.deepEqual(action, {
    type: "dispatch", stage: "implement", ticket: 5, attempt: 2,
    route: routes.routes.implement, previous: "票 #5 的实现 Worker 已结束，但 flow-7 上没有引用 #5 的提交",
  });
});

test("implement：任务 failed 时重派并带原文", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "implement" }, tickets: [ticket(5)], tasks: [task("failed", "worker crashed")],
  })), {
    type: "dispatch", stage: "implement", ticket: 5, attempt: 2,
    route: routes.routes.implement, previous: "worker crashed",
  });
});

test("implement：待做票为空时进入 review", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "implement" }, tickets: [ticket(3, { state: "closed" }), ticket(5, { skipped: true })],
  })), { type: "set_stage", stage: "review" });
});

test("implement：没有票和依赖有环时 escalate", () => {
  assert.equal(decideNext(snapshot({ flow: { stage: "implement" }, tickets: [] })).message, "Flow #7 没有子 issue（票），无法实现");
  assert.equal(decideNext(snapshot({
    flow: { stage: "implement" }, tickets: [ticket(1, { blockedBy: [2] }), ticket(2, { blockedBy: [1] })],
  })).message, "Flow #7 的票依赖有环：1, 2");
});

test("implement：只看当前票的任务", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "implement" }, tickets: [ticket(3, { state: "closed" }), ticket(5)],
    tasks: [{ ...task("done"), ticket: 3 }], commitRefs: [3],
  })).type, "dispatch");
});

test("flowTasks：解析 ticket，fix 标题的 ticket 为 null", () => {
  assert.deepEqual(flowTasks(7, { tasks: [
    { id: "task_1", task_title: "flow-7 implement attempt=2 ticket=5", status: "completed", result: null },
  ] }), [{ id: "task_1", stage: "implement", attempt: 2, ticket: 5, status: "done", result: null }]);
  assert.equal(flowTasks(7, { tasks: [
    { id: "task_2", task_title: "flow-7 diagnose attempt=1", status: "completed", result: null },
  ] })[0].ticket ?? null, null);
});

test("feature 的 review 与 pr 复用 fix 路径", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "review" }, reviews: [{ round: 1, findings: 2, tradeoff: false }],
  })), {
    type: "dispatch", stage: "implement", attempt: 1, findingsRound: 1,
    route: { agent: "codex", model: "glm-5.3", effort: "high" },
  });
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "review" }, reviews: [{ round: 1, findings: 0, tradeoff: false }],
  })), { type: "set_stage", stage: "pr" });
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" }, pr: { state: "OPEN" } })), { type: "finish" });
});
