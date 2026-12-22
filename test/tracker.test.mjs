import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import fs from "node:fs/promises";
import test from "node:test";

import { githubTracker } from "../skills/flow/tracker-github.mjs";
import {
  TRACKER_KINDS,
  createTracker,
  normalizeTrackerKind,
  readTrackerSetting,
  trackerDisplayName,
} from "../skills/flow/tracker.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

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

test("githubTracker.getIssue：沿用 gh issue view 命令并归一化字段", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return JSON.stringify({
      title: "Flow #7",
      body: "正文",
      state: "OPEN",
      url: "https://github.com/o/r/issues/7",
      labels: [{ name: "flow:fix" }, { name: "flow:active" }],
      comments: [
        { id: 101, body: "第一条", createdAt: "2026-12-21T00:00:00Z", url: "https://github.com/o/r/issues/7#issuecomment-101" },
      ],
    });
  };
  const tracker = createTracker("github", { gh });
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
  assert.deepEqual(calls, [["issue", "view", "7", "--json", "labels,state,body,title,url,comments"]]);
});

test("githubTracker.getIssue：GraphQL 主限流进入整机冷却并记录恢复时间", async () => {
  const state = await trackedMkdtemp(join(tmpdir(), "tracker-cooldown-reset-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const until = new Date(2027, 0, 1, 13, 45).getTime();
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "rate_limit") {
      return JSON.stringify({
        resources: {
          core: { remaining: 0, reset: Math.floor((until - 60_000) / 1000) },
          graphql: { remaining: 0, reset: Math.floor(until / 1000) },
        },
      });
    }
    throw new Error("GraphQL: API rate limit exceeded");
  };
  try {
    const tracker = createTracker("github", { gh });
    await assert.rejects(() => tracker.getIssue(7), (error) => {
      assert.equal(error.code, "github_cooldown");
      assert.equal(error.until, until);
      assert.equal(error.message, "GitHub 限流冷却中，至 13:45 恢复");
      return true;
    });
    assert.deepEqual(calls, [
      ["issue", "view", "7", "--json", "labels,state,body,title,url,comments"],
      ["api", "rate_limit"],
    ]);
    assert.deepEqual(JSON.parse(readFileSync(join(state, "orca-workflow", "github-cooldown.json"), "utf8")), {
      until,
      level: 0,
      reason: "GraphQL: API rate limit exceeded",
    });
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("githubTracker.getIssue：识别 GitHub 真实主限流报错 already exceeded", async () => {
  const state = await trackedMkdtemp(join(tmpdir(), "tracker-cooldown-already-exceeded-"));
  const until = new Date(2027, 0, 1, 13, 45).getTime();
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "rate_limit") {
      return JSON.stringify({
        resources: {
          graphql: { remaining: 0, reset: Math.floor(until / 1000) },
        },
      });
    }
    throw new Error("GraphQL: API rate limit already exceeded for user ID 1176000.");
  };
  const tracker = githubTracker({ gh, stateDir: state });

  await assert.rejects(() => tracker.getIssue(7), (error) => {
    assert.equal(error.code, "github_cooldown");
    assert.equal(error.until, until);
    return true;
  });
  assert.deepEqual(calls, [
    ["issue", "view", "7", "--json", "labels,state,body,title,url,comments"],
    ["api", "rate_limit"],
  ]);
  assert.deepEqual(JSON.parse(readFileSync(join(state, "github-cooldown.json"), "utf8")), {
    until,
    level: 0,
    reason: "GraphQL: API rate limit already exceeded for user ID 1176000.",
  });
});

test("githubTracker：冷却中读写直接失败，到点后首次成功调用清除标记", async () => {
  const state = await trackedMkdtemp(join(tmpdir(), "tracker-cooldown-active-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const markerFile = join(state, "orca-workflow", "github-cooldown.json");
  const until = new Date(2027, 0, 1, 14, 15).getTime();
  const issue = JSON.stringify({ title: "T", url: "https://github.com/o/r/issues/7" });
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return issue;
  };
  try {
    await fs.mkdir(dirname(markerFile), { recursive: true });
    await fs.writeFile(markerFile, `${JSON.stringify({ until, level: 0, reason: "GraphQL: API rate limit exceeded" })}\n`);
    const tracker = createTracker("github", { gh });
    for (const operation of [() => tracker.getIssue(7), () => tracker.addComment(7, "写"), () => tracker.check()]) {
      await assert.rejects(operation, (error) => {
        assert.equal(error.code, "github_cooldown");
        assert.equal(error.until, until);
        return true;
      });
    }
    assert.deepEqual(calls, []);

    await fs.writeFile(markerFile, `${JSON.stringify({ until: Date.now() - 1, level: 2, reason: "old" })}\n`);
    assert.deepEqual(await tracker.getIssue(7), {
      number: 7,
      title: "T",
      body: null,
      state: null,
      labels: [],
      url: "https://github.com/o/r/issues/7",
      parent: null,
      comments: [],
    });
    assert.deepEqual(calls, [["issue", "view", "7", "--json", "labels,state,body,title,url,comments"]]);
    assert.equal(existsSync(markerFile), false);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("githubTracker：次级限流优先使用 Retry-After", async () => {
  const state = await trackedMkdtemp(join(tmpdir(), "tracker-cooldown-retry-after-"));
  const startedAt = new Date(2026, 11, 22, 12, 0).getTime();
  const now = { value: startedAt };
  const gh = async () => {
    throw new Error("HTTP 429: secondary rate limit\nRetry-After: 30");
  };
  const tracker = githubTracker({ gh, stateDir: state, now: () => now.value });

  await assert.rejects(() => tracker.getIssue(7), (error) => {
    assert.equal(error.code, "github_cooldown");
    assert.equal(error.until, startedAt + 30_000);
    return true;
  });
  assert.deepEqual(JSON.parse(readFileSync(join(state, "github-cooldown.json"), "utf8")), {
    until: startedAt + 30_000,
    level: 0,
    reason: "HTTP 429: secondary rate limit",
  });
});

test("githubTracker：拿不到重置时间时按 60 秒指数退避，上限 15 分钟", async () => {
  const state = await trackedMkdtemp(join(tmpdir(), "tracker-cooldown-backoff-"));
  const startedAt = new Date(2026, 11, 22, 12, 0).getTime();
  const now = { value: startedAt };
  const gh = async (args) => {
    if (args[0] === "api" && args[1] === "rate_limit") throw new Error("rate_limit probe failed");
    throw new Error("secondary rate limit");
  };
  const markerFile = join(state, "github-cooldown.json");
  const tracker = githubTracker({ gh, stateDir: state, now: () => now.value });
  const fail = () => assert.rejects(() => tracker.getIssue(7), /GitHub 限流冷却中/);
  const marker = () => JSON.parse(readFileSync(markerFile, "utf8"));

  await fail();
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
  const gh = async () => JSON.stringify({ title: "T", url: "https://github.com/o/r/issues/7" });
  const tracker = createTracker("github", { gh });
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
  assert.deepEqual(calls, [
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
  assert.deepEqual(calls, [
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
  assert.deepEqual(calls, [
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
  assert.deepEqual(calls, [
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
  assert.deepEqual(calls, [{ args: ["issue", "edit", "7", "--body-file", "-"], options: { input: "新正文" } }]);
});

test("githubTracker.listIssues：按 label 查询沿用 gh issue list 并归一化行", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return JSON.stringify([
      {
        number: 7,
        title: "Flow #7",
        state: "OPEN",
        url: "https://github.com/o/r/issues/7",
        labels: [{ name: "flow:fix" }, { name: "flow:active" }],
        parent: null,
      },
    ]);
  };
  const tracker = createTracker("github", { gh });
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
  assert.deepEqual(calls, [
    ["issue", "list", "--state", "open", "--label", "flow:active", "--json", "number,title,labels,url,state,parent"],
  ]);
});

test("githubTracker.listIssues：withComments 走 GraphQL 分页并归一化评论", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 12,
                title: "待办",
                state: "OPEN",
                url: "https://github.com/o/r/issues/12",
                body: "依赖: #7",
                comments: { nodes: [{ body: "讨论" }], pageInfo: { hasNextPage: false, endCursor: null } },
                labels: { nodes: [{ name: "needs-triage" }] },
                parent: null,
              },
            ],
          },
        },
      },
    });
  };
  const tracker = createTracker("github", { gh });
  assert.deepEqual(await tracker.listIssues({ state: "open", withComments: true }), [
    {
      number: 12,
      title: "待办",
      state: "OPEN",
      labels: ["needs-triage"],
      url: "https://github.com/o/r/issues/12",
      parent: null,
      body: "依赖: #7",
      comments: [{ id: null, body: "讨论", createdAt: null, url: null }],
    },
  ]);
  const query = String(calls[0][calls[0].indexOf("-f") + 1]).slice("query=".length);
  assert.match(query, /issues\(first:100,states:OPEN,after:\$after\)/);
  assert.match(query, /body/);
  assert.match(query, /comments\(first:100\)\{nodes\{body\}pageInfo\{hasNextPage endCursor\}\}/);
  assert.deepEqual(calls[0].slice(0, 6), ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}"]);
});

test("githubTracker.listTickets：沿用子 issue GraphQL 查询并归一化行", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return JSON.stringify({
      data: {
        repository: {
          issue: {
            subIssues: {
              nodes: [
                {
                  number: 1,
                  state: "OPEN",
                  url: "https://github.com/o/r/issues/1",
                  title: "票一",
                  labels: { nodes: [{ name: "flow:skipped" }] },
                  blockedBy: { nodes: [{ number: 2 }] },
                },
              ],
            },
          },
        },
      },
    });
  };
  const tracker = createTracker("github", { gh });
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
  const query = String(calls[0][calls[0].indexOf("-f") + 1]).slice("query=".length);
  assert.match(query, /subIssues\(first:100\)/);
  assert.deepEqual(calls[0].slice(-2), ["-F", "number=7"]);
});

