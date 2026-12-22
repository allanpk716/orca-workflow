import { createHash } from "node:crypto";

function normalizeEntry(entry, fallbackNumber, isPull = false) {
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
    ...(isPull ? {
      headBranch: entry?.headBranch ?? `pr-${number}`,
      headSha: entry?.headSha ?? `sha-${number}`,
      isDraft: entry?.isDraft ?? false,
      mergeable: entry?.mergeable ?? null,
      checks: [...(entry?.checks ?? [])],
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

function graphqlData(state) {
  const graphql = state.rateLimit.graphql;
  return {
    rateLimit: {
      cost: 1,
      remaining: graphql.remaining,
      resetAt: new Date(graphql.reset * 1000).toISOString(),
    },
    repository: {
      issues: { nodes: state.issues },
      pulls: { nodes: state.pulls },
    },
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
      return state.issues.filter((issue) => url.searchParams.get("state") !== "closed" || issue.state !== "CLOSED");
    }
    if (parts[3] === "issues" && Number.isInteger(number)) {
      return state.issues.find((issue) => issue.number === number) ?? {};
    }
    if (parts[3] === "pulls" && parts.length === 4) return state.pulls;
    if (parts[3] === "pulls" && Number.isInteger(number)) {
      return state.pulls.find((pull) => pull.number === number) ?? {};
    }
    if (parts[3] === "commits") {
      const pull = state.pulls.find((entry) => entry.headSha === parts[4]);
      return { total_count: pull?.checks.length ?? 0, check_runs: pull?.checks ?? [] };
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
    rateLimit: {
      core: { limit: 5000, remaining: 5000, reset: 1_900_000_000, ...(rateLimit.core ?? {}) },
      graphql: { limit: 5000, remaining: 5000, reset: 1_900_000_000, ...(rateLimit.graphql ?? {}) },
    },
    issues: issues.map((issue, index) => normalizeEntry(issue, index + 1)),
    pulls: pulls.map((pull, index) => normalizeEntry(pull, index + 1, true)),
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
    if (isGraphql) state.rateLimit.graphql.remaining = Math.max(0, state.rateLimit.graphql.remaining - 1);
    let body = isGraphql ? { data: graphqlData(state) } : restBody(state, url);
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
    requests.push({ kind: isGraphql ? "graphql" : "rest", method, path: requestPath, status });
    return response(status, body, headers);
  };

  const gh = async (args, options = {}) => {
    if (args[0] === "auth" && args[1] === "token") return state.token;
    if (args[0] === "auth" && args[1] === "status") return "Logged in to github.com account fake\n";
    if (args[0] === "repo" && args[1] === "set-default" && args[2] === "--view") {
      if (state.defaultRepo !== null) return state.defaultRepo;
      throw new Error("no default repository has been set");
    }
    if (args[0] === "repo" && args[1] === "view" && args[2] === "--json") {
      return JSON.stringify({
        nameWithOwner: `${state.owner}/${state.name}`,
        url: state.origin,
      });
    }
    if (args[0] === "label" && args[1] === "list") {
      return JSON.stringify(state.labels.map((name) => ({ name })));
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
      }, number);
      state.issues.push(issue);
      state.touch(number);
      return `https://github.com/${state.owner}/${state.name}/issues/${number}`;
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
      issue.comments.push({ id: 9000 + issue.comments.length, body: flagValue(args, "--body") ?? "" });
      state.touch(number);
      return "";
    }
    if (args[0] === "issue" && args[1] === "close") {
      const number = Number(args[2]);
      const issue = state.issues.find((entry) => entry.number === number);
      if (issue === undefined) throw new Error(`issue ${number} not found`);
      issue.state = "CLOSED";
      state.touch(number);
      return "";
    }
    if (args[0] === "api" && args[1] === "-X" && args[2] === "PATCH") {
      const id = Number(/comments\/(\d+)$/.exec(args[3] ?? "")?.[1]);
      const comment = state.issues.flatMap((issue) => issue.comments).find((entry) => entry.id === id);
      if (comment === undefined) throw new Error(`comment ${id} not found`);
      const bodyFlag = args.find((value) => value.startsWith("body="));
      comment.body = bodyFlag === undefined ? comment.body : bodyFlag.slice(5);
      return "";
    }
    if (args[0] === "pr" && args[1] === "create") {
      const number = nextNumber(state);
      state.pulls.push(normalizeEntry({
        number,
        title: flagValue(args, "--title") ?? `#${number}`,
        body: flagValue(args, "--body") ?? "",
        headBranch: flagValue(args, "--head") ?? `pr-${number}`,
      }, number, true));
      state.touch(number);
      return `https://github.com/${state.owner}/${state.name}/pull/${number}`;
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
  return { gh, fetch, state, requests };
}
