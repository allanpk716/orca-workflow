import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  FAILURE_OPTIONS_STAGE,
  MAX_AUTO_FIX_ROUNDS,
  decideNext,
  execResolveGate,
  execCreateHumanTicket,
  flowTasks,
  humanTicketComment,
  parseGateMarkers,
  parseReviewMarkers,
  parseRoutes,
  resolveGatePlan,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "review-gate-state-"));
process.env.XDG_STATE_HOME = testState;

function snapshot({ flow, ...overrides } = {}) {
  return {
    flow: { id: 7, kind: "fix", status: "active", stage: "review", diagnosis: true, ...flow },
    tickets: [], reviews: [], commits: 1, commitRefs: [], fixRounds: [],
    gateChoices: [], pendingGate: null, pr: null, lastEvent: null,
    routes: parseRoutes(ROUTE_TABLE_TEXT), run: { id: "run_1" }, tasks: [],
    ...overrides,
  };
}

function review(round, findings, tradeoff = false, url = null, details = "") {
  return { round, findings, tradeoff, url, details };
}

function reviewed(round, summaries, tradeoff = false, url = "https://example.test/c/8") {
  return { round, findings: summaries.length, tradeoff, url, summaries: summaries.map(summary) };
}

function summary(line) {
  const match = /^\[(重要|次要)\](?:\[(回归|未修好)\])? .+（修复：(小|中|大)）$/.exec(line);
  if (match === null) throw new Error(`bad fixture summary: ${line}`);
  return { text: line, severity: match[1], source: match[2] ?? null, size: match[3] };
}

function gateOptions(prLabel) {
  return [
    { id: "pr", label: prLabel },
    { id: "fix", label: "再修一轮" },
    { id: "stop", label: "停止" },
  ];
}

function task(stage, status, result = null, extra = {}) {
  return { id: `task_${stage}_${status}`, stage, attempt: 1, status, result, ...extra };
}

test("第 1~4 轮 findings>0 且 tradeoff=no → 自动派修复", () => {
  assert.equal(MAX_AUTO_FIX_ROUNDS, 5);
  for (let round = 1; round <= 4; round += 1) {
    const reviews = Array.from({ length: round }, (_, index) => review(index + 1, 2));
    assert.deepEqual(decideNext(snapshot({
      reviews, fixRounds: Array.from({ length: round - 1 }, (_, index) => index + 1),
    })), {
      type: "dispatch", stage: "implement", attempt: 1, findingsRound: round,
      route: { agent: "claude", model: "opus", effort: "high" },
    });
  }
});

test("第 1 轮修复任务 active/done/failed 的三种结果", () => {
  const fixTask = (status, result = null) => task("implement", status, result, { findingsRound: 1 });
  assert.deepEqual(decideNext(snapshot({ reviews: [review(1, 2)], tasks: [fixTask("active")] })), { type: "wait" });
  const invalid = decideNext(snapshot({ reviews: [review(1, 2)], tasks: [fixTask("done")] }));
  assert.deepEqual(invalid, {
    type: "dispatch", stage: "implement", findingsRound: 1, attempt: 2,
    route: parseRoutes(ROUTE_TABLE_TEXT).routes.implement,
    previous: "第 1 轮修复 Worker 已结束，但 flow-7 上没有 review-fix round=1 的提交\nflow 分支上没有新提交",
  });
  assert.equal(decideNext(snapshot({ reviews: [review(1, 2)], tasks: [fixTask("failed", "quota exceeded")] })).type, "open_gate");
});

test("第 1 轮修复第 2 次失败 → 失败 Gate", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [review(1, 2)], tasks: [task("implement", "failed", "worker crashed", { findingsRound: 1, attempt: 2 })],
  })), {
    type: "open_gate", kind: "failure",
    question: "第 1 轮修复 第 2 次失败：worker crashed\n系统建议：再试一次",
    options: FAILURE_OPTIONS_STAGE, routeKey: "implement",
    retry: { type: "dispatch", stage: "implement", findingsRound: 1, attempt: 3, route: parseRoutes(ROUTE_TABLE_TEXT).routes.implement, previous: "worker crashed" },
  });
});

test("提交类失败 Gate 只在有提交证据时建议看证据", () => {
  const failed = (recentCommits) => decideNext(snapshot({
    reviews: [review(1, 2)], recentCommits,
    tasks: [task("implement", "done", null, { findingsRound: 1, attempt: 2 })],
  }));
  assert.equal(
    failed([]).question,
    "第 1 轮修复 第 2 次失败：第 1 轮修复 Worker 已结束，但 flow-7 上没有 review-fix round=1 的提交\n" +
      "flow 分支上没有新提交\n系统建议：再试一次",
  );
  assert.equal(
    failed([{ sha: "1717cc0", subject: "Review-Fix round=1 #7: fix parsing" }]).question,
    "第 1 轮修复 第 2 次失败：第 1 轮修复 Worker 已结束，但 flow-7 上没有 review-fix round=1 的提交\n" +
      "flow 分支上最近的提交：\n1717cc0 Review-Fix round=1 #7: fix parsing\n系统建议：再试一次，先看证据",
  );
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
    route: parseRoutes(ROUTE_TABLE_TEXT).routes.review,
    previous: "审查 Worker 已结束，但评论里没有 flow:review round=2 标记\n期望一行：<!-- flow:review round=2 findings=<K> tradeoff=<yes|no> -->",
  });
});

