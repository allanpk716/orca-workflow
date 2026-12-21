import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { gitEnvironment } from "../skills/flow/flowctl.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hookPath = path.join(repoRoot, ".githooks", "pre-commit");

function git(args, cwd) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnvironment() });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

function runGit(args, cwd) {
  const env = gitEnvironment();
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  // Worktree hooks receive an absolute GIT_DIR. Reproduce that environment so a
  // test-created repository can otherwise redirect its config writes to cwd's repo.
  env.GIT_DIR = path.join(cwd, ".git");
  return spawnSync("git", args, { cwd, encoding: "utf8", env });
}

async function makeRepository() {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "pre-commit-"));
  git(["init"], root);
  git(["config", "user.email", "test@example.com"], root);
  git(["config", "user.name", "Temporary User"], root);
  await fsp.mkdir(path.join(root, ".githooks"));
  await fsp.writeFile(path.join(root, ".githooks", "pre-commit"), await fsp.readFile(hookPath, "utf8"));
  fs.chmodSync(path.join(root, ".githooks", "pre-commit"), 0o755);
  git(["config", "core.hooksPath", ".githooks"], root);
  await fsp.mkdir(path.join(root, "test"));
  await fsp.writeFile(path.join(root, "test", "budget.mjs"), "export {};\n");
  await fsp.writeFile(path.join(root, "file.txt"), "initial\n");
  git(["add", "."], root);
  return root;
}

async function writeCleanTest(root) {
  const temporaryRepository = await trackedMkdtemp(path.join(os.tmpdir(), "pre-commit-pollution-"));
  await fsp.writeFile(
    path.join(root, "test", "temporary-repository.test.mjs"),
    `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("creates a repository in a temporary directory", () => {
  const init = spawnSync("git", ["init"], { cwd: ${JSON.stringify(temporaryRepository)}, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const config = spawnSync("git", ["config", "user.name", "Test User"], { cwd: ${JSON.stringify(temporaryRepository)}, encoding: "utf8" });
  assert.equal(config.status, 0, config.stderr);
});
`,
  );
  return temporaryRepository;
}

async function writePollutingTest(root) {
  await fsp.writeFile(
    path.join(root, "test", "polluter.test.mjs"),
    `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("changes the outer repository configuration", () => {
  const config = spawnSync("git", ["-C", ${JSON.stringify(root)}, "config", "user.name", "Polluter"], { encoding: "utf8" });
  assert.equal(config.status, 0, config.stderr);
});
`,
  );
}

test("pre-commit tests cannot write to the outer repository configuration", async () => {
  const root = await makeRepository();
  const temporaryRepository = await writeCleanTest(root);
  try {
    const commit = runGit(["commit", "--message", "initial"], root);

    assert.equal(commit.status, 0, commit.stderr);
    assert.equal(git(["config", "--local", "--get", "core.bare"], root), "false");
    assert.equal(git(["config", "--local", "--get", "user.name"], root), "Temporary User");
    assert.equal(git(["config", "--local", "--get", "user.email"], root), "test@example.com");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(temporaryRepository, { recursive: true, force: true });
  }
});

test("pre-commit fails when tests change the outer repository configuration", async () => {
  const root = await makeRepository();
  await writePollutingTest(root);
  try {
    const commit = runGit(["commit", "--message", "polluted"], root);

    assert.notEqual(commit.status, 0, `commit unexpectedly succeeded\nstdout:\n${commit.stdout}\nstderr:\n${commit.stderr}`);
    assert.match(commit.stderr, /#25/);
    assert.equal(git(["config", "--local", "--get", "user.name"], root), "Polluter");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
