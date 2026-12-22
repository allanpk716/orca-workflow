// GitHub Tracker 适配器：gh 调用全部收在这里。命令与适配层改造前的 flowctl 保持一致，
// 注入的 gh mock 与用户可见行为因此不变（Flow #91）。
//
// 注入 fetch（options.fetch ?? gh.fetch）时，读路径改走 GitHub REST/GraphQL 的仓库快照：
// 每条命令先做一轮变化检测（ETag + since + PR 条件请求），没变就整轮复用快照，
// 变了只重读变化的 issue/PR；写路径仍走 gh，成功后把涉及的编号标脏（Flow #112/#125）。

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  clearCooldownMarker,
  cooldownError,
  createGithubApi,
  establishCooldown,
  githubCooldownMessage,
  readCooldownMarker,
} from "./github-api.mjs";
import { flowStateDir } from "./state.mjs";

const PR_FIELDS = "number,url,state,isDraft,mergeable,statusCheckRollup";

const SNAPSHOT_VERSION = 1;
const SNAPSHOT_RECONCILE_MS = 6 * 60 * 60 * 1000;
const SNAPSHOT_LOCK_TTL_MS = 120_000;

const ISSUE_FIELDS = `
  number title url body state updatedAt
  comments(first:100){nodes{id body createdAt url}pageInfo{hasNextPage endCursor}}
  labels(first:20){nodes{name}}
  parent{number}
  blockedBy(first:50){nodes{number}}
  subIssues(first:100){nodes{
    number state url title body updatedAt
    labels(first:20){nodes{name}}
    blockedBy(first:50){nodes{number}}
  }}
`;
const PULL_FIELDS = `
  number title url state updatedAt
  labels(first:20){nodes{name}}
  headRefName headRefOid isDraft mergeable
  statusCheckRollup{state contexts(first:100){conclusion state detailsUrl targetUrl}}
`;
const COMMENTS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String!){
  rateLimit{cost remaining resetAt}
  repository(owner:$owner,name:$name){
    issue(number:$number){comments(first:100,after:$after){nodes{id body createdAt url}pageInfo{hasNextPage endCursor}}}
  }
}`;
const CLOSED_LISTING_QUERY = `query($owner:String!,$name:String!,$after:String){
  rateLimit{cost remaining resetAt}
  repository(owner:$owner,name:$name){
    issues(first:100,states:CLOSED,after:$after){pageInfo{hasNextPage endCursor}nodes{${ISSUE_FIELDS}}}
  }
}`;

function isoTimeValue(text) {
  const value = Date.parse(String(text ?? ""));
  return Number.isFinite(value) ? value : null;
}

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

// ---------------------------------------------------------------------------
// 仓库快照读取层（注入 fetch 时启用）
// ---------------------------------------------------------------------------

function emptySnapshot() {
  return {
    version: SNAPSHOT_VERSION,
    etag: null,
    cursor: null,
    reconciledAt: 0,
    issues: {},
    pulls: {},
    dirty: { issues: [], pulls: [] },
    missing: [],
    coverage: { open: false, closed: false },
  };
}

function normalizeSnapshot(value) {
  if (value === null || typeof value !== "object" || value.version !== SNAPSHOT_VERSION) return null;
  if (value.issues === null || typeof value.issues !== "object") return null;
  if (value.pulls === null || typeof value.pulls !== "object") return null;
  return {
    version: SNAPSHOT_VERSION,
    etag: value.etag ?? null,
    cursor: typeof value.cursor === "string" ? value.cursor : null,
    reconciledAt: Number(value.reconciledAt ?? 0),
    issues: { ...value.issues },
    pulls: { ...value.pulls },
    dirty: {
      issues: [...new Set(Array.isArray(value.dirty?.issues) ? value.dirty.issues.map(Number) : [])],
      pulls: [...new Set(Array.isArray(value.dirty?.pulls) ? value.dirty.pulls.map(Number) : [])],
    },
    missing: [...new Set(Array.isArray(value.missing) ? value.missing.map(Number) : [])],
    coverage: {
      open: value.coverage?.open === true,
      closed: value.coverage?.closed === true,
    },
  };
}

async function loadSnapshot(file) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
  return normalizeSnapshot(parseJson(text));
}

function serializeSnapshot(snapshot) {
  return {
    version: snapshot.version,
    etag: snapshot.etag,
    cursor: snapshot.cursor,
    reconciledAt: snapshot.reconciledAt,
    issues: snapshot.issues,
    pulls: snapshot.pulls,
    dirty: {
      issues: [...new Set(snapshot.dirty.issues)],
      pulls: [...new Set(snapshot.dirty.pulls)],
    },
    missing: [...new Set(snapshot.missing)],
    coverage: snapshot.coverage,
  };
}

async function writeSnapshotFile(file, snapshot) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}-${randomUUID()}`);
  await fs.writeFile(temporary, `${JSON.stringify(serializeSnapshot(snapshot))}\n`, "utf8");
  try {
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function claimSnapshotLock(lock) {
  const token = randomUUID();
  try {
    await fs.mkdir(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return null;
  }
  try {
    await fs.writeFile(path.join(lock, "token"), token, "utf8");
    return token;
  } catch (error) {
    await fs.rm(lock, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function releaseSnapshotLock(lock, token) {
  const held = await fs.readFile(path.join(lock, "token"), "utf8").catch(() => null);
  if (held !== token) return;
  await fs.rm(lock, { recursive: true, force: true }).catch(() => {});
}

async function withSnapshotLock(file, { now, ttl = SNAPSHOT_LOCK_TTL_MS }, body) {
  const lock = `${file}.lock`;
  await fs.mkdir(path.dirname(lock), { recursive: true });
  let token = await claimSnapshotLock(lock);
  if (token === null) {
    const stats = await fs.stat(lock).catch(() => null);
    if (stats !== null && now() - stats.mtimeMs > ttl) {
      await fs.rm(lock, { recursive: true, force: true }).catch(() => {});
      token = await claimSnapshotLock(lock);
    }
  }
  // 拿不到锁时不等待：快照是可重建的缓存，退化为无锁执行比卡住命令更安全。
  if (token === null) return body();
  try {
    return await body();
  } finally {
    await releaseSnapshotLock(lock, token);
  }
}

function restPullRecord(body, previous = undefined) {
  const number = Number(body?.number ?? previous?.number);
  const labels = Array.isArray(body?.labels) ? body.labels : (previous?.labels ?? []);
  const restMergeable = body?.mergeable;
  return {
    number,
    title: body?.title ?? previous?.title ?? null,
    url: body?.html_url ?? body?.url ?? previous?.url ?? null,
    state: String(body?.state ?? previous?.state ?? "OPEN").toUpperCase(),
    updatedAt: body?.updated_at ?? body?.updatedAt ?? previous?.updatedAt ?? null,
    labels: labels.map((label) => (typeof label === "string" ? label : label?.name)).filter(Boolean),
    headBranch: body?.head?.ref ?? body?.headBranch ?? previous?.headBranch ?? null,
    headSha: body?.head?.sha ?? body?.headSha ?? previous?.headSha ?? null,
    isDraft: body?.draft === true || body?.isDraft === true || previous?.isDraft === true,
    mergeable: typeof restMergeable === "boolean"
      ? (restMergeable ? "MERGEABLE" : "CONFLICTING")
      : String(restMergeable ?? previous?.mergeable ?? "UNKNOWN").toUpperCase(),
    statusCheckRollup: previous?.statusCheckRollup ?? [],
    pullEtag: previous?.pullEtag ?? null,
    checkEtag: previous?.checkEtag ?? null,
  };
}

function normalizePullRecord(node, previous = undefined) {
  return {
    number: Number(node.number),
    title: node.title ?? null,
    url: node.url ?? null,
    state: String(node.state ?? "OPEN").toUpperCase(),
    updatedAt: node.updatedAt ?? null,
    labels: labelNames(node.labels),
    headBranch: node.headRefName ?? previous?.headBranch ?? null,
    headSha: node.headRefOid ?? previous?.headSha ?? null,
    isDraft: node.isDraft === true,
    mergeable: String(node.mergeable ?? "UNKNOWN").toUpperCase(),
    statusCheckRollup: Array.isArray(node.statusCheckRollup?.contexts)
      ? node.statusCheckRollup.contexts
      : (previous?.statusCheckRollup ?? []),
    pullEtag: previous?.pullEtag ?? null,
    checkEtag: previous?.checkEtag ?? null,
  };
}

function subIssueRecord(node) {
  return {
    number: Number(node.number),
    title: node.title ?? null,
    state: String(node.state ?? "OPEN").toUpperCase(),
    url: node.url ?? null,
    body: node.body ?? null,
    updatedAt: node.updatedAt ?? null,
    labels: labelNames(node.labels),
    blockedBy: (node.blockedBy?.nodes ?? []).map((entry) => Number(entry.number)),
  };
}

function createSnapshotReader({ gh, fetch, stateDir, now, learn }) {
  const api = createGithubApi({ gh, fetch, stateDir, now });
  let snapshot = null;
  let snapshotFilePromise = null;
  let roundPromise = null;
  let flushChain = Promise.resolve();

  const snapshotFile = () => {
    snapshotFilePromise ??= (async () => {
      const repo = await api.repo();
      return path.join(stateDir, "status-cache", `${repo.host}__${repo.owner}__${repo.name}.json`);
    })();
    return snapshotFilePromise;
  };

  async function save() {
    if (snapshot === null) return;
    await writeSnapshotFile(await snapshotFile(), snapshot);
  }

  async function ensureLoaded() {
    if (snapshot !== null) return;
    snapshot = (await loadSnapshot(await snapshotFile())) ?? emptySnapshot();
  }

  function ensureRound() {
    roundPromise ??= runRound();
    return roundPromise;
  }

  function restPath(repo, suffix) {
    return `/repos/${repo.owner}/${repo.name}${suffix}`;
  }

  async function listChangedSince(repo, cursor) {
    if (cursor === null) return [];
    const items = [];
    let page = 1;
    for (;;) {
      const target = restPath(
        repo,
        `/issues?state=all&sort=updated&direction=desc&since=${encodeURIComponent(cursor)}&per_page=100&page=${page}`,
      );
      const response = await api.rest(target);
      const list = Array.isArray(response.body) ? response.body : [];
      items.push(...list);
      if (list.length < 100) break;
      page += 1;
    }
    return items
      .map((item) => ({
        number: Number(item.number),
        updatedAt: item.updated_at ?? item.updatedAt ?? null,
        pullRequest: item.pull_request ?? null,
      }))
      .filter((item) => Number.isInteger(item.number));
  }

  async function restListOpenPulls(repo) {
    const pulls = [];
    let page = 1;
    for (;;) {
      const target = restPath(repo, `/pulls?state=open&per_page=100&page=${page}`);
      const response = await api.rest(target);
      const list = Array.isArray(response.body) ? response.body : [];
      pulls.push(...list);
      if (list.length < 100) break;
      page += 1;
    }
    return pulls;
  }

  // 条件请求：ETag 没变（304）说明该 PR 自上一轮以来没变；第一次见到时只记 ETag 不触发重读，
  // 因为记录本身刚从 GraphQL 拉回，正是新的。
  async function probePull(repo, record, changed) {
    const hadPullEtag = record.pullEtag != null;
    const pull = await api.rest(restPath(repo, `/pulls/${record.number}`), { etag: record.pullEtag ?? null });
    record.pullEtag = pull.etag ?? record.pullEtag;
    if (pull.status === 200 && hadPullEtag) changed.set(record.number, "pull");
    const hadCheckEtag = record.checkEtag != null;
    const checks = await api.rest(restPath(repo, `/commits/${record.headSha}/check-runs`), {
      etag: record.checkEtag ?? null,
    });
    record.checkEtag = checks.etag ?? record.checkEtag;
    if (checks.status === 200 && hadCheckEtag) changed.set(record.number, "pull");
  }

  async function seedPullEtags(repo, entries) {
    for (const [number, kind] of entries) {
      if (kind !== "pull") continue;
      const previous = snapshot.pulls[number];
      if (previous?.pullEtag != null) continue;
      const response = await api.rest(restPath(repo, `/pulls/${number}`));
      const provisional = restPullRecord(response.body, previous);
      provisional.pullEtag = response.etag ?? null;
      const checks = await api.rest(restPath(repo, `/commits/${provisional.headSha}/check-runs`));
      provisional.checkEtag = checks.etag ?? null;
      snapshot.pulls[number] = provisional;
    }
  }

  async function completeIssueRecord(node) {
    let comments = node.comments;
    let nodes = comments?.nodes ?? [];
    while (comments?.pageInfo?.hasNextPage === true) {
      const repo = await api.repo();
      const data = await api.graphql(COMMENTS_QUERY, {
        owner: repo.owner,
        name: repo.name,
        number: node.number,
        after: comments.pageInfo.endCursor,
      });
      const next = data?.repository?.issue?.comments;
      nodes = [...nodes, ...(next?.nodes ?? [])];
      comments = next ?? { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    }
    return {
      number: Number(node.number),
      title: node.title ?? null,
      url: node.url ?? null,
      body: node.body ?? null,
      state: String(node.state ?? "OPEN").toUpperCase(),
      updatedAt: node.updatedAt ?? null,
      labels: labelNames(node.labels),
      comments: nodes.map(commentShape),
      parent: node.parent?.number ?? node.parent ?? null,
      blockedBy: (node.blockedBy?.nodes ?? []).map((entry) => Number(entry.number)),
      subIssues: (node.subIssues?.nodes ?? []).map(subIssueRecord),
    };
  }

  function rebuildQuery(pullNumbers) {
    const variables = ["$owner:String!", "$name:String!", "$issueAfter:String"];
    const aliases = [];
    pullNumbers.forEach((_, index) => {
      variables.push(`$pullNumber${index}:Int!`);
      aliases.push(`n${index}: pullRequest(number:$pullNumber${index}){${PULL_FIELDS}}`);
    });
    return `query(${variables.join(",")}){rateLimit{cost remaining resetAt}repository(owner:$owner,name:$name){
      issues(first:100,states:OPEN,after:$issueAfter){pageInfo{hasNextPage endCursor}nodes{${ISSUE_FIELDS}}}
      ${aliases.join(" ")}
    }}`;
  }

  async function fetchRecords(repo, entries, { persist = true } = {}) {
    const list = [...entries.entries()];
    if (list.length === 0) return [];
    const declarations = ["$owner:String!", "$name:String!"];
    const variables = { owner: repo.owner, name: repo.name };
    const aliases = [];
    list.forEach(([number, kind], index) => {
      declarations.push(`$number${index}:Int!`);
      variables[`number${index}`] = Number(number);
      const selection = kind === "issue"
        ? `issue(number:$number${index}){${ISSUE_FIELDS}}`
        : kind === "pull"
          ? `pullRequest(number:$number${index}){${PULL_FIELDS}}`
          : `issueOrPullRequest(number:$number${index}){__typename ` +
            `... on Issue{${ISSUE_FIELDS}} ... on PullRequest{${PULL_FIELDS}}}`;
      aliases.push(`n${index}: ${selection}`);
    });
    const query = `query(${declarations.join(",")}){rateLimit{cost remaining resetAt} ` +
      `repository(owner:$owner,name:$name){${aliases.join(" ")}}}`;
    const data = await api.graphql(query, variables);
    const repository = data?.repository ?? {};
    const fetched = [];
    for (const [index, [number, kind]] of list.entries()) {
      const node = repository[`n${index}`];
      if (node === null || node === undefined) {
        if (persist && !snapshot.missing.includes(Number(number))) snapshot.missing.push(Number(number));
        continue;
      }
      const isPull = kind === "pull" || (kind !== "issue" && node.__typename === "PullRequest");
      const record = isPull
        ? normalizePullRecord(node, persist ? snapshot.pulls[number] : undefined)
        : await completeIssueRecord(node);
      if (persist) {
        if (isPull) snapshot.pulls[number] = record;
        else snapshot.issues[number] = record;
        snapshot.missing = snapshot.missing.filter((entry) => entry !== Number(number));
      }
      fetched.push({ kind: isPull ? "pull" : "issue", record });
    }
    return fetched;
  }

  async function fetchParents(repo, fetched, fetchedNumbers) {
    const parents = new Map();
    for (const entry of fetched) {
      if (entry.kind !== "issue") continue;
      const parent = entry.record.parent;
      if (parent === null || parent === undefined || fetchedNumbers.has(parent) || parents.has(parent)) continue;
      parents.set(parent, "issue");
    }
    if (parents.size === 0) return;
    await fetchRecords(repo, parents);
  }

  async function rebuild(repo, probe) {
    const previousIssues = { ...snapshot.issues };
    const previousPulls = { ...snapshot.pulls };
    const fetchedIssues = new Set();
    const fetchedPulls = new Set();

    // 先用 REST 列出开着的 PR 并喂好条件请求的 ETag，再进 GraphQL 拉全量记录：
    // 这样种子 ETag 对应的状态不晚于记录本身，之后的变化一定会在下一轮 304 检测中现形。
    const openPulls = await restListOpenPulls(repo);
    const pullNumbers = openPulls.map((pull) => Number(pull.number)).filter(Number.isInteger);
    for (const restPull of openPulls) {
      const number = Number(restPull.number);
      if (!Number.isInteger(number)) continue;
      const response = await api.rest(restPath(repo, `/pulls/${number}`));
      const record = restPullRecord(response.body, snapshot.pulls[number]);
      record.pullEtag = response.etag ?? null;
      const checks = await api.rest(restPath(repo, `/commits/${record.headSha}/check-runs`));
      record.checkEtag = checks.etag ?? null;
      snapshot.pulls[number] = record;
      fetchedPulls.add(number);
    }

    let issueAfter = null;
    let pullBatch = pullNumbers;
    do {
      const query = rebuildQuery(pullBatch);
      const variables = { owner: repo.owner, name: repo.name, issueAfter };
      pullBatch.forEach((number, index) => {
        variables[`pullNumber${index}`] = number;
      });
      const data = await api.graphql(query, variables);
      const repository = data?.repository ?? {};
      const page = repository.issues;
      for (const node of page?.nodes ?? []) {
        const record = await completeIssueRecord(node);
        snapshot.issues[record.number] = record;
        snapshot.missing = snapshot.missing.filter((entry) => entry !== record.number);
        fetchedIssues.add(record.number);
      }
      pullBatch.forEach((number, index) => {
        const node = repository[`n${index}`];
        if (node !== null && node !== undefined) {
          const record = normalizePullRecord(node, snapshot.pulls[number]);
          snapshot.pulls[number] = record;
          snapshot.missing = snapshot.missing.filter((entry) => entry !== number);
        }
      });
      pullBatch = [];
      issueAfter = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
    } while (issueAfter !== null);

    // 对账范围还包括已缓存的票、依赖目标和 PR（可能是 closed/merged）。
    const extra = new Map();
    for (const number of Object.keys(previousIssues)) {
      if (!fetchedIssues.has(Number(number))) extra.set(Number(number), "issue");
    }
    for (const number of Object.keys(previousPulls)) {
      if (!fetchedPulls.has(Number(number))) extra.set(Number(number), "pull");
    }
    for (const number of snapshot.dirty.issues) {
      if (!fetchedIssues.has(number) && !extra.has(number)) extra.set(number, "issue");
    }
    for (const number of snapshot.dirty.pulls) {
      if (!fetchedPulls.has(number) && !extra.has(number)) extra.set(number, "pull");
    }
    if (extra.size > 0) {
      await seedPullEtags(repo, extra);
      await fetchRecords(repo, extra);
    }
    snapshot.dirty = { issues: [], pulls: [] };

    let cursor = Array.isArray(probe.body) ? probe.body[0]?.updated_at ?? null : null;
    let cursorValue = isoTimeValue(cursor);
    for (const record of [...Object.values(snapshot.issues), ...Object.values(snapshot.pulls)]) {
      const value = isoTimeValue(record.updatedAt);
      if (value !== null && (cursorValue === null || value > cursorValue)) {
        cursor = record.updatedAt;
        cursorValue = value;
      }
    }
    snapshot.cursor = cursor ?? "";
    snapshot.reconciledAt = now();
    snapshot.etag = probe.etag ?? snapshot.etag;
    snapshot.coverage.open = true;
    await save();
  }

  async function runRound() {
    const file = await snapshotFile();
    await withSnapshotLock(file, { now }, async () => {
      const stored = await loadSnapshot(file);
      snapshot = stored ?? emptySnapshot();
      const repo = await api.repo();
      const needsFull = stored === null
        || snapshot.cursor === null
        || !Number.isFinite(snapshot.reconciledAt)
        || snapshot.reconciledAt <= 0
        || now() - snapshot.reconciledAt > SNAPSHOT_RECONCILE_MS;

      // 1. 变化检测：304 且没有脏编号时，这一轮不再发 GraphQL。
      const probeTarget = restPath(repo, "/issues?state=all&sort=updated&direction=desc&per_page=1");
      const probe = await api.rest(probeTarget, { etag: needsFull ? null : snapshot.etag });
      if (needsFull) {
        await rebuild(repo, probe);
        return;
      }

      // 2. 有变化时列出变化的编号（REST issues 端点同时包含 PR）。
      const changed = new Map();
      let cursor = snapshot.cursor;
      let cursorValue = isoTimeValue(cursor);
      if (probe.status === 200) {
        for (const item of await listChangedSince(repo, cursor)) {
          changed.set(item.number, item.pullRequest ? "pull" : "issue");
          const value = isoTimeValue(item.updatedAt);
          if (value !== null && (cursorValue === null || value > cursorValue)) {
            cursor = item.updatedAt;
            cursorValue = value;
          }
          snapshot.missing = snapshot.missing.filter((entry) => entry !== item.number);
        }
      }

      // 3. 开着的 PR 每轮做两次条件请求；checks 变化不 touch issue，只能靠这里发现。
      for (const record of Object.values(snapshot.pulls)) {
        if (String(record.state ?? "").toUpperCase() !== "OPEN") continue;
        await probePull(repo, record, changed);
      }

      // 4. 待重读集合 = 变了的 + 脏的；一条带 alias 的 GraphQL 取回，子 issue 变化时补 parent 拓扑。
      for (const number of snapshot.dirty.issues) if (!changed.has(number)) changed.set(number, "issue");
      for (const number of snapshot.dirty.pulls) if (!changed.has(number)) changed.set(number, "pull");
      if (changed.size > 0) {
        await seedPullEtags(repo, changed);
        const fetched = await fetchRecords(repo, changed);
        await fetchParents(repo, fetched, new Set(changed.keys()));
        snapshot.dirty = { issues: [], pulls: [] };
      }
      snapshot.cursor = cursor ?? snapshot.cursor;
      if (probe.status === 200) snapshot.etag = probe.etag ?? snapshot.etag;
      if (changed.size > 0 || probe.status === 200) await save();
    });
  }

  function flushDirty() {
    const run = flushChain.then(async () => {
      if (snapshot === null) return;
      const entries = new Map();
      for (const number of snapshot.dirty.issues) entries.set(number, "issue");
      for (const number of snapshot.dirty.pulls) entries.set(number, "pull");
      if (entries.size === 0) return;
      snapshot.dirty = { issues: [], pulls: [] };
      try {
        const repo = await api.repo();
        await seedPullEtags(repo, entries);
        const fetched = await fetchRecords(repo, entries);
        await fetchParents(repo, fetched, new Set(entries.keys()));
        await save();
      } catch (error) {
        for (const [number, kind] of entries) {
          if (kind === "issue") snapshot.dirty.issues.push(number);
          else snapshot.dirty.pulls.push(number);
        }
        throw error;
      }
    });
    flushChain = run.then(() => {}, () => {});
    return run;
  }

  async function markDirty(kind, number) {
    if (roundPromise !== null) await roundPromise.catch(() => {});
    await ensureLoaded();
    const id = Number(number);
    if (!snapshot.dirty[kind].includes(id)) snapshot.dirty[kind].push(id);
    snapshot.missing = snapshot.missing.filter((entry) => entry !== id);
    const file = await snapshotFile();
    await withSnapshotLock(file, { now }, async () => {
      const stored = await loadSnapshot(file);
      const value = stored ?? serializeSnapshot(snapshot);
      if (!value.dirty[kind].includes(id)) value.dirty[kind].push(id);
      value.missing = value.missing.filter((entry) => entry !== id);
      await writeSnapshotFile(file, value);
    });
  }

  async function issueRecord(number) {
    const id = Number(number);
    const record = snapshot.issues[id];
    if (record !== undefined) return record;
    if (snapshot.missing.includes(id)) return null;
    const repo = await api.repo();
    const fetched = await fetchRecords(repo, new Map([[id, "issue"]]));
    await save();
    return fetched.find((entry) => entry.record.number === id)?.record ?? null;
  }

  async function ensureCoverage(state) {
    const wanted = String(state ?? "open").toLowerCase();
    if (wanted !== "closed" && wanted !== "all") return;
    if (snapshot.coverage.closed) return;
    const repo = await api.repo();
    let after = null;
    do {
      const data = await api.graphql(CLOSED_LISTING_QUERY, { owner: repo.owner, name: repo.name, after });
      const page = data?.repository?.issues;
      for (const node of page?.nodes ?? []) {
        const record = await completeIssueRecord(node);
        snapshot.issues[record.number] = record;
        snapshot.missing = snapshot.missing.filter((entry) => entry !== record.number);
      }
      after = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after !== null);
    snapshot.coverage.closed = true;
    await save();
  }

  async function livePullRequest(repo, branch, { persist }) {
    const target = restPath(repo, `/pulls?head=${encodeURIComponent(`${repo.owner}:${branch}`)}&state=all`);
    const response = await api.rest(target);
    const listed = Array.isArray(response.body) ? response.body[0] ?? null : null;
    if (listed === null) return null;
    const number = Number(listed.number);
    const state = String(listed.state ?? "").toUpperCase();
    const url = listed.html_url ?? listed.url ?? null;
    if (state !== "OPEN") {
      if (persist) {
        snapshot.pulls[number] = restPullRecord(listed, snapshot.pulls[number]);
        await save();
      }
      return { number, url, state };
    }
    if (persist) {
      // 先喂好条件请求的 ETag 再拉 GraphQL 记录：种子 ETag 对应的状态不晚于记录本身，
      // 之后的变化一定会在下一轮条件请求中现形。
      const pullResponse = await api.rest(restPath(repo, `/pulls/${number}`));
      const provisional = restPullRecord(pullResponse.body, snapshot.pulls[number]);
      provisional.pullEtag = pullResponse.etag ?? null;
      const checks = await api.rest(restPath(repo, `/commits/${provisional.headSha}/check-runs`));
      provisional.checkEtag = checks.etag ?? null;
      snapshot.pulls[number] = provisional;
    }
    const fetched = await fetchRecords(repo, new Map([[number, "pull"]]), { persist });
    if (persist) await save();
    const record = fetched.find((entry) => entry.record.number === number)?.record ?? null;
    return record === null ? null : pullShape(record);
  }

  function pullShape(record) {
    const state = String(record?.state ?? "").toUpperCase();
    const base = { number: record.number, url: record.url, state };
    if (state !== "OPEN") return base;
    return {
      ...base,
      isDraft: record.isDraft === true,
      mergeable: String(record.mergeable ?? "UNKNOWN").toUpperCase(),
      statusCheckRollup: record.statusCheckRollup ?? [],
    };
  }

  return {
    api,
    ensureRound,
    flushDirty,
    markDirty,
    issueNumberForComment(id) {
      for (const record of Object.values(snapshot?.issues ?? {})) {
        if ((record.comments ?? []).some((comment) => String(comment.id) === String(id))) return record.number;
      }
      return null;
    },
    issueComments(number) {
      return snapshot?.issues?.[Number(number)]?.comments ?? [];
    },
    getIssue(number) {
      return ensureRound()
        .then(flushDirty)
        .then(async () => {
          const record = await issueRecord(number);
          if (record === null) throw new Error(`GitHub issue #${number} not found`);
          learn(record.url);
          return {
            number: record.number,
            title: record.title,
            body: record.body,
            state: record.state,
            labels: [...record.labels],
            url: record.url,
            parent: record.parent,
            comments: record.comments.map(commentShape),
          };
        });
    },
    listIssues({ state = "open", label = null, withComments = false } = {}) {
      return ensureRound()
        .then(flushDirty)
        .then(() => ensureCoverage(state))
        .then(() => {
          const wanted = String(state).toUpperCase();
          return Object.values(snapshot.issues)
            .filter((record) => wanted === "ALL" || record.state === wanted)
            .filter((record) => label === null || label === undefined || record.labels.includes(label))
            .sort((left, right) => left.number - right.number)
            .map((record) => ({
              number: record.number,
              title: record.title,
              state: record.state,
              labels: [...record.labels],
              url: record.url,
              parent: record.parent,
              ...(withComments
                ? { body: record.body, comments: record.comments.map(commentShape) }
                : {}),
            }));
        });
    },
    listTickets(flowId, { body = false } = {}) {
      return ensureRound()
        .then(flushDirty)
        .then(async () => {
          const record = await issueRecord(flowId);
          if (record === null) return [];
          const nodes = record.subIssues ?? [];
          for (const node of nodes) learn(node.url);
          return nodes.map((node) => ({
            number: node.number,
            title: node.title,
            state: node.state,
            url: node.url,
            ...(body ? { body: node.body } : {}),
            labels: [...node.labels],
            blockedBy: [...node.blockedBy],
          }));
        });
    },
    ticketSummary(flowId) {
      return ensureRound()
        .then(flushDirty)
        .then(async () => {
          const record = await issueRecord(flowId);
          if (record === null) throw new Error(`GitHub issue #${flowId} not found`);
          const nodes = record.subIssues ?? [];
          return {
            completed: nodes.filter((node) => node.state === "CLOSED").length,
            total: nodes.length,
          };
        });
    },
    issueStates(numbers) {
      return ensureRound()
        .then(flushDirty)
        .then(async () => {
          const states = new Map();
          const uncached = [];
          for (const number of numbers ?? []) {
            const record = snapshot.issues[number] ?? snapshot.pulls[number];
            if (record !== undefined) states.set(number, String(record.state).toUpperCase());
            else if (snapshot.missing.includes(Number(number))) states.set(number, null);
            else uncached.push(Number(number));
          }
          if (uncached.length > 0) {
            const repo = await api.repo();
            await fetchRecords(
              repo,
              new Map(uncached.map((number) => [number, "unknown"])),
            );
            for (const number of uncached) {
              const record = snapshot.issues[number] ?? snapshot.pulls[number];
              states.set(number, record === undefined ? null : String(record.state).toUpperCase());
            }
            await save();
          }
          return states;
        });
    },
    findPullRequest(branch, { fresh = false } = {}) {
      if (fresh) {
        return api.repo().then((repo) => livePullRequest(repo, branch, { persist: false }));
      }
      return ensureRound()
        .then(flushDirty)
        .then(async () => {
          const cached = Object.values(snapshot.pulls).find((record) => record.headBranch === branch);
          if (cached !== undefined) return pullShape(cached);
          const repo = await api.repo();
          return livePullRequest(repo, branch, { persist: true });
        });
    },
  };
}

export function githubTracker({ gh, fetch = null, stateDir = flowStateDir(), now = Date.now } = {}) {
  if (typeof gh !== "function") throw new TypeError("githubTracker expects a gh function");
  // ref(N) 是同步接口：GitHub 的 issue URL 由已读到的 URL 推导，不额外发 gh 请求。
  const issueUrls = new Map();
  let repoUrl = null;
  const learn = (url) => {
    const match = /^(.*)\/(issues|pull)\/(\d+)$/.exec(String(url ?? ""));
    if (match === null) return;
    repoUrl ??= match[1];
    if (match[2] === "issues") issueUrls.set(Number(match[3]), String(url));
  };

  const guardedGh = createGuardedGh({ gh, stateDir, now });
  const injectedFetch = fetch ?? (typeof gh?.fetch === "function" ? gh.fetch : null);
  const reader = injectedFetch === null
    ? null
    : createSnapshotReader({ gh, fetch: injectedFetch, stateDir, now, learn });

  const markDirtySafe = (kind, number) =>
    reader === null ? Promise.resolve() : reader.markDirty(kind, number).catch(() => {});

  let commentWriteChain = Promise.resolve();
  const serializeCommentWrite = (fn) => {
    const run = commentWriteChain.then(fn, fn);
    commentWriteChain = run.then(() => {}, () => {});
    return run;
  };

  const ghGetIssue = async (number) => {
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
  };

  const ghListIssues = async ({ state = "open", label = null, withComments = false } = {}) => {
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
  };

  const ghListTickets = async (flowId, { body = false } = {}) => {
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
  };

  const ghTicketSummary = async (flowId) => {
    const value = parseJson(
      await guardedGh(["api", `repos/{owner}/{repo}/issues/${flowId}`, "--jq", ".sub_issues_summary"]),
    );
    return { completed: Number(value?.completed ?? 0), total: Number(value?.total ?? 0) };
  };

  const ghIssueStates = async (numbers) => {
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
  };

  const ghFindPullRequest = async (branch) => {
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
      if (reader === null) return ghGetIssue(number);
      return reader.getIssue(number);
    },

    async listIssues(options = {}) {
      if (reader === null) return ghListIssues(options);
      return reader.listIssues(options);
    },

    async listTickets(flowId, options = {}) {
      if (reader === null) return ghListTickets(flowId, options);
      return reader.listTickets(flowId, options);
    },

    async ticketSummary(flowId) {
      if (reader === null) return ghTicketSummary(flowId);
      return reader.ticketSummary(flowId);
    },

    async issueStates(numbers) {
      if (reader === null) return ghIssueStates(numbers);
      return reader.issueStates(numbers);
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
      await markDirtySafe("issues", number);
      return { number, url };
    },

    async editIssueBody(number, body) {
      await guardedGh(["issue", "edit", String(number), "--body-file", "-"], { input: body });
      await markDirtySafe("issues", number);
    },

    async setLabels(number, { add = [], remove = [] } = {}) {
      const labels = Array.isArray(add) ? add : [add];
      const args = ["issue", "edit", String(number)];
      if (labels.length > 0) args.push("--add-label", labels.join(","));
      if (remove.length > 0) args.push("--remove-label", remove.join(","));
      await guardedGh(args);
      await markDirtySafe("issues", number);
    },

    // gh issue comment 成功时不输出任何内容；注入 fetch 时写后标脏并重读该 issue，
    // 返回真实的 id/url/createdAt（契约用例需要），失败时退回 null 形状。
    async addComment(number, body) {
      if (reader === null) {
        await guardedGh(["issue", "comment", String(number), "--body", body]);
        return { id: null, url: null, createdAt: null };
      }
      return serializeCommentWrite(async () => {
        await guardedGh(["issue", "comment", String(number), "--body", body]);
        await reader.markDirty("issues", number).catch(() => {});
        try {
          await reader.flushDirty();
        } catch {
          return { id: null, url: null, createdAt: null };
        }
        const added = reader.issueComments(number).at(-1) ?? null;
        return added === null
          ? { id: null, url: null, createdAt: null }
          : { id: added.id ?? null, url: added.url ?? null, createdAt: added.createdAt ?? null };
      });
    },

    async editComment(id, body) {
      await guardedGh(["api", "-X", "PATCH", `repos/{owner}/{repo}/issues/comments/${id}`, "-f", `body=${body}`]);
      if (reader !== null) {
        const number = reader.issueNumberForComment(id);
        if (number !== null) await markDirtySafe("issues", number);
      }
    },

    async closeIssue(number, { reason = "completed", comment = null } = {}) {
      const args = ["issue", "close", String(number)];
      if (reason === "not planned") args.push("--reason", "not planned");
      if (comment !== null && comment !== undefined) args.push("--comment", comment);
      await guardedGh(args);
      await markDirtySafe("issues", number);
    },

    async findPullRequest(branch, { fresh = false } = {}) {
      if (reader === null) return ghFindPullRequest(branch);
      return reader.findPullRequest(branch, { fresh });
    },

    async createPullRequest({ base, head, title, body }) {
      const url = String(
        await guardedGh(["pr", "create", "--base", base, "--head", head, "--title", title, "--body", body]),
      ).trim();
      const number = issueNumberFromUrl(url);
      if (!Number.isInteger(number) || number <= 0)
        throw new Error(`gh pr create returned an unexpected URL: ${url}`);
      learn(url);
      await markDirtySafe("pulls", number);
      return { number, url };
    },

    async mergePullRequest(number) {
      await guardedGh(["pr", "merge", String(number), "--squash"]);
      await markDirtySafe("pulls", number);
    },
  };
}
