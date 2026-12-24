import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  flowTasks,
  markQueued,
  parseProgress,
  parseRoutes,
  progressReport,
  reportWaitMs,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

const routes = parseRoutes(ROUTE_TABLE_TEXT);
const now = 1_700_000_000_000;
const commentUrl = "https://github.com/allanpk716/orca-workflow/issues/7#issuecomment-123";

function ticket(number, overrides = {}) {
  return { number, state: "open", skipped: false, human: false, blockedBy: [], ...overrides };
}

function task(overrides = {}) {
  return { id: "task_1", stage: "implement", ticket: 5, attempt: 1, status: "active", ...overrides };
}

function snapshot(overrides = {}) {
  return {
    flow: { id: 7, kind: "feature", status: "active", stage: "implement", title: "Progress reporting" },
    tickets: [], reviews: [], pendingGate: null, commits: 0, commitRefs: [], fixRounds: [],
    gateChoices: [], awaitHumans: [], designDone: false, designSessions: [], lastEvent: null,
    routes, run: { id: "run_1" }, tasks: [], now, ...overrides,
  };
}

test("reportWaitMs：无上次汇报、未到点、到点和超过", () => {
  assert.equal(reportWaitMs(null, 10 * 60_000, now), 0);
  assert.equal(reportWaitMs(now - 5 * 60_000, 10 * 60_000, now), 5 * 60_000);
  assert.equal(reportWaitMs(now - 10 * 60_000, 10 * 60_000, now), 0);
  assert.equal(reportWaitMs(now - 11 * 60_000, 10 * 60_000, now), -60_000);
});

test("progressReport：首次追加当前 Stage，同 Stage 不重复，Stage 变化追加", () => {
  const first = progressReport(snapshot());
  assert.deepEqual(first.state, {
    reportedAt: now, stages: [{ stage: "implement", at: now, route: "claude/opus/high" }], done: null,
  });
  const same = progressReport(snapshot(), first.state);
  assert.equal(same.state.stages.length, 1);
  const changed = progressReport(snapshot({ flow: { ...snapshot().flow, stage: "review" } }), same.state);
  assert.deepEqual(changed.state.stages, [
    { stage: "implement", at: now, route: "claude/opus/high" },
    { stage: "review", at: now, route: "claude/opus/high" },
  ]);
});

