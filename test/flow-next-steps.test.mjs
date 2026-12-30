import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { trackedMkdtemp, trackedMkdtempSync } from "./helpers/tempdir.mjs";

import {
  ciFailureSummary,
  ciState,
  collectStatus,
  failedChecks,
  flowState,
  parseDependencies,
  renderStatusText,
  runStatusCommand,
  statusModel,
  switchTerminal,
  unclaimedIssues,
} from "../skills/flow/flowctl.mjs";

function json(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
}

const runList = json("orca-run-list-flow.json"), runShow = json("orca-run-show-flow.json");
const terminalList = json("orca-terminal-list-flow.json");
const testState = await trackedMkdtemp(path.join(os.tmpdir(), "flow-next-steps-state-"));
process.env.XDG_STATE_HOME = testState;
process.env.FLOW_TEMP_ROOT = path.join(testState, "flow-temp");

function issue(number, overrides = {}) {
  return {
    number, title: `Issue ${number}`, url: `https://example.test/issues/${number}`, labels: [],
    ...overrides,
  };
}

function flowTickets(parent, total, completed, first = 1000) {
  return Array.from({ length: total }, (_, index) => ({
    number: first + index,
    title: `Ticket ${first + index}`,
    parent,
    state: index < completed ? "CLOSED" : "OPEN",
  }));
}

let fakeRepoSequence = 0;

