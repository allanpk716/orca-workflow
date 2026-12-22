import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fs from "node:fs/promises";
import test from "node:test";

import { establishCooldown } from "../skills/flow/github-api.mjs";
import { githubTracker } from "../skills/flow/tracker-github.mjs";
import {
  TRACKER_KINDS,
  createTracker,
  normalizeTrackerKind,
  readTrackerSetting,
  trackerDisplayName,
} from "../skills/flow/tracker.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

async function makeGithub({ issues = [], pulls = [], now } = {}) {
  const stateDir = await trackedMkdtemp(join(tmpdir(), "tracker-fake-"));
  const github = fakeGithub({ owner: "o", name: "r", issues, pulls });
  const gh = async (args, options = {}) => {
    return github.gh(args, options);
  };
  gh.fetch = github.fetch;
  return {
    github,
    stateDir,
    tracker: githubTracker({ gh, git: github.git, fetch: github.fetch, stateDir, ...(now === undefined ? {} : { now }) }),
  };
}

test("TRACKER_KINDS：只有 github 和 files", () => {
  assert.deepEqual(TRACKER_KINDS, ["github", "files"]);
});

test("createTracker：github 返回 GitHub 适配器", () => {
  const tracker = createTracker("github", { gh: async () => "" });
  assert.equal(tracker.kind, "github");
  assert.equal(tracker.supportsPullRequests, true);
});

test("createTracker：files 返回文件 Tracker 适配器，未知类型报错", () => {
  const tracker = createTracker("files", { git: async () => "/tmp/repo/.git" });
  assert.equal(tracker.kind, "files");
  assert.equal(tracker.supportsPullRequests, false);
  assert.throws(() => createTracker("gitlab", {}), /gitlab/);
});

test("normalizeTrackerKind：local 别名归一为 files，未知值为 null", () => {
  assert.equal(normalizeTrackerKind("github"), "github");
  assert.equal(normalizeTrackerKind("files"), "files");
  assert.equal(normalizeTrackerKind("local"), "files");
  assert.equal(normalizeTrackerKind("svn"), null);
});

test("trackerDisplayName：用显示名而不是配置值", () => {
  assert.equal(trackerDisplayName("github"), "GitHub");
  assert.equal(trackerDisplayName("files"), "文件 Tracker");
});

test("readTrackerSetting：解析带 scope 的 git config 输出", async () => {
  const calls = [];
  const git = async (args, options = {}) => {
    calls.push({ args, options });
    return "local\tgithub\n";
  };
  assert.deepEqual(await readTrackerSetting({ cwd: "/repo", git }), { kind: "github", scope: "local" });
  assert.deepEqual(calls, [{ args: ["config", "--show-scope", "--get", "flow.tracker"], options: { cwd: "/repo" } }]);
});

test("readTrackerSetting：global scope、未设置和非法值", async () => {
  const global = async () => "global\tlocal\n";
  assert.deepEqual(await readTrackerSetting({ git: global }), { kind: "files", scope: "global" });
  const unset = async () => {
    throw new Error("exit code 1");
  };
  assert.equal(await readTrackerSetting({ git: unset }), null);
  const invalid = async () => "local\tsvn\n";
  assert.equal(await readTrackerSetting({ git: invalid }), null);
});

test("githubTracker.getIssue：走 API 读取并归一化字段", async () => {
  const { github, tracker } = await makeGithub({
    issues: [{
      number: 7,
      title: "Flow #7",
      body: "正文",
      state: "OPEN",
      labels: ["flow:fix", "flow:active"],
      comments: [
        { id: 101, body: "第一条", createdAt: "2026-12-21T00:00:00Z", url: "https://github.com/o/r/issues/7#issuecomment-101" },
      ],
    }],
  });
  assert.deepEqual(await tracker.getIssue(7), {
    number: 7,
    title: "Flow #7",
    body: "正文",
    state: "OPEN",
    labels: ["flow:fix", "flow:active"],
    url: "https://github.com/o/r/issues/7",
    parent: null,
    comments: [
      { id: 101, body: "第一条", createdAt: "2026-12-21T00:00:00Z", url: "https://github.com/o/r/issues/7#issuecomment-101" },
    ],
  });
  assert.equal(github.requests.some((request) => request.kind === "rest" && request.path.includes("/issues?")), true);
  assert.equal(github.requests.some((request) => request.kind === "graphql"), true);
});

