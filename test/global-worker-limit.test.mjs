import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { filesTracker } from "../skills/flow/tracker-files.mjs";
import { githubTracker } from "../skills/flow/tracker-github.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import {
  acquireDispatchLock,
  clearQueued,
  collectSnapshot,
  decideNext,
  execDispatch,
  execResolveGate,
  flowStateDir,
  globalWorkerUsage,
  markQueued,
  parseRetryIntents,
  parseRoutes,
  readQueued,
  releaseDispatchLock,
  runWait,
  WAIT_LIMIT_MS,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "global-worker-state-"));
process.env.XDG_STATE_HOME = testState;
process.env.FLOW_TEMP_ROOT = path.join(testState, "flow-temp");
let fakeRepoSequence = 0;
const flowctlPath = fileURLToPath(new URL("../skills/flow/flowctl.mjs", import.meta.url));

function ticket(number) {
  return { number, state: "open", skipped: false, human: false, blockedBy: [] };
}

function snapshot({ flow, ...overrides } = {}) {
  return {
    flow: { id: 7, kind: "feature", status: "active", stage: "implement", ...flow },
    tickets: [], commitRefs: [], fixRounds: [], gateChoices: [], pendingGate: null,
    awaitHumans: [], designDone: false, changeRequested: false, designSessions: [],
    reviews: [], commits: 0, pr: null, lastEvent: null,
    routes: parseRoutes(ROUTE_TABLE_TEXT), run: { id: "run_1" }, tasks: [],
    ...overrides,
  };
}

async function withStateDir(run) {
  const previous = process.env.XDG_STATE_HOME;
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-worker-state-"));
  process.env.XDG_STATE_HOME = root;
  try {
    return await run(root);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
}

async function git(args, cwd) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (run.status !== 0) throw new Error(run.stderr || `git ${args.join(" ")} failed`);
  return run.stdout;
}

