import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { collectSnapshot } from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "flow-snapshot-state-"));
process.env.XDG_STATE_HOME = testState;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function flowIssue() {
  return {
    labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:review" }],
    state: "OPEN",
    body: "<!-- flow:diagnosis -->\n<!-- flow:base-branch=main -->",
    title: "Flow #7",
    url: "https://example.test/issues/7",
    comments: [],
  };
}

test("collectSnapshot：git log 出错时经自身 rejection 抛出，不产生未处理的 rejection", async () => {
  const routesFile = path.join(os.tmpdir(), `flow-snapshot-routes-${process.pid}-${Date.now()}`);
  await fs.writeFile(routesFile, ROUTE_TABLE_TEXT, "utf8");
  const previousRoutes = process.env.FLOW_ROUTES_FILE;
  process.env.FLOW_ROUTES_FILE = routesFile;
  const rejections = [];
  const onUnhandled = (reason) => rejections.push(String(reason?.message ?? reason));
  process.on("unhandledRejection", onUnhandled);
  const gh = async (args) => {
    if (args[0] === "issue" && args[1] === "view") return JSON.stringify(flowIssue());
    if (args[0] === "pr" && args[1] === "list") return "[]";
    if (args[0] === "api" && args[1] === "graphql")
      return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [] } } } } });
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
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
    await assert.rejects(collectSnapshot(7, { gh, orca, git }), /git log exploded/);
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
  const gh = async (args) => {
    if (args[0] === "issue" && args[1] === "view") return JSON.stringify(flowIssue());
    if (args[0] === "pr" && args[1] === "list") return "[]";
    if (args[0] === "api" && args[1] === "graphql")
      return JSON.stringify({
        data: { repository: { issue: { subIssues: { nodes: [{
          number: 60,
          state: "OPEN",
          url: "https://example.test/issues/60",
          title: "flow-7 第 3 轮取舍：人工复测",
          body: "<!-- flow:tradeoff-ticket round=3 -->\n背景：安装文档待复测。",
          labels: { nodes: [{ name: "ready-for-human" }] },
          blockedBy: { nodes: [] },
        }] } } } },
      });
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  const orca = async (_command, args) => {
    if (args[0] === "run-current") return { runId: null };
    throw new Error(`unexpected orca call: ${args.join(" ")}`);
  };
  const git = async (args) => {
    if (args[0] === "worktree" && args[1] === "list") return "";
    if (args[0] === "log") return "";
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  try {
    const snapshot = await collectSnapshot(7, { gh, orca, git });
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
  } finally {
    if (previousRoutes === undefined) delete process.env.FLOW_ROUTES_FILE;
    else process.env.FLOW_ROUTES_FILE = previousRoutes;
    await fs.rm(routesFile, { force: true });
  }
});