test("第 2 轮 findings=0 → 进入 pr", () => {
  assert.deepEqual(decideNext(snapshot({ reviews: [review(2, 0)], fixRounds: [1] })), {
    type: "set_stage", stage: "pr",
  });
});

test("第 4 轮修复提交后 → 派发第 5 轮审查", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [
      review(1, 3), review(2, 2), review(3, 2), review(4, 1),
    ], fixRounds: [1, 2, 3, 4],
  })), {
    type: "dispatch", stage: "review", attempt: 1, round: 5,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

function fiveRoundReviews() {
  return [
    review(1, 3), review(2, 2), review(3, 2), review(4, 1),
    review(5, 1, false, "https://example.test/comments/8", "1. API 错误码未收敛\n2. 缺少回归测试"),
  ];
}

test("第 5 轮仍有 findings 且没有 pending Gate → open_gate，问题含趋势、摘录和 URL", () => {
  const action = decideNext(snapshot({
    reviews: fiveRoundReviews(), fixRounds: [1, 2, 3, 4],
  }));
  assert.deepEqual(action, {
    type: "open_gate", kind: "review", round: 5,
    question: [
      "已自动修复 4 轮，审查第 5 轮后仍有 1 条 findings：https://example.test/comments/8",
      "各轮 findings：3 → 2 → 2 → 1 → 1",
      "最新一轮 findings：1. API 错误码未收敛\n2. 缺少回归测试",
    ].join("\n"),
    options: gateOptions("开 PR（还有 1 条没修）"),
  });
  assert.deepEqual(action.options, [
    { id: "pr", label: "开 PR（还有 1 条没修）" },
    { id: "fix", label: "再修一轮" },
    { id: "stop", label: "停止" },
  ]);
});

test("第 5 轮仍有 findings 且已有 pending Gate → await_gate", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: fiveRoundReviews(), fixRounds: [1, 2, 3, 4], pendingGate: { id: "gate_1" },
  })), {
    type: "await_gate", gateId: "gate_1", kind: "review", round: 5,
    question: [
      "已自动修复 4 轮，审查第 5 轮后仍有 1 条 findings：https://example.test/comments/8",
      "各轮 findings：3 → 2 → 2 → 1 → 1",
      "最新一轮 findings：1. API 错误码未收敛\n2. 缺少回归测试",
    ].join("\n"), options: gateOptions("开 PR（还有 1 条没修）"),
  });
});

const tradeoffBlock = {
  background: "安装文档改过后，还没在干净机器上照新文档走过一遍。",
  options: [
    { index: 1, kind: "改代码", name: "补自动复测", text: "把复测自动化；代价是安装流程要多一个脚本。" },
    { index: 2, kind: "不改", name: "先直接合并", text: "合并更快；风险是新用户可能配错 API key。" },
  ],
  lean: { index: 1, reason: "复测能挡住新用户一定会遇到的问题。" },
};

function tradeoffReview(round, summaries, block = tradeoffBlock) {
  return { ...reviewed(round, summaries, true), tradeoffBlock: block };
}

const humanTradeoffBlock = {
  ...tradeoffBlock,
  options: [
    { index: 1, kind: "人工", name: "人工复测", text: "在新机器上照文档走一遍；要人操作。" },
    { ...tradeoffBlock.options[1] },
  ],
};

function humanTradeoffReview(round, summaries = []) {
  return tradeoffReview(round, summaries, humanTradeoffBlock);
}

function expectedHumanTicketAction(round = 3) {
  return {
    type: "create_human_ticket",
    round,
    choice: "t1",
    ticket: {
      parent: 7,
      title: `flow-7 第 ${round} 轮取舍：人工复测`,
      body: [
        `<!-- flow:tradeoff-ticket round=${round} -->`,
        "背景：安装文档改过后，还没在干净机器上照新文档走过一遍。",
        "要做的事：在新机器上照文档走一遍；要人操作。",
        "做完后关掉这张票，Flow 会自动再审查一轮。发现的问题请写在这张票的评论里。",
      ].join("\n"),
      labels: ["ready-for-human"],
    },
  };
}

function tradeoffTicket(round, state) {
  return {
    number: 60,
    state,
    url: "https://example.test/issues/60",
    title: `flow-7 第 ${round} 轮取舍：人工复测`,
    skipped: false,
    human: true,
    blockedBy: [],
    tradeoffRound: round,
  };
}

