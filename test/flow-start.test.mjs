import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { adoptPlan, runStart } from "../skills/flow/flowctl.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "flow-start-state-"));
process.env.XDG_STATE_HOME = testState;
let fakeRepoSequence = 0;

function makeGithub({ issues = [] } = {}) {
  const github = fakeGithub({ owner: "example", name: `repo${++fakeRepoSequence}`, issues });
  const ghCalls = [];
  const gh = async (args, options = {}) => {
    ghCalls.push(args);
    return github.gh(args, options);
  };
  gh.fetch = github.fetch;
  return { github, gh, ghCalls };
}

function issue(labels, state = "OPEN") {
  return { number: 12, state, labels, title: "Existing issue", url: "https://example.test/issues/12" };
}

async function captureStartRefusal(kind, args) {
  const calls = [];
  const originalLog = console.log;
  const originalExitCode = process.exitCode;
  const lines = [];
  let exitCode;
  process.exitCode = undefined;
  console.log = (line) => lines.push(String(line));
  try {
    await runStart(kind, args, {
      trackerSetting: null,
      git: async (argsForGit) => {
        calls.push({ tool: "git", args: argsForGit });
        return argsForGit[0] === "remote" ? "https://github.com/example/repo.git\n" : "";
      },
      gh: async (argsForGh) => {
        calls.push({ tool: "gh", args: argsForGh });
        return "";
      },
      preflight: async () => {
        calls.push({ tool: "preflight", args: [] });
        return {};
      },
      launch: async (...argsForLaunch) => {
        calls.push({ tool: "launch", args: argsForLaunch });
      },
    });
  } finally {
    exitCode = process.exitCode;
    console.log = originalLog;
    process.exitCode = originalExitCode;
  }
  return { calls, lines, exitCode };
}

test("start feature/fix/adopt 未选 Tracker 时拒绝且不产生 Tracker 副作用", async () => {
  for (const [kind, args] of [
    ["feature", ["加一个开关"]],
    ["fix", ["修复白屏"]],
    ["adopt", ["12"]],
  ]) {
    const { calls, lines, exitCode } = await captureStartRefusal(kind, args);
    assert.equal(exitCode, 1);
    assert.deepEqual(lines, [
      "本仓库还没选 Tracker（GitHub 还是文件 Tracker），请先选：",
      "当前 Tracker：未设置",
      "1. 本仓库用文件 Tracker（不用 GitHub） → /flow tracker files",
      "2. 本仓库用 GitHub（推荐） → /flow tracker github",
      "3. 所有仓库默认用文件 Tracker（不用 GitHub） → /flow tracker files --global",
      "4. 所有仓库默认用 GitHub（推荐） → /flow tracker github --global",
    ]);
    assert.deepEqual(calls, [{ tool: "git", args: ["remote", "get-url", "origin"] }]);
  }
});

test("adoptPlan：bug → fix", () => {
  assert.deepEqual(adoptPlan({ issue: issue(["bug"]), kind: undefined }), {
    kind: "fix", labels: ["flow:fix", "flow:active", "stage:diagnose"],
  });
});

test("adoptPlan：enhancement 或 feature → feature", () => {
  assert.deepEqual(adoptPlan({ issue: issue(["enhancement"]), kind: undefined }), {
    kind: "feature", labels: ["flow:feature", "flow:active", "stage:design"],
  });
  assert.equal(adoptPlan({ issue: issue(["feature"]), kind: undefined }).kind, "feature");
});

test("adoptPlan：无相关标签 → needKind", () => {
  assert.deepEqual(adoptPlan({ issue: issue(["needs-triage"]), kind: undefined }), { needKind: true });
});

test("adoptPlan：--kind 覆盖标签判断", () => {
  assert.equal(adoptPlan({ issue: issue(["bug", "enhancement"]), kind: "feature" }).kind, "feature");
});

test("adoptPlan：flow kind 标签但没有状态标签 → 对应类型", () => {
  assert.deepEqual(adoptPlan({ issue: issue(["flow:feature"]), kind: undefined }), {
    kind: "feature", labels: ["flow:feature", "flow:active", "stage:design"],
  });
  assert.equal(adoptPlan({ issue: issue(["flow:fix"]), kind: undefined }).kind, "fix");
});

test("adoptPlan：已关闭 → refuse", () => {
  assert.deepEqual(adoptPlan({ issue: issue(["bug"], "CLOSED"), kind: "fix" }), {
    refuse: "#12 已关闭，不能认领",
  });
});

