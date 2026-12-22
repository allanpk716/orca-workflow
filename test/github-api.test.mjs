import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import os from "node:os";
import test from "node:test";

import { createGithubApi, readCooldownMarker, readGithubBudget } from "../skills/flow/github-api.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

test("github-api.rest：同一路径第二次带 ETag 返回 304 且不新增花费日志", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-etag-"));
  const github = fakeGithub({ owner: "allan", name: "workflow" });
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000 });
  const path = "/repos/allan/workflow/issues?state=all&per_page=1";

  const first = await api.rest(path);
  const second = await api.rest(path, { etag: first.etag });

  assert.equal(second.status, 304);
  assert.equal(second.body, null);
  assert.deepEqual(
    github.requests.map(({ kind, status }) => ({ kind, status })),
    [{ kind: "rest", status: 200 }, { kind: "rest", status: 304 }],
  );
  const usage = await fs.readFile(join(stateDir, "github-usage.jsonl"), "utf8");
  assert.equal(usage.trim().split("\n").length, 1);
  assert.equal(github.state.rateLimit.core.remaining, 4999);
});

test("github-api：每个读响应更新预算，recordRoundCost 写入本轮花费", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-budget-"));
  const github = fakeGithub();
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000 });

  await api.rest("/repos/o/r/issues");
  await api.recordRoundCost(3);

  const budget = JSON.parse(await fs.readFile(join(stateDir, "github-budget.json"), "utf8"));
  assert.equal(budget.version, 1);
  assert.equal(budget.lastRoundCost, 3);
  assert.equal(budget.buckets.core.remaining, 4999);
  assert.equal(budget.buckets.core.reset, 1_900_000_000_000);
  assert.equal(budget.buckets.core.observedAt, 1_000);
  assert.deepEqual(readGithubBudget({ stateDir }), budget);
  assert.equal(readGithubBudget({ stateDir: join(stateDir, "missing") }), null);
});

test("github-api：剩余额度为 0 时写入冷却，冷却中除 rate_limit 外不发请求", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-cooldown-"));
  const github = fakeGithub();
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000 });
  github.state.rateLimit.core.remaining = 0;

  await assert.rejects(() => api.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_cooldown");
    assert.equal(error.until, 1_900_000_000_000);
    return true;
  });
  await assert.rejects(() => api.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_cooldown");
    return true;
  });
  assert.equal(github.requests.length, 1);

  await assert.rejects(() => api.rest("/rate_limit"), (error) => error.code === "github_cooldown");
  assert.equal(github.requests.length, 2);
  assert.deepEqual(github.requests.map((request) => request.path), ["/repos/o/r/issues", "/rate_limit"]);
});

test("github-api：限流恢复时间优先 Retry-After，其次 reset", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-reset-"));
  const github = fakeGithub();
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000 });
  github.state.force = {
    status: 429,
    headers: { "x-ratelimit-reset": "60" },
    noRateHeaders: true,
  };
  await assert.rejects(() => api.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_cooldown");
    assert.equal(error.until, 60_000);
    return true;
  });

  const retryStateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-retry-later-"));
  const retryGithub = fakeGithub();
  const retryApi = createGithubApi({ ...retryGithub, stateDir: retryStateDir, now: () => 1_000 });
  retryGithub.state.force = { status: 429, headers: { "retry-after": "30" }, noRateHeaders: true };

  await assert.rejects(() => retryApi.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_cooldown");
    assert.equal(error.until, 31_000);
    return true;
  });

  const secondaryStateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-secondary-"));
  const secondaryGithub = fakeGithub();
  const secondaryApi = createGithubApi({ ...secondaryGithub, stateDir: secondaryStateDir, now: () => 1_000 });
  secondaryGithub.state.force = {
    status: 403,
    headers: { "retry-after": "60", "x-ratelimit-reset": "3000" },
    noRateHeaders: true,
  };
  await assert.rejects(() => secondaryApi.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_cooldown");
    assert.equal(error.until, 61_000);
    return true;
  });
});

test("github-api：权限不足的 403 不是限流，报 github_http 且不写冷却", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-403-"));
  const github = fakeGithub();
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000 });
  github.state.force = {
    status: 403,
    body: { message: "Resource not accessible by personal access token" },
    headers: {},
    noRateHeaders: true,
  };

  await assert.rejects(() => api.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_http");
    assert.equal(error.message, "GitHub 请求失败：HTTP 403 /repos/o/r/issues");
    return true;
  });
  assert.equal(readCooldownMarker({ stateDir, now: () => 2_000 }), null);
  assert.equal(github.requests.some((request) => request.path === "/rate_limit"), false);
});