test("findings=0 且取舍块合法 → 五段式取舍 Gate，不贴原文", () => {
  const action = decideNext(snapshot({
    reviews: [tradeoffReview(3, [])], fixRounds: [1, 2],
  }));
  assert.deepEqual(action, {
    type: "open_gate", kind: "review", round: 3,
    question: [
      "flow-7 等你做一个决定",
      "发生了什么：安装文档改过后，还没在干净机器上照新文档走过一遍。",
      "你要选一个：",
      "1. 补自动复测：把复测自动化；代价是安装流程要多一个脚本。",
      "2. 先直接合并：合并更快；风险是新用户可能配错 API key。",
      "审查者倾向：选 1，复测能挡住新用户一定会遇到的问题。",
      "怎么回答：在这个标签页输入 1 或 2。也可以输入「停止」，放弃这个 Flow。",
      "详情：https://example.test/c/8",
    ].join("\n"),
    options: [
      { id: "t1", label: "补自动复测" },
      { id: "t2", label: "先直接合并" },
      { id: "stop", label: "停止" },
    ],
  });
  assert.doesNotMatch(action.question, /findings|需要人决定是否兼容旧接口/);
});

test("findings>0 且取舍块合法 → 先开取舍 Gate 并列出摘要", () => {
  const action = decideNext(snapshot({
    reviews: [tradeoffReview(2, ["[重要] 安装步骤会配错 key（修复：小）"])], fixRounds: [1],
  }));
  assert.deepEqual(action, {
    type: "open_gate", kind: "review", round: 2,
    question: [
      "flow-7 等你做一个决定",
      "发生了什么：安装文档改过后，还没在干净机器上照新文档走过一遍。",
      "这一轮还有 1 条问题：",
      "1. [重要] 安装步骤会配错 key（修复：小）",
      "你要选一个：",
      "1. 补自动复测：把复测自动化；代价是安装流程要多一个脚本。",
      "2. 先直接合并：合并更快；风险是新用户可能配错 API key。",
      "审查者倾向：选 1，复测能挡住新用户一定会遇到的问题。",
      "怎么回答：在这个标签页输入 1 或 2。也可以输入「停止」，放弃这个 Flow。",
      "详情：https://example.test/c/8",
    ].join("\n"),
    options: [
      { id: "t1", label: "补自动复测" },
      { id: "t2", label: "先直接合并" },
      { id: "stop", label: "停止" },
    ],
  });
});