test("adoptPlan：已有 Flow 状态标签 → refuse", () => {
  for (const [label, status] of [
    ["flow:active", "active"], ["flow:ready", "ready"], ["flow:stopped", "stopped"], ["flow:done", "done"],
  ]) {
    assert.deepEqual(adoptPlan({ issue: issue([label]), kind: undefined }), {
      refuse: `#12 已是 Flow（${status}），用 /flow resume 12 或 /flow 查看`,
    });
  }
});

test("adoptPlan：非法 kind → refuse", () => {
  assert.equal(adoptPlan({ issue: issue(["bug"]), kind: "chore" }).refuse, "--kind 只能是 feature 或 fix");
});

test("GitHub adopt labels one issue with comma-separated labels", async () => {
  const launches = [];
  const existingIssue = {
    ...issue(["bug"]),
    body: "正文",
    comments: [],
  };
  const { gh, ghCalls } = makeGithub({ issues: [existingIssue] });
  const git = async (args) => {
    if (args[0] === "remote" && args[1] === "get-url") return "https://github.com/example/repo.git\n";
    if (args[0] === "symbolic-ref") return "refs/remotes/origin/HEAD\n";
    if (args[0] === "worktree" && args[1] === "list")
      return "worktree /worktrees/flow-12\nbranch refs/heads/flow-12\n";
    return "";
  };
  const originalLog = console.log;
  const lines = [];
  console.log = (...values) => lines.push(values.map(String).join(" "));
  try {
    await runStart("adopt", ["12"], {
      trackerSetting: { kind: "github", scope: "local" },
      git,
      gh,
      orca: async (command, args) =>
        command === "worktree" && args[0] === "create" ? { worktree: "/worktrees/flow-12" } : {},
      launch: async (...args) => launches.push(args),
      preflight: async () => ({ routes: { routes: {} }, root: "/repo", text: "Routes\n" }),
    });
  } finally {
    console.log = originalLog;
  }

  assert.deepEqual(
    ghCalls.filter((args) => args[0] === "issue" && args[1] === "edit"),
    [["issue", "edit", "12", "--add-label", "flow:fix,flow:active,stage:diagnose"]],
  );
  assert.deepEqual(launches, [[12, "https://example.test/issues/12", "/worktrees/flow-12", { routes: {} }]]);
  assert.equal(lines.includes("Issue: https://example.test/issues/12"), true);
});

test("GitHub 写成功后快照标脏失败不把写当失败", async () => {
  const launches = [];
  const existingIssue = {
    ...issue(["bug"]),
    body: "正文",
    comments: [],
  };
  const { gh: githubGh, github, ghCalls } = makeGithub({ issues: [existingIssue] });
  const cacheDirectory = path.join(testState, "orca-workflow", "status-cache");
  const gh = async (args, options = {}) => {
    if (args[0] === "issue" && args[1] === "edit") chmodSync(cacheDirectory, 0o500);
    return githubGh(args, options);
  };
  gh.fetch = githubGh.fetch;
  const git = async (args) => {
    if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${github.state.origin}\n`;
    if (args[0] === "worktree" && args[1] === "list")
      return "worktree /worktrees/flow-12\nbranch refs/heads/flow-12\n";
    return "";
  };
  const originalLog = console.log;
  const lines = [];
  console.log = (...values) => lines.push(values.map(String).join(" "));
  try {
    await runStart("adopt", ["12"], {
      trackerSetting: { kind: "github", scope: "local" },
      git,
      gh,
      orca: async () => ({ worktree: "/worktrees/flow-12" }),
      launch: async (...args) => launches.push(args),
      preflight: async () => ({ routes: { routes: {} }, root: "/repo", text: "Routes\n" }),
    });
  } finally {
    chmodSync(cacheDirectory, 0o700);
    console.log = originalLog;
  }

  assert.deepEqual(
    ghCalls.filter((args) => args[0] === "issue" && (args[1] === "edit" || args[1] === "comment")),
    [
      ["issue", "edit", "12", "--add-label", "flow:fix,flow:active,stage:diagnose"],
      ["issue", "comment", "12", "--body", "<!-- flow:base-branch=main -->"],
    ],
  );
  assert.deepEqual(launches, [[12, "https://example.test/issues/12", "/worktrees/flow-12", { routes: {} }]]);
  assert.equal(lines.includes("Flow ID: 12"), true);
});