test("progressReport：票状态、active 任务和最近输出", () => {
  const data = snapshot({
    tickets: [ticket(1, { state: "closed" }), ticket(2), ticket(3), ticket(4, { skipped: true })],
    tasks: [
      task({ id: "task_2", ticket: 2, attempt: 2, lastOutputAt: now - 5 * 60_000 }),
      task({ id: "task_3", stage: "review", ticket: undefined, round: 1 }),
    ],
  });
  const report = progressReport(data);
  assert.match(report.text, /#1 已完成/);
  assert.match(report.text, /#2 进行中/);
  assert.match(report.text, /#3 待做/);
  assert.match(report.text, /#4 已放下/);
  assert.match(report.text, /Stage review，第 1 轮，attempt 1，最近输出 无输出记录/);
  assert.match(report.text, /Stage implement，票 #2，attempt 2，最近输出 5m 前/);
});

test("progressReport：只剩 gate 任务时不显示 Stage null 或 attempt ?", () => {
  const tasks = flowTasks(7, { tasks: [
    { id: "task_ready_gate", task_title: "flow-7 gate failure", status: "ready", result: null },
    { id: "task_blocked_gate", task_title: "flow-7 gate failure", status: "blocked", result: null },
  ] });
  assert.deepEqual(tasks, []);

  const report = progressReport(snapshot({
    flow: { ...snapshot().flow, stage: "design" },
    tasks,
    pendingGate: { id: "gate_1", question: "审查后仍有 findings，怎么处理？", createdAt: now - 60_000 },
  }));
  assert.doesNotMatch(report.text, /Stage null/);
  assert.doesNotMatch(report.text, /attempt \?/);
  assert.match(report.text, /Worker：无/);
  assert.match(report.text, /等待你：Gate——审查后仍有 findings，怎么处理\？（已等 1m）/);
});

test("progressReport：普通 Gate 没有系统建议时不编造建议", () => {
  const report = progressReport(snapshot({
    flow: { ...snapshot().flow, stage: "implement" },
    pendingGate: { id: "gate_2", question: "需要你确认发布范围", createdAt: now - 60_000 },
  }));
  const gateLine = report.text.split("\n").find((line) => line.startsWith("等待你：Gate——"));
  assert.equal(gateLine, "等待你：Gate——需要你确认发布范围（已等 1m）");
});

test("progressReport：人工票等待显示待你完成、挡住的票和已等时长", () => {
  const report = progressReport(snapshot({
    tickets: [
      ticket(60, { human: true }),
      ticket(63, { blockedBy: [60] }),
      ticket(64, { blockedBy: [60] }),
    ],
    awaitHumans: [{ tickets: [60], createdAt: now - 8 * 60 * 60_000 }],
  }));
  assert.match(report.text, /#60 待你完成/);
  assert.match(report.text, /等待你：完成人工票 #60（挡住 #63、#64）（已等 8h）/);
});

test("progressReport：人工票等待时长取最早通知，集合变化后不清零", () => {
  const report = progressReport(snapshot({
    tickets: [ticket(60, { human: true, state: "closed" }), ticket(65, { human: true })],
    awaitHumans: [
      { tickets: [60, 65], createdAt: now - 2 * 60 * 60_000 },
      { tickets: [65], createdAt: now - 60_000 },
    ],
  }));

  assert.match(report.text, /等待你：完成人工票 #65（挡住 无）（已等 2h）/);
});

test("progressReport：待决 Gate 等待行按创建时间显示时长", () => {
  const report = progressReport(snapshot({
    flow: { ...snapshot().flow, stage: "review" },
    reviews: [{ round: 2, findings: 3, tradeoff: false }],
    pendingGate: { id: "gate_1", question: "审查第 2 轮后仍有 3 条 findings", createdAt: now - 8 * 60 * 60_000 },
  }));
  assert.match(report.text, /等待你：Gate——审查第 2 轮后仍有 3 条 findings（已等 8h）/);
});

test("progressReport：Gate 等待行写明发生了什么和建议选哪个", () => {
  const report = progressReport(snapshot({
    flow: { ...snapshot().flow, stage: "review" },
    pendingGate: {
      id: "gate_1", createdAt: now - 60_000,
      question: [
        "已自动修复 4 轮，审查第 5 轮后仍有 1 条 findings",
        "1. [重要] API 错误码未收敛（修复：小）",
        "系统建议：再修一轮（还有重要问题）",
      ].join("\n"),
    },
  }));
  const gateLine = report.text.split("\n").find((line) => line.startsWith("等待你：Gate——"));
  assert.equal(gateLine, "等待你：Gate——已自动修复 4 轮，审查第 5 轮后仍有 1 条 findings；建议选：再修一轮（还有重要问题）（已等 1m）");
});

test("progressReport：#52 失败 Gate 压成人话并保留提交证据", () => {
  const question = [
    "第 1 轮修复 第 3 次失败：第 1 轮修复 Worker 已结束，但 flow-52 上没有 review-fix round=1 的提交",
    "flow 分支上最近的提交：",
    "1717cc0 Review-Fix round=1 #52: fix parsing",
  ].join("\n");
  const report = progressReport(snapshot({
    flow: { ...snapshot().flow, kind: "fix", stage: "review" },
    pendingGate: { id: "gate_1", question, createdAt: now - 60_000 },
  }));
  const gateLine = report.text.split("\n").find((line) => line.startsWith("等待你：Gate——"));
  assert.equal(
    gateLine,
    "等待你：Gate——第 1 轮修复 Worker 跑完了，但没找到符合要求的提交；" +
      "证据：1717cc0 Review-Fix round=1 #52: fix parsing；建议选：再试一次，先看证据（已等 1m）",
  );
});

test("progressReport：全局排队时在当前 Stage 后注明", async () => {
  const state = await trackedMkdtemp(path.join(os.tmpdir(), "flow-progress-queue-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const worktree = "/worktrees/flow-7";
    await markQueued(7, worktree);
    const queued = progressReport(snapshot({
      worktree,
      globalWorkers: { running: 1, limit: 1, full: true },
    }));
    assert.match(queued.text, /当前 Stage：implement，已持续 <1m（全局排队中）/);

    const notFull = progressReport(snapshot({
      worktree,
      globalWorkers: { running: 0, limit: 1, full: false },
    }));
    assert.doesNotMatch(notFull.text, /全局排队中/);

    await markQueued(7, worktree, { now: () => Date.now() - 61_000 });
    const stale = progressReport(snapshot({
      worktree,
      globalWorkers: { running: 1, limit: 1, full: true },
    }));
    assert.doesNotMatch(stale.text, /全局排队中/);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("progressReport：旧格式失败 Gate 没有证据行时不预设没有提交", () => {
  const question = "第 1 轮修复 第 3 次失败：第 1 轮修复 Worker 已结束，但 flow-52 上没有 review-fix round=1 的提交";
  const report = progressReport(snapshot({
    flow: { ...snapshot().flow, kind: "fix", stage: "review" },
    pendingGate: { id: "gate_1", question, createdAt: now - 60_000 },
  }));
  const gateLine = report.text.split("\n").find((line) => line.startsWith("等待你：Gate——"));
  assert.equal(
    gateLine,
    "等待你：Gate——第 1 轮修复 Worker 跑完了，但没找到符合要求的提交；建议选：再试一次（已等 1m）",
  );
});

test("progressReport：额度用尽的失败 Gate 保留额度原因", () => {
  const question = [
    "第 1 轮修复 第 3 次失败（额度用尽，未自动重试）：第 1 轮修复 Worker 已结束，但 flow-52 上没有 review-fix round=1 的提交",
    "系统建议：等一会儿再重试",
  ].join("\n");
  const report = progressReport(snapshot({
    flow: { ...snapshot().flow, kind: "fix", stage: "review" },
    pendingGate: { id: "gate_1", question, createdAt: now - 60_000 },
  }));
  const gateLine = report.text.split("\n").find((line) => line.startsWith("等待你：Gate——"));
  assert.equal(
    gateLine,
    "等待你：Gate——额度用尽，未自动重试：第 1 轮修复 Worker 跑完了，但没找到符合要求的提交；" +
      "建议选：等一会儿再重试（已等 1m）",
  );
});

test("progressReport：提交证据属于别的票时不预设认出失败", () => {
  const question = [
    "票 #12 的实现 第 2 次失败：票 #12 的实现 Worker 已结束，但 flow-7 上没有引用 #12 的提交",
    "flow 分支上最近的提交：",
    "abc1234 feat: ticket #11 done (#11)",
  ].join("\n");
  const report = progressReport(snapshot({
    flow: { ...snapshot().flow, stage: "implement" },
    pendingGate: { id: "gate_1", question, createdAt: now - 60_000 },
  }));
  const gateLine = report.text.split("\n").find((line) => line.startsWith("等待你：Gate——"));
  assert.equal(
    gateLine,
    "等待你：Gate——票 #12 的实现 Worker 跑完了，但没找到符合要求的提交；" +
      "证据：abc1234 feat: ticket #11 done (#11)；建议选：再试一次，先看证据（已等 1m）",
  );
});

test("progressReport：rebase 和 PR 失败 Gate 保留各自原因", () => {
  const gateLine = (question) =>
    progressReport(snapshot({
      flow: { ...snapshot().flow, kind: "fix", stage: "pr" },
      pendingGate: { id: "gate_1", question, createdAt: now - 60_000 },
    })).text.split("\n").find((line) => line.startsWith("等待你：Gate——"));
  assert.equal(
    gateLine("rebase 解冲突 第 2 次失败：rebase Worker 已结束，但 PR 仍与 base 冲突\n系统建议：再试一次"),
    "等待你：Gate——rebase Worker 已结束，但 PR 仍与 base 冲突；建议选：再试一次（已等 1m）",
  );
  assert.equal(
    gateLine("PR 第 2 次失败：PR Worker 已结束，但没有找到 Flow PR\n系统建议：再试一次"),
    "等待你：Gate——PR Worker 已结束，但没有找到 Flow PR；建议选：再试一次（已等 1m）",
  );
});

test("progressReport：多行审查 Gate question 压成一行可读的话", () => {
  const report = progressReport(snapshot({
    flow: { ...snapshot().flow, stage: "review" },
    reviews: [{ round: 2, findings: 1, tradeoff: false }],
    pendingGate: {
      id: "gate_1", createdAt: now - 60_000,
      question: [
        "审查第 2 轮后仍有 1 条 findings",
        "1. [次要] 示例问题（修复：小）",
        "各轮 findings：1 → 1，旧问题均已修复",
        "系统建议：开 PR（只剩次要问题）",
        "详情：https://example.test/c/8",
      ].join("\n"),
    },
  }));
  const gateLine = report.text.split("\n").find((line) => line.startsWith("等待你：Gate——"));
  assert.equal(gateLine, "等待你：Gate——审查第 2 轮后仍有 1 条 findings；建议选：开 PR（只剩次要问题）（已等 1m）");
  assert.equal(report.text.split("\n").filter((line) => line.startsWith("等待你：Gate")).length, 1);
});

test("progressReport：Gate 与人工票等待可以同时出现，长问题截断", () => {
  const question = `${"长".repeat(100)}\n系统建议：再修一轮`;
  const report = progressReport(snapshot({
    tickets: [ticket(60, { human: true }), ticket(63, { blockedBy: [60] })],
    awaitHumans: [{ tickets: [60], createdAt: now - 8 * 60 * 60_000 }],
    pendingGate: { id: "gate_1", question, createdAt: now - 8 * 60 * 60_000 },
  }));
  const gateLine = report.text.split("\n").find((line) => line.startsWith("等待你：Gate——"));
  assert.equal(gateLine, `等待你：Gate——${"长".repeat(60)}…；建议选：再修一轮（已等 8h）`);
  assert.match(report.text, /等待你：完成人工票 #60（挡住 #63）（已等 8h）/);
});

test("progressReport：fix Flow 没有票也不报错", () => {
  const report = progressReport(snapshot({
    flow: { ...snapshot().flow, kind: "fix", stage: "diagnose" },
    tasks: [task({ stage: "diagnose", ticket: undefined })],
  }));
  assert.match(report.text, /Flow #7 进度/);
  assert.doesNotMatch(report.text, /票状态/);
  assert.match(report.text, /Stage diagnose，整个 Flow/);
});

test("progressReport：完成汇总包含每个 Stage 的 Route、耗时和总耗时", () => {
  const previous = {
    reportedAt: now - 5 * 60_000,
    stages: [
      { stage: "design", at: now - 65 * 60_000, route: "claude/opus/high" },
      { stage: "implement", at: now - 5 * 60_000, route: "claude/opus/high" },
    ],
    done: null,
  };
  const report = progressReport(snapshot(), previous, { done: true });
  assert.match(report.text, /Flow #7 完成汇总/);
  assert.match(report.text, /Stage design：Route claude\/opus\/high，耗时 1h00m/);
  assert.match(report.text, /Stage implement：Route claude\/opus\/high，耗时 5m/);
  assert.match(report.text, /总耗时：1h05m/);
});

test("progressReport：pi 的 provider/id 模型编码进标记，读回显示完整模型 id", () => {
  const piRoutes = parseRoutes(
    ROUTE_TABLE_TEXT.replace("implement = claude / opus / high", "implement = pi / zai-coding-cn/glm-5.3 / high"),
  );
  const report = progressReport(snapshot({ routes: piRoutes }));

  assert.equal(report.state.stages[0].route, "pi/zai-coding-cn%2Fglm-5.3/high");
  assert.match(report.body, /stages=implement@1700000000000@pi\/zai-coding-cn%2Fglm-5\.3\/high/);
  assert.match(report.text, /Stage implement：Route pi\/zai-coding-cn\/glm-5\.3\/high，耗时/);
  assert.deepEqual(parseProgress([{ body: report.body, url: commentUrl }]), {
    commentUrl,
    ...report.state,
  });

  const next = progressReport(
    snapshot({ routes: piRoutes, flow: { ...snapshot().flow, stage: "review" } }),
    report.state,
  );
  assert.match(
    next.body,
    /stages=implement@1700000000000@pi\/zai-coding-cn%2Fglm-5\.3\/high,review@1700000000000@claude\/opus\/high/,
  );
  assert.match(next.text, /Route pi\/zai-coding-cn\/glm-5\.3\/high/);
  assert.match(next.text, /Route claude\/opus\/high/);
});

test("parseProgress：旧标记里的 claude/opus/high 照旧解析", () => {
  const marker = "<!-- flow:progress reported=600000 stages=diagnose@100000@claude/opus/high -->";
  assert.deepEqual(parseProgress([{ body: marker }]), {
    commentUrl: null,
    reportedAt: 600000,
    stages: [{ stage: "diagnose", at: 100000, route: "claude/opus/high" }],
    done: null,
  });
});

test("progressReport body 可以解析回同一份 state，多条标记取第一条，无标记返回 null", () => {
  const report = progressReport(snapshot(), null, { done: true });
  assert.deepEqual(parseProgress([{ body: report.body, url: commentUrl }]), { commentUrl, ...report.state });
  const first = progressReport(snapshot({ now: now - 20_000 })).body;
  const second = progressReport(snapshot({ now: now - 10_000 })).body;
  assert.equal(parseProgress([{ body: first }, { body: second }]).reportedAt, now - 20_000);
  assert.equal(parseProgress([{ body: "普通评论" }, { body: "<!-- flow:review round=1 findings=0 tradeoff=no -->" }]), null);
});

test("软链调用 flowctl 与真实路径行为一致", async () => {
  const temp = await trackedMkdtemp(path.join(os.tmpdir(), "flowctl-progress-"));
  try {
    const skillDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../skills/flow");
    const link = path.join(temp, "flow");
    await fs.symlink(skillDir, link, "dir");
    const args = [path.join(link, "flowctl.mjs"), "definitely-not-a-command"];
    const linked = spawnSync(process.execPath, args, { encoding: "utf8" });
    const real = spawnSync(process.execPath, [path.join(skillDir, "flowctl.mjs"), "definitely-not-a-command"], { encoding: "utf8" });
    assert.equal(linked.status, real.status);
    assert.equal(linked.stdout, real.stdout);
    assert.equal(linked.stderr, real.stderr);
    assert.notEqual(linked.status, 0);
    assert.match(linked.stderr, /not implemented: definitely-not-a-command/);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
