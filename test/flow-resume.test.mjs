import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { trackedMkdtempSync } from "./helpers/tempdir.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  decideNext,
  parseRoutes,
  resumeFlow,
  resumePlan,
} from "../skills/flow/flowctl.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

function json(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
}

const WORKTREE = "/worktrees/flow-7";
const routes = parseRoutes(ROUTE_TABLE_TEXT);
const runList = json("orca-run-list-flow.json");
const runShow = json("orca-run-show-flow.json");
const workerList = json("orca-worker-list-flow.json");
const testState = trackedMkdtempSync(join(tmpdir(), "flow-resume-state-"));
process.env.XDG_STATE_HOME = testState;
let fakeRepoSequence = 0;

function flow(overrides = {}) {
  return {
    id: 7, kind: "fix", status: "stopped", stage: "implement", diagnosis: false,
    title: "Fix greeting output", url: "https://example.test/issues/7", ...overrides,
  };
}

function planInput(overrides = {}) {
  return {
    flow: flow(), pr: null, coordinatorHandles: [], worktree: WORKTREE, branch: "local",
    supportsPullRequests: true, ...overrides,
  };
}

test("resumePlan：stopped → active 并去掉 flow:stopped", () => {
  assert.deepEqual(resumePlan(planInput()), {
    labels: { add: ["flow:active"], remove: ["flow:stopped"] }, worktree: "keep",
  });
});

test("resumePlan：active 且已中断 → 幂等加 flow:active", () => {
  assert.deepEqual(resumePlan(planInput({ flow: flow({ status: "active" }) })), {
    labels: { add: ["flow:active"], remove: [] }, worktree: "keep",
  });
});

test("resumePlan：ready 且 PR 已关闭 → 去掉 flow:ready", () => {
  assert.deepEqual(resumePlan(planInput({
    flow: flow({ status: "ready", stage: "pr" }),
    pr: { url: "https://example.test/pull/9", state: "closed" },
  })), {
    labels: { add: ["flow:active"], remove: ["flow:ready"] }, worktree: "keep",
  });
});

test("resumePlan：ready 且 PR 待合并或已合并 → 拒绝恢复", () => {
  for (const [state, mergeable] of [["OPEN", "MERGEABLE"], ["MERGED", "MERGEABLE"]]) {
    const plan = resumePlan(planInput({
      flow: flow({ status: "ready", stage: "pr" }),
      pr: { url: "https://example.test/pull/9", state, mergeable },
    }));
    assert.equal(plan.refuse, "Flow #7 PR 待合并/已合并，不需要恢复：https://example.test/pull/9");
  }
});

test("resumePlan：本地 ready 可合并或已合并 → 拒绝恢复并指向本地合并", () => {
  for (const [state, mergeable] of [["OPEN", "MERGEABLE"], ["MERGED", "MERGEABLE"]]) {
    const plan = resumePlan(planInput({
      flow: flow({ status: "ready", stage: "pr" }),
      pr: { url: "/flow issue show 7", state, mergeable, local: true },
      supportsPullRequests: false,
    }));
    assert.equal(plan.refuse, "Flow #7 已可合并/已合并，不需要恢复；下一步：/flow merge 7");
  }
});

test("resumePlan：ready 且 PR OPEN 冲突 → 去掉 flow:ready 恢复", () => {
  assert.deepEqual(resumePlan(planInput({
    flow: flow({ status: "ready", stage: "pr" }),
    pr: { url: "https://example.test/pull/9", state: "OPEN", mergeable: "CONFLICTING" },
  })), {
    labels: { add: ["flow:active"], remove: ["flow:ready"] }, worktree: "keep",
  });
});

test("resumePlan：本地 ready 在 stage:pr 再次冲突 → 保留 stage:pr", () => {
  assert.deepEqual(resumePlan(planInput({
    flow: flow({ status: "ready", stage: "pr" }),
    pr: { state: "OPEN", mergeable: "CONFLICTING", local: true },
    supportsPullRequests: false,
  })), {
    labels: { add: ["flow:active"], remove: ["flow:ready"] }, worktree: "keep",
  });
});

test("resumePlan：ready 且 PR mergeable 缺失或为空 → 等合并状态检查完", () => {
  for (const mergeable of [undefined, ""]) {
    const plan = resumePlan(planInput({
      flow: flow({ status: "ready", stage: "pr" }),
      pr: { url: "https://example.test/pull/9", state: "OPEN", mergeable },
    }));
    assert.equal(plan.refuse, "Flow #7 PR 合并状态检查中，稍后再试");
  }
});

