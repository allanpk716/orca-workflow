import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { trackedMkdtemp, trackedMkdtempSync } from "./helpers/tempdir.mjs";

import {
  ciFailureSummary,
  ciState,
  collectStatus,
  failedChecks,
  flowState,
  parseDependencies,
  renderStatusText,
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

function issue(number, overrides = {}) {
  return {
    number, title: `Issue ${number}`, url: `https://example.test/issues/${number}`, labels: [],
    ...overrides,
  };
}

function makeStatusIo({
  active = [], ready = [], views = {}, summaries = {}, unclaimed = [], gates = {},
} = {}) {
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
  const gh = async (args) => {
    calls.push({ tool: "gh", command: args[0], args });
    if (args[0] === "issue" && args[1] === "list") return JSON.stringify(args[5] === "flow:ready" ? ready : active);
    if (args[0] === "issue" && args[1] === "view") {
      const id = Number(args[2]);
      return JSON.stringify(views[id] ?? issue(id, { labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] }));
    }
    if (args[0] === "api" && String(args[1]).startsWith("repos/")) {
      const id = Number(String(args[1]).split("/").at(-1));
      if (summaries[id] instanceof Error) throw summaries[id];
      return JSON.stringify(summaries[id] ?? { completed: 4, total: 14 });
    }
    if (args[0] === "api" && args[1] === "graphql") {
      if (args.some((arg) => arg.startsWith("number="))) return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [] } } } } });
      if (unclaimed instanceof Error) throw unclaimed;
      return JSON.stringify({ data: { repository: { issues: { nodes: unclaimed, pageInfo: { hasNextPage: false, endCursor: null } } } } });
    }
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify([]);
    return "";
  };
  const git = async (args) => {
    calls.push({ tool: "git", command: args[0], args });
    if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return `${commonDir}\n`;
    if (args[0] === "worktree" && args[1] === "list") {
      return "worktree /worktrees/flow-7\nbranch refs/heads/flow-7\nworktree /worktrees/flow-8\nbranch refs/heads/flow-8\n";
    }
    return "";
  };
  return { calls, orca, gh, git, trackerSetting: { kind: "github", scope: "global" } };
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
  const io = makeStatusIo({ unclaimed: [issue(20)] });
  const lines = await collectStatus({ ...io, trackerSetting: null });
  assert.deepEqual(lines, [
    "需要你处理：",
    "1. 本仓库用文件 Tracker（不用 GitHub）（推荐） → /flow tracker files",
    "2. 本仓库用 GitHub → /flow tracker github",
    "3. 所有仓库默认用文件 Tracker（不用 GitHub）（推荐） → /flow tracker files --global",
    "4. 所有仓库默认用 GitHub → /flow tracker github --global",
  ]);
  assert.equal(io.calls.some(({ tool }) => tool === "gh" || tool === "orca"), false);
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
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [
    { name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" },
  ] });
  const secondFlow = issue(8, { title: "Second Flow", labels: [
    { name: "flow:fix" }, { name: "flow:active" }, { name: "stage:review" },
  ] });
  const view = { ...activeFlow, body: "", comments: [{
    body: "<!-- flow:progress reported=600000 stages=diagnose@100000@claude/opus/high,implement@500000@codex/glm-5.3/high -->",
  }] };
  const io = makeStatusIo({ active: [activeFlow, secondFlow], views: { 7: view } });
  const model = await statusModel(io);
  const { cache, ...modelWithoutCache } = model;
  assert.equal(typeof cache.generatedAt, "number");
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
  const ready = [9, 8, 7, 6, 5].map((id) => issue(id, { title: `Flow ${id}`, labels: [
    { name: "flow:fix" }, { name: "flow:ready" }, { name: "stage:pr" },
  ] }));
  const io = makeStatusIo({
    ready,
    summaries: { 5: { completed: 0, total: 0 }, 6: { completed: 0, total: 0 }, 7: { completed: 0, total: 0 }, 8: { completed: 0, total: 0 }, 9: new Error("boom") },
    unclaimed: [issue(20)],
  });
  const originalGh = io.gh;
  const prs = {
    5: { number: 15, state: "OPEN" },
    6: { number: 16, state: "OPEN" },
    7: { number: 17, state: "OPEN" },
    8: { number: 18, state: "OPEN" },
  };
  const details = {
    15: {
      number: 15, url: "https://example.test/pull/15", state: "OPEN", isDraft: true, mergeable: "MERGEABLE",
    },
    16: {
      number: 16, url: "https://example.test/pull/16", state: "OPEN", isDraft: false, mergeable: "CONFLICTING",
    },
    17: {
      number: 17, url: "https://example.test/pull/17", state: "OPEN", isDraft: false, mergeable: "MERGEABLE",
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.test/17" }],
    },
    18: {
      number: 18, url: "https://example.test/pull/18", state: "OPEN", isDraft: false, mergeable: "MERGEABLE",
      statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://ci.test/18" }],
    },
  };
  io.gh = async (args) => {
    if (args[0] === "pr" && args[1] === "list") {
      const flowId = Number(args[3].slice("flow-".length));
      return JSON.stringify(prs[flowId] ? [prs[flowId]] : []);
    }
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify(details[Number(args[2])]);
    return originalGh(args);
  };
  const expected = [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "#9 Flow 9 查询失败：boom",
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
  const ready = [issue(7, { title: "Fix greeting output", labels: [
    { name: "flow:fix" }, { name: "flow:ready" }, { name: "stage:pr" },
  ] }), issue(8, { title: "Second Flow", labels: [
    { name: "flow:fix" }, { name: "flow:ready" }, { name: "stage:pr" },
  ] })];
  const io = makeStatusIo({ ready, unclaimed: [issue(20)] });
  const originalGh = io.gh;
  const prs = {
    7: { number: 9, url: "https://example.test/pull/9", state: "MERGED" },
    8: { number: 10, url: "https://example.test/pull/10", state: "OPEN" },
  };
  const details = {
    9: { number: 9, url: "https://example.test/pull/9", state: "MERGED" },
    10: {
      number: 10, url: "https://example.test/pull/10", state: "OPEN", isDraft: false, mergeable: "MERGEABLE",
      statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://ci.test/10" }],
    },
  };
  io.gh = async (args) => {
    if (args[0] === "pr" && args[1] === "list") {
      const flowId = Number(args[3].slice("flow-".length));
      return JSON.stringify(prs[flowId] ? [prs[flowId]] : []);
    }
    if (args[0] === "pr" && args[1] === "view") {
      return JSON.stringify(details[Number(args[2])]);
    }
    return originalGh(args);
  };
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
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "2. #8 stage:pr 票 4/14 · PR CI 进行中 → https://ci.test/10",
    "未接手 issue：",
    "3. #20 Issue 20 → /flow #20",
    "#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）",
  ]);
});