test("githubTracker.getIssue：GraphQL 主限流进入整机冷却并记录恢复时间", async () => {
  const until = new Date(2027, 0, 1, 13, 45).getTime();
  const { github, stateDir, tracker } = await makeGithub({
    issues: [{ number: 7, title: "Flow #7", labels: ["flow:active"] }],
  });
  github.state.rateLimit.graphql = {
    limit: 5000,
    remaining: 1,
    reset: Math.floor(until / 1000),
  };

  await assert.rejects(() => tracker.getIssue(7), (error) => {
    assert.equal(error.code, "github_cooldown");
    assert.equal(error.until, until);
    assert.equal(error.message, "GitHub 限流冷却中，至 13:45 恢复");
    return true;
  });
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "github-cooldown.json"), "utf8")), {
    until,
    level: 0,
    reason: "GitHub HTTP 200 rate limit",
  });
});

test("githubTracker.getIssue：REST 403 主限流进入整机冷却", async () => {
  const until = new Date(2027, 0, 1, 13, 45).getTime();
  const { github, stateDir, tracker } = await makeGithub({
    issues: [{ number: 7, title: "Flow #7", labels: ["flow:active"] }],
  });
  github.state.force = {
    status: 403,
    body: { message: "API rate limit exceeded" },
    headers: { "x-ratelimit-reset": String(Math.floor(until / 1000)) },
    noRateHeaders: true,
  };

  await assert.rejects(() => tracker.getIssue(7), (error) => {
    assert.equal(error.code, "github_cooldown");
    assert.equal(error.until, until);
    return true;
  });
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "github-cooldown.json"), "utf8")), {
    until,
    level: 0,
    reason: "GitHub HTTP 403 rate limit",
  });
});

test("githubTracker：冷却中读写直接失败，到点后读取会忽略过期标记", async () => {
  const startedAt = new Date(2026, 11, 22, 12, 0).getTime();
  const now = { value: startedAt };
  const { github, stateDir, tracker } = await makeGithub({
    issues: [{ number: 7, title: "T", labels: ["flow:active"] }],
    now: () => now.value,
  });
  const markerFile = join(stateDir, "github-cooldown.json");
  const until = startedAt + 60_000;
  await fs.writeFile(markerFile, `${JSON.stringify({ until, level: 0, reason: "GraphQL: API rate limit exceeded" })}\n`);

  for (const operation of [() => tracker.getIssue(7), () => tracker.addComment(7, "写"), () => tracker.check()]) {
    await assert.rejects(operation, (error) => {
      assert.equal(error.code, "github_cooldown");
      assert.equal(error.until, until);
      return true;
    });
  }
  assert.equal(github.requests.length, 0);

  now.value = until + 1;
  await fs.writeFile(markerFile, `${JSON.stringify({ until: now.value - 1, level: 2, reason: "old" })}\n`);
  const recovered = githubTracker({ gh: github.gh, git: github.git, fetch: github.fetch, stateDir, now: () => now.value });
  assert.deepEqual(await recovered.getIssue(7), {
    number: 7,
    title: "T",
    body: "",
    state: "OPEN",
    labels: ["flow:active"],
    url: "https://github.com/o/r/issues/7",
    parent: null,
    comments: [],
  });
  assert.equal(github.requests.length > 0, true);
  assert.equal(existsSync(markerFile), true);
});

test("githubTracker：次级限流优先使用 Retry-After", async () => {
  const startedAt = new Date(2026, 11, 22, 12, 0).getTime();
  const now = { value: startedAt };
  const { github, stateDir, tracker } = await makeGithub({
    issues: [{ number: 7, title: "T", labels: [] }],
    now: () => now.value,
  });
  github.state.force = { status: 429, noRateHeaders: true, headers: { "retry-after": "30" } };

  await assert.rejects(() => tracker.getIssue(7), (error) => {
    assert.equal(error.code, "github_cooldown");
    assert.equal(error.until, startedAt + 30_000);
    return true;
  });
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "github-cooldown.json"), "utf8")), {
    until: startedAt + 30_000,
    level: 0,
    reason: "GitHub HTTP 429 rate limit",
  });
});

