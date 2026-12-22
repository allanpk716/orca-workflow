import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import os from "node:os";
import test from "node:test";

import { fakeGithub } from "./helpers/fake-github.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import { createTracker } from "../skills/flow/tracker.mjs";
import { githubTracker } from "../skills/flow/tracker-github.mjs";
import { readGithubBudget } from "../skills/flow/github-api.mjs";

const NOW = 1_000;

function makeTracker(github, stateDir) {
  return githubTracker({ gh: github.gh, git: github.git, fetch: github.fetch, stateDir, now: () => NOW });
}

function graphqlRequests(github) {
  return github.requests.filter((request) => request.kind === "graphql");
}

function snapshotFile(stateDir) {
  return join(stateDir, "status-cache", "github.com__o__r.json");
}

function fixture() {
  return fakeGithub({
    owner: "o",
    name: "r",
    issues: [
      {
        number: 1,
        title: "Flow 1",
        body: "Flow body",
        labels: ["flow:feature", "flow:active"],
        comments: [
          { id: 101, body: "first", createdAt: "2026-12-21T00:00:00Z", url: "https://github.com/o/r/issues/1#issuecomment-101" },
        ],
      },
      { number: 2, title: "ticket", body: "ticket body", labels: ["flow:active"], parent: 1 },
      { number: 3, title: "closed ticket", body: "closed body", labels: ["flow:done"], parent: 1, state: "CLOSED" },
      { number: 4, title: "standalone", body: "standalone body" },
    ],
    pulls: [
      {
        number: 5,
        title: "PR 1",
        body: "PR body",
        state: "OPEN",
        headBranch: "flow-1",
        headSha: "sha-5",
        isDraft: false,
        mergeable: "MERGEABLE",
        checks: [{ conclusion: "SUCCESS", state: "COMPLETED", detailsUrl: "https://ci.example/5" }],
      },
    ],
  });
}

test("github snapshot: 第二轮 304 不发 GraphQL，读结果与上一轮相同", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-304-"));
  const github = fixture();
  const first = makeTracker(github, stateDir);
  const before = await first.getIssue(1);
  await first.findPullRequest("flow-1");

  github.requests.length = 0;
  const second = makeTracker(github, stateDir);
  const after = await second.getIssue(1);

  assert.deepEqual(after, before);
  assert.deepEqual(
    github.requests.map((request) => ({ kind: request.kind, status: request.status })),
    [
      { kind: "rest", status: 304 },
      { kind: "rest", status: 304 },
      { kind: "rest", status: 304 },
      { kind: "rest", status: 304 },
    ],
  );
  assert.equal(graphqlRequests(github).length, 0);
});

test("github snapshot: 空仓库建好 issue 后下一轮能读到", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-empty-repository-"));
  const github = fakeGithub();
  await makeTracker(github, stateDir).listIssues({ state: "all" });

  await github.gh(["issue", "create", "--title", "first issue", "--body", "first body"]);

  const listed = await makeTracker(github, stateDir).listIssues({ state: "all" });
  assert.deepEqual(listed.map(({ number, title }) => ({ number, title })), [
    { number: 1, title: "first issue" },
  ]);
});

test("github snapshot: 空仓库第二轮整轮 304，不整仓重建", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-empty-304-"));
  const github = fakeGithub();
  await makeTracker(github, stateDir).listIssues({ state: "all" });

  github.requests.length = 0;
  const listed = await makeTracker(github, stateDir).listIssues({ state: "all" });
  assert.deepEqual(listed, []);
  assert.deepEqual(
    github.requests.map((request) => ({ kind: request.kind, status: request.status })),
    [{ kind: "rest", status: 304 }],
  );
  assert.equal(graphqlRequests(github).length, 0);
});