test("statusModel moves issues with unresolved dependencies into waiting", async () => {
  const rows = [
    issue(21, {
      body: "依赖: #59、#60\n说明里的 #70 不算",
      comments: { nodes: [{ body: "依赖：#60" }], pageInfo: { hasNextPage: true, endCursor: "cursor-1" } },
    }),
    issue(22, { body: "依赖: #62" }),
    issue(23),
    issue(24, { body: "依赖: #63" }),
  ];
  const io = makeStatusIo({ unclaimed: rows });
  const originalGh = io.gh;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => String(arg).includes("comments(first:100,after"))) {
      return JSON.stringify({ data: { repository: { issue: { comments: {
        nodes: [{ body: "依赖：#61" }],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } } });
    }
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => String(arg).includes("issueOrPullRequest"))) {
      return JSON.stringify({ data: { repository: {
        n0: { number: 59, state: "OPEN" },
        n1: { number: 60, state: "CLOSED" },
        n2: null,
        n3: { number: 62, state: "MERGED" },
        n4: null,
      } } });
    }
    return originalGh(args);
  };
  const model = await statusModel(io);
  const openQuery = io.calls.find((call) => call.tool === "gh" && call.command === "api" &&
    call.args.includes("graphql") && String(call.args.find((arg) => String(arg).startsWith("query="))).includes("issues(first:100"))?.args
    .find((arg) => String(arg).startsWith("query="));
  assert.match(String(openQuery), /body/);
  assert.match(String(openQuery), /comments\(first:100\)\{nodes\{body\}pageInfo\{hasNextPage endCursor\}\}/);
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
    "GitHub 数据 0 秒前",
    "未接手 issue：",
    "1. #22 Issue 22 → /flow #22",
    "2. #23 Issue 23 → /flow #23",
    "等待中：",
    "#21 Issue 21 → 等 #59、#61 合并",
    "#24 Issue 24 → 等 #63 合并",
  ]);
});

