import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs/promises";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { filesTracker, isLockRenameContention, withLock } from "../skills/flow/tracker-files.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { createTracker } from "../skills/flow/tracker.mjs";
import { githubTracker } from "../skills/flow/tracker-github.mjs";
import { defineTrackerContractTests } from "./tracker-contract-cases.mjs";

const execFile = promisify(execFileCallback);

const concurrentChild = (body) => `
import { filesTracker } from ${JSON.stringify(pathToFileURL(path.resolve("skills/flow/tracker-files.mjs")).href)};
const [root, count, prefix] = process.argv.slice(1);
const tracker = filesTracker({ root });
${body}
`;

const CONCURRENT_COMMENT_CHILD = concurrentChild(`
for (let index = 0; index < Number(count); index += 1) {
  await tracker.addComment(1, \`\${prefix}-\${index}\`);
}
`);

const CONCURRENT_LOCK_CHILD = concurrentChild(`
for (let index = 0; index < Number(count); index += 1) {
  const issue = await tracker.createIssue({ title: \`\${prefix}-\${index}\`, body: "" });
  await tracker.setLabels(issue.number, { add: [prefix] });
}
`);

async function runGit(cwd, args) {
  return (await execFile("git", args, { cwd, encoding: "utf8" })).stdout;
}

