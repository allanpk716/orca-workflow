// GitHub Tracker 适配器：读路径直连 GitHub REST/GraphQL 的仓库快照，
// 写路径继续走 gh（Flow #91、#112/#129）。
//
// fetch 取 options.fetch ?? gh.fetch ?? globalThis.fetch。每条命令先做一轮变化检测
// （ETag + since + PR 条件请求），没变就整轮复用快照，变了只重读变化的 issue/PR；
// 写成功后把涉及的编号标脏。offline 模式只读已落盘的快照、不发任何请求，供限流冷却展示。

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

const SNAPSHOT_VERSION = 1;
const SNAPSHOT_RECONCILE_MS = 6 * 60 * 60 * 1000;
const SNAPSHOT_LOCK_TTL_MS = 120_000;
// 深字段（评论 + subIssues + labels + blockedBy）的每个 issue 最多可能展开约 7000 个节点，
// GitHub 单条 GraphQL 上限 500,000 个可能节点：深列表每页取 10，alias 重读每批取 25。
const DEEP_ISSUE_PAGE_SIZE = 10;
const RECORD_BATCH_SIZE = 25;
const FLOW_PULL_BRANCH_RE = /^flow-\d+$/;

const ISSUE_FIELDS = `
  number title url body state updatedAt
  comments(first:100){nodes{databaseId id body createdAt url}pageInfo{hasNextPage endCursor}}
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
  statusCheckRollup{state contexts(first:100){nodes{
    ... on CheckRun{conclusion detailsUrl}
    ... on StatusContext{state targetUrl}
  }}}
`;
const COMMENTS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String!){
  rateLimit{cost remaining resetAt}
  repository(owner:$owner,name:$name){
    issue(number:$number){comments(first:100,after:$after){
      nodes{databaseId id body createdAt url}
      pageInfo{hasNextPage endCursor}
    }}
  }
}`;
const CLOSED_LISTING_QUERY = `query($owner:String!,$name:String!,$after:String){
  rateLimit{cost remaining resetAt}
  repository(owner:$owner,name:$name){
    issues(first:${DEEP_ISSUE_PAGE_SIZE},states:CLOSED,after:$after){
      pageInfo{hasNextPage endCursor}
      nodes{${ISSUE_FIELDS}}
    }
  }
}`;

function isoTimeValue(text) {
  const value = Date.parse(String(text ?? ""));
  return Number.isFinite(value) ? value : null;
}

function restDateCursor(probe) {
  const text = probe?.headers?.get?.("date") ?? null;
  const value = isoTimeValue(text);
  if (value === null) return null;
  // since 含该时刻：向下取整到秒，宁可多列几条，也不让偏快的本机时钟把新 issue 挡在游标外。
  return new Date(Math.floor(value / 1000) * 1000).toISOString();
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

function commentShape(comment) {
  return {
    // flowctl 从评论 URL 里解析的是 databaseId；对外统一用它，避免和 GraphQL 节点 id 混淆。
    id: comment?.databaseId ?? comment?.id ?? null,
    body: comment?.body ?? null,
    createdAt: comment?.createdAt ?? null,
    url: comment?.url ?? null,
  };
}

const isFlowPullBranch = (branch) => FLOW_PULL_BRANCH_RE.test(String(branch ?? ""));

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
    generatedAt: 0,
    issues: {},
    pulls: {},
    pullHeadEtags: {},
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
    generatedAt: Number(value.generatedAt ?? 0),
    issues: { ...value.issues },
    pulls: { ...value.pulls },
    pullHeadEtags: Object.fromEntries(
      Object.entries(value.pullHeadEtags !== null && typeof value.pullHeadEtags === "object" ? value.pullHeadEtags : {})
        .map(([branch, etag]) => [String(branch), etag === null ? null : String(etag)]),
    ),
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
    generatedAt: snapshot.generatedAt,
    issues: snapshot.issues,
    pulls: snapshot.pulls,
    pullHeadEtags: { ...snapshot.pullHeadEtags },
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
  // REST 的 state 只有 open/closed；是否合并要看 merged_at（或 merged）。
  const merged = body?.merged === true || body?.merged_at != null;
  return {
    number,
    title: body?.title ?? previous?.title ?? null,
    url: body?.html_url ?? body?.url ?? previous?.url ?? null,
    state: merged ? "MERGED" : String(body?.state ?? previous?.state ?? "OPEN").toUpperCase(),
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
    statusEtag: previous?.statusEtag ?? null,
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
    statusCheckRollup: Array.isArray(node.statusCheckRollup?.contexts?.nodes)
      ? node.statusCheckRollup.contexts.nodes
      : (previous?.statusCheckRollup ?? []),
    pullEtag: previous?.pullEtag ?? null,
    checkEtag: previous?.checkEtag ?? null,
    statusEtag: previous?.statusEtag ?? null,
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

function createSnapshotReader({ gh, git, fetch, stateDir, now, learn, offline = false }) {
  // 仓库解析只用本地命令（gh repo set-default --view 和 git remote get-url origin），
  // 冷却中的 offline 读取也不会因此联网。
  const api = createGithubApi({ gh, git, fetch, stateDir, now });
  let snapshot = null;
  let snapshotFilePromise = null;
  let roundPromise = null;
  let flushChain = Promise.resolve();
  let roundUsage = { graphqlCost: 0, restCount: 0, billed: false };

  // runRound/rebuild 结束时把本轮实际花费交给预算文件；304 不计费，全 304 的轮次不覆盖上一轮。
  const trackedRest = async (target, options = {}) => {
    const response = await api.rest(target, options);
    if (response.status !== 304) {
      roundUsage.restCount += 1;
      roundUsage.billed = true;
    }
    return response;
  };
  const trackedGraphql = async (query, variables = {}) => {
    const data = await api.graphql(query, variables);
    const cost = Number(data?.rateLimit?.cost);
    roundUsage.graphqlCost += Number.isFinite(cost) && cost > 0 ? cost : 0;
    roundUsage.billed = true;
    return data;
  };

  async function recordRoundUsage() {
    const usage = roundUsage;
    roundUsage = { graphqlCost: 0, restCount: 0, billed: false };
    if (!usage.billed) return;
    const cost = usage.graphqlCost + usage.restCount;
    await api.recordRoundCost(Math.max(1, cost)).catch(() => {});
  }

  const snapshotFile = () => {
    snapshotFilePromise ??= (async () => {
      const directory = path.join(stateDir, "status-cache");
      try {
        const repo = await api.repo();
        return path.join(directory, `${repo.host}__${repo.owner}__${repo.name}.json`);
      } catch (error) {
        if (!offline) throw error;
        // 仓库解析失败时退回文件扫描：只有本机恰好只有一个仓库快照时才可靠。
        const names = await fs.readdir(directory).catch(() => []);
        const snapshots = names.filter((name) => name.startsWith("github.com__") && name.endsWith(".json"));
        if (snapshots.length === 1) return path.join(directory, snapshots[0]);
        throw error;
      }
    })();
    return snapshotFilePromise;
  };

  async function save() {
    if (snapshot === null) return;
    snapshot.generatedAt = now();
    await writeSnapshotFile(await snapshotFile(), snapshot);
  }

  async function ensureLoaded() {
    if (snapshot !== null) return;
    snapshot = (await loadSnapshot(await snapshotFile())) ?? emptySnapshot();
  }

  function ensureRound() {
    if (offline) {
      roundPromise ??= ensureLoaded();
      return roundPromise;
    }
    roundPromise ??= runRound();
    return roundPromise;
  }

  // wait 等人工票时同一进程会反复读取：每轮重开变化检测，才能看到网页上的改动。
  async function resetRound() {
    if (offline || roundPromise === null) return;
    await roundPromise.catch(() => {});
    roundPromise = null;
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
      const response = await trackedRest(target);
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
      const response = await trackedRest(target);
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
    const pull = await trackedRest(restPath(repo, `/pulls/${record.number}`), { etag: record.pullEtag ?? null });
    record.pullEtag = pull.etag ?? record.pullEtag;
    if (pull.status === 200 && hadPullEtag) changed.set(record.number, "pull");
    const hadCheckEtag = record.checkEtag != null;
    const checks = await trackedRest(restPath(repo, `/commits/${record.headSha}/check-runs?per_page=100`), {
      etag: record.checkEtag ?? null,
    });
    record.checkEtag = checks.etag ?? record.checkEtag;
    if (checks.status === 200 && hadCheckEtag) changed.set(record.number, "pull");
    // 外部 CI（Jenkins、Vercel 等）走 Statuses API：结果不进 check-runs，也不推进 updated_at。
    const hadStatusEtag = record.statusEtag != null;
    const status = await trackedRest(restPath(repo, `/commits/${record.headSha}/status`), {
      etag: record.statusEtag ?? null,
    });
    record.statusEtag = status.etag ?? record.statusEtag;
    if (status.status === 200 && hadStatusEtag) changed.set(record.number, "pull");
  }

  // 种条件请求的 ETag：先 pull，再 check-runs 和提交状态；种子对应的状态不晚于记录本身，
  // 之后的变化才会在下一轮条件请求中现形。非 Flow 分支不需要 CI 状态，不花额度。
  async function seedPullRecord(repo, number, previous) {
    const response = await trackedRest(restPath(repo, `/pulls/${number}`));
    const record = restPullRecord(response.body, previous);
    record.pullEtag = response.etag ?? null;
    if (!isFlowPullBranch(record.headBranch)) return record;
    const checks = await trackedRest(restPath(repo, `/commits/${record.headSha}/check-runs?per_page=100`));
    record.checkEtag = checks.etag ?? null;
    const status = await trackedRest(restPath(repo, `/commits/${record.headSha}/status`));
    record.statusEtag = status.etag ?? null;
    return record;
  }

  async function seedPullEtags(repo, entries) {
    for (const [number, kind] of entries) {
      if (kind !== "pull") continue;
      const previous = snapshot.pulls[number];
      if (previous?.pullEtag != null) continue;
      // 条件请求只覆盖 Flow PR；其他机器人的 PR 不需要 check 状态，不花二级限流额度。
      if (previous?.headBranch != null && !isFlowPullBranch(previous.headBranch)) continue;
      snapshot.pulls[number] = await seedPullRecord(repo, number, previous);
    }
  }

  async function completeIssueRecord(node) {
    let comments = node.comments;
    let nodes = comments?.nodes ?? [];
    while (comments?.pageInfo?.hasNextPage === true) {
      const repo = await api.repo();
      const data = await trackedGraphql(COMMENTS_QUERY, {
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
    const issueListing = `issues(first:${DEEP_ISSUE_PAGE_SIZE},states:OPEN,after:$issueAfter){`
      + `pageInfo{hasNextPage endCursor}nodes{${ISSUE_FIELDS}}}`;
    return `query(${variables.join(",")}){rateLimit{cost remaining resetAt}repository(owner:$owner,name:$name){
      ${issueListing}
      ${aliases.join(" ")}
    }}`;
  }

  async function fetchRecords(repo, entries, { persist = true } = {}) {
    const list = [...entries.entries()];
    if (list.length === 0) return [];
    const fetched = [];
    for (let start = 0; start < list.length; start += RECORD_BATCH_SIZE) {
      fetched.push(...await fetchRecordBatch(repo, list.slice(start, start + RECORD_BATCH_SIZE), { persist }));
    }
    return fetched;
  }

  async function fetchRecordBatch(repo, list, { persist = true } = {}) {
    const declarations = ["$owner:String!", "$name:String!"];
    const variables = { owner: repo.owner, name: repo.name };
    const aliases = [];
    list.forEach(([number, kind], index) => {
      declarations.push(`$number${index}:Int!`);
      variables[`number${index}`] = Number(number);
      if (kind === "issue") {
        aliases.push(`n${index}: issue(number:$number${index}){${ISSUE_FIELDS}}`);
      } else if (kind === "pull") {
        aliases.push(`n${index}: pullRequest(number:$number${index}){${PULL_FIELDS}}`);
      } else {
        // issueOrPullRequest 对不存在的编号会报整条查询错误；分查两个 alias，缺失时都是 null。
        aliases.push(`n${index}i: issue(number:$number${index}){${ISSUE_FIELDS}}`);
        aliases.push(`n${index}p: pullRequest(number:$number${index}){${PULL_FIELDS}}`);
      }
    });
    const query = `query(${declarations.join(",")}){rateLimit{cost remaining resetAt} ` +
      `repository(owner:$owner,name:$name){${aliases.join(" ")}}}`;
    const data = await trackedGraphql(query, variables);
    const repository = data?.repository ?? {};
    const fetched = [];
    for (const [index, [number, kind]] of list.entries()) {
      const issueNode = kind === "unknown" ? repository[`n${index}i`] : undefined;
      const pullNode = kind === "unknown" ? repository[`n${index}p`] : undefined;
      const node = kind === "unknown" ? (issueNode ?? pullNode ?? null) : repository[`n${index}`];
      if (node === null || node === undefined) {
        if (persist) {
          // 编号确认不存在（删除或转移）时清掉旧缓存，否则 6 小时对账也纠正不回来。
          delete snapshot.issues[number];
          delete snapshot.pulls[number];
          if (!snapshot.missing.includes(Number(number))) snapshot.missing.push(Number(number));
        }
        continue;
      }
      const isPull = kind === "pull" || (kind === "unknown" && issueNode == null);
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
    const startedAt = new Date(now()).toISOString();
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
      if (!isFlowPullBranch(restPull.head?.ref ?? restPull.headBranch)) continue;
      snapshot.pulls[number] = await seedPullRecord(repo, number, snapshot.pulls[number]);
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
      const data = await trackedGraphql(query, variables);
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
          fetchedPulls.add(number);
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

    // 重建分页期间 GitHub 仍可能改动旧记录；游标停在重建前的探测值，才能在下一轮列出它们。
    const cursor = Array.isArray(probe.body) ? probe.body[0]?.updated_at ?? null : null;
    // 空仓库拿不到 updated_at：退回探测响应的 Date 头（GitHub 服务器时间，取整到秒），
    // 不依赖本机时钟；连 Date 头都没有时才用重建开始前的本机时间兜底。
    snapshot.cursor = cursor ?? restDateCursor(probe) ?? startedAt;
    snapshot.reconciledAt = now();
    snapshot.etag = probe.etag ?? snapshot.etag;
    snapshot.coverage.open = true;
    await save();
  }

  async function runRound() {
    // 变化检测前先看冷却标记：仓库解析本身不需要网络，但冷却中不应继续推进读取。
    const marker = readCooldownMarker({ stateDir, now });
    if (marker !== null) throw cooldownError(marker);
    const file = await snapshotFile();
    await withSnapshotLock(file, { now }, async () => {
      try {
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
        const probe = await trackedRest(probeTarget, { etag: needsFull ? null : snapshot.etag });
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

        // 3. 开着的 Flow PR 每轮做两次条件请求；checks 变化不 touch issue，只能靠这里发现。
        for (const record of Object.values(snapshot.pulls)) {
          if (String(record.state ?? "").toUpperCase() !== "OPEN") continue;
          if (!isFlowPullBranch(record.headBranch)) continue;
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
        // 304 也代表 GitHub 确认过这份数据仍然新鲜；落盘 generatedAt 供冷却展示数据年龄。
        await save();
      } finally {
        await recordRoundUsage();
      }
    });
  }

  function flushDirty() {
    const run = flushChain.then(async () => {
      if (offline || snapshot === null) return;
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
    if (offline) return null;
    const repo = await api.repo();
    const fetched = await fetchRecords(repo, new Map([[id, "issue"]]));
    await save();
    return fetched.find((entry) => entry.record.number === id)?.record ?? null;
  }

  async function ensureCoverage(state) {
    const wanted = String(state ?? "open").toLowerCase();
    if (wanted !== "closed" && wanted !== "all") return;
    if (snapshot.coverage.closed) return;
    if (offline) return;
    const repo = await api.repo();
    let after = null;
    do {
      const data = await trackedGraphql(CLOSED_LISTING_QUERY, { owner: repo.owner, name: repo.name, after });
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

  async function livePullRequest(repo, branch, { persist, etag = null }) {
    const target = restPath(repo, `/pulls?head=${encodeURIComponent(`${repo.owner}:${branch}`)}&state=all`);
    const response = await trackedRest(target, { etag });
    // 304：head 列表和上次查“没有 PR”时一样，缺席结果继续有效且不花额度。
    if (response.status === 304) return null;
    const listed = Array.isArray(response.body) ? response.body[0] ?? null : null;
    if (persist) snapshot.pullHeadEtags[branch] = response.etag ?? null;
    if (listed === null) {
      if (persist) await save();
      return null;
    }
    const number = Number(listed.number);
    // REST 的 state 只有 open/closed；合并要看 merged_at（或 merged）。
    const merged = listed.merged === true || listed.merged_at != null;
    const state = merged ? "MERGED" : String(listed.state ?? "").toUpperCase();
    const url = listed.html_url ?? listed.url ?? null;
    if (state !== "OPEN") {
      if (persist) {
        snapshot.pulls[number] = restPullRecord(listed, snapshot.pulls[number]);
        await save();
      }
      return { number, url, state };
    }
    if (persist) {
      // 先给 Flow PR 喂好条件请求的 ETag 再拉 GraphQL 记录：种子 ETag 不晚于记录本身，
      // 之后的变化会在下一轮条件请求中现形；其他分支按需读一次，不每轮探测。
      if (isFlowPullBranch(branch)) {
        snapshot.pulls[number] = await seedPullRecord(repo, number, snapshot.pulls[number]);
      }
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
    resetRound,
    flushDirty,
    markDirty,
    async snapshotGeneratedAt() {
      await ensureLoaded();
      return snapshot.generatedAt > 0 ? snapshot.generatedAt : snapshot.reconciledAt > 0 ? snapshot.reconciledAt : null;
    },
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
            else if (offline) states.set(number, null);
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
      if (fresh && !offline) {
        return api.repo().then((repo) => livePullRequest(repo, branch, { persist: false }));
      }
      return ensureRound()
        .then(flushDirty)
        .then(async () => {
          // 同一分支可能先后有多个 PR（旧的关了没合并，resume 后又开新的）：
          // REST head 列表取创建时间倒序的第一条，缓存同样取编号最大（最新）的记录。
          let cached = null;
          for (const record of Object.values(snapshot.pulls)) {
            if (record.headBranch !== branch) continue;
            if (cached === null || Number(record.number) > Number(cached.number)) cached = record;
          }
          if (cached !== null) return pullShape(cached);
          if (offline) return null;
          const repo = await api.repo();
          return livePullRequest(repo, branch, {
            persist: true,
            etag: snapshot.pullHeadEtags[branch] ?? null,
          });
        });
    },
  };
}

export function githubTracker({
  gh,
  git = null,
  fetch = null,
  stateDir = flowStateDir(),
  now = Date.now,
  offline = false,
} = {}) {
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
  const resolvedFetch = fetch
    ?? (typeof gh?.fetch === "function" ? gh.fetch : null)
    ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
  if (typeof resolvedFetch !== "function") throw new TypeError("githubTracker needs a fetch implementation");
  const reader = createSnapshotReader({ gh, git, fetch: resolvedFetch, stateDir, now, learn, offline });

  const markDirtySafe = (kind, number) => reader.markDirty(kind, number).catch(() => {});

  let commentWriteChain = Promise.resolve();
  const serializeCommentWrite = (fn) => {
    const run = commentWriteChain.then(fn, fn);
    commentWriteChain = run.then(() => {}, () => {});
    return run;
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

    snapshotGeneratedAt() {
      return reader.snapshotGeneratedAt();
    },

    resetRound() {
      return reader.resetRound();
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
      return reader.getIssue(number);
    },

    async listIssues(options = {}) {
      return reader.listIssues(options);
    },

    async listTickets(flowId, options = {}) {
      return reader.listTickets(flowId, options);
    },

    async ticketSummary(flowId) {
      return reader.ticketSummary(flowId);
    },

    async issueStates(numbers) {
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
      const number = reader.issueNumberForComment(id);
      if (number !== null) await markDirtySafe("issues", number);
    },

    async closeIssue(number, { reason = "completed", comment = null } = {}) {
      const args = ["issue", "close", String(number)];
      if (reason === "not planned") args.push("--reason", "not planned");
      if (comment !== null && comment !== undefined) args.push("--comment", comment);
      await guardedGh(args);
      await markDirtySafe("issues", number);
    },

    async findPullRequest(branch, { fresh = false } = {}) {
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