test("dependency query failures affect only the waiting group", async () => {
  const rows = [
    issue(21, { body: "依赖: #59" }),
    issue(23),
  ];
  const io = makeStatusIo({ unclaimed: rows });
  const originalGh = io.gh;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => String(arg).includes("issueOrPullRequest"))) {
      throw new Error("dependency timeout");
    }
    return originalGh(args);
  };
  const model = await statusModel(io);
  assert.deepEqual(model.unclaimed.items.map((item) => item.number), [23]);
  assert.deepEqual(model.waiting.items, [{ number: 21, title: "Issue 21", triage: false, waitingOn: [59] }]);
  assert.equal(model.waiting.error, "dependency timeout");
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "未接手 issue：",
    "1. #23 Issue 23 → /flow #23",
    "等待中：",
    "查询失败：dependency timeout",
    "#21 Issue 21 → 等 #59 合并",
  ]);
});

test("dependency batch failures use partial GraphQL data without per-item retries", async () => {
  const rows = [
    issue(21, { body: "依赖: #59" }),
    issue(23, { body: "依赖: #99999" }),
  ];
  const io = makeStatusIo({ unclaimed: rows });
  const originalGh = io.gh;
  let dependencyQueries = 0;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => String(arg).includes("issueOrPullRequest"))) {
      dependencyQueries += 1;
      throw new Error(
        'gh: Could not resolve to an issue or pull request with the number of 99999.\n' +
          '{"data":{"repository":{"n0":{"number":59,"state":"CLOSED"},"n1":null}},"errors":[{"type":"NOT_FOUND"}]}',
      );
    }
    return originalGh(args);
  };
  const model = await statusModel(io);
  assert.equal(dependencyQueries, 1);
  assert.deepEqual(model.unclaimed.items.map((item) => item.number), [21]);
  assert.deepEqual(model.waiting.items, [{ number: 23, title: "Issue 23", triage: false, waitingOn: [99999] }]);
  assert.equal(model.waiting.error, null);
});

test("waiting issues are capped at ten with a remaining count", async () => {
  const rows = Array.from({ length: 12 }, (_, index) => issue(101 + index, { body: "依赖: #59" }));
  const io = makeStatusIo({ unclaimed: rows });
  const originalGh = io.gh;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => String(arg).includes("issueOrPullRequest"))) {
      return JSON.stringify({ data: { repository: { n0: { number: 59, state: "OPEN" } } } });
    }
    return originalGh(args);
  };
  const model = await statusModel(io);
  assert.equal(model.waiting.items.length, 10);
  assert.equal(model.waiting.more, 2);
  const lines = await collectStatus(io);
  assert.equal(lines.at(-1), "另有 2 个");
});