test("github snapshot: 本机时钟偏快时空仓库游标仍用 GitHub 服务器时间", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-server-date-"));
  const github = fakeGithub();
  const makeFastClockTracker = () => githubTracker({
    gh: github.gh,
    git: github.git,
    fetch: github.fetch,
    stateDir,
    now: () => Date.parse("2026-12-22T00:02:00Z"),
  });

  assert.deepEqual(await makeFastClockTracker().listIssues({ state: "all" }), []);

  // 网页上建第一个 issue：GitHub 服务器时间只到 00:00:00.001，本机时钟却快了 2 分钟。
  await github.gh(["issue", "create", "--title", "web issue", "--body", "web body"]);

  const listed = await makeFastClockTracker().listIssues({ state: "all" });
  assert.deepEqual(listed.map(({ number, title }) => ({ number, title })), [
    { number: 1, title: "web issue" },
  ]);
});

test("github snapshot: 全量重建期间的旧改动不会被增量游标越过", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-rebuild-cursor-"));
  const issues = Array.from({ length: 15 }, (_, index) => ({
    number: index + 1,
    title: `issue ${index + 1}`,
    body: "",
    updatedAt: new Date(Date.parse("2025-12-22T00:00:00Z") + (index + 1) * 1000).toISOString(),
  }));
  const github = fakeGithub({ issues });
  let graphqlCount = 0;
  const fetch = async (input, init = {}) => {
    const response = await github.fetch(input, init);
    if (String(input).endsWith("/graphql") && ++graphqlCount === 1) {
      github.state.issues.find((issue) => issue.number === 1).state = "CLOSED";
      github.state.touch(1);
      github.state.touch(12);
    }
    return response;
  };
  const tracker = githubTracker({
    gh: github.gh,
    git: github.git,
    fetch,
    stateDir,
    now: () => NOW,
  });

  assert.equal((await tracker.getIssue(1)).state, "OPEN");

  const afterRebuild = await githubTracker({
    gh: github.gh,
    git: github.git,
    fetch: github.fetch,
    stateDir,
    now: () => NOW,
  }).getIssue(1);
  assert.equal(afterRebuild.state, "CLOSED");
});

test("github snapshot: statusModel 读调用一轮 GraphQL ≤ 2，稳定轮为 0", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-budget-"));
  const github = fakeGithub({
    issues: [
      { number: 1, title: "Flow 1", body: "", labels: ["flow:active"] },
      { number: 2, title: "ticket", body: "", labels: ["flow:active"], parent: 1 },
      { number: 3, title: "Flow 3", body: "", labels: ["flow:active"] },
      { number: 4, title: "ticket", body: "", parent: 3 },
      { number: 5, title: "Flow 5", body: "", labels: ["flow:active"] },
      { number: 6, title: "ticket", body: "", parent: 5 },
    ],
    pulls: [
      { number: 7, title: "PR 1", state: "OPEN", headBranch: "flow-1", headSha: "sha-7", mergeable: "MERGEABLE" },
      { number: 8, title: "PR 3", state: "OPEN", headBranch: "flow-3", headSha: "sha-8", mergeable: "MERGEABLE" },
      { number: 9, title: "PR 5", state: "OPEN", headBranch: "flow-5", headSha: "sha-9", mergeable: "MERGEABLE" },
    ],
  });
  const readStatusCalls = async (tracker) => {
    await tracker.listIssues({ state: "open", label: "flow:active" });
    await tracker.listIssues({ state: "open", label: "flow:ready" });
    await tracker.listIssues({ state: "open", withComments: true });
    for (const flowId of [1, 3, 5]) {
      await tracker.getIssue(flowId);
      await tracker.listTickets(flowId);
      await tracker.ticketSummary(flowId);
      await tracker.issueStates([flowId, flowId === 1 ? 2 : flowId === 3 ? 4 : 6]);
      await tracker.findPullRequest(`flow-${flowId}`);
    }
  };

  await readStatusCalls(makeTracker(github, stateDir));
  assert.ok(graphqlRequests(github).length <= 2, `first round used ${graphqlRequests(github).length} graphql`);

  github.requests.length = 0;
  await readStatusCalls(makeTracker(github, stateDir));
  assert.equal(graphqlRequests(github).length, 0, "steady round should not use graphql");
});