test("GitHub 冷却：拿不到重置时间时按 60 秒指数退避，上限 15 分钟", async () => {
  const startedAt = new Date(2026, 11, 22, 12, 0).getTime();
  const now = { value: startedAt };
  const stateDir = await trackedMkdtemp(join(tmpdir(), "tracker-cooldown-backoff-"));
  const markerFile = join(stateDir, "github-cooldown.json");
  const fail = async () => establishCooldown(new Error("secondary rate limit"), {
    stateDir,
    now: () => now.value,
    skipRateLimitProbe: true,
  });
  const marker = () => JSON.parse(readFileSync(markerFile, "utf8"));

  assert.deepEqual(await fail(), { until: startedAt + 60_000, level: 1, reason: "secondary rate limit" });
  assert.deepEqual(marker(), { until: startedAt + 60_000, level: 1, reason: "secondary rate limit" });

  now.value = startedAt + 60_001;
  await fail();
  assert.deepEqual(marker(), { until: now.value + 120_000, level: 2, reason: "secondary rate limit" });

  now.value = startedAt + 180_002;
  await fail();
  assert.deepEqual(marker(), { until: now.value + 240_000, level: 3, reason: "secondary rate limit" });

  await fs.writeFile(markerFile, `${JSON.stringify({ until: now.value - 1, level: 8, reason: "old" })}\n`);
  now.value += 1;
  await fail();
  assert.deepEqual(marker(), { until: now.value + 900_000, level: 9, reason: "secondary rate limit" });
});

test("githubTracker.ref：已知 issue 返回原 URL，同仓库其他编号拼出 issue URL", async () => {
  const { tracker } = await makeGithub({ issues: [{ number: 7, title: "T", labels: [] }] });
  await tracker.getIssue(7);
  assert.equal(tracker.ref(7), "https://github.com/o/r/issues/7");
  assert.equal(tracker.ref(8), "https://github.com/o/r/issues/8");
});

test("githubTracker.ref：没读过任何 issue 时报错", () => {
  const tracker = createTracker("github", { gh: async () => "" });
  assert.throws(() => tracker.ref(7), /#7/);
});

test("githubTracker.setLabels：沿用 gh issue edit 的参数形状", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return "";
  };
  const tracker = createTracker("github", { gh });
  await tracker.setLabels(7, { add: "flow:stopped", remove: ["flow:active"] });
  await tracker.setLabels(7, { add: ["flow:done", "flow:merged"], remove: [] });
  await tracker.setLabels(7, { add: [], remove: ["flow:active"] });
  assert.deepEqual(calls.filter((args) => !["auth", "repo"].includes(args[0])), [
    ["issue", "edit", "7", "--add-label", "flow:stopped", "--remove-label", "flow:active"],
    ["issue", "edit", "7", "--add-label", "flow:done,flow:merged"],
    ["issue", "edit", "7", "--remove-label", "flow:active"],
  ]);
});

test("githubTracker 评论：addComment 沿用 gh issue comment，editComment 沿用 PATCH", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return "";
  };
  const tracker = createTracker("github", { gh });
  assert.deepEqual(await tracker.addComment(7, "<!-- flow:base-branch=main -->"), {
    id: null,
    url: null,
    createdAt: null,
  });
  await tracker.editComment(101, "progress");
  assert.deepEqual(calls.filter((args) => !["auth", "repo"].includes(args[0])), [
    ["issue", "comment", "7", "--body", "<!-- flow:base-branch=main -->"],
    ["api", "-X", "PATCH", "repos/{owner}/{repo}/issues/comments/101", "-f", "body=progress"],
  ]);
});

test("githubTracker.closeIssue：默认不带参数，评论和 not planned 照旧透传", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return "";
  };
  const tracker = createTracker("github", { gh });
  await tracker.closeIssue(7);
  await tracker.closeIssue(8, { comment: "已由 flow-7 的提交 abcdef 完成" });
  await tracker.closeIssue(9, { reason: "not planned" });
  assert.deepEqual(calls.filter((args) => !["auth", "repo"].includes(args[0])), [
    ["issue", "close", "7"],
    ["issue", "close", "8", "--comment", "已由 flow-7 的提交 abcdef 完成"],
    ["issue", "close", "9", "--reason", "not planned"],
  ]);
});

test("githubTracker.createIssue：沿用 gh issue create 并解析编号", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return "https://github.com/o/r/issues/12\n";
  };
  const tracker = createTracker("github", { gh });
  assert.deepEqual(
    await tracker.createIssue({ title: "标题", body: "正文", labels: ["flow:fix", "flow:active"] }),
    { number: 12, url: "https://github.com/o/r/issues/12" },
  );
  assert.deepEqual(calls.filter((args) => !["auth", "repo"].includes(args[0])), [
    ["issue", "create", "--title", "标题", "--body", "正文", "--label", "flow:fix,flow:active"],
  ]);
  assert.equal(tracker.ref(12), "https://github.com/o/r/issues/12");
  const broken = createTracker("github", {
    gh: async () => "not a url",
  });
  await assert.rejects(() => broken.createIssue({ title: "t", body: "b" }), /gh issue create returned an unexpected URL: not a url/);
});