test("resumePlan：mergeable 归一大小写，小写 conflicting 也按冲突恢复", () => {
  assert.deepEqual(resumePlan(planInput({
    flow: flow({ status: "ready", stage: "pr" }),
    pr: { url: "https://example.test/pull/9", state: "OPEN", mergeable: "conflicting" },
  })), {
    labels: { add: ["flow:active"], remove: ["flow:ready"] }, worktree: "keep",
  });
});

test("resumePlan：ready 且 PR 合并状态检查中 → 稍后再试", () => {
  assert.deepEqual(resumePlan(planInput({
    flow: flow({ status: "ready", stage: "pr" }),
    pr: { url: "https://example.test/pull/9", state: "OPEN", mergeable: "UNKNOWN" },
  })), { refuse: "Flow #7 PR 合并状态检查中，稍后再试" });
});

test("resumePlan：ready 但未找到 PR → 拒绝恢复", () => {
  assert.deepEqual(resumePlan(planInput({ flow: flow({ status: "ready", stage: "pr" }) })), {
    refuse: "Flow #7 未找到 PR，不能恢复",
  });
});

test("resumePlan：done 和非 Flow issue → 拒绝恢复", () => {
  assert.deepEqual(resumePlan(planInput({ flow: flow({ status: "done" }) })), {
    refuse: "Flow #7 已完成，不能恢复",
  });
  assert.deepEqual(resumePlan(planInput({ flow: flow({ kind: null }) })), {
    refuse: "Flow #7 不是 Flow issue",
  });
});

test("resumePlan：Coordinator 在线 → 拒绝起第二个 Coordinator", () => {
  assert.deepEqual(resumePlan(planInput({ coordinatorHandles: ["term_coord"] })), {
    refuse: "Flow #7 Coordinator 仍在线（handle term_coord），不能同时起第二个",
  });
});

test("resumePlan：worktree 和分支位置决定恢复起点", () => {
  assert.equal(resumePlan(planInput({ worktree: WORKTREE })).worktree, "keep");
  assert.equal(resumePlan(planInput({ worktree: null, branch: "local" })).worktree, "branch");
  assert.equal(resumePlan(planInput({ worktree: null, branch: "remote" })).worktree, "remote");
  assert.deepEqual(resumePlan(planInput({ worktree: null, branch: null })), {
    labels: { add: ["flow:active"], remove: ["flow:stopped"] }, worktree: "main",
    warning: "flow-7 分支已不存在，从 main 重建；之前的提交不在新分支上",
  });
});

function snapshot({ flow: flowOverride, ...overrides } = {}) {
  return {
    flow: flow({ status: "active", ...flowOverride }), tickets: [], reviews: [], commits: 0,
    pr: null, lastEvent: null, routes, run: { id: "run_new" }, tasks: [], ...overrides,
  };
}

function task(stage, status, result = null) {
  return { id: `task_${stage}_${status}`, stage, attempt: 1, status, result };
}

test("resume 到 stage:diagnose：新 Coordinator 先绑定新 Run", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "diagnose" }, run: null })), { type: "bind_run" });
});

test("resume 到 stage:diagnose：诊断标记推进到 implement", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "diagnose", diagnosis: true } })), {
    type: "set_stage", stage: "implement",
  });
});