test("github snapshot: 假 gh 写评论后，下一轮只重读该 issue", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-comment-"));
  const github = fixture();
  await makeTracker(github, stateDir).getIssue(4);

  await github.gh(["issue", "comment", "4", "--body", "new comment"]);

  github.requests.length = 0;
  const shown = await makeTracker(github, stateDir).getIssue(4);
  assert.deepEqual(shown.comments.map(({ body }) => body), ["new comment"]);

  const requests = graphqlRequests(github);
  assert.equal(requests.length, 1);
  assert.equal(Object.keys(requests[0].variables).filter((key) => key.startsWith("number")).length, 1);
  assert.equal(requests[0].variables.number0, 4);
});

test("github snapshot: 每轮结束后把实际花费写进共享预算", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-round-cost-"));
  const github = fixture();
  await makeTracker(github, stateDir).getIssue(1);

  const spent = github.requests.filter((request) => request.kind === "graphql").length
    + github.requests.filter((request) => request.kind === "rest" && request.status !== 304).length;
  assert.ok(spent > 1, `expected real round spend, got ${spent}`);
  assert.equal(readGithubBudget({ stateDir, now: () => NOW }).lastRoundCost, spent);

  github.requests.length = 0;
  await makeTracker(github, stateDir).getIssue(1);
  assert.ok(github.requests.length > 0);
  assert.ok(github.requests.every((request) => request.status === 304));
  assert.equal(readGithubBudget({ stateDir, now: () => NOW }).lastRoundCost, spent);
});

test("github snapshot: resetRound 让同一进程的下一次读取重新做变化检测", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-reset-round-"));
  const github = fixture();
  const tracker = makeTracker(github, stateDir);
  assert.deepEqual((await tracker.listTickets(1)).map((ticket) => ticket.state), ["OPEN", "CLOSED"]);

  github.state.issues[1].state = "CLOSED";
  github.state.touch(2);

  await tracker.resetRound();
  assert.deepEqual((await tracker.listTickets(1)).map((ticket) => ticket.state), ["CLOSED", "CLOSED"]);
});

test("github snapshot: 子 issue 变化时顺带重读 parent 的票拓扑", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-parent-"));
  const github = fixture();
  const first = makeTracker(github, stateDir);
  assert.deepEqual((await first.listTickets(1)).map((ticket) => ticket.title), ["ticket", "closed ticket"]);

  github.state.issues[1].title = "renamed ticket";
  github.state.touch(2);

  github.requests.length = 0;
  const second = makeTracker(github, stateDir);
  assert.deepEqual((await second.listTickets(1)).map((ticket) => ticket.title), ["renamed ticket", "closed ticket"]);

  const requests = graphqlRequests(github);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].variables, { owner: "o", name: "r", number0: 2 });
  assert.deepEqual(requests[1].variables, { owner: "o", name: "r", number0: 1 });
});

test("github snapshot: 网页改动（touch 后）下一轮都能读到", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-web-"));
  const github = fixture();
  await makeTracker(github, stateDir).getIssue(4);

  github.state.issues[1].labels.push("extra");
  github.state.touch(2);
  github.state.issues[3].state = "CLOSED";
  github.state.touch(4);
  github.state.issues.push({
    number: 9,
    title: "web issue",
    body: "web body",
    state: "OPEN",
    labels: ["flow:active"],
    comments: [],
    parent: null,
    blockedBy: [],
    updatedAt: "2026-12-22T00:00:00Z",
    url: "https://github.com/o/r/issues/9",
  });
  github.state.touch(9);
  github.state.issues[3].comments.push({ id: 102, body: "依赖: #2", createdAt: "2026-12-21T01:00:00Z", url: "https://github.com/o/r/issues/4#issuecomment-102" });
  github.state.touch(4);

  const tracker = makeTracker(github, stateDir);
  assert.deepEqual((await tracker.getIssue(2)).labels, ["flow:active", "extra"]);
  assert.equal((await tracker.getIssue(4)).state, "CLOSED");
  const listed = await tracker.listIssues({ state: "open" });
  assert.ok(listed.some((issue) => issue.number === 9 && issue.title === "web issue"));
  const withComments = await tracker.listIssues({ state: "all", withComments: true });
  const standalone = withComments.find((issue) => issue.number === 4);
  assert.deepEqual(standalone.comments.map(({ body }) => body), ["依赖: #2"]);
});