test("collectStatus renders no-op, running Flows, numbering, and unclaimed issues", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const secondFlow = issue(8, { title: "Second Flow", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:review" }] });
  const io = makeStatusIo({ active: [secondFlow, activeFlow] });
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "无需操作",
    "运行中：#7 stage:implement 票 4/14、#8 stage:review 票 4/14",
  ]);

  const rows = Array.from({ length: 12 }, (_, index) => issue(101 + index));
  rows[3].labels = [{ name: "needs-triage" }];
  const empty = makeStatusIo({ unclaimed: rows });
  assert.deepEqual(await collectStatus(empty), [
    "GitHub 数据 0 秒前",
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
  const failed = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const running = issue(8, { title: "Second Flow", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:review" }] });
  const io = makeStatusIo({ active: [failed, running], summaries: { 7: new Error("boom"), 8: { completed: 1, total: 2 } } });
  const model = await statusModel(io);
  assert.equal(model.running.find((flow) => flow.flowId === 7).coordinator, "interrupted");
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "#7 Fix greeting output 查询失败：boom",
    "运行中：#8 stage:review 票 1/2",
  ]);
});

test("collectStatus does not invent a state for a failed dependency query", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const dependency = issue(8, { title: "Second Flow", labels: [{ name: "flow:feature" }, { name: "flow:ready" }, { name: "stage:pr" }] });
  const view = { ...activeFlow, body: "", comments: [{ body: "<!-- flow:await-human tickets=12 -->" }] };
  const io = makeStatusIo({
    active: [activeFlow], ready: [dependency], views: { 7: view },
    summaries: { 7: { completed: 1, total: 3 }, 8: new Error("boom") },
  });
  const originalGh = io.gh;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => arg.startsWith("number=7"))) {
      return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [{
        number: 12, state: "OPEN", url: "https://example.test/issues/12", title: "人工：#8 合并到 main 后关闭本票",
      }] } } } } });
    }
    return originalGh(args);
  };
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "#8 Second Flow 查询失败：boom",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8 合并到 main 后关闭本票 " +
      "→ 等 #8 完成（当前 状态未知） → https://example.test/issues/12",
  ]);
});

test("collectStatus keeps dependency order hints short", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const dependency = issue(8, { title: "Second Flow", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:review" }] });
  const view = { ...activeFlow, body: "", comments: [{ body: "<!-- flow:await-human tickets=12 -->" }] };
  const io = makeStatusIo({
    active: [activeFlow, dependency], views: { 7: view },
    summaries: { 7: { completed: 1, total: 3 }, 8: { completed: 2, total: 3 } },
    gates: { run_8: [{ id: "gate_8", question: "rebase 解冲突 第 2 次失败：rebase Worker 已结束，但 PR 仍与 base 冲突\n系统建议：再试一次" }] },
  });
  const originalGh = io.gh;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => arg.startsWith("number=7"))) {
      return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [{
        number: 12, state: "OPEN", url: "https://example.test/issues/12", title: "人工：#8 合并到 main 后关闭本票",
      }] } } } } });
    }
    return originalGh(args);
  };
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8 合并到 main 后关闭本票 " +
      "→ 等 #8 完成（当前 待决 Gate） → https://example.test/issues/12",
    "2. #8 stage:review 票 2/3 · 待决 Gate：rebase Worker 已结束，但 PR 仍与 base 冲突；建议选：再试一次 " +
      "→ 到 Coordinator 标签页回答（/flow switch term_8）",
  ]);
});

test("collectStatus keeps a conflicting dependency hint free of commands and links", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const dependency = issue(8, { title: "Second Flow", labels: [{ name: "flow:feature" }, { name: "flow:ready" }, { name: "stage:pr" }] });
  const view = { ...activeFlow, body: "", comments: [{ body: "<!-- flow:await-human tickets=12 -->" }] };
  const io = makeStatusIo({
    active: [activeFlow], ready: [dependency], views: { 7: view },
    summaries: { 7: { completed: 1, total: 3 }, 8: { completed: 3, total: 3 } },
  });
  const originalGh = io.gh;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => arg.startsWith("number=7"))) {
      return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [{
        number: 12, state: "OPEN", url: "https://example.test/issues/12", title: "人工：#8 合并到 main 后关闭本票",
      }] } } } } });
    }
    if (args[0] === "pr" && args[1] === "list" && args.includes("flow-8")) {
      return JSON.stringify([{ number: 9, url: "https://example.test/pull/9", state: "OPEN" }]);
    }
    if (args[0] === "pr" && args[1] === "view") {
      return JSON.stringify({
        number: 9, url: "https://example.test/pull/9", state: "OPEN", isDraft: false,
        mergeable: "CONFLICTING", statusCheckRollup: [],
      });
    }
    return originalGh(args);
  };
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8 合并到 main 后关闭本票 " +
      "→ 等 #8 完成（当前 PR 与 main 冲突） → https://example.test/issues/12",
    "2. #8 stage:pr 票 3/3 · PR 与 main 冲突 → /flow resume 8",
  ]);
});

