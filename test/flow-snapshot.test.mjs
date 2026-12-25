import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { collectSnapshot, decideNext } from "../skills/flow/flowctl.mjs";
import { githubTracker } from "../skills/flow/tracker-github.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "flow-snapshot-state-"));
process.env.XDG_STATE_HOME = testState;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function flowIssue() {
  return {
    number: 7,
    labels: ["flow:fix", "flow:active", "stage:review"],
    state: "OPEN",
    body: "<!-- flow:diagnosis -->\n<!-- flow:base-branch=main -->",
    title: "Flow #7",
    url: "https://example.test/issues/7",
    comments: [],
  };
}

let fakeRepoSequence = 0;

function makeGithub(issues) {
  const github = fakeGithub({ owner: "example", name: `test${++fakeRepoSequence}`, issues });
  return { github, tracker: githubTracker({ gh: github.gh, git: github.git, fetch: github.fetch }) };
}

test("collectSnapshot：git log 出错时经自身 rejection 抛出，不产生未处理的 rejection", async () => {
  const routesFile = path.join(os.tmpdir(), `flow-snapshot-routes-${process.pid}-${Date.now()}`);
  await fs.writeFile(routesFile, ROUTE_TABLE_TEXT, "utf8");
  const previousRoutes = process.env.FLOW_ROUTES_FILE;
  process.env.FLOW_ROUTES_FILE = routesFile;
  const rejections = [];
  const onUnhandled = (reason) => rejections.push(String(reason?.message ?? reason));
  process.on("unhandledRejection", onUnhandled);
  const { tracker } = makeGithub([flowIssue()]);
  const orca = async (_command, args) => {
    if (args[0] === "run-current") {
      await delay(50);
      return { runId: null };
    }
    throw new Error(`unexpected orca call: ${args.join(" ")}`);
  };
  const git = async (args) => {
    if (args[0] === "worktree" && args[1] === "list") return "";
    if (args[0] === "log") {
      await delay(5);
      throw new Error("git log exploded");
    }
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  try {
    await assert.rejects(collectSnapshot(7, { tracker, orca, git }), /git log exploded/);
    await delay(20);
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    if (previousRoutes === undefined) delete process.env.FLOW_ROUTES_FILE;
    else process.env.FLOW_ROUTES_FILE = previousRoutes;
    await fs.rm(routesFile, { force: true });
  }
});

test("collectSnapshot：静默 worker 读取 terminal tail，未静默时不读取", async () => {
  const routesFile = path.join(os.tmpdir(), `flow-snapshot-terminal-tail-${process.pid}-${Date.now()}`);
  await fs.writeFile(routesFile, ROUTE_TABLE_TEXT, "utf8");
  const previousRoutes = process.env.FLOW_ROUTES_FILE;
  process.env.FLOW_ROUTES_FILE = routesFile;
  const issue = flowIssue();
  issue.labels = ["flow:fix", "flow:active", "stage:implement"];
  const { tracker } = makeGithub([issue]);
  const piTail = [
    "只回复 OK",
    "",
    '\u001B[31mError: 401 {"type":"error","error":{"type":"authentication_error",' +
      '"message":"invalid api ',
    'key"},"request_id":"077d1fed11684b440d08a1fb92b9126a"}\u001B[0m',
    " If this looks like a pi bug, use /bug to send a report to the developers.",
    "──────────────",
    "──────────────",
    "/private/tmp",
    "1 0.2%/1.0M (auto)            (minimax) MiniMax-M4 • medium",
  ];
  const piPreview = [
    "1 0.2%/1.0M (auto)            (minimax) MiniMax-M4 • medium",
    "/private/tmp",
    "──────────────",
    "──────────────",
  ].join("\n");
  let terminalList = {
    terminals: [{ handle: "term_1", lastOutputAt: Date.now() - 61_000, preview: piPreview }],
  };
  const terminalReads = [];
  const orca = async (command, args) => {
    if (command === "orchestration" && args[0] === "run-current") return { runId: "run_1" };
    if (command === "orchestration" && args[0] === "task-list") {
      return { tasks: [{ id: "task_1", task_title: "flow-7 implement attempt=1", status: "active" }] };
    }
    if (command === "orchestration" && args[0] === "worker-list") {
      return {
        workers: [{
          dispatchId: "dispatch_1", taskId: "task_1", liveness: "running", terminal: "term_1",
        }],
      };
    }
    if (command === "terminal" && args[0] === "list") return terminalList;
    if (command === "terminal" && args[0] === "read") {
      terminalReads.push([...args]);
      return { terminal: { handle: "term_1", tail: piTail, status: "active" } };
    }
    if (command === "orchestration" && args[0] === "gate-list") return { gates: [] };
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const git = async (args) => {
    if (args[0] === "worktree" && args[1] === "list") {
      return "worktree /worktrees/flow-7\nbranch refs/heads/flow-7\n";
    }
    if (args[0] === "log") return "";
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };

  try {
    const snapshot = await collectSnapshot(7, { tracker, orca, git });
    assert.equal(snapshot.tasks[0].screen, piPreview);
    assert.equal(snapshot.tasks[0].tail, piTail.join("\n"));
    const action = decideNext(snapshot);
    assert.equal(action.type, "stop_worker");
    assert.equal(action.taskId, "task_1");
    assert.equal(action.dispatchId, "dispatch_1");
    assert.match(action.reason, /401/);
    assert.deepEqual(terminalReads, [["read", "--terminal", "term_1", "--json"]]);

    terminalReads.length = 0;
    terminalList = {
      terminals: [{ handle: "term_1", lastOutputAt: Date.now() - 10_000, preview: piPreview }],
    };
    const freshSnapshot = await collectSnapshot(7, { tracker, orca, git });
    assert.deepEqual(decideNext(freshSnapshot), { type: "wait" });
    assert.deepEqual(terminalReads, []);
  } finally {
    if (previousRoutes === undefined) delete process.env.FLOW_ROUTES_FILE;
    else process.env.FLOW_ROUTES_FILE = previousRoutes;
    await fs.rm(routesFile, { force: true });
  }
});

test("collectSnapshot：修复 Flow 也取子 issue，识别取舍人工票", async () => {
  const routesFile = path.join(os.tmpdir(), `flow-snapshot-tickets-${process.pid}-${Date.now()}`);
  await fs.writeFile(routesFile, ROUTE_TABLE_TEXT, "utf8");
  const previousRoutes = process.env.FLOW_ROUTES_FILE;
  process.env.FLOW_ROUTES_FILE = routesFile;
  const { tracker, github } = makeGithub([
    flowIssue(),
    {
      number: 60,
      parent: 7,
      state: "OPEN",
      url: "https://example.test/issues/60",
      title: "flow-7 第 3 轮取舍：人工复测",
      body: "<!-- flow:tradeoff-ticket round=3 -->\n背景：安装文档待复测。",
      labels: ["ready-for-human"],
    },
  ]);
  const orca = async (_command, args) => {
    if (args[0] === "run-current") return { runId: null };
    throw new Error(`unexpected orca call: ${args.join(" ")}`);
  };
  const git = async (args) => {
    if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${github.state.origin}\n`;
    if (args[0] === "worktree" && args[1] === "list") return "";
    if (args[0] === "log") return "";
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  try {
    const snapshot = await collectSnapshot(7, { tracker, orca, git });
    assert.deepEqual(snapshot.tickets, [{
      number: 60,
      state: "open",
      url: "https://example.test/issues/60",
      title: "flow-7 第 3 轮取舍：人工复测",
      skipped: false,
      human: true,
      blockedBy: [],
      tradeoffRound: 3,
    }]);
    assert.equal(github.requests.some((request) => request.kind === "graphql"), true);
  } finally {
    if (previousRoutes === undefined) delete process.env.FLOW_ROUTES_FILE;
    else process.env.FLOW_ROUTES_FILE = previousRoutes;
    await fs.rm(routesFile, { force: true });
  }
});

test("collectSnapshot：仓库没变化时第二轮不发 GraphQL", async () => {
  const routesFile = path.join(os.tmpdir(), `flow-snapshot-stable-${process.pid}-${Date.now()}`);
  await fs.writeFile(routesFile, ROUTE_TABLE_TEXT, "utf8");
  const previousRoutes = process.env.FLOW_ROUTES_FILE;
  process.env.FLOW_ROUTES_FILE = routesFile;
  const { github } = makeGithub([flowIssue()]);
  const orca = async (_command, args) => {
    if (args[0] === "run-current") return { runId: null };
    throw new Error(`unexpected orca call: ${args.join(" ")}`);
  };
  const git = async (args) => {
    if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${github.state.origin}\n`;
    if (args[0] === "worktree" && args[1] === "list") return "";
    if (args[0] === "log") return "";
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  const options = { gh: github.gh, orca, git };
  try {
    const first = await collectSnapshot(7, options);
    github.requests.length = 0;
    const second = await collectSnapshot(7, options);

    assert.deepEqual(second.tickets, first.tickets);
    assert.deepEqual(second.pr, first.pr);
    assert.equal(github.requests.filter((request) => request.kind === "graphql").length, 0);
    assert.ok(github.requests.some((request) => request.status === 304));
  } finally {
    if (previousRoutes === undefined) delete process.env.FLOW_ROUTES_FILE;
    else process.env.FLOW_ROUTES_FILE = previousRoutes;
    await fs.rm(routesFile, { force: true });
  }
});

test("collectSnapshot：变化检测失败时报错，不拿快照推进", async () => {
  const routesFile = path.join(os.tmpdir(), `flow-snapshot-network-${process.pid}-${Date.now()}`);
  await fs.writeFile(routesFile, ROUTE_TABLE_TEXT, "utf8");
  const previousRoutes = process.env.FLOW_ROUTES_FILE;
  process.env.FLOW_ROUTES_FILE = routesFile;
  const { github } = makeGithub([flowIssue()]);
  const orca = async (_command, args) => {
    if (args[0] === "run-current") return { runId: null };
    throw new Error(`unexpected orca call: ${args.join(" ")}`);
  };
  const git = async (args) => {
    if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${github.state.origin}\n`;
    if (args[0] === "worktree" && args[1] === "list") return "";
    if (args[0] === "log") return "";
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  try {
    await collectSnapshot(7, { gh: github.gh, orca, git });
    const failingGh = Object.assign(
      (args, options) => github.gh(args, options),
      { fetch: async () => { throw new Error("socket hang up"); } },
    );

    await assert.rejects(collectSnapshot(7, { gh: failingGh, orca, git }), (error) => {
      assert.equal(error.code, "github_network");
      assert.match(error.message, /GitHub 请求失败/);
      return true;
    });
  } finally {
    if (previousRoutes === undefined) delete process.env.FLOW_ROUTES_FILE;
    else process.env.FLOW_ROUTES_FILE = previousRoutes;
    await fs.rm(routesFile, { force: true });
  }
});
