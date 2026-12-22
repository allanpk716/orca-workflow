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
    if (remaining >= limit * 0.2) continue;
    const rate = remaining / (reset - timestamp);
    const intervalMs = Math.max(base, rate > 0 ? roundCost / rate : Number.POSITIVE_INFINITY);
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
  const reset = epochValue(responseHeaderValue(headers, "x-ratelimit-reset") ?? graphqlRateLimit?.resetAt);
  if (reset !== null) return reset;
  const retryAfter = Number(responseHeaderValue(headers, "retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter >= 0) return now() + retryAfter * 1000;
  return null;
}

function isRateLimitResponse({ status, headers, graphqlRateLimit }) {
  if (status === 403 || status === 429) return true;
  const remaining = headerNumber(headers, "x-ratelimit-remaining");
  if (remaining === 0) return true;
  return Number(graphqlRateLimit?.remaining) === 0;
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
      let reference = null;
      try {
        reference = parseRepoReference(await gh(["repo", "set-default", "--view"]));
      } catch {
        reference = null;
      }
      if (reference === null) {
        let view = null;
        try {
          view = JSON.parse(await gh(["repo", "view", "--json", "nameWithOwner,url"]));
        } catch {
          view = null;
        }
        reference = parseRepoReference(view?.url ?? view?.nameWithOwner ?? null);
      }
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
      const text = await fs.readFile(path.join(stateDir, USAGE_FILE), "utf8").catch(() => "");
      const lines = text.split("\n").filter((value) => value !== "");
      lines.push(JSON.stringify(line));
      await writeTextFileAtomic(path.join(stateDir, USAGE_FILE), `${lines.slice(-USAGE_MAX_LINES).join("\n")}\n`);
    });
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

  async function establishResponseCooldown({ status, headers, graphqlRateLimit, now: timestamp }) {
    const until = rateLimitUntil({ headers, graphqlRateLimit, now });
    if (until !== null) {
      const marker = { until, level: 0, reason: sanitizeGitHubText(`GitHub HTTP ${status} rate limit`) };
      await writeCooldownMarker(marker, stateDir);
      throw cooldownError(marker);
    }
    throw await establishCooldown(new Error(`GitHub HTTP ${status} rate limit`), {
      gh,
      stateDir,
      now: () => timestamp,
      skipRateLimitProbe: true,
    });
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
    if (isRateLimitResponse({ status, headers: response.headers })) {
      await establishResponseCooldown({ status, headers: response.headers, graphqlRateLimit: null, now });
    }
    if ((status < 200 || status >= 300) && status !== 304) {
      throw githubError("github_http", `GitHub 请求失败：HTTP ${status} ${path}`);
    }
    const body = status === 304 ? null : await responseJson(response, { status });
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
    if (isRateLimitResponse({ status, headers: response.headers, graphqlRateLimit })) {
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
