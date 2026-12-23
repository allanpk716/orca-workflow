import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { collectSnapshot } from "../skills/flow/flowctl.mjs";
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
