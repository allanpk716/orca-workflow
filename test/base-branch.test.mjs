import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  DEFAULT_BASE_BRANCH,
  detectDefaultBranch,
  dispatchTemplateValues,
  finishStart,
  flowFromIssue,
  parseRoutes,
  renderDispatchSpec,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";
import { stripGhCiExceptions } from "./helpers/gh-ci-exceptions.mjs";

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "flow-base-state-"));
process.env.XDG_STATE_HOME = testState;

function runGit(args, cwd) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.trim()}`);
  return run.stdout;
}

async function fixtureRepository(defaultBranch) {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-base-"));
  const source = path.join(root, "source");
  const origin = path.join(root, "origin.git");
  const target = path.join(root, "target");
  await fs.mkdir(source, { recursive: true });
  await runGit(["init"], source);
  await runGit(["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`], source);
  await runGit(["config", "user.email", "test@example.invalid"], source);
  await runGit(["config", "user.name", "Test"], source);
  await fs.writeFile(path.join(source, "README.md"), "# fixture\n");
  await runGit(["add", "."], source);
  await runGit(["commit", "-m", "fixture"], source);
  await fs.mkdir(origin, { recursive: true });
  await runGit(["init", "--bare"], origin);
  await runGit(["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`], origin);
  await runGit(["remote", "add", "origin", origin], source);
  await runGit(["push", "origin", defaultBranch], source);
  await runGit(["clone", origin, target], root);
  return { root, target };
}

test("detectDefaultBranch：优先读 origin/HEAD", async () => {
  const { target } = await fixtureRepository("master");
  const git = async (args, options = {}) => runGit(args, options.cwd);
  assert.equal(await detectDefaultBranch(git, { cwd: target }), "master");
});

test("detectDefaultBranch：origin/HEAD 缺失时用 ls-remote HEAD", async () => {
  const { target } = await fixtureRepository("master");
  await runGit(["update-ref", "-d", "refs/remotes/origin/HEAD"], target);
  const git = async (args, options = {}) => runGit(args, options.cwd);
  assert.equal(await detectDefaultBranch(git, { cwd: target }), "master");
});

test("detectDefaultBranch：两种方式都取不到时回退 main", async () => {
  const git = async () => { throw new Error("offline"); };
  assert.equal(await detectDefaultBranch(git), DEFAULT_BASE_BRANCH);
});

test("flowFromIssue：多条 base-branch 标记取最新一条", () => {
  const issue = {
    body: "<!-- flow:base-branch=main -->",
    comments: [
      { body: "开始时记录的基准：<!-- flow:base-branch=main -->" },
      { body: "用户改了基准：<!-- flow:base-branch=release -->" },
    ],
  };
  assert.equal(flowFromIssue(58, issue).baseBranch, "release");
});

test("finishStart：master 仓库识别、持久化并以 origin/master 建 worktree", async () => {
  const { target } = await fixtureRepository("master");
  const calls = { gh: [], orca: [], git: [], launch: [] };
  const git = async (args, options = {}) => {
    calls.git.push(args.join(" "));
    if (args[0] === "fetch") return "";
    if (args[0] === "worktree" && args[1] === "list") return `worktree ${target}/flow-58\nbranch refs/heads/flow-58\n`;
    return runGit(args, options.cwd ?? target);
  };
  const gh = async (args) => { calls.gh.push(args); return ""; };
  const orca = async (_command, args) => { calls.orca.push(args); return {}; };
  const launch = async (...args) => { calls.launch.push(args); };
  const routes = parseRoutes(ROUTE_TABLE_TEXT);

  await finishStart(58, "https://example.test/issues/58", "fix", {
    routes, root: target, text: ROUTE_TABLE_TEXT, git, gh, orca, launch,
  });

  assert.equal(calls.gh.some((args) => args[0] === "issue" && args[1] === "comment" &&
    args.at(-1) === "<!-- flow:base-branch=master -->"), true);
  assert.equal(calls.git.includes("fetch origin master"), true);
  const create = calls.orca.find((args) => args[0] === "create");
  assert.equal(create[create.indexOf("--base-branch") + 1], "origin/master");
  assert.deepEqual(calls.launch, [[58, "https://example.test/issues/58", `${target}/flow-58`, routes]]);
  assert.equal(flowFromIssue(58, { body: "", comments: [{ body: "<!-- flow:base-branch=master -->" }] }).baseBranch, "master");
});

test("finishStart：main 仓库仍以 origin/main 建 worktree", async () => {
  const { target } = await fixtureRepository("main");
  const calls = { gh: [], orca: [], git: [], launch: [] };
  const git = async (args, options = {}) => {
    calls.git.push(args.join(" "));
    if (args[0] === "fetch") return "";
    if (args[0] === "worktree" && args[1] === "list") return `worktree ${target}/flow-58\nbranch refs/heads/flow-58\n`;
    return runGit(args, options.cwd ?? target);
  };
  const routes = parseRoutes(ROUTE_TABLE_TEXT);
  await finishStart(58, "https://example.test/issues/58", "fix", {
    routes, root: target, text: ROUTE_TABLE_TEXT, git,
    gh: async (args) => { calls.gh.push(args); return ""; },
    orca: async (_command, args) => { calls.orca.push(args); return {}; },
    launch: async (...args) => { calls.launch.push(args); },
  });
  assert.equal(calls.gh.some((args) => args.at(-1) === "<!-- flow:base-branch=main -->"), true);
  assert.equal(calls.git.includes("fetch origin main"), true);
  const create = calls.orca.find((args) => args[0] === "create");
  assert.equal(create[create.indexOf("--base-branch") + 1], "origin/main");
});

test("pr 和 review 模板渲染 master 基准分支", async () => {
  const issue = { url: "https://example.test/issues/58" };
  const common = { repo: "git@example.test:fixture/flow.git", worktree: "/worktrees/flow-58", skipped: "无" };
  const prValues = dispatchTemplateValues(58, issue, { stage: "pr" }, { ...common, baseBranch: "master" });
  const reviewValues = dispatchTemplateValues(58, issue, { stage: "review", round: 1 }, { ...common, baseBranch: "master" });
  const read = (name) => fs.readFile(new URL(`../skills/flow/stages/${name}`, import.meta.url), "utf8");
  const prSpec = renderDispatchSpec(await read("pr.md"), prValues);
  const reviewSpec = renderDispatchSpec(await read("review.md"), reviewValues);

  assert.match(prSpec, /pr create --base master --head flow-58/);
  const ciExceptions = stripGhCiExceptions(prSpec);
  assert.equal(ciExceptions.includes("gh "), false);
  assert.match(reviewSpec, /git diff origin\/master\.\.\.HEAD/);
  assert.equal(prSpec.includes("{{BASE_BRANCH}}"), false);
  assert.equal(reviewSpec.includes("{{BASE_BRANCH}}"), false);
});
