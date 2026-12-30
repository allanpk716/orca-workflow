import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { filesTracker } from "../skills/flow/tracker-files.mjs";
import { createTracker } from "../skills/flow/tracker.mjs";
import { flowTempPaths } from "../skills/flow/state.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";
import {
  MATTPCCOCK_SKILLS,
  collectSnapshot,
  collectStatus,
  decideNext,
  dispatchTemplateValues,
  globalWorkerUsage,
  markQueued,
  mergeFlow,
  parseRoutes,
  progressReport,
  renderDispatchSpec,
  resumeFlow,
  runStart,
  statusModel,
  statusFlows,
  watchStatus,
} from "../skills/flow/flowctl.mjs";

const exec = promisify(execFile);
const flowctlPath = fileURLToPath(new URL("../skills/flow/flowctl.mjs", import.meta.url));

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "flow-file-state-"));
process.env.XDG_STATE_HOME = testState;
process.env.FLOW_TEMP_ROOT = path.join(testState, "flow-temp");

async function git(args, cwd) {
  // statusModel 的版本检查不走网络（#161）：ls-remote 一律返回空 tag 列表。
  if (args[0] === "ls-remote") return "";
  const { stdout } = await exec("git", args, { cwd });
  return stdout;
}

const runGit = (...args) => git(...args);

async function repository(kind = "local", defaultBranch = "main") {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-file-"));
  await git(["init", `--initial-branch=${defaultBranch}`], root);
  await git(["config", "user.name", "Test User"], root);
  await git(["config", "user.email", "test@example.invalid"], root);
  await git(["config", "flow.tracker", kind], root);
  await fs.writeFile(path.join(root, "README.md"), "# fixture\n");
  await git(["add", "."], root);
  await git(["commit", "--message", "initial"], root);
  return root;
}

async function originRepositoryAt(directory, kind = "local") {
  const origin = path.join(directory, "origin.git");
  const root = path.join(directory, "clone");
  await git(["init", "--bare", "--initial-branch=main", origin], directory);
  await git(["clone", origin, root], directory).catch(() => {});
  await git(["config", "user.name", "Test User"], root);
  await git(["config", "user.email", "test@example.invalid"], root);
  await git(["config", "flow.tracker", kind], root);
  await fs.writeFile(path.join(root, "README.md"), "# fixture\n");
  await git(["add", "."], root);
  await git(["commit", "--message", "initial"], root);
  await git(["push", "-u", "origin", "main"], root);
  return root;
}

async function originRepository(kind = "local") {
  return originRepositoryAt(await trackedMkdtemp(path.join(os.tmpdir(), "flow-file-origin-")), kind);
}

async function preflightEnvironment(root, { oldGit = false } = {}) {
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const config = path.join(root, "config");
  const routes = path.join(config, "routes");
  const upstream = path.join(home, ".agents", "mattpocock-skills");
  await Promise.all([
    fs.mkdir(path.join(home, ".claude", "skills"), { recursive: true }),
    fs.mkdir(path.join(home, ".agents", "skills"), { recursive: true }),
    fs.mkdir(upstream, { recursive: true }),
    fs.mkdir(bin, { recursive: true }),
    fs.mkdir(config, { recursive: true }),
  ]);
  await fs.symlink(path.resolve("skills/flow"), path.join(home, ".claude", "skills", "flow"));
  await fs.symlink(path.resolve("skills/flow"), path.join(home, ".agents", "skills", "flow"));
  for (const name of MATTPCCOCK_SKILLS) {
    await fs.mkdir(path.join(upstream, name), { recursive: true });
    await fs.symlink(path.join(upstream, name), path.join(home, ".agents", "skills", name));
  }
  await fs.writeFile(routes, ROUTE_TABLE_TEXT, "utf8");
  await fs.writeFile(path.join(bin, "gh"), "#!/bin/sh\necho 'unexpected gh call' >&2\nexit 99\n");
  await fs.writeFile(
    path.join(bin, "orca"),
    [
      "#!/bin/sh",
      'case "$1:$2" in',
      `agent:installed) echo '{"ok":true,"result":{"agents":[{"id":"claude"}]}}' ;;`,
      'agent:models)',
      '  case "$*" in',
      '    "agent models --agent claude --json")',
      '      echo \'{"ok":true,"result":{"agent":"claude","models":[{"id":"sonnet","efforts":[{"value":"low"},{"value":"medium"},{"value":"high"}]},{"id":"opus","efforts":[{"value":"low"},{"value":"medium"},{"value":"high"}]}]}}\' ;;',
      '    *) exit 3 ;;',
      '  esac',
      '  ;;',
      `repo:show) echo '{"ok":true,"result":{}}' ;;`,
      `orchestration:run-current) echo '{"ok":true,"result":{"runId":"run_1"}}' ;;`,
      `orchestration:run-list) echo '{"ok":true,"result":{"runs":[]}}' ;;`,
      `orchestration:task-list) echo '{"ok":true,"result":{"tasks":[]}}' ;;`,
      `orchestration:worker-list) echo '{"ok":true,"result":{"workers":[]}}' ;;`,
      `orchestration:gate-list) echo '{"ok":true,"result":{"gates":[]}}' ;;`,
      "*) exit 2 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  if (oldGit) {
    await fs.writeFile(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        'if [ "$*" = "--version" ]; then echo "git version 2.37.0"; exit 0; fi',
        'if [ "$*" = "config --show-scope --get flow.tracker" ]; then echo "local local"; exit 0; fi',
        'if [ "$*" = "rev-parse --show-toplevel" ]; then printf \'%s\\n\' "$PREFLIGHT_ROOT"; exit 0; fi',
        'if [ "$*" = "rev-parse --git-common-dir" ]; then printf \'%s/.git\\n\' "$PREFLIGHT_ROOT"; exit 0; fi',
        'if [ "$*" = "config user.name" ]; then echo "Test User"; exit 0; fi',
        'if [ "$*" = "config user.email" ]; then echo "test@example.invalid"; exit 0; fi',
        'if [ "$*" = "remote get-url origin" ]; then exit 1; fi',
        "exit 0",
        "",
      ].join("\n"),
    );
  }
  for (const name of ["gh", "orca", ...(oldGit ? ["git"] : [])]) await fs.chmod(path.join(bin, name), 0o755);
  return {
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: config,
      FLOW_ROUTES_FILE: routes,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      PREFLIGHT_ROOT: root,
      GIT_CONFIG_GLOBAL: path.join(root, "empty-git-config"),
      GIT_CONFIG_NOSYSTEM: "1",
    },
  };
}

async function readyRepository(conflict, stage = "review") {
  const root = await repository();
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  await tracker.createIssue({
    title: "文件模式",
    body: "<!-- flow:base-branch=main -->",
    labels: ["flow:feature", "flow:ready", `stage:${stage}`],
  });
  await git(["switch", "-c", "flow-1"], root);
  await fs.writeFile(path.join(root, "README.md"), conflict ? "# branch\n" : "# branch\nnew\n");
  await git(["add", "."], root);
  await git(["commit", "--message", "ticket #1 Refs #1: done"], root);
  if (conflict) {
    await git(["switch", "main"], root);
    await fs.writeFile(path.join(root, "README.md"), "# main\n");
    await git(["add", "."], root);
    await git(["commit", "--message", "base moves"], root);
  }
  return root;
}