test("github-api：正文的 rate limit 字样让 403 进入冷却", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-403-text-"));
  const github = fakeGithub();
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000 });
  github.state.force = {
    status: 403,
    body: { message: "You have exceeded a secondary rate limit" },
    headers: { "x-ratelimit-remaining": "4000", "x-ratelimit-reset": "3000" },
  };

  await assert.rejects(() => api.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_cooldown");
    assert.equal(error.until, 61_000);
    return true;
  });
  assert.deepEqual(JSON.parse(await fs.readFile(join(stateDir, "github-cooldown.json"), "utf8")), {
    until: 61_000,
    level: 1,
    reason: "GitHub HTTP 403 rate limit",
  });
});

test("github-api：401、网络错误、其他 HTTP 错误使用共享错误码和文案", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-errors-"));
  const github = fakeGithub();
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000 });

  github.state.force = { status: 401, headers: {}, noRateHeaders: true };
  await assert.rejects(() => api.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_auth");
    assert.equal(error.message, "GitHub token 无效或已过期：运行 gh auth login");
    return true;
  });

  github.state.force = { status: 500, headers: {}, noRateHeaders: true };
  await assert.rejects(() => api.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_http");
    assert.equal(error.message, "GitHub 请求失败：HTTP 500 /repos/o/r/issues");
    return true;
  });

  github.state.force = null;
  github.state.networkError = new Error("fetch failed: ghp_SECRET_TOKEN");
  await assert.rejects(() => api.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_network");
    assert.equal(error.message, "GitHub 请求失败：fetch failed: ***");
    return true;
  });
});

test("github-api：token 不出现在报错、花费日志或预算文件里", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-sanitize-"));
  const github = fakeGithub();
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000, command: "status" });
  await api.rest("/repos/o/r/issues?token=github_pat_SECRET_TOKEN");
  github.state.networkError = new Error("connection reset by ghp_SECRET_TOKEN");

  await assert.rejects(() => api.rest("/repos/o/r/issues"), (error) => {
    assert.equal(error.code, "github_network");
    assert.doesNotMatch(error.message, /ghp_SECRET_TOKEN/);
    return true;
  });
  for (const file of ["github-usage.jsonl", "github-budget.json"]) {
    const text = await fs.readFile(join(stateDir, file), "utf8");
    assert.doesNotMatch(text, /SECRET_TOKEN|github_pat_|ghp_/);
  }
});

test("github-api.repo：repo set-default 有输出时优先使用，否则用 git 解析 origin", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-repo-"));
  const github = fakeGithub({ owner: "origin", name: "repo" });
  const ghCalls = [];
  const gitCalls = [];
  const gh = async (args, options) => {
    ghCalls.push(args);
    return github.gh(args, options);
  };
  const git = async (args) => {
    gitCalls.push(args);
    return github.git(args);
  };
  const api = createGithubApi({ gh, git, fetch: github.fetch, stateDir, now: () => 1_000 });

  assert.deepEqual(await api.repo(), { host: "github.com", owner: "origin", name: "repo" });
  github.state.defaultRepo = "https://github.com/default/repo.git";
  const defaulted = createGithubApi({ ...github, stateDir, now: () => 1_000 });
  assert.deepEqual(await defaulted.repo(), { host: "github.com", owner: "default", name: "repo" });

  const unsupportedGithub = fakeGithub();
  const unsupported = createGithubApi({ ...unsupportedGithub, stateDir, now: () => 1_000 });
  unsupportedGithub.state.defaultRepo = "https://ghe.example/owner/repo.git";
  await assert.rejects(() => unsupported.repo(), (error) => {
    assert.equal(error.code, "github_host_unsupported");
    assert.equal(error.message, "暂只支持 github.com（当前 host：ghe.example）");
    return true;
  });
  assert.deepEqual(gitCalls, [["remote", "get-url", "origin"]]);
  assert.deepEqual(ghCalls.filter((args) => args[1] === "view"), []);
});

