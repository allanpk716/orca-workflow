import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  DEFAULT_ROUTES_TEXT,
  runWatchLoop,
  startWatch,
  stopWatch,
  watchStatus,
} from "../skills/flow/flowctl.mjs";

const flowctlPath = fileURLToPath(new URL("../skills/flow/flowctl.mjs", import.meta.url));
const watchCommand = `exec node ${JSON.stringify(flowctlPath)} watch`;

function issue(number, overrides = {}) {
  return {
    number,
    title: `Issue ${number}`,
    url: `https://example.test/issues/${number}`,
    labels: [],
    ...overrides,
  };
}

function makeStatusIo({ ready = [] } = {}) {
  const calls = [];
  const record = (tool, command, args) => calls.push({ tool, command, args });
  return {
    calls,
    gh: async (args) => {
      record("gh", args[0], args);
      if (args[0] === "issue" && args[1] === "list") {
        return JSON.stringify(args[5] === "flow:ready" ? ready : []);
      }
      if (args[0] === "api" && String(args[1]).startsWith("repos/")) {
        return JSON.stringify({ completed: 4, total: 14 });
      }
      if (args[0] === "api" && args[1] === "graphql") {
        return JSON.stringify({ data: { repository: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } } });
      }
      if (args[0] === "pr" && args[1] === "list") {
        return JSON.stringify([{ number: 9, url: "https://example.test/pull/9", state: "MERGED" }]);
      }
      return "";
    },
    git: async (args) => {
      record("git", args[0], args);
      return args[0] === "worktree" ? "worktree /worktrees/flow-7\nbranch refs/heads/flow-7\n" : "";
    },
    orca: async (command, args) => {
      record("orca", command, args);
      return {};
    },
  };
}

function makeTerminalIo(terminals) {
  const calls = [];
  const git = async (args) => {
    calls.push({ tool: "git", command: args[0], args });
    return args[0] === "worktree"
      ? "worktree /repo-main\nbranch refs/heads/main\nworktree /repo-flow\nbranch refs/heads/flow-43\n"
      : "";
  };
  const orca = async (command, args) => {
    calls.push({ tool: "orca", command, args });
    if (command === "terminal" && args[0] === "list") return { terminals };
    return {};
  };
  return { calls, git, orca };
}

test("Watch rendering is read-only and uses the shared numbering", async () => {
  const ready = [issue(7, { title: "Fix greeting output", labels: [
    { name: "flow:fix" }, { name: "flow:ready" }, { name: "stage:pr" },
  ] })];
  const io = makeStatusIo({ ready });
  assert.deepEqual(await watchStatus({ ...io, now: () => new Date(2026, 11, 20, 12, 5, 6).getTime() }), [
    "Watch 2026-12-20 12:05:06",
    "需要你处理：",
    "1. #7 已合并，未清理 → /flow",
  ]);
  assert.equal(io.calls.some(({ command }) => ["rm", "branch", "push"].includes(command)), false);
  assert.equal(io.calls.some(({ tool, command, args }) => tool === "gh" && command === "issue" && ["edit", "close"].includes(args[1])), false);
});

test("startWatch reuses the existing fixed-title tab and switches to it", async () => {
  const io = makeTerminalIo([{ handle: "term_watch", title: "Flow Watch", verdict: "live" }]);
  assert.deepEqual(await startWatch(io), ["已有 Watch 标签页", "已切换到标签页 term_watch"]);
  assert.deepEqual(io.calls.map(({ command, args }) => [command, ...args]).filter(([command]) => command === "terminal"), [
    ["terminal", "list", "--worktree", "path:/repo-main", "--json"],
    ["terminal", "switch", "--terminal", "term_watch", "--json"],
  ]);
});

test("startWatch starts a new tab when the old Watch tab has exited", async () => {
  const io = makeTerminalIo([{ handle: "term_watch", title: "Flow Watch", verdict: "exited" }]);
  assert.deepEqual(await startWatch(io), ["已开启 Watch 标签页"]);
  assert.deepEqual(io.calls.map(({ command, args }) => [command, ...args]).filter(([command]) => command === "terminal"), [
    ["terminal", "list", "--worktree", "path:/repo-main", "--json"],
    ["terminal", "create", "--worktree", "path:/repo-main", "--title", "Flow Watch", "--command", watchCommand, "--keep-open", "--json"],
  ]);
});

test("runWatchLoop keeps retrying after a query failure", async () => {
  const printed = [];
  let queries = 0, sleeps = 0;
  await assert.rejects(() => runWatchLoop({
    readRoutes: async () => ({ routes: { watchInterval: "1s" } }),
    status: async () => { queries += 1; throw new Error("gh unavailable"); },
    sleep: async () => { if (sleeps++ === 1) throw new Error("stop test"); },
    print: (line) => printed.push(line),
  }), /stop test/);
  assert.equal(queries, 2);
  assert.match(printed.at(0), /查询失败：gh unavailable/);
});

test("startWatch creates one tab in the main checkout when none exists", async () => {
  const io = makeTerminalIo([]);
  assert.deepEqual(await startWatch(io), ["已开启 Watch 标签页"]);
  assert.deepEqual(io.calls.map(({ command, args }) => [command, ...args]).filter(([command]) => command === "terminal"), [
    ["terminal", "list", "--worktree", "path:/repo-main", "--json"],
    ["terminal", "create", "--worktree", "path:/repo-main", "--title", "Flow Watch", "--command", watchCommand, "--keep-open", "--json"],
  ]);
});

test("stop watch closes every fixed-title tab, or says when there is none", async () => {
  const io = makeTerminalIo([
    { handle: "term_old", title: "Flow Watch", verdict: "exited" },
    { handle: "term_other", title: "Other", verdict: "live" },
    { handle: "term_watch", title: "Flow Watch", verdict: "live" },
  ]);
  assert.deepEqual(await stopWatch(io), ["已关闭 Watch 标签页 term_old", "已关闭 Watch 标签页 term_watch"]);
  assert.deepEqual(io.calls.map(({ command, args }) => [command, ...args]).filter(([command]) => command === "terminal"), [
    ["terminal", "list", "--worktree", "path:/repo-main", "--json"],
    ["terminal", "close", "--terminal", "term_old", "--tab", "--json"],
    ["terminal", "close", "--terminal", "term_watch", "--tab", "--json"],
  ]);

  const empty = makeTerminalIo([]);
  assert.deepEqual(await stopWatch(empty), ["没有 Watch 标签页"]);
});

test("SKILL.md and README document Watch", () => {
  const skill = readFileSync(new URL("../skills/flow/SKILL.md", import.meta.url), "utf8");
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(skill, /\/flow watch/);
  assert.match(skill, /\/flow stop watch/);
  assert.match(skill, /watch_interval/);
  assert.doesNotMatch(readme, /planned in #46|not implemented yet/);
  assert.match(readme, /\/flow watch/);
  assert.match(readme, /\/flow stop watch/);
});
