// GitHub Tracker 适配器：gh 调用全部收在这里。命令与适配层改造前的 flowctl 保持一致，
// 注入的 gh mock 与用户可见行为因此不变（Flow #91）。

import {
  clearCooldownMarker,
  cooldownError,
  establishCooldown,
  githubCooldownMessage,
  readCooldownMarker,
} from "./github-api.mjs";
import { flowStateDir } from "./state.mjs";

const PR_FIELDS = "number,url,state,isDraft,mergeable,statusCheckRollup";

function trackerFailure(message, fix) {
  return Object.assign(new Error(message), { fix });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function labelNames(labels) {
  return (Array.isArray(labels) ? labels : (labels?.nodes ?? []))
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter(Boolean);
}

function issueNumberFromUrl(url) {
  return Number(/\/(\d+)$/.exec(String(url ?? ""))?.[1]);
}

async function ghGraphql(query, variables, gh) {
  const args = ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables ?? {}))
    if (value !== null && value !== undefined) args.push("-F", `${key}=${value}`);
  return JSON.parse(await gh(args));
}

function dependencyStatesFrom(repository, numbers) {
  const states = new Map();
  for (const [index, number] of numbers.entries()) {
    const entry = repository[`n${index}`];
    states.set(number, entry === null || entry === undefined ? null : String(entry.state ?? "").toUpperCase());
  }
  return states;
}

function partialGraphqlRepository(message) {
  const text = String(message ?? "");
  const start = text.indexOf('{"data"');
  if (start === -1) return null;
  const parsed = parseJson(text.slice(start));
  const repository = parsed?.data?.repository;
  return repository && typeof repository === "object" ? repository : null;
}

async function completeIssueComments(issue, gh) {
  if (issue?.comments === undefined || issue?.comments === null || Array.isArray(issue.comments)) return issue;
  let comments = issue.comments;
  while (comments.pageInfo?.hasNextPage === true) {
    const query = `query($owner:String!,$name:String!,$number:Int!,$after:String!){
      repository(owner:$owner,name:$name){issue(number:$number){
        comments(first:100,after:$after){nodes{body}pageInfo{hasNextPage endCursor}}
      }}
    }`;
    const next = (await ghGraphql(query, { number: issue.number, after: comments.pageInfo.endCursor }, gh))
      ?.data?.repository?.issue?.comments;
    comments = {
      nodes: [...(comments.nodes ?? []), ...(next?.nodes ?? [])],
      pageInfo: next?.pageInfo ?? { hasNextPage: false, endCursor: null },
    };
  }
  return { ...issue, comments: comments.nodes ?? [] };
}

async function openIssuesNodes(state, gh) {
  const states = state === "all" ? "" : `,states:${String(state).toUpperCase()}`;
  const query = `query($owner:String!,$name:String!,$after:String){
    repository(owner:$owner,name:$name){
      issues(first:100${states},after:$after){
        pageInfo{hasNextPage endCursor}
        nodes{number title url body
          comments(first:100){nodes{body}pageInfo{hasNextPage endCursor}}
          labels(first:20){nodes{name}} parent{number}}
      }
    }
  }`;
  let cursor = null, nodes = [];
  do {
    const page = (await ghGraphql(query, { after: cursor }, gh))?.data?.repository?.issues;
    nodes.push(...await Promise.all((page?.nodes ?? []).map((node) => completeIssueComments(node, gh))));
    cursor = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor !== null);
  return nodes;
}

function commentShape(comment) {
  return {
    id: comment?.id ?? null,
    body: comment?.body ?? null,
    createdAt: comment?.createdAt ?? null,
    url: comment?.url ?? null,
  };
}

function issueRow(row, withComments = false) {
  const base = {
    number: row?.number,
    title: row?.title ?? null,
    state: row?.state ?? null,
    labels: labelNames(row?.labels),
    url: row?.url ?? null,
    parent: row?.parent?.number ?? row?.parent ?? null,
  };
  if (!withComments) return base;
  return { ...base, body: row?.body ?? null, comments: (row?.comments ?? []).map(commentShape) };
}

function isRateLimitError(error) {
  return String(error?.message ?? "").split(/\r?\n/).some((line) =>
    /api rate limit (already )?exceeded/i.test(line)
    || /secondary rate limit/i.test(line)
    || /http 429/i.test(line)
    || (/http 403/i.test(line) && /rate limit/i.test(line))
  );
}

function isRateLimitCommand(args) {
  return args?.[0] === "api" && args?.[1] === "rate_limit";
}

export function readGithubCooldown(options = {}) {
  return readCooldownMarker(options);
}

export { githubCooldownMessage };