test("github-api.repo：GH_HOST 指向 GHES 时直接报错，不发任何请求", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-gh-host-"));
  const github = fakeGithub();
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000 });
  const previous = process.env.GH_HOST;
  process.env.GH_HOST = "ghe.example.com";
  try {
    await assert.rejects(() => api.repo(), (error) => {
      assert.equal(error.code, "github_host_unsupported");
      assert.equal(error.message, "暂只支持 github.com（当前 host：ghe.example.com）");
      return true;
    });
    assert.deepEqual(github.requests, []);
  } finally {
    if (previous === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = previous;
  }
});

test("github-api.repo：set-default 只有 owner/name 时结合 origin 的 host 判断", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-repo-host-"));
  const github = fakeGithub();
  github.state.defaultRepo = "o/r";
  const git = async () => "git@ghe.example:o/r.git\n";
  const api = createGithubApi({ gh: github.gh, git, fetch: github.fetch, stateDir, now: () => 1_000 });

  await assert.rejects(() => api.repo(), (error) => {
    assert.equal(error.code, "github_host_unsupported");
    assert.equal(error.message, "暂只支持 github.com（当前 host：ghe.example）");
    return true;
  });
});

test("github-api.graphql：要求 rateLimit 并把 cost 写进花费日志", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-graphql-"));
  const github = fakeGithub();
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000, command: "status" });
  const query = "query { rateLimit { cost remaining resetAt } repository(owner: $owner, name: $name) { name } }";

  const data = await api.graphql(query, { owner: "o", name: "r" });
  assert.equal(data.rateLimit.cost, 1);

  const lines = (await fs.readFile(join(stateDir, "github-usage.jsonl"), "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    at: new Date(1_000).toISOString(),
    repo: "o/r",
    kind: "graphql",
    path: null,
    status: 200,
    cost: 1,
    remaining: 4999,
    reset: 1_900_000_000_000,
    command: "status",
  });
  await assert.rejects(() => api.graphql("query { repository { name } }"), /rateLimit/);
  assert.equal(github.requests.length, 1);
});

test("github-api.graphql：NOT_FOUND 返回部分数据，其他错误带详情报错", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-not-found-"));
  const bodies = [
    {
      data: { repository: { n0: null } },
      errors: [{ type: "NOT_FOUND", message: "Could not resolve to an Issue with the number of 999999." }],
    },
    {
      data: null,
      errors: [{ type: "MAX_NODE_LIMIT_EXCEEDED", message: "This query requests too many nodes." }],
    },
  ];
  const fetch = async () => ({
    status: 200,
    headers: new Headers({ "x-ratelimit-remaining": "5000", "x-ratelimit-reset": "1900000000" }),
    text: async () => JSON.stringify(bodies.shift()),
  });
  const gh = async (args) => (args[0] === "auth" && args[1] === "token" ? "TOKEN" : "o/r");
  const api = createGithubApi({ gh, fetch, stateDir, now: () => 1_000 });
  const query = "query { rateLimit { cost remaining resetAt } repository(owner: $owner, name: $name) { name } }";

  assert.deepEqual(await api.graphql(query), { repository: { n0: null } });
  await assert.rejects(() => api.graphql(query), (error) => {
    assert.equal(error.code, "github_http");
    assert.match(error.message, /HTTP 200 graphql：.*too many nodes/);
    return true;
  });
});

test("github-api：花费日志先加滞后，超过 6000 行才截回 5000 行", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-usage-trim-"));
  const github = fakeGithub();
  const api = createGithubApi({ ...github, stateDir, now: () => 1_000, command: "status" });
  const oldLines = Array.from({ length: 5000 }, (_, index) => JSON.stringify({ at: index, old: true }));
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(join(stateDir, "github-usage.jsonl"), `${oldLines.join("\n")}\n`);

  await api.rest("/repos/o/r/issues");
  const lines = (await fs.readFile(join(stateDir, "github-usage.jsonl"), "utf8")).trim().split("\n");
  assert.equal(lines.length, 5001);
  assert.equal(JSON.parse(lines[0]).old, true);
  assert.equal(JSON.parse(lines.at(-1)).path, "/repos/o/r/issues");

  const crowdedLines = Array.from({ length: 6000 }, (_, index) => JSON.stringify({ at: index, old: true }));
  await fs.writeFile(join(stateDir, "github-usage.jsonl"), `${crowdedLines.join("\n")}\n`);
  const trimApi = createGithubApi({ ...github, stateDir, now: () => 1_000, command: "status" });
  await trimApi.rest("/repos/o/r/pulls");
  const trimmed = (await fs.readFile(join(stateDir, "github-usage.jsonl"), "utf8")).trim().split("\n");
  assert.equal(trimmed.length, 5000);
  assert.equal(JSON.parse(trimmed[0]).old, true);
  assert.equal(JSON.parse(trimmed.at(-1)).path, "/repos/o/r/pulls");
});