test("githubTracker.ticketSummary：沿用 sub_issues_summary API", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return JSON.stringify({ completed: 4, total: 14 });
  };
  const tracker = createTracker("github", { gh });
  assert.deepEqual(await tracker.ticketSummary(7), { completed: 4, total: 14 });
  assert.deepEqual(calls, [["api", "repos/{owner}/{repo}/issues/7", "--jq", ".sub_issues_summary"]]);
});

test("githubTracker.issueStates：批量查询编号状态，错误里的部分数据仍可用", async () => {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    return JSON.stringify({
      data: { repository: { n0: { number: 59, state: "OPEN" }, n1: { number: 60, state: "closed" }, n2: null } },
    });
  };
  const tracker = createTracker("github", { gh });
  assert.deepEqual(await tracker.issueStates([59, 60, 61]), new Map([
    [59, "OPEN"],
    [60, "CLOSED"],
    [61, null],
  ]));
  assert.equal(String(calls[0].at(-1)), "number2=61");

  const partial = createTracker("github", {
    gh: async () => {
      throw new Error(
        'gh: Could not resolve to an issue or pull request with the number of 99999.\n' +
          '{"data":{"repository":{"n0":{"number":59,"state":"CLOSED"},"n1":null}},"errors":[{"type":"NOT_FOUND"}]}',
      );
    },
  });
  assert.deepEqual(await partial.issueStates([59, 99999]), new Map([[59, "CLOSED"], [99999, null]]));

  const offline = createTracker("github", {
    gh: async () => {
      throw new Error("dependency timeout");
    },
  });
  await assert.rejects(() => offline.issueStates([59]), /dependency timeout/);
  assert.deepEqual(await tracker.issueStates([]), new Map());
});