function createGuardedGh({ gh, stateDir, now }) {
  let cooldownProbe = null;
  return async function guardedGh(args, options = {}) {
    const timestamp = now();
    const marker = readCooldownMarker({ stateDir, now: () => timestamp, activeOnly: false });
    if (marker !== null && marker.until > timestamp && !isRateLimitCommand(args)) throw cooldownError(marker);
    try {
      const result = await gh(args, options);
      if (marker !== null) await clearCooldownMarker(stateDir, marker);
      return result;
    } catch (error) {
      if (!isRateLimitError(error)) throw error;
      const active = readCooldownMarker({ stateDir, now: () => now() });
      if (active !== null) throw cooldownError(active);
      if (cooldownProbe !== null) {
        const marker = await cooldownProbe;
        throw cooldownError(marker);
      }
      const promise = establishCooldown(error, {
        gh,
        stateDir,
        now,
        skipRateLimitProbe: isRateLimitCommand(args),
      });
      cooldownProbe = promise;
      try {
        throw cooldownError(await promise);
      } finally {
        cooldownProbe = null;
      }
    }
  };
}

export function githubTracker({ gh, stateDir = flowStateDir(), now = Date.now } = {}) {
  if (typeof gh !== "function") throw new TypeError("githubTracker expects a gh function");
  const guardedGh = createGuardedGh({ gh, stateDir, now });

  // ref(N) 是同步接口：GitHub 的 issue URL 由已读到的 URL 推导，不额外发 gh 请求。
  const issueUrls = new Map();
  let repoUrl = null;
  const learn = (url) => {
    const match = /^(.*)\/(issues|pull)\/(\d+)$/.exec(String(url ?? ""));
    if (match === null) return;
    repoUrl ??= match[1];
    if (match[2] === "issues") issueUrls.set(Number(match[3]), String(url));
  };

  return {
    kind: "github",
    supportsPullRequests: true,

    ref(number) {
      const id = Number(number);
      if (issueUrls.has(id)) return issueUrls.get(id);
      if (repoUrl !== null) return `${repoUrl}/issues/${id}`;
      throw new Error(`github tracker has no URL for issue #${number}; read the issue first`);
    },

    async check() {
      try {
        await guardedGh(["auth", "status"], { timeout: 15_000 });
      } catch (error) {
        if (error.code === "github_cooldown") throw error;
        throw trackerFailure(`gh auth status failed: ${error.message}`, "run: gh auth login, then gh auth setup-git");
      }
    },

    async ensureLabels(names) {
      const existing = new Set(
        (JSON.parse(await guardedGh(["label", "list", "--json", "name", "--limit", "200"])) ?? [])
          .map((label) => label?.name),
      );
      const created = [];
      for (const name of names ?? [])
        if (!existing.has(name)) {
          await guardedGh(["label", "create", name]);
          created.push(name);
        }
      return created;
    },

    async getIssue(number) {
      const issue = JSON.parse(
        await guardedGh(["issue", "view", String(number), "--json", "labels,state,body,title,url,comments"]),
      );
      learn(issue?.url);
      return {
        number: issue?.number ?? Number(number),
        title: issue?.title ?? null,
        body: issue?.body ?? null,
        state: issue?.state ?? null,
        labels: labelNames(issue?.labels),
        url: issue?.url ?? null,
        // gh issue view 的字段列表按原命令保持不变，因此这里不额外查 parent。
        parent: null,
        comments: (issue?.comments ?? []).map(commentShape),
      };
    },

    async listIssues({ state = "open", label = null, withComments = false } = {}) {
      let rows;
      if (withComments) {
        rows = (await openIssuesNodes(state, guardedGh)).map((row) => issueRow(row, true));
      } else {
        const args = ["issue", "list", "--state", String(state)];
        if (label !== null && label !== undefined) args.push("--label", label);
        args.push("--json", "number,title,labels,url,state,parent");
        rows = (JSON.parse(await guardedGh(args)) ?? []).map((row) => issueRow(row));
      }
      return label === null || withComments === false
        ? rows
        : rows.filter((row) => row.labels.includes(label));
    },

    async listTickets(flowId, { body = false } = {}) {
      const query =
        "query($owner:String!,$name:String!,$number:Int!){" +
        "repository(owner:$owner,name:$name){issue(number:$number){" +
        `subIssues(first:100){nodes{number state url title ${body ? "body " : ""}` +
        "labels(first:20){nodes{name}} blockedBy(first:50){nodes{number}}}}}}}";
      const nodes = (await ghGraphql(query, { number: flowId }, guardedGh))
        ?.data?.repository?.issue?.subIssues?.nodes ?? [];
      return nodes.map((node) => {
        learn(node?.url);
        return {
          number: node?.number,
          title: node?.title ?? null,
          state: node?.state ?? null,
          url: node?.url ?? null,
          ...(body ? { body: node?.body ?? null } : {}),
          labels: labelNames(node?.labels),
          blockedBy: (node?.blockedBy?.nodes ?? []).map((entry) => entry.number),
        };
      });
    },

    async ticketSummary(flowId) {
      const value = parseJson(
        await guardedGh(["api", `repos/{owner}/{repo}/issues/${flowId}`, "--jq", ".sub_issues_summary"]),
      );
      return { completed: Number(value?.completed ?? 0), total: Number(value?.total ?? 0) };
    },

    async issueStates(numbers) {
      if ((numbers ?? []).length === 0) return new Map();
      const variables = numbers.map((_, index) => `$number${index}:Int!`).join(",");
      const aliases = numbers
        .map(
          (_, index) =>
            `n${index}: issueOrPullRequest(number:$number${index}) { ... on Issue { number state } ` +
            `... on PullRequest { number state } }`,
        )
        .join(" ");
      const query =
        `query($owner:String!,$name:String!,${variables}){repository(owner:$owner,name:$name){${aliases}}}`;
      const values = Object.fromEntries(numbers.map((number, index) => [`number${index}`, number]));
      try {
        const repository = (await ghGraphql(query, values, guardedGh))?.data?.repository ?? {};
        return dependencyStatesFrom(repository, numbers);
      } catch (error) {
        const repository = partialGraphqlRepository(error.message);
        if (repository === null) throw error;
        return dependencyStatesFrom(repository, numbers);
      }
    },

    async createIssue({ title, body, labels = [], parent = null, blockedBy = [] } = {}) {
      const args = ["issue", "create", "--title", title, "--body", body];
      const labelList = Array.isArray(labels) ? labels : [labels];
      if (labelList.length > 0) args.push("--label", labelList.join(","));
      if (parent !== null && parent !== undefined) args.push("--parent", String(parent));
      const blockers = (blockedBy ?? []).map((number) => String(number));
      if (blockers.length > 0) args.push("--blocked-by", blockers.join(","));
      const url = String(await guardedGh(args)).trim();
      const number = issueNumberFromUrl(url);
      if (!Number.isInteger(number) || number <= 0)
        throw new Error(`gh issue create returned an unexpected URL: ${url}`);
      learn(url);
      return { number, url };
    },

    async editIssueBody(number, body) {
      await guardedGh(["issue", "edit", String(number), "--body-file", "-"], { input: body });
    },

    async setLabels(number, { add = [], remove = [] } = {}) {
      const labels = Array.isArray(add) ? add : [add];
      const args = ["issue", "edit", String(number)];
      if (labels.length > 0) args.push("--add-label", labels.join(","));
      if (remove.length > 0) args.push("--remove-label", remove.join(","));
      await guardedGh(args);
    },

    // gh issue comment 成功时不输出任何内容，因此 id/url/createdAt 只能给 null；
    // 目前所有调用方都不读返回值，需要时可再补一次只读查询。
    async addComment(number, body) {
      await guardedGh(["issue", "comment", String(number), "--body", body]);
      return { id: null, url: null, createdAt: null };
    },

    async editComment(id, body) {
      await guardedGh(["api", "-X", "PATCH", `repos/{owner}/{repo}/issues/comments/${id}`, "-f", `body=${body}`]);
    },

    async closeIssue(number, { reason = "completed", comment = null } = {}) {
      const args = ["issue", "close", String(number)];
      if (reason === "not planned") args.push("--reason", "not planned");
      if (comment !== null && comment !== undefined) args.push("--comment", comment);
      await guardedGh(args);
    },

    async findPullRequest(branch) {
      const prs = JSON.parse(
        await guardedGh([
          "pr",
          "list",
          "--head",
          branch,
          "--state",
          "all",
          "--json",
          "number,url,state",
          "--limit",
          "1",
        ]),
      );
      const listed = prs[0] ?? null;
      return listed !== null && String(listed.state).toUpperCase() === "OPEN"
        ? JSON.parse(await guardedGh(["pr", "view", String(listed.number), "--json", PR_FIELDS]))
        : listed;
    },

    async createPullRequest({ base, head, title, body }) {
      const url = String(
        await guardedGh(["pr", "create", "--base", base, "--head", head, "--title", title, "--body", body]),
      ).trim();
      const number = issueNumberFromUrl(url);
      if (!Number.isInteger(number) || number <= 0)
        throw new Error(`gh pr create returned an unexpected URL: ${url}`);
      learn(url);
      return { number, url };
    },

    async mergePullRequest(number) {
      await guardedGh(["pr", "merge", String(number), "--squash"]);
    },
  };
}
