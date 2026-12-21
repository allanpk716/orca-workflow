import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";

import {
  decideNext,
  designState,
  flowTasks,
  parseAwaitHumanMarkers,
  parseRoutes,
  renderAwaitHumanComment,
  renderDispatchSpec,
  ticketOrder,
  ticketsFromGraphql,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

const routes = parseRoutes(ROUTE_TABLE_TEXT);

const readFlowFile = (name) => fs.readFile(new URL(`../skills/flow/${name}`, import.meta.url), "utf8");

function ticket(number, overrides = {}) {
  return { number, state: "open", skipped: false, human: false, blockedBy: [], ...overrides };
}

function snapshot({ flow, ...overrides } = {}) {
  return {
    flow: { id: 7, kind: "feature", status: "active", stage: "design", ...flow },
    tickets: [], commitRefs: [], fixRounds: [], gateChoices: [], pendingGate: null,
    awaitHumans: [],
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

test("ticketsFromGraphql：子 issue 转为票快照，ready-for-human 是人工票", () => {
  assert.deepEqual(ticketsFromGraphql({
    data: { repository: { issue: { subIssues: { nodes: [
      { number: 1, state: "OPEN", labels: { nodes: [{ name: "flow:skipped" }] }, blockedBy: { nodes: [{ number: 2 }] } },
      { number: 2, state: "CLOSED", labels: { nodes: [] }, blockedBy: { nodes: [] } },
      { number: 3, state: "OPEN", title: "人工：验收结果", body: "## What to do\n\n真机验收。", labels: { nodes: [{ name: "ready-for-human" }] }, blockedBy: { nodes: [] } },
    ] } } } },
  }), [
    { number: 1, state: "open", skipped: true, human: false, blockedBy: [2] },
    { number: 2, state: "closed", skipped: false, human: false, blockedBy: [] },
    { number: 3, state: "open", title: "人工：验收结果", skipped: false, human: true, blockedBy: [] },
  ]);
});

test("ticketsFromGraphql：取舍人工票按正文首行标记识别轮次，标记必须精确", () => {
  const node = (body, overrides = {}) => ({
    number: 60,
    state: "OPEN",
    title: "flow-7 第 3 轮取舍：人工复测",
    body,
    labels: { nodes: [{ name: "ready-for-human" }] },
    blockedBy: { nodes: [] },
    ...overrides,
  });
  assert.deepEqual(ticketsFromGraphql({
    data: { repository: { issue: { subIssues: { nodes: [
      node("<!-- flow:tradeoff-ticket round=3 -->\n背景：安装文档待复测。\n"),
      node("正文第一行不是标记\n<!-- flow:tradeoff-ticket round=3 -->", { number: 61 }),
      node("<!-- Flow:tradeoff-ticket round=3 -->", { number: 62 }),
      node("<!-- flow:tradeoff-ticket  round=3 -->", { number: 63 }),
    ] } } } },
  }), [
    { number: 60, state: "open", title: "flow-7 第 3 轮取舍：人工复测", skipped: false, human: true, blockedBy: [], tradeoffRound: 3 },
    { number: 61, state: "open", title: "flow-7 第 3 轮取舍：人工复测", skipped: false, human: true, blockedBy: [] },
    { number: 62, state: "open", title: "flow-7 第 3 轮取舍：人工复测", skipped: false, human: true, blockedBy: [] },
    { number: 63, state: "open", title: "flow-7 第 3 轮取舍：人工复测", skipped: false, human: true, blockedBy: [] },
  ]);
});

test("ticketsFromGraphql：网页编辑后带 CRLF 的人工票仍能识别轮次", () => {
  assert.deepEqual(ticketsFromGraphql({
    data: { repository: { issue: { subIssues: { nodes: [{
      number: 60,
      state: "OPEN",
      title: "flow-7 第 3 轮取舍：人工复测",
      body: "<!-- flow:tradeoff-ticket round=3 -->\r\n背景：安装文档待复测。",
      labels: { nodes: [{ name: "ready-for-human" }] },
      blockedBy: { nodes: [] },
    }] } } } },
  }), [
    {
      number: 60,
      state: "open",
      title: "flow-7 第 3 轮取舍：人工复测",
      skipped: false,
      human: true,
      blockedBy: [],
      tradeoffRound: 3,
    },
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

test("design：只剩 gate 任务且有 change-request 时重开 Design session", () => {
  const tasks = flowTasks(7, { tasks: [
    { id: "task_ready_gate", task_title: "flow-7 gate failure", status: "ready", result: null },
    { id: "task_blocked_gate", task_title: "flow-7 gate failure", status: "blocked", result: null },
  ] });
  assert.deepEqual(tasks, []);

  assert.deepEqual(decideNext(snapshot({ changeRequested: true, tasks })), {
    type: "launch_design", reason: "change_request",
    route: { agent: "claude", model: "opus", effort: "high" },
  });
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

test("design 派发说明：人工决定前置，模板占位符不变", async () => {
  const template = await readFlowFile("stages/design.md");
  const placeholders = [...template.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(placeholders)].sort(), ["FLOWCTL", "FLOW_ID", "ISSUE_URL", "REASON", "RUN_ID", "SKILLS_DIR", "WORKTREE"]);
  const rendered = renderDispatchSpec(template, {
    FLOW_ID: 35,
    ISSUE_URL: "https://example.test/issues/35",
    WORKTREE: "/worktrees/flow-35",
    REASON: "initial",
    SKILLS_DIR: "/skills",
    RUN_ID: "run_1",
    FLOWCTL: 'node "/flowctl.mjs"',
  });
  const compact = rendered.replaceAll("\n", " ");

  assert.match(compact, /能设计时由用户拍板的事（UI 方案和 mockit、口径确认、\s*取舍）/);
  assert.match(compact, /在 session 里直接问用户，或等用户拍板/);
  assert.match(compact, /不为这些\s*事开人工票/);
  assert.match(compact, /人工票只收实现中途、PR 之前确实要人做的事/);
  assert.match(compact, /--label ready-for-human/);
  assert.match(compact, /普通票不打 `flow:\*` 或.*`stage:\*` 标签/);
  assert.match(compact, /合并后才能做的事.*后续人工事项/);
  assert.match(compact, /design-done.*重新读.*全部评论/);
  assert.match(compact, /两张及以上票.*「共享约定」.*没有共用的写「无」.*只有一张票时省略/);
  assert.match(compact, /拆出两张及以上票而规格还没有\s*「共享约定」一节时.*先补进规格再建票/);
  assert.match(compact, /规格有「共享约定」一节时.*票正文只引用它.*不复制内容/);
  assert.match(compact, /「预计改动」.*同一函数或区块.*合成一张.*--blocked-by.*写一行原因.*同一文件、不同区块不算冲突/);
  assert.match(compact, /拆票清单.*确认.*每张票.*列出预计改动/);
  assert.equal(rendered.includes("{{"), false);
});

test("implement：resume 时跳过已关票，派发第一张待做票", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "implement" }, tickets: [ticket(3, { state: "closed" }), ticket(5)],
  })), {
    type: "dispatch", stage: "implement", ticket: 5, attempt: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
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

test("implement：人工票不派 Worker、不堵无关票，无票可派时 await_human", () => {
  const state = {
    tickets: [
      ticket(59), ticket(60, { human: true }),
      ticket(61, { blockedBy: [59] }), ticket(62, { blockedBy: [59] }),
      ticket(63, { blockedBy: [61, 60] }), ticket(64, { blockedBy: [62, 60] }),
    ],
    tasks: [], commitRefs: [],
  };
  const actions = [];
  for (let step = 0; step < 30; step += 1) {
    const action = decideNext(snapshot({ flow: { stage: "implement" }, ...state }));
    actions.push(action);
    if (action.type === "dispatch") {
      state.tasks.push({ id: `task_${action.ticket}`, stage: "implement", ticket: action.ticket, attempt: action.attempt, status: "done", result: null });
      state.commitRefs.push(action.ticket);
    } else if (action.type === "close_ticket") {
      state.tickets.find((ticket) => ticket.number === action.ticket).state = "closed";
    } else if (action.type === "await_human") {
      state.tickets.find((ticket) => ticket.number === action.tickets[0]).state = "closed";
    } else if (action.type === "notify_human") {
      state.awaitHumans = [{ tickets: action.tickets, createdAt: 1_700_000_000_000 }];
    } else break;
  }
  assert.deepEqual(actions[0], { type: "notify_human", tickets: [60], blocked: [63, 64] });
  assert.deepEqual(actions.filter((action) => action.type === "dispatch").map((action) => action.ticket), [59, 61, 62, 63, 64]);
  assert.equal(actions.some((action) => action.type === "dispatch" && state.tickets.find((ticket) => ticket.number === action.ticket)?.human), false);
  const awaiting = actions.findIndex((action) => action.type === "await_human");
  assert.deepEqual(actions[awaiting], { type: "await_human", tickets: [60], blocked: [63, 64] });
  assert.ok(awaiting > actions.findIndex((action) => action.type === "dispatch" && action.ticket === 62));
  assert.ok(awaiting < actions.findIndex((action) => action.type === "dispatch" && action.ticket === 63));
  assert.deepEqual(actions.at(-1), { type: "set_stage", stage: "review" });
});

test("implement：就绪人工票集合变化时再次 notify_human", () => {
  const tickets = [
    ticket(59, { state: "closed" }),
    ticket(60, { human: true }),
    ticket(65, { human: true, blockedBy: [59] }),
  ];
  const state = { flow: { stage: "implement" }, tickets, awaitHumans: [{ tickets: [60], createdAt: 1 }] };
  assert.deepEqual(decideNext(snapshot(state)), {
    type: "notify_human", tickets: [60, 65], blocked: [],
  });
  state.awaitHumans.push({ tickets: [60, 65], createdAt: 2 });
  assert.deepEqual(decideNext(snapshot(state)), {
    type: "await_human", tickets: [60, 65], blocked: [],
  });
});

test("await-human 标记按评论解析并保留创建时间", () => {
  assert.deepEqual(parseAwaitHumanMarkers([
    { body: "<!-- flow:await-human tickets=60 -->\n请完成 #60", createdAt: "2026-12-20T00:00:00Z", url: "https://example.test/c/1" },
    { body: "<!-- flow:await-human tickets=60,65 -->\n请完成 #60 和 #65", createdAt: "2026-12-20T01:00:00Z", url: "https://example.test/c/2" },
    { body: "普通评论", createdAt: "2026-12-20T02:00:00Z" },
  ]), [
    { tickets: [60], createdAt: Date.parse("2026-12-20T00:00:00Z"), url: "https://example.test/c/1" },
    { tickets: [60, 65], createdAt: Date.parse("2026-12-20T01:00:00Z"), url: "https://example.test/c/2" },
  ]);
});

test("renderAwaitHumanComment：标记列出每张人工票和它挡住的票", () => {
  assert.equal(renderAwaitHumanComment({
    tickets: [60, 65],
    blockedBy: { 60: [63, 64], 65: [] },
  }), [
    "<!-- flow:await-human tickets=60,65 -->",
    "等待你完成人工票：",
    "- #60（挡住 #63、#64）",
    "- #65（不挡其他票）",
    "关票后约 1 分钟内自动继续，不用在 Coordinator 标签页说话。",
  ].join("\n"));
});

test("implement：当前票有 active 任务时 wait", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "implement" }, tickets: [ticket(5)], tasks: [task("active")] })), { type: "wait" });
});

