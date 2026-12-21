import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { localTracker } from "../skills/flow/tracker-local.mjs";
import { githubTracker } from "../skills/flow/tracker-github.mjs";
import {
  clearQueued,
  collectSnapshot,
  decideNext,
  flowStateDir,
  globalWorkerUsage,
  markQueued,
  parseRoutes,
  readQueued,
  runWait,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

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
  const tracker = localTracker({ root: path.join(commonDir, "flow") });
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
      '  orchestration:task-list) echo \'{"ok":true,"result":{"tasks":[]}}\' ;;',
      '  orchestration:gate-list) echo \'{"ok":true,"result":{"gates":[]}}\' ;;',
      '  orchestration:worker-start) cat > "$SPEC_LOG"; echo \'{"ok":true,"result":{"runId":"run_1","taskId":"task_1","dispatchId":"ctx_1"}}\' ;;',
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
    env: {
      ...process.env,
      FLOW_ROUTES_FILE: routes,
      XDG_STATE_HOME: state,
      PATH: `${bin}:/usr/bin:/bin`,
      ORCA_LOG: orcaLog,
      SPEC_LOG: specLog,
      WORKER_COUNT: "1",
    },
  };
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
    delete process.env.XDG_STATE_HOME;
    process.env.HOME = "/tmp/orca-home";
    assert.equal(flowStateDir(), "/tmp/orca-home/.local/state/orca-workflow");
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

test("flowctl next queues in Local mode without gh and writes the worktree marker", async () => {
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
    const gh = async (args) => {
      if (args[0] === "issue" && args[1] === "view")
        return JSON.stringify({
          number: 1,
          title: "全局排队",
          state: "OPEN",
          labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }],
          body: "<!-- flow:base-branch=main -->",
          url: "https://example.invalid/repo/issues/1",
          comments: [],
        });
      if (args[0] === "api" && args[1] === "graphql" && args.includes("number=1"))
        return JSON.stringify({
          data: {
            repository: {
              issue: {
                subIssues: {
                  nodes: [{
                    number: 2,
                    state: "OPEN",
                    url: "https://example.invalid/repo/issues/2",
                    labels: [{ name: "ready-for-agent" }],
                    blockedBy: { nodes: [] },
                  }],
                },
              },
            },
          },
        });
      if (args[0] === "pr" && args[1] === "list") return "[]";
      throw new Error(`unexpected gh call: ${args.join(" ")}`);
    };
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
      tracker: githubTracker({ gh }),
      gh,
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

const dispatchAction = () => ({
  type: "dispatch",
  stage: "implement",
  ticket: 2,
  attempt: 1,
  route: { agent: "claude", model: "opus", effort: "high" },
});

async function runDispatch(root, env) {
  return spawnSync(process.execPath, [flowctlPath, "exec", "1", JSON.stringify(dispatchAction())], {
    cwd: root,
    env,
    encoding: "utf8",
  });
}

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
  assert.deepEqual(marks, [[7, "/repo/flow-7"], [7, "/repo/flow-7"]]);
  assert.deepEqual(sleeps, [16_500]);
  assert.deepEqual(printed, [JSON.stringify({ type: "timeout" })]);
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

test("Coordinator, help, and README document the Worker limit and its limitations", async () => {
  const read = (file) => fs.readFile(new URL(`../${file}`, import.meta.url), "utf8");
  const coordinator = await read("skills/flow/coordinator.md");
  const help = await read("skills/flow/help.md");
  const readme = await read("README.md");

  assert.match(coordinator, /global_worker_limit/);
  assert.match(coordinator, /returns `queued`/);
  for (const document of [help, readme]) {
    assert.match(document, /max_workers/);
    assert.match(document, /默认不限/);
    assert.match(document, /手动派出/);
    assert.match(document, /429/);
  }
});