test("githubTracker.editIssueBody：用 --body-file - 传正文", async () => {
  const calls = [];
  const gh = async (args, options = {}) => {
    calls.push({ args, options });
    return "";
  };
  const tracker = createTracker("github", { gh });
  await tracker.editIssueBody(7, "新正文");
  assert.deepEqual(
    calls.filter(({ args }) => !["auth", "repo"].includes(args[0])),
    [{ args: ["issue", "edit", "7", "--body-file", "-"], options: { input: "新正文" } }],
  );
});

test("githubTracker.listIssues：走 API 读取、按 label 过滤并归一化行", async () => {
  const { github, tracker } = await makeGithub({
    issues: [{
      number: 7,
      title: "Flow #7",
      state: "OPEN",
      labels: ["flow:fix", "flow:active"],
    }],
  });
  assert.deepEqual(await tracker.listIssues({ state: "open", label: "flow:active" }), [
    {
      number: 7,
      title: "Flow #7",
      state: "OPEN",
      labels: ["flow:fix", "flow:active"],
      url: "https://github.com/o/r/issues/7",
      parent: null,
    },
  ]);
  assert.equal(github.requests.some((request) => request.kind === "rest" && request.path.includes("/issues?")), true);
  assert.equal(github.requests.some((request) => request.kind === "graphql"), true);
});

test("githubTracker.listIssues：withComments 走 GraphQL 并归一化评论", async () => {
  const { github, tracker } = await makeGithub({
    issues: [{
      number: 12,
      title: "待办",
      state: "OPEN",
      body: "依赖: #7",
      labels: ["needs-triage"],
      comments: [{ id: 101, body: "讨论", createdAt: "2026-12-21T00:00:00Z", url: "https://github.com/o/r/issues/12#issuecomment-101" }],
    }],
  });
  assert.deepEqual(await tracker.listIssues({ state: "open", withComments: true }), [
    {
      number: 12,
      title: "待办",
      state: "OPEN",
      labels: ["needs-triage"],
      url: "https://github.com/o/r/issues/12",
      parent: null,
      body: "依赖: #7",
      comments: [{ id: 101, body: "讨论", createdAt: "2026-12-21T00:00:00Z", url: "https://github.com/o/r/issues/12#issuecomment-101" }],
    },
  ]);
  const query = String(github.requests.find((request) => request.kind === "graphql")?.query ?? "");
  assert.match(query, /issues\(first:10,states:OPEN,after:\$issueAfter\)/);
  assert.match(query, /body/);
  assert.match(query, /comments\(first:100\)\{nodes\{databaseId id body createdAt url\}pageInfo\{hasNextPage endCursor\}\}/);
});