test("resume 到 stage:diagnose：没有诊断标记时重新派发", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "diagnose" } })), {
    type: "dispatch", stage: "diagnose", attempt: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("resume 到 stage:implement：新 Run 没有任务时重新派发", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "implement" } })), {
    type: "dispatch", stage: "implement", attempt: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("resume 到 stage:review：round=1 findings=2 派发修复", () => {
  assert.deepEqual(decideNext(snapshot({
    flow: { stage: "review" }, reviews: [{ round: 1, findings: 2, tradeoff: false }],
  })), {
    type: "dispatch", stage: "implement", attempt: 1, findingsRound: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("resume 到 stage:review：没有标记时重新派发", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "review" } })), {
    type: "dispatch", stage: "review", attempt: 1, round: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("resume 到 stage:pr：PR 已关闭时重新派发 PR Worker", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" }, pr: { state: "CLOSED" } })), {
    type: "dispatch", stage: "pr", attempt: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("resume 到 stage:pr：PR OPEN 且可合并时 finish", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" }, pr: { state: "OPEN", mergeable: "MERGEABLE" } })), { type: "finish" });
});

test("resume 到 stage:pr：PR OPEN 冲突时派 rebase Worker", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" }, pr: { state: "OPEN", mergeable: "CONFLICTING" } })), {
    type: "dispatch", stage: "pr", rebase: true, attempt: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

test("resume 到 stage:pr：PR 合并状态检查中时等待", () => {
  assert.deepEqual(decideNext(snapshot({ flow: { stage: "pr" }, pr: { state: "OPEN", mergeable: "UNKNOWN" } })), { type: "wait" });
});

test("resume 快照：旧 Run 的任务不出现在新 Run 任务里", () => {
  const oldRunTask = task("implement", "active");
  const newSnapshot = snapshot({ flow: { stage: "implement" }, tasks: [] });
  assert.equal(newSnapshot.tasks.includes(oldRunTask), false);
  assert.deepEqual(decideNext(newSnapshot), {
    type: "dispatch", stage: "implement", attempt: 1,
    route: { agent: "claude", model: "opus", effort: "high" },
  });
});

function makeIo({
  worktree = WORKTREE, rebase = false, issue = {
    number: 7, title: "Fix greeting output", url: "https://example.test/issues/7", body: "",
    labels: [{ name: "flow:fix" }, { name: "flow:stopped" }, { name: "stage:implement" }], comments: [],
  }, local = true, remote = false, coordinatorLive = false, pr = null,
  baseBranch = "main",
} = {}) {
  const calls = [];
  const record = (tool, command, args) => calls.push({ tool, command, args });
  let created = false;
  let rebasePath = null;
  let headNameFile = null;
  if (rebase) {
    rebasePath = trackedMkdtempSync(join(tmpdir(), "flow-resume-rebase-"));
    headNameFile = join(rebasePath, "head-name");
    writeFileSync(headNameFile, "refs/heads/flow-7\n");
  }
  const offlineTerminals = { terminals: [{ ...json("orca-terminal-list-flow.json").terminals[0], verdict: "exited" }] };
  const github = fakeGithub({
    owner: "example",
    name: `test${++fakeRepoSequence}`,
    issues: [{ ...issue, labels: issue.labels.map((label) => label.name) }],
    pulls: pr === null ? [] : [{ ...pr, labels: [], headBranch: "flow-7" }],
  });
  const gh = async (args, options = {}) => {
    if (args[0] !== "auth" && args[0] !== "repo") record("gh", args[0], args);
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
    preflight: async () => {
      record("preflight", "preflight", []);
      return { routes, root: "/repo", text: ROUTE_TABLE_TEXT };
    },
    launch: async (...args) => record("launch", "launch", args),
    orca: async (command, args) => {
      record("orca", command, args);
      if (command === "orchestration" && args[0] === "run-list") return runList;
      if (command === "orchestration" && args[0] === "run-show") return runShow;
      if (command === "terminal" && args[0] === "list") return coordinatorLive ? json("orca-terminal-list-flow.json") : offlineTerminals;
      if (command === "orchestration" && args[0] === "worker-list") {
        return args[2] === "run_7_other"
          ? { workers: workerList.workers.filter((worker) => worker.dispatchId === "ctx_other") }
          : workerList;
      }
      if (command === "worktree" && args[0] === "create") created = true;
      return {};
    },
    gh,
    git: async (args) => {
      record("git", args[0], args);
      if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${github.state.origin}\n`;
      if (args[0] === "worktree" && args[1] === "list") {
        if (rebase) return `worktree ${WORKTREE}\nHEAD 0000000000000000000000000000000000000000\ndetached\n`;
        return worktree !== null || created ? `worktree ${WORKTREE}\nbranch refs/heads/flow-7\n` : "";
      }
      if (args[0] === "-C" && args[2] === "rev-parse") return `${headNameFile}\n`;
      if (args[0] === "show-ref") {
        if (local) return "refs/heads/flow-7";
        throw new Error("unknown reference");
      }
      if (args[0] === "symbolic-ref") return `origin/${baseBranch}`;
      if (args[0] === "ls-remote") return remote ? "abc123 refs/heads/flow-7\n" : "";
      return "";
    },
  };
}

function commandText(call) {
  const args = call.tool === "gh" || call.tool === "git" ? call.args.slice(1) : call.args;
  return `${call.tool} ${call.command ?? ""} ${args.join(" ")}`.replace(/\s+/g, " ").trim();
}

test("resumeFlow：先停遗留 Worker，再改标签，最后启动 Coordinator", async () => {
  const io = makeIo();
  const lines = await resumeFlow(7, io);
  const milestones = io.calls
    .filter((call) => (call.tool === "orca" && call.args[0] === "worker-stop") ||
      (call.tool === "gh" && call.args[1] === "edit") || call.tool === "launch")
    .map((call) => call.tool);
  assert.deepEqual(milestones, ["orca", "gh", "launch"]);
  assert.deepEqual(io.calls.filter((call) => call.tool === "gh" && call.args[1] === "edit").map(commandText), [
    "gh issue edit 7 --add-label flow:active --remove-label flow:stopped",
  ]);
  assert.deepEqual(io.calls.filter((call) => call.tool === "launch").map((call) => call.args), [[
    7, "https://example.test/issues/7", WORKTREE, routes,
  ]]);
  assert.equal(lines.includes("Worktree: /worktrees/flow-7（保留）"), true);
  assert.equal(lines.includes("Stage: implement"), true);
  assert.equal(lines.includes("Workers stopped: 1"), true);
});

test("resumeFlow：preflight 未带文本时读取实际 Route table", async () => {
  const root = trackedMkdtempSync(join(tmpdir(), "flow-resume-routes-"));
  const file = join(root, "routes");
  writeFileSync(file, ROUTE_TABLE_TEXT, "utf8");
  const previous = process.env.FLOW_ROUTES_FILE;
  process.env.FLOW_ROUTES_FILE = file;
  try {
    const io = makeIo();
    io.preflight = async () => ({ routes, root: "/repo" });
    const lines = await resumeFlow(7, io);

    assert.deepEqual(lines.slice(lines.indexOf("Routes:") + 1, -1), ROUTE_TABLE_TEXT.split("\n"));
  } finally {
    if (previous === undefined) delete process.env.FLOW_ROUTES_FILE;
    else process.env.FLOW_ROUTES_FILE = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("resumeFlow 未选 Tracker 时拒绝且不产生 Tracker 副作用", async () => {
  const io = makeIo();
  const githubOrigin = io.git;
  io.git = async (args) => (args[0] === "remote" ? "" : githubOrigin(args));
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  let exitCode;
  console.log = (line) => lines.push(String(line));
  try {
    await resumeFlow(7, { ...io, trackerSetting: null });
  } finally {
    exitCode = process.exitCode;
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
  assert.equal(exitCode, 1);
  assert.deepEqual(lines, [
    "本仓库还没选 Tracker（GitHub 还是文件 Tracker），请先选：",
    "当前 Tracker：未设置",
    "1. 本仓库用文件 Tracker（不用 GitHub）（推荐） → /flow tracker files",
    "2. 本仓库用 GitHub → /flow tracker github",
    "3. 所有仓库默认用文件 Tracker（不用 GitHub）（推荐） → /flow tracker files --global",
    "4. 所有仓库默认用 GitHub → /flow tracker github --global",
  ]);
  assert.equal(io.calls.some(({ tool }) => tool !== "git"), false);
});

test("resumeFlow：ready 且 PR 冲突时补查 mergeable 并去掉 flow:ready", async () => {
  const issue = {
    number: 7, title: "Fix greeting output", url: "https://example.test/issues/7", body: "",
    labels: [{ name: "flow:fix" }, { name: "flow:ready" }, { name: "stage:pr" }], comments: [],
  };
  const io = makeIo({
    issue, pr: { number: 9, url: "https://example.test/pull/9", state: "OPEN", mergeable: "CONFLICTING" },
  });
  const lines = await resumeFlow(7, io);
  assert.equal(io.calls.some((call) => call.tool === "gh" && ["view", "list"].includes(call.args[1])), false);
  assert.equal(io.github.requests.some((request) =>
    request.kind === "graphql" && String(request.query ?? "").includes("pullRequest(number:")), true);
  assert.deepEqual(io.calls.filter((call) => call.tool === "gh" && call.args[1] === "edit").map(commandText), [
    "gh issue edit 7 --add-label flow:active --remove-label flow:ready",
  ]);
  assert.equal(lines.includes("Stage: pr"), true);
});

test("resumeFlow：Coordinator 在线时拒绝且不做任何写操作", async () => {
  const io = makeIo({ coordinatorLive: true });
  await assert.rejects(() => resumeFlow(7, io), /Coordinator 仍在线/);
  assert.equal(io.calls.some((call) =>
    (call.tool === "orca" && (call.args[0] === "worker-stop" || call.command === "worktree")) ||
    (call.tool === "gh" && call.args[1] === "edit") || call.tool === "launch"), false);
});

test("resumeFlow：rebase 中的 Coordinator 在线时拒绝且不做任何写操作", async () => {
  const io = makeIo({ rebase: true, coordinatorLive: true });
  try {
    await assert.rejects(() => resumeFlow(7, io), /Coordinator 仍在线/);
    assert.equal(io.calls.some((call) =>
      (call.tool === "orca" && (call.args[0] === "worker-stop" || call.command === "worktree")) ||
      (call.tool === "gh" && call.args[1] === "edit") || call.tool === "launch"), false);
  } finally {
    io.cleanup();
  }
  assert.equal(existsSync(io.rebasePath), false);
});

test("resumeFlow：本地分支在时用已有分支重建 worktree", async () => {
  const io = makeIo({ worktree: null });
  await resumeFlow(7, io);
  const create = io.calls.find((call) => call.tool === "orca" && call.command === "worktree");
  assert.equal(commandText(create), "orca worktree create --repo path:/repo --name flow-7 --branch flow-7 --base-branch flow-7 --no-parent --json");
});

test("resumeFlow：远程分支在时先 fetch 再用本地分支重建", async () => {
  const io = makeIo({ worktree: null, local: false, remote: true });
  await resumeFlow(7, io);
  assert.deepEqual(io.calls.filter((call) => call.tool === "git" && call.args[0] === "fetch").map(commandText), [
    "git fetch origin refs/heads/flow-7:refs/heads/flow-7",
  ]);
  assert.equal(io.calls.some((call) => commandText(call).includes("--base-branch flow-7")), true);
});

test("resumeFlow：worktree 和分支都不在时从 main 重建并提示警告", async () => {
  const io = makeIo({ worktree: null, local: false, remote: false });
  const lines = await resumeFlow(7, io);
  assert.deepEqual(io.calls.filter((call) => call.tool === "git" && call.args[0] === "fetch").map(commandText), [
    "git fetch origin main",
  ]);
  assert.equal(io.calls.some((call) => commandText(call).includes("--base-branch origin/main")), true);
  assert.equal(lines.includes("Worktree: /worktrees/flow-7（从 main 重建）"), true);
  assert.equal(lines.includes("Warning: flow-7 分支已不存在，从 main 重建；之前的提交不在新分支上"), true);
});

test("resumeFlow：旧状态没有 base 分支时现场识别 master 并持久化", async () => {
  const io = makeIo({ worktree: null, local: false, remote: false, baseBranch: "master" });
  const lines = await resumeFlow(7, io);
  assert.equal(io.calls.some((call) =>
    call.tool === "gh" && call.command === "issue" && call.args[1] === "comment" &&
    call.args.at(-1) === "<!-- flow:base-branch=master -->"), true);
  assert.deepEqual(io.calls.filter((call) => call.tool === "git" && call.args[0] === "fetch").map(commandText), [
    "git fetch origin master",
  ]);
  assert.equal(io.calls.some((call) => commandText(call).includes("--base-branch origin/master")), true);
  assert.equal(lines.includes("Worktree: /worktrees/flow-7（从 master 重建）"), true);
  assert.equal(lines.includes("Warning: flow-7 分支已不存在，从 master 重建；之前的提交不在新分支上"), true);
});

test("resumeFlow：已存 base 分支时不再重新识别", async () => {
  const issue = {
    number: 7, title: "Fix greeting output", url: "https://example.test/issues/7", body: "",
    labels: [{ name: "flow:fix" }, { name: "flow:stopped" }, { name: "stage:implement" }],
    comments: [{ body: "<!-- flow:base-branch=master -->" }],
  };
  const io = makeIo({ issue, worktree: null, local: false, remote: false, baseBranch: "unexpected" });
  const lines = await resumeFlow(7, io);
  assert.equal(io.calls.some((call) => call.tool === "git" && call.args[0] === "symbolic-ref"), false);
  assert.equal(io.calls.some((call) => call.tool === "gh" && call.args[1] === "comment"), false);
  assert.deepEqual(io.calls.filter((call) => call.tool === "git" && call.args[0] === "fetch").map(commandText), [
    "git fetch origin master",
  ]);
  assert.equal(lines.includes("Worktree: /worktrees/flow-7（从 master 重建）"), true);
});
