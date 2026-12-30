import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { mergeFlow } from "../skills/flow/flowctl.mjs";
import { githubTracker } from "../skills/flow/tracker-github.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "flow-merge-state-"));
process.env.XDG_STATE_HOME = testState;
process.env.FLOW_TEMP_ROOT = path.join(testState, "flow-temp");

function flowIssue(overrides = {}) {
  return {
    number: 7,
    title: "Fix greeting output",
    url: "https://example.test/issues/7",
    state: "OPEN",
    labels: [{ name: "flow:fix" }, { name: "flow:ready" }, { name: "stage:pr" }],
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

function makeIo({ issue = flowIssue(), prView = {}, mergeError = null } = {}) {
  const calls = [];
  const record = (tool, command, args) => calls.push({ tool, command, args });
  const pullRequest = {
    number: 9,
    url: "https://example.test/pull/9",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: [],
    ...prView,
  };
  const github = fakeGithub({
    owner: "example",
    name: `test${++fakeRepoSequence}`,
    issues: [
      { ...issue, labels: issue.labels.map((label) => label.name) },
      ...flowTickets(7, 14, 4),
    ],
    pulls: [{
      ...pullRequest,
      labels: [],
      headBranch: "flow-7",
      checks: pullRequest.statusCheckRollup ?? [],
    }],
  });
  const gh = async (args, options = {}) => {
    if (args[0] !== "auth" && args[0] !== "repo") record("gh", args[0], args);
    if (args[0] === "pr" && args[1] === "merge" && mergeError !== null) throw mergeError;
    return github.gh(args, options);
  };
  gh.fetch = github.fetch;
  return {
    calls,
    github,
    orca: async (command, args) => {
      record("orca", command, args);
      return {};
    },
    gh,
    git: async (args) => {
      record("git", args[0], args);
      if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${github.state.origin}\n`;
      if (args[0] === "worktree" && args[1] === "list") return "worktree /worktrees/flow-7\nbranch refs/heads/flow-7\n";
      if (args[0] === "branch" && args[1] === "--list") return "flow-7\n";
      return "";
    },
  };
}

function commandText(call) {
  const args = call.tool === "gh" || call.tool === "git" ? call.args.slice(1) : call.args;
  return `${call.tool} ${call.command ?? ""} ${args.join(" ")}`.replace(/\s+/g, " ").trim();
}

test("merge squash-merges a no-CI PR and runs cleanup in order", async () => {
  const io = makeIo();
  assert.deepEqual(await mergeFlow(7, io), [
    "PR #9 无 CI，已通过前置检查",
    "#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）",
  ]);
  assert.deepEqual(io.calls.map(commandText), [
    "git remote get-url origin",
    "gh pr merge 9 --squash",
    "git worktree list --porcelain",
    "orca worktree rm --worktree path:/worktrees/flow-7 --json",
    "git branch --list flow-7 --format=%(refname:short)",
    "git branch -D flow-7",
    "git push origin --delete flow-7",
    "gh issue edit 7 --add-label flow:done --remove-label flow:ready",
    "gh issue close 7",
  ]);
  assert.equal(io.github.requests.some((request) => request.kind === "rest" && request.path.includes("/issues?")), true);
  assert.equal(io.github.requests.some((request) => request.kind === "graphql"), true);
  assert.equal(io.calls.some((call) => call.tool === "gh" && call.command === "pr" && ["view", "list"].includes(call.args[1])), false);
  assert.equal(io.calls.some((call) => call.args.includes("--delete-branch")), false);
});

test("merge rejects each failed preflight and never merges", async () => {
  const cases = [
    ["active", { issue: flowIssue({ labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] }) }, /仍在运行.*等它到 flow:ready/],
    ["merged PR", { prView: { state: "MERGED" } }, /已合并.*运行 \/flow 完成清理.*https:\/\/example\.test\/pull\/9/],
    ["closed PR", { prView: { state: "CLOSED" } }, /已关闭未合并.*\/flow resume 7/],
    ["draft", { prView: { isDraft: true } }, /是 draft.*先标记 ready，再 \/flow merge 7/],
    ["CI failed", { prView: { statusCheckRollup: [{ name: "build", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.test/9" }] } }, /CI 失败（build）；下一步：\/flow resume 7：https:\/\/ci\.test\/9/],
    ["CI running", { prView: { statusCheckRollup: [{ name: "build", status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://ci.test/9" }] } }, /CI 进行中.*稍后重跑 \/flow merge 7.*https:\/\/ci\.test\/9/],
    ["mergeable unknown", { prView: { mergeable: "UNKNOWN" } }, /mergeable=UNKNOWN.*稍后重试 \/flow merge 7/],
    ["mergeable conflicting", { prView: { mergeable: "CONFLICTING" } }, /与 main 冲突.*\/flow resume 7/],
    ["mergeable conflicting before CI", { prView: {
      mergeable: "CONFLICTING",
      statusCheckRollup: [{ name: "build", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.test/9" }],
    } }, /与 main 冲突.*\/flow resume 7/],
    ["mergeable missing", { prView: { mergeable: undefined } }, /mergeable=UNKNOWN.*稍后重试 \/flow merge 7/],
    ["mergeable lowercase conflicting", { prView: { mergeable: "conflicting" } }, /与 main 冲突.*\/flow resume 7/],
  ];
  for (const [name, options, pattern] of cases) {
    const io = makeIo(options);
    await assert.rejects(() => mergeFlow(7, io), pattern, name);
    assert.equal(io.calls.some((call) => call.tool === "gh" && call.args[1] === "merge"), false, name);
    assert.equal(io.calls.some((call) => ["rm", "branch", "push"].includes(call.command)), false, name);
  }
});

test("merge always reads the PR live for the pre-merge check", async () => {
  const io = makeIo();
  const tracker = githubTracker({ gh: io.gh, git: io.git });
  await tracker.findPullRequest("flow-7");
  io.github.requests.length = 0;

  io.github.state.pulls[0].state = "CLOSED";
  io.github.state.touch(9);

  await assert.rejects(() => mergeFlow(7, io), /已关闭未合并.*\/flow resume 7/);
  assert.equal(io.github.requests.some((request) =>
    request.kind === "rest" && String(request.path).includes("/pulls?head=")
    && String(request.path).includes("state=all")), true);
  assert.equal(io.calls.some((call) => call.tool === "gh" && call.command === "pr" && call.args[1] === "merge"), false);
});

test("merge accepts all-green CI checks", async () => {
  const io = makeIo({ prView: { statusCheckRollup: [
    { name: "build", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.test/9" },
    { context: "lint", state: "SUCCESS", targetUrl: "https://ci.test/lint" },
  ] } });
  assert.deepEqual(await mergeFlow(7, io), [
    "#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）",
  ]);
  assert.equal(io.calls.some((call) => call.args.includes("--delete-branch")), false);
});

test("merge relays a gh failure and does not clean up", async () => {
  const io = makeIo({ mergeError: new Error("branch protection required") });
  await assert.rejects(() => mergeFlow(7, io), { message: "branch protection required" });
  assert.equal(io.calls.at(-1).tool, "gh");
  assert.deepEqual(io.calls.map(commandText).slice(-1), ["gh pr merge 9 --squash"]);
  assert.equal(io.calls.some((call) => call.tool === "orca" || ["branch", "push"].includes(call.command) ||
    (call.tool === "gh" && ["edit", "close"].includes(call.args[1]))), false);
});

test("flowctl merge without an ID reports usage", () => {
  const flowctl = path.resolve("skills/flow/flowctl.mjs");
  const run = spawnSync(process.execPath, [flowctl, "merge"], { encoding: "utf8" });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stderr, "flowctl: usage: flowctl merge <ID>\n");
});