async function queuedFlowRepository() {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-worker-local-"));
  await git(["init", "--initial-branch=main"], root);
  await git(["config", "user.name", "Test User"], root);
  await git(["config", "user.email", "test@example.invalid"], root);
  await git(["config", "flow.tracker", "local"], root);
  await fs.writeFile(path.join(root, "README.md"), "# fixture\n");
  await git(["add", "."], root);
  await git(["commit", "--message", "initial"], root);

  const commonDir = path.join(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  await tracker.createIssue({
    title: "全局排队",
    body: "<!-- flow:base-branch=main -->",
    labels: ["flow:feature", "flow:active", "stage:implement"],
  });
  await tracker.createIssue({
    title: "实现票",
    body: "实现 Worker 上限。",
    parent: 1,
    labels: ["ready-for-agent"],
  });
  const worktreePath = path.join(root, "flow-1");
  await git(["worktree", "add", worktreePath, "-b", "flow-1"], root);
  const worktree = realpathSync(worktreePath);

  const state = await trackedMkdtemp(path.join(os.tmpdir(), "flow-worker-state-"));
  const bin = path.join(root, "bin");
  const routes = path.join(root, "routes");
  const orcaLog = path.join(root, "orca.log");
  const specLog = path.join(root, "spec.log");
  const tasksFile = path.join(root, "tasks.json");
  const gatesFile = path.join(root, "gates.json");
  const gateResolvedFile = path.join(root, "gate-resolved");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(routes, `${ROUTE_TABLE_TEXT}max_workers = 1\n`);
  await fs.writeFile(
    path.join(bin, "orca"),
    [
      "#!/bin/sh",
      'printf \'%s\\n\' "$*" >> "$ORCA_LOG"',
      'case "$1:$2" in',
      '  orchestration:run-current) echo \'{"ok":true,"result":{"runId":"run_1"}}\' ;;',
      '  orchestration:worker-list)',
      '    case "$*" in',
      '      *"--terminal-state active"*)',
      '        if [ -n "$ORCA_TERMINAL_HANDLE" ]; then exit 10; fi',
        '        if [ "$WORKER_COUNT" = "error" ]; then',
        '          echo "worker-list failed" >&2; exit 2',
        '        fi',
        '        if [ "$WORKER_COUNT" = "0" ]; then',
        '          echo \'{"ok":true,"result":{"workers":[],"scope":{"source":"all"}}}\'',
        '        else',
        '          echo \'{"ok":true,"result":{"workers":[{"terminalState":"active"}],"scope":{"source":"all"}}}\'',
        '        fi ;;',
      '      *) echo \'{"ok":true,"result":{"workers":[]}}\' ;;',
      '    esac',
      '    ;;',
      '  orchestration:task-list)',
      '    if [ -n "$TASKS_FILE" ]; then cat "$TASKS_FILE"; else echo \'{"ok":true,"result":{"tasks":[]}}\'; fi ;;',
      '  orchestration:gate-list)',
      '    if [ -f "$GATE_RESOLVED_FILE" ]; then echo \'{"ok":true,"result":{"gates":[]}}\';',
      '    elif [ -n "$GATES_FILE" ]; then cat "$GATES_FILE";',
      '    else echo \'{"ok":true,"result":{"gates":[]}}\'; fi ;;',
      '  orchestration:gate-resolve)',
      '    printf \'%s\\n\' "$*" >> "$ORCA_LOG"',
      '    : > "$GATE_RESOLVED_FILE"',
      '    echo \'{"ok":true}\' ;;',
      '  orchestration:worker-start)',
      '    cat > "$SPEC_LOG"',
      '    if [ "$WORKER_START_MODE" = "timeout" ]; then',
      '      echo "timed out after 120000 ms" >&2',
      '      exit 1',
      '    fi',
      '    echo \'{"ok":true,"result":{"runId":"run_1","taskId":"task_1","dispatchId":"ctx_1"}}\' ;;',
      '  terminal:list) echo \'{"ok":true,"result":{"terminals":[]}}\' ;;',
      '  *) echo "unexpected orca call: $*" >&2; exit 2 ;;',
      "esac",
      "",
    ].join("\n"),
    "utf8",
  );
  await fs.chmod(path.join(bin, "orca"), 0o755);
  return {
    root,
    worktree,
    state,
    orcaLog,
    tasksFile,
    gatesFile,
    gateResolvedFile,
    env: {
      ...process.env,
      FLOW_ROUTES_FILE: routes,
      XDG_STATE_HOME: state,
      PATH: `${bin}:/usr/bin:/bin`,
      ORCA_LOG: orcaLog,
      SPEC_LOG: specLog,
      WORKER_COUNT: "1",
      TASKS_FILE: "",
      GATES_FILE: "",
      GATE_RESOLVED_FILE: gateResolvedFile,
    },
  };
}

async function writeIssueViewGh(root) {
  await fs.writeFile(
    path.join(root, "bin", "gh"),
    [
      "#!/bin/sh",
      'if [ -n "$GH_LOG" ]; then printf \'%s\\n\' "$*" >> "$GH_LOG"; fi',
      'case "$1:$2" in',
      "  issue:view)",
      "    cat <<'JSON'",
      "{",
      '      "number": 1,',
      '      "title": "全局排队",',
      '      "state": "OPEN",',
      '      "labels": [',
      '        {"name": "flow:feature"},',
      '        {"name": "flow:active"},',
      '        {"name": "stage:implement"}',
      "      ],",
      '      "body": "<!-- flow:base-branch=main -->",',
      '      "url": "https://example.invalid/repo/issues/1",',
      '      "comments": []',
      "}",
      "JSON",
      "    ;;",
      '  *) echo "unexpected gh call: $*" >&2; exit 2 ;;',
      "esac",
      "",
    ].join("\n"),
    "utf8",
  );
  await fs.chmod(path.join(root, "bin", "gh"), 0o755);
}

async function githubQueuedFlowRepository() {
  const fixture = await queuedFlowRepository();
  await git(["config", "flow.tracker", "github"], fixture.root);
  await writeIssueViewGh(fixture.root);
  return fixture;
}

test("Route table parses max_workers as a positive integer", () => {
  assert.equal(parseRoutes(`${ROUTE_TABLE_TEXT}max_workers = 2\n`).maxWorkers, 2);
});

test("Route table rejects an invalid max_workers value", () => {
  for (const value of ["0", "-1", "1.5", "two"]) {
    assert.throws(
      () => parseRoutes(`${ROUTE_TABLE_TEXT}max_workers = ${value}\n`),
      /invalid max_workers/,
    );
  }
});

test("flowStateDir uses XDG_STATE_HOME and falls back to the user home", () => {
  const previousState = process.env.XDG_STATE_HOME;
  const previousHome = process.env.HOME;
  try {
    process.env.XDG_STATE_HOME = "/tmp/orca-state";
    assert.equal(flowStateDir(), "/tmp/orca-state/orca-workflow");
    process.env.XDG_STATE_HOME = "";
    assert.equal(
      flowStateDir(),
      path.join(os.userInfo().homedir, ".local/state/orca-workflow"),
    );
    delete process.env.XDG_STATE_HOME;
    process.env.HOME = "/tmp/orca-home";
    assert.equal(flowStateDir(), "/tmp/orca-home/.local/state/orca-workflow");
    process.env.HOME = "";
    assert.equal(flowStateDir(), path.join(os.userInfo().homedir, ".local/state/orca-workflow"));
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    process.env.HOME = previousHome;
  }
});

test("globalWorkerUsage counts active workers across every page without terminal scoping", async () => {
  const calls = [];
  const pages = new Map([
    [null, {
      workers: [{ terminalState: "active" }, { terminalState: "active" }],
      nextCursor: "page-2",
      scope: { source: "all" },
    }],
    ["page-2", {
      workers: [{ terminalState: "active" }, { terminalState: "released" }],
      nextCursor: null,
      scope: { source: "all" },
    }],
  ]);

  const usage = await globalWorkerUsage({
    readRoutes: async () => ({ routes: parseRoutes(`${ROUTE_TABLE_TEXT}max_workers = 2\n`) }),
    orca: async (command, args, options = {}) => {
      calls.push({ command, args, env: options.env });
      assert.equal(command, "orchestration");
      assert.equal(args[0], "worker-list");
      assert.equal(args.includes("--include-remote"), false);
      assert.equal(Object.hasOwn(options.env ?? {}, "ORCA_TERMINAL_HANDLE"), false);
      const cursor = args.includes("--cursor") ? args[args.indexOf("--cursor") + 1] : null;
      return pages.get(cursor);
    },
  });

  assert.deepEqual(usage, { running: 3, limit: 2, full: true });
  assert.deepEqual(calls.map(({ args }) => args), [
    ["worker-list", "--terminal-state", "active", "--json"],
    ["worker-list", "--terminal-state", "active", "--json", "--cursor", "page-2"],
  ]);
});

test("globalWorkerUsage skips Orca when no worker limit is configured", async () => {
  const usage = await globalWorkerUsage({
    readRoutes: async () => ({ routes: parseRoutes(ROUTE_TABLE_TEXT) }),
    orca: async () => {
      throw new Error("unexpected orca call");
    },
  });

  assert.deepEqual(usage, { running: null, limit: null, full: false });
});

test("queue markers are keyed by worktree, refresh their mtime, and expire after 60 seconds", async () => {
  await withStateDir(async (root) => {
    const worktree = path.join(root, "repo", "flow-103");
    const first = await markQueued(103, worktree, { now: () => Date.parse("2026-12-21T00:00:00Z") });
    assert.equal(first, true);
    const file = path.join(
      flowStateDir(),
      "queue",
      `${createHash("sha1").update(worktree).digest("hex")}.json`,
    );
    const content = JSON.parse(await fs.readFile(file, "utf8"));
    assert.deepEqual(content, {
      flowId: 103,
      worktree,
      since: "2026-12-21T00:00:00.000Z",
    });

    const refreshedAt = Date.parse("2026-12-21T00:00:10Z");
    await fs.utimes(file, refreshedAt / 1000, refreshedAt / 1000);
    const refreshed = await markQueued(103, worktree, { now: () => Date.parse("2026-12-21T00:00:20Z") });
    assert.equal(refreshed, true);
    assert.equal(
      JSON.parse(await fs.readFile(file, "utf8")).since,
      "2026-12-21T00:00:00.000Z",
    );
    const { mtimeMs } = await fs.stat(file);
    assert.equal(mtimeMs, Date.parse("2026-12-21T00:00:20Z"));

    const staleAt = Date.parse("2026-12-21T00:00:40Z");
    await fs.utimes(file, staleAt / 1000, staleAt / 1000);
    assert.equal(readQueued(worktree, { now: () => Date.parse("2026-12-21T00:01:41Z") }), null);
    await assert.rejects(fs.stat(file));

    assert.equal(await markQueued(103, worktree, { now: () => Date.parse("2026-12-21T00:01:00Z") }), true);
    assert.deepEqual(readQueued(worktree, { now: () => Date.parse("2026-12-21T00:01:01Z") }), {
      flowId: 103,
      worktree,
      since: "2026-12-21T00:01:00.000Z",
    });
    assert.equal(await clearQueued(worktree), true);
    assert.equal(readQueued(worktree, { now: () => Date.parse("2026-12-21T00:01:02Z") }), null);
    assert.equal(await clearQueued(worktree), false);
  });
});

test("decideNext turns a full worker pool into the shared global wait action", () => {
  const state = {
    flow: { stage: "implement" },
    tickets: [ticket(5)],
    globalWorkers: { running: 1, limit: 1, full: true },
  };

  assert.deepEqual(decideNext(snapshot(state)), {
    type: "wait",
    reason: "global_worker_limit",
    running: 1,
    limit: 1,
    retryAfterMs: 15_000,
  });
  assert.equal(
    decideNext(snapshot({ ...state, globalWorkers: { running: 0, limit: 1, full: false } })).type,
    "dispatch",
  );
  assert.equal(
    decideNext(snapshot({
      flow: { stage: "design" },
      globalWorkers: { running: 1, limit: 1, full: true },
    })).type,
    "launch_design",
  );
});

test("flowctl next queues in file mode without gh and writes the worktree marker", async () => {
  const { root, worktree, env } = await queuedFlowRepository();
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = env.XDG_STATE_HOME;
  try {
    const run = spawnSync(process.execPath, [flowctlPath, "next", "1"], {
      cwd: root,
      env,
      encoding: "utf8",
    });

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      type: "wait",
      reason: "global_worker_limit",
      running: 1,
      limit: 1,
      retryAfterMs: 15_000,
    });
    const marker = readQueued(worktree);
    assert.equal(marker.flowId, 1);
    assert.equal(marker.worktree, worktree);
    assert.equal(typeof marker.since, "string");
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("flowctl next behaves the same without max_workers and never queries the global worker list", async () => {
  const { root, worktree, state, orcaLog, env } = await queuedFlowRepository();
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await fs.writeFile(env.FLOW_ROUTES_FILE, ROUTE_TABLE_TEXT, "utf8");
    const run = spawnSync(process.execPath, [flowctlPath, "next", "1"], {
      cwd: root,
      env,
      encoding: "utf8",
    });

    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).type, "dispatch");
    const calls = (await fs.readFile(orcaLog, "utf8")).split("\n").filter(Boolean);
    assert.equal(calls.some((call) => call.includes("--terminal-state active")), false);
    assert.equal(readQueued(worktree), null);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("GitHub tracker snapshots use the same local worker limit decision", async () => {
  const { root, worktree, state } = await queuedFlowRepository();
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const github = fakeGithub({
      owner: "example",
      name: "invalid",
      issues: [
        {
          number: 1,
          title: "全局排队",
          state: "OPEN",
          labels: ["flow:feature", "flow:active", "stage:implement"],
          body: "<!-- flow:base-branch=main -->",
          url: "https://example.invalid/repo/issues/1",
        },
        {
          number: 2,
          parent: 1,
          state: "OPEN",
          title: "Ticket 2",
          url: "https://example.invalid/repo/issues/2",
          labels: ["ready-for-agent"],
        },
      ],
    });
    const tracker = githubTracker({
      gh: github.gh,
      git: github.git,
      fetch: github.fetch,
      stateDir: path.join(testState, `repo-${++fakeRepoSequence}`),
    });
    const orca = async (command, args, options = {}) => {
      assert.equal(Object.hasOwn(options.env ?? {}, "ORCA_TERMINAL_HANDLE"), false);
      if (command === "orchestration" && args[0] === "run-current") return { runId: "run_1" };
      if (command === "orchestration" && args[0] === "worker-list" && args.includes("--terminal-state"))
        return { workers: [{ terminalState: "active" }], scope: { source: "all" } };
      if (command === "orchestration" && args[0] === "worker-list") return { workers: [] };
      if (command === "orchestration" && (args[0] === "task-list" || args[0] === "gate-list"))
        return { tasks: [], gates: [] };
      if (command === "terminal" && args[0] === "list") return { terminals: [] };
      throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
    };
    const readRoutes = async () => ({ routes: parseRoutes(`${ROUTE_TABLE_TEXT}max_workers = 1\n`) });
    const gitIo = async (args, options = {}) =>
      git(args, options.cwd ?? root);
    const snapshot = await collectSnapshot(1, {
      tracker,
      gh: github.gh,
      git: gitIo,
      orca,
      readRoutes,
      globalUsage: async (options) => globalWorkerUsage(options),
    });

    assert.deepEqual(snapshot.globalWorkers, { running: 1, limit: 1, full: true });
    assert.deepEqual(decideNext(snapshot), {
      type: "wait",
      reason: "global_worker_limit",
      running: 1,
      limit: 1,
      retryAfterMs: 15_000,
    });
    assert.equal(readQueued(worktree), null);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("GitHub tracker exec dispatch rechecks the worker limit and queues", async () => {
  const { root, worktree, state, orcaLog, env } = await githubQueuedFlowRepository();
  const previous = {
    cwd: process.cwd(),
    state: process.env.XDG_STATE_HOME,
    routes: process.env.FLOW_ROUTES_FILE,
    path: process.env.PATH,
    orcaLog: process.env.ORCA_LOG,
    specLog: process.env.SPEC_LOG,
    workerCount: process.env.WORKER_COUNT,
  };
  process.chdir(root);
  Object.assign(process.env, {
    XDG_STATE_HOME: state,
    FLOW_ROUTES_FILE: env.FLOW_ROUTES_FILE,
    PATH: env.PATH,
    ORCA_LOG: env.ORCA_LOG,
    SPEC_LOG: env.SPEC_LOG,
    WORKER_COUNT: "1",
  });
  const github = fakeGithub({
    owner: "example",
    name: `repo${++fakeRepoSequence}`,
    issues: [{
      number: 1,
      title: "全局排队",
      state: "OPEN",
      labels: ["flow:feature", "flow:active", "stage:implement"],
      body: "<!-- flow:base-branch=main -->",
      url: "https://example.invalid/repo/issues/1",
    }],
  });
  const tracker = githubTracker({ gh: github.gh, git: github.git, fetch: github.fetch, stateDir: flowStateDir() });
  try {
    const result = await execDispatch(1, dispatchAction(), { tracker });

    assert.deepEqual(result, {
      queued: true,
      reason: "global_worker_limit",
      running: 1,
      limit: 1,
      say: "全局排队中（Worker 1/1）",
    });
    const calls = (await fs.readFile(orcaLog, "utf8")).split("\n").filter(Boolean);
    assert.equal(calls.some((call) => call.startsWith("orchestration worker-start")), false);
    assert.equal(
      await fs.stat(path.join(state, "orca-workflow", "dispatch.lock")).then(() => true).catch(() => false),
      false,
    );
    assert.equal(readQueued(worktree)?.flowId, 1);
  } finally {
    process.chdir(previous.cwd);
    for (const [key, value] of Object.entries({
      XDG_STATE_HOME: previous.state,
      FLOW_ROUTES_FILE: previous.routes,
      PATH: previous.path,
      ORCA_LOG: previous.orcaLog,
      SPEC_LOG: previous.specLog,
      WORKER_COUNT: previous.workerCount,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

const dispatchAction = () => ({
  type: "dispatch",
  stage: "implement",
  ticket: 2,
  attempt: 1,
  route: { agent: "claude", model: "opus", effort: "high" },
});

async function runDispatchAction(root, env, action, flowId = 1) {
  return spawnSync(process.execPath, [flowctlPath, "exec", String(flowId), JSON.stringify(action)], {
    cwd: root,
    env,
    encoding: "utf8",
  });
}

async function runDispatch(root, env) {
  return runDispatchAction(root, env, dispatchAction());
}

test("exec dispatch releases the lock when preparing the dispatch spec fails", async () => {
  const { root, state, orcaLog, env } = await queuedFlowRepository();
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const run = await runDispatchAction(
      root,
      { ...env, WORKER_COUNT: "0" },
      { ...dispatchAction(), stage: "missing", ticket: undefined },
    );

    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    assert.match(JSON.parse(run.stdout).error, /ENOENT: no such file or directory.*missing\.md/);
    assert.equal((await fs.readFile(orcaLog, "utf8")).includes("worker-start"), false);
    assert.equal(
      await fs.stat(path.join(state, "orca-workflow", "dispatch.lock")).then(() => true).catch(() => false),
      false,
    );
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("exec dispatch rechecks the worker limit under the lock and queues without a task", async () => {
  const { root, worktree, state, orcaLog, env } = await queuedFlowRepository();
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const run = await runDispatch(root, env);

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      queued: true,
      reason: "global_worker_limit",
      running: 1,
      limit: 1,
      say: "全局排队中（Worker 1/1）",
    });
    const calls = (await fs.readFile(orcaLog, "utf8")).split("\n").filter(Boolean);
    assert.equal(calls.some((call) => call.startsWith("orchestration worker-start")), false);
    assert.equal(await fs.stat(path.join(state, "orca-workflow", "dispatch.lock")).then(() => true).catch(() => false), false);
    assert.equal(readQueued(worktree)?.flowId, 1);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("exec dispatch releases the lock when the worker count query fails", async () => {
  const { root, state, orcaLog, env } = await queuedFlowRepository();
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const run = await runDispatch(root, { ...env, WORKER_COUNT: "error" });

    assert.equal(run.status, 1);
    assert.match(JSON.parse(run.stdout).error, /worker-list failed/);
    assert.equal((await fs.readFile(orcaLog, "utf8")).includes("worker-start"), false);
    assert.equal(await fs.stat(path.join(state, "orca-workflow", "dispatch.lock")).then(() => true).catch(() => false), false);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("exec dispatch releases the lock and clears the marker after a successful start", async () => {
  const { root, worktree, state, orcaLog, env } = await queuedFlowRepository();
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await markQueued(1, worktree);
    const run = await runDispatch(root, { ...env, WORKER_COUNT: "0" });

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      runId: "run_1",
      taskId: "task_1",
      dispatchId: "ctx_1",
      say: "票 #2 使用 claude / opus / high",
    });
    const calls = (await fs.readFile(orcaLog, "utf8")).split("\n").filter(Boolean);
    assert.equal(calls.some((call) => call.startsWith("orchestration worker-start")), true);
    assert.equal(await fs.stat(path.join(state, "orca-workflow", "dispatch.lock")).then(() => true).catch(() => false), false);
    assert.equal(readQueued(worktree), null);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("exec dispatch clears the marker after a successful start without a worker limit", async () => {
  const { root, worktree, state, orcaLog, env } = await queuedFlowRepository();
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await fs.writeFile(path.join(root, "routes"), ROUTE_TABLE_TEXT, "utf8");
    await markQueued(1, worktree);
    const run = await runDispatch(root, { ...env, WORKER_COUNT: "0" });

    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).dispatchId, "ctx_1");
    assert.equal((await fs.readFile(orcaLog, "utf8")).includes("orchestration worker-start"), true);
    assert.equal(readQueued(worktree), null);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("exec dispatch clears a fresh queue marker when worker-start times out", async () => {
  const { root, worktree, state, env } = await queuedFlowRepository();
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await markQueued(1, worktree);
    const run = await runDispatch(root, {
      ...env,
      WORKER_COUNT: "0",
      WORKER_START_MODE: "timeout",
    });

    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    assert.match(JSON.parse(run.stdout).error, /timed out/i);
    assert.equal(
      await fs.stat(path.join(state, "orca-workflow", "dispatch.lock")).then(() => true).catch(() => false),
      false,
    );
    assert.equal(readQueued(worktree), null);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a retry Gate resolves first, records the intent, and queues without losing the choice", async () => {
  const { root, worktree, state, orcaLog, env } = await queuedFlowRepository();
  await writeIssueViewGh(root);
  const previous = {
    cwd: process.cwd(),
    state: process.env.XDG_STATE_HOME,
    routes: process.env.FLOW_ROUTES_FILE,
    path: process.env.PATH,
    orcaLog: process.env.ORCA_LOG,
    specLog: process.env.SPEC_LOG,
    workerCount: process.env.WORKER_COUNT,
  };
  process.chdir(root);
  Object.assign(process.env, {
    XDG_STATE_HOME: state,
    FLOW_ROUTES_FILE: env.FLOW_ROUTES_FILE,
    PATH: env.PATH,
    ORCA_LOG: env.ORCA_LOG,
    SPEC_LOG: env.SPEC_LOG,
    WORKER_COUNT: "1",
  });
  const orcaCalls = [];
  const trackerComments = [];
  const gateSnapshot = snapshot({
    tickets: [ticket(2)],
    tasks: [{
      id: "task_1",
      stage: "implement",
      ticket: 2,
      attempt: 2,
      status: "failed",
      result: "worker crashed",
    }],
    pendingGate: { id: "gate_9" },
  });
  const github = fakeGithub({
    owner: "example",
    name: `repo${++fakeRepoSequence}`,
    issues: [{
      number: 1,
      title: "全局排队",
      state: "OPEN",
      labels: ["flow:feature", "flow:active", "stage:implement"],
      body: "<!-- flow:base-branch=main -->",
      url: "https://example.invalid/repo/issues/1",
    }],
  });
  const baseTracker = githubTracker({ gh: github.gh, git: github.git, fetch: github.fetch, stateDir: flowStateDir() });
  const options = {
    collect: async () => gateSnapshot,
    tracker: {
      ...baseTracker,
      addComment: async (flowId, body) => {
        trackerComments.push({ flowId, body });
        return baseTracker.addComment(flowId, body);
      },
    },
    orca: async (command, args) => {
      orcaCalls.push([command, ...args]);
      return {};
    },
  };
  try {
    assert.deepEqual(await globalWorkerUsage(), { running: 1, limit: 1, full: true });
    const result = await execResolveGate(1, { type: "resolve_gate", choice: "retry" }, options);

    assert.deepEqual(result, {
      choice: "retry",
      queued: true,
      reason: "global_worker_limit",
      running: 1,
      limit: 1,
      say: "全局排队中（Worker 1/1）",
    });
    assert.deepEqual(orcaCalls, [[
      "orchestration",
      "gate-resolve",
      "--id",
      "gate_9",
      "--resolution",
      "retry",
      "--json",
    ]]);
    assert.deepEqual(trackerComments, [{
      flowId: 1,
      body: "<!-- flow:gate-retry run=run_1 stage=implement ticket=2 attempt=3 choice=retry -->\n" +
        "用户选择：再试一次；已记录重试意图，全局排队时不重复询问，名额空出后自动派发第 3 次。",
    }]);
    assert.equal(readQueued(worktree)?.flowId, 1);
    assert.equal(
      await fs.stat(path.join(state, "orca-workflow", "dispatch.lock")).then(() => true).catch(() => false),
      false,
    );

    const waiting = decideNext({
      ...gateSnapshot,
      pendingGate: null,
      retryIntents: parseRetryIntents([{ body: trackerComments[0].body }]),
      globalWorkers: { running: 1, limit: 1, full: true },
    });
    assert.deepEqual(waiting, {
      type: "wait",
      reason: "global_worker_limit",
      running: 1,
      limit: 1,
      retryAfterMs: 15_000,
    });
    const dispatch = decideNext({
      ...gateSnapshot,
      pendingGate: null,
      retryIntents: parseRetryIntents([{ body: trackerComments[0].body }]),
      globalWorkers: { running: 0, limit: 1, full: false },
    });
    assert.deepEqual(dispatch, {
      type: "dispatch",
      stage: "implement",
      ticket: 2,
      attempt: 3,
      route: { agent: "claude", model: "opus", effort: "high" },
      previous: "worker crashed",
    });
  } finally {
    process.chdir(previous.cwd);
    for (const [key, value] of Object.entries({
      XDG_STATE_HOME: previous.state,
      FLOW_ROUTES_FILE: previous.routes,
      PATH: previous.path,
      ORCA_LOG: previous.orcaLog,
      SPEC_LOG: previous.specLog,
      WORKER_COUNT: previous.workerCount,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("未设 Worker 上限时选 retry 不新增重试意图评论，行为与原来一致", async () => {
  const { root, worktree, state, orcaLog, env } = await queuedFlowRepository();
  await fs.writeFile(env.FLOW_ROUTES_FILE, ROUTE_TABLE_TEXT, "utf8");
  await writeIssueViewGh(root);
  const previous = {
    cwd: process.cwd(),
    state: process.env.XDG_STATE_HOME,
    routes: process.env.FLOW_ROUTES_FILE,
    path: process.env.PATH,
    orcaLog: process.env.ORCA_LOG,
    specLog: process.env.SPEC_LOG,
    workerCount: process.env.WORKER_COUNT,
  };
  process.chdir(root);
  Object.assign(process.env, {
    XDG_STATE_HOME: state,
    FLOW_ROUTES_FILE: env.FLOW_ROUTES_FILE,
    PATH: env.PATH,
    ORCA_LOG: env.ORCA_LOG,
    SPEC_LOG: env.SPEC_LOG,
    WORKER_COUNT: "1",
  });
  const orcaCalls = [];
  const trackerComments = [];
  const gateSnapshot = snapshot({
    tickets: [ticket(2)],
    tasks: [{
      id: "task_1",
      stage: "implement",
      ticket: 2,
      attempt: 2,
      status: "failed",
      result: "worker crashed",
    }],
    pendingGate: { id: "gate_9" },
  });
  const github = fakeGithub({
    owner: "example",
    name: `repo${++fakeRepoSequence}`,
    issues: [{
      number: 1,
      title: "全局排队",
      state: "OPEN",
      labels: ["flow:feature", "flow:active", "stage:implement"],
      body: "<!-- flow:base-branch=main -->",
      url: "https://example.invalid/repo/issues/1",
    }],
  });
  const baseTracker = githubTracker({ gh: github.gh, git: github.git, fetch: github.fetch, stateDir: flowStateDir() });
  const options = {
    collect: async () => gateSnapshot,
    tracker: {
      ...baseTracker,
      addComment: async (flowId, body) => {
        trackerComments.push({ flowId, body });
        return baseTracker.addComment(flowId, body);
      },
    },
    orca: async (command, args) => {
      orcaCalls.push([command, ...args]);
      return {};
    },
  };
  try {
    const result = await execResolveGate(1, { type: "resolve_gate", choice: "retry" }, options);

    assert.deepEqual(result, {
      choice: "retry",
      runId: "run_1",
      taskId: "task_1",
      dispatchId: "ctx_1",
      say: "已按 claude / opus / high 重新派发（第 3 次）",
    });
    assert.deepEqual(orcaCalls, [[
      "orchestration",
      "gate-resolve",
      "--id",
      "gate_9",
      "--resolution",
      "retry",
      "--json",
    ]]);
    assert.deepEqual(trackerComments, []);
    const calls = (await fs.readFile(orcaLog, "utf8")).split("\n").filter(Boolean);
    assert.equal(calls.some((call) => call.startsWith("orchestration worker-start")), true);
    assert.equal(readQueued(worktree), null);
    assert.equal(
      await fs.stat(path.join(state, "orca-workflow", "dispatch.lock")).then(() => true).catch(() => false),
      false,
    );
  } finally {
    process.chdir(previous.cwd);
    for (const [key, value] of Object.entries({
      XDG_STATE_HOME: previous.state,
      FLOW_ROUTES_FILE: previous.routes,
      PATH: previous.path,
      ORCA_LOG: previous.orcaLog,
      SPEC_LOG: previous.specLog,
      WORKER_COUNT: previous.workerCount,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("retry Gate 排队期间不重复询问，名额空出后从 next 自动派出", async () => {
  const { root, worktree, state, orcaLog, env, tasksFile, gatesFile } = await queuedFlowRepository();
  const commonDir = path.resolve(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  await tracker.addComment(1, "<!-- flow:progress reported=0 stages= -->");
  await fs.writeFile(tasksFile, `${JSON.stringify({
    ok: true,
    result: {
      tasks: [{
        id: "task_1",
        task_title: "flow-1 implement attempt=2 ticket=2",
        status: "failed",
        result: "worker crashed",
      }],
    },
  })}\n`);
  await fs.writeFile(gatesFile, `${JSON.stringify({
    ok: true,
    result: { gates: [{ id: "gate_9", question: "票 #2 实现 第 2 次失败", created_at: "2026-12-21T00:00:00Z" }] },
  })}\n`);
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;

  try {
    const queuedEnv = { ...env, WORKER_COUNT: "1", TASKS_FILE: tasksFile, GATES_FILE: gatesFile };
    const gateNext = spawnSync(process.execPath, [flowctlPath, "next", "1"], {
      cwd: root,
      env: queuedEnv,
      encoding: "utf8",
    });
    assert.equal(gateNext.status, 0, gateNext.stderr);
    assert.equal(JSON.parse(gateNext.stdout).type, "await_gate");

    const resolved = await runDispatchAction(root, queuedEnv, { type: "resolve_gate", choice: "retry" });
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.deepEqual(JSON.parse(resolved.stdout), {
      choice: "retry",
      queued: true,
      reason: "global_worker_limit",
      running: 1,
      limit: 1,
      say: "全局排队中（Worker 1/1）",
    });
    const marker = (await tracker.getIssue(1)).comments.at(-1).body;
    assert.match(marker, /^<!-- flow:gate-retry run=run_1 stage=implement ticket=2 attempt=3 choice=retry -->$/m);

    const queuedNext = spawnSync(process.execPath, [flowctlPath, "next", "1"], {
      cwd: root,
      env: queuedEnv,
      encoding: "utf8",
    });
    assert.equal(queuedNext.status, 0, queuedNext.stderr);
    assert.deepEqual(JSON.parse(queuedNext.stdout), {
      type: "wait",
      reason: "global_worker_limit",
      running: 1,
      limit: 1,
      retryAfterMs: 15_000,
    });
    assert.notEqual(JSON.parse(queuedNext.stdout).type, "await_gate");

    const usageValues = [
      { running: 1, limit: 1, full: true },
      { running: 0, limit: 1, full: false },
    ];
    const usageCalls = [];
    const printed = [];
    await runWait(1, {
      view: async (flowId) => tracker.getIssue(flowId),
      readRoutes: async () => ({ routes: parseRoutes(`${ROUTE_TABLE_TEXT}max_workers = 1\n`) }),
      progress: async () => "progress report",
      worktree,
      readQueue: () => readQueued(worktree),
      globalUsage: async () => {
        usageCalls.push(usageValues[usageCalls.length]);
        return usageValues[usageCalls.length - 1];
      },
      check: async () => ({ type: "timeout" }),
      markQueue: markQueued,
      random: () => 0,
      sleep: async () => {},
      now: () => 1_000,
      print: (line) => printed.push(line),
    });
    assert.deepEqual(printed, [JSON.stringify({ type: "timeout" })]);
    assert.equal(usageCalls.length, 2);

    const dispatchNext = spawnSync(process.execPath, [flowctlPath, "next", "1"], {
      cwd: root,
      env: { ...env, WORKER_COUNT: "0", TASKS_FILE: tasksFile, GATES_FILE: gatesFile },
      encoding: "utf8",
    });
    assert.equal(dispatchNext.status, 0, dispatchNext.stderr);
    const dispatchAction = JSON.parse(dispatchNext.stdout);
    assert.notEqual(dispatchAction.type, "await_gate");
    assert.deepEqual(dispatchAction, {
      type: "dispatch",
      stage: "implement",
      ticket: 2,
      attempt: 3,
      route: { agent: "claude", model: "opus", effort: "high" },
      previous: "worker crashed",
    });

    const dispatched = await runDispatchAction(root, { ...env, WORKER_COUNT: "0" }, dispatchAction);
    assert.equal(dispatched.status, 0, dispatched.stderr);
    assert.equal(JSON.parse(dispatched.stdout).dispatchId, "ctx_1");
    const calls = (await fs.readFile(orcaLog, "utf8")).split("\n").filter(Boolean);
    assert.equal(calls.filter((call) => call.startsWith("orchestration worker-start")).length, 1);
    assert.equal(readQueued(worktree), null);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a fresh dispatch lock queues, while a stale lock is reclaimed and dispatched", async () => {
  const fresh = await queuedFlowRepository();
  const freshPrevious = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = fresh.state;
  try {
    const lock = path.join(fresh.state, "orca-workflow", "dispatch.lock");
    await fs.mkdir(lock, { recursive: true });
    const run = await runDispatch(fresh.root, { ...fresh.env, WORKER_COUNT: "0" });

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      queued: true,
      reason: "global_worker_limit",
      running: 0,
      limit: 1,
      say: "全局排队中（Worker 0/1）",
    });
    assert.equal((await fs.readFile(fresh.orcaLog, "utf8")).includes("worker-start"), false);
    assert.equal(readQueued(fresh.worktree)?.flowId, 1);
    assert.equal((await fs.stat(lock).then(() => true).catch(() => false)), true);

    const queuedNext = spawnSync(process.execPath, [flowctlPath, "next", "1"], {
      cwd: fresh.root,
      env: { ...fresh.env, WORKER_COUNT: "0" },
      encoding: "utf8",
    });
    assert.equal(queuedNext.status, 0, queuedNext.stderr);
    assert.deepEqual(JSON.parse(queuedNext.stdout), {
      type: "wait",
      reason: "global_worker_limit",
      running: 0,
      limit: 1,
      retryAfterMs: 15_000,
    });
    assert.equal((await fs.readFile(fresh.orcaLog, "utf8")).includes("worker-start"), false);
  } finally {
    if (freshPrevious === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = freshPrevious;
    await fs.rm(fresh.root, { recursive: true, force: true });
  }

  const stale = await queuedFlowRepository();
  const stalePrevious = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stale.state;
  try {
    const lock = path.join(stale.state, "orca-workflow", "dispatch.lock");
    await fs.mkdir(lock, { recursive: true });
    const staleAt = (Date.now() - 181_000) / 1000;
    await fs.utimes(lock, staleAt, staleAt);
    const run = await runDispatch(stale.root, { ...stale.env, WORKER_COUNT: "0" });

    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).dispatchId, "ctx_1");
    assert.equal((await fs.readFile(stale.orcaLog, "utf8")).includes("worker-start"), true);
    assert.equal(await fs.stat(lock).then(() => true).catch(() => false), false);
  } finally {
    if (stalePrevious === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = stalePrevious;
    await fs.rm(stale.root, { recursive: true, force: true });
  }
});

test("flowctl next with a fresh lock does not query the Tracker again", async () => {
  const { root, worktree, state, env } = await githubQueuedFlowRepository();
  const ghLog = path.join(root, "gh.log");
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    await fs.writeFile(ghLog, "", "utf8");
    await markQueued(1, worktree);
    await fs.mkdir(path.join(state, "orca-workflow", "dispatch.lock"), { recursive: true });

    const run = spawnSync(process.execPath, [flowctlPath, "next", "1"], {
      cwd: root,
      env: { ...env, WORKER_COUNT: "0", GH_LOG: ghLog },
      encoding: "utf8",
    });

    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      type: "wait",
      reason: "global_worker_limit",
      running: 0,
      limit: 1,
      retryAfterMs: 15_000,
    });
    assert.equal(await fs.readFile(ghLog, "utf8"), "");
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("释放派发锁时先就地核对令牌，不碰被接管的锁", async () => {
  await withStateDir(async () => {
    const lock = path.join(flowStateDir(), "dispatch.lock");
    const reservation = await acquireDispatchLock();
    assert.notEqual(reservation, null);
    assert.match(await fs.readFile(path.join(lock, "token"), "utf8"), /^\S+$/);

    // 进程 A 超时后锁被 B 接管：token 已换成 B 的。
    await fs.writeFile(path.join(lock, "token"), "token-b\n", "utf8");
    const before = await fs.stat(lock);
    const originalRename = fs.rename;
    const renames = [];
    fs.rename = async (...args) => {
      renames.push(args);
      return originalRename(...args);
    };
    try {
      await releaseDispatchLock({ token: reservation.token });
    } finally {
      fs.rename = originalRename;
    }
    // 先就地核对令牌，不一致就直接返回：连 rename 都不发生，锁目录 inode/mtime 原样不动。
    assert.deepEqual(renames, []);
    const after = await fs.stat(lock);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(await fs.readFile(path.join(lock, "token"), "utf8"), "token-b\n");

    // 持锁的 B 自己释放才删除。
    await releaseDispatchLock({ token: "token-b\n" });
    assert.equal(await fs.stat(lock).then(() => true).catch(() => false), false);
    await releaseDispatchLock({ token: "token-b\n" });
  });
});

test("two Flows share one Worker slot and resume after a polling cycle", async () => {
  const { root, worktree: firstWorktree, state, orcaLog, env } = await queuedFlowRepository();
  const commonDir = path.resolve(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
  const tracker = filesTracker({ root: path.join(commonDir, "flow") });
  const secondFlow = await tracker.createIssue({
    title: "全局排队 2",
    body: "<!-- flow:base-branch=main -->",
    labels: ["flow:feature", "flow:active", "stage:implement"],
  });
  const secondTicket = await tracker.createIssue({
    title: "实现票 2",
    body: "实现 Worker 上限。",
    parent: secondFlow.number,
    labels: ["ready-for-agent"],
  });
  await tracker.addComment(secondFlow.number, "<!-- flow:progress reported=0 stages= -->");
  const secondWorktreePath = path.join(root, `flow-${secondFlow.number}`);
  await git(["worktree", "add", secondWorktreePath, "-b", `flow-${secondFlow.number}`], root);
  const secondWorktree = realpathSync(secondWorktreePath);
  const previousState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;

  try {
    const firstAction = dispatchAction();
    const secondAction = { ...dispatchAction(), ticket: secondTicket.number };
    const queuedFirst = await runDispatchAction(root, env, firstAction, 1);
    assert.equal(queuedFirst.status, 0, queuedFirst.stderr);
    assert.equal(JSON.parse(queuedFirst.stdout).queued, true);
    assert.equal(readQueued(firstWorktree)?.flowId, 1);

    const dispatchedFirst = await runDispatchAction(root, { ...env, WORKER_COUNT: "0" }, firstAction, 1);
    assert.equal(dispatchedFirst.status, 0, dispatchedFirst.stderr);
    assert.equal(JSON.parse(dispatchedFirst.stdout).dispatchId, "ctx_1");
    assert.equal(readQueued(firstWorktree), null);

    const queuedSecond = await runDispatchAction(root, env, secondAction, secondFlow.number);
    assert.equal(queuedSecond.status, 0, queuedSecond.stderr);
    assert.equal(JSON.parse(queuedSecond.stdout).queued, true);
    assert.equal(readQueued(secondWorktree)?.flowId, secondFlow.number);

    const usageValues = [
      { running: 1, limit: 1, full: true },
      { running: 0, limit: 1, full: false },
    ];
    const usageCalls = [];
    const checks = [];
    const printed = [];
    await runWait(secondFlow.number, {
      view: async (flowId) => tracker.getIssue(flowId),
      readRoutes: async () => ({ routes: parseRoutes(`${ROUTE_TABLE_TEXT}max_workers = 1\n`) }),
      progress: async () => "progress report",
      worktree: secondWorktree,
      readQueue: () => readQueued(secondWorktree),
      globalUsage: async () => {
        usageCalls.push(usageValues[usageCalls.length]);
        return usageValues[usageCalls.length - 1];
      },
      check: async (timeoutMs) => {
        checks.push(timeoutMs);
        return { type: "timeout" };
      },
      markQueue: markQueued,
      random: () => 0,
      sleep: async () => {},
      now: () => 1_000,
      print: (line) => printed.push(line),
    });
    assert.deepEqual(printed, [JSON.stringify({ type: "timeout" })]);
    assert.equal(usageCalls.length, 2);
    assert.deepEqual(checks, [15_000]);

    const dispatchedSecond = await runDispatchAction(
      root,
      { ...env, WORKER_COUNT: "0" },
      secondAction,
      secondFlow.number,
    );
    assert.equal(dispatchedSecond.status, 0, dispatchedSecond.stderr);
    assert.equal(JSON.parse(dispatchedSecond.stdout).dispatchId, "ctx_1");
    assert.equal(readQueued(secondWorktree), null);

    const calls = (await fs.readFile(orcaLog, "utf8")).split("\n").filter(Boolean);
    assert.equal(calls.filter((call) => call.startsWith("orchestration worker-start")).length, 2);
  } finally {
    if (previousState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("runWait polls only local Orca while the Flow is globally queued", async () => {
  let now = 1_000;
  const usageCalls = [];
  const checks = [];
  const marks = [];
  const sleeps = [];
  const printed = [];
  const usageValues = [
    { running: 1, limit: 1, full: true },
    { running: 0, limit: 1, full: false },
  ];

  await runWait(7, {
    view: async () => ({ comments: [{ body: "<!-- flow:progress reported=0 stages= -->" }] }),
    readRoutes: async () => ({ routes: { reportInterval: "30m", maxWorkers: 1 } }),
    progress: async () => "progress report",
    worktree: "/repo/flow-7",
    readQueue: () => ({ flowId: 7, worktree: "/repo/flow-7", since: "2026-12-21T00:00:00Z" }),
    globalUsage: async () => {
      usageCalls.push(usageValues[usageCalls.length]);
      return usageValues[usageCalls.length - 1];
    },
    check: async (timeoutMs) => {
      checks.push(timeoutMs);
      return { type: "timeout" };
    },
    markQueue: async (flowId, worktree) => marks.push([flowId, worktree]),
    random: () => 0.3,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    now: () => now,
    print: (line) => printed.push(line),
  });

  assert.equal(usageCalls.length, 2);
  assert.deepEqual(checks, [16_500]);
  assert.deepEqual(marks, [[7, "/repo/flow-7"]]);
  assert.deepEqual(sleeps, [16_500]);
  assert.deepEqual(printed, [JSON.stringify({ type: "timeout" })]);
});

test("runWait clears a stale queue marker once a Worker slot is available", async () => {
  await withStateDir(async (state) => {
    const worktree = path.join(state, "repo", "flow-7");
    const now = Date.parse("2026-12-22T00:00:00Z");
    await markQueued(7, worktree, { now: () => now });
    const checks = [];
    const printed = [];
    const options = {
      view: async () => ({ comments: [{ body: `<!-- flow:progress reported=${now} stages= -->` }] }),
      readRoutes: async () => ({ routes: { reportInterval: "30m" } }),
      progress: async () => "progress report",
      worktree,
      readQueue: () => readQueued(worktree, { now: () => now }),
      globalUsage: async () => ({ running: null, limit: null, full: false }),
      check: async (timeoutMs) => {
        checks.push(timeoutMs);
        return { type: "timeout" };
      },
      markQueue: (flowId, queueWorktree) => markQueued(flowId, queueWorktree, { now: () => now }),
      random: () => 0,
      sleep: async () => {},
      now: () => now,
      print: (line) => printed.push(line),
    };

    await runWait(7, options);
    assert.deepEqual(checks, []);
    assert.equal(readQueued(worktree, { now: () => now }), null);

    await runWait(7, options);
    assert.deepEqual(checks, [WAIT_LIMIT_MS]);
    assert.deepEqual(printed, [JSON.stringify({ type: "timeout" }), JSON.stringify({ type: "timeout" })]);
  });
});

test("runWait keeps waiting while a fresh dispatch lock is held and usage is not full", async () => {
  await withStateDir(async (state) => {
    let now = Date.parse("2026-12-22T00:00:00Z");
    await fs.mkdir(path.join(state, "orca-workflow", "dispatch.lock"), { recursive: true });
    await fs.utimes(path.join(state, "orca-workflow", "dispatch.lock"), now / 1000, now / 1000);
    const usageCalls = [];
    const checks = [];
    const sleeps = [];
    const printed = [];

    await runWait(7, {
      view: async () => ({ comments: [{ body: `<!-- flow:progress reported=${now} stages= -->` }] }),
      readRoutes: async () => ({ routes: { reportInterval: "30s", maxWorkers: 1 } }),
      progress: async () => "progress report",
      worktree: "/repo/flow-7",
      readQueue: () => ({ flowId: 7, worktree: "/repo/flow-7", since: "2026-12-21T00:00:00Z" }),
      globalUsage: async () => {
        usageCalls.push(null);
        return { running: 0, limit: 1, full: false };
      },
      check: async (timeoutMs) => {
        checks.push(timeoutMs);
        return { type: "timeout" };
      },
      markQueue: async () => {},
      random: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      now: () => now,
      print: (line) => printed.push(line),
    });

    assert.equal(checks.length, 2);
    assert.equal(sleeps.length, 2);
    assert.equal(usageCalls.length, 0);
    assert.deepEqual(printed, [
      JSON.stringify({ type: "report_due", report: "progress report" }),
    ]);
  });
});

test("runWait resumes counting after a stale dispatch lock expires", async () => {
  await withStateDir(async (state) => {
    const now = Date.parse("2026-12-22T00:00:00Z");
    const lock = path.join(state, "orca-workflow", "dispatch.lock");
    await fs.mkdir(lock, { recursive: true });
    const lockAt = (now - 181_000) / 1000;
    await fs.utimes(lock, lockAt, lockAt);
    const worktree = path.join(state, "repo", "flow-7");
    await markQueued(7, worktree, { now: () => now });
    const usageCalls = [];
    const checks = [];
    const printed = [];

    await runWait(7, {
      view: async () => ({ comments: [{ body: `<!-- flow:progress reported=${now} stages= -->` }] }),
      readRoutes: async () => ({ routes: { reportInterval: "30m", maxWorkers: 1 } }),
      progress: async () => "progress report",
      worktree,
      readQueue: () => readQueued(worktree, { now: () => now }),
      globalUsage: async () => {
        usageCalls.push(null);
        return { running: 0, limit: 1, full: false };
      },
      check: async () => ({ type: "timeout" }),
      markQueue: markQueued,
      random: () => 0,
      sleep: async () => {},
      now: () => now,
      print: (line) => printed.push(line),
    });

    assert.equal(usageCalls.length, 1);
    assert.equal(checks.length, 0);
    assert.equal(readQueued(worktree, { now: () => now }), null);
    assert.deepEqual(printed, [JSON.stringify({ type: "timeout" })]);
  });
});

test("GitHub tracker wait polls only local Orca while globally queued", async () => {
  const { worktree } = await queuedFlowRepository();
  const viewCalls = [];
  const usageValues = [
    { running: 1, limit: 1, full: true },
    { running: 0, limit: 1, full: false },
  ];
  const usageCalls = [];
  const checks = [];
  const printed = [];
  const github = fakeGithub({
    owner: "example",
    name: "invalid",
    issues: [{
      number: 1,
      title: "全局排队",
      state: "OPEN",
      labels: ["flow:feature", "flow:active", "stage:implement"],
      body: "<!-- flow:base-branch=main -->",
      url: "https://example.invalid/repo/issues/1",
      comments: [{ body: "<!-- flow:progress reported=0 stages= -->" }],
    }],
  });
  const tracker = githubTracker({
    gh: github.gh,
    git: github.git,
    fetch: github.fetch,
    stateDir: path.join(testState, `repo-${++fakeRepoSequence}`),
  });

  await runWait(1, {
    view: async (flowId) => {
      viewCalls.push(flowId);
      return tracker.getIssue(flowId);
    },
    readRoutes: async () => ({ routes: parseRoutes(`${ROUTE_TABLE_TEXT}max_workers = 1\n`) }),
    progress: async () => "progress report",
    worktree,
    readQueue: () => ({ flowId: 1, worktree, since: "2026-12-21T00:00:00Z" }),
    globalUsage: async () => {
      usageCalls.push(usageValues[usageCalls.length]);
      return usageValues[usageCalls.length - 1];
    },
    check: async (timeoutMs) => {
      checks.push(timeoutMs);
      return { type: "timeout" };
    },
    markQueue: markQueued,
    random: () => 0,
    sleep: async () => {},
    now: () => 1_000,
    print: (line) => printed.push(line),
  });

  assert.equal(viewCalls.length, 1);
  assert.equal(usageCalls.length, 2);
  assert.deepEqual(checks, [15_000]);
  assert.deepEqual(printed, [JSON.stringify({ type: "timeout" })]);
});

test("runWait enforces the single-command wait limit while globally queued", async () => {
  let now = 1_000;
  const checks = [];
  const sleeps = [];
  const printed = [];

  await runWait(7, {
    view: async () => ({ comments: [{ body: "<!-- flow:progress reported=0 stages= -->" }] }),
    readRoutes: async () => ({ routes: { reportInterval: "1h", maxWorkers: 1 } }),
    progress: async () => "progress report",
    worktree: "/repo/flow-7",
    readQueue: () => ({ flowId: 7, worktree: "/repo/flow-7", since: "2026-12-21T00:00:00Z" }),
    globalUsage: async () => ({ running: 1, limit: 1, full: true }),
    check: async (timeoutMs) => {
      checks.push(timeoutMs);
      return { type: "timeout" };
    },
    markQueue: async () => {},
    random: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    now: () => now,
    print: (line) => printed.push(line),
  });

  assert.equal(sleeps.length, WAIT_LIMIT_MS / 15_000);
  assert.deepEqual([...new Set(checks)], [15_000]);
  assert.deepEqual(printed, [JSON.stringify({ type: "timeout" })]);
});

test("全局排队轮询遇到瞬时错误当作仍满，名额空出后正常返回", async () => {
  let now = 1_000;
  const transient = new Error("orca orchestration worker-list failed: previous worker still exiting");
  const results = [
    () => {
      throw transient;
    },
    () => ({ running: 1, limit: 1, full: true }),
    () => ({ running: 0, limit: 1, full: false }),
  ];
  const usageCalls = [];
  const checks = [];
  const printed = [];

  await runWait(7, {
    view: async () => ({ comments: [{ body: "<!-- flow:progress reported=0 stages= -->" }] }),
    readRoutes: async () => ({ routes: { reportInterval: "30m", maxWorkers: 1 } }),
    progress: async () => "progress report",
    worktree: "/repo/flow-7",
    readQueue: () => ({ flowId: 7, worktree: "/repo/flow-7", since: "2026-12-21T00:00:00Z" }),
    globalUsage: async () => {
      const result = results[usageCalls.length];
      usageCalls.push(null);
      return result();
    },
    check: async (timeoutMs) => {
      checks.push(timeoutMs);
      return { type: "timeout" };
    },
    markQueue: async () => {},
    random: () => 0,
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
    print: (line) => printed.push(line),
  });

  assert.equal(usageCalls.length, 3);
  assert.equal(checks.length, 2);
  assert.deepEqual(printed, [JSON.stringify({ type: "timeout" })]);
});

test("全局排队轮询持续瞬时失败才抛出，非瞬时错误立即抛出", async () => {
  const waitOptions = (globalUsage, usageCalls) => ({
    view: async () => ({ comments: [{ body: "<!-- flow:progress reported=0 stages= -->" }] }),
    readRoutes: async () => ({ routes: { reportInterval: "30m", maxWorkers: 1 } }),
    progress: async () => "progress report",
    worktree: "/repo/flow-7",
    readQueue: () => ({ flowId: 7, worktree: "/repo/flow-7", since: "2026-12-21T00:00:00Z" }),
    globalUsage: async () => {
      usageCalls.push(null);
      return globalUsage();
    },
    check: async () => ({ type: "timeout" }),
    markQueue: async () => {},
    random: () => 0,
    sleep: async (ms) => {
      time += ms;
    },
    now: () => time,
    print: () => {},
  });
  let time = 1_000;
  const transient = () => {
    throw new Error("orca orchestration worker-list failed: previous worker still exiting");
  };
  let persistentCalls = [];
  await assert.rejects(runWait(7, waitOptions(transient, persistentCalls)), /previous worker still exiting/);
  assert.equal(persistentCalls.length, 3);

  time = 1_000;
  const hard = () => {
    throw new Error("worker-list exploded");
  };
  let hardCalls = [];
  await assert.rejects(runWait(7, waitOptions(hard, hardCalls)), /worker-list exploded/);
  assert.equal(hardCalls.length, 1);
});

test("runWait still returns orchestration messages while globally queued", async () => {
  const printed = [];
  const marks = [];

  await runWait(7, {
    view: async () => ({ comments: [{ body: "<!-- flow:progress reported=0 stages= -->" }] }),
    readRoutes: async () => ({ routes: { reportInterval: "30m", maxWorkers: 1 } }),
    progress: async () => "progress report",
    worktree: "/repo/flow-7",
    readQueue: () => ({ flowId: 7, worktree: "/repo/flow-7", since: "2026-12-21T00:00:00Z" }),
    globalUsage: async () => ({ running: 1, limit: 1, full: true }),
    check: async () => ({ type: "messages", messages: [{ id: "msg_1" }] }),
    markQueue: async (...args) => marks.push(args),
    random: () => 0,
    sleep: async () => {},
    now: () => 1_000,
    print: (line) => printed.push(line),
  });

  assert.deepEqual(marks, [[7, "/repo/flow-7"]]);
  assert.deepEqual(printed, [
    JSON.stringify({ type: "messages", messages: [{ id: "msg_1" }], report: "progress report" }),
  ]);
});

test("Coordinator, help, and usage.md document the Worker limit and its limitations", async () => {
  const read = (file) => fs.readFile(new URL(`../${file}`, import.meta.url), "utf8");
  const coordinator = await read("skills/flow/coordinator.md");
  const help = await read("skills/flow/help.md");
  const readme = await read("docs/usage.md");

  assert.match(coordinator, /global_worker_limit/);
  assert.match(coordinator, /returns `queued`/);
  for (const document of [help, readme]) {
    assert.match(document, /max_workers/);
    assert.match(document, /默认不限/);
    assert.match(document, /手动派出/);
    assert.match(document, /429/);
  }
});