test("githubTracker.listTickets：走 API 读取并归一化行", async () => {
  const { github, tracker } = await makeGithub({
    issues: [
      { number: 7, title: "Flow #7", labels: ["flow:active"] },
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
  assert.deepEqual(await tracker.listTickets(7), [
    {
      number: 1,
      title: "票一",
      state: "OPEN",
      url: "https://github.com/o/r/issues/1",
      labels: ["flow:skipped"],
      blockedBy: [2],
    },
  ]);
  const query = String(github.requests.find((request) => request.kind === "graphql")?.query ?? "");
  assert.match(query, /subIssues\(first:100\)/);
  assert.equal(github.requests.some((request) => request.kind === "rest" && request.path.includes("/issues?")), true);
});

test("githubTracker.ticketSummary：走 API 读取并统计子 issue", async () => {
  const { github, tracker } = await makeGithub({
    issues: [
      { number: 7, title: "Flow #7", labels: ["flow:active"] },
      ...Array.from({ length: 14 }, (_, index) => ({
        number: 1000 + index,
        parent: 7,
        state: index < 4 ? "CLOSED" : "OPEN",
      })),
    ],
  });
  assert.deepEqual(await tracker.ticketSummary(7), { completed: 4, total: 14 });
  assert.equal(github.requests.some((request) => request.kind === "graphql"), true);
  assert.equal(github.requests.some((request) => request.path === "graphql" && String(request.query ?? "").includes("subIssues(")), true);
});

test("githubTracker.issueStates：批量查询编号状态，缺失编号仍可用", async () => {
  const { github, tracker } = await makeGithub({
    issues: [
      { number: 59, state: "OPEN", labels: [] },
      { number: 60, state: "CLOSED", labels: [] },
    ],
  });
  assert.deepEqual(await tracker.issueStates([59, 60, 61]), new Map([
    [59, "OPEN"],
    [60, "CLOSED"],
    [61, null],
  ]));
  const statesQuery = String(github.requests
    .find((request) => request.kind === "graphql" && String(request.query ?? "").includes("n0i: issue(number:"))?.query ?? "");
  assert.match(statesQuery, /n0i: issue\(number:\$number0\)\{/);
  assert.match(statesQuery, /n0p: pullRequest\(number:\$number0\)\{/);

  const partial = await makeGithub({
    issues: [{ number: 59, state: "CLOSED", labels: [] }],
  });
  assert.deepEqual(await partial.tracker.issueStates([59, 99999]), new Map([[59, "CLOSED"], [99999, null]]));

  const offline = await makeGithub({ issues: [{ number: 59, state: "OPEN", labels: [] }] });
  offline.github.state.graphqlError = () => new Error("dependency timeout");
  await assert.rejects(() => offline.tracker.issueStates([59]), /GitHub 请求失败：dependency timeout/);
  assert.deepEqual(await tracker.issueStates([]), new Map());
});

test("githubTracker.findPullRequest：走 API 读取，OPEN 才返回详情", async () => {
  const details = {
    number: 9,
    url: "https://github.com/o/r/pull/9",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: [],
  };
  const open = await makeGithub({
    pulls: [{
      number: 9,
      url: "https://github.com/o/r/pull/9",
      state: "OPEN",
      headBranch: "flow-7",
      isDraft: false,
      mergeable: "MERGEABLE",
      checks: [],
    }],
  });
  assert.deepEqual(await open.tracker.findPullRequest("flow-7"), details);
  assert.equal(open.github.requests.some((request) => request.kind === "rest" && request.path.includes("/pulls?")), true);
  assert.equal(open.github.requests.some((request) =>
    request.kind === "graphql" && String(request.query ?? "").includes("pullRequest(number:")), true);

  const merged = await makeGithub({
    pulls: [{ number: 9, url: "https://github.com/o/r/pull/9", state: "MERGED", headBranch: "flow-7" }],
  });
  assert.deepEqual(
    await merged.tracker.findPullRequest("flow-7"),
    { number: 9, url: "https://github.com/o/r/pull/9", state: "MERGED" },
  );
  assert.equal(merged.github.requests.some((request) => request.kind === "graphql"), true);

  const none = await makeGithub();
  assert.equal(await none.tracker.findPullRequest("flow-7"), null);
});

test("githubTracker 的 PR 写操作沿用 gh 命令", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return "https://github.com/o/r/pull/9\n";
  };
  const tracker = createTracker("github", { gh });
  assert.deepEqual(
    await tracker.createPullRequest({ base: "main", head: "flow-7", title: "T", body: "B" }),
    { number: 9, url: "https://github.com/o/r/pull/9" },
  );
  await tracker.mergePullRequest(9);
  assert.deepEqual(calls.filter((args) => !["auth", "repo"].includes(args[0])), [
    ["pr", "create", "--base", "main", "--head", "flow-7", "--title", "T", "--body", "B"],
    ["pr", "merge", "9", "--squash"],
  ]);
});

test("githubTracker.check：gh auth status 失败时报错并带修法", async () => {
  const calls = [];
  const gh = async (args, options = {}) => {
    calls.push({ args, options });
    throw new Error("not logged in");
  };
  const tracker = createTracker("github", { gh });
  await assert.rejects(() => tracker.check(), (error) => {
    assert.equal(error.message, "gh auth status failed: not logged in");
    assert.equal(error.fix, "run: gh auth login, then gh auth setup-git");
    return true;
  });
  assert.deepEqual(calls, [{ args: ["auth", "status"], options: { timeout: 15_000 } }]);
  await createTracker("github", { gh: async () => "" }).check();
});

test("githubTracker.ensureLabels：沿用 label list/create，返回新建的标签", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    if (args[0] === "label" && args[1] === "list") return JSON.stringify([{ name: "flow:active" }]);
    return "";
  };
  const tracker = createTracker("github", { gh });
  assert.deepEqual(await tracker.ensureLabels(["flow:active", "flow:ready", "flow:done"]), ["flow:ready", "flow:done"]);
  assert.deepEqual(calls, [
    ["label", "list", "--json", "name", "--limit", "200"],
    ["label", "create", "flow:ready"],
    ["label", "create", "flow:done"],
  ]);
});