test("implement：非首选票有 active 实现 task 时先 settle 那张票，不派新票", () => {
  const tickets = [ticket(5, { state: "closed" }), ticket(8, { blockedBy: [5] }), ticket(9, { blockedBy: [5] })];
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "implement" }, tickets,
    tasks: [{ ...task("active"), ticket: 9, id: "task_9" }],
  })), { type: "wait" });
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "implement" }, tickets,
    tasks: [{ ...task("done"), ticket: 9, id: "task_9" }], commitRefs: [9],
  })), { type: "close_ticket", ticket: 9 });
});

test("implement：任何快照下人工票都不会出现在 dispatch 动作里", () => {
  const human = ticket(60, { human: true });
  const cases = [
    { tickets: [human] },
    { tickets: [human, ticket(61)] },
    { tickets: [ticket(59, { state: "closed" }), human, ticket(61, { blockedBy: [59] })] },
    { tickets: [human, ticket(63, { blockedBy: [60] })] },
    { tickets: [human, ticket(63, { blockedBy: [60] })], tasks: [{ ...task("active"), ticket: 63 }] },
    { tickets: [human], tasks: [{ ...task("failed", "Cannot implement human-only ticket"), ticket: 60 }] },
  ];
  for (const { tickets, tasks = [] } of cases) {
    const action = decideNext(snapshot({ flow: { stage: "implement" }, tickets, tasks }));
    if (action.type === "dispatch") assert.notEqual(action.ticket, 60);
  }
});

