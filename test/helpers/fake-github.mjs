import { createHash } from "node:crypto";

function normalizeEntry(entry, fallbackNumber, owner, name, isPull = false) {
  const number = Number(entry?.number ?? fallbackNumber);
  return {
    number,
    title: entry?.title ?? `#${number}`,
    body: entry?.body ?? "",
    state: String(entry?.state ?? "OPEN").toUpperCase(),
    labels: [...(entry?.labels ?? [])],
    comments: (entry?.comments ?? []).map((comment) => ({ ...comment })),
    parent: entry?.parent ?? null,
    blockedBy: [...(entry?.blockedBy ?? [])],
    updatedAt: entry?.updatedAt ?? "2026-12-22T00:00:00Z",
    url: entry?.url ?? `https://github.com/${owner}/${name}/${isPull ? "pull" : "issues"}/${number}`,
    ...(isPull ? {
      headBranch: entry?.headBranch ?? `pr-${number}`,
      headSha: entry?.headSha ?? `sha-${number}`,
      isDraft: entry?.isDraft ?? false,
      mergeable: entry?.mergeable ?? null,
      checks: [...(entry?.checks ?? [])],
      statuses: [...(entry?.statuses ?? [])],
    } : {}),
  };
}

function flagValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : null;
}

function nextNumber(state) {
  const numbers = [
    ...state.issues.map((issue) => issue.number),
    ...state.pulls.map((pull) => pull.number),
  ];
  return Math.max(0, ...numbers) + 1;
}

function labelConnection(labels) {
  return { nodes: (labels ?? []).map((name) => ({ name })) };
}

function blockedByConnection(blockedBy) {
  return { nodes: (blockedBy ?? []).map((number) => ({ number })) };
}

function commentConnection(comments, offset = 0) {
  const nodes = comments.slice(offset, offset + 100);
  return {
    nodes,
    pageInfo: {
      hasNextPage: offset + 100 < comments.length,
      endCursor: String(offset + nodes.length),
    },
  };
}

function subIssueNode(issue) {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    url: issue.url,
    body: issue.body,
    updatedAt: issue.updatedAt,
    labels: labelConnection(issue.labels),
    blockedBy: blockedByConnection(issue.blockedBy),
  };
}

function issueNode(state, issue) {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    url: issue.url,
    body: issue.body,
    updatedAt: issue.updatedAt,
    comments: commentConnection(issue.comments ?? []),
    labels: labelConnection(issue.labels),
    parent: issue.parent === null ? null : { number: issue.parent },
    blockedBy: blockedByConnection(issue.blockedBy),
    subIssues: { nodes: state.issues.filter((entry) => entry.parent === issue.number).map(subIssueNode) },
  };
}

function pullNode(pull) {
  const contexts = [...(pull.checks ?? []), ...(pull.statuses ?? [])];
  return {
    number: pull.number,
    title: pull.title,
    state: pull.state,
    url: pull.url,
    updatedAt: pull.updatedAt,
    labels: labelConnection(pull.labels),
    headRefName: pull.headBranch,
    headRefOid: pull.headSha,
    isDraft: pull.isDraft,
    mergeable: pull.mergeable ?? "UNKNOWN",
    statusCheckRollup: {
      state: contexts.length === 0 ? "SUCCESS" : "PENDING",
      contexts: { nodes: contexts },
    },
  };
}