async function masterReadyRepository(markerInComment) {
  const root = await repository("local", "master");
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  await tracker.createIssue({
    title: "master 仓库",
    body: "",
    labels: ["flow:feature", "flow:ready", "stage:review"],
  });
  if (markerInComment) await tracker.addComment(1, "<!-- flow:base-branch=master -->");
  await git(["switch", "-c", "flow-1"], root);
  await fs.writeFile(path.join(root, "README.md"), "# master\nnew\n");
  await git(["add", "."], root);
  await git(["commit", "--message", "ticket #1 Refs #1: done"], root);
  await git(["switch", "master"], root);
  return { root, tracker };
}

async function mergeableRepository() {
  const root = await repository();
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  await tracker.createIssue({
    title: "文件模式",
    body: "<!-- flow:base-branch=main -->",
    labels: ["flow:feature", "flow:ready", "stage:review"],
  });
  await tracker.createIssue({
    title: "放弃的票",
    body: "后来不需要了",
    labels: ["flow:skipped"],
    parent: 1,
  });
  await git(["switch", "-c", "flow-1"], root);
  await fs.writeFile(path.join(root, "local.txt"), "local\n");
  await git(["add", "."], root);
  await git(["commit", "--message", "ticket #1 Refs #1: done"], root);
  await git(["switch", "main"], root);
  return { root, tracker };
}

async function finishingRepository() {
  const root = await repository();
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  await tracker.createIssue({
    title: "文件模式",
    body: "<!-- flow:base-branch=main -->",
    labels: ["flow:feature", "flow:active", "stage:review"],
  });
  await tracker.addComment(1, "<!-- flow:review round=1 findings=0 tradeoff=no -->\n审查通过");
  await git(["switch", "-c", "flow-1"], root);
  await fs.writeFile(path.join(root, "local.txt"), "local\n");
  await git(["add", "."], root);
  await git(["commit", "--message", "ticket #1 Refs #1: done"], root);
  await git(["switch", "main"], root);
  return { root, tracker };
}

async function rebaseRepository() {
  const root = await originRepository();
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  await tracker.createIssue({
    title: "文件模式",
    body: "<!-- flow:base-branch=main -->",
    labels: ["flow:feature", "flow:active", "stage:pr"],
  });
  const worktree = path.join(root, "flow-1");
  await git(["worktree", "add", worktree, "-b", "flow-1"], root);
  await fs.writeFile(path.join(worktree, "local.txt"), "local\n");
  await git(["add", "."], worktree);
  await git(["commit", "--message", "ticket #1 Refs #1: done"], worktree);
  return root;
}

async function advanceOrigin(root) {
  const second = path.join(path.dirname(root), "second");
  await git(["clone", path.join(path.dirname(root), "origin.git"), second], path.dirname(root));
  await git(["config", "user.name", "Upstream User"], second);
  await git(["config", "user.email", "upstream@example.invalid"], second);
  await fs.writeFile(path.join(second, "upstream.txt"), "upstream\n");
  await git(["add", "."], second);
  await git(["commit", "--message", "upstream change"], second);
  await git(["push", "origin", "main"], second);
}

async function halfMergedRepository() {
  const { root, tracker } = await mergeableRepository();
  await git(["switch", "main"], root);
  await git(["merge", "--squash", "flow-1"], root);
  await git(["commit", "--message", "文件模式 (#1)\n\nRefs #1\n\n放下的票：\n- #2 放弃的票"], root);
  return { root, tracker };
}

async function dispatchEnvironment(root, gitLog) {
  const specLog = path.join(root, "spec.log");
  const bin = path.join(root, "dispatch-bin");
  const workerStart =
    '{"ok":true,"result":{"runId":"run_1","taskId":"task_1","dispatchId":"ctx_1"}}';
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, "gh"), "#!/bin/sh\necho 'unexpected gh call' >&2\nexit 99\n");
  await fs.writeFile(
    path.join(bin, "orca"),
    [
      "#!/bin/sh",
      'case "$1:$2" in',
      `orchestration:run-current) echo '{"ok":true,"result":{"runId":"run_1"}}' ;;`,
      `orchestration:worker-start) cat > "$SPEC_LOG"; echo '${workerStart}' ;;`,
      "*) exit 2 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await fs.writeFile(
    path.join(bin, "git"),
    [
      "#!/bin/sh",
      'printf \'%s\\n\' "$*" >> "$GIT_LOG"',
      'exec /usr/bin/git "$@"',
      "",
    ].join("\n"),
  );
  for (const name of ["gh", "orca", "git"]) await fs.chmod(path.join(bin, name), 0o755);
  const routes = path.join(root, "dispatch-routes");
  await fs.writeFile(routes, ROUTE_TABLE_TEXT, "utf8");
  return {
    ...process.env,
    HOME: path.join(root, "dispatch-home"),
    XDG_CONFIG_HOME: path.join(root, "dispatch-config"),
    XDG_STATE_HOME: path.join(root, "dispatch-state"),
    FLOW_ROUTES_FILE: routes,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    GIT_LOG: gitLog,
    SPEC_LOG: specLog,
  };
}

function fakeOrca(root, calls, selectors = null) {
  return async (command, args) => {
    calls.push({ command, args });
    if (command === "repo" && args[0] === "show") {
      const selector = args[args.indexOf("--repo") + 1];
      if (selectors === null || selectors.has(selector)) return {};
      const error = new Error(`repo_not_found: ${selector}`);
      error.code = "repo_not_found";
      throw error;
    }
    if (command === "repo" && args[0] === "list") {
      return {
        repos: [...(selectors ?? [])].map((selector) => ({ path: selector.slice("path:".length) })),
      };
    }
    if (command !== "worktree" || args[0] !== "create") return {};
    const value = (flag) => args[args.indexOf(flag) + 1];
    const worktree = path.join(root, value("--name"));
    await git(["worktree", "add", worktree, "-b", value("--branch"), value("--base-branch")], root);
    return { worktree };
  };
}

async function captureStart(root, kind = "files", { cwd = root, orca, git: gitImpl = git } = {}) {
  const calls = { orca: [], launch: [] };
  const gitCalls = [];
  const gitInvocations = [];
  const gitIo = async (args, options = {}) => {
    const invocationCwd = options.cwd ?? cwd;
    gitCalls.push(args.join(" "));
    gitInvocations.push({ args: args.join(" "), cwd: invocationCwd });
    return gitImpl(args, invocationCwd);
  };
  const launch = async (...args) => {
    calls.launch.push(args);
  };
  const originalLog = console.log;
  const originalWrite = process.stdout.write.bind(process.stdout);
  const lines = [];
  console.log = (...values) => lines.push(values.map(String).join(" "));
  process.stdout.write = (value) => {
    lines.push(String(value));
    return true;
  };
  try {
    await runStart("feature", ["加一个文件模式开关"], {
      trackerSetting: { kind, scope: "local" },
      git: gitIo,
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: orca ?? fakeOrca(root, calls.orca),
      launch,
      preflight: async () => ({ routes: parseRoutes(ROUTE_TABLE_TEXT), root, text: ROUTE_TABLE_TEXT }),
    });
  } finally {
    console.log = originalLog;
    process.stdout.write = originalWrite;
  }
  return { calls, gitCalls, gitInvocations, lines };
}