test("github-api：每个进程只取一次 token 和仓库信息", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-token-once-"));
  const github = fakeGithub();
  const ghCalls = [];
  const gh = async (args, options) => {
    ghCalls.push(args);
    return github.gh(args, options);
  };
  const gitCalls = [];
  const git = async (args) => {
    gitCalls.push(args);
    return github.git(args);
  };
  const api = createGithubApi({ gh, git, fetch: github.fetch, stateDir, now: () => 1_000 });

  await api.rest("/repos/o/r/issues");
  await api.rest("/repos/o/r/pulls");
  await api.graphql("query { rateLimit { cost remaining resetAt } }");

  assert.equal(ghCalls.filter((args) => args[0] === "auth" && args[1] === "token").length, 1);
  assert.deepEqual(ghCalls.filter((args) => args[0] === "repo"), [["repo", "set-default", "--view"]]);
  assert.deepEqual(gitCalls, [["remote", "get-url", "origin"]]);
});

test("github-api：多个 api 实例并发写花费日志不丢行", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-usage-concurrent-"));
  const github = fakeGithub();
  let started = 0;
  let release = null;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const fetch = async (url, init = {}) => {
    started += 1;
    if (started === 2) release();
    await gate;
    return github.fetch(url, init);
  };
  const apiA = createGithubApi({ gh: github.gh, git: github.git, fetch, stateDir, now: () => 1_000 });
  const apiB = createGithubApi({ gh: github.gh, git: github.git, fetch, stateDir, now: () => 1_000 });

  await Promise.all([apiA.rest("/repos/o/r/issues"), apiB.rest("/repos/o/r/pulls")]);

  const lines = (await fs.readFile(join(stateDir, "github-usage.jsonl"), "utf8")).trim().split("\n");
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).path).sort(),
    ["/repos/o/r/issues", "/repos/o/r/pulls"],
  );
});

test("fake-github：写命令修改同一份 state，并暴露同一个 fetch", async () => {
  const github = fakeGithub({ owner: "o", name: "r" });
  assert.equal(github.gh.fetch, github.fetch);

  const issueUrl = await github.gh([
    "issue", "create", "--title", "新票", "--body", "正文", "--label", "flow:active", "--parent", "2",
    "--blocked-by", "3",
  ]);
  await github.gh(["issue", "comment", "1", "--body", "评论"]);
  await github.gh(["label", "create", "needs-triage"]);
  await github.gh(["issue", "edit", "1", "--add-label", "needs-triage"]);
  await github.gh(["api", "-X", "PATCH", "repos/o/r/issues/comments/9000", "-f", "body=改过"]);
  await github.gh(["issue", "close", "1"]);
  const pullUrl = await github.gh([
    "pr", "create", "--base", "main", "--head", "feature", "--title", "PR", "--body", "正文",
  ]);
  await github.gh(["pr", "merge", "2", "--squash"]);

  assert.equal(issueUrl, "https://github.com/o/r/issues/1");
  assert.equal(pullUrl, "https://github.com/o/r/pull/2");
  assert.equal(github.state.issues[0].title, "新票");
  assert.equal(github.state.issues[0].comments[0].body, "改过");
  assert.equal(github.state.issues[0].state, "CLOSED");
  assert.deepEqual(github.state.labels, ["needs-triage"]);
  assert.equal(github.state.pulls[0].state, "MERGED");
});

test("github-api：token 原样只放内存，用于 Authorization 头", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-api-token-header-"));
  const github = fakeGithub({ token: "ghp_RAW_TOKEN" });
  const authorizations = [];
  const fetch = async (url, init = {}) => {
    authorizations.push(init.headers.Authorization);
    return github.fetch(url, init);
  };
  const api = createGithubApi({ gh: github.gh, git: github.git, fetch, stateDir, now: () => 1_000 });

  await api.rest("/repos/o/r/issues");

  assert.deepEqual(authorizations, ["Bearer ghp_RAW_TOKEN"]);
});
