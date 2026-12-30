import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  displayWidth,
  markQueued,
  renderWatch,
  runWatchLoop,
  startWatch,
  stopWatch,
  statusModel,
  truncateDisplay,
  watchStatus,
} from "../skills/flow/flowctl.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";
import { trackedMkdtemp, trackedMkdtempSync } from "./helpers/tempdir.mjs";

const flowctlPath = fileURLToPath(new URL("../skills/flow/flowctl.mjs", import.meta.url));
const watchCommand = `exec node ${JSON.stringify(flowctlPath)} watch`;
const testState = await trackedMkdtemp(path.join(os.tmpdir(), "flow-watch-state-"));
process.env.XDG_STATE_HOME = testState;

function issue(number, overrides = {}) {
  return {
    number,
    title: `Issue ${number}`,
    url: `https://example.test/issues/${number}`,
    labels: [],
    ...overrides,
  };
}

function flowTickets(parent, total, completed, first = 100) {
  return Array.from({ length: total }, (_, index) => ({
    number: first + index,
    title: `Ticket ${first + index}`,
    parent,
    state: index < completed ? "CLOSED" : "OPEN",
  }));
}

let fakeRepoSequence = 0;

function makeStatusIo({
  issues = [
    issue(7, { title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"] }),
    ...flowTickets(7, 14, 4),
  ],
  pulls = [{ number: 9, state: "MERGED", headBranch: "flow-7" }],
} = {}) {
  const github = fakeGithub({ name: `r${++fakeRepoSequence}`, issues, pulls });
  const calls = [];
  const record = (tool, command, args) => calls.push({ tool, command, args });
  const commonDir = trackedMkdtempSync(path.join(os.tmpdir(), "flow-watch-common-"));
  const gh = async (args, options) => {
    record("gh", args[0], args);
    return github.gh(args, options);
  };
  gh.fetch = github.fetch;
  return {
    calls,
    github,
    gh,
    git: async (args) => {
      record("git", args[0], args);
      if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${github.state.origin}\n`;
      if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return `${commonDir}\n`;
      return args[0] === "worktree" ? "worktree /worktrees/flow-7\nbranch refs/heads/flow-7\n" : "";
    },
    orca: async (command, args) => {
      record("orca", command, args);
      if (command === "orchestration" && args[0] === "run-list") return { runs: [] };
      if (command === "terminal" && args[0] === "list") return { terminals: [] };
      return {};
    },
    trackerSetting: { kind: "github", scope: "global" },
  };
}

function makeTerminalIo(terminals) {
  const calls = [];
  const git = async (args) => {
    calls.push({ tool: "git", command: args[0], args });
    return args[0] === "worktree"
      ? "worktree /repo-main\nbranch refs/heads/main\nworktree /repo-flow\nbranch refs/heads/flow-43\n"
      : "";
  };
  const orca = async (command, args) => {
    calls.push({ tool: "orca", command, args });
    if (command === "terminal" && args[0] === "list") return { terminals };
    return {};
  };
  return { calls, git, orca };
}

const sampleNow = new Date(2026, 11, 20, 13, 40, 5).getTime();

const sgr = (code, text) => `\x1b[${code}m${text}\x1b[0m`;
const visibleText = (line) => line.replaceAll(/\x1b\[[0-9;]*m/g, "");

function assertWithinWidth(lines, width) {
  for (const line of lines) {
    assert.ok(displayWidth(line) <= width, `line too wide (${displayWidth(line)} > ${width}): ${line}`);
  }
}

function renderModel(overrides = {}) {
  return {
    actions: [],
    running: [],
    unclaimed: { items: [], more: 0, mergeFirst: [], error: null },
    waiting: { items: [], more: 0, error: null },
    ...overrides,
  };
}

function sampleModel() {
  return renderModel({
    actions: [
      { flowId: 43, tier: 0, status: "query_failed", text: "#43 查询失败：gh rate limited", label: "#43 查询失败：gh rate limited", action: null, command: null, link: null, index: null },
      {
        flowId: 40, tier: 1, status: "pending_gate", text: "#40 待决 Gate：审查第5轮后… → 到 Coordinator 标签页回答",
        label: "#40 待决 Gate：审查第5轮后…", action: "到 Coordinator 标签页回答", command: "/flow switch term_ab", link: null, index: 1,
      },
      {
        flowId: 45, tier: 2, status: "pr_conflict", text: "#45 PR 与 main 冲突 → /flow resume 45",
        label: "#45 PR 与 main 冲突", action: "/flow resume 45", command: "/flow resume 45", link: null, index: 2,
      },
      { flowId: 41, tier: 3, status: "pr_open", text: "#41 PR 待合并，CI 绿 → /flow merge 41", label: "#41 PR 待合并，CI 绿", action: "/flow merge 41", command: "/flow merge 41", link: null, index: 3 },
    ],
    running: [
      {
        flowId: 40, title: "审查 Gate 给出可判断的…", kind: "feature", stage: "review",
        stageStartedAt: sampleNow - 25 * 60_000, tickets: { completed: 2, total: 3 }, coordinator: "online", hasAction: true,
      },
      {
        flowId: 57, title: "修 resume 时 worktree…", kind: "fix", stage: "implement",
        stageStartedAt: sampleNow - 65 * 60_000, tickets: { completed: 0, total: 0 }, coordinator: "interrupted", hasAction: true,
      },
    ],
    unclaimed: {
      items: [
        { number: 34, title: "WSL 真机验收…", triage: true, text: "#34 WSL 真机验收…（待分诊）", label: "#34 WSL 真机验收…（待分诊）", action: null, command: null, index: null },
        { number: 42, title: "Coordinator 区分操作…", triage: false, text: "#42 Coordinator 区分操作…", label: "#42 Coordinator 区分操作…", action: null, command: null, index: null },
      ],
      more: 0,
      mergeFirst: [41],
      error: null,
    },
    waiting: {
      items: [{ number: 60, title: "flowctl 预算审视…", triage: false, waitingOn: [59] }],
      more: 0,
      error: null,
    },
  });
}

const sampleLines = [
  "Watch 13:40:05 · 每 30s 刷新",
  "",
  "【需要你处理 3】",
  "#43 查询失败：gh rate limited",
  "1. #40 待决 Gate：审查第5轮后…",
  "   → /flow switch term_ab",
  "2. #45 PR 与 main 冲突",
  "   → /flow resume 45",
  "3. #41 PR 待合并，CI 绿",
  "   → /flow merge 41",
  "",
  "【运行中 2】",
  "#40 审查 Gate 给出可判断的…",
  "  ✓设计 ✓实现 ●审查 ○PR",
  "  审查 25m · 票 ■■□ 2/3 · 在线",
  "#57 修 resume 时 worktree…",
  "  ✓诊断 ●实现 ○审查 ○PR",
  "  实现 1h05m · 已中断",
  "",
  "【未接手 2】",
  "  先 /flow merge 41 再开",
  "#34 WSL 真机验收…（待分诊）",
  "#42 Coordinator 区分操作…",
  "",
  "【等待中 1】",
  "#60 flowctl 预算审视…",
  "  等 #59 合并",
];

test("displayWidth counts CJK and fullwidth characters as two columns", () => {
  assert.equal(displayWidth("中文ab"), 6);
  assert.equal(displayWidth("【需要你处理 3】"), 16);
  assert.equal(displayWidth("…·→✓●○■□"), 8);
});

test("truncateDisplay cuts by display width and counts the ellipsis", () => {
  assert.equal(truncateDisplay("short", 10), "short");
  assert.equal(truncateDisplay("中英文mixed标题", 7), "中英文…");
  assert.equal(truncateDisplay("中中中", 5), "中中…");
  assert.equal(truncateDisplay("#1 " + "中".repeat(25), 40), "#1 " + "中".repeat(18) + "…");
  assert.equal(truncateDisplay("abc", 1), "…");
  assert.equal(truncateDisplay("abc", 0), "");
});

test("renderWatch matches the narrow-screen sample verbatim without color", () => {
  const lines = renderWatch(sampleModel(), { now: sampleNow, interval: "30s", color: false, columns: 40 });
  assert.deepEqual(lines, sampleLines);
  assertWithinWidth(lines, 40);
  assert.equal(lines.some((line) => line.includes("\x1b")), false);
});

test("renderWatch puts the GitHub cooldown banner at the top", () => {
  const lines = renderWatch(renderModel({
    cooldown: { until: new Date(2026, 11, 20, 14, 30).getTime() },
  }), { now: sampleNow, interval: "30s", color: false, columns: 40 });

  assert.deepEqual(lines.slice(0, 3), [
    "GitHub 限流冷却中，14:30 恢复",
    "Watch 13:40:05 · 每 30s 刷新",
    "",
  ]);
  assertWithinWidth(lines, 40);
});

test("renderWatch shows GitHub data age above the watch clock", () => {
  const lines = renderWatch(renderModel({
    cooldown: { until: new Date(2026, 11, 20, 14, 30).getTime() },
    cache: { generatedAt: sampleNow - 65_000 },
  }), { now: sampleNow, interval: "30s", color: false, columns: 40 });

  assert.deepEqual(lines.slice(0, 3), [
    "GitHub 限流冷却中，14:30 恢复",
    "GitHub 数据 1 分钟前",
    "Watch 13:40:05 · 每 30s 刷新",
  ]);
  assertWithinWidth(lines, 40);
});

test("renderWatch shows a global queue in the running line", () => {
  const lines = renderWatch(renderModel({
    running: [{
      flowId: 7,
      title: "Fix greeting output",
      kind: "fix",
      stage: "implement",
      stageStartedAt: sampleNow - 30_000,
      tickets: { completed: 0, total: 0 },
      coordinator: "online",
      globalQueueLabel: "全局排队中（Worker 1/1）",
      hasAction: false,
    }],
  }), { now: sampleNow, interval: "30s", color: false, columns: 60 });

  assert.deepEqual(lines, [
    "Watch 13:40:05 · 每 30s 刷新",
    "",
    "无需操作",
    "",
    "【运行中 1】",
    "#7 Fix greeting output",
    "  ✓诊断 ●实现 ○审查 ○PR",
    "  实现 <1m · 在线",
    "  全局排队中（Worker 1/1）",
  ]);
  assertWithinWidth(lines, 60);
});

test("renderWatch colors each element per the spec color table", () => {
  const lines = renderWatch(sampleModel(), { now: sampleNow, interval: "30s", color: true, columns: 40 });
  assert.deepEqual(lines, [
    sgr(90, "Watch 13:40:05 · 每 30s 刷新"),
    "",
    sgr(33, "【需要你处理 3】"),
    sgr(31, "#43 查询失败：gh rate limited"),
    sgr(33, "1. #40 待决 Gate：审查第5轮后…"),
    sgr(33, "   → /flow switch term_ab"),
    sgr(31, "2. #45 PR 与 main 冲突"),
    sgr(31, "   → /flow resume 45"),
    sgr(33, "3. #41 PR 待合并，CI 绿"),
    sgr(33, "   → /flow merge 41"),
    "",
    sgr(36, "【运行中 2】"),
    "#40 审查 Gate 给出可判断的…",
    `  ${sgr(32, "✓")}设计 ${sgr(32, "✓")}实现 ${sgr(36, "●")}审查 ${sgr(90, "○")}PR`,
    `  审查 25m · 票 ${sgr(32, "■■")}${sgr(90, "□")} 2/3 · 在线`,
    "#57 修 resume 时 worktree…",
    `  ${sgr(32, "✓")}诊断 ${sgr(36, "●")}实现 ${sgr(90, "○")}审查 ${sgr(90, "○")}PR`,
    `  实现 1h05m · ${sgr(31, "已中断")}`,
    "",
    "【未接手 2】",
    sgr(90, "  先 /flow merge 41 再开"),
    "#34 WSL 真机验收…（待分诊）",
    "#42 Coordinator 区分操作…",
    "",
    sgr(90, "【等待中 1】"),
    sgr(90, "#60 flowctl 预算审视…"),
    sgr(90, "  等 #59 合并"),
  ]);
  assertWithinWidth(lines.map(visibleText), 40);
});

test("renderWatch hides empty groups and shows 无需操作 only when actions and unclaimed are empty", () => {
  const options = { now: sampleNow, interval: "30s", color: false, columns: 40 };
  assert.deepEqual(renderWatch(renderModel(), options), ["Watch 13:40:05 · 每 30s 刷新", "", "无需操作"]);
  assert.deepEqual(renderWatch(renderModel({
    running: [{ flowId: 9, title: "Only running", kind: "fix", stage: "diagnose", stageStartedAt: sampleNow - 30_000, tickets: { completed: 0, total: 0 }, coordinator: "online", hasAction: false }],
  }), options), [
    "Watch 13:40:05 · 每 30s 刷新",
    "",
    "无需操作",
    "",
    "【运行中 1】",
    "#9 Only running",
    "  ●诊断 ○实现 ○审查 ○PR",
    "  诊断 <1m · 在线",
  ]);
});

test("renderWatch shows group query failures without hiding the group", () => {
  const options = { now: sampleNow, interval: "30s", color: false, columns: 40 };
  assert.deepEqual(renderWatch(renderModel({
    unclaimed: { items: [], more: 0, mergeFirst: [], error: "gh rate limited" },
  }), options), ["Watch 13:40:05 · 每 30s 刷新", "", "【未接手 0】", "查询失败：gh rate limited"]);
  assert.deepEqual(renderWatch(renderModel({
    waiting: { items: [], more: 0, error: "graphql down" },
  }), options), ["Watch 13:40:05 · 每 30s 刷新", "", "无需操作", "", "【等待中 0】", "查询失败：graphql down"]);
});

test("renderWatch numbers unclaimed commands when no PR is waiting to merge", () => {
  const lines = renderWatch(renderModel({
    unclaimed: {
      items: [{ number: 34, title: "WSL 真机验收", triage: true, text: "#34 WSL 真机验收（待分诊） → /flow #34", label: "#34 WSL 真机验收（待分诊）", action: "/flow #34", command: "/flow #34", index: 4 }],
      more: 3,
      mergeFirst: [],
      error: null,
    },
  }), { now: sampleNow, interval: "30s", color: false, columns: 40 });
  assert.deepEqual(lines, [
    "Watch 13:40:05 · 每 30s 刷新",
    "",
    "【未接手 1】",
    "4. #34 WSL 真机验收（待分诊）",
    "   → /flow #34",
    "另有 3 个",
  ]);
});

test("renderWatch truncates long mixed titles and caps the width at 40", () => {
  const model = renderModel({
    actions: [{ flowId: 1, tier: 1, status: "pending_gate", text: "#1 Gate", label: "#1 " + "中".repeat(25), action: null, command: null, link: null, index: 1 }],
    running: [{ flowId: 2, title: `标题${"混合mix".repeat(12)}`, kind: "feature", stage: "design", stageStartedAt: null, tickets: { completed: 0, total: 1 }, coordinator: "online", hasAction: false }],
  });
  const options = { now: sampleNow, interval: "30s", color: false };
  const wide = renderWatch(model, { ...options, columns: 100 });
  assert.deepEqual(wide, renderWatch(model, { ...options, columns: 40 }));
  assert.deepEqual(wide, renderWatch(model, { ...options, columns: undefined }));
  assert.equal(wide[3], `1. #1 ${"中".repeat(16)}…`);
  assert.ok(wide[6].startsWith("#2 标题混合mix"));
  assert.ok(wide[6].endsWith("…"));
  assertWithinWidth(wide, 40);
  const narrow = renderWatch(model, { ...options, columns: 24 });
  assertWithinWidth(narrow, 24);
});

test("renderWatch truncates titles without cutting the triage suffix", () => {
  const lines = renderWatch(renderModel({
    unclaimed: {
      items: [{
        number: 34, title: "长".repeat(15), triage: true,
        text: `#34 ${"长".repeat(15)}（待分诊）`, label: `#34 ${"长".repeat(15)}（待分诊）`,
        action: null, command: null, index: null,
      }],
      more: 0, mergeFirst: [], error: null,
    },
    waiting: {
      items: [{ number: 60, title: "等".repeat(15), triage: true, waitingOn: [59] }],
      more: 0, error: null,
    },
  }), { now: sampleNow, interval: "30s", color: false, columns: 40 });
  assert.deepEqual(lines, [
    "Watch 13:40:05 · 每 30s 刷新",
    "",
    "【未接手 1】",
    `#34 ${"长".repeat(12)}…（待分诊）`,
    "",
    "【等待中 1】",
    `#60 ${"等".repeat(12)}…（待分诊）`,
    "  等 #59 合并",
  ]);
  assertWithinWidth(lines, 40);
});

test("renderWatch omits coordinator state for a failed Flow query", () => {
  const lines = renderWatch(renderModel({
    actions: [{ flowId: 7, tier: 0, status: "query_failed", text: "#7 查询失败", label: "#7 查询失败", action: null, command: null, link: null, index: null }],
    running: [{
      flowId: 7, title: "Fix greeting output", kind: "fix", stage: "implement", stageStartedAt: null,
      tickets: { completed: 0, total: 0 }, coordinator: "interrupted", hasAction: true,
    }],
  }), { now: sampleNow, interval: "30s", color: false, columns: 40 });
  assert.deepEqual(lines, [
    "Watch 13:40:05 · 每 30s 刷新",
    "",
    "【需要你处理 0】",
    "#7 查询失败",
    "",
    "【运行中 1】",
    "#7 Fix greeting output",
    "  ✓诊断 ●实现 ○审查 ○PR",
  ]);
});

test("renderWatch omits missing stage time and shows ticket totals over 10 as numbers", () => {
  const lines = renderWatch(renderModel({
    running: [
      { flowId: 3, title: "Tickets", kind: "feature", stage: "implement", stageStartedAt: null, tickets: { completed: 5, total: 12 }, coordinator: "design", hasAction: false },
      { flowId: 4, title: "No stage", kind: "fix", stage: null, stageStartedAt: null, tickets: { completed: 0, total: 0 }, coordinator: "online", hasAction: false },
    ],
  }), { now: sampleNow, interval: "30s", color: false, columns: 40 });
  assert.deepEqual(lines, [
    "Watch 13:40:05 · 每 30s 刷新",
    "",
    "无需操作",
    "",
    "【运行中 2】",
    "#3 Tickets",
    "  ✓设计 ●实现 ○审查 ○PR",
    "  票 5/12 · 讨论中",
    "#4 No stage",
    "  ○诊断 ○实现 ○审查 ○PR",
    "  在线",
  ]);
});

test("renderWatch never truncates link lines", () => {
  const link = `https://ci.example.test/runs/${"x".repeat(60)}`;
  const lines = renderWatch(renderModel({
    actions: [{ flowId: 5, tier: 5, status: "pr_ci_running", text: "#5 PR CI 进行中 → link", label: "#5 PR CI 进行中", action: link, command: null, link, index: 1 }],
  }), { now: sampleNow, interval: "30s", color: false, columns: 40 });
  assert.deepEqual(lines, [
    "Watch 13:40:05 · 每 30s 刷新",
    "",
    "【需要你处理 1】",
    "1. #5 PR CI 进行中",
    `   → ${link}`,
  ]);
  assert.ok(displayWidth(lines.at(-1)) > 40);
});

test("watchStatus 在未选 Tracker 时只显示最前面的 4 项编号选择", async () => {
  const io = makeStatusIo();
  const githubOrigin = io.git;
  io.git = async (args) => (args[0] === "remote" ? "" : githubOrigin(args));
  const lines = await watchStatus({
    ...io,
    trackerSetting: null,
    now: () => new Date(2026, 11, 20, 12, 5, 6).getTime(),
    readRoutes: async () => ({ routes: { watchInterval: "1s" } }),
    stdout: { isTTY: false, columns: 100 },
  });
  assert.deepEqual(lines, [
    "Watch 12:05:06 · 每 1s 刷新",
    "",
    "【需要你处理 4】",
    "1. 本仓库用文件 Tracker（不用 GitHub）…",
    "   → /flow tracker files",
    "2. 本仓库用 GitHub",
    "   → /flow tracker github",
    "3. 所有仓库默认用文件 Tracker（不用 Git…",
    "   → /flow tracker files --global",
    "4. 所有仓库默认用 GitHub",
    "   → /flow tracker github --global",
  ]);
  assert.equal(io.calls.some(({ tool }) => tool === "gh"), false);
  assert.deepEqual(
    io.calls.filter(({ tool }) => tool === "orca").map(({ command, args }) => `${command} ${args.join(" ")}`),
    ["plugin list --json"],
  );
});

test("watchStatus renders the shared model read-only with the route interval", async () => {
  const io = makeStatusIo({
    issues: [
      issue(7, { title: "Fix greeting output", labels: ["flow:fix", "flow:ready", "stage:pr"] }),
      ...flowTickets(7, 14, 4),
    ],
  });
  assert.deepEqual(await watchStatus({
    ...io,
    now: () => new Date(2026, 11, 20, 12, 5, 6).getTime(),
    readRoutes: async () => ({ routes: { watchInterval: "1s" } }),
    stdout: { isTTY: false, columns: 40 },
  }), [
    "Watch 12:05:06 · 每 1s 刷新",
    "",
    "【需要你处理 1】",
    "1. #7 stage:pr 票 4/14 · 已合并，未清理",
    "   → /flow",
  ]);
  assert.equal(io.calls.some(({ command }) => ["rm", "branch", "push"].includes(command)), false);
  assert.equal(io.calls.some(({ tool, command, args }) => tool === "gh" && command === "issue" && ["edit", "close"].includes(args[1])), false);
});

test("watchStatus 建立的快照可供 cleanup=true 的 statusModel 使用", async () => {
  const state = await trackedMkdtemp(path.join(os.tmpdir(), "flow-watch-snapshot-cleanup-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const io = makeStatusIo({
      issues: [
        issue(7, { title: "Fix greeting output", labels: ["flow:fix", "flow:ready", "stage:pr"] }),
        ...flowTickets(7, 14, 4),
      ],
    });
    const originalGit = io.git;
    io.git = async (args, options) => {
      if (args[0] === "branch" && args[1] === "--list") return "flow-7\n";
      return originalGit(args, options);
    };
    const now = () => new Date(2026, 11, 20, 12, 5, 6).getTime();
    const readRoutes = async () => ({ routes: { watchInterval: "60s" } });
    await watchStatus({ ...io, now, readRoutes, stdout: { isTTY: false, columns: 40 } });
    const networkRequests = io.github.requests.length;

    const model = await statusModel({ ...io, cleanup: true, now, readRoutes });

    assert.ok(io.github.requests.length > networkRequests);
    assert.ok(io.github.requests.slice(networkRequests).some((request) => request.status === 304));
    assert.equal(model.completed.length, 1);
    assert.equal(io.calls.some((call) => call.tool === "orca" && call.args[0] === "rm"), true);
    assert.equal(io.calls.some((call) => call.tool === "git" && call.args[1] === "-D"), true);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("watchStatus keeps active action progress in the running group only", async () => {
  const lines = await watchStatus({
    ...makeStatusIo({ issues: [
      issue(7, { title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"] }),
      ...flowTickets(7, 14, 4),
    ] }),
    now: () => new Date(2026, 11, 20, 12, 5, 6).getTime(),
    readRoutes: async () => ({ routes: { watchInterval: "1s" } }),
    stdout: { isTTY: false, columns: 100 },
  });
  assert.deepEqual(lines, [
    "Watch 12:05:06 · 每 1s 刷新",
    "",
    "【需要你处理 1】",
    "1. #7 已中断",
    "   → /flow resume 7",
    "",
    "【运行中 1】",
    "#7 Fix greeting output",
    "  ✓设计 ●实现 ○审查 ○PR",
    "  票 4/14 · 已中断",
  ]);
  assert.equal(lines.filter((line) => line.includes("4/14")).length, 1);
});

test("watchStatus shows the cooldown banner without querying GitHub when no snapshot exists", async () => {
  const state = await trackedMkdtemp(path.join(os.tmpdir(), "flow-watch-cooldown-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const until = new Date(2027, 0, 1, 14, 30).getTime();
  try {
    const markerDir = path.join(state, "orca-workflow");
    await fs.mkdir(markerDir, { recursive: true });
    await fs.writeFile(
      path.join(markerDir, "github-cooldown.json"),
      `${JSON.stringify({ until, level: 0, reason: "GraphQL: API rate limit exceeded" })}\n`,
    );
    const io = makeStatusIo();
    const lines = await watchStatus({
      ...io,
      now: () => sampleNow,
      readRoutes: async () => ({ routes: { watchInterval: "30s" } }),
      stdout: { isTTY: false, columns: 40 },
    });

    assert.deepEqual(lines.slice(0, 3), [
      "GitHub 限流冷却中，14:30 恢复",
      "Watch 13:40:05 · 每 30s 刷新",
      "",
    ]);
    assert.equal(io.github.requests.length, 0);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("watchStatus shows the cooldown banner and snapshot age during cooldown", async () => {
  const state = await trackedMkdtemp(path.join(os.tmpdir(), "flow-watch-cooldown-snapshot-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const until = new Date(2027, 0, 1, 14, 30).getTime();
  try {
    const io = makeStatusIo();
    io.github.state.defaultRepo = `o/${io.github.state.name}`;
    const readRoutes = async () => ({ routes: { watchInterval: "30s" } });
    const first = await watchStatus({
      ...io,
      now: () => sampleNow,
      readRoutes,
      stdout: { isTTY: false, columns: 40 },
    });
    assert.equal(first.some((line) => line.includes("GitHub 数据")), false);
    const networkRequests = io.github.requests.length;
    const markerDir = path.join(state, "orca-workflow");
    await fs.writeFile(
      path.join(markerDir, "github-cooldown.json"),
      `${JSON.stringify({ until, level: 0, reason: "GraphQL: API rate limit exceeded" })}\n`,
    );

    const lines = await watchStatus({
      ...io,
      now: () => sampleNow + 5_000,
      readRoutes,
      stdout: { isTTY: false, columns: 40 },
    });

    assert.equal(io.github.requests.length, networkRequests);
    assert.deepEqual(lines.slice(0, 2), [
      "GitHub 限流冷却中，14:30 恢复",
      "GitHub 数据 5 秒前",
    ]);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("watchStatus shows a fresh global queue from the local marker", async () => {
  const state = await trackedMkdtemp(path.join(os.tmpdir(), "flow-watch-queue-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await markQueued(7, "/worktrees/flow-7");
    let usageCalls = 0;
    const lines = await watchStatus({
      ...makeStatusIo({ issues: [
        issue(7, { title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"] }),
        ...flowTickets(7, 14, 4),
      ] }),
      now: () => new Date(2026, 11, 20, 12, 5, 6).getTime(),
      readRoutes: async () => ({ routes: { watchInterval: "1s" } }),
      stdout: { isTTY: false, columns: 40 },
      globalUsage: async () => {
        usageCalls += 1;
        return { running: 1, limit: 1, full: true };
      },
    });

    assert.deepEqual(lines, [
        "Watch 12:05:06 · 每 1s 刷新",
      "",
      "【需要你处理 1】",
      "1. #7 已中断",
      "   → /flow resume 7",
      "",
      "【运行中 1】",
      "#7 Fix greeting output",
      "  ✓设计 ●实现 ○审查 ○PR",
      "  票 4/14 · 已中断",
      "  全局排队中（Worker 1/1）",
    ]);
    assert.equal(usageCalls, 1);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("renderWatch keeps a human-ticket order hint visible on narrow screens", () => {
  const label = "#7 等人工票 #12：#8（Second Flow）合并到 main 后关闭本票";
  const model = renderModel({
    actions: [{
      flowId: 7, tier: 1, status: "human_ticket", text: `${label} → https://example.test/issues/12`,
      label, action: "https://example.test/issues/12", command: null,
      link: "https://example.test/issues/12", index: 1, hint: "先 /flow merge 8", active: true,
    }],
  });
  const lines = renderWatch(model, { now: sampleNow, color: false, columns: 40 });
  assert.deepEqual(lines, [
    "Watch 13:40:05 · 每 60s 刷新",
    "",
    "【需要你处理 1】",
    truncateDisplay(`1. ${label}`, 40),
    "   先 /flow merge 8",
    "   → https://example.test/issues/12",
  ]);
  assertWithinWidth(lines, 40);
});

test("renderWatch does not repeat a short human-ticket order hint in the label", () => {
  const label = "#7 等人工票 #12：等 #8";
  const hint = "先 /flow merge 8";
  const lines = renderWatch(renderModel({
    actions: [{
      flowId: 7, tier: 1, status: "human_ticket", text: `${label} → ${hint} → https://example.test/issues/12`,
      label: `${label} → ${hint}`, action: "https://example.test/issues/12", command: null,
      link: "https://example.test/issues/12", index: 1, hint, active: true,
    }],
  }), { now: sampleNow, color: false, columns: 40 });
  assert.deepEqual(lines, [
    "Watch 13:40:05 · 每 60s 刷新",
    "",
    "【需要你处理 1】",
    `1. ${label}`,
    `   ${hint}`,
    "   → https://example.test/issues/12",
  ]);
  assertWithinWidth(lines, 40);
});

test("renderWatch keeps a ready Flow's completion wording whole at 40 columns", () => {
  const lines = renderWatch(renderModel({
    actions: [{
      flowId: 60, tier: 3, status: "pr_open", text: "#60 已完成 · 只差合并 → /flow merge 60",
      label: "#60 已完成 · 只差合并", action: "/flow merge 60", command: "/flow merge 60",
      link: null, index: 1, progress: "stage:pr 票 3/3", active: false, hint: null,
    }],
  }), { now: sampleNow, color: false, columns: 40 });
  assert.deepEqual(lines, [
    "Watch 13:40:05 · 每 60s 刷新",
    "",
    "【需要你处理 1】",
    "1. #60 已完成 · 只差合并",
    "   → /flow merge 60",
  ]);
  assertWithinWidth(lines, 40);
});

test("watchStatus colors only on a TTY and honors NO_COLOR", async () => {
  const base = {
    ...makeStatusIo({
      issues: [
        issue(7, { title: "Fix greeting output", labels: ["flow:fix", "flow:ready", "stage:pr"] }),
        ...flowTickets(7, 14, 4),
      ],
    }),
    now: () => new Date(2026, 11, 20, 12, 5, 6).getTime(),
    readRoutes: async () => ({ routes: { watchInterval: "1s" } }),
  };
  const previous = process.env.NO_COLOR;
  try {
    process.env.NO_COLOR = "1";
    const suppressed = await watchStatus({ ...base, stdout: { isTTY: true, columns: 40 } });
    assert.equal(suppressed.some((line) => line.includes("\x1b")), false);
    delete process.env.NO_COLOR;
    const colored = await watchStatus({ ...base, stdout: { isTTY: true, columns: 100 } });
    assert.deepEqual(colored, [
        sgr(90, "Watch 12:05:06 · 每 1s 刷新"),
      "",
      sgr(33, "【需要你处理 1】"),
      sgr(33, "1. #7 stage:pr 票 4/14 · 已合并，未清理"),
      sgr(33, "   → /flow"),
    ]);
    assertWithinWidth(colored.map(visibleText), 40);
    const plain = await watchStatus({ ...base, stdout: { isTTY: false, columns: 100 } });
    assert.equal(plain.some((line) => line.includes("\x1b")), false);
  } finally {
    if (previous === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previous;
  }
});

test("startWatch reuses the existing fixed-title tab and switches to it", async () => {
  const io = makeTerminalIo([{ handle: "term_watch", title: "Flow Watch", verdict: "live" }]);
  assert.deepEqual(await startWatch(io), ["已有 Watch 标签页", "已切换到标签页 term_watch"]);
  assert.deepEqual(io.calls.map(({ command, args }) => [command, ...args]).filter(([command]) => command === "terminal"), [
    ["terminal", "list", "--worktree", "path:/repo-main", "--json"],
    ["terminal", "switch", "--terminal", "term_watch", "--json"],
  ]);
});

test("startWatch starts a new tab when the old Watch tab has exited", async () => {
  const io = makeTerminalIo([{ handle: "term_watch", title: "Flow Watch", verdict: "exited" }]);
  assert.deepEqual(await startWatch(io), ["已开启 Watch 标签页"]);
  assert.deepEqual(io.calls.map(({ command, args }) => [command, ...args]).filter(([command]) => command === "terminal"), [
    ["terminal", "list", "--worktree", "path:/repo-main", "--json"],
    ["terminal", "create", "--worktree", "path:/repo-main", "--title", "Flow Watch", "--command", watchCommand, "--keep-open", "--json"],
  ]);
});

test("runWatchLoop keeps retrying after a query failure", async () => {
  const printed = [];
  let queries = 0, sleeps = 0;
  await assert.rejects(() => runWatchLoop({
    readRoutes: async () => ({ routes: { watchInterval: "1s" } }),
    status: async () => { queries += 1; throw new Error("gh unavailable"); },
    sleep: async () => { if (sleeps++ === 1) throw new Error("stop test"); },
    print: (line) => printed.push(line),
  }), /stop test/);
  assert.equal(queries, 2);
  assert.match(printed.at(0), /查询失败：gh unavailable/);
});

test("startWatch creates one tab in the main checkout when none exists", async () => {
  const io = makeTerminalIo([]);
  assert.deepEqual(await startWatch(io), ["已开启 Watch 标签页"]);
  assert.deepEqual(io.calls.map(({ command, args }) => [command, ...args]).filter(([command]) => command === "terminal"), [
    ["terminal", "list", "--worktree", "path:/repo-main", "--json"],
    ["terminal", "create", "--worktree", "path:/repo-main", "--title", "Flow Watch", "--command", watchCommand, "--keep-open", "--json"],
  ]);
});

test("stop watch closes every fixed-title tab, or says when there is none", async () => {
  const io = makeTerminalIo([
    { handle: "term_old", title: "Flow Watch", verdict: "exited" },
    { handle: "term_other", title: "Other", verdict: "live" },
    { handle: "term_watch", title: "Flow Watch", verdict: "live" },
  ]);
  assert.deepEqual(await stopWatch(io), ["已关闭 Watch 标签页 term_old", "已关闭 Watch 标签页 term_watch"]);
  assert.deepEqual(io.calls.map(({ command, args }) => [command, ...args]).filter(([command]) => command === "terminal"), [
    ["terminal", "list", "--worktree", "path:/repo-main", "--json"],
    ["terminal", "close", "--terminal", "term_old", "--tab", "--json"],
    ["terminal", "close", "--terminal", "term_watch", "--tab", "--json"],
  ]);

  const empty = makeTerminalIo([]);
  assert.deepEqual(await stopWatch(empty), ["没有 Watch 标签页"]);
});

test("SKILL.md and usage.md document Watch", () => {
  const skill = readFileSync(new URL("../skills/flow/SKILL.md", import.meta.url), "utf8");
  const readme = readFileSync(new URL("../docs/usage.md", import.meta.url), "utf8");
  assert.match(skill, /\/flow watch/);
  assert.match(skill, /\/flow stop watch/);
  assert.match(skill, /watch_interval/);
  assert.doesNotMatch(readme, /planned in #46|not implemented yet/);
  assert.match(readme, /\/flow watch/);
  assert.match(readme, /\/flow stop watch/);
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

test("renderWatch appends an upgrade group as the last numbered items", () => {
  const model = renderModel({
    actions: [{
      flowId: 41, tier: 3, status: "pr_open", text: "#41 PR 待合并，CI 绿 → /flow merge 41",
      label: "#41 PR 待合并，CI 绿", action: "/flow merge 41", command: "/flow merge 41", link: null, index: 1,
    }],
    updates: updateOverview(),
  });
  const lines = renderWatch(model, { now: sampleNow, interval: "30s", color: false, columns: 40 });
  assert.deepEqual(lines, [
    "Watch 13:40:05 · 每 30s 刷新",
    "",
    "【需要你处理 1】",
    "1. #41 PR 待合并，CI 绿",
    "   → /flow merge 41",
    "",
    "【可升级】",
    "2. orca-workflow 有新版本 v1.4.0（当前 …",
    "   → /flow upgrade workflow",
    "3. 面板插件有新版本 v0.5.0（当前 v0.4.0…",
    "   → /flow upgrade plugin",
  ]);
  assertWithinWidth(lines, 40);
  assert.equal(lines.includes("无需操作"), false);
});

test("renderWatch omits the upgrade group for silent update states", () => {
  const options = { now: sampleNow, interval: "30s", color: false, columns: 40 };
  const noUpgrade = { newer: [], upgradeCommand: null };
  const cases = [
    updateOverview({ workflow: noUpgrade, plugin: noUpgrade }),
    updateOverview({
      workflow: { newer: ["v1.4.0"], devCheckout: true, upgradeCommand: null },
      plugin: noUpgrade,
    }),
    updateOverview({
      workflow: noUpgrade,
      plugin: {
        installed: false, location: "windows", current: null, newer: [],
        upgradeCommand: "/flow plugin install", note: "面板插件在 Windows 侧，无法读取",
      },
    }),
    updateOverview({
      workflow: { latest: null, newer: [], upgradeCommand: null, error: "git ls-remote 失败" },
      plugin: { latest: null, newer: [], upgradeCommand: null, error: "git ls-remote 失败" },
    }),
    null,
  ];
  for (const updates of cases) {
    const lines = renderWatch(renderModel({ updates }), options);
    assert.equal(lines.some((line) => line.includes("可升级")), false, JSON.stringify(lines));
    assert.equal(lines.some((line) => line.includes("ls-remote")), false, JSON.stringify(lines));
    assert.deepEqual(lines, ["Watch 13:40:05 · 每 30s 刷新", "", "无需操作"]);
  }
});
