import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { flowStateDir } from "./state.mjs";

const BUDGET_FILE = "github-budget.json";
const USAGE_FILE = "github-usage.jsonl";
const COOLDOWN_FILE = "github-cooldown.json";
const COOLDOWN_MAX_DELAY_MS = 15 * 60_000;
const USAGE_MAX_LINES = 5000;
const USAGE_TRIM_TRIGGER_LINES = 6000;
const USAGE_TRIM_INTERVAL = 500;
const USAGE_LOCK_TTL_MS = 30_000;
const MAX_INTERVAL_MS = 2_147_483_647;
const TOKEN_PATTERN = /\b(?:gh[opsu]_|github_pat_)[A-Za-z0-9_]+\b/g;

function githubError(code, message, properties = {}) {
  return Object.assign(new Error(sanitizeGitHubText(message)), { code, ...properties });
}

function sanitizeGitHubText(value) {
  return String(value ?? "").replace(TOKEN_PATTERN, "***");
}

function firstErrorLine(error) {
  return sanitizeGitHubText(String(error?.message ?? "")).split(/\r?\n/, 1)[0] ?? "";
}

function readJsonFile(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJsonFileAtomic(file, value) {
  await writeTextFileAtomic(file, `${JSON.stringify(value)}\n`);
}

async function writeTextFileAtomic(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}-${randomUUID()}`);
  await fs.writeFile(temporary, text, "utf8");
  try {
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function claimUsageLock(lock) {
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

async function releaseUsageLock(lock, token) {
  const held = await fs.readFile(path.join(lock, "token"), "utf8").catch(() => null);
  if (held !== token) return;
  await fs.rm(lock, { recursive: true, force: true }).catch(() => {});
}

function cooldownFile(stateDir) {
  return path.join(stateDir, COOLDOWN_FILE);
}

function normalizeCooldownMarker(value, { activeOnly = true, now = Date.now } = {}) {
  const until = Number(value?.until);
  if (!Number.isFinite(until)) return null;
  if (activeOnly && until <= now()) return null;
  const level = Number(value?.level);
  return {
    until,
    level: Number.isFinite(level) && level >= 0 ? Math.floor(level) : 0,
    reason: sanitizeGitHubText(value?.reason ?? ""),
  };
}

export function readCooldownMarker({ stateDir = flowStateDir(), now = Date.now, activeOnly = true } = {}) {
  let text = null;
  try {
    text = readFileSync(cooldownFile(stateDir), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (text === null) return null;
  try {
    return normalizeCooldownMarker(JSON.parse(text), { activeOnly, now });
  } catch {
    return null;
  }
}

export async function writeCooldownMarker(marker, stateDir) {
  await writeJsonFileAtomic(cooldownFile(stateDir), marker);
}

export async function clearCooldownMarker(stateDir, expected) {
  if (expected !== undefined) {
    const current = readCooldownMarker({ stateDir, activeOnly: false });
    if (current === null || current.until !== expected.until) return;
  }
  await fs.rm(cooldownFile(stateDir), { force: true });
}

function cooldownClock(marker) {
  return new Date(marker.until).toLocaleTimeString("sv-SE", { hour12: false, hour: "2-digit", minute: "2-digit" });
}

export function githubCooldownMessage(marker) {
  return `GitHub 限流冷却中，${cooldownClock(marker)} 恢复`;
}

export function cooldownError(marker) {
  return Object.assign(new Error(`GitHub 限流冷却中，至 ${cooldownClock(marker)} 恢复`), {
    code: "github_cooldown",
    until: marker.until,
  });
}

function latestDepletedReset(value) {
  const resources = value?.resources;
  if (resources === null || typeof resources !== "object") return null;
  let latest = null;
  for (const bucket of Object.values(resources)) {
    if (Number(bucket?.remaining) !== 0) continue;
    const reset = Number(bucket?.reset);
    if (Number.isFinite(reset) && (latest === null || reset > latest)) latest = reset;
  }
  return latest === null ? null : latest * 1000;
}

function retryAfterMs(error) {
  const seconds = Number(/retry-after\s*[:=]\s*(\d+)/i.exec(String(error?.message ?? ""))?.[1]);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

export async function establishCooldown(error, { gh, stateDir, now, skipRateLimitProbe = false } = {}) {
  const previous = readCooldownMarker({ stateDir, now, activeOnly: false });
  const reason = firstErrorLine(error);
  let until = null;
  if (!skipRateLimitProbe) {
    try {
      until = latestDepletedReset(JSON.parse(await gh(["api", "rate_limit"])));
    } catch {
      until = null;
    }
  }
  if (until === null) {
    const retryAfter = retryAfterMs(error);
    if (retryAfter !== null) {
      until = now() + retryAfter;
    } else {
      const level = previous?.level ?? 0;
      until = now() + Math.min(60_000 * 2 ** level, COOLDOWN_MAX_DELAY_MS);
      await writeCooldownMarker({ until, level: level + 1, reason }, stateDir);
      return { until, level: level + 1, reason };
    }
  }
  const marker = { until, level: previous?.level ?? 0, reason };
  await writeCooldownMarker(marker, stateDir);
  return marker;
}

function budgetFile(stateDir) {
  return path.join(stateDir, BUDGET_FILE);
}

function normalizeBudget(value) {
  if (value?.version !== 1 || value?.buckets === null || typeof value?.buckets !== "object") return null;
  return value;
}

export function readGithubBudget({ stateDir = flowStateDir(), now = Date.now } = {}) {
  return normalizeBudget(readJsonFile(budgetFile(stateDir), null));
}

export function throttledInterval(baseMs, budget, now = Date.now) {
  const base = Number(baseMs);
  const timestamp = Number(now());
  const roundCost = Math.max(1, Number(budget?.lastRoundCost));
  if (!Number.isFinite(base) || base < 0 || !Number.isFinite(timestamp)) return null;
  if (!Number.isFinite(roundCost)) return null;

  let selected = null;
  for (const [bucket, value] of Object.entries(budget?.buckets ?? {})) {
    const limit = Number(value?.limit);
    const remaining = Number(value?.remaining);
    const reset = Number(value?.reset);
    if (![limit, remaining, reset].every(Number.isFinite)) continue;
    // reset 已过的低额度是旧观测值；额度桶只有在下一次真实请求后才会刷新。
    if (reset <= timestamp) continue;
    if (remaining >= limit * 0.2) continue;
    // 剩余为 0 时不能用 Infinity：setTimeout 会把它变成 1ms 空转。
    const rate = remaining / (reset - timestamp);
    const rawIntervalMs = rate > 0 ? roundCost / rate : Math.max(base, reset - timestamp);
    const intervalMs = Math.max(base, Math.min(rawIntervalMs, MAX_INTERVAL_MS));
    if (selected === null || intervalMs > selected.intervalMs) {
      selected = {
        intervalMs,
        bucket,
        percent: Math.floor((remaining / limit) * 100),
        resetAt: reset,
      };
    }
  }
  return selected;
}

function epochSeconds(value) {
  if (value === null || value === undefined) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? seconds * 1000 : null;
}

function epochValue(value) {
  if (value === null || value === undefined) return null;
  const timestamp = Number(value);
  if (Number.isFinite(timestamp)) return timestamp > 10_000_000_000 ? timestamp : timestamp * 1000;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function headerNumber(headers, name) {
  const value = headers?.get?.(name);
  if (value === null || value === undefined) return null;
  return Number(value);
}

function bucketFromHeaders(headers, fallbackResource) {
  const resource = String(headers?.get?.("x-ratelimit-resource") ?? fallbackResource).toLowerCase();
  const limit = headerNumber(headers, "x-ratelimit-limit");
  const remaining = headerNumber(headers, "x-ratelimit-remaining");
  const reset = epochSeconds(headers?.get?.("x-ratelimit-reset"));
  if (!Number.isFinite(remaining) || reset === null) return null;
  return {
    resource: resource || fallbackResource,
    limit: Number.isFinite(limit) ? limit : 5000,
    remaining,
    reset,
  };
}

function bucketFromGraphql(rateLimit, headers) {
  if (rateLimit === null || typeof rateLimit !== "object") return null;
  const remaining = Number(rateLimit.remaining);
  const reset = epochValue(rateLimit.resetAt);
  if (!Number.isFinite(remaining) || reset === null) return null;
  const limit = headerNumber(headers, "x-ratelimit-limit");
  return {
    resource: "graphql",
    limit: Number.isFinite(limit) ? limit : 5000,
    remaining,
    reset,
  };
}

function createSerializedFileWrites() {
  let tail = Promise.resolve();
  return function enqueueWrite(operation) {
    tail = tail.then(operation, operation);
    return tail;
  };
}

function parseRepoReference(value) {
  const text = sanitizeGitHubText(String(value ?? "").trim());
  if (text === "") return null;
  let host = "github.com";
  let rest = text;
  if (/^git@/i.test(text)) {
    const match = /^git@([^:]+):(.+)$/.exec(text);
    if (match === null) return null;
    host = match[1].toLowerCase();
    rest = match[2];
  } else if (/^https?:\/\//i.test(text)) {
    let url;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    host = url.hostname.toLowerCase();
    rest = `${url.pathname}${url.search}`;
  }
  const match = /^\/?([^/]+)\/([^/?#]+?)(?:\.git)?(?:[/?#].*)?$/.exec(rest);
  if (match === null) return null;
  return { host, owner: match[1], name: match[2] };
}

function unsupportedHostError(host) {
  return githubError("github_host_unsupported", `暂只支持 github.com（当前 host：${host}）`);
}

function restTarget(pathOrUrl) {
  const value = String(pathOrUrl ?? "");
  if (/^https?:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw githubError("github_http", `GitHub 请求失败：HTTP 0 ${sanitizeGitHubText(value)}`);
    }
    if (url.hostname.toLowerCase() !== "api.github.com") throw unsupportedHostError(url.hostname);
    return { url, path: `${url.pathname}${url.search}` };
  }
  if (!value.startsWith("/")) throw new TypeError("github-api rest path must start with /");
  return { url: new URL(`https://api.github.com${value}`), path: value };
}

