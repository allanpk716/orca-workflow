import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  dispatchTemplateValues,
  parseIssueCommand,
  parsePrCommand,
  renderDispatchSpec,
  runIssueCommand,
  runPrCommand,
} from "../skills/flow/flowctl.mjs";
import { stripGhCiExceptions } from "./helpers/gh-ci-exceptions.mjs";
import { githubTracker } from "../skills/flow/tracker-github.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "tracker-cli-state-"));
process.env.XDG_STATE_HOME = testState;
let fakeRepoSequence = 0;

function makeGithubTracker({ issues = [], pulls = [] } = {}) {
  const github = fakeGithub({ owner: "o", name: "r", issues, pulls });
  const calls = [];
  const gh = async (args, options = {}) => {
    if (args[0] !== "auth" && args[0] !== "repo") calls.push({ args, options });
    return github.gh(args, options);
  };
  gh.fetch = github.fetch;
  return {
    calls,
    github,
    tracker: githubTracker({
      gh,
      git: github.git,
      fetch: github.fetch,
      stateDir: path.join(testState, `repo-${++fakeRepoSequence}`),
    }),
  };
}

const issueView = {
    number: 7,
    title: "Flow #7",
    body: "正文",
    state: "OPEN",
    url: "https://github.com/o/r/issues/7",
    labels: ["flow:active"],
    comments: [{ id: 101, body: "讨论", createdAt: "2026-12-21T00:00:00Z", url: "https://github.com/o/r/issues/7#issuecomment-101" }],
  };

test("issue 子命令参数解析：支持共享约定里的全部形状", () => {
  assert.deepEqual(parseIssueCommand(["new", "--title", "标题", "--body-file", "-", "--parent", "7", "--blocked-by", "8,9", "--label", "a", "--label", "b"]), {
    command: "new",
    title: "标题",
    bodyFile: "-",
    parent: "7",
    blockedBy: "8,9",
    labels: ["a", "b"],
  });
  assert.deepEqual(parseIssueCommand(["show", "7", "--json"]), { command: "show", number: "7", json: true });
  assert.deepEqual(parseIssueCommand(["list", "--state", "closed", "--label", "flow:active"]), {
    command: "list",
    state: "closed",
    label: "flow:active",
  });
  assert.deepEqual(parseIssueCommand(["comment", "7", "--body-file", "-"]), {
    command: "comment",
    number: "7",
    bodyFile: "-",
  });
  assert.deepEqual(parseIssueCommand(["edit", "7", "--body-file", "body.md"]), {
    command: "edit",
    number: "7",
    bodyFile: "body.md",
  });
  assert.deepEqual(parseIssueCommand(["close", "7", "--reason", "not-planned", "--comment", "原因"]), {
    command: "close",
    number: "7",
    reason: "not-planned",
    comment: "原因",
  });
  assert.deepEqual(parseIssueCommand(["tickets", "7"]), { command: "tickets", number: "7" });
  assert.deepEqual(parsePrCommand(["create", "--base", "main", "--head", "flow-7", "--title", "标题", "--body-file", "-"]), {
    command: "create",
    base: "main",
    head: "flow-7",
    title: "标题",
    bodyFile: "-",
  });
});

test("issue 和 pr 子命令拒绝未知选项、重复选项和坏取值", () => {
  assert.throws(() => parseIssueCommand(["new", "--title", "t", "--wrong"]), /issue new/);
  assert.throws(() => parseIssueCommand(["new", "stray", "--title", "t"]), /issue new/);
  assert.throws(() => parseIssueCommand(["new", "--title", "a", "--title", "b"]), /duplicate/);
  assert.throws(() => parseIssueCommand(["list", "--state", "open", "--json"]), /issue list/);
  assert.throws(() => parseIssueCommand(["close", "7", "--reason", "wontfix"]), /completed\|not-planned/);
  assert.throws(() => parsePrCommand(["create", "--base", "main"]), /pr create/);
  assert.throws(() => parsePrCommand(["open"]), /pr create/);
});

test("issue new：走 Tracker，输出一行编号和引用", async () => {
  const { calls, tracker } = makeGithubTracker({
    issues: Array.from({ length: 11 }, (_, index) => ({ number: index + 1, title: `Issue ${index + 1}` })),
  });
  const lines = await runIssueCommand(
    ["new", "--title", "标题", "--body-file", "-", "--parent", "7", "--blocked-by", "8,9", "--label", "a", "--label", "b"],
    { tracker, readBodyFile: async () => "正文" },
  );
  assert.deepEqual(calls, [{
    args: ["issue", "create", "--title", "标题", "--body", "正文", "--label", "a,b", "--parent", "7", "--blocked-by", "8,9"],
    options: {},
  }]);
  assert.deepEqual(lines, ["#12 https://github.com/o/r/issues/12"]);
});