test("githubTracker.findPullRequest：先 list，只有 OPEN 才补 pr view", async () => {
  const details = {
    number: 9,
    url: "https://github.com/o/r/pull/9",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: [],
  };
  const open = { number: 9, url: "https://github.com/o/r/pull/9", state: "OPEN" };
  const makeGh = (listed) => {
    const calls = [];
    return {
      calls,
      gh: async (args) => {
        calls.push(args);
        if (args[1] === "list") return JSON.stringify([listed]);
        if (args[1] === "view") return JSON.stringify(details);
        return "";
      },
    };
  };
  const openGh = makeGh(open);
  assert.deepEqual(await createTracker("github", { gh: openGh.gh }).findPullRequest("flow-7"), details);
  assert.deepEqual(openGh.calls, [
    ["pr", "list", "--head", "flow-7", "--state", "all", "--json", "number,url,state", "--limit", "1"],
    ["pr", "view", "9", "--json", "number,url,state,isDraft,mergeable,statusCheckRollup"],
  ]);

  const mergedGh = makeGh({ number: 9, url: "https://github.com/o/r/pull/9", state: "MERGED" });
  assert.deepEqual(
    await createTracker("github", { gh: mergedGh.gh }).findPullRequest("flow-7"),
    { number: 9, url: "https://github.com/o/r/pull/9", state: "MERGED" },
  );
  assert.equal(mergedGh.calls.length, 1);

  const noneGh = makeGh(null);
  assert.equal(await createTracker("github", { gh: noneGh.gh }).findPullRequest("flow-7"), null);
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
  assert.deepEqual(calls, [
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