function graphqlQueryHasRateLimit(query) {
  const fields = /\brateLimit\s*\{([^{}]*)\}/.exec(String(query ?? ""))?.[1] ?? "";
  return /\bcost\b/.test(fields) && /\bremaining\b/.test(fields) && /\bresetAt\b/.test(fields);
}

function responseHeaderValue(headers, name) {
  const value = headers?.get?.(name);
  return value === undefined ? null : value;
}

function rateLimitUntil({ headers, graphqlRateLimit, now }) {
  // 二级限流带 Retry-After 时，它比主额度的 reset 更准（通常也更短）。
  const retryAfterText = responseHeaderValue(headers, "retry-after");
  const retryAfter = retryAfterText === null || retryAfterText === "" ? null : Number(retryAfterText);
  if (retryAfter !== null && Number.isFinite(retryAfter) && retryAfter >= 0) return now() + retryAfter * 1000;
  const graphqlRemaining = graphqlRateLimit === null ? null : Number(graphqlRateLimit.remaining);
  const remaining = headerNumber(headers, "x-ratelimit-remaining") ?? graphqlRemaining;
  if (remaining !== null && remaining !== 0) return null;
  const reset = epochValue(responseHeaderValue(headers, "x-ratelimit-reset") ?? graphqlRateLimit?.resetAt);
  if (reset !== null) return reset;
  return null;
}

