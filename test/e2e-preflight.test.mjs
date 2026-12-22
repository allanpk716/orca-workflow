import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";

import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import { git, toyRepoProblem } from "../e2e/helpers.mjs";

async function tempDir() {
  return trackedMkdtemp(path.join(os.tmpdir(), "e2e-preflight-"));
}

async function gitRepo() {
  const repo = await tempDir();
  await git(["init"], { cwd: repo });
  return repo;
}

test("toyRepoProblem：目录不存在时给出克隆和覆盖路径指引", async () => {
  const problem = await toyRepoProblem("/nonexistent/toy-repo");
  assert.match(problem, /^e2e 前置缺失：/);
  assert.ok(problem.includes("/nonexistent/toy-repo"));
  assert.ok(problem.includes("gh repo clone allanpk716/orca-workflow-toy /nonexistent/toy-repo"));
  assert.ok(problem.includes("FLOW_E2E_TOY_REPO=<已克隆的路径>"));
  assert.ok(problem.includes("npm run file-smoke 不需要 toy 仓库"));
});

test("toyRepoProblem：空目录不是 toy 仓库", async () => {
  const problem = await toyRepoProblem(await tempDir());
  assert.match(problem, /^e2e 前置缺失：/);
  assert.ok(problem.includes("不是 git 仓库"));
  assert.ok(problem.includes("gh repo clone allanpk716/orca-workflow-toy"));
});

test("toyRepoProblem：origin 指向别的仓库时报错", async () => {
  const repo = await gitRepo();
  await git(["remote", "add", "origin", "https://github.com/example/other.git"], { cwd: repo });
  const problem = await toyRepoProblem(repo);
  assert.match(problem, /^e2e 前置缺失：/);
  assert.ok(problem.includes("origin 不是 allanpk716/orca-workflow-toy"));
  assert.ok(problem.includes("https://github.com/example/other.git"));
  assert.ok(problem.includes("gh repo clone allanpk716/orca-workflow-toy"));
});

test("toyRepoProblem：HTTPS 和 SSH 形式的 toy origin 都通过", async () => {
  for (const origin of [
    "https://github.com/allanpk716/orca-workflow-toy.git",
    "https://github.com/allanpk716/orca-workflow-toy",
    "git@github.com:allanpk716/orca-workflow-toy.git",
  ]) {
    const repo = await gitRepo();
    await git(["remote", "add", "origin", origin], { cwd: repo });
    assert.equal(await toyRepoProblem(repo), null, origin);
  }
});

test("FLOW_E2E_TOY_REPO 相对路径会解析成绝对路径", async () => {
  const repo = await tempDir();
  const previous = process.env.FLOW_E2E_TOY_REPO;
  process.env.FLOW_E2E_TOY_REPO = path.relative(process.cwd(), repo);
  try {
    const helpers = await import("../e2e/helpers.mjs?relative-toy-repo");
    assert.equal(helpers.TOY_REPO, repo);
    assert.ok((await helpers.toyRepoProblem()).includes(repo));
  } finally {
    if (previous === undefined) delete process.env.FLOW_E2E_TOY_REPO;
    else process.env.FLOW_E2E_TOY_REPO = previous;
  }
});