test("取舍选择后的走向按选项类型和原有 findings 逻辑分开", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [tradeoffReview(3, [])], fixRounds: [1, 2], gateChoices: [{ round: 3, choice: "t2" }],
  })), { type: "set_stage", stage: "pr" });
  assert.deepEqual(decideNext(snapshot({
    reviews: [tradeoffReview(3, [])], fixRounds: [1, 2], gateChoices: [{ round: 3, choice: "t1" }],
  })), {
    type: "dispatch", stage: "implement", attempt: 1, findingsRound: 3,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
  const humanBlock = {
    ...tradeoffBlock,
    options: [
      { index: 1, kind: "人工", name: "人工复测", text: "在新机器上照文档走一遍；要人操作。" },
      { ...tradeoffBlock.options[1] },
    ],
  };
  assert.deepEqual(decideNext(snapshot({
    reviews: [tradeoffReview(3, [], humanBlock)],
    fixRounds: [1, 2],
    gateChoices: [{ round: 3, choice: "t1" }],
  })), expectedHumanTicketAction());
  assert.deepEqual(decideNext(snapshot({
    reviews: [tradeoffReview(2, ["[重要] 安装步骤会配错 key（修复：小）"])],
    fixRounds: [1], gateChoices: [{ round: 2, choice: "t2" }],
  })), {
    type: "dispatch", stage: "implement", attempt: 1, findingsRound: 2,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
  const noChangeAtLimit = decideNext(snapshot({
    reviews: [tradeoffReview(5, ["[重要] 安装步骤会配错 key（修复：小）"])],
    fixRounds: [1, 2, 3, 4], gateChoices: [{ round: 5, choice: "t2" }],
  }));
  assert.equal(noChangeAtLimit.type, "open_gate");
  assert.deepEqual(noChangeAtLimit.options, gateOptions("开 PR（还有 1 条没修）"));
  assert.deepEqual(decideNext(snapshot({
    reviews: [tradeoffReview(5, ["[重要] 安装步骤会配错 key（修复：小）"])],
    fixRounds: [1, 2, 3, 4], gateChoices: [{ round: 5, choice: "t1" }],
  })), {
    type: "dispatch", stage: "implement", attempt: 1, findingsRound: 5,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("同一轮取舍选择和常规选择分开判断，互不覆盖", () => {
  const reviews = [tradeoffReview(5, ["[重要] 安装步骤会配错 key（修复：小）"])];
  for (const gateChoices of [
    [{ round: 5, choice: "fix" }, { round: 5, choice: "t2" }],
    [{ round: 5, choice: "t2" }, { round: 5, choice: "fix" }],
  ]) {
    assert.deepEqual(decideNext(snapshot({
      reviews, fixRounds: [1, 2, 3, 4], gateChoices,
    })), {
      type: "dispatch", stage: "implement", attempt: 1, findingsRound: 5,
      route: { agent: "claude", model: "opus", effort: "high" },
    });
  }
});

test("tradeoff=yes 但取舍块非法 → 降级 Gate 不贴原文且没有 fix 选项", () => {
  const action = decideNext(snapshot({
    reviews: [reviewed(5, ["[重要] 安装步骤会配错 key（修复：小）"], true, "https://example.test/c/9")],
    fixRounds: [1, 2, 3, 4],
  }));
  assert.deepEqual(action, {
    type: "open_gate", kind: "review", round: 5,
    question: [
      "flow-7 等你做一个决定",
      "审查第 5 轮说需要你取舍，但没写清是什么问题，详见：https://example.test/c/9",
      "这一轮还有 1 条问题：",
      "1. [重要] 安装步骤会配错 key（修复：小）",
    ].join("\n"),
    options: [
      { id: "rereview", label: "重新审查一轮" },
      { id: "pr", label: "开 PR（还有 1 条没修）" },
      { id: "stop", label: "停止" },
    ],
  });
  assert.doesNotMatch(action.question, /两个做法|最新一轮 findings|系统建议/);
});

test("降级 Gate 选 rereview → 派第 R+1 轮审查并带格式提醒", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [reviewed(5, ["[重要] 安装步骤会配错 key（修复：小）"], true, "https://example.test/c/9")],
    fixRounds: [1, 2, 3, 4], gateChoices: [{ round: 5, choice: "rereview" }],
  })), {
    type: "dispatch", stage: "review", attempt: 1, round: 6,
    route: { agent: "claude", model: "opus", effort: "high" },
    reminder: "上一轮标了需要取舍，但取舍块缺失或格式不对，这次必须按格式写",
  });
});

test("pr 选项文案：findings=0、全次要、其他情况三种显示", () => {
  const prLabel = (reviews, fixRounds = [1, 2, 3, 4]) =>
    decideNext(snapshot({ reviews, fixRounds })).options.find((option) => option.id === "pr").label;
  assert.equal(
    prLabel([reviewed(5, ["[次要] 措辞可以更清楚（修复：小）", "[次要] 少一个示例测试（修复：小）"])]),
    "开 PR（剩下的只是次要问题）",
  );
  assert.equal(
    prLabel([reviewed(5, ["[重要] API 错误码未收敛（修复：小）", "[次要] 少一个示例测试（修复：小）"])]),
    "开 PR（还有 2 条没修）",
  );
  assert.equal(
    prLabel([review(5, 3, false, "https://example.test/c/8", "旧格式评论")]),
    "开 PR（还有 3 条没修）",
  );
  assert.equal(
    prLabel([review(3, 0, true, "https://example.test/c/9", "需要人决定")], [1, 2]),
    "开 PR",
  );
});

test("第 6 轮仍有 findings（用户在第 5 轮 Gate 选过 fix）→ open_gate", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [
      review(1, 2), review(2, 2), review(3, 2), review(4, 1), review(5, 1),
      review(6, 1, false, "https://example.test/comments/10", "仍有竞态窗口"),
    ], fixRounds: [1, 2, 3, 4, 5], gateChoices: [{ round: 5, choice: "fix" }],
  })), {
    type: "open_gate", kind: "review", round: 6,
    question: [
      "已自动修复 4 轮，审查第 6 轮后仍有 1 条 findings：https://example.test/comments/10",
      "各轮 findings：2 → 2 → 2 → 1 → 1 → 1",
      "最新一轮 findings：仍有竞态窗口",
    ].join("\n"), options: gateOptions("开 PR（还有 1 条没修）"),
  });
});