test("github snapshot: 全量对账清掉已删除或转移的 issue", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-deleted-"));
  const github = fixture();
  await makeTracker(github, stateDir).getIssue(1);
  assert.ok((await makeTracker(github, stateDir).listIssues({ state: "all" })).some((issue) => issue.number === 2));

  github.state.issues = github.state.issues.filter((issue) => issue.number !== 2);
  const file = snapshotFile(stateDir);
  const snapshot = JSON.parse(await fs.readFile(file, "utf8"));
  snapshot.reconciledAt = NOW - 7 * 60 * 60 * 1000;
  await fs.writeFile(file, `${JSON.stringify(snapshot)}\n`);

  const tracker = makeTracker(github, stateDir);
  const listed = await tracker.listIssues({ state: "all" });
  assert.deepEqual(listed.map((issue) => issue.number), [1, 3, 4]);
  await assert.rejects(() => tracker.getIssue(2), /GitHub issue #2 not found/);
  const stored = JSON.parse(await fs.readFile(file, "utf8"));
  assert.ok(stored.missing.includes(2));
  assert.equal(stored.issues[2], undefined);
});

test("github snapshot: 只改 PR checks 不 touch 时下一轮重读，fresh 始终实时读", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-checks-"));
  const github = fixture();
  const tracker = makeTracker(github, stateDir);
  const before = await tracker.findPullRequest("flow-1");
  assert.equal(before.statusCheckRollup.length, 1);

  github.state.pulls[0].checks.push({ conclusion: "FAILURE", state: "COMPLETED", detailsUrl: "https://ci.example/fail" });

  // fresh 跳过缓存：不做变化检测，直接实时读。
  github.requests.length = 0;
  const fresh = await tracker.findPullRequest("flow-1", { fresh: true });
  assert.equal(fresh.statusCheckRollup.length, 2);
  assert.equal(fresh.statusCheckRollup[1].conclusion, "FAILURE");
  assert.ok(graphqlRequests(github).length > 0);
  assert.ok(github.requests.some((request) => request.path.includes("/pulls?head=")));

  // 下一轮：issues 探测 304（没 touch），靠 PR 条件请求发现 checks 变化并重读。
  github.requests.length = 0;
  const next = await makeTracker(github, stateDir).findPullRequest("flow-1");
  assert.equal(next.statusCheckRollup.length, 2);
  assert.equal(github.requests[0].status, 304);
  assert.ok(graphqlRequests(github).length > 0);
});

test("github snapshot: 外部 CI 的提交状态变化不 touch 也能发现", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-commit-status-"));
  const github = fixture();
  const tracker = makeTracker(github, stateDir);
  const before = await tracker.findPullRequest("flow-1");
  assert.equal(before.statusCheckRollup.length, 1);

  // Statuses API 汇报的结果不推进 PR 的 updated_at，也不出现在 check-runs 里。
  github.state.pulls[0].statuses.push({ state: "FAILURE", targetUrl: "https://ci.example/status" });

  github.requests.length = 0;
  const next = await makeTracker(github, stateDir).findPullRequest("flow-1");
  assert.equal(next.statusCheckRollup.length, 2);
  assert.equal(next.statusCheckRollup[1].state, "FAILURE");
  assert.equal(github.requests[0].status, 304);
  assert.ok(github.requests.some((request) =>
    request.path === "/repos/o/r/commits/sha-5/status" && request.status === 200));
  assert.ok(graphqlRequests(github).length > 0);
});