const repository = await trackedMkdtemp(path.join(os.tmpdir(), "file-tracker-contract-"));
await runGit(repository, ["init", "--initial-branch=main"]);
const tracker = filesTracker({ root: path.join(repository, ".git", "flow") });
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
  name: "file tracker",
  tracker,
  writable: true,
  urlPattern: /^\/flow issue show \d+$/,
  fixture: {
    kind: "files",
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

const githubState = fakeGithub({
  owner: "o",
  name: "r",
  issues: [
    {
      number: 1,
      title: "Flow contract",
      body: "Flow body",
      labels: ["flow:feature", "flow:active"],
      comments: [
        {
          id: 101,
          body: "first",
          createdAt: "2026-12-21T00:00:00Z",
          url: "https://github.com/o/r/issues/1#issuecomment-101",
        },
        {
          id: 102,
          body: "second",
          createdAt: "2026-12-21T00:01:00Z",
          url: "https://github.com/o/r/issues/1#issuecomment-102",
        },
      ],
    },
    { number: 2, title: "blocker", body: "blocker body" },
    {
      number: 3,
      title: "open ticket",
      body: "open ticket body",
      labels: ["flow:active"],
      parent: 1,
      blockedBy: [2],
    },
    {
      number: 4,
      title: "closed ticket",
      body: "closed ticket body",
      labels: ["flow:done"],
      parent: 1,
      state: "CLOSED",
    },
  ],
  pulls: [],
});
const githubStateDir = await trackedMkdtemp(path.join(os.tmpdir(), "github-tracker-contract-"));
const githubApiTracker = githubTracker({
  gh: githubState.gh,
  git: githubState.git,
  fetch: githubState.fetch,
  stateDir: githubStateDir,
  now: () => 1_000,
});

defineTrackerContractTests({
  name: "github api tracker",
  tracker: githubApiTracker,
  writable: true,
  urlPattern: /^https:\/\/github\.com\/o\/r\/(issues|pull)\/\d+(#issuecomment-\d+)?$/,
  fixture: {
    kind: "github",
    supportsPullRequests: true,
    flowId: 1,
    issueWithComments: 1,
    openLabel: "flow:active",
    closedLabel: "flow:done",
    flowLabel: "flow:feature",
    missingNumber: 999,
    refPattern: /^https:\/\/github\.com\/o\/r\/issues\/1$/,
  },
});

test.after(async () => {
  await fs.rm(repository, { recursive: true, force: true });
});

test("file tracker: file layout and front matter are human-readable", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "file-tracker-"));
  const file = filesTracker({ root });

  try {
    const issue = await file.createIssue({
      title: "标题",
      body: "正文",
      labels: ["flow:feature"],
    });
    await file.addComment(issue.number, "评论");
    await file.editComment("1/0001", "评论（已修改）");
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
    assert.deepEqual(await file.ensureLabels(["flow:active"]), []);
    await file.check();
    await file.closeIssue(issue.number, { reason: "not planned" });
    assert.match(
      await fs.readFile(path.join(root, "issues", "1", "issue.md"), "utf8"),
      /state: "closed"\nlabels: \["flow:feature"\]\nparent: null\nblockedBy: \[\]\ncreatedAt: ".+Z"\nclosedAt: ".+Z"\ncloseReason: "not planned"/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("createTracker: files uses the shared git common dir", async () => {
  const repositoryRoot = await trackedMkdtemp(path.join(os.tmpdir(), "file-tracker-repo-"));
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
    const created = await createTracker("files", { cwd: worktree, git }).createIssue({
      title: "shared",
      body: "body",
    });
    assert.equal(created.number, 1);
    assert.deepEqual(calls, [
      { args: ["rev-parse", "--git-common-dir"], options: { cwd: worktree } },
      {
        args: ["for-each-ref", "--format=%(refname)", "refs/heads/flow-*", "refs/remotes/origin/flow-*"],
        options: { cwd: worktree },
      },
      { args: ["log", "--format=%B", "HEAD"], options: { cwd: worktree } },
    ]);
    assert.equal(
      await fs.readFile(path.join(repositoryRoot, ".git", "flow", "next-id"), "utf8"),
      "2\n",
    );
  } finally {
    await fs.rm(repositoryRoot, { recursive: true, force: true });
  }
});

test("file tracker: a stale lock older than 30 seconds is reclaimed", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "file-tracker-"));
  const file = filesTracker({ root });
  const lock = path.join(root, "lock");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(lock);
  const stale = new Date(Date.now() - 31_000);
  await fs.utimes(lock, stale, stale);

  try {
    const created = await file.createIssue({ title: "after stale lock", body: "" });
    assert.equal(created.number, 1);
    assert.equal(await fs.access(lock).then(() => "exists", () => "removed"), "removed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file tracker: a stale lock that carries a holder token is reclaimed", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "file-tracker-token-"));
  const file = filesTracker({ root });
  const lock = path.join(root, "lock");
  await fs.mkdir(lock);
  await fs.writeFile(path.join(lock, "token"), "crashed-holder");
  const stale = new Date(Date.now() - 31_000);
  await fs.utimes(lock, stale, stale);

  try {
    const created = await file.createIssue({ title: "after stale lock", body: "" });
    assert.equal(created.number, 1);
    assert.equal(await fs.access(lock).then(() => "exists", () => "removed"), "removed");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file tracker lock: a reclaimer that grabs a replaced lock puts it back and waits", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "file-tracker-race-"));
  const lock = path.join(root, "lock");
  const events = [];
  let markAInside;
  const aInside = new Promise((resolve) => {
    markAInside = resolve;
  });
  await fs.mkdir(lock);
  await fs.writeFile(path.join(lock, "token"), "old-stale-token");
  const stale = new Date(Date.now() - 31_000);
  await fs.utimes(lock, stale, stale);

  try {
    let aRun;
    const bRun = withLock(
      root,
      () => {
        events.push("B-inside");
      },
      {
        // 在 B 读完旧锁标识之后、rename 之前，A 回收旧锁并持有新锁：B 接下来的 rename
        // 拿到的必须是 A 的新锁，核对不过就要放回去并等 A 释放。
        beforeReclaim: async () => {
          aRun = withLock(root, async () => {
            events.push("A-inside");
            markAInside();
            await new Promise((resolve) => setTimeout(resolve, 80));
            events.push("A-done");
          });
          await aInside;
        },
      },
    );
    await bRun;
    await aRun;

    assert.deepEqual(events, ["A-inside", "A-done", "B-inside"]);
    assert.deepEqual(await fs.readdir(root), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file tracker lock: NTFS rename errors are contention only when the lock exists", () => {
  assert.equal(isLockRenameContention("EPERM", true), true);
  assert.equal(isLockRenameContention("EACCES", true), true);
  assert.equal(isLockRenameContention("EEXIST", true), true);
  assert.equal(isLockRenameContention("ENOTEMPTY", true), true);

  assert.equal(isLockRenameContention("EPERM", false), false);
  assert.equal(isLockRenameContention("EPERM", null), false);
  assert.equal(isLockRenameContention("EEXIST", false), false);
  assert.equal(isLockRenameContention("EIO", true), false);
});

test("file tracker lock: release never removes a lock owned by someone else", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "file-tracker-release-"));
  const lock = path.join(root, "lock");

  try {
    await withLock(root, async () => {
      // 模拟持锁期间锁被误换：释放时只允许删自己的锁。
      await fs.rename(lock, path.join(root, "lock.saved"));
      await fs.mkdir(lock);
      await fs.writeFile(path.join(lock, "token"), "someone-else");
    });
    assert.equal(await fs.readFile(path.join(lock, "token"), "utf8"), "someone-else");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file tracker: the main checkout and a worktree share one root", async () => {
  const base = await trackedMkdtemp(path.join(os.tmpdir(), "file-tracker-worktree-"));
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
    const mainTracker = createTracker("files", { cwd: main, git });
    const worktreeTracker = createTracker("files", { cwd: worktree, git });
    const created = await mainTracker.createIssue({ title: "shared", body: "shared body" });
    const issue = await worktreeTracker.getIssue(created.number);
    assert.equal(issue.title, "shared");
    assert.equal(issue.body, "shared body");
    assert.equal(await fs.readFile(path.join(main, ".git", "flow", "next-id"), "utf8"), "2\n");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("file tracker: concurrent processes appending comments do not lose data", { timeout: 30_000 }, async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "file-tracker-concurrent-"));
  const tracker = filesTracker({ root });
  const processes = 8;
  const commentsPerProcess = 20;
  await tracker.createIssue({ title: "concurrent comments", body: "" });

  try {
    const runs = await Promise.allSettled(
      Array.from({ length: processes }, (_, processIndex) =>
        execFile(
          process.execPath,
          ["--input-type=module", "-e", CONCURRENT_COMMENT_CHILD, root, String(commentsPerProcess), `p${processIndex}`],
          { cwd: process.cwd() },
        ),
      ),
    );
    const failures = runs.filter((run) => run.status === "rejected");
    const shown = await tracker.getIssue(1);
    const bodies = shown.comments.map(({ body }) => body);

    assert.deepEqual(failures.map(({ reason }) => reason.message).slice(0, 3), []);
    assert.equal(bodies.length, processes * commentsPerProcess);
    assert.equal(new Set(bodies).size, processes * commentsPerProcess);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file tracker: concurrent processes taking the shared lock do not fail", { timeout: 30_000 }, async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "file-tracker-lock-"));
  const tracker = filesTracker({ root });
  const processes = 6;
  const issuesPerProcess = 30;

  try {
    const runs = await Promise.allSettled(
      Array.from({ length: processes }, (_, processIndex) =>
        execFile(
          process.execPath,
          ["--input-type=module", "-e", CONCURRENT_LOCK_CHILD, root, String(issuesPerProcess), `p${processIndex}`],
          { cwd: process.cwd() },
        ),
      ),
    );
    const failures = runs.filter((run) => run.status === "rejected");
    const issues = await tracker.listIssues({ state: "all" });
    const labels = issues.flatMap(({ labels: issueLabels }) => issueLabels);

    assert.deepEqual(
      failures.map(({ reason }) => String(reason.stderr ?? reason.message).split("\n").slice(0, 2)),
      [],
    );
    assert.equal(issues.length, processes * issuesPerProcess);
    assert.equal(labels.length, processes * issuesPerProcess);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