function rateLimitBodyText(body) {
  if (body === null || body === undefined) return "";
  if (typeof body === "string") return body;
  const messages = [];
  if (typeof body.message === "string") messages.push(body.message);
  for (const error of Array.isArray(body.errors) ? body.errors : []) {
    if (typeof error?.message === "string") messages.push(error.message);
  }
  return messages.join("\n");
}

function isRateLimitResponse({ status, headers, graphqlRateLimit, body }) {
  const remaining = headerNumber(headers, "x-ratelimit-remaining");
  if (remaining === 0) return true;
  if (status === 429) return true;
  if (Number(graphqlRateLimit?.remaining) === 0) return true;
  if (status !== 403) return false;
  // 403 也可能是权限不足；只有 GitHub 明说限流（额度耗尽、Retry-After、正文）才进入冷却。
  const retryAfter = responseHeaderValue(headers, "retry-after");
  if (retryAfter !== null && retryAfter !== "") return true;
  return /rate\s*limit/i.test(rateLimitBodyText(body));
}

function parseGraphqlRateLimit(body) {
  const rateLimit = body?.data?.rateLimit;
  return rateLimit === null || typeof rateLimit !== "object" ? null : rateLimit;
}

async function responseJson(response, { status }) {
  if (status === 204 || status === 304) return null;
  const text = await response.text();
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createGithubApi({
  gh,
  git = null,
  fetch,
  stateDir = flowStateDir(),
  now = Date.now,
  command = process.argv[2] ?? null,
} = {}) {
  if (typeof gh !== "function") throw new TypeError("createGithubApi expects a gh function");
  if (typeof fetch !== "function") throw new TypeError("createGithubApi expects a fetch function");
  if (typeof now !== "function") throw new TypeError("createGithubApi expects a now function");

  const enqueueBudgetWrite = createSerializedFileWrites();
  const enqueueUsageWrite = createSerializedFileWrites();
  let tokenPromise = null;
  let repoPromise = null;
  let usageAppendCount = 0;

  async function getToken() {
    tokenPromise ??= (async () => {
      try {
        const token = String(await gh(["auth", "token", "--hostname", "github.com"]));
        if (token.trim() === "") throw new Error("empty token");
        return token.trim();
      } catch (error) {
        throw githubError("github_auth", "GitHub token 无效或已过期：运行 gh auth login");
      }
    })();
    return tokenPromise;
  }

  async function resolveRepo() {
    repoPromise ??= (async () => {
      const ghHost = String(process.env?.GH_HOST ?? "").trim().toLowerCase();
      if (ghHost !== "" && ghHost !== "github.com") throw unsupportedHostError(ghHost);
      let reference = null;
      try {
        reference = parseRepoReference(await gh(["repo", "set-default", "--view"]));
      } catch {
        reference = null;
      }
      let origin = null;
      if (typeof git === "function") {
        try {
          origin = parseRepoReference(await git(["remote", "get-url", "origin"]));
        } catch {
          origin = null;
        }
      }
      // set-default 只输出 owner/name（默认 github.com）；origin 的 host 可以纠正这个默认值。
      if (origin !== null && origin.host !== "github.com") throw unsupportedHostError(origin.host);
      reference ??= origin;
      if (reference === null) {
        throw githubError("github_host_unsupported", "暂只支持 github.com（当前 host：(missing)）");
      }
      if (reference.host !== "github.com") throw unsupportedHostError(reference.host);
      return { host: "github.com", owner: reference.owner, name: reference.name };
    })();
    return repoPromise;
  }

  async function updateBudget(bucket) {
    if (bucket === null) return null;
    const observedAt = now();
    await enqueueBudgetWrite(async () => {
      const budget = readGithubBudget({ stateDir }) ?? { version: 1, buckets: {}, lastRoundCost: 0 };
      budget.buckets ??= {};
      budget.lastRoundCost ??= 0;
      budget.buckets[bucket.resource] = {
        limit: bucket.limit,
        remaining: bucket.remaining,
        reset: bucket.reset,
        observedAt,
      };
      await writeJsonFileAtomic(budgetFile(stateDir), budget);
    });
    return bucket;
  }

  async function recordUsage({ repo, kind, requestPath, status, cost, bucket }) {
    if (status === 304) return;
    const line = {
      at: new Date(now()).toISOString(),
      repo: `${repo.owner}/${repo.name}`,
      kind,
      path: kind === "rest" ? sanitizeGitHubText(requestPath) : null,
      status,
      cost: cost === null || cost === undefined ? null : Number(cost),
      remaining: bucket?.remaining ?? null,
      reset: bucket?.reset ?? null,
      command: command === null || command === undefined ? null : sanitizeGitHubText(command),
    };
    await enqueueUsageWrite(async () => {
      const file = path.join(stateDir, USAGE_FILE);
      await fs.mkdir(stateDir, { recursive: true });
      // appendFile 依赖 O_APPEND：多个进程同时记录不会互相覆盖；截断只在偶尔发生。
      await fs.appendFile(file, `${JSON.stringify(line)}\n`, "utf8");
      usageAppendCount += 1;
      if (usageAppendCount === 1 || usageAppendCount % USAGE_TRIM_INTERVAL === 0) {
        await trimUsageFile(file, now).catch(() => {});
      }
    });
  }

  async function trimUsageFile(file, now) {
    const lock = path.join(stateDir, `${USAGE_FILE}.lock`);
    let token = await claimUsageLock(lock);
    if (token === null) {
      const stats = await fs.stat(lock).catch(() => null);
      if (stats !== null && now() - stats.mtimeMs > USAGE_LOCK_TTL_MS) {
        await fs.rm(lock, { recursive: true, force: true }).catch(() => {});
        token = await claimUsageLock(lock);
      }
    }
    // 拿不到锁说明另一个进程正在截断；它完成后本进程的追加仍会保留。
    if (token === null) return;
    try {
      const text = await fs.readFile(file, "utf8").catch(() => "");
      const lines = text.split("\n").filter((value) => value !== "");
      // 5000 行附近的滞后让每次命令只追加，不会反复读入并原子重写整个日志。
      if (lines.length <= USAGE_TRIM_TRIGGER_LINES) return;
      await writeTextFileAtomic(file, `${lines.slice(-USAGE_MAX_LINES).join("\n")}\n`);
    } finally {
      await releaseUsageLock(lock, token);
    }
  }

  async function request(url, init) {
    try {
      return await fetch(url, init);
    } catch (error) {
      throw githubError("github_network", `GitHub 请求失败：${firstErrorLine(error)}`);
    }
  }

  async function guardCooldown(path) {
    if (path === "/rate_limit" || path === "rate_limit") return;
    const marker = readCooldownMarker({ stateDir, now });
    if (marker !== null) throw cooldownError(marker);
  }

  async function establishResponseCooldown({ status, headers, graphqlRateLimit, now }) {
    const until = rateLimitUntil({ headers, graphqlRateLimit, now });
    if (until !== null) {
      const marker = { until, level: 0, reason: sanitizeGitHubText(`GitHub HTTP ${status} rate limit`) };
      await writeCooldownMarker(marker, stateDir);
      throw cooldownError(marker);
    }
    const marker = await establishCooldown(new Error(`GitHub HTTP ${status} rate limit`), {
      gh,
      stateDir,
      now,
      skipRateLimitProbe: true,
    });
    throw cooldownError(marker);
  }

  async function rest(pathOrUrl, { etag = null } = {}) {
    const { url, path } = restTarget(pathOrUrl);
    await guardCooldown(path);
    const [repo, token] = await Promise.all([resolveRepo(), getToken()]);
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (etag !== null && etag !== undefined) headers["If-None-Match"] = String(etag);
    const response = await request(url, { method: "GET", headers });
    const status = Number(response.status);
    const bucket = await updateBudget(bucketFromHeaders(response.headers, "core"));
    await recordUsage({ repo, kind: "rest", requestPath: path, status, cost: null, bucket });
    if (status === 401) throw githubError("github_auth", "GitHub token 无效或已过期：运行 gh auth login");
    const body = status === 304 ? null : await responseJson(response, { status });
    if (isRateLimitResponse({ status, headers: response.headers, body })) {
      await establishResponseCooldown({ status, headers: response.headers, graphqlRateLimit: null, now });
    }
    if ((status < 200 || status >= 300) && status !== 304) {
      throw githubError("github_http", `GitHub 请求失败：HTTP ${status} ${path}`);
    }
    return { status, etag: responseHeaderValue(response.headers, "etag"), body, headers: response.headers };
  }

  async function graphql(query, variables = {}) {
    if (!graphqlQueryHasRateLimit(query)) {
      throw new TypeError("GitHub GraphQL query must request rateLimit{cost remaining resetAt}");
    }
    await guardCooldown("graphql");
    const [repo, token] = await Promise.all([resolveRepo(), getToken()]);
    const response = await request("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ query, variables: variables ?? {} }),
    });
    const status = Number(response.status);
    const body = await responseJson(response, { status });
    const graphqlRateLimit = parseGraphqlRateLimit(body);
    const graphqlBucket = bucketFromGraphql(graphqlRateLimit, response.headers)
      ?? bucketFromHeaders(response.headers, "graphql");
    const bucket = await updateBudget(graphqlBucket);
    await recordUsage({
      repo,
      kind: "graphql",
      requestPath: null,
      status,
      cost: graphqlRateLimit?.cost,
      bucket,
    });
    if (status === 401) throw githubError("github_auth", "GitHub token 无效或已过期：运行 gh auth login");
    if (isRateLimitResponse({ status, headers: response.headers, graphqlRateLimit, body })) {
      await establishResponseCooldown({ status, headers: response.headers, graphqlRateLimit, now });
    }
    if (status < 200 || status >= 300) throw githubError("github_http", `GitHub 请求失败：HTTP ${status} graphql`);
    if (Array.isArray(body?.errors) && body.errors.length > 0) {
      // GitHub 对不存在的编号会同时给出 NOT_FOUND 错误和部分数据（该 alias 为 null）；
      // 这是快照层识别 missing 编号的途径，只有非 NOT_FOUND 的错误才算查询失败。
      if (body?.data != null && body.errors.every((error) => error?.type === "NOT_FOUND")) {
        return body.data;
      }
      const detail = body.errors.map((error) => error?.message).filter(Boolean).join("; ");
      throw githubError("github_http", `GitHub 请求失败：HTTP 200 graphql${detail === "" ? "" : `：${detail}`}`);
    }
    return body?.data ?? {};
  }

  async function recordRoundCost(cost) {
    const value = Number(cost);
    if (!Number.isFinite(value) || value < 0) throw new TypeError("recordRoundCost expects a non-negative number");
    await enqueueBudgetWrite(async () => {
      const budget = readGithubBudget({ stateDir }) ?? { version: 1, buckets: {}, lastRoundCost: 0 };
      budget.version = 1;
      budget.buckets ??= {};
      budget.lastRoundCost = value;
      await writeJsonFileAtomic(budgetFile(stateDir), budget);
    });
  }

  return { repo: resolveRepo, rest, graphql, recordRoundCost };
}