test("github snapshot: check-runs 超过 30 条时第 31 条的变化也能发现", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-check-runs-page-"));
  const checks = Array.from({ length: 31 }, (_, index) => ({
    conclusion: "SUCCESS",
    state: "COMPLETED",
    detailsUrl: `https://ci.example/${index}`,
  }));
  const github = fakeGithub({
    issues: [{ number: 1, title: "flow", body: "", labels: [] }],
    pulls: [{
      number: 5,
      title: "PR 1",
      state: "OPEN",
      headBranch: "flow-1",
      headSha: "sha-5",
      mergeable: "MERGEABLE",
      checks,
    }],
  });
  const tracker = makeTracker(github, stateDir);
  assert.equal((await tracker.findPullRequest("flow-1")).statusCheckRollup.length, 31);

  github.state.pulls[0].checks[30].conclusion = "FAILURE";

  github.requests.length = 0;
  const next = await makeTracker(github, stateDir).findPullRequest("flow-1");
  assert.equal(next.statusCheckRollup[30].conclusion, "FAILURE");
  assert.ok(github.requests.some((request) =>
    request.path === "/repos/o/r/commits/sha-5/check-runs?per_page=100"));
});

test("github snapshot: 缓存损坏、版本不符、超过 6 小时未对账时全量重建", async () => {
  for (const [label, mutate] of [
    ["corrupt", async (file) => fs.writeFile(file, "{not json")],
    ["version", async (file) => {
      const value = JSON.parse(await fs.readFile(file, "utf8"));
      value.version = 2;
      await fs.writeFile(file, JSON.stringify(value));
    }],
    ["stale", async (file) => {
      const value = JSON.parse(await fs.readFile(file, "utf8"));
      value.reconciledAt = NOW - 7 * 60 * 60 * 1000;
      await fs.writeFile(file, JSON.stringify(value));
    }],
  ]) {
    const stateDir = await trackedMkdtemp(join(os.tmpdir(), `github-snapshot-rebuild-${label}-`));
    const github = fixture();
    await makeTracker(github, stateDir).getIssue(1);

    await mutate(snapshotFile(stateDir));
    github.requests.length = 0;
    const tracker = makeTracker(github, stateDir);
    const issue = await tracker.getIssue(1);
    assert.equal(issue.title, "Flow 1");
    const requests = graphqlRequests(github);
    assert.ok(requests.length > 0, `${label}: expected a rebuild`);
    assert.match(requests[0].query, /issues\(first:10,states:OPEN,after:\$issueAfter\)/);
  }
});

test("github snapshot: 缓存文件里没有 token", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-token-"));
  const github = fixture();
  await makeTracker(github, stateDir).getIssue(1);
  const text = await fs.readFile(snapshotFile(stateDir), "utf8");
  assert.doesNotMatch(text, /ghp_fake_token|ghp_|github_pat_/);
});

test("github snapshot: 评论超过 100 条时按 issue 分页", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-comments-"));
  const comments = Array.from({ length: 150 }, (_, index) => ({
    id: 1000 + index,
    body: `comment ${index}`,
    createdAt: new Date(Date.parse("2026-12-21T00:00:00Z") + index * 1000).toISOString(),
    url: `https://github.com/o/r/issues/1#issuecomment-${1000 + index}`,
  }));
  const github = fakeGithub({
    issues: [{ number: 1, title: "long", body: "", labels: [], comments }],
  });

  const issue = await makeTracker(github, stateDir).getIssue(1);
  assert.equal(issue.comments.length, 150);
  assert.deepEqual(issue.comments.map(({ body }) => body).slice(0, 2), ["comment 0", "comment 1"]);
  const pagination = graphqlRequests(github).filter((request) => /comments\(first:100,after/.test(request.query));
  assert.equal(pagination.length, 1);
});

