import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync,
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
  runStatusCommand,
  statusFlows,
  statusModel,
  stopFlows,
  workersToStop,
} from "../skills/flow/flowctl.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

const testState = trackedMkdtempSync(join(tmpdir(), "flow-status-state-"));
process.env.XDG_STATE_HOME = testState;
process.env.FLOW_TEMP_ROOT = join(testState, "flow-temp");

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
      if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${github.state.origin}\n`;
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
    assert.deepEqual(await collectStatus(io), ["无需操作", "运行中：#7 stage:implement 票 4/14"]);
    assert.equal(io.calls.filter((call) => call.tool === "orca" && call.command === "orchestration" && call.args.includes("check")).length, 0);
    assert.deepEqual(ghReadCommands(io), []);
    assert.equal(io.github.requests.some((request) => request.kind === "graphql"), true);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：冷却中没有快照时返回冷却信息并渲染顶部横幅", async () => {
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
    const { updates, ...modelWithoutUpdates } = model;
    assert.deepEqual(Object.keys(updates), ["workflow", "plugin"]);
    assert.deepEqual(modelWithoutUpdates, {
      actions: [],
      running: [],
      unclaimed: { items: [], more: 0, mergeFirst: [], error: null },
      waiting: { items: [], more: 0, error: null },
      completed: [],
      cooldown: { until },
      cache: null,
      throttle: null,
    });
    assert.deepEqual(ghReadCommands(io), []);
    assert.equal(io.github.requests.length, 0);
    assert.deepEqual(renderStatusText(model), ["GitHub 限流冷却中，15:30 恢复", "无需操作"]);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("status --json 输出 statusModel 加版本号", async () => {
  const io = makeIo();
  const model = await statusModel({ ...io, cleanup: false, cwd: process.cwd() });
  const statusOptions = [];
  const stdout = [];
  const stderr = [];
  const exitCodes = [];

  await runStatusCommand(["--json"], {
    ...io,
    status: async (options) => {
      statusOptions.push(options);
      return model;
    },
    version: async () => "orca-workflow test",
    print: (line) => stdout.push(line),
    printError: (line) => stderr.push(line),
    setExitCode: (code) => exitCodes.push(code),
  });

  assert.deepEqual(statusOptions, [{ ...io, cleanup: false, cwd: process.cwd() }]);
  assert.deepEqual(stdout, [JSON.stringify({ ...model, flowctlVersion: "orca-workflow test" }, null, 2)]);
  assert.deepEqual(stderr, []);
  assert.deepEqual(exitCodes, []);
  const payload = JSON.parse(stdout[0]);
  assert.equal(typeof payload.flowctlVersion, "string");
  assert.deepEqual(payload, { ...model, flowctlVersion: "orca-workflow test" });
});

test("status --json 出错时只写 stderr 且退出码非 0", async () => {
  const error = new Error("GitHub 限流冷却中，至 19:08 恢复");
  error.code = "github_cooldown";
  const stdout = [];
  const stderr = [];
  const exitCodes = [];

  await runStatusCommand(["--json"], {
    status: async () => {
      throw error;
    },
    version: async () => "orca-workflow test",
    print: (line) => stdout.push(line),
    printError: (line) => stderr.push(line),
    setExitCode: (code) => exitCodes.push(code),
  });

  assert.deepEqual(stdout, []);
  assert.deepEqual(stderr, [error.message]);
  assert.deepEqual(exitCodes, [75]);
});

test("status 不带 --json 时保持文本输出", async () => {
  const io = makeIo();
  const stdout = [];
  await runStatusCommand([], { ...io, print: (line) => stdout.push(line) });
  assert.deepEqual(stdout, await collectStatus(io));
});

test("renderStatusText 冷却中在横幅下显示 GitHub 数据年龄", () => {
  const now = new Date(2026, 11, 20, 13, 40, 5).getTime();
  const model = {
    actions: [],
    running: [],
    unclaimed: { items: [], more: 0, mergeFirst: [], error: null },
    waiting: { items: [], more: 0, error: null },
    completed: [],
    cooldown: { until: now + 60_000 },
    cache: { generatedAt: now - 5_000 },
  };

  assert.deepEqual(renderStatusText(model, { now: () => now }), [
    "GitHub 限流冷却中，13:41 恢复",
    "GitHub 数据 5 秒前",
    "无需操作",
  ]);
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

test("statusModel：冷却中用仓库快照展示并显示数据年龄", async () => {
  const state = trackedMkdtempSync(join(tmpdir(), "flow-status-cache-cooldown-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const until = Date.now() + 60_000;
  try {
    const io = makeIo();
    io.github.state.defaultRepo = `example/${io.github.state.name}`;
    const options = {
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
    };
    const first = await statusModel(options);
    const networkRequests = io.github.requests.length;
    const cacheDirectory = join(state, "orca-workflow", "status-cache");
    const cooldownFile = join(state, "orca-workflow", "github-cooldown.json");
    mkdirSync(dirname(cooldownFile), { recursive: true });
    writeFileSync(cooldownFile, `${JSON.stringify({ until, level: 0, reason: "rate limit" })}\n`);

    const model = await statusModel(options);

    assert.equal(io.github.requests.length, networkRequests);
    assert.deepEqual(model.cooldown, { until });
    assert.equal(typeof model.cache.generatedAt, "number");
    assert.equal(model.running.length, first.running.length);
    assert.ok(model.running.length > 0);
    const lines = renderStatusText(model, { now: () => model.cache.generatedAt + 5_000 });
    assert.match(lines[0], /GitHub 限流冷却中，\d{2}:\d{2} 恢复/);
    assert.equal(lines[1], "GitHub 数据 5 秒前");
    assert.equal(
      readdirSync(cacheDirectory).some((name) => /^[0-9a-f]{16}\.json$/.test(name)),
      false,
    );
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：每次读取都先做变化检测，不用 TTL 回放", async () => {
  const state = trackedMkdtempSync(join(tmpdir(), "flow-status-cache-ttl-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const io = makeIo();
    const options = {
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
    };
    const first = await statusModel(options);
    const requests = io.github.requests.length;

    const second = await statusModel(options);

    assert.ok(io.github.requests.length > requests);
    assert.ok(io.github.requests.slice(requests).some((request) => request.status === 304));
    assert.equal(io.github.requests.slice(requests).some((request) => request.kind === "graphql"), false);
    assert.deepEqual(second.running, first.running);
    assert.deepEqual(second.cache, null);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：刷新中进入冷却时用上一份快照展示", async () => {
  const state = trackedMkdtempSync(join(tmpdir(), "flow-status-cache-partial-cooldown-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const reset = Math.floor((Date.now() + 3_600_000) / 1000);
  try {
    const io = makeIo();
    const options = {
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
    };
    const first = await statusModel(options);
    const snapshotDirectory = join(state, "orca-workflow", "status-cache");
    const snapshotFile = readdirSync(snapshotDirectory).find((name) => name.startsWith("github.com__"));
    const originalSnapshot = readFileSync(join(snapshotDirectory, snapshotFile), "utf8");
    io.github.state.touch(7);
    io.github.state.rateLimit.graphql = { limit: 5000, remaining: 0, reset };

    const model = await statusModel(options);

    assert.deepEqual(model.cooldown, { until: reset * 1000 });
    assert.equal(model.running.length, first.running.length);
    assert.equal(model.cache.generatedAt, JSON.parse(originalSnapshot).generatedAt);
    assert.equal(readFileSync(join(snapshotDirectory, snapshotFile), "utf8"), originalSnapshot);

    const cooldown = readFileSync(join(state, "orca-workflow", "github-cooldown.json"), "utf8");
    assert.equal(JSON.parse(cooldown).until, reset * 1000);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("statusModel：写后下一轮精确重读该 issue", async () => {
  const state = trackedMkdtempSync(join(tmpdir(), "flow-status-cache-invalidate-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const io = makeIo();
    const options = {
      ...io,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
    };
    await statusModel(options);

    await runIssueCommand(["close", "7"], { gh: io.gh });
    io.github.requests.length = 0;

    const model = await statusModel(options);

    assert.deepEqual(model.running, []);
    const requests = io.github.requests.filter((request) => request.kind === "graphql");
    assert.equal(requests.length, 1);
    assert.deepEqual(
      Object.entries(requests[0].variables).filter(([key]) => key.startsWith("number")),
      [["number0", 7]],
    );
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

    assert.deepEqual(lines, ["无需操作", "运行中：#7 stage:implement 票 4/14 · 全局排队中（Worker 1/1）"]);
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

    assert.deepEqual(lines, ["无需操作", "运行中：#7 stage:implement 票 4/14"]);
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
      if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${io.github.state.origin}\n`;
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

    assert.deepEqual(queued, ["无需操作", "运行中：#7 stage:implement 票 4/14 · 全局排队中（Worker 1/1）"]);
    assert.deepEqual(other, ["无需操作", "运行中：#7 stage:implement 票 4/14"]);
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

    assert.deepEqual(lines, ["无需操作", "运行中：#7 stage:implement 票 4/14"]);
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
    "git remote get-url origin",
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