test("file mode start creates a Flow issue and worktree without GitHub", async () => {
  const root = await repository("files");
  try {
    const { calls, gitCalls, lines } = await captureStart(root);
    const commonDir = path.resolve(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
    const issue = await fs.readFile(path.join(commonDir, "flow", "issues", "1", "issue.md"), "utf8");
    const nextId = await fs.readFile(path.join(commonDir, "flow", "next-id"), "utf8");
    const worktrees = await git(["worktree", "list", "--porcelain"], root);

    assert.equal(nextId, "2\n");
    assert.match(issue, /^---\n/);
    assert.match(issue, /labels: \["flow:feature","flow:active","stage:design"\]/);
    assert.match(worktrees, /branch refs\/heads\/flow-1/);
    assert.deepEqual(calls.launch, [
      [1, "/flow issue show 1", path.join(await fs.realpath(root), "flow-1"), parseRoutes(ROUTE_TABLE_TEXT)],
    ]);
    assert.equal(lines.includes("Issue: /flow issue show 1"), true);
    assert.equal(gitCalls.includes("fetch origin main"), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file tracker continues numbering from git history on its first issue", async () => {
  const root = await repository("files");
  try {
    await git(["branch", "flow-7"], root);
    await git(["update-ref", "refs/remotes/origin/flow-9", "HEAD"], root);
    await fs.writeFile(path.join(root, "old-work.md"), "old\n");
    await git(["add", "old-work.md"], root);
    await git(["commit", "--message", "Finish old Flow (#114)"], root);

    const injectedGit = (args, options = {}) => git(args, options.cwd ?? root);
    const issue = await createTracker("files", { cwd: root, git: injectedGit }).createIssue({
      title: "Continue after GitHub history",
      body: "body",
    });

    assert.equal(issue.number, 115);
    assert.equal(issue.url, "/flow issue show 115");
    assert.equal(await fs.readFile(path.join(root, ".git", "flow", "next-id"), "utf8"), "116\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file tracker keeps an existing next-id despite git history", async () => {
  const root = await repository("files");
  try {
    await git(["branch", "flow-7"], root);
    await fs.writeFile(path.join(root, "old-work.md"), "old\n");
    await git(["add", "old-work.md"], root);
    await git(["commit", "--message", "Finish old Flow (#114)"], root);
    await fs.mkdir(path.join(root, ".git", "flow"), { recursive: true });
    await fs.writeFile(path.join(root, ".git", "flow", "next-id"), "20\n");

    const injectedGit = (args, options = {}) => git(args, options.cwd ?? root);
    const issue = await createTracker("files", { cwd: root, git: injectedGit }).createIssue({
      title: "Keep the existing counter",
      body: "body",
    });

    assert.equal(issue.number, 20);
    assert.equal(await fs.readFile(path.join(root, ".git", "flow", "next-id"), "utf8"), "21\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode start continues after GitHub history when switching trackers", async () => {
  const root = await repository("github");
  try {
    await git(["branch", "flow-7"], root);
    await fs.writeFile(path.join(root, "old-work.md"), "old\n");
    await git(["add", "old-work.md"], root);
    await git(["commit", "--message", "Finish old Flow (#114)"], root);
    await git(["config", "flow.tracker", "files"], root);

    const { lines } = await captureStart(root);
    const commonDir = path.resolve(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
    const issue = await fs.readFile(path.join(commonDir, "flow", "issues", "115", "issue.md"), "utf8");
    const nextId = await fs.readFile(path.join(commonDir, "flow", "next-id"), "utf8");
    const worktrees = await git(["worktree", "list", "--porcelain"], root);
    const branch = await git(["branch", "--list", "flow-115"], root);

    assert.equal(nextId, "116\n");
    assert.match(issue, /labels: \["flow:feature","flow:active","stage:design"\]/);
    assert.match(worktrees, /branch refs\/heads\/flow-115/);
    assert.equal(branch.trim(), "+ flow-115");
    assert.equal(lines.includes("Issue: /flow issue show 115"), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode start with an origin fast-forwards the local base and branches from it", async () => {
  const root = await originRepository();
  try {
    await advanceOrigin(root);
    const { calls, gitCalls } = await captureStart(root);
    const create = calls.orca.find((entry) => entry.args[0] === "create");
    const base = create.args[create.args.indexOf("--base-branch") + 1];

    assert.equal(base, "main");
    assert.equal(gitCalls.includes("fetch origin main"), true);
    assert.equal(gitCalls.includes("merge --ff-only origin/main"), true);
    assert.equal(
      (await git(["rev-parse", "main"], root)).trim(),
      (await git(["rev-parse", "origin/main"], root)).trim(),
    );
    assert.equal(await fs.readFile(path.join(root, "flow-1", "upstream.txt"), "utf8"), "upstream\n");
  } finally {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
});

test("file mode start creates a missing local base branch from origin", async () => {
  const root = await originRepository();
  try {
    await advanceOrigin(root);
    await git(["switch", "-c", "dev"], root);
    await git(["branch", "-D", "main"], root);
    const { calls, gitCalls } = await captureStart(root);
    const create = calls.orca.find((entry) => entry.args[0] === "create");
    const base = create.args[create.args.indexOf("--base-branch") + 1];

    assert.equal(base, "main");
    assert.equal(gitCalls.includes("branch main origin/main"), true);
    assert.equal(
      (await git(["rev-parse", "main"], root)).trim(),
      (await git(["rev-parse", "origin/main"], root)).trim(),
    );
    assert.equal(await fs.readFile(path.join(root, "flow-1", "upstream.txt"), "utf8"), "upstream\n");
  } finally {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
});

test("file mode start refuses when the local base cannot fast-forward to origin", async () => {
  const root = await originRepository();
  try {
    await advanceOrigin(root);
    await fs.writeFile(path.join(root, "local-only.txt"), "local\n");
    await git(["add", "."], root);
    await git(["commit", "--message", "local divergence"], root);
    await assert.rejects(
      () => captureStart(root),
      /本地 base 分支 main 不能快进到 origin\/main；下一步：先处理本地与远程的分叉，再重试/,
    );
    assert.equal((await git(["log", "-1", "--format=%B"], root)).trim(), "local divergence");
  } finally {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
});

test("file mode start from a linked worktree uses the main checkout", async () => {
  const root = await originRepository();
  try {
    await advanceOrigin(root);
    const linked = path.join(path.dirname(root), "workspaces", "guillemot");
    await git(["worktree", "add", linked, "-b", "feature"], root);
    const { calls, gitInvocations } = await captureStart(root, "files", { cwd: linked });
    const create = calls.orca.find((entry) => entry.args[0] === "create");
    const repo = create.args[create.args.indexOf("--repo") + 1];
    const merge = gitInvocations.find(
      ({ args, cwd }) => args === "merge --ff-only origin/main" && cwd === root,
    );

    assert.equal(repo, `path:${root}`);
    assert.ok(merge !== undefined);
    assert.equal(await fs.readFile(path.join(root, "flow-1", "upstream.txt"), "utf8"), "upstream\n");
  } finally {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
});

test("file mode start passes the registered repo path to worktree create", async () => {
  const outer = await trackedMkdtemp(path.join(os.tmpdir(), "flow-file-symlink-"));
  try {
    await fs.mkdir(path.join(outer, "phys"), { recursive: true });
    const root = await originRepositoryAt(path.join(outer, "phys"));
    await fs.symlink(path.join(outer, "phys"), path.join(outer, "link"));
    const registered = path.join(outer, "link", "clone");
    const calls = { orca: [], launch: [] };
    const orca = fakeOrca(root, calls.orca, new Set([`path:${registered}`]));
    await captureStart(root, "files", { orca });
    const create = calls.orca.find((entry) => entry.args[0] === "create");
    const repo = create.args[create.args.indexOf("--repo") + 1];

    assert.equal(repo, `path:${registered}`);
    assert.equal(calls.orca.some((entry) => entry.args[0] === "list"), true);
    await fs.stat(path.join(root, "flow-1"));
  } finally {
    await fs.rm(outer, { recursive: true, force: true });
  }
});

test("file mode start fast-forwards a base branch held by another worktree in that worktree", async () => {
  const root = await originRepository();
  try {
    await advanceOrigin(root);
    await git(["switch", "-c", "dev"], root);
    const holder = path.join(path.dirname(root), "mainwt");
    await git(["worktree", "add", holder, "main"], root);
    const { gitInvocations } = await captureStart(root);
    const merge = gitInvocations.find(
      ({ args, cwd }) => args === "merge --ff-only origin/main" && cwd === realpathSync(holder),
    );

    assert.ok(merge !== undefined);
    assert.equal(
      (await git(["rev-parse", "main"], holder)).trim(),
      (await git(["rev-parse", "origin/main"], holder)).trim(),
    );
    assert.equal(await fs.readFile(path.join(root, "flow-1", "upstream.txt"), "utf8"), "upstream\n");
  } finally {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
});

test("file mode start fast-forwards a held base branch without parsing git's refusal text", async () => {
  const root = await originRepository();
  try {
    await advanceOrigin(root);
    await git(["switch", "-c", "dev"], root);
    const holder = path.join(path.dirname(root), "mainwt");
    await git(["worktree", "add", holder, "main"], root);
    // 中文 locale 的 git 拒绝 branch -f 时没有 "cannot force update" 字样；
    // 找持有 base 的 worktree 不能依赖解析这条报错文案。
    const chineseRefusalGit = async (args, cwd) => {
      if (args[0] === "branch" && args[1] === "-f")
        throw new Error("致命错误：无法强制更新被工作区 'mainwt' 所使用的分支 'main'");
      return git(args, cwd);
    };
    const { gitCalls, gitInvocations } = await captureStart(root, "files", { git: chineseRefusalGit });
    const merge = gitInvocations.find(
      ({ args, cwd }) => args === "merge --ff-only origin/main" && cwd === realpathSync(holder),
    );

    assert.equal(gitCalls.includes("branch -f main origin/main"), false);
    assert.ok(merge !== undefined);
    assert.equal(
      (await git(["rev-parse", "main"], holder)).trim(),
      (await git(["rev-parse", "origin/main"], holder)).trim(),
    );
  } finally {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
});

test("file mode start refuses when the worktree holding the base branch is dirty", async () => {
  const root = await originRepository();
  try {
    await advanceOrigin(root);
    await git(["switch", "-c", "dev"], root);
    const holder = path.join(path.dirname(root), "mainwt");
    await git(["worktree", "add", holder, "main"], root);
    await fs.writeFile(path.join(holder, "dirty.txt"), "dirty\n");
    const escapedHolder = realpathSync(holder).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await assert.rejects(
      () => captureStart(root),
      new RegExp(`本地 base 分支 main 不能快进到 origin/main；.*；${escapedHolder} 检出了 main 且有未提交改动，先处理再重试`),
    );
    assert.equal(
      (await git(["rev-parse", "main"], holder)).trim() !==
        (await git(["rev-parse", "origin/main"], holder)).trim(),
      true,
    );
  } finally {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
});

test("file mode start without an origin uses the current branch as base", async () => {
  const root = await repository();
  try {
    await git(["branch", "-m", "trunk"], root);
    const { calls, gitCalls } = await captureStart(root);
    const create = calls.orca.find((entry) => entry.args[0] === "create");
    const base = create.args[create.args.indexOf("--base-branch") + 1];

    assert.equal(base, "trunk");
    assert.equal(gitCalls.includes("fetch origin trunk"), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode adopt labels the Flow issue with separate labels", async () => {
  const root = await repository();
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  const originalLog = console.log;
  const originalWrite = process.stdout.write.bind(process.stdout);
  const lines = [];
  console.log = (...values) => lines.push(values.map(String).join(" "));
  process.stdout.write = (value) => {
    lines.push(String(value));
    return true;
  };
  try {
    await tracker.createIssue({ title: "已有 bug", body: "正文", labels: ["bug"] });
    await runStart("adopt", ["1"], {
      trackerSetting: { kind: "files", scope: "local" },
      git: async (args, options = {}) => git(args, options.cwd ?? root),
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: fakeOrca(root, []),
      launch: async () => {},
      preflight: async () => ({ routes: parseRoutes(ROUTE_TABLE_TEXT), root, text: ROUTE_TABLE_TEXT }),
    });
    const issue = await tracker.getIssue(1);

    assert.deepEqual(issue.labels, ["bug", "flow:fix", "flow:active", "stage:diagnose"]);
    assert.equal(lines.includes("Issue: /flow issue show 1"), true);
  } finally {
    console.log = originalLog;
    process.stdout.write = originalWrite;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode review success finishes without a PR stage", () => {
  const snapshot = {
    flow: { id: 1, kind: "feature", status: "active", stage: "review", title: "文件模式" },
    tickets: [],
    reviews: [{ round: 1, findings: 0, tradeoff: false, url: "/flow issue show 1" }],
    progress: null,
    awaitHumans: [],
    pendingGate: null,
    commits: 1,
    commitRefs: [1],
    fixRounds: [],
    recentCommits: [{ sha: "1234567", subject: "ticket #1 Refs #1: done" }],
    pr: null,
    supportsPullRequests: false,
    gateChoices: [],
    designDone: false,
    changeRequested: false,
    designSessions: [],
    lastEvent: null,
    routes: parseRoutes(ROUTE_TABLE_TEXT),
    run: { id: "run_1" },
    tasks: [],
    baseBranch: "main",
  };

  assert.deepEqual(decideNext(snapshot), { type: "finish" });
});

test("file mode review gate offers merging instead of opening a PR", () => {
  const snapshot = {
    flow: { id: 1, kind: "feature", status: "active", stage: "review", title: "文件模式" },
    tickets: [],
    reviews: [{
      round: 5,
      findings: 1,
      tradeoff: false,
      url: "/flow issue show 1",
      summaries: [{ text: "[次要] 样式问题（修复：小）" }],
    }],
    progress: null,
    awaitHumans: [],
    pendingGate: null,
    commits: 1,
    commitRefs: [1],
    fixRounds: [],
    recentCommits: [{ sha: "1234567", subject: "ticket #1 Refs #1: done" }],
    pr: null,
    supportsPullRequests: false,
    gateChoices: [],
    designDone: false,
    changeRequested: false,
    designSessions: [],
    lastEvent: null,
    routes: parseRoutes(ROUTE_TABLE_TEXT),
    run: { id: "run_1" },
    tasks: [],
    baseBranch: "main",
  };
  const action = decideNext(snapshot);

  assert.equal(action.type, "open_gate");
  assert.equal(action.options[0].label, "带遗留 findings 合并");
  assert.match(action.question, /带遗留 findings 合并/);
});

test("file mode ready status uses merge-tree to choose merge or resume", async () => {
  for (const conflict of [false, true]) {
    const root = await readyRepository(conflict);
    const gitCalls = [];
    try {
      const lines = await collectStatus({
        trackerSetting: { kind: "files", scope: "local" },
        cwd: root,
        cleanup: false,
        git: async (args, options = {}) => {
          gitCalls.push(args.join(" "));
          return git(args, options.cwd ?? root);
        },
        gh: async () => {
          throw new Error("unexpected gh call");
        },
        orca: async () => ({}),
      });
      const action = conflict ? "/flow resume 1" : "/flow merge 1";
      assert.equal(lines.some((line) => line.includes(action)), true, JSON.stringify(lines));
      assert.equal(gitCalls.includes("merge-tree --write-tree main flow-1"), true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("file mode status reads a master base marker from comments", async () => {
  const { root, tracker } = await masterReadyRepository(true);
  const gitCalls = [];
  try {
    const lines = await collectStatus({
      trackerSetting: { kind: "files", scope: "local" },
      cwd: root,
      cleanup: false,
      git: async (args, options = {}) => {
        gitCalls.push(args.join(" "));
        return git(args, options.cwd ?? root);
      },
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async () => ({}),
    });
    const after = await tracker.getIssue(1);

    assert.equal(lines.some((line) => line.includes("/flow merge 1")), true, JSON.stringify(lines));
    assert.equal(lines.some((line) => line.includes("查询失败")), false, JSON.stringify(lines));
    assert.equal(gitCalls.includes("merge-tree --write-tree master flow-1"), true);
    assert.equal(gitCalls.includes("merge-tree --write-tree main flow-1"), false);
    assert.deepEqual(
      after.comments.map((comment) => comment.body),
      ["<!-- flow:base-branch=master -->"],
    );
  } finally {
    // trackedMkdtemp 的 after 钩子负责清理 fixture。
  }
});

test("file mode ready status detects master when no base marker exists", async () => {
  const { root, tracker } = await masterReadyRepository(false);
  const issue = await tracker.getIssue(1);
  const gitCalls = [];
  try {
    const lines = await statusFlows([issue], {
      tracker,
      git: async (args, options = {}) => {
        gitCalls.push(args.join(" "));
        return git(args, options.cwd ?? root);
      },
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async () => ({}),
    });
    const after = await tracker.getIssue(1);

    assert.equal(lines.some((line) => line.includes("/flow merge 1")), true, JSON.stringify(lines));
    assert.equal(lines.some((line) => line.includes("查询失败")), false, JSON.stringify(lines));
    assert.equal(gitCalls.includes("merge-tree --write-tree master flow-1"), true);
    assert.equal(gitCalls.includes("merge-tree --write-tree main flow-1"), false);
    assert.deepEqual(after.comments, []);
    assert.equal(after.body, "");
  } finally {
    // trackedMkdtemp 的 after 钩子负责清理 fixture。
  }
});

test("file mode merge squash-merges, cleans up, and never pushes", async () => {
  const { root, tracker } = await mergeableRepository();
  const gitCalls = [];
  try {
    const lines = await mergeFlow(1, {
      tracker,
      git: async (args, options = {}) => {
        gitCalls.push(args.join(" "));
        return git(args, options.cwd ?? root);
      },
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async () => ({}),
    });
    const message = (await git(["log", "-1", "--format=%B"], root)).trimEnd().split("\n");
    const issue = await tracker.getIssue(1);

    assert.deepEqual(message, ["文件模式 (#1)", "", "Refs #1", "", "放下的票：", "- #2 放弃的票"]);
    assert.equal(await fs.readFile(path.join(root, "local.txt"), "utf8"), "local\n");
    assert.equal(issue.state, "CLOSED");
    assert.deepEqual(issue.labels, ["flow:feature", "stage:review", "flow:done"]);
    assert.equal(lines.includes("已合并到本地 main"), true);
    assert.equal(gitCalls.some((call) => call.startsWith("push")), false);
    await assert.rejects(
      () => git(["rev-parse", "--verify", "refs/heads/flow-1"], root),
      /unknown revision|Needed a single revision/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode merge rerun after a failed cleanup finishes without a duplicate commit", async () => {
  const { root, tracker } = await halfMergedRepository();
  try {
    const lines = await mergeFlow(1, {
      tracker,
      git: async (args, options = {}) => git(args, options.cwd ?? root),
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async () => ({}),
    });
    const issue = await tracker.getIssue(1);
    const commits = (await git(["rev-list", "--count", "main"], root)).trim();

    assert.equal(lines.includes("已合并到本地 main"), true);
    assert.equal(issue.state, "CLOSED");
    assert.deepEqual(issue.labels, ["flow:feature", "stage:review", "flow:done"]);
    assert.equal(commits, "2");
    await assert.rejects(
      () => git(["rev-parse", "--verify", "refs/heads/flow-1"], root),
      /unknown revision|Needed a single revision/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode merge rerun after cleanup deleted the branch finishes the remaining steps", async () => {
  const { root, tracker } = await halfMergedRepository();
  await git(["branch", "-D", "flow-1"], root);
  try {
    const lines = await mergeFlow(1, {
      tracker,
      git: async (args, options = {}) => git(args, options.cwd ?? root),
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async () => ({}),
    });
    const issue = await tracker.getIssue(1);
    const commits = (await git(["rev-list", "--count", "main"], root)).trim();

    assert.equal(lines.includes("已合并到本地 main"), true);
    assert.equal(issue.state, "CLOSED");
    assert.deepEqual(issue.labels, ["flow:feature", "stage:review", "flow:done"]);
    assert.equal(commits, "2");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode status finishes cleanup for an already merged Flow", async () => {
  const { root, tracker } = await halfMergedRepository();
  const gitCalls = [];
  try {
    const lines = await collectStatus({
      trackerSetting: { kind: "files", scope: "local" },
      cwd: root,
      git: async (args, options = {}) => {
        gitCalls.push(args.join(" "));
        return git(args, options.cwd ?? root);
      },
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async () => ({}),
    });
    const issue = await tracker.getIssue(1);

    assert.equal(issue.state, "CLOSED");
    assert.deepEqual(issue.labels, ["flow:feature", "stage:review", "flow:done"]);
    assert.equal(lines.some((line) => line.includes("已合并，已清理")), true, JSON.stringify(lines));
    assert.equal(gitCalls.some((call) => call.startsWith("push")), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode status recovers when cleanup already deleted the branch", async () => {
  const { root, tracker } = await halfMergedRepository();
  await git(["branch", "-D", "flow-1"], root);
  try {
    const lines = await collectStatus({
      trackerSetting: { kind: "files", scope: "local" },
      cwd: root,
      git: async (args, options = {}) => git(args, options.cwd ?? root),
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async () => ({}),
    });
    const issue = await tracker.getIssue(1);

    assert.equal(issue.state, "CLOSED");
    assert.deepEqual(issue.labels, ["flow:feature", "stage:review", "flow:done"]);
    assert.equal(lines.some((line) => line.includes("已合并，已清理")), true, JSON.stringify(lines));
    assert.equal(lines.some((line) => line.includes("冲突")), false, JSON.stringify(lines));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode status reports a stopped Flow after its branch was deleted", async () => {
  const root = await repository();
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  const gitCalls = [];
  try {
    await tracker.createIssue({
      title: "文件模式",
      body: "<!-- flow:base-branch=main -->",
      labels: ["flow:fix", "flow:stopped", "stage:implement"],
    });
    const issue = await tracker.getIssue(1);

    const lines = await statusFlows([issue], {
      tracker,
      git: async (args, options = {}) => {
        gitCalls.push(args.join(" "));
        if (args[0] === "merge-tree")
          throw new Error("merge-tree: flow-1 - not something we can merge");
        return git(args, options.cwd ?? root);
      },
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async () => ({}),
    });

    assert.deepEqual(lines, ["#1  fix  文件模式  stage:implement  票 -  已停止 → /flow resume 1"]);
    assert.equal(gitCalls.some((call) => call.startsWith("merge-tree")), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode without gh shows global queue in flow, Watch, and progress report", async () => {
  const root = await repository();
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  const worktreePath = path.join(root, "flow-1");
  await git(["worktree", "add", worktreePath, "-b", "flow-1"], root);
  const state = await trackedMkdtemp(path.join(os.tmpdir(), "flow-file-queue-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const routes = parseRoutes(`${ROUTE_TABLE_TEXT}max_workers = 1\n`);
  const orca = async (command, args) => {
    if (command === "orchestration" && args[0] === "run-current") return { runId: "run_1" };
    if (command === "orchestration" && args[0] === "run-list")
      return { runs: [{ id: "run_1", objective: "flow-1: 本地排队" }] };
    if (command === "orchestration" && args[0] === "run-show")
      return { run: { id: "run_1", coordinator_handle: "term_coord" } };
    if (command === "orchestration" && args[0] === "worker-list" && args.includes("--terminal-state"))
      return { workers: [{ terminalState: "active" }], scope: { source: "all" } };
    if (command === "orchestration" && (args[0] === "task-list" || args[0] === "gate-list"))
      return { tasks: [], gates: [] };
    if (command === "orchestration" && args[0] === "worker-list") return { workers: [] };
    if (command === "terminal" && args[0] === "list")
      return { terminals: [{ handle: "term_coord", verdict: "live" }] };
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const globalUsage = async () => {
    return globalWorkerUsage({ orca, readRoutes: async () => ({ routes }) });
  };
  try {
    await tracker.createIssue({
      title: "本地排队",
      body: "<!-- flow:base-branch=main -->",
      labels: ["flow:feature", "flow:active", "stage:implement"],
    });
    const worktree = realpathSync(worktreePath);
    await markQueued(1, worktree);
    const base = {
      trackerSetting: { kind: "files", scope: "local" },
      cwd: root,
      git: async (args, options = {}) => git(args, options.cwd ?? root),
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca,
      globalUsage,
    };
    const model = await statusModel({
      ...base,
      cleanup: false,
      readRoutes: async () => ({ routes: { watchInterval: "1s" } }),
    });
    assert.equal(model.cache, null);

    assert.deepEqual(await collectStatus(base), [
      "无需操作",
      "运行中：#1 stage:implement 票 - · 全局排队中（Worker 1/1）",
    ]);
    assert.deepEqual(await watchStatus({
      ...base,
      now: () => new Date(2026, 11, 20, 12, 5, 6).getTime(),
      readRoutes: async () => ({ routes: { watchInterval: "1s" } }),
      stdout: { isTTY: false, columns: 40 },
    }), [
      "Watch 12:05:06 · 每 1s 刷新",
      "",
      "无需操作",
      "",
      "【运行中 1】",
      "#1 本地排队",
      "  ✓设计 ●实现 ○审查 ○PR",
      "  在线",
      "  全局排队中（Worker 1/1）",
    ]);
    const snapshot = await collectSnapshot(1, {
      ...base,
      tracker,
      readRoutes: async () => ({ routes }),
    });
    assert.match(progressReport(snapshot).text, /当前 Stage：implement，已持续 <1m（全局排队中）/);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode merge refuses when the main checkout is not clean", async () => {
  const { root, tracker } = await mergeableRepository();
  try {
    await fs.writeFile(path.join(root, "unrelated.txt"), "unrelated\n");
    await git(["add", "unrelated.txt"], root);
    await assert.rejects(
      () =>
        mergeFlow(1, {
          tracker,
          git: async (args, options = {}) => git(args, options.cwd ?? root),
          gh: async () => {
            throw new Error("unexpected gh call");
          },
          orca: async () => ({}),
        }),
      /主 checkout 有未提交或未跟踪改动，不能合并 Flow #1；下一步：先处理这些改动，再 \/flow merge 1/,
    );
    const issue = await tracker.getIssue(1);
    const commits = (await git(["rev-list", "--count", "main"], root)).trim();

    assert.equal(issue.state, "OPEN");
    assert.equal(commits, "1");
    assert.equal((await git(["log", "-1", "--format=%B"], root)).trim(), "initial");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode merge switches the main checkout back to its original branch", async () => {
  const { root, tracker } = await mergeableRepository();
  try {
    await git(["switch", "-c", "topic"], root);
    const lines = await mergeFlow(1, {
      tracker,
      git: async (args, options = {}) => git(args, options.cwd ?? root),
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async () => ({}),
    });
    const issue = await tracker.getIssue(1);

    assert.equal((await git(["branch", "--show-current"], root)).trim(), "topic");
    assert.equal(issue.state, "CLOSED");
    assert.equal(lines.includes("已合并到本地 main"), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode merge restores the checkout when the commit is rejected", async () => {
  const { root, tracker } = await mergeableRepository();
  try {
    await fs.writeFile(
      path.join(root, ".git/hooks/pre-commit"),
      "#!/bin/sh\necho 'hook rejected' >&2\nexit 1\n",
    );
    await fs.chmod(path.join(root, ".git/hooks/pre-commit"), 0o755);
    await git(["switch", "-c", "topic"], root);
    const gitIo = async (args, options = {}) => {
      try {
        return await git(args, options.cwd ?? root);
      } catch (error) {
        throw new Error([error.stderr, error.stdout].filter(Boolean).join("\n").trim() || error.message);
      }
    };

    await assert.rejects(
      () =>
        mergeFlow(1, {
          tracker,
          git: gitIo,
          gh: async () => {
            throw new Error("unexpected gh call");
          },
          orca: async () => ({}),
        }),
      /提交被拒绝：hook rejected；处理后重跑 \/flow merge 1/,
    );

    assert.equal((await git(["branch", "--show-current"], root)).trim(), "topic");
    assert.equal((await git(["status", "--porcelain"], root)).trim(), "");
    assert.equal((await git(["rev-list", "--count", "main"], root)).trim(), "1");
    assert.equal((await git(["log", "-1", "--format=%B"], root)).trim(), "initial");
    assert.equal(await fs.readFile(path.join(root, "local.txt"), "utf8").catch(() => "missing"), "missing");
    assert.equal((await tracker.getIssue(1)).state, "OPEN");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode merge restores the checkout when a hook edits files before rejecting", async () => {
  const { root, tracker } = await mergeableRepository();
  try {
    await fs.writeFile(
      path.join(root, ".git/hooks/pre-commit"),
      "#!/bin/sh\nprintf 'hook\\n' > local.txt\necho 'hook rejected' >&2\nexit 1\n",
    );
    await fs.chmod(path.join(root, ".git/hooks/pre-commit"), 0o755);
    await git(["switch", "-c", "topic"], root);
    const gitIo = async (args, options = {}) => {
      try {
        return await git(args, options.cwd ?? root);
      } catch (error) {
        throw new Error([error.stderr, error.stdout].filter(Boolean).join("\n").trim() || error.message);
      }
    };

    await assert.rejects(
      () =>
        mergeFlow(1, {
          tracker,
          git: gitIo,
          gh: async () => {
            throw new Error("unexpected gh call");
          },
          orca: async () => ({}),
        }),
      /提交被拒绝：hook rejected；处理后重跑 \/flow merge 1/,
    );

    assert.equal((await git(["branch", "--show-current"], root)).trim(), "topic");
    assert.equal((await git(["status", "--porcelain"], root)).trim(), "");
    assert.equal((await git(["rev-list", "--count", "main"], root)).trim(), "1");
    assert.equal((await git(["log", "-1", "--format=%B"], root)).trim(), "initial");
    assert.equal(await fs.readFile(path.join(root, "local.txt"), "utf8").catch(() => "missing"), "missing");
    assert.equal((await tracker.getIssue(1)).state, "OPEN");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode merge reports tracker read failures as themselves", async () => {
  const { root, tracker } = await mergeableRepository();
  const failingTracker = {
    ...tracker,
    listTickets: async () => {
      throw new Error("tracker read failed");
    },
  };
  try {
    await git(["switch", "-c", "topic"], root);

    await assert.rejects(
      () =>
        mergeFlow(1, {
          tracker: failingTracker,
          git: async (args, options = {}) => git(args, options.cwd ?? root),
          gh: async () => {
            throw new Error("unexpected gh call");
          },
          orca: async () => ({}),
        }),
      /^Error: tracker read failed$/,
    );

    assert.equal((await git(["branch", "--show-current"], root)).trim(), "topic");
    assert.equal((await git(["status", "--porcelain"], root)).trim(), "");
    assert.equal((await git(["rev-list", "--count", "main"], root)).trim(), "1");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode merge keeps the commit failure when restoring fails", async () => {
  const { root, tracker } = await mergeableRepository();
  try {
    await git(["switch", "-c", "topic"], root);
    const gitIo = async (args, options = {}) => {
      if (args[0] === "commit") throw new Error("hook rejected");
      if (args[0] === "reset") throw new Error("reset failed");
      return git(args, options.cwd ?? root);
    };

    await assert.rejects(
      () =>
        mergeFlow(1, {
          tracker,
          git: gitIo,
          gh: async () => {
            throw new Error("unexpected gh call");
          },
          orca: async () => ({}),
        }),
      /提交被拒绝：hook rejected；处理后重跑 \/flow merge 1；恢复原状失败：reset：reset failed/,
    );

    assert.equal((await git(["rev-list", "--count", "main"], root)).trim(), "1");
    assert.equal((await tracker.getIssue(1)).state, "OPEN");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode conflict resume activates the rebase path without remote operations", async () => {
  const root = await readyRepository(true);
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  const routesFile = path.join(root, "routes");
  const gitCalls = [];
  const launches = [];
  await fs.writeFile(routesFile, ROUTE_TABLE_TEXT, "utf8");
  const previousRoutes = process.env.FLOW_ROUTES_FILE;
  process.env.FLOW_ROUTES_FILE = routesFile;
  const gitIo = async (args, options = {}) => {
    gitCalls.push(args.join(" "));
    return runGit(args, options.cwd ?? root);
  };
  try {
    const lines = await resumeFlow(1, {
      trackerSetting: { kind: "files", scope: "local" },
      tracker,
      git: gitIo,
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async (command, args) => {
        if (command === "worktree" && args[0] === "create") {
          await runGit(["worktree", "add", path.join(root, "flow-1"), "flow-1"], root);
          return { worktree: path.join(root, "flow-1") };
        }
        if (command === "orchestration" && args[0] === "run-current") return { runId: null };
        if (command === "orchestration" && args[0] === "run-list") return { runs: [] };
        return {};
      },
      launch: async (...args) => {
        launches.push(args);
      },
      preflight: async () => ({
        routes: parseRoutes(ROUTE_TABLE_TEXT),
        root,
        text: ROUTE_TABLE_TEXT,
      }),
    });
    const snapshot = await collectSnapshot(1, {
      tracker,
      git: gitIo,
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async (command, args) =>
        command === "orchestration" && args[0] === "run-current" ? { runId: "run_1" } : {},
    });
    const action = decideNext(snapshot);

    assert.equal(lines.includes("Stage: pr"), true);
    assert.equal(action.type, "dispatch");
    assert.equal(action.rebase, true);
    assert.equal(action.stage, "pr");
    assert.equal(gitCalls.some((call) => call.startsWith("fetch") || call.startsWith("push")), false);
    assert.equal(launches.length, 1);
  } finally {
    if (previousRoutes === undefined) delete process.env.FLOW_ROUTES_FILE;
    else process.env.FLOW_ROUTES_FILE = previousRoutes;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode conflict resume at stage:pr keeps the stage label", async () => {
  const root = await readyRepository(true, "pr");
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  const gitIo = async (args, options = {}) => runGit(args, options.cwd ?? root);
  await resumeFlow(1, {
    trackerSetting: { kind: "files", scope: "local" },
    tracker,
    git: gitIo,
    gh: async () => {
      throw new Error("unexpected gh call");
    },
    orca: async (command, args) => {
      if (command === "worktree" && args[0] === "create") {
        await runGit(["worktree", "add", path.join(root, "flow-1"), "flow-1"], root);
        return { worktree: path.join(root, "flow-1") };
      }
      if (command === "orchestration" && args[0] === "run-current") return { runId: null };
      if (command === "orchestration" && args[0] === "run-list") return { runs: [] };
      return {};
    },
    launch: async () => {},
    preflight: async () => ({ routes: parseRoutes(ROUTE_TABLE_TEXT), root, text: ROUTE_TABLE_TEXT }),
  });
  const snapshot = await collectSnapshot(1, {
    tracker,
    git: gitIo,
    gh: async () => {
      throw new Error("unexpected gh call");
    },
    orca: async (command, args) =>
      command === "orchestration" && args[0] === "run-current" ? { runId: "run_1" } : {},
    readRoutes: async () => ({ routes: parseRoutes(ROUTE_TABLE_TEXT) }),
  });
  const action = decideNext(snapshot);
  const issue = await tracker.getIssue(1);

  assert.deepEqual(issue.labels, ["flow:feature", "stage:pr", "flow:active"]);
  assert.equal(action.type, "dispatch");
  assert.equal(action.rebase, true);
  assert.equal(action.stage, "pr");
});

test("file mode preflight succeeds without calling gh for files and local", async () => {
  for (const kind of ["local", "files"]) {
    const root = await repository(kind);
    try {
      const { env } = await preflightEnvironment(root);
      const { stdout, stderr } = await exec(process.execPath, [flowctlPath, "preflight"], {
        cwd: root,
        env,
      });

      assert.equal(stdout, "preflight: ok\n");
      assert.doesNotMatch(stderr, /unexpected gh call/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("file mode preflight rejects a Git version without merge-tree --write-tree", async () => {
  const root = await repository();
  try {
    const { env } = await preflightEnvironment(root, { oldGit: true });
    let error;
    try {
      await exec(process.execPath, [flowctlPath, "preflight"], { cwd: root, env });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, "preflight should fail");

    assert.match(error.stderr, /git version 2\.37\.0.*merge-tree --write-tree/);
    assert.match(error.stderr, /升级 Git 到 2\.38 或更高/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode rebase and review templates use the local base and never push", async () => {
  const issue = { url: "/flow issue show 1" };
  const action = { stage: "pr", rebase: true };
  const common = { repo: "/repo", worktree: "/worktrees/flow-1", skipped: "无", baseBranch: "main" };
  const render = async (name, values) =>
    renderDispatchSpec(
      await fs.readFile(new URL(`../skills/flow/stages/${name}`, import.meta.url), "utf8"),
      values,
    );
  const noOrigin = dispatchTemplateValues(1, issue, action, {
    ...common,
    baseRevision: "main",
    fetchStep: "没有 origin，跳过 fetch",
    pushStep: "不要 push：文件模式从不 push",
  });
  const withOrigin = dispatchTemplateValues(1, issue, action, {
    ...common,
    baseRevision: "main",
    fetchStep: "git fetch origin main",
    pushStep: "不要 push：文件模式从不 push",
  });
  const rebase = await render("rebase.md", noOrigin);
  const review = await render("review.md", {
    ...dispatchTemplateValues(1, issue, { stage: "review", round: 1 }, {
      ...common,
      baseRevision: "main",
    }),
  });

  assert.match(rebase, /git rebase main/);
  assert.match(rebase, /没有 origin，跳过 fetch/);
  assert.doesNotMatch(rebase, /git push/);
  assert.match(review, /git diff main\.\.\.HEAD/);
  const rebaseWithOrigin = await render("rebase.md", withOrigin);
  assert.match(rebaseWithOrigin, /git fetch origin main/);
  assert.match(rebaseWithOrigin, /git rebase main/);
  assert.doesNotMatch(rebaseWithOrigin, /git push/);
  const ticketValues = dispatchTemplateValues(1, issue, { stage: "implement", ticket: 2 }, {
    ...common,
    ticketReference: "/flow issue show 2",
  });
  const designValues = dispatchTemplateValues(1, issue, { stage: "design" }, common);
  assert.match(await render("design.md", designValues), /\/flow issue show 1/);
  // Worker 必须拿到能直接执行的命令；`/flow issue show` 不是 shell 命令，模型会满盘去找它。
  const ticket = await render("ticket.md", ticketValues);
  assert.match(ticket, /flowctl\.mjs" issue show 2`/);
  assert.match(ticket, /flowctl\.mjs" issue show 1`/);
  for (const text of [ticket, review, rebase]) assert.doesNotMatch(text, /\/flow issue show/);
});

test("file mode rebase dispatch fetches the base branch with an origin and never pushes", async () => {
  const root = await rebaseRepository();
  const gitLog = path.join(root, "git.log");
  try {
    const action = {
      type: "dispatch",
      stage: "pr",
      rebase: true,
      attempt: 1,
      route: { agent: "codex", model: "glm-5.3", effort: "high" },
    };
    const { stdout, stderr } = await exec(
      process.execPath,
      [flowctlPath, "exec", "1", JSON.stringify(action)],
      { cwd: root, env: await dispatchEnvironment(root, gitLog) },
    );
    const receipt = JSON.parse(stdout);
    const calls = (await fs.readFile(gitLog, "utf8")).split("\n").filter(Boolean);
    const spec = await fs.readFile(path.join(root, "spec.log"), "utf8");

    assert.equal(receipt.dispatchId, "ctx_1");
    assert.equal(calls.includes("fetch origin main"), true);
    assert.equal(calls.includes("merge --ff-only origin/main"), true);
    assert.match(spec, /git fetch origin main/);
    assert.match(spec, /git rebase main/);
    assert.doesNotMatch(spec, /git rebase origin\/main/);
    assert.match(spec, /Temporary directory rules:/);
    assert.match(spec, /Do not delete any temporary file or directory/);
    const { dispatchDir } = flowTempPaths({
      checkout: realpathSync(root),
      flowId: 1,
      dispatchName: "pr attempt=1 rebase",
    });
    assert.match(spec, new RegExp(dispatchDir.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal((await fs.stat(dispatchDir)).mode & 0o777, 0o700);
    assert.equal(calls.some((call) => call.startsWith("push")), false);
    assert.doesNotMatch(stderr, /unexpected gh call/);
  } finally {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
});

test("file mode snapshot uses the local base as the shared revision with an origin", async () => {
  const root = await rebaseRepository();
  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  const gitCalls = [];
  try {
    await collectSnapshot(1, {
      tracker,
      git: async (args, options = {}) => {
        gitCalls.push(args.join(" "));
        return git(args, options.cwd ?? root);
      },
      gh: async () => {
        throw new Error("unexpected gh call");
      },
      orca: async (command, args) =>
        command === "orchestration" && args[0] === "run-current" ? { runId: "run_1" } : {},
      readRoutes: async () => ({ routes: parseRoutes(ROUTE_TABLE_TEXT) }),
    });

    assert.equal(gitCalls.includes("merge-tree --write-tree main flow-1"), true);
    assert.equal(gitCalls.some((call) => call.startsWith("log main..refs/heads/flow-1")), true);
    assert.equal(gitCalls.some((call) => call.startsWith("log origin/main..refs/heads/flow-1")), false);
  } finally {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
});

test("file mode finish marks a reviewed Flow ready without a PR", async () => {
  const { root, tracker } = await finishingRepository();
  try {
    const { env } = await preflightEnvironment(root);
    const { stdout, stderr } = await exec(
      process.execPath,
      [flowctlPath, "exec", "1", JSON.stringify({ type: "finish" })],
      { cwd: root, env },
    );
    const receipt = JSON.parse(stdout);
    const issue = await tracker.getIssue(1);

    assert.equal(receipt.finished, true);
    assert.match(receipt.say, /Flow #1 已完成/);
    assert.doesNotMatch(receipt.say, /PR/);
    assert.equal(issue.state, "OPEN");
    assert.deepEqual(issue.labels, ["flow:feature", "stage:review", "flow:ready"]);
    assert.match(issue.comments.at(-1).body, /^<!-- flow:progress .* done=\d+ -->/);
    assert.doesNotMatch(stderr, /unexpected gh call/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode progress reports update the same comment", async () => {
  const { root, tracker } = await finishingRepository();
  try {
    const { env } = await preflightEnvironment(root);
    for (const stage of ["implement", "review"]) {
      const { stdout } = await exec(
        process.execPath,
        [flowctlPath, "exec", "1", JSON.stringify({ type: "set_stage", stage })],
        { cwd: root, env },
      );
      assert.equal(JSON.parse(stdout).stage, stage);
    }
    const issue = await tracker.getIssue(1);

    assert.equal(issue.comments.length, 2);
    assert.match(issue.comments.at(-1).body, /^<!-- flow:progress .* stages=implement@\d+@[^,]+,review@\d+@[^ ]+ -->/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("file mode issue commands use the selected tracker from the CLI for files and local", async () => {
  for (const kind of ["local", "files"]) {
    const root = await repository(kind);
    try {
      const { env } = await preflightEnvironment(root);
      const { stdout, stderr } = await exec(
        process.execPath,
        [flowctlPath, "issue", "new", "--title", "本地票", "--body-file", "/dev/null"],
        { cwd: root, env },
      );
      const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
      const issue = await fs.readFile(path.join(commonDir, "flow", "issues", "1", "issue.md"), "utf8");

      assert.equal(stdout, "#1 /flow issue show 1\n");
      assert.match(issue, /title: "本地票"/);
      assert.doesNotMatch(stderr, /unexpected gh call/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});