test("collectStatus says an interrupted dependency must be resumed", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const dependency = issue(8, { title: "Second Flow", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const view = { ...activeFlow, body: "", comments: [{ body: "<!-- flow:await-human tickets=12 -->" }] };
  const io = makeStatusIo({
    active: [activeFlow, dependency], views: { 7: view },
    summaries: { 7: { completed: 1, total: 3 }, 8: { completed: 2, total: 3 } },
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
  const originalGh = io.gh;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => arg.startsWith("number=7"))) {
      return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [{
        number: 12, state: "OPEN", url: "https://example.test/issues/12", title: "人工：#8 合并到 main 后关闭本票",
      }] } } } } });
    }
    return originalGh(args);
  };
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8 合并到 main 后关闭本票 " +
      "→ 等 #8 完成（当前 已中断） → https://example.test/issues/12",
    "2. #8 stage:implement 票 2/3 · 已中断 → /flow resume 8",
  ]);
});

test("collectStatus isolates an unclaimed-issue query failure", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const io = makeStatusIo({ active: [activeFlow], unclaimed: new Error("GraphQL timeout") });
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "运行中：#7 stage:implement 票 4/14",
    "未接手 issue：",
    "查询失败：GraphQL timeout",
  ]);
});

test("collectStatus finds pending Gates outside the current Run", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const io = makeStatusIo({ active: [activeFlow], gates: { run_7: [{ id: "gate_1", question: "合并前确认" }] } });
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "1. #7 stage:implement 票 4/14 · 待决 Gate：合并前确认 → 到 Coordinator 标签页回答（/flow switch term_coord）",
  ]);
  assert.equal(io.calls.some((call) => call.tool === "orca" && call.args.includes("run-current")), false);
  assert.deepEqual(io.calls.filter((call) => call.tool === "orca" && call.args[0] === "gate-list").map((call) => call.args[2]), ["run_7"]);
});

test("collectStatus ignores pending Gates from Runs without a live Coordinator", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const io = makeStatusIo({ active: [activeFlow] });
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
    "GitHub 数据 0 秒前","无需操作", "运行中：#7 stage:implement 票 4/14"]);
  assert.deepEqual(io.calls.filter((call) => call.tool === "orca" && call.args[0] === "gate-list").map((call) => call.args[2]), ["run_new"]);
});

test("collectStatus keeps human-ticket links only", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const view = { ...activeFlow, body: "", comments: [{ body: "<!-- flow:await-human tickets=12 -->", createdAt: "2026-12-20T00:00:00Z" }] };
  const io = makeStatusIo({ active: [activeFlow], views: { 7: view } });
  const originalGh = io.gh;
  io.gh = async (args) => {
    io.calls.push({ tool: "gh", command: args[0], args });
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => arg.startsWith("number="))) {
      return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [{ number: 12, state: "OPEN", url: "https://example.test/issues/12" }] } } } } });
    }
    return originalGh(args);
  };
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "1. #7 stage:implement 票 4/14 · 等人工票 #12，做完关票即可 → https://example.test/issues/12",
  ]);
  const query = io.calls
    .find((call) => call.tool === "gh" && call.args[1] === "graphql" && call.args.some((arg) => arg.startsWith("number=7")))
    ?.args.find((arg) => arg.startsWith("query="));
  assert.equal(query?.includes(" body "), false);
});

