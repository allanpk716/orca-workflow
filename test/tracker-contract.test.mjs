import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { localTracker } from "../skills/flow/tracker-local.mjs";
import { createTracker } from "../skills/flow/tracker.mjs";
import { defineTrackerContractTests } from "./tracker-contract-cases.mjs";

const execFile = promisify(execFileCallback);

async function runGit(cwd, args) {
  return (await execFile("git", args, { cwd, encoding: "utf8" })).stdout;
}

const repository = await fs.mkdtemp(path.join(os.tmpdir(), "local-tracker-contract-"));
await runGit(repository, ["init", "--initial-branch=main"]);
const tracker = localTracker({ root: path.join(repository, ".git", "flow") });
const flow = await tracker.createIssue({
  title: "Flow contract",
  body: "Flow body",
  labels: ["flow:feature", "flow:active"],
});
const blocker = await tracker.createIssue({ title: "blocker", body: "blocker body" });
const openTicket = await tracker.createIssue({
  title: "open ticket",
  body: "open ticket body",
  labels: ["flow:active"],
  parent: flow.number,
  blockedBy: [blocker.number],
});
const closedTicket = await tracker.createIssue({
  title: "closed ticket",
  body: "closed ticket body",
  labels: ["flow:done"],
  parent: flow.number,
});
await tracker.closeIssue(closedTicket.number);
await tracker.addComment(flow.number, "contract comment");

defineTrackerContractTests({
  name: "local tracker",
  tracker,
  writable: true,
  urlPattern: /^\/flow issue show \d+$/,
  fixture: {
    kind: "local",
    supportsPullRequests: false,
    flowId: flow.number,
    issueWithComments: flow.number,
    openLabel: "flow:active",
    closedLabel: "flow:done",
    flowLabel: "flow:feature",
    missingNumber: 999,
    refPattern: new RegExp(`^/flow issue show ${flow.number}$`),
  },
});

test.after(async () => {
  await fs.rm(repository, { recursive: true, force: true });
});

test("local tracker: file layout and front matter are human-readable", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "local-tracker-"));
  const local = localTracker({ root });

  try {
    const issue = await local.createIssue({
      title: "标题",
      body: "正文",
      labels: ["flow:feature"],
    });
    await local.addComment(issue.number, "评论");
    await local.editComment("1/0001", "评论（已修改）");
    assert.equal(await fs.readFile(path.join(root, "next-id"), "utf8"), "2\n");
    assert.match(
      await fs.readFile(path.join(root, "issues", "1", "issue.md"), "utf8"),
      /^---\ntitle: "标题"\nstate: "open"\nlabels: \["flow:feature"\]\nparent: null\nblockedBy: \[\]\ncreatedAt: ".+Z"\nclosedAt: null\ncloseReason: null\n---\n正文$/,
    );
    assert.match(
      await fs.readFile(path.join(root, "issues", "1", "comments", "0001.md"), "utf8"),
      /^---\ncreatedAt: ".+Z"\nupdatedAt: ".+Z"\n---\n评论（已修改）$/,
    );
    assert.deepEqual(await fs.readdir(path.join(root, "issues", "1", "comments")), ["0001.md"]);
    assert.deepEqual(await local.ensureLabels(["flow:active"]), []);
    await local.check();
    await local.closeIssue(issue.number, { reason: "not planned" });
    assert.match(
      await fs.readFile(path.join(root, "issues", "1", "issue.md"), "utf8"),
      /state: "closed"\nlabels: \["flow:feature"\]\nparent: null\nblockedBy: \[\]\ncreatedAt: ".+Z"\nclosedAt: ".+Z"\ncloseReason: "not planned"/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("createTracker: local uses the shared git common dir", async () => {
  const repositoryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "local-tracker-repo-"));
  const worktree = path.join(repositoryRoot, "worktree");
  await fs.mkdir(path.join(repositoryRoot, ".git"), { recursive: true });
  await fs.mkdir(worktree);
  await fs.writeFile(
    path.join(worktree, ".git"),
    `gitdir: ${path.join(repositoryRoot, ".git", "worktrees", "flow-1")}\n`,
  );

  try {
    const calls = [];
    const git = async (args, options = {}) => {
      calls.push({ args, options });
      assert.deepEqual(options, { cwd: worktree });
      return `${path.join(repositoryRoot, ".git")}\n`;
    };
    const created = await createTracker("local", { cwd: worktree, git }).createIssue({
      title: "shared",
      body: "body",
    });
    assert.equal(created.number, 1);
    assert.deepEqual(calls, [{ args: ["rev-parse", "--git-common-dir"], options: { cwd: worktree } }]);
    assert.equal(
      await fs.readFile(path.join(repositoryRoot, ".git", "flow", "next-id"), "utf8"),
      "2\n",
    );
  } finally {
    await fs.rm(repositoryRoot, { recursive: true, force: true });
  }
});

test("local tracker: a stale lock older than 30 seconds is reclaimed", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "local-tracker-"));
  const local = localTracker({ root });
  const lock = path.join(root, "lock");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(lock);
  const stale = new Date(Date.now() - 31_000);
  await fs.utimes(lock, stale, stale);

  try {
    const created = await local.createIssue({ title: "after stale lock", body: "" });
    assert.equal(created.number, 1);
    assert.equal(await fs.access(lock).then(() => "exists", () => "removed"), "removed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("local tracker: the main checkout and a worktree share one root", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "local-tracker-worktree-"));
  const main = path.join(base, "repository");
  const worktree = path.join(base, "worktree");

  try {
    await fs.mkdir(main);
    await runGit(main, ["init", "--initial-branch=main"]);
    await runGit(main, ["config", "user.name", "Test"]);
    await runGit(main, ["config", "user.email", "test@example.test"]);
    await fs.writeFile(path.join(main, "README.md"), "# fixture\n");
    await runGit(main, ["add", "README.md"]);
    await runGit(main, ["commit", "-m", "fixture"]);
    await runGit(main, ["worktree", "add", "--detach", worktree, "main"]);

    const git = async (args, options = {}) => runGit(options.cwd, args);
    const mainTracker = createTracker("local", { cwd: main, git });
    const worktreeTracker = createTracker("local", { cwd: worktree, git });
    const created = await mainTracker.createIssue({ title: "shared", body: "shared body" });
    const issue = await worktreeTracker.getIssue(created.number);
    assert.equal(issue.title, "shared");
    assert.equal(issue.body, "shared body");
    assert.equal(await fs.readFile(path.join(main, ".git", "flow", "next-id"), "utf8"), "2\n");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