test("github snapshot: 写方法标脏，本进程内的下一次读取能看到新数据", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-dirty-"));
  const github = fixture();
  const tracker = makeTracker(github, stateDir);
  await tracker.getIssue(2);

  await tracker.setLabels(2, { add: ["new-label"] });
  assert.deepEqual((await tracker.getIssue(2)).labels, ["flow:active", "new-label"]);

  await tracker.editIssueBody(2, "new body");
  assert.equal((await tracker.getIssue(2)).body, "new body");

  const comment = await tracker.addComment(2, "hello");
  const shown = await tracker.getIssue(2);
  assert.deepEqual(shown.comments.map(({ body }) => body), ["hello"]);
  assert.equal(shown.comments[0].id, comment.id);
  assert.equal(comment.url, "https://github.com/o/r/issues/2#issuecomment-9000");
});

test("github snapshot: editComment 按评论编号标脏，同进程立即可见", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-edit-comment-"));
  const github = fakeGithub({
    issues: [{
      number: 1,
      title: "flow",
      body: "",
      labels: [],
      comments: [{
        id: "IC_kwDO_fake",
        databaseId: 101,
        body: "old",
        createdAt: "2026-12-21T00:00:00Z",
        url: "https://github.com/o/r/issues/1#issuecomment-101",
      }],
    }],
  });
  const tracker = makeTracker(github, stateDir);
  assert.equal((await tracker.getIssue(1)).comments[0].id, 101);
  assert.equal((await tracker.getIssue(1)).comments[0].body, "old");

  await tracker.editComment(101, "new");
  assert.equal((await tracker.getIssue(1)).comments[0].body, "new");
});

test("github snapshot: findPullRequest 返回开/关两种形状，找不到时为 null", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-pr-shape-"));
  const github = fakeGithub({
    issues: [{ number: 1, title: "flow", body: "", labels: [] }],
    pulls: [
      { number: 2, title: "open pr", state: "OPEN", headBranch: "flow-1", headSha: "sha-2", isDraft: true, mergeable: "CONFLICTING", checks: [] },
      { number: 3, title: "merged pr", state: "MERGED", headBranch: "flow-9", headSha: "sha-3" },
    ],
  });
  const tracker = makeTracker(github, stateDir);

  assert.deepEqual(await tracker.findPullRequest("flow-1"), {
    number: 2,
    url: "https://github.com/o/r/pull/2",
    state: "OPEN",
    isDraft: true,
    mergeable: "CONFLICTING",
    statusCheckRollup: [],
  });
  assert.deepEqual(await tracker.findPullRequest("flow-9"), {
    number: 3,
    url: "https://github.com/o/r/pull/3",
    state: "MERGED",
  });
  assert.equal(await tracker.findPullRequest("flow-404"), null);
});

test("github snapshot: 已合并的 PR 经 REST 读成 MERGED，缓存不降级", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-merged-rest-"));
  const github = fakeGithub({
    issues: [{ number: 1, title: "flow", body: "", labels: [] }],
    pulls: [{
      number: 5,
      title: "merged PR",
      state: "MERGED",
      headBranch: "flow-1",
      headSha: "sha-5",
      mergeable: "MERGEABLE",
      checks: [],
    }],
  });
  const tracker = makeTracker(github, stateDir);
  const expected = { number: 5, url: "https://github.com/o/r/pull/5", state: "MERGED" };

  // /flow merge 的前置检查走 fresh：REST 只有 open/closed，合并要看 merged_at。
  assert.deepEqual(await tracker.findPullRequest("flow-1", { fresh: true }), expected);

  // 无缓存读取（重建只拉开着的 PR）也走 REST head 直读，并写回快照。
  assert.deepEqual(await tracker.findPullRequest("flow-1"), expected);
  const snapshot = JSON.parse(await fs.readFile(snapshotFile(stateDir), "utf8"));
  assert.equal(snapshot.pulls[5].state, "MERGED");

  // 下一个进程从缓存读，不再把已合并的 PR 当成已关闭。
  assert.deepEqual(await makeTracker(github, stateDir).findPullRequest("flow-1"), expected);
});

