import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { trackedMkdtempSync } from "./helpers/tempdir.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  collectStatus,
  flowState,
  flowStatusLine,
  globalWorkerUsage,
  liveCoordinatorHandles,
  markQueued,
  parseRoutes,
  renderStatusText,
  runIssueCommand,
  statusFlows,
  statusModel,
  stopFlows,
  workersToStop,
} from "../skills/flow/flowctl.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

const testState = trackedMkdtempSync(join(tmpdir(), "flow-status-state-"));
process.env.XDG_STATE_HOME = testState;

function json(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
}

function classification(flow, info) {
  const { status, description } = flowState(flow, info);
  return { status, description };
}

const WORKTREE = "/worktrees/flow-7";
const runList = json("orca-run-list-flow.json");
const runShow = json("orca-run-show-flow.json");
const terminalList = json("orca-terminal-list-flow.json");
const workerList = json("orca-worker-list-flow.json");
const stopIssue = json("gh-issue-view-flow-stop.json");

function flowIssue(overrides = {}) {
  return {
    number: 7, title: "Fix greeting output", url: "https://example.test/issues/7",
    labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }],
    ...overrides,
  };
}

function flowIssueState(overrides = {}) {
  return {
    number: 7, title: "Fix greeting output", body: "",
    labels: ["flow:fix", "flow:active", "stage:implement"],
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

function mergedPull(number, branch) {
  return { number, state: "MERGED", headBranch: branch };
}

let fakeRepoSequence = 0;

function makeIo({
  worktree = WORKTREE, rebase = false, runShow: shown = runShow, terminals = terminalList, pushError = null,
  issues = [flowIssueState(), ...flowTickets(7, 14, 4)],
  pulls = [mergedPull(9, "flow-7")],
} = {}) {
  const github = fakeGithub({ name: `r${++fakeRepoSequence}`, issues, pulls });
  const calls = [];
  const record = (tool, command, args) => calls.push({ tool, command, args });
  let rebasePath = null;
  let headNameFile = null;
  if (rebase) {
    rebasePath = trackedMkdtempSync(join(tmpdir(), "flow-status-rebase-"));
    headNameFile = join(rebasePath, "head-name");
    writeFileSync(headNameFile, "refs/heads/flow-7\n");
  }
  const gh = async (args, options) => {
    record("gh", args[0], args);
    return github.gh(args, options);
  };
  gh.fetch = github.fetch;
  return {
    rebasePath,
    cleanup: () => {
      if (rebasePath !== null) rmSync(rebasePath, { recursive: true, force: true });
    },
    calls,
    github,
    trackerSetting: { kind: "github", scope: "global" },
    orca: async (command, args) => {
      record("orca", command, args);
      if (command === "orchestration" && args[0] === "run-list") return runList;
      if (command === "orchestration" && args[0] === "run-show") return shown;
      if (command === "terminal" && args[0] === "list") return terminals;
      if (command === "orchestration" && args[0] === "worker-list") {
        return args[2] === "run_7_other"
          ? { workers: workerList.workers.filter((worker) => worker.dispatchId === "ctx_other") }
          : workerList;
      }
      return {};
    },
    gh,
    git: async (args) => {
      record("git", args[0], args);
      if (args[0] === "worktree" && args[1] === "list") {
        if (worktree === null) return "";
        return rebase
          ? `worktree ${worktree}\nHEAD 0000000000000000000000000000000000000000\ndetached\n`
          : `worktree ${worktree}\nbranch refs/heads/flow-7\n`;
      }
      if (args[0] === "-C" && args[2] === "rev-parse") return `${headNameFile}\n`;
      if (args[0] === "branch" && args[1] === "--list") return "flow-7\n";
      if (args[0] === "push" && pushError !== null) throw pushError;
      return "";
    },
  };
}

// #111 的录制回放、TTL、写后作废用例仍按 gh 读命令的旧语义测试，收尾票再迁移。
function makeLegacyIo({
  worktree = WORKTREE, rebase = false, runShow: shown = runShow, terminals = terminalList, pushError = null,
  activeIssues = [flowIssue()], readyIssues = [],
} = {}) {
  const calls = [];
  const record = (tool, command, args) => calls.push({ tool, command, args });
  let rebasePath = null;
  let headNameFile = null;
  if (rebase) {
    rebasePath = trackedMkdtempSync(join(tmpdir(), "flow-status-rebase-"));
    headNameFile = join(rebasePath, "head-name");
    writeFileSync(headNameFile, "refs/heads/flow-7\n");
  }
  return {
    rebasePath,
    cleanup: () => {
      if (rebasePath !== null) rmSync(rebasePath, { recursive: true, force: true });
    },
    calls,
    trackerSetting: { kind: "github", scope: "global" },
    orca: async (command, args) => {
      record("orca", command, args);
      if (command === "orchestration" && args[0] === "run-list") return runList;
      if (command === "orchestration" && args[0] === "run-show") return shown;
      if (command === "terminal" && args[0] === "list") return terminals;
      if (command === "orchestration" && args[0] === "worker-list") {
        return args[2] === "run_7_other"
          ? { workers: workerList.workers.filter((worker) => worker.dispatchId === "ctx_other") }
          : workerList;
      }
      return {};
    },
    gh: async (args) => {
      record("gh", args[0], args);
      if (args[0] === "issue" && args[1] === "list") {
        return JSON.stringify(args[5] === "flow:ready" ? readyIssues : activeIssues);
      }
      if (args[0] === "issue" && args[1] === "view") return JSON.stringify(stopIssue);
      if (args[0] === "api") return JSON.stringify({ completed: 4, total: 14 });
      if (args[0] === "pr" && args[1] === "list") {
        return JSON.stringify([{ number: 9, url: "https://example.test/pull/9", state: "MERGED" }]);
      }
      return "";
    },
    git: async (args) => {
      record("git", args[0], args);
      if (args[0] === "worktree" && args[1] === "list") {
        if (worktree === null) return "";
        return rebase
          ? `worktree ${worktree}\nHEAD 0000000000000000000000000000000000000000\ndetached\n`
          : `worktree ${worktree}\nbranch refs/heads/flow-7\n`;
      }
      if (args[0] === "-C" && args[2] === "rev-parse") return `${headNameFile}\n`;
      if (args[0] === "branch" && args[1] === "--list") return "flow-7\n";
      if (args[0] === "push" && pushError !== null) throw pushError;
      return "";
    },
  };
}

function commandText(call) {
  const args = call.tool === "gh" || call.tool === "git" ? call.args.slice(1) : call.args;
  return `${call.tool} ${call.command ?? ""} ${args.join(" ")}`.replace(/\s+/g, " ").trim();
}

function ghReadCommands(io) {
  return io.calls.filter((call) => call.tool === "gh" && (
    (call.command === "issue" && ["view", "list"].includes(call.args[1]))
    || (call.command === "pr" && ["view", "list"].includes(call.args[1]))
    || call.command === "api"
  ));
}

test("flow status lines cover every user-visible state", () => {
  const flow = { id: 7, kind: "fix", status: "active", stage: "diagnose", title: "Fix greeting output" };
  assert.equal(flowStatusLine(flow, { tickets: { completed: 4, total: 14 }, coordinatorOnline: true }), "#7  fix  Fix greeting output  stage:diagnose  票 4/14  Coordinator 在线");
  assert.equal(flowStatusLine(flow, { tickets: { total: 0 }, coordinatorOnline: false }), "#7  fix  Fix greeting output  stage:diagnose  票 -  已中断 → /flow resume 7");
  assert.equal(flowStatusLine({ ...flow, status: "stopped" }, {}), "#7  fix  Fix greeting output  stage:diagnose  票 -  已停止 → /flow resume 7");
  assert.equal(flowStatusLine({ ...flow, status: "ready", stage: "pr" }, { tickets: { completed: 4, total: 14 }, pr: { state: "OPEN", url: "https://example.test/pull/9", mergeable: "MERGEABLE" } }), "#7  fix  Fix greeting output  stage:pr  票 4/14  已完成 · 只差合并 → /flow merge 7");
  assert.equal(flowStatusLine({ ...flow, status: "ready", stage: "pr" }, { tickets: { completed: 4, total: 14 }, pr: { state: "OPEN", url: "https://example.test/pull/9", mergeable: "CONFLICTING" } }), "#7  fix  Fix greeting output  stage:pr  票 4/14  PR 与 main 冲突 → /flow resume 7");
  assert.equal(flowStatusLine({ ...flow, status: "ready", stage: "pr" }, { tickets: { completed: 4, total: 14 }, pr: { state: "OPEN", url: "https://example.test/pull/9", mergeable: "UNKNOWN" } }), "#7  fix  Fix greeting output  stage:pr  票 4/14  PR 合并状态检查中，稍后再看");
  assert.equal(flowStatusLine({ ...flow, status: "ready", stage: "pr" }, { tickets: { completed: 4, total: 14 }, pr: { state: "MERGED" }, cleanup: { ok: true } }), "#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）");
  assert.equal(flowStatusLine({ ...flow, status: "ready", stage: "pr" }, { tickets: { completed: 4, total: 14 }, pr: { state: "MERGED" }, cleanup: { error: "删除远程分支：protected branch" } }), "#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，清理失败：删除远程分支：protected branch → /flow");
  assert.equal(flowStatusLine({ ...flow, status: "ready", stage: "pr" }, { tickets: { completed: 4, total: 14 }, pr: { state: "CLOSED" } }), "#7  fix  Fix greeting output  stage:pr  票 4/14  PR 已关闭未合并 → /flow resume 7");
  assert.equal(flowStatusLine({ ...flow, status: "ready", stage: "pr" }, { tickets: { completed: 4, total: 14 }, pr: null }), "#7  fix  Fix greeting output  stage:pr  票 4/14  未找到 PR → /flow resume 7");
});

test("flowState reports the internal state behind each line", () => {
  assert.deepEqual(classification({ id: 7, status: "active" }, { coordinatorOnline: true }), { status: "active", description: "Coordinator 在线" });
  assert.deepEqual(classification({ id: 7, status: "stopped" }, {}), { status: "stopped", description: "已停止 → /flow resume 7" });
  assert.deepEqual(flowState({ id: 7, status: "stopped" }, {}).steps, [
    { text: "#7 已停止 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(classification({ id: 7, status: "ready" }, { pr: { state: "OPEN", url: "u", mergeable: "MERGEABLE" } }), { status: "pr_open", description: "已完成 · 只差合并 → /flow merge 7" });
  assert.deepEqual(classification({ id: 7, status: "ready" }, { pr: { state: "OPEN", mergeable: "CONFLICTING" } }), { status: "pr_conflict", description: "PR 与 main 冲突 → /flow resume 7" });
  assert.deepEqual(classification({ id: 7, status: "ready" }, { pr: { state: "OPEN", mergeable: "UNKNOWN" } }), { status: "pr_mergeable_unknown", description: "PR 合并状态检查中，稍后再看" });
  assert.deepEqual(classification({ id: 7, status: "ready" }, { pr: null }), { status: "no_pr", description: "未找到 PR → /flow resume 7" });
});

test("Coordinator is online only for a live terminal handle from this worktree", async () => {
  assert.deepEqual(liveCoordinatorHandles([runShow], terminalList), ["term_coord"]);
  assert.deepEqual(liveCoordinatorHandles([{ run: { coordinator_handle: null } }], terminalList), []);
  assert.deepEqual(liveCoordinatorHandles([runShow], { terminals: [{ handle: "other", verdict: "live" }] }), []);
  assert.deepEqual(liveCoordinatorHandles([runShow], { terminals: [{ handle: "term_coord", verdict: "exited" }] }), []);

  const cases = [
    ["handle null", { runShow: { run: { coordinator_handle: null } }, terminals: terminalList }],
    ["worktree missing", { worktree: null }],
    ["another repository with the same Flow ID", { terminals: { terminals: [{ handle: "other", verdict: "live" }] } }],
  ];
  for (const [name, options] of cases) {
    const io = makeIo(options);
    assert.deepEqual(await statusFlows([flowIssue()], io), ["#7  fix  Fix greeting output  stage:implement  票 4/14  已中断 → /flow resume 7"], name);
  }
  const matching = makeIo();
  assert.deepEqual(await statusFlows([flowIssue()], matching), ["#7  fix  Fix greeting output  stage:implement  票 4/14  Coordinator 在线"]);
});

test("a worktree mid-rebase keeps its live Coordinator online", async () => {
  const io = makeIo({ rebase: true });
  try {
    assert.deepEqual(await statusFlows([flowIssue()], io), ["#7  fix  Fix greeting output  stage:implement  票 4/14  Coordinator 在线"]);
  } finally {
    io.cleanup();
  }
  assert.equal(existsSync(io.rebasePath), false);
});

test("statusFlows derives its descriptions from Next steps", async () => {
  const ready = { number: 7, title: "Fix greeting output", labels: ["flow:fix", "flow:ready", "stage:pr"] };
  const io = makeIo({
    issues: [ready, ...flowTickets(7, 14, 4)],
    pulls: [{
      number: 9, state: "OPEN", headBranch: "flow-7", isDraft: false, mergeable: "MERGEABLE",
      checks: [{ status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.test/failed" }],
    }],
  });
  assert.deepEqual(await statusFlows([ready], io), [
    "#7  fix  Fix greeting output  stage:pr  票 4/14  PR CI 失败：未命名 check → /flow resume 7",
  ]);

  const conflictIo = makeIo({
    issues: [ready, ...flowTickets(7, 14, 4)],
    pulls: [{
      number: 9, state: "OPEN", headBranch: "flow-7", isDraft: false, mergeable: "CONFLICTING",
      checks: [{ status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.test/9" }],
    }],
  });
  assert.deepEqual(await statusFlows([ready], conflictIo), [
    "#7  fix  Fix greeting output  stage:pr  票 4/14  PR 与 main 冲突 → /flow resume 7",
  ]);

  const gateIo = makeIo();
  gateIo.orca = async (command, args) => {
    if (command === "orchestration" && args[0] === "gate-list") {
      return { gates: [{ id: "gate_1", question: "合并前确认" }] };
    }
    return io.orca(command, args);
  };
  assert.deepEqual(await statusFlows([flowIssue()], gateIo), [
    "#7  fix  Fix greeting output  stage:implement  票 4/14  待决 Gate：合并前确认 → 到 Coordinator 标签页回答（/flow switch term_coord）",
  ]);

  const humanIssue = {
    number: 7, title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"],
    comments: [{ body: "<!-- flow:await-human tickets=12 -->" }],
  };
  const humanIo = makeIo({
    issues: [
      humanIssue,
      { number: 12, title: "", parent: 7, state: "OPEN", url: "https://example.test/issues/12" },
      ...flowTickets(7, 13, 4, 100),
    ],
  });
  assert.deepEqual(await statusFlows([humanIssue], humanIo), [
    "#7  feature  Fix greeting output  stage:implement  票 4/14  等人工票 #12，做完关票即可 → https://example.test/issues/12",
  ]);
});

test("statusFlows queries only the requested Flow", async () => {
  const human = {
    number: 7, title: "Fix greeting output", labels: ["flow:feature", "flow:active", "stage:implement"],
    comments: [{ body: "<!-- flow:await-human tickets=12 -->" }],
  };
  const dependency = { number: 8, title: "Second Flow", labels: ["flow:feature", "flow:ready", "stage:pr"] };
  const io = makeIo({
    issues: [
      human,
      { number: 12, title: "人工：#8 合并到 main 后关闭本票", parent: 7, state: "OPEN", url: "https://example.test/issues/12" },
      ...flowTickets(7, 13, 4, 100),
      dependency,
      ...flowTickets(8, 14, 4, 200),
    ],
  });
  assert.deepEqual(await statusFlows([human], io), [
    "#7  feature  Fix greeting output  stage:implement  票 4/14  等人工票 #12：#8 合并到 main 后关闭本票 → https://example.test/issues/12",
  ]);
  assert.deepEqual(ghReadCommands(io), []);
  assert.equal(io.github.requests.some((request) => String(request.path ?? "").includes("flow-8")), false);
});

test("collectStatus reports a conflicting ready Flow as a resume command", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-conflict-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const ready = { number: 7, title: "Fix greeting output", labels: ["flow:fix", "flow:ready", "stage:pr"] };
    const io = makeIo({
      issues: [ready, ...flowTickets(7, 14, 4)],
      pulls: [{
        number: 9, state: "OPEN", headBranch: "flow-7", isDraft: false, mergeable: "CONFLICTING",
        checks: [{ status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.test/9" }],
      }],
    });
    assert.deepEqual(await collectStatus(io), [
      "GitHub 数据 0 秒前",
      "需要你处理：",
      "1. #7 stage:pr 票 4/14 · PR 与 main 冲突 → /flow resume 7",
    ]);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("collectStatus summarizes active Flows without ever calling orchestration check", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-summary-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const io = makeIo();
    assert.deepEqual(await collectStatus(io), ["GitHub 数据 0 秒前", "无需操作", "运行中：#7 stage:implement 票 4/14"]);
    assert.equal(io.calls.filter((call) => call.tool === "orca" && call.command === "orchestration" && call.args.includes("check")).length, 0);
    assert.deepEqual(ghReadCommands(io), []);
    assert.equal(io.github.requests.some((request) => request.kind === "graphql"), true);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：冷却中不调用 gh，返回冷却信息并渲染顶部横幅", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-cooldown-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const until = new Date(2027, 0, 1, 15, 30).getTime();
  try {
    const cooldownDir = join(state, "orca-workflow");
    mkdirSync(cooldownDir, { recursive: true });
    writeFileSync(
      join(cooldownDir, "github-cooldown.json"),
      `${JSON.stringify({ until, level: 0, reason: "GraphQL: API rate limit exceeded" })}\n`,
    );
    const io = makeIo();
    const model = await statusModel({ ...io, cleanup: false });
    assert.deepEqual(model, {
      actions: [],
      running: [],
      unclaimed: { items: [], more: 0, mergeFirst: [], error: null },
      waiting: { items: [], more: 0, error: null },
      completed: [],
      cooldown: { until },
      cache: null,
      throttle: null,
    });
    assert.equal(io.calls.some((call) => call.tool === "gh"), false);
    assert.equal(io.github.requests.length, 0);
    assert.deepEqual(renderStatusText(model), ["GitHub 限流冷却中，15:30 恢复", "无需操作"]);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("renderStatusText 在顶部显示 GitHub 数据年龄", () => {
  const now = new Date(2026, 11, 20, 13, 40, 5).getTime();
  const model = {
    actions: [],
    running: [],
    unclaimed: { items: [], more: 0, mergeFirst: [], error: null },
    waiting: { items: [], more: 0, error: null },
    completed: [],
    cooldown: null,
    cache: { generatedAt: now - 5_000 },
  };

  assert.deepEqual(renderStatusText(model, { now: () => now }), ["GitHub 数据 5 秒前", "无需操作"]);
});

test("statusModel：冷却结束后恢复查询并返回 cooldown 为 null", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-cooldown-recovered-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const markerFile = join(state, "orca-workflow", "github-cooldown.json");
  try {
    mkdirSync(dirname(markerFile), { recursive: true });
    writeFileSync(markerFile, `${JSON.stringify({ until: Date.now() - 1, level: 2, reason: "old" })}\n`);
    const io = makeIo();
    const model = await statusModel({ ...io, cleanup: false });

    assert.equal(model.cooldown, null);
    assert.equal(model.running.length, 1);
    assert.deepEqual(ghReadCommands(io), []);
    assert.equal(io.github.requests.some((request) => request.kind === "graphql"), true);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：冷却中回放最后一份缓存且不再调用 gh", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-cache-cooldown-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const until = 100_000;
  try {
    const io = makeLegacyIo();
    const options = {
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
      now: () => 0,
    };
    await statusModel(options);
    const ghCalls = io.calls.filter((call) => call.tool === "gh").length;
    const cooldownFile = join(state, "orca-workflow", "github-cooldown.json");
    mkdirSync(dirname(cooldownFile), { recursive: true });
    writeFileSync(cooldownFile, `${JSON.stringify({ until, level: 0, reason: "rate limit" })}\n`);

    const model = await statusModel(options);

    assert.equal(io.calls.filter((call) => call.tool === "gh").length, ghCalls);
    assert.deepEqual(model.cooldown, { until });
    assert.deepEqual(model.cache, { generatedAt: 0 });
    assert.equal(model.running.length, 1);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：刷新中行级限流不覆盖上一份完整缓存", async () => {
  const state = trackedMkdtempSync(join(tmpdir(), "flow-status-cache-partial-cooldown-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  let timestamp = 0;
  try {
    const io = makeLegacyIo({ activeIssues: [flowIssue(), flowIssue({ number: 8, title: "Second Flow" })] });
    const options = {
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
      now: () => timestamp,
    };
    await statusModel(options);
    const cacheDirectory = join(state, "orca-workflow", "status-cache");
    const cacheFile = readdirSync(cacheDirectory).find((name) => name.endsWith(".json"));
    const originalCache = readFileSync(join(cacheDirectory, cacheFile), "utf8");
    const originalGh = io.gh;
    timestamp += 61_000;
    const until = timestamp + 60_000;
    options.gh = async (args) => {
      if (args[0] === "api" && String(args[1] ?? "").endsWith("/issues/8")) {
        throw new Error("GraphQL: API rate limit exceeded");
      }
      if (args[0] === "api" && args[1] === "rate_limit") {
        return JSON.stringify({ resources: { graphql: { remaining: 0, reset: Math.floor(until / 1000) } } });
      }
      return originalGh(args);
    };

    const model = await statusModel(options);

    assert.deepEqual(model.cooldown, { until });
    assert.deepEqual(model.cache, { generatedAt: 0 });
    assert.equal(readFileSync(join(cacheDirectory, cacheFile), "utf8"), originalCache);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：TTL 内回放 GitHub 读取，过期后重新查询", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-cache-ttl-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  let timestamp = 0;
  try {
    const io = makeLegacyIo();
    const readRoutes = async () => ({ routes: { watchInterval: "60s" } });
    const call = () => statusModel({
      ...io,
      cleanup: false,
      readRoutes,
      now: () => timestamp,
    });
    const first = await call();
    const listCalls = () => io.calls
      .filter((entry) => entry.tool === "gh" && entry.command === "issue" && entry.args[1] === "list")
      .length;
    const firstListCalls = listCalls();

    timestamp += 59_000;
    const second = await call();
    assert.equal(listCalls(), firstListCalls);
    assert.deepEqual(second.cache, { generatedAt: 0 });

    timestamp += 2_000;
    const third = await call();
    assert.equal(listCalls(), firstListCalls * 2);
    assert.deepEqual(third.cache, { generatedAt: 61_000 });
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：并发刷新只有一个实时查询，另一个读缓存", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-cache-concurrent-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const timestamp = 1_000;
  let releaseFirstRead = () => {};
  try {
    const io = makeLegacyIo();
    const originalGh = io.gh;
    const firstReadStarted = new Promise((resolve) => {
      releaseFirstRead = resolve;
    });
    io.gh = async (args) => {
      const isList = args[0] === "issue" && args[1] === "list";
      if (isList && io.calls.filter((call) => call.tool === "gh" && call.command === "issue").length === 1) {
        await firstReadStarted;
      }
      return originalGh(args);
    };
    const options = {
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
      now: () => timestamp,
      sleep: async () => {
        await new Promise((resolve) => setImmediate(resolve));
      },
    };
    const first = statusModel(options);
    while (io.calls.filter((call) => call.tool === "gh" && call.command === "issue").length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const second = statusModel(options);
    await new Promise((resolve) => setImmediate(resolve));
    releaseFirstRead();
    const [firstModel, secondModel] = await Promise.all([first, second]);

    assert.deepEqual(firstModel.cache, { generatedAt: timestamp });
    assert.deepEqual(secondModel.cache, { generatedAt: timestamp });
    assert.equal(io.calls.filter((call) => call.tool === "gh" && call.command === "issue" && call.args[1] === "list").length, 2);
  } finally {
    releaseFirstRead();
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：超过 120s 的刷新锁视为陈旧并可接管", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-cache-stale-lock-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  let timestamp = 0;
  try {
    const io = makeLegacyIo();
    const commonDir = trackedMkdtempSync(join(tmpdir(), "flow-status-common-"));
    const originalGit = io.git;
    io.git = async (args, options) => {
      if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return `${commonDir}\n`;
      return originalGit(args, options);
    };
    const options = {
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "1s" } }),
      now: () => timestamp,
    };
    await statusModel(options);
    const listCalls = () => io.calls
      .filter((call) => call.tool === "gh" && call.command === "issue" && call.args[1] === "list").length;
    const before = listCalls();
    const cacheDirectory = join(state, "orca-workflow", "status-cache");
    const key = createHash("sha256").update(realpathSync(commonDir)).digest("hex").slice(0, 16);
    assert.equal(existsSync(join(cacheDirectory, `${key}.json`)), true);
    const lock = join(cacheDirectory, `${key}.lock`);
    mkdirSync(lock);
    writeFileSync(join(lock, "token"), "stale-token");
    timestamp = 121_000;
    utimesSync(lock, timestamp / 1000 - 121, timestamp / 1000 - 121);

    const model = await statusModel(options);

    assert.equal(listCalls(), before * 2);
    assert.deepEqual(model.cache, { generatedAt: timestamp });
    assert.equal(existsSync(lock), false);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：无缓存且锁被持有时最多等 30s 后直查且不写盘", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-cache-wait-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  let timestamp = 0;
  try {
    const io = makeLegacyIo();
    const commonDir = trackedMkdtempSync(join(tmpdir(), "flow-status-common-"));
    const originalGit = io.git;
    io.git = async (args, options) => {
      if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return `${commonDir}\n`;
      return originalGit(args, options);
    };
    const cacheDirectory = join(state, "orca-workflow", "status-cache");
    mkdirSync(cacheDirectory, { recursive: true });
    const key = createHash("sha256").update(realpathSync(commonDir)).digest("hex").slice(0, 16);
    const lock = join(cacheDirectory, `${key}.lock`);
    mkdirSync(lock);
    writeFileSync(join(lock, "token"), "held-token");

    const model = await statusModel({
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
      now: () => timestamp,
      sleep: async (ms) => {
        timestamp += ms;
      },
    });

    assert.equal(
      io.calls.filter((call) => call.tool === "gh" && call.command === "issue" && call.args[1] === "list").length,
      2,
    );
    assert.deepEqual(model.cache, { generatedAt: 30_000 });
    assert.equal(readdirSync(cacheDirectory).some((name) => name.endsWith(".json")), false);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：同一仓库的不同 worktree 共用状态缓存", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-cache-worktrees-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const io = makeLegacyIo();
    const commonDir = trackedMkdtempSync(join(tmpdir(), "flow-status-common-"));
    const worktreeA = trackedMkdtempSync(join(tmpdir(), "flow-status-worktree-a-"));
    const worktreeB = trackedMkdtempSync(join(tmpdir(), "flow-status-worktree-b-"));
    const originalGit = io.git;
    io.git = async (args, options) => {
      if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return `${commonDir}\n`;
      return originalGit(args, options);
    };
    const options = (cwd) => ({
      ...io,
      cwd,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
      now: () => 0,
    });

    const first = await statusModel(options(worktreeA));
    const second = await statusModel(options(worktreeB));

    const key = createHash("sha256").update(realpathSync(commonDir)).digest("hex").slice(0, 16);
    assert.deepEqual(first.cache, { generatedAt: 0 });
    assert.deepEqual(second.cache, { generatedAt: 0 });
    assert.deepEqual(readdirSync(join(state, "orca-workflow", "status-cache")), [`${key}.json`]);
    assert.equal(
      io.calls.filter((call) => call.tool === "gh" && call.command === "issue" && call.args[1] === "list").length,
      2,
    );
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：并发读取撞上限流时只探测一次 rate_limit", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-rate-limit-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const until = new Date(2027, 0, 1, 16, 0).getTime();
  const calls = [];
  try {
    const gh = async (args) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "rate_limit") {
        return JSON.stringify({ resources: { graphql: { remaining: 0, reset: Math.floor(until / 1000) } } });
      }
      throw new Error("GraphQL: API rate limit exceeded");
    };
    const model = await statusModel({ gh, orca: async () => ({}), git: async () => "", trackerSetting: { kind: "github", scope: "global" }, cleanup: false });

    assert.deepEqual(model.cooldown, { until });
    assert.equal(calls.filter((args) => args[0] === "api" && args[1] === "rate_limit").length, 1);
    assert.equal(calls.length > 1, true);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("collectStatus marks a fresh global queue in the running line", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-queue-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await markQueued(7, WORKTREE);
    let usageCalls = 0;
    const lines = await collectStatus({
      ...makeIo(),
      globalUsage: async () => {
        usageCalls += 1;
        return { running: 1, limit: 1, full: true };
      },
    });

    assert.deepEqual(lines, ["GitHub 数据 0 秒前", "无需操作", "运行中：#7 stage:implement 票 4/14 · 全局排队中（Worker 1/1）"]);
    assert.equal(usageCalls, 1);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("collectStatus ignores a stale queue marker without counting workers", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-stale-queue-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await markQueued(7, WORKTREE, { now: () => Date.now() - 61_000 });
    let usageCalls = 0;
    const lines = await collectStatus({
      ...makeIo(),
      globalUsage: async () => {
        usageCalls += 1;
        return { running: 1, limit: 1, full: true };
      },
    });

    assert.deepEqual(lines, ["GitHub 数据 0 秒前", "无需操作", "运行中：#7 stage:implement 票 4/14"]);
    assert.equal(usageCalls, 0);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("collectStatus counts global workers once for every queued Flow", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-queue-two-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await markQueued(7, "/repo-a/flow-7");
    await markQueued(8, "/repo-b/flow-8");
    let usageCalls = 0;
    const io = makeIo({
      issues: [
        flowIssueState(),
        ...flowTickets(7, 14, 4),
        flowIssueState({ number: 8, title: "Second Flow" }),
        ...flowTickets(8, 14, 4, 200),
      ],
    });
    io.git = async (args) => {
      io.calls.push({ tool: "git", command: args[0], args });
      if (args[0] === "worktree" && args[1] === "list") {
        return "worktree /repo-a/flow-7\nbranch refs/heads/flow-7\n" +
          "worktree /repo-b/flow-8\nbranch refs/heads/flow-8\n";
      }
      if (args[0] === "branch" && args[1] === "--list") return "flow-7\nflow-8\n";
      return "";
    };

    const lines = await collectStatus({
      ...io,
      globalUsage: async () => {
        usageCalls += 1;
        return { running: 1, limit: 1, full: true };
      },
    });

    assert.equal(usageCalls, 1);
    assert.equal(lines.filter((line) => line.includes("全局排队中（Worker 1/1）")).length, 1);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("collectStatus distinguishes same Flow IDs by worktree path", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-queue-path-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await markQueued(7, "/repo-a/flow-7");
    const usage = async () => ({ running: 1, limit: 1, full: true });
    const queued = await collectStatus({ ...makeIo({ worktree: "/repo-a/flow-7" }), globalUsage: usage });
    const other = await collectStatus({ ...makeIo({ worktree: "/repo-b/flow-7" }), globalUsage: usage });

    assert.deepEqual(queued, ["GitHub 数据 0 秒前", "无需操作", "运行中：#7 stage:implement 票 4/14 · 全局排队中（Worker 1/1）"]);
    assert.deepEqual(other, ["GitHub 数据 0 秒前", "无需操作", "运行中：#7 stage:implement 票 4/14"]);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("collectStatus hides the queue and skips worker-list when no limit is set", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-queue-unlimited-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await markQueued(7, WORKTREE);
    const io = makeIo();
    const lines = await collectStatus({
      ...io,
      globalUsage: async () => globalWorkerUsage({
        orca: io.orca,
        readRoutes: async () => ({ routes: parseRoutes(ROUTE_TABLE_TEXT) }),
      }),
    });

    assert.deepEqual(lines, ["GitHub 数据 0 秒前", "无需操作", "运行中：#7 stage:implement 票 4/14"]);
    assert.equal(io.calls.some((call) => call.tool === "orca" && call.command === "orchestration" && call.args[0] === "worker-list" && call.args.includes("--terminal-state")), false);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("merged Flow cleanup calls the steps in order and reports success", async () => {
  const issue = { number: 7, title: "Fix greeting output", labels: ["flow:fix", "flow:ready", "stage:pr"] };
  const io = makeIo({ issues: [issue, ...flowTickets(7, 14, 4)] });
  assert.deepEqual(await statusFlows([issue], io), ["#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）"]);
  assert.deepEqual(io.calls
    .filter((call) => call.tool !== "gh" || ["edit", "close"].includes(call.args[1]))
    .map(commandText), [
    "git worktree list --porcelain",
    "orca worktree rm --worktree path:/worktrees/flow-7 --json",
    "git branch --list flow-7 --format=%(refname:short)",
    "git branch -D flow-7",
    "git push origin --delete flow-7",
    "gh issue edit 7 --add-label flow:done --remove-label flow:ready",
    "gh issue close 7",
  ]);
  assert.equal(io.github.requests.some((request) =>
    request.kind === "rest" && request.status === 200 && /\/pulls\?/.test(String(request.path))
    && String(request.path).includes("flow-7") && String(request.path).includes("state=all")), true);
  assert.deepEqual(ghReadCommands(io), []);
});

test("statusModel 命中缓存时 cleanup 仍照常实时执行", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-cache-cleanup-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const io = makeLegacyIo({
      activeIssues: [],
      readyIssues: [flowIssue({ labels: [{ name: "flow:fix" }, { name: "flow:ready" }, { name: "stage:pr" }] })],
    });
    const options = {
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
      now: () => 0,
    };
    await statusModel(options);
    const listCalls = io.calls
      .filter((call) => call.tool === "gh" && call.command === "issue" && call.args[1] === "list").length;

    const model = await statusModel({ ...options, cleanup: true });

    assert.equal(io.calls
      .filter((call) => call.tool === "gh" && call.command === "issue" && call.args[1] === "list").length, listCalls);
    assert.deepEqual(model.completed, ["#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）"]);
    assert.equal(io.calls.some((call) => call.tool === "orca" && call.args[0] === "rm"), true);
    assert.equal(io.calls.some((call) => call.tool === "git" && call.args[1] === "-D"), true);
    assert.equal(io.calls.some((call) => call.tool === "gh" && call.command === "issue" && call.args[1] === "edit"), true);
    assert.equal(io.calls.some((call) => call.tool === "gh" && call.command === "issue" && call.args[1] === "close"), true);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("GitHub tracker 写操作成功后作废状态缓存", async () => {
  const state = await trackedMkdtempSync(join(tmpdir(), "flow-status-cache-invalidate-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const io = makeLegacyIo();
    const originalGit = io.git;
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim();
    io.git = async (args, options) => {
      if (args[0] === "rev-parse" && args[1] === "--git-common-dir") return `${commonDir}\n`;
      return originalGit(args, options);
    };
    const options = {
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
      now: () => 0,
    };
    await statusModel(options);
    const cacheDirectory = join(state, "orca-workflow", "status-cache");
    assert.equal(readdirSync(cacheDirectory).some((name) => name.endsWith(".json")), true);
    const listCalls = io.calls
      .filter((call) => call.tool === "gh" && call.command === "issue" && call.args[1] === "list").length;

    await runIssueCommand(["close", "7"], { gh: io.gh });

    assert.equal(readdirSync(cacheDirectory).some((name) => name.endsWith(".json")), false);
    await statusModel(options);
    assert.equal(io.calls
      .filter((call) => call.tool === "gh" && call.command === "issue" && call.args[1] === "list").length, listCalls * 2);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("cleanup stops at a failed step and does not change labels or close the issue", async () => {
  const error = new Error("protected branch\nsecond line");
  const issue = { number: 7, title: "Fix greeting output", labels: ["flow:fix", "flow:ready", "stage:pr"] };
  const io = makeIo({ pushError: error, issues: [issue, ...flowTickets(7, 14, 4)] });
  assert.deepEqual(await statusFlows([issue], io), ["#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，清理失败：删除远程分支：protected branch → /flow"]);
  assert.equal(io.calls.some((call) => call.tool === "gh" && call.command === "issue" && (call.args[1] === "edit" || call.args[1] === "close")), false);
  assert.equal(io.calls.at(-1).tool, "git");
});

test("workersToStop keeps only unfinished Workers in this Flow worktree", () => {
  assert.deepEqual(workersToStop(workerList, WORKTREE).map((worker) => worker.dispatchId), ["ctx_match"]);
  assert.deepEqual(workersToStop(workerList, null), []);
});

test("stop stops matching Workers, closes the Coordinator, and changes only Flow status labels", async () => {
  const io = makeIo();
  const lines = await stopFlows(7, io);
  assert.deepEqual(lines, ["Flow #7 已停止：停了 1 个 Worker，已关闭 Coordinator，worktree /worktrees/flow-7 仍保留"]);
  assert.deepEqual(io.calls.filter((call) => call.tool === "orca" && call.args[0] === "worker-stop").map(commandText), ["orca orchestration worker-stop --dispatch ctx_match --json"]);
  assert.deepEqual(io.calls.filter((call) => call.tool === "orca" && call.command === "terminal" && call.args[0] === "close").map(commandText), ["orca terminal close --terminal term_coord --tab --json"]);
  assert.deepEqual(io.calls.filter((call) => call.tool === "gh" && call.args[1] === "edit").map(commandText), ["gh issue edit 7 --add-label flow:stopped --remove-label flow:active"]);
  assert.equal(io.calls.some((call) => ["rm", "branch", "push"].includes(call.command)), false);
});

test("stop rejects stopped, done, and non-Flow issues", async () => {
  const cases = [
    [["flow:fix", "flow:stopped"], /不能 stop/],
    [["flow:fix", "flow:done"], /不能 stop/],
    [["bug"], /不是 Flow issue/],
  ];
  for (const [labels, pattern] of cases) {
    const io = makeIo({ issues: [flowIssueState({ labels })] });
    await assert.rejects(() => stopFlows(7, io), pattern);
    assert.equal(io.calls.some((call) => call.tool === "gh" && call.args[1] === "edit"), false);
  }
});

test("stop without an ID handles zero, one, and many active Flows", async () => {
  const empty = makeIo({ issues: [] });
  assert.deepEqual(await stopFlows(null, empty), ["没有进行中的 Flow"]);

  const one = makeIo();
  assert.equal((await stopFlows(null, one))[0].startsWith("Flow #7 已停止：停了 1 个 Worker，已关闭 Coordinator"), true);

  const many = makeIo({ issues: [flowIssueState(), flowIssueState({ number: 8, title: "Second Flow" })] });
  const originalManyOrca = many.orca;
  many.orca = async (command, args) => {
    many.calls.push({ tool: "orca", command, args });
    if (command === "orchestration" && args[0] === "gate-list") return { gates: [{ id: "gate_1", question: "合并前确认" }] };
    return originalManyOrca(command, args);
  };
  const lines = await stopFlows(null, many);
  assert.deepEqual(lines, [
    "#7  fix  Fix greeting output  stage:implement  票 -  待决 Gate：合并前确认 → 到 Coordinator 标签页回答（/flow switch term_coord）",
    "#8  fix  Second Flow  stage:implement  票 -  已中断 → /flow resume 8",
    "有多个进行中的 Flow，请用 /flow stop <ID> 指定",
  ]);
  assert.equal(lines.at(-1), "有多个进行中的 Flow，请用 /flow stop <ID> 指定");
  assert.equal(many.calls.some((call) => (call.tool === "orca" && call.args[0] === "worker-stop") || (call.tool === "gh" && call.args[1] === "edit")), false);
});