function pageNumber(url, name, fallback) {
  const value = Number(url.searchParams.get(name) ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : Number(fallback);
}

function timeValue(text) {
  const value = Date.parse(text);
  return Number.isFinite(value) ? value : null;
}

function injectError(value, ...args) {
  if (value === null || value === undefined) return null;
  if (typeof value === "function") return value(...args) ?? null;
  return value;
}

function restIssueItem(entry, isPull = false) {
  return {
    number: entry.number,
    title: entry.title,
    state: entry.state === "OPEN" ? "open" : "closed",
    updated_at: entry.updatedAt,
    ...(isPull ? { pull_request: { url: entry.url } } : {}),
  };
}

function issueListing(state, url) {
  const stateParam = (url.searchParams.get("state") ?? "open").toLowerCase();
  const since = url.searchParams.get("since");
  let items = [
    ...state.issues.map((issue) => restIssueItem(issue)),
    ...state.pulls.map((pull) => restIssueItem(pull, true)),
  ];
  if (stateParam === "open") items = items.filter((item) => item.state === "open");
  else if (stateParam === "closed") items = items.filter((item) => item.state === "closed");
  if (since !== null) {
    const sinceValue = timeValue(since) ?? 0;
    items = items.filter((item) => (timeValue(item.updated_at) ?? 0) > sinceValue);
  }
  items.sort((left, right) => {
    const leftTime = timeValue(left.updated_at) ?? 0;
    const rightTime = timeValue(right.updated_at) ?? 0;
    if (leftTime !== rightTime) return rightTime - leftTime;
    return left.number - right.number;
  });
  const perPage = pageNumber(url, "per_page", 30);
  const page = pageNumber(url, "page", 1);
  return items.slice((page - 1) * perPage, page * perPage);
}

function pullListing(state, url) {
  const stateParam = (url.searchParams.get("state") ?? "open").toLowerCase();
  const head = url.searchParams.get("head");
  let pulls = state.pulls;
  if (stateParam === "open") pulls = pulls.filter((pull) => pull.state === "OPEN");
  else if (stateParam === "closed") pulls = pulls.filter((pull) => pull.state !== "OPEN");
  if (head !== null) {
    const branch = head.includes(":") ? head.slice(head.indexOf(":") + 1) : head;
    pulls = pulls.filter((pull) => pull.headBranch === branch);
  }
  // REST /pulls 默认按创建时间倒序；PR 编号随创建递增，编号倒序即最新在前。
  return [...pulls].sort((left, right) => right.number - left.number).map(restPullItem);
}

function restPullItem(pull) {
  const merged = pull.state === "MERGED";
  return {
    number: pull.number,
    title: pull.title,
    state: pull.state === "OPEN" ? "open" : "closed",
    draft: pull.isDraft === true,
    merged,
    merged_at: merged ? pull.updatedAt : null,
    mergeable: pull.mergeable ?? null,
    updated_at: pull.updatedAt,
    html_url: pull.url,
    labels: (pull.labels ?? []).map((name) => ({ name })),
    head: { ref: pull.headBranch, sha: pull.headSha },
    base: { ref: "main" },
  };
}

function combinedStatus(pull) {
  const statuses = pull?.statuses ?? [];
  const states = statuses.map((status) => String(status?.state ?? "").toUpperCase());
  const state = states.some((value) => value === "FAILURE" || value === "ERROR")
    ? "failure"
    : states.length > 0 && states.every((value) => value === "SUCCESS") ? "success" : "pending";
  return { state, statuses, total_count: statuses.length, sha: pull?.headSha ?? "" };
}

function graphqlResponse(state, query, variables) {
  const repository = {};
  const listing = /issues\(first:(\d+)(?:,states:(OPEN|CLOSED))?(?:,after:\$(\w+))?\)/.exec(String(query ?? ""));
  if (listing !== null) {
    const pageSize = Number(listing[1]) || 100;
    const wanted = listing[2];
    const offset = listing[3] !== undefined ? Number(variables[listing[3]] ?? 0) || 0 : 0;
    const filtered = state.issues.filter((issue) => wanted === undefined || issue.state === wanted);
    repository.issues = {
      pageInfo: {
        hasNextPage: offset + pageSize < filtered.length,
        endCursor: String(Math.min(offset + pageSize, filtered.length)),
      },
      nodes: filtered.slice(offset, offset + pageSize).map((issue) => issueNode(state, issue)),
    };
  }
  const pullListingMatch = /pullRequests\(first:100,states:OPEN(?:,after:\$(\w+))?\)/.exec(String(query ?? ""));
  if (pullListingMatch !== null) {
    const offset = pullListingMatch[1] !== undefined ? Number(variables[pullListingMatch[1]] ?? 0) || 0 : 0;
    const open = state.pulls.filter((pull) => pull.state === "OPEN");
    repository.pullRequests = {
      pageInfo: {
        hasNextPage: offset + 100 < open.length,
        endCursor: String(Math.min(offset + 100, open.length)),
      },
      nodes: open.slice(offset, offset + 100).map(pullNode),
    };
  }
  const comments = /issue\(number:\$(\w+)\)\{comments\(first:100(?:,after:\$(\w+))?\)/.exec(String(query ?? ""));
  if (comments !== null) {
    const issue = state.issues.find((entry) => entry.number === Number(variables[comments[1]]));
    const offset = comments[2] !== undefined ? Number(variables[comments[2]] ?? 0) || 0 : 0;
    repository.issue = { comments: commentConnection(issue?.comments ?? [], offset) };
  }
  const alias = /(\w+):\s*(issueOrPullRequest|issue|pullRequest)\(number:\$(\w+)\)/g;
  for (const match of String(query ?? "").matchAll(alias)) {
    const [, name, field, numberVariable] = match;
    const number = Number(variables[numberVariable]);
    const issue = state.issues.find((entry) => entry.number === number);
    const pull = state.pulls.find((entry) => entry.number === number);
    if (field === "issue") repository[name] = issue === undefined ? null : issueNode(state, issue);
    else if (field === "pullRequest") repository[name] = pull === undefined ? null : pullNode(pull);
    else if (issue !== undefined) repository[name] = { __typename: "Issue", ...issueNode(state, issue) };
    else if (pull !== undefined) repository[name] = { __typename: "PullRequest", ...pullNode(pull) };
    else repository[name] = null;
  }
  const graphql = state.rateLimit.graphql;
  return {
    rateLimit: {
      cost: 1,
      remaining: graphql.remaining,
      resetAt: new Date(graphql.reset * 1000).toISOString(),
    },
    repository,
  };
}

function response(status, body, headers) {
  const text = body === null || body === undefined ? "" : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    async json() {
      return body;
    },
    async text() {
      return text;
    },
  };
}

function restBody(state, url) {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "rate_limit") {
    return { resources: state.rateLimit };
  }
  if (parts[0] === "repos" && parts[1] === state.owner && parts[2] === state.name) {
    const number = Number(parts[4]);
    if (parts[3] === "issues" && parts.length === 4) {
      return issueListing(state, url);
    }
    if (parts[3] === "issues" && Number.isInteger(number)) {
      return state.issues.find((issue) => issue.number === number) ?? {};
    }
    if (parts[3] === "pulls" && parts.length === 4) return pullListing(state, url);
    if (parts[3] === "pulls" && Number.isInteger(number)) {
      const pull = state.pulls.find((entry) => entry.number === number);
      return pull === undefined ? {} : restPullItem(pull);
    }
    if (parts[3] === "commits") {
      const pull = state.pulls.find((entry) => entry.headSha === parts[4]);
      if (parts[5] === "status") return combinedStatus(pull);
      const perPage = pageNumber(url, "per_page", 30);
      return {
        total_count: pull?.checks.length ?? 0,
        check_runs: (pull?.checks ?? []).slice(0, perPage),
      };
    }
  }
  return {};
}