test("github snapshot: 同分支旧 PR 关闭后再开新 PR，读的是最新一条", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-pr-latest-"));
  const github = fakeGithub({
    issues: [{ number: 1, title: "flow", body: "", labels: [] }],
    pulls: [
      { number: 2, title: "old pr", state: "CLOSED", headBranch: "flow-1", headSha: "sha-2" },
    ],
  });
  const tracker = makeTracker(github, stateDir);
  assert.deepEqual(await tracker.findPullRequest("flow-1"), {
    number: 2,
    url: "https://github.com/o/r/pull/2",
    state: "CLOSED",
  });

  const created = await tracker.createPullRequest({ base: "main", head: "flow-1", title: "new pr", body: "b" });
  const expected = {
    number: created.number,
    url: `https://github.com/o/r/pull/${created.number}`,
    state: "OPEN",
    isDraft: false,
    mergeable: "UNKNOWN",
    statusCheckRollup: [],
  };

  // 同一进程：新 PR 已标脏进缓存，取编号最大（最新）的那条，而不是先遇到的旧 PR。
  assert.deepEqual(await tracker.findPullRequest("flow-1"), expected);

  // fresh 实时读：REST head 列表按创建时间倒序，最新 PR 排第一。
  assert.deepEqual(await tracker.findPullRequest("flow-1", { fresh: true }), expected);

  // 下一个进程从持久化快照读，同样取最新 PR。
  assert.deepEqual(await makeTracker(github, stateDir).findPullRequest("flow-1"), expected);
});

test("github snapshot: 没有 PR 的 Flow 分支缓存缺席结果，第二轮只发条件请求", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-pr-absent-"));
  const github = fakeGithub({ issues: [{ number: 1, title: "flow", body: "", labels: [] }] });
  const first = makeTracker(github, stateDir);
  assert.equal(await first.findPullRequest("flow-1"), null);

  github.requests.length = 0;
  const second = makeTracker(github, stateDir);
  assert.equal(await second.findPullRequest("flow-1"), null);
  const headRequests = github.requests.filter((request) => request.path.includes("/pulls?head="));
  assert.deepEqual(headRequests.map((request) => request.status), [304]);
});

test("github snapshot: 只对 Flow PR 做条件请求，依赖机器人的 PR 不探测", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-flow-pulls-"));
  const github = fakeGithub({
    issues: [{ number: 1, title: "flow", body: "", labels: [] }],
    pulls: [
      { number: 2, title: "flow pr", state: "OPEN", headBranch: "flow-1", headSha: "sha-2", checks: [] },
      { number: 3, title: "dependabot", state: "OPEN", headBranch: "dependabot/npm", headSha: "sha-3", checks: [] },
    ],
  });
  await makeTracker(github, stateDir).getIssue(1);

  github.requests.length = 0;
  await makeTracker(github, stateDir).getIssue(1);
  const conditional = github.requests
    .filter((request) => request.kind === "rest"
      && /\/(pulls\/\d+|commits\/[^/]+\/check-runs\?per_page=100|commits\/[^/]+\/status)$/.test(request.path))
    .map((request) => request.path);
  assert.deepEqual(conditional, [
    "/repos/o/r/pulls/2",
    "/repos/o/r/commits/sha-2/check-runs?per_page=100",
    "/repos/o/r/commits/sha-2/status",
  ]);
});