test("coordinator.md：await_human 像 wait 一样处理，不开 Gate", async () => {
  const script = await readFlowFile("coordinator.md");
  const bullet = script.split("\n").find((line) => line.trim().startsWith("- `await_human`"));
  assert.ok(bullet?.includes("flowctl wait <ID>"), "await_human 必须写明跑 flowctl wait <ID>");
  assert.ok(script.includes("not a Gate"), "await_human 必须写明不是 Gate");
});

test("coordinator.md：Gate 的系统建议只供参考，不得据此代选", async () => {
  const script = await readFlowFile("coordinator.md");
  const bullet = script.slice(script.indexOf("- `await_gate`"), script.indexOf("- `finish`"));
  assert.ok(bullet?.includes("系统建议"), "await_gate 必须提到 question 里的系统建议");
  assert.ok(bullet?.includes("不得据此代选"), "系统建议只供参考，不得据此代选");
});

test("coordinator.md：区分操作指令与 Change request，拿不准只问一次", async () => {
  const script = await readFlowFile("coordinator.md");
  const compact = (text) => text.replace(/\s+/g, "");
  const compactScript = compact(script);
  const guidance = compactScript.slice(compactScript.indexOf(compact("If the user says anything at any time")));
  const says = (phrase) => assert.ok(guidance.includes(compact(phrase)), phrase);
  says("操作指令");
  says("只要求继续、重跑、重试、接着派票，或者告知某张票、某个 Gate 已经处理");
  says("什么都不 exec，直接重新开始循环");
  says("涉及要做什么、增删功能、改验收");
  says("照旧执行 `change_request`");
  says("两边都沾，或者拿不准");
  says("这是改需求，还是只让我继续？");
  says('"#60 已人工关闭，继续" 不产生 change_request');
  says("待决 Gate");
  says("不替用户选");
  assert.ok(
    compactScript.includes(compact("- `timeout`, `report_due`, or `interrupted` → restart the loop; after `interrupted`, first handle what the user just said.")),
    "wait 的 timeout 分支必须保持原意",
  );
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
    route: routes.routes.implement,
    previous: "票 #5 的实现 Worker 已结束，但 flow-7 上没有引用 #5 的提交\nflow 分支上没有新提交",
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
    route: { agent: "claude", model: "opus", effort: "high" },
  });
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "review" }, reviews: [{ round: 1, findings: 0, tradeoff: false }],
  })), { type: "set_stage", stage: "pr" });
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" }, pr: { state: "OPEN", mergeable: "MERGEABLE" } })), { type: "finish" });
});