test("issue show/list/tickets：读操作走 Tracker 并输出可读行", async () => {
  const { calls, github, tracker } = makeGithubTracker({
    issues: [
      issueView,
      {
        number: 1,
        parent: 7,
        state: "OPEN",
        title: "票一",
        labels: ["flow:skipped"],
        blockedBy: [2],
      },
    ],
  });

  const show = await runIssueCommand(["show", "7", "--json"], { tracker });
  assert.equal(JSON.parse(show[0]).number, 7);
  assert.deepEqual(JSON.parse(show[0]).comments, [{ id: 101, body: "讨论", createdAt: "2026-12-21T00:00:00Z", url: "https://github.com/o/r/issues/7#issuecomment-101" }]);

  const human = await runIssueCommand(["show", "7"], { tracker });
  assert.match(human[0], /^#7 https:\/\/github\.com\/o\/r\/issues\/7$/);
  assert.match(human.join("\n"), /标题：Flow #7/);
  assert.match(human.join("\n"), /评论 101：/);

  const list = await runIssueCommand(["list", "--state", "open", "--label", "flow:active"], { tracker });
  assert.deepEqual(list, ["#7 OPEN Flow #7 [flow:active] https://github.com/o/r/issues/7"]);

  const tickets = await runIssueCommand(["tickets", "7"], { tracker });
  assert.deepEqual(tickets, ["#1 OPEN 票一 [flow:skipped] blockedBy=2 https://github.com/o/r/issues/1"]);
  assert.equal(calls.length, 0);
  assert.equal(github.requests.some((request) => request.kind === "rest" && request.path.includes("/issues?")), true);
  assert.equal(github.requests.some((request) => request.kind === "graphql"), true);
});

test("issue comment/edit/close：写操作走 Tracker 并映射 not-planned", async () => {
  const { calls, tracker } = makeGithubTracker({
    issues: [
      { number: 7, title: "Issue 7", labels: [] },
      { number: 8, title: "Issue 8", labels: [] },
    ],
  });
  const readBodyFile = async (file) => `正文 ${file}`;

  await runIssueCommand(["comment", "7", "--body-file", "-"], { tracker, readBodyFile });
  await runIssueCommand(["edit", "7", "--body-file", "body.md"], { tracker, readBodyFile });
  await runIssueCommand(["close", "8", "--reason", "not-planned", "--comment", "原因"], { tracker });
  assert.deepEqual(calls, [
    { args: ["issue", "comment", "7", "--body", "正文 -"], options: {} },
    { args: ["issue", "edit", "7", "--body-file", "-"], options: { input: "正文 body.md" } },
    { args: ["issue", "close", "8", "--reason", "not planned", "--comment", "原因"], options: {} },
  ]);
});

test("pr create：GitHub 沿用 gh 命令，文件模式报错", async () => {
  const { calls, tracker } = makeGithubTracker({
    issues: Array.from({ length: 8 }, (_, index) => ({ number: index + 1, title: `Issue ${index + 1}` })),
  });
  const lines = await runPrCommand(
    ["create", "--base", "main", "--head", "flow-7", "--title", "标题", "--body-file", "-"],
    { tracker, readBodyFile: async () => "正文" },
  );
  assert.deepEqual(calls, [{
    args: ["pr", "create", "--base", "main", "--head", "flow-7", "--title", "标题", "--body", "正文"],
    options: {},
  }]);
  assert.deepEqual(lines, ["#9 https://github.com/o/r/pull/9"]);

  const files = { kind: "files", supportsPullRequests: false };
  await assert.rejects(
    () => runPrCommand(["create", "--base", "main", "--head", "flow-7", "--title", "标题", "--body-file", "-"], { tracker: files }),
    /^Error: 文件模式没有 PR$/,
  );
});

test("stage 模板的 flowctl 命令渲染后都能被参数解析接受", () => {
  const stageDir = new URL("../skills/flow/stages/", import.meta.url);
  const issue = { url: "https://example.test/issues/52" };
  for (const file of readdirSync(stageDir).filter((name) => name.endsWith(".md")).sort()) {
    const template = readFileSync(new URL(file, stageDir), "utf8");
    const ciExceptions = file === "pr.md" || file === "ci-fix.md" ? stripGhCiExceptions(template) : template;
    assert.equal(ciExceptions.includes("gh "), false, `${file} still contains a gh command outside the CI exceptions`);

    const commands = [...template.matchAll(/`\{\{FLOWCTL\}\}([^`]+)`/g)].map((match) => match[0].slice(1, -1));
    if (commands.length === 0) continue;
    const values = {
      ...dispatchTemplateValues(52, issue, { stage: "review", round: 1, ticket: 5, findingsRound: 1 }, {
        repo: "git@example.test:fixture/flow.git",
        worktree: "/worktrees/flow-52",
        skipped: "无",
        baseBranch: "main",
      }),
      REASON: "initial",
      RUN_ID: "run_1",
    };
    for (const command of commands) {
      const rendered = renderDispatchSpec(command, values);
      const tokens = shellTokens(rendered);
      assert.equal(tokens[0], "node");
      assert.ok(tokens[2] === "issue" || tokens[2] === "pr");
      if (tokens[2] === "issue") parseIssueCommand(tokens.slice(3));
      else parsePrCommand(tokens.slice(3));
    }
  }
});

test("ADR 0013 记录 pr/ci-fix 模板直接用 gh 的 CI 例外", () => {
  const adr = readFileSync(
    new URL("../docs/adr/0013-tracker-abstraction-and-local-mode.md", import.meta.url),
    "utf8",
  );
  assert.match(adr, /gh pr checks/);
  assert.match(adr, /gh run view/);
  assert.match(adr, /gh run rerun/);
  assert.match(adr, /GitHub 独有例外/);
});

function shellTokens(text) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (const character of text) {
    if (quote !== null) {
      if (character === quote) quote = null;
      else current += character;
    } else if (character === '"' || character === "'") quote = character;
    else if (/\s/.test(character)) {
      if (current !== "") tokens.push(current);
      current = "";
    } else current += character;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}