test("#35 摘要样例：第 5 轮 Gate 列出摘要行、走势和系统建议", () => {
  const reviews = parseReviewMarkers([
    {
      url: "https://github.com/allanpk716/orca-workflow/issues/35#issuecomment-7878427856",
      body: [
        "<!-- flow:review round=1 findings=3 tradeoff=no -->",
        "- [重要] 有效失败 Gate 被误判过时，吞掉用户选择（修复：中）",
        "- [次要] 人工票已等时长在通知集合变化时清零（修复：小）",
        "- [次要] 契约测试依赖机器上恰好有待决 Gate（修复：小）",
        "## Flow #35 审查 · 第 1 轮",
      ].join("\n"),
    },
    {
      url: "https://github.com/allanpk716/orca-workflow/issues/35#issuecomment-7878496404",
      body: [
        "<!-- flow:review round=2 findings=1 tradeoff=no -->",
        "- [重要] 过时 Gate 挂在进度评论里，之后失败还复用旧 Gate（修复：中）",
        "## Flow #35 审查 · 第 2 轮",
      ].join("\n"),
    },
    {
      url: "https://github.com/allanpk716/orca-workflow/issues/35#issuecomment-7878674162",
      body: [
        "<!-- flow:review round=5 findings=1 tradeoff=no -->",
        "- [重要][回归] 外层过时判断没对齐人工票通知，Flow 会卡死（修复：小）",
        "## Flow #35 审查 · 第 3 轮",
      ].join("\n"),
    },
  ]);
  assert.deepEqual(decideNext(snapshot({ reviews, fixRounds: [1, 2, 3, 4] })), {
    type: "open_gate", kind: "review", round: 5,
    question: [
      "已自动修复 4 轮，审查第 5 轮后仍有 1 条 findings",
      "1. [重要][回归] 外层过时判断没对齐人工票通知，Flow 会卡死（修复：小）",
      "各轮 findings：3 → 1 → 1，旧问题均已修复",
      "系统建议：再修一轮（还有重要问题）",
      "详情：https://github.com/allanpk716/orca-workflow/issues/35#issuecomment-7878674162",
    ].join("\n"),
    options: gateOptions("开 PR（还有 1 条没修）"),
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
    route: { agent: "claude", model: "opus", effort: "high" },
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

test("选 pr 后的回写评论和回执用 openPrLabel 文案", () => {
  const gate = (reviews, choice, fixRounds = [1, 2, 3, 4]) =>
    resolveGatePlan(snapshot({ reviews, fixRounds, pendingGate: { id: "gate_9" } }), choice);
  const minor = gate([reviewed(5, ["[次要] 措辞可以更清楚（修复：小）"])], "pr");
  assert.equal(minor.comment, "<!-- flow:gate round=5 choice=pr -->\n用户选择：开 PR（剩下的只是次要问题）");
  assert.equal(minor.say, "用户选择：开 PR（剩下的只是次要问题），已进入 stage:pr");
  const zero = gate([review(3, 0, true, "https://example.test/c/9", "需要人决定")], "pr", [1, 2]);
  assert.equal(zero.comment, "<!-- flow:gate round=3 choice=pr -->\n用户选择：开 PR");
  assert.equal(zero.say, "用户选择：开 PR，已进入 stage:pr");
  const fix = gate([reviewed(5, ["[重要] API 错误码未收敛（修复：小）"])], "fix");
  assert.equal(fix.comment, "<!-- flow:gate round=5 choice=fix -->\n用户选择：再修一轮");
  assert.equal(fix.say, "用户选择：再修一轮");
});

test("选 tK 后的回写评论符合共享约定", () => {
  const plan = resolveGatePlan(snapshot({
    reviews: [tradeoffReview(3, [])],
    fixRounds: [1, 2],
    pendingGate: { id: "gate_9" },
  }), "t1");
  assert.equal(plan.comment, [
    "<!-- flow:gate round=3 choice=t1 -->",
    "第 3 轮取舍：安装文档改过后，还没在干净机器上照新文档走过一遍。；你选了：补自动复测（改代码）——把复测自动化；代价是安装流程要多一个脚本。",
  ].join("\n"));
});

test("选人工选项后 resolveGatePlan 算出要建的人工票", () => {
  const plan = resolveGatePlan(snapshot({
    reviews: [humanTradeoffReview(3)],
    fixRounds: [1, 2],
    pendingGate: { id: "gate_9" },
  }), "t1");
  assert.deepEqual(plan.ticket, {
    parent: 7,
    title: "flow-7 第 3 轮取舍：人工复测",
    body: [
      "<!-- flow:tradeoff-ticket round=3 -->",
      "背景：安装文档改过后，还没在干净机器上照新文档走过一遍。",
      "要做的事：在新机器上照文档走一遍；要人操作。",
      "做完后关掉这张票，Flow 会自动再审查一轮。发现的问题请写在这张票的评论里。",
    ].join("\n"),
    labels: ["ready-for-human"],
  });
  assert.equal(
    plan.comment,
    "<!-- flow:gate round=3 choice=t1 -->\n" +
      "第 3 轮取舍：安装文档改过后，还没在干净机器上照新文档走过一遍。；" +
      "你选了：人工复测（人工）——在新机器上照文档走一遍；要人操作。",
  );
});

test("选人工选项但人工票缺失时补建人工票，不会直接开 PR", () => {
  assert.deepEqual(decideNext(snapshot({
    reviews: [humanTradeoffReview(3)],
    fixRounds: [1, 2],
    gateChoices: [{ round: 3, choice: "t1" }],
    tickets: [],
  })), expectedHumanTicketAction());
});

test("人工票正文首行被删时按标题识别，不重复建票", () => {
  const withoutMarker = { ...tradeoffTicket(3, "open"), tradeoffRound: undefined };
  assert.deepEqual(decideNext(snapshot({
    reviews: [humanTradeoffReview(3)],
    fixRounds: [1, 2],
    gateChoices: [{ round: 3, choice: "t1" }],
    tickets: [withoutMarker],
  })), { type: "notify_human", tickets: [60], blocked: [] });
  assert.deepEqual(decideNext(snapshot({
    reviews: [humanTradeoffReview(3)],
    fixRounds: [1, 2],
    gateChoices: [{ round: 3, choice: "t1" }],
    tickets: [{ ...withoutMarker, title: "flow-7 第 13 轮取舍：人工复测" }],
  })), expectedHumanTicketAction());
});

test("补建人工票的回写评论能被 parseGateMarkers 读出票链接", () => {
  const body = humanTicketComment({ round: 3, choice: "t1" }, "https://example.test/issues/61");
  assert.deepEqual(parseGateMarkers([{ body }]), [
    { round: 3, choice: "t1", url: null, ticketUrl: "https://example.test/issues/61" },
  ]);
});

test("补建人工票时写回票链接；已有同名票不重复建票", async () => {
  const ghCalls = [];
  const gh = async (args) => {
    ghCalls.push(args);
    if (args[0] === "issue" && args[1] === "create") return "https://example.test/issues/61\n";
    return "";
  };
  const created = await execCreateHumanTicket(7, expectedHumanTicketAction(), {
    gh,
    collect: async () => snapshot({ tickets: [] }),
  });
  assert.deepEqual(created, { ticket: 61, say: "已建人工票 #61，Flow 会等它完成后再审查一轮" });
  assert.deepEqual(ghCalls.filter((args) => !["auth", "repo"].includes(args[0])).at(-1), [
    "issue", "comment", "7", "--body",
    "<!-- flow:gate round=3 choice=t1 -->\n人工票：https://example.test/issues/61",
  ]);

  ghCalls.length = 0;
  const reused = await execCreateHumanTicket(7, expectedHumanTicketAction(), {
    gh,
    collect: async () => snapshot({ tickets: [{ ...tradeoffTicket(3, "open"), tradeoffRound: undefined }] }),
  });
  assert.deepEqual(reused, { ticket: 60, say: "人工票已存在：#60，Flow 继续等它完成" });
  assert.equal(ghCalls.some((args) => args[1] === "create"), false);
  assert.deepEqual(ghCalls.filter((args) => !["auth", "repo"].includes(args[0])).at(-1), [
    "issue", "comment", "7", "--body",
    "<!-- flow:gate round=3 choice=t1 -->\n人工票：https://example.test/issues/60",
  ]);
});

test("Gate 选人工选项时已有同名票不重复建票，并把已有票链接写回", async () => {
  const ghCalls = [];
  const orcaCalls = [];
  const result = await execResolveGate(7, { type: "resolve_gate", choice: "t1" }, {
    gh: async (args) => {
      ghCalls.push(args);
      if (args[0] === "issue" && args[1] === "create") return "https://example.test/issues/61\n";
      return "";
    },
    orca: async (command, args) => {
      orcaCalls.push([command, ...args]);
      return {};
    },
    collect: async () => snapshot({
      reviews: [humanTradeoffReview(3)],
      fixRounds: [1, 2],
      pendingGate: { id: "gate_9" },
      tickets: [tradeoffTicket(3, "open")],
    }),
  });

  assert.deepEqual(result, {
    choice: "t1",
    ticket: 60,
    say: "用户选择：人工复测",
  });
  assert.equal(ghCalls.some((args) => args[1] === "create"), false);
  assert.deepEqual(orcaCalls, [[
    "orchestration",
    "gate-resolve",
    "--id",
    "gate_9",
    "--resolution",
    "t1",
    "--json",
  ]]);
  assert.deepEqual(ghCalls.filter((args) => !["auth", "repo"].includes(args[0])), [
    [
      "issue", "comment", "7", "--body",
      "<!-- flow:gate round=3 choice=t1 -->\n" +
        "第 3 轮取舍：安装文档改过后，还没在干净机器上照新文档走过一遍。；" +
        "你选了：人工复测（人工）——在新机器上照文档走一遍；要人操作。\n" +
        "人工票：https://example.test/issues/60",
    ],
  ]);
});

test("取舍人工票开着时先提醒再等人工票，不派任何 Worker", () => {
  const withFindings = {
    reviews: [humanTradeoffReview(2, ["[重要] 安装步骤会配错 key（修复：小）"])],
    fixRounds: [1],
    gateChoices: [{ round: 2, choice: "t1" }],
    tickets: [tradeoffTicket(2, "open")],
  };
  assert.deepEqual(decideNext(snapshot(withFindings)), {
    type: "notify_human",
    tickets: [60],
    blocked: [],
  });
  const waiting = snapshot({
    ...withFindings,
    awaitHumans: [{ tickets: [60], createdAt: 1, url: "https://example.test/c/20" }],
  });
  assert.deepEqual(decideNext(waiting), { type: "await_human", tickets: [60], blocked: [] });
  assert.deepEqual(decideNext(snapshot({
    ...withFindings,
    reviews: [humanTradeoffReview(3)],
    fixRounds: [1, 2],
    gateChoices: [{ round: 3, choice: "t1" }],
    tickets: [tradeoffTicket(3, "open")],
    awaitHumans: [{ tickets: [60], createdAt: 1, url: "https://example.test/c/20" }],
  })), { type: "await_human", tickets: [60], blocked: [] });
});

test("取舍人工票关闭后按不改逻辑走，findings=0 改派下一轮审查", () => {
  const chosen = (round, summaries, fixRounds) => snapshot({
    reviews: [humanTradeoffReview(round, summaries)],
    fixRounds,
    gateChoices: [{ round, choice: "t1" }],
    tickets: [tradeoffTicket(round, "closed")],
  });
  assert.deepEqual(decideNext(chosen(3, [], [1, 2])), {
    type: "dispatch", stage: "review", attempt: 1, round: 4,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
  assert.deepEqual(decideNext(chosen(2, ["[重要] 安装步骤会配错 key（修复：小）"], [1])), {
    type: "dispatch", stage: "implement", attempt: 1, findingsRound: 2,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
  const atLimit = decideNext(chosen(5, ["[重要] 安装步骤会配错 key（修复：小）"], [1, 2, 3, 4]));
  assert.equal(atLimit.type, "open_gate");
  assert.equal(atLimit.round, 5);
  assert.deepEqual(atLimit.options, gateOptions("开 PR（还有 1 条没修）"));
  assert.doesNotMatch(atLimit.question, /你要选一个/);
});

test("系统建议：tradeoff=yes 时不再出现系统建议行", () => {
  const action = decideNext(snapshot({ reviews: [
    reviewed(1, ["[次要] 两个做法各有取舍（修复：小）"], true),
  ] }));
  assert.doesNotMatch(action.question, /系统建议/);
});

test("系统建议：修复规模大 → 停止", () => {
  const action = decideNext(snapshot({ reviews: [
    review(1, 1),
    reviewed(5, ["[次要] 调度器要重新设计（修复：大）"]),
  ], fixRounds: [1, 2, 3, 4] }));
  assert.match(action.question, /^系统建议：停止（这一块需要重新设计）$/m);
});

test("系统建议：连续两轮回归/未修好 → 停止", () => {
  const action = decideNext(snapshot({ reviews: [
    reviewed(4, ["[重要][回归] 上一轮修复引入新问题（修复：中）"]),
    reviewed(5, ["[重要][未修好] 上一轮的问题仍在（修复：小）"]),
  ], fixRounds: [1, 2, 3, 4] }));
  assert.match(action.question, /^各轮 findings：1 → 1，有 1 条旧问题未修好$/m);
  assert.match(action.question, /^系统建议：停止（这一块需要重新设计）$/m);
});

test("系统建议：全是次要 → 开 PR（只剩次要问题），选项文案单独措辞", () => {
  const action = decideNext(snapshot({ reviews: [
    review(1, 2),
    reviewed(5, ["[次要] 措辞可以更清楚（修复：小）", "[次要] 少一个示例测试（修复：小）"]),
  ], fixRounds: [1, 2, 3, 4] }));
  assert.match(action.question, /^系统建议：开 PR（只剩次要问题）$/m);
  assert.equal(action.options.find((option) => option.id === "pr").label, "开 PR（剩下的只是次要问题）");
});

test("摘要正文提到标签字样时不误判来源和规模", () => {
  const reviews = parseReviewMarkers([
    { body: "<!-- flow:review round=1 findings=1 tradeoff=no -->\n- [次要] review.md 没写清 [回归] 标签的判定口径（修复：小）", url: "https://example.test/c/8" },
    { body: "<!-- flow:review round=5 findings=1 tradeoff=no -->\n- [次要] 帮助里 [未修好] 的说明有错字（修复：小）", url: "https://example.test/c/9" },
  ]);
  assert.equal(decideNext(snapshot({ reviews, fixRounds: [1, 2, 3, 4] })).question, [
    "已自动修复 4 轮，审查第 5 轮后仍有 1 条 findings",
    "1. [次要] 帮助里 [未修好] 的说明有错字（修复：小）",
    "各轮 findings：1 → 1，旧问题均已修复",
    "系统建议：开 PR（只剩次要问题）",
    "详情：https://example.test/c/9",
  ].join("\n"));
});

test("旧格式与摘要行条数不符：按 raw details 生成 Gate question", () => {
  const parse = (body) => parseReviewMarkers([{ body, url: "https://example.test/c/8" }]);
  const cases = [
    [parse("<!-- flow:review round=5 findings=3 tradeoff=no -->\n1. 自由文本 findings"), "1. 自由文本 findings"],
    [parse("<!-- flow:review round=5 findings=3 tradeoff=no -->\n- [次要] 比标记行少两条（修复：小）"), "- [次要] 比标记行少两条（修复：小）"],
  ];
  for (const [reviews, detail] of cases) {
    assert.equal(decideNext(snapshot({ reviews, fixRounds: [1, 2, 3, 4] })).question, [
      "已自动修复 4 轮，审查第 5 轮后仍有 3 条 findings：https://example.test/c/8",
      "各轮 findings：3",
      `最新一轮 findings：${detail}`,
    ].join("\n"));
  }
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
  ]), [{ round: 2, findings: 1, tradeoff: false, url: "https://example.test/c/8", details: "- x", tradeoffBlock: null }]);
  assert.deepEqual(parseGateMarkers([
    { body: "<!-- flow:gate-open round=2 -->", url: "https://example.test/c/9" },
    { body: "<!-- flow:gate round=2 choice=fix -->\n用户选择：再修一轮", url: "https://example.test/c/10" },
    { body: "<!-- flow:gate round=3 choice=t2 -->\n第 3 轮取舍：...", url: "https://example.test/c/11" },
    { body: "<!-- flow:gate round=4 choice=rereview -->\n用户选择：重新审查一轮", url: "https://example.test/c/12" },
  ]), [
    { round: 2, choice: "fix", url: "https://example.test/c/10" },
    { round: 3, choice: "t2", url: "https://example.test/c/11" },
    { round: 4, choice: "rereview", url: "https://example.test/c/12" },
  ]);
});

test("parseReviewMarkers 解析标记行后连续的摘要行", () => {
  assert.deepEqual(parseReviewMarkers([{
    body: [
      "<!-- flow:review round=3 findings=1 tradeoff=no -->",
      "- [重要][回归] 外层过时判断没对齐人工票通知，Flow 卡死（修复：小）",
      "",
      "自由格式的审查正文。",
    ].join("\n"),
    url: "https://example.test/c/12",
  }]), [{
    round: 3, findings: 1, tradeoff: false, url: "https://example.test/c/12",
    details: "- [重要][回归] 外层过时判断没对齐人工票通知，Flow 卡死（修复：小）\n\n自由格式的审查正文。",
    tradeoffBlock: null,
    summaries: [{ text: "[重要][回归] 外层过时判断没对齐人工票通知，Flow 卡死（修复：小）", severity: "重要", source: "回归", size: "小" }],
  }]);
});

test("摘要行条数与 findings 不符、或不是紧跟标记行 → 按旧格式处理", () => {
  const bodies = [
    "<!-- flow:review round=2 findings=2 tradeoff=no -->\n- [次要] 只写了 1 条（修复：小）",
    "<!-- flow:review round=3 findings=1 tradeoff=no -->\n审查正文\n- [次要] 中间隔了正文（修复：小）",
  ];
  assert.deepEqual(parseReviewMarkers(bodies.map((body) => ({ body }))), [
    { round: 2, findings: 2, tradeoff: false, url: null, details: "- [次要] 只写了 1 条（修复：小）", tradeoffBlock: null },
    { round: 3, findings: 1, tradeoff: false, url: null, details: "审查正文\n- [次要] 中间隔了正文（修复：小）", tradeoffBlock: null },
  ]);
});

test("pr.md：开 PR 时按 findings 数量决定正文是否列出摘要行", async () => {
  const spec = await fs.readFile(new URL("../skills/flow/stages/pr.md", import.meta.url), "utf8");
  assert.ok(/findings>0/i.test(spec) && /summary line/i.test(spec), "pr.md 必须写明 findings>0 时列出摘要行");
  assert.ok(/old-format/i.test(spec), "pr.md 必须写明旧格式评论照旧处理");
});

test("review.md：摘要写明中文、约 40 字以内、用户可读且不堆标识符", async () => {
  const spec = await fs.readFile(new URL("../skills/flow/stages/review.md", import.meta.url), "utf8");
  assert.match(spec, /The summary is Chinese, about 40 characters at most, readable by the user,\s*without piling up identifiers\./);
});

test("review.md：有取舍人工票时要读它的评论，里面报的问题算作 findings", async () => {
  const spec = await fs.readFile(new URL("../skills/flow/stages/review.md", import.meta.url), "utf8");
  assert.match(
    spec,
    /If this Flow has a tradeoff human ticket, read its comments; problems reported\s+there count as findings\./,
  );
});

test("review.md：说明如何从 Gate 回写评论找到取舍人工票", async () => {
  const spec = await fs.readFile(new URL("../skills/flow/stages/review.md", import.meta.url), "utf8");
  assert.match(
    spec,
    /Its URL is on the `人工票：` line of the matching\s+`flow:gate` decision comment, and in the decision list above\./,
  );
});

test("review.md：多个取舍只写最卡合并的那个，其余留到下一轮", async () => {
  const spec = await fs.readFile(new URL("../skills/flow/stages/review.md", import.meta.url), "utf8");
  assert.match(
    spec,
    /^If there are multiple tradeoffs, write only the one that most blocks merging; leave the others for a later round\.$/m,
  );
});

test("review.md：一行一语句约定只约束本仓库的预算代码文件", async () => {
  const spec = await fs.readFile(new URL("../skills/flow/stages/review.md", import.meta.url), "utf8");
  const convention = spec.split("\n\n").find((paragraph) => paragraph.startsWith("Only when reviewing orca-workflow itself:"));

  assert.equal(
    convention,
    [
      "Only when reviewing orca-workflow itself: in `skills/flow/flowctl.mjs`,",
      "`install.sh`, `uninstall.sh`, report any line within 120 characters that",
      "contains multiple statements, except short guards such as `if (...) return x;`,",
      "as a Finding (ADR 0007).",
    ].join("\n"),
  );
  assert.doesNotMatch(spec, /^Report any line within 120 characters that contains multiple statements[^\n]*/m);
});