test("github snapshot: 新建的 PR 标脏进缓存，网页新建的 PR 由变化检测发现", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-new-pr-"));
  const github = fixture();
  const tracker = makeTracker(github, stateDir);
  await tracker.getIssue(1);

  const created = await tracker.createPullRequest({ base: "main", head: "flow-2", title: "PR 2", body: "b" });
  const shown = await tracker.findPullRequest("flow-2");
  assert.deepEqual(shown, {
    number: created.number,
    url: `https://github.com/o/r/pull/${created.number}`,
    state: "OPEN",
    isDraft: false,
    mergeable: "UNKNOWN",
    statusCheckRollup: [],
  });

  github.state.pulls.push({
    number: 20,
    title: "web PR",
    body: "",
    state: "OPEN",
    headBranch: "flow-3",
    headSha: "sha-20",
    isDraft: false,
    mergeable: "MERGEABLE",
    checks: [],
    updatedAt: "2026-12-22T00:00:00Z",
    url: "https://github.com/o/r/pull/20",
  });
  github.state.touch(20);
  const discovered = await makeTracker(github, stateDir).findPullRequest("flow-3");
  assert.equal(discovered.number, 20);
  assert.equal(discovered.title, undefined);
  assert.equal(discovered.mergeable, "MERGEABLE");
});

test("github snapshot: createTracker 透传 fetch，读路径走 API", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-create-tracker-"));
  const github = fixture();
  const ghCalls = [];
  const gh = async (args, options) => {
    ghCalls.push(args);
    return github.gh(args, options);
  };
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateDir;
  try {
    const tracker = createTracker("github", { gh, git: github.git, fetch: github.fetch });

    const issue = await tracker.getIssue(1);
    assert.equal(issue.title, "Flow 1");
    assert.ok(github.requests.some((request) => request.kind === "rest" && request.path.includes("/issues?")));
    assert.ok(github.requests.some((request) => request.kind === "graphql"));
    assert.ok(ghCalls.every((args) => !(args[0] === "issue" && args[1] === "view")));
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("github snapshot: 不注入 fetch 时默认用 globalThis.fetch，读路径不走 gh", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-default-fetch-"));
  const github = fixture();
  const ghCalls = [];
  const gh = async (args, options) => {
    ghCalls.push(args);
    return github.gh(args, options);
  };
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateDir;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = github.fetch;
  try {
    const tracker = githubTracker({ gh, git: github.git });

    const issue = await tracker.getIssue(1);
    assert.equal(issue.title, "Flow 1");
    assert.ok(github.requests.some((request) => request.kind === "rest" && request.path.includes("/issues?")));
    assert.ok(github.requests.some((request) => request.kind === "graphql"));
    assert.deepEqual(
      ghCalls.filter((args) => ["issue", "pr", "api"].includes(args[0])).map((args) => args.slice(0, 2)),
      [],
    );
  } finally {
    globalThis.fetch = previousFetch;
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("github snapshot: offline 只读仓库快照，不发请求并给出数据时间", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-offline-"));
  const github = fixture();
  github.state.defaultRepo = "o/r";
  const generatedAt = 2_000;
  const expected = await makeTracker(github, stateDir).getIssue(1);
  const file = snapshotFile(stateDir);
  const snapshot = JSON.parse(await fs.readFile(file, "utf8"));
  snapshot.generatedAt = generatedAt;
  await fs.writeFile(file, `${JSON.stringify(snapshot)}\n`);
  github.requests.length = 0;

  const offline = githubTracker({
    gh: github.gh,
    git: github.git,
    fetch: github.fetch,
    stateDir,
    now: () => NOW,
    offline: true,
  });
  assert.deepEqual(await offline.getIssue(1), expected);
  assert.equal(await offline.snapshotGeneratedAt(), generatedAt);
  assert.deepEqual(github.requests, []);
});

test("github snapshot: offline 有多个仓库快照时用 git origin 定位当前仓库", async () => {
  const stateDir = await trackedMkdtemp(join(os.tmpdir(), "github-snapshot-offline-multi-"));
  const github = fixture();
  const expected = await makeTracker(github, stateDir).getIssue(1);
  await fs.writeFile(join(stateDir, "status-cache", "github.com__other__repo.json"), "{}\n");
  github.requests.length = 0;

  const offline = githubTracker({
    gh: github.gh,
    git: github.git,
    fetch: github.fetch,
    stateDir,
    now: () => NOW,
    offline: true,
  });
  assert.deepEqual(await offline.getIssue(1), expected);
  assert.deepEqual(github.requests, []);
});
