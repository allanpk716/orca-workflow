import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { gitEnvironment, versionLabel } from "../skills/flow/flowctl.mjs";

const flowctl = path.resolve("skills/flow/flowctl.mjs");

function git(args, cwd) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnvironment() });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

function runFlowctl(args, file = flowctl) {
  return spawnSync(process.execPath, [file, ...args], { encoding: "utf8" });
}

function assertVersionOutput(run) {
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^orca-workflow (unknown|\S+ \([0-9a-f]+\))\n$/);
}

async function repository() {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-"));
  await fs.writeFile(path.join(root, "file.txt"), "initial\n");
  git(["init"], root);
  git(["config", "user.email", "test@example.com"], root);
  git(["config", "user.name", "Test User"], root);
  git(["add", "."], root);
  git(["commit", "--message", "initial"], root);
  return root;
}

test("versionLabel returns the tag and short sha at a tagged HEAD", async () => {
  const root = await repository();
  try {
    git(["tag", "v1.0.0"], root);
    const sha = git(["rev-parse", "--short", "HEAD"], root);

    assert.equal(await versionLabel(root), `orca-workflow v1.0.0 (${sha})`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionLabel returns describe text after a tag when HEAD has newer commits", async () => {
  const root = await repository();
  try {
    git(["tag", "v1.0.0"], root);
    await fs.writeFile(path.join(root, "file.txt"), "newer\n");
    git(["add", "."], root);
    git(["commit", "--message", "newer"], root);
    const sha = git(["rev-parse", "--short", "HEAD"], root);

    assert.equal(await versionLabel(root), `orca-workflow v1.0.0-1-g${sha} (${sha})`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionLabel marks an uncommitted workspace as dirty", async () => {
  const root = await repository();
  try {
    git(["tag", "v1.0.0"], root);
    await fs.writeFile(path.join(root, "file.txt"), "dirty\n");
    const sha = git(["rev-parse", "--short", "HEAD"], root);

    assert.equal(await versionLabel(root), `orca-workflow v1.0.0-dirty (${sha})`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionLabel falls back to the short sha when no tag exists", async () => {
  const root = await repository();
  try {
    const sha = git(["rev-parse", "--short", "HEAD"], root);

    assert.equal(await versionLabel(root), `orca-workflow ${sha} (${sha})`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionLabel returns unknown outside a git repository", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-"));
  try {
    assert.equal(await versionLabel(root), "orca-workflow unknown");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionLabel ignores inherited git hook environment variables", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-"));
  const gitDir = git(["rev-parse", "--absolute-git-dir"], process.cwd());
  const commonDir = git(["rev-parse", "--git-common-dir"], process.cwd());
  const previous = process.env.GIT_DIR;
  const previousCommon = process.env.GIT_COMMON_DIR;
  process.env.GIT_DIR = gitDir;
  process.env.GIT_COMMON_DIR = commonDir;
  try {
    assert.equal(await versionLabel(root), "orca-workflow unknown");
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previous;
    if (previousCommon === undefined) delete process.env.GIT_COMMON_DIR;
    else process.env.GIT_COMMON_DIR = previousCommon;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("flowctl version ignores inherited git hook environment variables", () => {
  const previousGit = process.env.GIT_DIR;
  const previousIndex = process.env.GIT_INDEX_FILE;
  process.env.GIT_DIR = "/not-a-repository";
  process.env.GIT_INDEX_FILE = "/not-a-repository/index";
  try {
    const run = runFlowctl(["version"]);

    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^orca-workflow \S+ \([0-9a-f]+\)\n$/);
  } finally {
    if (previousGit === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousGit;
    if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previousIndex;
  }
});

test("flowctl version prints one label and exits zero", () => {
  assertVersionOutput(runFlowctl(["version"]));
});

test("flowctl version ignores extra arguments", () => {
  assertVersionOutput(runFlowctl(["version", "ignored"]));
});

test("flowctl version uses the real repository behind a skill symlink", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-"));
  try {
    const link = path.join(root, "flow");
    await fs.symlink(path.dirname(flowctl), link, "dir");
    const linked = runFlowctl(["version"], path.join(link, "flowctl.mjs"));
    const real = runFlowctl(["version"]);

    assertVersionOutput(linked);
    assertVersionOutput(real);
    assert.equal(linked.stdout, real.stdout);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