export function fakeGithub({
  owner = "o",
  name = "r",
  issues = [],
  pulls = [],
  rateLimit = {},
  token = "ghp_fake_token",
} = {}) {
  const state = {
    owner,
    name,
    origin: `https://github.com/${owner}/${name}.git`,
    defaultRepo: null,
    force: null,
    networkError: null,
    token,
    labels: [],
    sequence: Date.parse("2026-12-22T00:00:00Z"),
    restError: null,
    graphqlError: null,
    rateLimit: {
      core: { limit: 5000, remaining: 5000, reset: 1_900_000_000, ...(rateLimit.core ?? {}) },
      graphql: { limit: 5000, remaining: 5000, reset: 1_900_000_000, ...(rateLimit.graphql ?? {}) },
    },
    issues: issues.map((issue, index) => normalizeEntry(issue, index + 1, owner, name)),
    pulls: pulls.map((pull, index) => normalizeEntry(pull, index + 1, owner, name, true)),
    touch(number) {
      state.sequence += 1;
      for (const entry of [...state.issues, ...state.pulls]) {
        if (entry.number === Number(number)) entry.updatedAt = new Date(state.sequence).toISOString();
      }
    },
  };
  const requests = [];

  const fetch = async (input, init = {}) => {
    if (state.networkError !== null) throw state.networkError;
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = String(init.method ?? input?.method ?? "GET").toUpperCase();
    const isGraphql = url.pathname === "/graphql";
    const requestPath = isGraphql ? "graphql" : `${url.pathname}${url.search}`;
    let payload = null;
    if (isGraphql) {
      state.rateLimit.graphql.remaining = Math.max(0, state.rateLimit.graphql.remaining - 1);
      payload = JSON.parse(init.body ?? "{}");
    }
    const requestError = isGraphql
      ? injectError(state.graphqlError, payload?.query, payload?.variables ?? {})
      : injectError(state.restError, requestPath, url);
    if (requestError !== null) throw requestError;
    let body = isGraphql
      ? { data: graphqlResponse(state, payload.query, payload.variables ?? {}) }
      : restBody(state, url);
    let headers = {};
    if (isGraphql) {
      const rateLimit = state.rateLimit.graphql;
      headers = {
        "x-ratelimit-limit": String(rateLimit.limit),
        "x-ratelimit-remaining": String(rateLimit.remaining),
        "x-ratelimit-reset": String(rateLimit.reset),
        "x-ratelimit-resource": "graphql",
      };
    } else {
      const rateLimit = state.rateLimit.core;
      headers = {
        "x-ratelimit-limit": String(rateLimit.limit),
        "x-ratelimit-remaining": String(rateLimit.remaining),
        "x-ratelimit-reset": String(rateLimit.reset),
        "x-ratelimit-resource": "core",
      };
    }
    // Date 头代表 GitHub 服务器时钟：它和调用方注入的 now 无关，测试用它复现本机时钟偏差。
    headers.date = new Date(state.sequence).toUTCString();
    const etag = `"${createHash("sha256").update(`${requestPath}:${JSON.stringify(body)}`).digest("hex")}"`;
    headers.etag = etag;
    const ifNoneMatch = init.headers?.["If-None-Match"] ?? init.headers?.ifNoneMatch;
    if (!isGraphql && ifNoneMatch === etag) {
      requests.push({ kind: "rest", method, path: requestPath, status: 304 });
      return response(304, null, headers);
    }
    if (!isGraphql) state.rateLimit.core.remaining = Math.max(0, state.rateLimit.core.remaining - 1);
    headers["x-ratelimit-remaining"] = String(
      isGraphql ? state.rateLimit.graphql.remaining : state.rateLimit.core.remaining,
    );
    let status = 200;
    if (state.force !== null && state.force !== undefined) {
      status = state.force.status;
      body = state.force.body ?? body;
      if (state.force.noRateHeaders) {
        for (const name of [
          "x-ratelimit-limit",
          "x-ratelimit-remaining",
          "x-ratelimit-reset",
          "x-ratelimit-resource",
        ]) {
          delete headers[name];
        }
      }
      Object.assign(headers, state.force.headers ?? {});
    }
    if (!isGraphql
      && url.pathname === `/repos/${state.owner}/${state.name}/issues`
      && url.searchParams.get("since") === "") {
      status = 422;
      body = { message: "Validation Failed" };
    }
    requests.push(
      isGraphql
        ? {
            kind: "graphql",
            method,
            path: requestPath,
            status,
            query: payload.query,
            variables: payload.variables ?? {},
          }
        : { kind: "rest", method, path: requestPath, status },
    );
    return response(status, body, headers);
  };

  const gh = async (args, options = {}) => {
    if (args[0] === "auth" && args[1] === "token") return state.token;
    if (args[0] === "auth" && args[1] === "status") return "Logged in to github.com account fake\n";
    if (args[0] === "repo" && args[1] === "set-default" && args[2] === "--view") {
      if (state.defaultRepo !== null) return state.defaultRepo;
      throw new Error("no default repository has been set");
    }
    if (args[0] === "label" && args[1] === "list") {
      return JSON.stringify(state.labels.map((label) => ({ name: label })));
    }
    if (args[0] === "label" && args[1] === "create") {
      state.labels.push(flagValue(args, "create") ?? args[args.length - 1]);
      return "";
    }
    if (args[0] === "issue" && args[1] === "create") {
      const number = nextNumber(state);
      const issue = normalizeEntry({
        number,
        title: flagValue(args, "--title") ?? `#${number}`,
        body: flagValue(args, "--body") ?? "",
        labels: (flagValue(args, "--label") ?? "").split(",").filter(Boolean),
        parent: Number(flagValue(args, "--parent")) || null,
        blockedBy: (flagValue(args, "--blocked-by") ?? "").split(",").filter(Boolean).map(Number),
      }, number, state.owner, state.name);
      state.issues.push(issue);
      state.touch(number);
      return issue.url;
    }
    if (args[0] === "issue" && args[1] === "edit") {
      const number = Number(args[2]);
      const issue = state.issues.find((entry) => entry.number === number);
      if (issue === undefined) throw new Error(`issue ${number} not found`);
      if (args.includes("--body-file")) issue.body = String(options.input ?? "");
      const add = flagValue(args, "--add-label");
      if (add !== null) issue.labels = [...new Set([...issue.labels, ...add.split(",").filter(Boolean)])];
      const remove = flagValue(args, "--remove-label");
      if (remove !== null) issue.labels = issue.labels.filter((label) => !remove.split(",").includes(label));
      state.touch(number);
      return "";
    }
    if (args[0] === "issue" && args[1] === "comment") {
      const number = Number(args[2]);
      const issue = state.issues.find((entry) => entry.number === number);
      if (issue === undefined) throw new Error(`issue ${number} not found`);
      state.touch(number);
      const databaseId = 9000 + issue.comments.length;
      issue.comments.push({
        // 真实 GitHub 的评论有两个 id：GraphQL 节点 id（IC_…）和 URL 里的 databaseId。
        id: `IC_fake_${databaseId}`,
        databaseId,
        body: flagValue(args, "--body") ?? "",
        createdAt: issue.updatedAt,
        url: `${issue.url}#issuecomment-${databaseId}`,
      });
      return "";
    }
    if (args[0] === "issue" && args[1] === "close") {
      const number = Number(args[2]);
      const issue = state.issues.find((entry) => entry.number === number);
      if (issue === undefined) throw new Error(`issue ${number} not found`);
      const comment = flagValue(args, "--comment");
      if (comment !== null) {
        state.touch(number);
        const databaseId = 9000 + issue.comments.length;
        issue.comments.push({
          id: `IC_fake_${databaseId}`,
          databaseId,
          body: comment,
          createdAt: issue.updatedAt,
          url: `${issue.url}#issuecomment-${databaseId}`,
        });
      }
      issue.state = "CLOSED";
      state.touch(number);
      return "";
    }
    if (args[0] === "api" && args[1] === "-X" && args[2] === "PATCH") {
      const id = Number(/comments\/(\d+)$/.exec(args[3] ?? "")?.[1]);
      const comment = state.issues.flatMap((issue) => issue.comments)
        .find((entry) => Number(entry.databaseId ?? entry.id) === id);
      if (comment === undefined) throw new Error(`comment ${id} not found`);
      const bodyFlag = args.find((value) => value.startsWith("body="));
      comment.body = bodyFlag === undefined ? comment.body : bodyFlag.slice(5);
      return "";
    }
    if (args[0] === "pr" && args[1] === "create") {
      const number = nextNumber(state);
      const pull = normalizeEntry({
        number,
        title: flagValue(args, "--title") ?? `#${number}`,
        body: flagValue(args, "--body") ?? "",
        headBranch: flagValue(args, "--head") ?? `pr-${number}`,
      }, number, state.owner, state.name, true);
      state.pulls.push(pull);
      state.touch(number);
      return pull.url;
    }
    if (args[0] === "pr" && args[1] === "merge") {
      const number = Number(args[2]);
      const pull = state.pulls.find((entry) => entry.number === number);
      if (pull === undefined) throw new Error(`pull ${number} not found`);
      pull.state = "MERGED";
      state.touch(number);
      return "";
    }
    throw new Error(`fake gh does not support: ${args.join(" ")}`);
  };

  gh.fetch = fetch;

  const git = async (args) => {
    if (args[0] === "remote" && args[1] === "get-url" && args[2] === "origin") return `${state.origin}\n`;
    throw new Error(`fake git does not support: ${args.join(" ")}`);
  };

  return { gh, git, fetch, state, requests };
}