function makeStatusIo({ issues = [], pulls = [], gates = {} } = {}) {
  const github = fakeGithub({ name: `r${++fakeRepoSequence}`, issues, pulls });
  const calls = [];
  const commonDir = trackedMkdtempSync(path.join(os.tmpdir(), "flow-next-steps-common-"));
  const dynamicRunList = {
    runs: [
      { id: "run_7", objective: "flow-7: Fix greeting output" },
      { id: "run_8", objective: "flow-8: Second Flow" },
    ],
  };
  const terminals = {
    terminals: [
      { handle: "term_coord", worktreePath: "/worktrees/flow-7", verdict: "live" },
      { handle: "term_8", worktreePath: "/worktrees/flow-8", verdict: "live" },
    ],
  };
  const orca = async (command, args) => {
    calls.push({ tool: "orca", command, args });
    if (command === "orchestration" && args[0] === "run-list") return dynamicRunList;
    if (command === "orchestration" && args[0] === "run-show") {
      return { run: { coordinator_handle: args[2] === "run_7" ? "term_coord" : "term_8" } };
    }
    if (command === "terminal" && args[0] === "list") return terminals;
    if (command === "orchestration" && args[0] === "gate-list") return { gates: gates[args[2]] ?? [] };
    return {};
  };
  const gh = async (args, options) => {
    calls.push({ tool: "gh", command: args[0], args });
    return github.gh(args, options);
  };
  gh.fetch = github.fetch;
  const git = async (args) => {
    calls.push({ tool: "git", command: args[0], args });
    if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${github.state.origin}\n`;
    if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return `${commonDir}\n`;
    if (args[0] === "worktree" && args[1] === "list") {
      return "worktree /worktrees/flow-7\nbranch refs/heads/flow-7\nworktree /worktrees/flow-8\nbranch refs/heads/flow-8\n";
    }
    return "";
  };
  return { calls, github, orca, gh, git, trackerSetting: { kind: "github", scope: "global" } };
}

function ghReadCommands(io) {
  return io.calls.filter((call) => call.tool === "gh" && (
    (call.command === "issue" && ["view", "list"].includes(call.args[1]))
    || (call.command === "pr" && ["view", "list"].includes(call.args[1]))
    || call.command === "api"
  ));
}

const flow = { id: 7, kind: "fix", status: "ready", stage: "pr", title: "Fix greeting output" };

test("failedChecks uses the CI failure rule and shared check metadata", () => {
  const pr = { statusCheckRollup: [
    { name: "build", conclusion: "FAILURE", detailsUrl: "https://ci.test/actions/runs/123" },
    { context: "lint", state: "ERROR", targetUrl: "https://ci.test/checks/lint" },
    { conclusion: "ACTION_REQUIRED" },
    { name: "ok", conclusion: "SUCCESS" },
  ] };
  assert.deepEqual(failedChecks(pr), [
    { name: "build", url: "https://ci.test/actions/runs/123", runId: "123" },
    { name: "lint", url: "https://ci.test/checks/lint", runId: null },
    { name: "未命名 check", url: null, runId: null },
  ]);
  assert.equal(ciState(pr).status, "failed");
});

test("ciFailureSummary lists two failed checks and counts the rest", () => {
  const pr = (conclusions) => ({
    statusCheckRollup: conclusions.map((conclusion, index) => ({ name: `check ${index + 1}`, conclusion })),
  });
  assert.equal(ciFailureSummary(pr([])), "");
  assert.equal(ciFailureSummary(pr(["FAILURE"])), "check 1");
  assert.equal(ciFailureSummary(pr(["FAILURE", "ERROR"])), "check 1、check 2");
  assert.equal(ciFailureSummary(pr(["FAILURE", "ERROR", "ACTION_REQUIRED"])), "check 1、check 2 等 3 项");
});

test("status 在未选 Tracker 时把 4 项编号菜单排在最前且跳过 Tracker 查询", async () => {
  const io = makeStatusIo();
  const githubOrigin = io.git;
  io.git = async (args) => (args[0] === "remote" ? "" : githubOrigin(args));
  const lines = await collectStatus({ ...io, trackerSetting: null });
  assert.deepEqual(lines, [
    "需要你处理：",
    "1. 本仓库用文件 Tracker（不用 GitHub）（推荐） → /flow tracker files",
    "2. 本仓库用 GitHub → /flow tracker github",
    "3. 所有仓库默认用文件 Tracker（不用 GitHub）（推荐） → /flow tracker files --global",
    "4. 所有仓库默认用 GitHub → /flow tracker github --global",
  ]);
  assert.equal(io.calls.some(({ tool }) => tool === "gh"), false);
  assert.deepEqual(
    io.calls.filter(({ tool }) => tool === "orca").map(({ command, args }) => `${command} ${args.join(" ")}`),
    ["plugin list --json"],
  );
});

test("flowState covers every user-visible next-step state", () => {
  const pr = (overrides = {}) => ({
    state: "OPEN", url: "https://example.test/pull/9", isDraft: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.test/9" }],
    ...overrides,
  });
  assert.deepEqual(flowState(flow, { pr: pr() }).steps, [
    { text: "#7 已完成 · 只差合并 → /flow merge 7", command: "/flow merge 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ local: true, statusCheckRollup: [] }) }).steps, [
    { text: "#7 已完成 · 只差合并 → /flow merge 7", command: "/flow merge 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.test/failed" }] }) }).steps, [
    { text: "#7 PR CI 失败：未命名 check → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ statusCheckRollup: [
    { name: "build", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.test/failed" },
    { name: "lint", status: "COMPLETED", conclusion: "ERROR", detailsUrl: "https://ci.test/failed" },
    { name: "test", status: "COMPLETED", conclusion: "ACTION_REQUIRED", detailsUrl: "https://ci.test/failed" },
  ] }) }).steps, [
    { text: "#7 PR CI 失败：build、lint 等 3 项 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://ci.test/running" }] }) }).steps, [
    { text: "#7 PR CI 进行中 → https://ci.test/running", link: "https://ci.test/running" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ statusCheckRollup: [
    { status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://ci.test/running" },
    { status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.test/failed" },
  ] }) }).steps, [
    { text: "#7 PR CI 失败：未命名 check → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ isDraft: true }) }).steps, [
    { text: "#7 PR 是 draft → 先标记 ready：https://example.test/pull/9", link: "https://example.test/pull/9" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ mergeable: "CONFLICTING" }) }).steps, [
    { text: "#7 PR 与 main 冲突 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ mergeable: "CONFLICTING", local: true }) }).steps, [
    { text: "#7 与 main 冲突 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState({ ...flow, baseBranch: "master" }, { pr: pr({ mergeable: "CONFLICTING" }) }).steps, [
    { text: "#7 PR 与 master 冲突 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ mergeable: "UNKNOWN" }) }).steps, [
    { text: "#7 PR 合并状态检查中，稍后再看" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ mergeable: undefined }) }).steps, [
    { text: "#7 PR 合并状态检查中，稍后再看" },
  ]);

  const active = { ...flow, status: "active", stage: "implement" };
  assert.deepEqual(flowState(active, { coordinatorOnline: true }).steps, []);
  assert.deepEqual(flowState(active, { coordinatorOnline: false }).steps, [
    { text: "#7 已中断 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(active, {
    coordinatorOnline: true, coordinatorHandle: "term_coord", pendingGate: { question: "合并前确认" },
  }).steps, [
    { text: "#7 待决 Gate：合并前确认 → 到 Coordinator 标签页回答（/flow switch term_coord）", command: "/flow switch term_coord" },
  ]);
  assert.deepEqual(flowState(active, { pendingGate: { question: "合并前确认" } }).steps, [
    { text: "#7 已中断 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(active, { coordinatorOnline: true, humanTickets: [{ number: 12, state: "open", url: "https://example.test/issues/12" }] }).steps, [
    { text: "#7 等人工票 #12，做完关票即可 → https://example.test/issues/12", link: "https://example.test/issues/12" },
  ]);
  assert.deepEqual(flowState(active, {
    coordinatorOnline: true,
    humanTickets: [{ number: 12, state: "open", url: "https://example.test/issues/12", title: "人工：等 #13" }],
    flowStates: new Map([[13, { status: "pr_open", description: "已完成 · 只差合并" }]]),
  }).steps, [
    {
      text: "#7 等人工票 #12：等 #13 → 先 /flow merge 13 → https://example.test/issues/12",
      hint: "先 /flow merge 13",
      link: "https://example.test/issues/12",
    },
  ]);
  const design = { ...active, stage: "design", status: "active" };
  assert.deepEqual(flowState(design, { designSessionHandle: "term_design" }).steps, [
    { text: "#7 讨论中 → 到 Design session 标签页参与（/flow switch term_design）", command: "/flow switch term_design" },
  ]);
  assert.deepEqual(flowState(design, { coordinatorOnline: true }).steps, [
  ]);
  assert.deepEqual(flowState(design, {
    coordinatorOnline: true, coordinatorHandle: "term_coord", pendingGate: { question: "合并前确认" },
  }).steps, [
    { text: "#7 待决 Gate：合并前确认 → 到 Coordinator 标签页回答（/flow switch term_coord）", command: "/flow switch term_coord" },
  ]);

  assert.deepEqual(flowState(flow, { pr: { state: "CLOSED" } }).steps, [
    { text: "#7 PR 已关闭未合并 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: null }).steps, [
    { text: "#7 未找到 PR → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: { state: "MERGED" } }).steps, [
    { text: "#7 已合并，未清理 → /flow", command: "/flow" },
  ]);
  assert.deepEqual(flowState(flow, { pr: { state: "MERGED" }, cleanup: { error: "删除远程分支：protected branch" } }).steps, [
    { text: "#7 已合并，清理失败：删除远程分支：protected branch → /flow", command: "/flow" },
  ]);
  assert.deepEqual(flowState({ ...flow, status: "stopped" }, {}).steps, [
    { text: "#7 已停止 → /flow resume 7", command: "/flow resume 7" },
  ]);
});

test("switchTerminal asks Orca to switch to the exact handle", async () => {
  const calls = [];
  const orca = async (command, args) => {
    calls.push([command, ...args]);
    return { ok: true };
  };
  assert.equal(await switchTerminal("term_coord", { orca }), "已切换到标签页 term_coord");
  assert.deepEqual(calls, [["terminal", "switch", "--terminal", "term_coord", "--json"]]);
  await assert.rejects(() => switchTerminal("", { orca }), /usage: flowctl switch <handle>/);
});

test("human ticket order follows the dependency Flow state", () => {
  const active = { ...flow, status: "active", stage: "implement" };
  const info = (dependency) => ({
    coordinatorOnline: true,
    humanTickets: [{
      number: 12, state: "open", url: "https://example.test/issues/12",
      title: "人工：#8 合并到 main 后关闭本票",
    }],
    flowStates: new Map([[8, dependency]]),
  });
  assert.deepEqual(flowState(active, info({ status: "pr_open", description: "已完成 · 只差合并" })).steps, [{
    text: "#7 等人工票 #12：#8 合并到 main 后关闭本票 → 先 /flow merge 8 → https://example.test/issues/12",
    hint: "先 /flow merge 8",
    link: "https://example.test/issues/12",
  }]);
  assert.deepEqual(flowState(active, info({ status: "active", description: "stage:implement" })).steps, [{
    text: "#7 等人工票 #12：#8 合并到 main 后关闭本票 → 等 #8 完成（当前 stage:implement） → https://example.test/issues/12",
    hint: "等 #8 完成（当前 stage:implement）",
    link: "https://example.test/issues/12",
  }]);
  assert.deepEqual(flowState(active, info({ status: "done", description: "已合并，已清理" })).steps, [{
    text: "#7 等人工票 #12：#8 合并到 main 后关闭本票 → https://example.test/issues/12",
    link: "https://example.test/issues/12",
  }]);
});

test("Gate next-step line summarizes the event and recommendation", () => {
  const active = { ...flow, status: "active", stage: "review" };
  const question = [
    "已自动修复 4 轮，审查第 5 轮后仍有 1 条 findings",
    "1. [重要] API 错误码未收敛（修复：小）",
    "各轮 findings：3 → 2 → 1 → 1 → 1",
    "系统建议：再修一轮（还有重要问题）",
    "详情：https://example.test/comments/8",
  ].join("\n");
  assert.deepEqual(flowState(active, {
    coordinatorOnline: true, coordinatorHandle: "term_coord", pendingGate: { question },
  }).steps, [{
    text: "#7 待决 Gate：已自动修复 4 轮，审查第 5 轮后仍有 1 条 findings；建议选：再修一轮（还有重要问题） → 到 Coordinator 标签页回答（/flow switch term_coord）",
    command: "/flow switch term_coord",
  }]);
});

test("flowState omits advice for an ordinary Gate without a recommendation", () => {
  const active = { ...flow, status: "active", stage: "implement" };
  assert.deepEqual(flowState(active, {
    coordinatorOnline: true,
    coordinatorHandle: "term_coord",
    pendingGate: { question: "需要你确认发布范围" },
  }).steps, [
    { text: "#7 待决 Gate：需要你确认发布范围 → 到 Coordinator 标签页回答（/flow switch term_coord）", command: "/flow switch term_coord" },
  ]);
});

test("unclaimedIssues excludes Flow and child issues, marks triage, and caps at ten", () => {
  const rows = Array.from({ length: 12 }, (_, index) => issue(101 + index));
  rows.push(issue(113, { parent: { number: 7 } }));
  rows.push(issue(114, { labels: [{ name: "flow:fix" }] }));
  rows[3].labels = { nodes: [{ name: "needs-triage" }] };
  rows.at(-1).labels = { nodes: [{ name: "flow:fix" }] };
  const result = unclaimedIssues(rows);
  assert.equal(result.items.length, 10);
  assert.equal(result.more, 2);
  assert.deepEqual(result.items[3], {
    number: 104,
    text: "#104 Issue 104（待分诊） → /flow #104",
    command: "/flow #104",
  });
});

test("parseDependencies reads only the numbered list after the dependency marker", () => {
  assert.deepEqual(parseDependencies([
    "依赖: #59、#60",
    "#61 引用别的 issue，不算依赖登记",
    "说明里的 #61 不算",
    "  依赖：#62,#63 之后有说明 #64",
    "依赖: #65 因为 #66 已经在说明里",
    "依赖：#67",
    "依赖: 因为不是编号 #68",
  ]), [59, 60, 62, 63, 65, 67]);
});

test("statusModel exposes running Flow metadata and stage start time", async () => {
  const activeFlow = issue(7, {
    title: "Fix greeting output", labels: ["flow:fix", "flow:active", "stage:implement"],
    comments: [{
      body: "<!-- flow:progress reported=600000 stages=diagnose@100000@claude/opus/high,implement@500000@codex/glm-5.3/high -->",
    }],
  });
  const secondFlow = issue(8, { title: "Second Flow", labels: ["flow:fix", "flow:active", "stage:review"] });
  const io = makeStatusIo({
    issues: [activeFlow, secondFlow, ...flowTickets(7, 14, 4), ...flowTickets(8, 14, 4, 1100)],
  });
  const model = await statusModel(io);
  const { cache, updates, ...modelWithoutCache } = model;
  assert.deepEqual(cache, null);
  assert.deepEqual(Object.keys(updates), ["workflow", "plugin"]);
  assert.deepEqual(modelWithoutCache, {
    actions: [],
    running: [{
      flowId: 7,
      title: "Fix greeting output",
      kind: "fix",
      stage: "implement",
      stageStartedAt: 500000,
      tickets: { completed: 4, total: 14 },
      coordinator: "online",
      hasAction: false,
    }, {
      flowId: 8,
      title: "Second Flow",
      kind: "fix",
      stage: "review",
      stageStartedAt: null,
      tickets: { completed: 4, total: 14 },
      coordinator: "online",
      hasAction: false,
    }],
    unclaimed: { items: [], more: 0, mergeFirst: [], error: null },
    waiting: { items: [], more: 0, error: null },
    completed: [],
    cooldown: null,
    throttle: null,
  });
});

test("renderStatusText renders the shared model with model-assigned numbers", () => {
  const model = {
    actions: [
      {
        flowId: 9, tier: 0, status: "query_failed", text: "#9 查询失败", label: "#9 查询失败",
        action: null, command: null, link: null, index: null,
      },
      {
        flowId: 8, tier: 1, status: "pending_gate", text: "#8 待决 Gate → 到 Coordinator 标签页回答",
        label: "#8 待决 Gate", action: "到 Coordinator 标签页回答", command: "/flow switch term_8", link: null, index: 1,
      },
      {
        flowId: 7, tier: 5, status: "pr_mergeable_unknown", text: "#7 PR 合并状态检查中，稍后再看",
        label: "#7 PR 合并状态检查中，稍后再看", action: null, command: null, link: null, index: null,
      },
    ],
    running: [{ flowId: 10, hasAction: false, stage: "implement", tickets: { completed: 1, total: 2 } }],
    unclaimed: {
      items: [
        { number: 12, title: "Issue 12", triage: true, text: "#12 Issue 12（待分诊）", label: "#12 Issue 12（待分诊）", action: null, command: null, index: null },
        { number: 11, title: "Issue 11", triage: false, text: "#11 Issue 11 → /flow #11", label: "#11 Issue 11", action: "/flow #11", command: "/flow #11", index: 2 },
      ],
      more: 2,
      mergeFirst: [7],
      error: null,
    },
    waiting: {
      items: [{ number: 13, title: "Issue 13", triage: false, waitingOn: [59, 60] }],
      more: 0,
      error: null,
    },
  };
  assert.deepEqual(renderStatusText(model, { numbered: true }), [
    "需要你处理：",
    "#9 查询失败",
    "1. #8 待决 Gate → 到 Coordinator 标签页回答",
    "#7 PR 合并状态检查中，稍后再看",
    "运行中：#10 stage:implement 票 1/2",
    "未接手 issue（先 /flow merge 7 再开，新 worktree 要基于最新 main）：",
    "#12 Issue 12（待分诊）",
    "2. #11 Issue 11 → /flow #11",
    "另有 2 个",
    "等待中：",
    "#13 Issue 13 → 等 #59、#60 合并",
  ]);
});

test("collectStatus orders actions, applies merge-first, and uses the shared renderer", async () => {
  const io = makeStatusIo({
    issues: [9, 8, 7, 6, 5].map((id) => issue(id, { title: `Flow ${id}`, labels: ["flow:fix", "flow:ready", "stage:pr"] }))
      .concat([issue(20)]),
    pulls: [
      { number: 15, state: "OPEN", headBranch: "flow-5", isDraft: true, mergeable: "MERGEABLE", url: "https://example.test/pull/15" },
      { number: 16, state: "OPEN", headBranch: "flow-6", isDraft: false, mergeable: "CONFLICTING", url: "https://example.test/pull/16" },
      {
        number: 17, state: "OPEN", headBranch: "flow-7", isDraft: false, mergeable: "MERGEABLE",
        url: "https://example.test/pull/17",
        checks: [{ status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.test/17" }],
      },
      {
        number: 18, state: "OPEN", headBranch: "flow-8", isDraft: false, mergeable: "MERGEABLE",
        url: "https://example.test/pull/18",
        checks: [{ status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://ci.test/18" }],
      },
    ],
  });
  io.github.state.restError = (requestPath) =>
    String(requestPath).includes("flow-9") ? new Error("boom") : null;
  const expected = [
    "需要你处理：",
    "#9 Flow 9 查询失败：GitHub 请求失败：boom",
    "1. #5 stage:pr 票 - · PR 是 draft → 先标记 ready：https://example.test/pull/15",
    "2. #6 stage:pr 票 - · PR 与 main 冲突 → /flow resume 6",
    "3. #7 stage:pr 票 - · 已完成 · 只差合并 → /flow merge 7",
    "4. #8 stage:pr 票 - · PR CI 进行中 → https://ci.test/18",
    "未接手 issue（先 /flow merge 7 再开，新 worktree 要基于最新 main）：",
    "#20 Issue 20",
  ];
  const model = await statusModel(io);
  assert.deepEqual(model.unclaimed.mergeFirst, [7]);
  assert.deepEqual(await collectStatus(io), expected);
  assert.deepEqual(renderStatusText(model), expected);
});

test("statusModel keeps Watch numbers stable when /flow cleanup succeeds", async () => {
  const io = makeStatusIo({
    issues: [
      issue(7, { title: "Fix greeting output", labels: ["flow:fix", "flow:ready", "stage:pr"] }),
      ...flowTickets(7, 14, 4),
      issue(8, { title: "Second Flow", labels: ["flow:fix", "flow:ready", "stage:pr"] }),
      ...flowTickets(8, 14, 4, 1100),
      issue(20),
    ],
    pulls: [
      { number: 9, url: "https://example.test/pull/9", state: "MERGED", headBranch: "flow-7" },
      {
        number: 10, url: "https://example.test/pull/10", state: "OPEN", headBranch: "flow-8",
        isDraft: false, mergeable: "MERGEABLE",
        checks: [{ status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://ci.test/10" }],
      },
    ],
  });
  const numbered = (model) => [...model.actions, ...model.unclaimed.items]
    .filter((item) => item.index !== null)
    .map((item) => [item.index, item.flowId ?? item.number, item.command ?? item.link]);

  const beforeCleanup = await statusModel({ ...io, cleanup: false });
  const afterCleanup = await statusModel({ ...io, cleanup: true });
  assert.deepEqual(numbered(beforeCleanup), [
    [1, 7, "/flow"],
    [2, 8, "https://ci.test/10"],
    [3, 20, "/flow #20"],
  ]);
  assert.deepEqual(numbered(afterCleanup), [
    [1, 7, null],
    [2, 8, "https://ci.test/10"],
    [3, 20, "/flow #20"],
  ]);
  assert.deepEqual(renderStatusText(afterCleanup), [
    "需要你处理：",
    "2. #8 stage:pr 票 4/14 · PR CI 进行中 → https://ci.test/10",
    "未接手 issue：",
    "3. #20 Issue 20 → /flow #20",
    "#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）",
  ]);
});

test("statusModel moves issues with unresolved dependencies into waiting", async () => {
  const io = makeStatusIo({
    issues: [
      issue(21, {
        body: "依赖: #59、#60\n说明里的 #70 不算",
        comments: [
          ...Array.from({ length: 99 }, (_, index) => ({ body: `说明 ${index}` })),
          { body: "依赖：#60" },
          { body: "依赖：#61" },
        ],
      }),
      issue(22, { body: "依赖: #62" }),
      issue(23),
      issue(24, { body: "依赖: #63" }),
      // 59 是开着的 PR（开了所以未解决，又不出现在未接手 issue 里）；
      // 60 已关闭、62 已合并；61、63 不存在。
      { number: 60, title: "Dependency issue", state: "CLOSED" },
    ],
    pulls: [
      { number: 59, title: "Dependency pull", state: "OPEN", headBranch: "dep-59", headSha: "sha-59", mergeable: "MERGEABLE" },
      { number: 62, title: "Dependency pull", state: "MERGED", headBranch: "dep-62", headSha: "sha-62" },
    ],
  });
  const model = await statusModel(io);
  const listingQuery = io.github.requests
    .find((request) => request.kind === "graphql" && /issues\(first:10,states:OPEN/.test(String(request.query ?? "")))?.query;
  assert.match(String(listingQuery), /body/);
  assert.match(String(listingQuery), /comments\(first:100\)\{nodes\{databaseId id body createdAt url\}pageInfo\{hasNextPage endCursor\}\}/);
  assert.deepEqual(model.unclaimed.items.map((item) => item.number), [22, 23]);
  assert.deepEqual(model.waiting.items, [{
    number: 21,
    title: "Issue 21",
    triage: false,
    waitingOn: [59, 61],
  }, {
    number: 24,
    title: "Issue 24",
    triage: false,
    waitingOn: [63],
  }]);
  assert.deepEqual(await collectStatus(io), [
    "未接手 issue：",
    "1. #22 Issue 22 → /flow #22",
    "2. #23 Issue 23 → /flow #23",
    "等待中：",
    "#21 Issue 21 → 等 #59、#61 合并",
    "#24 Issue 24 → 等 #63 合并",
  ]);
});

test("dependency query failures affect only the waiting group", async () => {
  const io = makeStatusIo({
    issues: [issue(21, { body: "依赖: #59" }), issue(23)],
  });
  io.github.state.graphqlError = (query) =>
    String(query ?? "").includes("n0i: issue(number:") ? new Error("dependency timeout") : null;
  const model = await statusModel(io);
  assert.deepEqual(model.unclaimed.items.map((item) => item.number), [23]);
  assert.deepEqual(model.waiting.items, [{ number: 21, title: "Issue 21", triage: false, waitingOn: [59] }]);
  assert.equal(model.waiting.error, "GitHub 请求失败：dependency timeout");
  assert.deepEqual(await collectStatus(io), [
    "未接手 issue：",
    "1. #23 Issue 23 → /flow #23",
    "等待中：",
    "查询失败：GitHub 请求失败：dependency timeout",
    "#21 Issue 21 → 等 #59 合并",
  ]);
});

test("dependency batch queries treat missing numbers as unresolved without per-item retries", async () => {
  const io = makeStatusIo({
    issues: [
      issue(21, { body: "依赖: #59" }),
      issue(23, { body: "依赖: #99999" }),
      { number: 59, title: "Dependency issue", state: "CLOSED" },
    ],
  });
  const model = await statusModel(io);
  const dependencyQueries = io.github.requests
    .filter((request) => request.kind === "graphql" && String(request.query ?? "").includes("n0i: issue(number:"));
  assert.equal(dependencyQueries.length, 1);
  assert.equal(Object.keys(dependencyQueries[0]?.variables ?? {}).filter((key) => key.startsWith("number")).length, 2);
  assert.deepEqual(model.unclaimed.items.map((item) => item.number), [21]);
  assert.deepEqual(model.waiting.items, [{ number: 23, title: "Issue 23", triage: false, waitingOn: [99999] }]);
  assert.equal(model.waiting.error, null);
});

test("waiting issues are capped at ten with a remaining count", async () => {
  const io = makeStatusIo({
    issues: Array.from({ length: 12 }, (_, index) => issue(101 + index, { body: "依赖: #59" })),
    // 59 是开着的依赖 PR：未解决，又不会混进未接手 issue。
    pulls: [{ number: 59, title: "Dependency pull", state: "OPEN", headBranch: "dep-59", headSha: "sha-59", mergeable: "MERGEABLE" }],
  });
  const model = await statusModel(io);
  assert.deepEqual(model.unclaimed.items, []);
  assert.equal(model.waiting.items.length, 10);
  assert.equal(model.waiting.more, 2);
  const lines = await collectStatus(io);
  assert.equal(lines.at(-1), "另有 2 个");
});

test("collectStatus renders no-op, running Flows, numbering, and unclaimed issues", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: ["flow:fix", "flow:active", "stage:implement"] });
  const secondFlow = issue(8, { title: "Second Flow", labels: ["flow:fix", "flow:active", "stage:review"] });
  const io = makeStatusIo({
    issues: [activeFlow, secondFlow, ...flowTickets(7, 14, 4), ...flowTickets(8, 14, 4, 1100)],
  });
  assert.deepEqual(await collectStatus(io), [
    "无需操作",
    "运行中：#7 stage:implement 票 4/14、#8 stage:review 票 4/14",
  ]);

  const rows = Array.from({ length: 12 }, (_, index) => issue(101 + index));
  rows[3].labels = ["needs-triage"];
  const empty = makeStatusIo({ issues: rows });
  assert.deepEqual(await collectStatus(empty), [
    "未接手 issue：",
    "1. #101 Issue 101 → /flow #101",
    "2. #102 Issue 102 → /flow #102",
    "3. #103 Issue 103 → /flow #103",
    "4. #104 Issue 104（待分诊） → /flow #104",
    "5. #105 Issue 105 → /flow #105",
    "6. #106 Issue 106 → /flow #106",
    "7. #107 Issue 107 → /flow #107",
    "8. #108 Issue 108 → /flow #108",
    "9. #109 Issue 109 → /flow #109",
    "10. #110 Issue 110 → /flow #110",
    "另有 2 个",
  ]);
});

test("collectStatus keeps other Flows visible when one Flow query fails", async () => {
  // 读取层里活跃 Flow 只读状态缓存，可按 Flow 单独失败的读取点是 ready Flow 的实时 PR 查询。
  const failed = issue(7, { title: "Fix greeting output", labels: ["flow:fix", "flow:ready", "stage:pr"] });
  const running = issue(8, { title: "Second Flow", labels: ["flow:fix", "flow:active", "stage:review"] });
  const io = makeStatusIo({
    issues: [failed, running, ...flowTickets(8, 2, 1)],
  });
  io.github.state.restError = (requestPath) =>
    String(requestPath).includes("flow-7") ? new Error("boom") : null;
  const model = await statusModel(io);
  assert.deepEqual(model.running.map((flow) => flow.flowId), [8]);
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "#7 Fix greeting output 查询失败：GitHub 请求失败：boom",
    "运行中：#8 stage:review 票 1/2",
  ]);
});

test("collectStatus does not invent a state for a failed dependency query", async () => {
  const activeFlow = issue(7, {
    title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"],
    comments: [{ body: "<!-- flow:await-human tickets=12 -->" }],
  });
  const dependency = issue(8, { title: "Second Flow", labels: ["flow:feature", "flow:ready", "stage:pr"] });
  const io = makeStatusIo({
    issues: [
      activeFlow,
      { number: 12, title: "人工：#8 合并到 main 后关闭本票", parent: 7, state: "OPEN", url: "https://example.test/issues/12" },
      ...flowTickets(7, 2, 1),
      dependency,
    ],
  });
  io.github.state.restError = (requestPath) =>
    String(requestPath).includes("flow-8") ? new Error("boom") : null;
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "#8 Second Flow 查询失败：GitHub 请求失败：boom",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8 合并到 main 后关闭本票 " +
      "→ 等 #8 完成（当前 状态未知） → https://example.test/issues/12",
  ]);
});

test("collectStatus keeps dependency order hints short", async () => {
  const activeFlow = issue(7, {
    title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"],
    comments: [{ body: "<!-- flow:await-human tickets=12 -->" }],
  });
  const dependency = issue(8, { title: "Second Flow", labels: ["flow:feature", "flow:active", "stage:review"] });
  const io = makeStatusIo({
    issues: [
      activeFlow,
      { number: 12, title: "人工：#8 合并到 main 后关闭本票", parent: 7, state: "OPEN", url: "https://example.test/issues/12" },
      ...flowTickets(7, 2, 1),
      dependency,
      ...flowTickets(8, 3, 2, 1100),
    ],
    gates: { run_8: [{ id: "gate_8", question: "rebase 解冲突 第 2 次失败：rebase Worker 已结束，但 PR 仍与 base 冲突\n系统建议：再试一次" }] },
  });
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8 合并到 main 后关闭本票 " +
      "→ 等 #8 完成（当前 待决 Gate） → https://example.test/issues/12",
    "2. #8 stage:review 票 2/3 · 待决 Gate：rebase Worker 已结束，但 PR 仍与 base 冲突；建议选：再试一次 " +
      "→ 到 Coordinator 标签页回答（/flow switch term_8）",
  ]);
});

test("collectStatus keeps a conflicting dependency hint free of commands and links", async () => {
  const activeFlow = issue(7, {
    title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"],
    comments: [{ body: "<!-- flow:await-human tickets=12 -->" }],
  });
  const dependency = issue(8, { title: "Second Flow", labels: ["flow:feature", "flow:ready", "stage:pr"] });
  const io = makeStatusIo({
    issues: [
      activeFlow,
      { number: 12, title: "人工：#8 合并到 main 后关闭本票", parent: 7, state: "OPEN", url: "https://example.test/issues/12" },
      ...flowTickets(7, 2, 1),
      dependency,
      ...flowTickets(8, 3, 3, 1100),
    ],
    pulls: [{
      number: 9, url: "https://example.test/pull/9", state: "OPEN", headBranch: "flow-8",
      isDraft: false, mergeable: "CONFLICTING", checks: [],
    }],
  });
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8 合并到 main 后关闭本票 " +
      "→ 等 #8 完成（当前 PR 与 main 冲突） → https://example.test/issues/12",
    "2. #8 stage:pr 票 3/3 · PR 与 main 冲突 → /flow resume 8",
  ]);
});

test("collectStatus says an interrupted dependency must be resumed", async () => {
  const activeFlow = issue(7, {
    title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"],
    comments: [{ body: "<!-- flow:await-human tickets=12 -->" }],
  });
  const dependency = issue(8, { title: "Second Flow", labels: ["flow:feature", "flow:active", "stage:implement"] });
  const io = makeStatusIo({
    issues: [
      activeFlow,
      { number: 12, title: "人工：#8 合并到 main 后关闭本票", parent: 7, state: "OPEN", url: "https://example.test/issues/12" },
      ...flowTickets(7, 2, 1),
      dependency,
      ...flowTickets(8, 3, 2, 1100),
    ],
  });
  const originalOrca = io.orca;
  io.orca = async (command, args) => {
    if (command === "terminal" && args[0] === "list") {
      return {
        terminals: args.includes("path:/worktrees/flow-7")
          ? [{ handle: "term_coord", worktreePath: "/worktrees/flow-7", verdict: "live" }]
          : [],
      };
    }
    return originalOrca(command, args);
  };
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8 合并到 main 后关闭本票 " +
      "→ 等 #8 完成（当前 已中断） → https://example.test/issues/12",
    "2. #8 stage:implement 票 2/3 · 已中断 → /flow resume 8",
  ]);
});

test("collectStatus fails the whole query when the GitHub listing fails", async () => {
  // 读取层里三个列表共用一轮变化检测；按 ADR 0017，读失败整轮报错，不渲染半份数据。
  const activeFlow = issue(7, { title: "Fix greeting output", labels: ["flow:fix", "flow:active", "stage:implement"] });
  const io = makeStatusIo({ issues: [activeFlow, ...flowTickets(7, 14, 4)] });
  io.github.state.graphqlError = new Error("GraphQL timeout");
  await assert.rejects(() => collectStatus(io), (error) => {
    assert.equal(error.code, "github_network");
    assert.equal(error.message, "GitHub 请求失败：GraphQL timeout");
    return true;
  });
});

test("collectStatus finds pending Gates outside the current Run", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: ["flow:fix", "flow:active", "stage:implement"] });
  const io = makeStatusIo({
    issues: [activeFlow, ...flowTickets(7, 14, 4)],
    gates: { run_7: [{ id: "gate_1", question: "合并前确认" }] },
  });
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 stage:implement 票 4/14 · 待决 Gate：合并前确认 → 到 Coordinator 标签页回答（/flow switch term_coord）",
  ]);
  assert.equal(io.calls.some((call) => call.tool === "orca" && call.args.includes("run-current")), false);
  assert.deepEqual(io.calls.filter((call) => call.tool === "orca" && call.args[0] === "gate-list").map((call) => call.args[2]), ["run_7"]);
});

test("collectStatus ignores pending Gates from Runs without a live Coordinator", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: ["flow:fix", "flow:active", "stage:implement"] });
  const io = makeStatusIo({ issues: [activeFlow, ...flowTickets(7, 14, 4)] });
  const original = io.orca;
  io.orca = async (command, args) => {
    io.calls.push({ tool: "orca", command, args });
    if (command === "orchestration" && args[0] === "run-list") {
      return { runs: [
        { id: "run_old", objective: "flow-7: Old Run" },
        { id: "run_new", objective: "flow-7: New Run" },
      ] };
    }
    if (command === "orchestration" && args[0] === "run-show") {
      return { run: { id: args[2], coordinator_handle: args[2] === "run_old" ? "term_old" : "term_new" } };
    }
    if (command === "terminal" && args[0] === "list") {
      return { terminals: [{ handle: "term_new", verdict: "live" }] };
    }
    if (command === "orchestration" && args[0] === "gate-list") {
      return { gates: args[2] === "run_old" ? [{ id: "gate_old", question: "旧 Gate" }] : [] };
    }
    return original(command, args);
  };
  assert.deepEqual(await collectStatus(io), [
    "无需操作", "运行中：#7 stage:implement 票 4/14"]);
  assert.deepEqual(io.calls.filter((call) => call.tool === "orca" && call.args[0] === "gate-list").map((call) => call.args[2]), ["run_new"]);
});

test("collectStatus keeps human-ticket links only", async () => {
  const activeFlow = issue(7, {
    title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"],
    comments: [{ body: "<!-- flow:await-human tickets=12 -->", createdAt: "2026-12-20T00:00:00Z" }],
  });
  const io = makeStatusIo({
    issues: [
      activeFlow,
      { number: 12, title: "", parent: 7, state: "OPEN", url: "https://example.test/issues/12" },
      ...flowTickets(7, 13, 4, 1000),
    ],
  });
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 stage:implement 票 4/14 · 等人工票 #12，做完关票即可 → https://example.test/issues/12",
  ]);
  assert.deepEqual(ghReadCommands(io), []);
});

test("collectStatus shows progress, reasons, order, and ready completion", async () => {
  const activeFlow = issue(7, {
    title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"],
    comments: [{ body: "<!-- flow:await-human tickets=12 -->" }],
  });
  const readyFlow = issue(8, { title: "Second Flow", labels: ["flow:feature", "flow:ready", "stage:pr"] });
  const io = makeStatusIo({
    issues: [
      activeFlow,
      {
        number: 12, parent: 7, state: "OPEN", url: "https://example.test/issues/12",
        title: "人工：#8（Second Flow）合并到 main 后关闭本票",
        body: "## Parent\n\n#7\n\n## What to do\n\n等 #8（Second Flow）的 PR 合并到 main 后，关闭本票。\n",
        labels: ["ready-for-human"], blockedBy: [],
      },
      ...flowTickets(7, 2, 1),
      readyFlow,
      ...flowTickets(8, 3, 3, 1100),
    ],
    pulls: [{
      number: 9, url: "https://example.test/pull/9", state: "OPEN", headBranch: "flow-8",
      isDraft: false, mergeable: "MERGEABLE",
      checks: [{ status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.test/9" }],
    }],
  });
  const model = await statusModel(io);
  assert.equal(model.actions.find((action) => action.flowId === 7).hint, "先 /flow merge 8");
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8（Second Flow）合并到 main 后关闭本票 " +
      "→ 先 /flow merge 8 → https://example.test/issues/12",
    "2. #8 stage:pr 票 3/3 · 已完成 · 只差合并 → /flow merge 8",
  ]);
});

test("collectStatus does not tell the user to merge an unfinished dependency", async () => {
  const activeFlow = issue(7, {
    title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"],
    comments: [{ body: "<!-- flow:await-human tickets=12 -->" }],
  });
  const dependency = issue(8, { title: "Second Flow", labels: ["flow:feature", "flow:active", "stage:implement"] });
  const io = makeStatusIo({
    issues: [
      activeFlow,
      { number: 12, title: "人工：#8 合并到 main 后关闭本票", parent: 7, state: "OPEN", url: "https://example.test/issues/12" },
      ...flowTickets(7, 2, 1),
      dependency,
      ...flowTickets(8, 3, 2, 1100),
    ],
  });
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8 合并到 main 后关闭本票 " +
      "→ 等 #8 完成（当前 stage:implement） → https://example.test/issues/12",
    "运行中：#8 stage:implement 票 2/3",
  ]);
});

test("collectStatus switches to a live Design session", async () => {
  const activeFlow = issue(7, {
    title: "Add feature", labels: ["flow:feature", "flow:active", "stage:design"],
    comments: [{ body: "<!-- flow:design-session handle=term_design reason=initial -->" }],
  });
  const io = makeStatusIo({ issues: [activeFlow, ...flowTickets(7, 14, 4)] });
  const original = io.orca;
  io.orca = async (command, args) => {
    if (command === "terminal" && args[0] === "list") {
      return { terminals: [{ handle: "term_coord", verdict: "live" }, { handle: "term_design", verdict: "live" }] };
    }
    return original(command, args);
  };
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 stage:design 票 4/14 · 讨论中 → 到 Design session 标签页参与（/flow switch term_design）",
  ]);
});

test("collectStatus treats a design gap with a live Coordinator as running", async () => {
  const activeFlow = issue(7, { title: "Add feature", labels: ["flow:feature", "flow:active", "stage:design"] });
  const io = makeStatusIo({ issues: [activeFlow, ...flowTickets(7, 14, 4)] });
  assert.deepEqual(await collectStatus(io), [
    "无需操作", "运行中：#7 stage:design 票 4/14"]);
});

test("collectStatus still cleans up a merged Flow and reports the result", async () => {
  const ready = issue(7, { title: "Fix greeting output", labels: ["flow:fix", "flow:ready", "stage:pr"] });
  const io = makeStatusIo({
    issues: [ready, ...flowTickets(7, 14, 4)],
    pulls: [{ number: 9, url: "https://example.test/pull/9", state: "MERGED", headBranch: "flow-7" }],
  });
  const originalGit = io.git;
  io.git = async (args) => {
    if (args[0] === "branch" && args[1] === "--list") return "flow-7\n";
    return originalGit(args);
  };
  assert.deepEqual(await collectStatus(io), [
    "无需操作",
    "#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）",
  ]);
  const commands = io.calls.map(({ tool, command, args }) => {
    const rest = tool === "gh" || tool === "git" ? args.slice(1) : args;
    return `${tool} ${command ?? ""} ${rest.join(" ")}`.replace(/\s+/g, " ").trim();
  });
  assert.deepEqual(commands.filter((text) => /worktree rm|branch -D|push origin|issue edit|issue close/.test(text)), [
    "orca worktree rm --worktree path:/worktrees/flow-7 --json",
    "git branch -D flow-7",
    "git push origin --delete flow-7",
    "gh issue edit 7 --add-label flow:done --remove-label flow:ready",
    "gh issue close 7",
  ]);
});

test("skill and usage.md document numbered execution and the recommended workflow", () => {
  const skill = readFileSync(new URL("../skills/flow/SKILL.md", import.meta.url), "utf8");
  const readme = readFileSync(new URL("../docs/usage.md", import.meta.url), "utf8");
  assert.match(skill, /show the Next steps list/);
  assert.match(skill, /execute the\s+command shown on that exact numbered line/);
  assert.match(skill, /flowctl\.mjs switch <handle>/);
  assert.match(skill, /建议顺序/);
  assert.match(skill, /依赖[：:] #N/);
  assert.match(skill, /先 \/flow merge/);
  assert.match(readme, /## Recommended workflow/);
  assert.match(readme, /\| `\/flow` \| Show Next steps/);
  assert.match(readme, /\| `\/flow watch`, `\/flow stop watch` \|/);
  assert.match(readme, /建议顺序/);
  assert.match(readme, /依赖[：:] #N/);
  assert.match(readme, /先 \/flow merge/);
  assert.match(readme, /最新 main/);
});

function updateOverview({ workflow = {}, plugin = {} } = {}) {
  return {
    workflow: {
      current: "v1.3.0", latest: "v1.4.0", newer: ["v1.4.0"], devCheckout: false,
      upgradeCommand: "/flow upgrade workflow", note: null, checkedAt: 1_000, error: null, ...workflow,
    },
    plugin: {
      installed: true, location: "local", current: "v0.4.0", latest: "v0.5.0", newer: ["v0.5.0"],
      upgradeCommand: "/flow upgrade plugin", note: null, checkedAt: 1_000, error: null, ...plugin,
    },
  };
}

test("renderStatusText appends upgrade hints as the last numbered items", () => {
  const model = {
    actions: [{
      flowId: 7, tier: 3, status: "pr_open", text: "#7 PR 待合并，CI 绿 → /flow merge 7",
      label: "#7 PR 待合并，CI 绿", action: "/flow merge 7", command: "/flow merge 7", link: null, index: 1,
    }],
    running: [],
    unclaimed: {
      items: [{
        number: 20, title: "Issue 20", triage: false, text: "#20 Issue 20 → /flow #20",
        label: "#20 Issue 20", action: "/flow #20", command: "/flow #20", index: 2,
      }],
      more: 0, mergeFirst: [], error: null,
    },
    waiting: { items: [], more: 0, error: null },
    completed: ["#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）"],
    updates: updateOverview(),
  };
  assert.deepEqual(renderStatusText(model), [
    "需要你处理：",
    "1. #7 PR 待合并，CI 绿 → /flow merge 7",
    "未接手 issue：",
    "2. #20 Issue 20 → /flow #20",
    "#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）",
    "3. orca-workflow 有新版本 v1.4.0（当前 v1.3.0） → /flow upgrade workflow",
    "4. 面板插件有新版本 v0.5.0（当前 v0.4.0） → /flow upgrade plugin",
  ]);
  assert.deepEqual(renderStatusText(model, { numbered: false }).slice(-2), [
    "orca-workflow 有新版本 v1.4.0（当前 v1.3.0） → /flow upgrade workflow",
    "面板插件有新版本 v0.5.0（当前 v0.4.0） → /flow upgrade plugin",
  ]);
});

test("renderStatusText omits upgrade hints for silent cases without leaking errors", () => {
  const model = (updates) => ({
    actions: [], running: [],
    unclaimed: { items: [], more: 0, mergeFirst: [], error: null },
    waiting: { items: [], more: 0, error: null },
    completed: [],
    updates,
  });
  const noUpgrade = { newer: [], upgradeCommand: null };
  const cases = [
    ["没有新版本", updateOverview({ workflow: noUpgrade, plugin: noUpgrade })],
    ["开发检出", updateOverview({
      workflow: { newer: ["v1.4.0"], devCheckout: true, upgradeCommand: null, note: "开发检出，请手动 git 管理" },
      plugin: noUpgrade,
    })],
    ["WSL 上的插件", updateOverview({
      workflow: noUpgrade,
      plugin: {
        installed: false, location: "windows", current: null, latest: "v0.5.0", newer: [],
        upgradeCommand: "/flow plugin install", note: "面板插件在 Windows 侧，无法读取",
      },
    })],
    ["查询失败", updateOverview({
      workflow: { latest: null, newer: [], upgradeCommand: null, error: "git ls-remote 失败" },
      plugin: { latest: null, newer: [], upgradeCommand: null, error: "git ls-remote 失败" },
    })],
    ["本机未装插件", updateOverview({
      workflow: noUpgrade,
      plugin: { installed: false, location: "local", current: null, newer: [], upgradeCommand: "/flow plugin install" },
    })],
    ["没有 updates", null],
  ];
  for (const [name, updates] of cases) {
    assert.deepEqual(renderStatusText(model(updates)), ["无需操作"], name);
  }
});

const VERSION_NOW = 1_800_000_000_000;

function withVersionGit(io, { describe = "v1.3.0", lsRemote = {}, failLsRemote = false } = {}) {
  const inner = io.git;
  const workflowUrl = io.github.state.origin;
  const ancestors = new Set([lsRemote[workflowUrl]?.[0]?.commit].filter(Boolean));
  const headAncestors = new Set([lsRemote[workflowUrl]?.[0]?.commit].filter(Boolean));
  io.git = async (args, options) => {
    if (args[0] === "describe" && args[1] === "--tags") {
      io.calls.push({ tool: "git", command: args[0], args });
      return `${describe}\n`;
    }
    if (args[0] === "ls-remote" && args[1] === "--tags") {
      io.calls.push({ tool: "git", command: args[0], args });
      if (failLsRemote) throw new Error("network unavailable");
      const tags = lsRemote[args.at(-1)] ?? [];
      return `${tags.map(({ tag, commit }) => `${commit}\trefs/tags/${tag}`).join("\n")}\n`;
    }
    if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
      io.calls.push({ tool: "git", command: args[0], args });
      const [left, right] = [args[2], args[3]];
      if (left !== "HEAD" && right === "HEAD" && ancestors.has(left)) return "";
      if (left === "HEAD" && right !== "HEAD" && headAncestors.has(right)) return "";
      throw new Error(`not an ancestor: ${left} ${right}`);
    }
    return inner(args, options);
  };
  return io;
}

async function writeVersionCache(stateDir, entries) {
  await fs.writeFile(path.join(stateDir, "version-check.json"), `${JSON.stringify(entries, null, 2)}\n`);
}

test("statusModel reads updates from a fresh cache without running ls-remote", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-updates-cache-"));
  const io = makeStatusIo();
  const origin = io.github.state.origin;
  withVersionGit(io, {
    lsRemote: {
      [origin]: [
        { tag: "v1.3.0", commit: "2222222222222222222222222222222222222222" },
        { tag: "v1.4.0", commit: "3333333333333333333333333333333333333333" },
      ],
    },
  });
  await writeVersionCache(stateDir, {
    workflow: {
      url: origin,
      tags: [
        { tag: "v1.3.0", commit: "2222222222222222222222222222222222222222" },
        { tag: "v1.4.0", commit: "3333333333333333333333333333333333333333" },
      ],
      checkedAt: VERSION_NOW - 1_000,
      error: null,
    },
    plugin: {
      url: "https://github.com/allanpk716/flow-orca-plugin",
      tags: [],
      checkedAt: VERSION_NOW - 1_000,
      error: null,
    },
  });
  const model = await statusModel({ ...io, cleanup: false, now: () => VERSION_NOW, stateDir });

  assert.deepEqual(model.updates, {
    workflow: {
      current: "v1.3.0",
      latest: "v1.4.0",
      newer: ["v1.4.0"],
      devCheckout: false,
      upgradeCommand: "/flow upgrade workflow",
      note: null,
      checkedAt: VERSION_NOW - 1_000,
      error: null,
    },
    plugin: {
      installed: false,
      location: "local",
      current: null,
      latest: null,
      newer: [],
      upgradeCommand: "/flow plugin install",
      note: null,
      checkedAt: VERSION_NOW - 1_000,
      error: null,
    },
  });
  assert.equal(io.calls.some(({ tool, command }) => tool === "git" && command === "ls-remote"), false);
  assert.deepEqual(renderStatusText(model), [
    "1. orca-workflow 有新版本 v1.4.0（当前 v1.3.0） → /flow upgrade workflow",
  ]);
});

test("statusModel refreshes an expired cache once per target and renders the hint", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-updates-refresh-"));
  const io = makeStatusIo();
  const origin = io.github.state.origin;
  withVersionGit(io, {
    lsRemote: {
      [origin]: [
        { tag: "v1.3.0", commit: "2222222222222222222222222222222222222222" },
        { tag: "v1.4.0", commit: "3333333333333333333333333333333333333333" },
      ],
    },
  });
  const model = await statusModel({ ...io, cleanup: false, now: () => VERSION_NOW, stateDir });

  assert.deepEqual(
    io.calls.filter(({ tool, command }) => tool === "git" && command === "ls-remote")
      .map(({ args }) => args.at(-1)),
    [origin, "https://github.com/allanpk716/flow-orca-plugin"],
  );
  assert.equal(model.updates.workflow.checkedAt, VERSION_NOW);
  assert.deepEqual(renderStatusText(model), [
    "1. orca-workflow 有新版本 v1.4.0（当前 v1.3.0） → /flow upgrade workflow",
  ]);
  const cache = JSON.parse(await fs.readFile(path.join(stateDir, "version-check.json"), "utf8"));
  assert.deepEqual(cache.workflow, {
    url: origin,
    tags: [
      { tag: "v1.3.0", commit: "2222222222222222222222222222222222222222" },
      { tag: "v1.4.0", commit: "3333333333333333333333333333333333333333" },
    ],
    checkedAt: VERSION_NOW,
    error: null,
  });
});

test("statusModel stays silent when the version query fails", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-updates-failure-"));
  const io = withVersionGit(makeStatusIo(), { failLsRemote: true });

  const model = await statusModel({ ...io, cleanup: false, now: () => VERSION_NOW, stateDir });

  assert.match(model.updates.workflow.error, /network unavailable/);
  assert.match(model.updates.plugin.error, /network unavailable/);
  assert.deepEqual(renderStatusText(model), ["无需操作"]);
});

test("statusModel marks a WSL plugin as windows and never hints at it", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-updates-wsl-"));
  const io = makeStatusIo();
  const origin = io.github.state.origin;
  withVersionGit(io, {
    lsRemote: {
      [origin]: [{ tag: "v1.4.0", commit: "3333333333333333333333333333333333333333" }],
      "https://github.com/allanpk716/flow-orca-plugin": [{ tag: "v0.5.0", commit: "5555555555555555555555555555555555555555" }],
    },
  });

  const model = await statusModel({
    ...io,
    cleanup: false,
    now: () => VERSION_NOW,
    stateDir,
    platform: "linux",
    release: "5.15.167.4-microsoft-standard-WSL2",
  });

  assert.equal(model.updates.plugin.location, "windows");
  assert.equal(model.updates.plugin.installed, false);
  assert.equal(model.updates.plugin.note, "面板插件在 Windows 侧，无法读取");
  assert.equal(io.calls.some(({ tool, command, args }) =>
    tool === "orca" && command === "plugin" && args[0] === "list"), false);
  assert.deepEqual(renderStatusText(model), ["无需操作"]);
});

test("status --json includes updates with the VersionOverview shape", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-updates-json-"));
  const io = makeStatusIo();
  const origin = io.github.state.origin;
  withVersionGit(io, {
    lsRemote: {
      [origin]: [
        { tag: "v1.3.0", commit: "2222222222222222222222222222222222222222" },
        { tag: "v1.4.0", commit: "3333333333333333333333333333333333333333" },
      ],
      "https://github.com/allanpk716/flow-orca-plugin": [{ tag: "v0.5.0", commit: "5555555555555555555555555555555555555555" }],
    },
  });
  const orca = io.orca;
  io.orca = async (command, args) => {
    if (command === "plugin" && args[0] === "list") {
      return {
        plugins: [{
          pluginKey: "allanpk716.flow",
          version: "0.4.0",
          source: { url: "https://github.com/allanpk716/flow-orca-plugin" },
        }],
      };
    }
    return orca(command, args);
  };
  const stdout = [];

  await runStatusCommand(["--json"], {
    ...io,
    cleanup: false,
    now: () => VERSION_NOW,
    stateDir,
    version: async () => "orca-workflow test",
    print: (line) => stdout.push(line),
  });

  const payload = JSON.parse(stdout.join("\n"));
  assert.deepEqual(payload.updates, {
    workflow: {
      current: "v1.3.0",
      latest: "v1.4.0",
      newer: ["v1.4.0"],
      devCheckout: false,
      upgradeCommand: "/flow upgrade workflow",
      note: null,
      checkedAt: VERSION_NOW,
      error: null,
    },
    plugin: {
      installed: true,
      location: "local",
      current: "v0.4.0",
      latest: "v0.5.0",
      newer: ["v0.5.0"],
      upgradeCommand: "/flow upgrade plugin",
      note: null,
      checkedAt: VERSION_NOW,
      error: null,
    },
  });
});