test("collectStatus shows progress, reasons, order, and ready completion", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const readyFlow = issue(8, { title: "Second Flow", labels: [{ name: "flow:feature" }, { name: "flow:ready" }, { name: "stage:pr" }] });
  const view = { ...activeFlow, body: "", comments: [{ body: "<!-- flow:await-human tickets=12 -->" }] };
  const human = {
    number: 12, state: "OPEN", url: "https://example.test/issues/12",
    title: "人工：#8（Second Flow）合并到 main 后关闭本票",
    body: "## Parent\n\n#7\n\n## What to do\n\n等 #8（Second Flow）的 PR 合并到 main 后，关闭本票。\n",
    labels: { nodes: [{ name: "ready-for-human" }] }, blockedBy: { nodes: [] },
  };
  const io = makeStatusIo({ active: [activeFlow], ready: [readyFlow], views: { 7: view }, summaries: { 7: { completed: 1, total: 3 }, 8: { completed: 3, total: 3 } } });
  const originalGh = io.gh;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => arg.startsWith("number="))) {
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      const node = Object.fromEntries(Object.entries(human).filter(([key]) =>
        ["number", "state", "url", "labels", "blockedBy"].includes(key) || query.includes(key)));
      return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [node] } } } } });
    }
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify([{ number: 9, url: "https://example.test/pull/9", state: "OPEN" }]);
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({
      number: 9, url: "https://example.test/pull/9", state: "OPEN", isDraft: false, mergeable: "MERGEABLE",
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.test/9" }],
    });
    return originalGh(args);
  };
  const model = await statusModel(io);
  assert.equal(model.actions.find((action) => action.flowId === 7).hint, "先 /flow merge 8");
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8（Second Flow）合并到 main 后关闭本票 " +
      "→ 先 /flow merge 8 → https://example.test/issues/12",
    "2. #8 stage:pr 票 3/3 · 已完成 · 只差合并 → /flow merge 8",
  ]);
});

test("collectStatus does not tell the user to merge an unfinished dependency", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const dependency = issue(8, { title: "Second Flow", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const view = { ...activeFlow, body: "", comments: [{ body: "<!-- flow:await-human tickets=12 -->" }] };
  const io = makeStatusIo({ active: [activeFlow, dependency], views: { 7: view }, summaries: { 7: { completed: 1, total: 3 }, 8: { completed: 2, total: 3 } } });
  const originalGh = io.gh;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => arg.startsWith("number=")) && args.some((arg) => arg.startsWith("number=7"))) {
      return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [{
        number: 12, state: "OPEN", url: "https://example.test/issues/12", title: "人工：#8 合并到 main 后关闭本票",
      }] } } } } });
    }
    return originalGh(args);
  };
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "1. #7 stage:implement 票 1/3 · 等人工票 #12：#8 合并到 main 后关闭本票 " +
      "→ 等 #8 完成（当前 stage:implement） → https://example.test/issues/12",
    "运行中：#8 stage:implement 票 2/3",
  ]);
});

test("collectStatus switches to a live Design session", async () => {
  const activeFlow = issue(7, { title: "Add feature", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:design" }] });
  const view = { ...activeFlow, body: "", comments: [{ body: "<!-- flow:design-session handle=term_design reason=initial -->" }] };
  const io = makeStatusIo({ active: [activeFlow], views: { 7: view } });
  io.orca = async (command, args) => {
    if (command === "terminal" && args[0] === "list") {
      return { terminals: [{ handle: "term_coord", verdict: "live" }, { handle: "term_design", verdict: "live" }] };
    }
    const original = makeStatusIo({ active: [activeFlow], views: { 7: view } }).orca;
    return original(command, args);
  };
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
    "需要你处理：",
    "1. #7 stage:design 票 4/14 · 讨论中 → 到 Design session 标签页参与（/flow switch term_design）",
  ]);
});

test("collectStatus treats a design gap with a live Coordinator as running", async () => {
  const activeFlow = issue(7, { title: "Add feature", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:design" }] });
  const io = makeStatusIo({ active: [activeFlow] });
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前","无需操作", "运行中：#7 stage:design 票 4/14"]);
});

test("collectStatus still cleans up a merged Flow and reports the result", async () => {
  const ready = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:ready" }, { name: "stage:pr" }] });
  const io = makeStatusIo({ ready: [ready], summaries: { 7: { completed: 4, total: 14 } } });
  const originalGh = io.gh, originalGit = io.git;
  io.gh = async (args) => {
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify([{ number: 9, url: "https://example.test/pull/9", state: "MERGED" }]);
    return originalGh(args);
  };
  io.git = async (args) => {
    if (args[0] === "branch" && args[1] === "--list") return "flow-7\n";
    return originalGit(args);
  };
  assert.deepEqual(await collectStatus(io), [
    "GitHub 数据 0 秒前",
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

test("skill and README document numbered execution and the recommended workflow", () => {
  const skill = readFileSync(new URL("../skills/flow/SKILL.md", import.meta.url), "utf8");
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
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
