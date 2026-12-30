#!/usr/bin/env node

import fs from "node:fs/promises";
import { readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createTracker,
  hasGithubRemote,
  normalizeTrackerKind,
  readTrackerSetting,
  trackerDisplayName,
  trackerMenu,
  trackerMenuLines,
} from "./tracker.mjs";
import { githubCooldownMessage, readGithubCooldown } from "./tracker-github.mjs";
import { readGithubBudget, throttledInterval } from "./github-api.mjs";
import { runPluginCommand, runUpgradeCommand, runVersionCommand, versionOverview } from "./upgrade.mjs";
import {
  ensureFlowTempDir,
  flowStateDir,
  flowTempRootExists,
  removeFlowTempDir,
} from "./state.mjs";

export { flowStateDir };

// Pure core: no I/O. Inputs and outputs are strings or JSON-like values.

export const ROUTE_STAGES = ["coordinator", "design", "implement", "review", "diagnose"];
export const SUPPORTED_AGENTS = ["claude", "codex", "pi", "dsh"];
const AGENT_ROUTE_ADVICE = {
  kimi: "Kimi 模型请用 pi 接，例如 pi / moonshotai/<模型>（或 kimi-coding/<模型>）",
  "minimax-code": "MiniMax 请用 pi 接：pi / minimax/<模型>",
  "qwen-code": "Qwen 请用 pi 接：pi / qwen-token-plan/<模型>",
};
export function unsupportedAgentAdvice(agent) {
  return AGENT_ROUTE_ADVICE[agent] ??
    "flow 只支持 claude、codex、pi、dsh；其他厂商的模型请用 pi 接（模型写成 provider/id），见 ADR 0019";
}
const ROUTE_PRESETS = {
  claude: {
    coordinator: { agent: "claude", model: "sonnet", effort: "low" },
    design: { agent: "claude", model: "opus", effort: "high" },
    implement: { agent: "claude", model: "opus", effort: "high" },
    review: { agent: "claude", model: "opus", effort: "high" },
    diagnose: { agent: "claude", model: "opus", effort: "high" },
  },
  codex: {
    coordinator: { agent: "codex", model: null, effort: "low" },
    design: { agent: "codex", model: null, effort: "high" },
    implement: { agent: "codex", model: null, effort: "high" },
    review: { agent: "codex", model: null, effort: "high" },
    diagnose: { agent: "codex", model: null, effort: "high" },
  },
  mixed: {
    coordinator: { agent: "codex", model: null, effort: "low" },
    design: { agent: "claude", model: "opus", effort: "high" },
    implement: { agent: "codex", model: null, effort: "high" },
    review: { agent: "claude", model: "opus", effort: "high" },
    diagnose: { agent: "claude", model: "opus", effort: "high" },
  },
};
export const MATTPCCOCK_SKILLS = [
  "grill-with-docs",
  "grilling",
  "domain-modeling",
  "to-spec",
  "to-tickets",
  "diagnosing-bugs",
  "implement",
  "tdd",
  "code-review",
  "pr",
];
const INTERVALS = { report_interval: "reportInterval", watch_interval: "watchInterval" };
const MAX_WORKERS_KEY = "max_workers";
const MAX_WORKERS_RE = /^[1-9]\d*$/;
const ROUTE_KEYS = new Set([...ROUTE_STAGES, ...Object.keys(INTERVALS), MAX_WORKERS_KEY]);
const DURATION_RE = /^([1-9][0-9]*)([smh])$/;
function routeEntries(text) {
  if (typeof text !== "string") throw new TypeError("parseRoutes expects route table text");
  const entries = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\r$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator === -1) throw new Error(`invalid route line ${index + 1}: ${line}`);
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (!key || !value) throw new Error(`invalid route line ${index + 1}: ${line}`);
    if (!ROUTE_KEYS.has(key)) throw new Error(`unknown route key on line ${index + 1}: ${key}`);
    entries.push({ index, key, value });
  }
  return entries;
}
export function parseRoutes(text, { complete = true } = {}) {
  const parsed = { routes: {}, reportInterval: null, watchInterval: null, maxWorkers: null };
  for (const { index, key, value } of routeEntries(text)) {
    const line = index + 1;
    if (key === MAX_WORKERS_KEY) {
      if (parsed.maxWorkers !== null) throw new Error(`duplicate ${key} on line ${line}`);
      if (!MAX_WORKERS_RE.test(value))
        throw new Error(`invalid ${key} on line ${line}: ${value} (expected a positive integer)`);
      parsed.maxWorkers = Number(value);
      continue;
    }
    if (INTERVALS[key]) {
      const field = INTERVALS[key];
      if (parsed[field] !== null) throw new Error(`duplicate ${key} on line ${line}`);
      if (!DURATION_RE.test(value))
        throw new Error(`invalid ${key} on line ${line}: ${value} (expected <positive-number>s, m, or h)`);
      parsed[field] = value;
      continue;
    }
    // 新格式用 " / " 切分，模型 id 里可以再含 "/"（pi 的 provider/id）；
    // 不含 " / " 的旧写法回退按 "/" 切分，保证旧 Route table 原样可用。
    const parts = (value.includes(" / ") ? value.split(" / ") : value.split("/")).map((part) => part.trim());
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !part))
      throw new Error(`invalid route value on line ${line}: ${value}`);
    const [agent, model, effort] = parts;
    if (key in parsed.routes) throw new Error(`duplicate route on line ${line}: ${key}`);
    parsed.routes[key] = effort === undefined ? { agent, model } : { agent, model, effort };
  }
  if (complete) {
    const missing = ROUTE_STAGES.filter((stage) => !(stage in parsed.routes));
    if (missing.length > 0) throw new Error(`missing route: ${missing.join(", ")}`);
    if (parsed.reportInterval === null) throw new Error("missing route: report_interval");
  }
  parsed.watchInterval ??= "60s";
  return parsed;
}
export function isReportInterval(value) {
  return typeof value === "string" && DURATION_RE.test(value);
}
function replaceRouteLine(text, key, replacement) {
  const lines = text.split("\n");
  const entry = routeEntries(text).find(({ key: lineKey }) => lineKey === key);
  if (entry) {
    lines[entry.index] = replacement;
    return lines.join("\n");
  }
  if (text.endsWith("\n")) lines.pop();
  if (lines.length === 1 && lines[0] === "") lines.pop();
  return `${lines.join("\n")}\n${replacement}\n`;
}
const routeParts = (route) => [route?.agent, route?.model, route?.effort].filter((part) => part !== undefined);
export function formatRoute(route) {
  return routeParts(route).join(" / ");
}
function formatRoutesText(preset, routes) {
  return [
    `# Route preset: ${preset}`,
    ...ROUTE_STAGES.map((stage) => `${stage} = ${formatRoute(routes[stage])}`),
    "report_interval = 30m",
    "watch_interval = 60s",
    "",
  ].join("\n");
}
function parseRoutesInitArgs(args) {
  const [preset, ...flags] = args;
  if (!Object.hasOwn(ROUTE_PRESETS, preset)) {
    throw new Error("usage: routes init <claude|codex|mixed> [--codex-model <id>] [--force]");
  }
  const options = { force: false, codexModel: undefined };
  for (let index = 0; index < flags.length; index += 1) {
    if (flags[index] === "--force") {
      options.force = true;
      continue;
    }
    if (flags[index] === "--codex-model" && flags[index + 1] !== undefined) {
      options.codexModel = flags[index + 1];
      index += 1;
      continue;
    }
    throw new Error("usage: routes init <claude|codex|mixed> [--codex-model <id>] [--force]");
  }
  return { preset, ...options };
}
export function routeWithSupportedEffort(route, catalog) {
  if (route.effort === undefined) return route;
  const agent = catalog.agents.find((entry) => entry.id === route.agent);
  const model = agent?.models.find((entry) => entry.id === route.model);
  if (model?.efforts.some((effort) => effort.value === route.effort)) return route;
  return { agent: route.agent, model: route.model };
}

function instantiateRoutePreset(preset, codexModel, catalog) {
  return Object.fromEntries(
    ROUTE_STAGES.map((stage) => {
      const route = { ...ROUTE_PRESETS[preset][stage] };
      if (route.agent === "codex") route.model = codexModel;
      return [stage, routeWithSupportedEffort(route, catalog)];
    }),
  );
}
function defaultCodexModel(catalog) {
  return catalog.agents.find((agent) => agent.id === "codex")?.models.find((model) => model.isDefault)?.id;
}
export const routeArgs = (route) => {
  const [agent, model, effort] = routeParts(route);
  return ["--agent", agent, "--model", model, ...(effort !== undefined ? ["--effort", effort] : [])];
};

export function setRoutesText(text, key, value) {
  parseRoutes(text, { complete: false });
  if (key === MAX_WORKERS_KEY) {
    if (typeof value !== "string" || !MAX_WORKERS_RE.test(value))
      throw new Error(`invalid ${key}: ${value} (expected a positive integer)`);
    return replaceRouteLine(text, key, `${key} = ${value}`);
  }
  if (INTERVALS[key]) {
    if (!isReportInterval(value)) throw new Error(`invalid ${key}: ${value} (expected <positive-number>s, m, or h)`);
    return replaceRouteLine(text, key, `${key} = ${value}`);
  }
  if (!ROUTE_STAGES.includes(key)) throw new Error(`unknown route key: ${key}`);
  if (value === null || typeof value !== "object") throw new TypeError("setRoutesText expects a route object");
  const parts = [value.agent, value.model];
  if (value.effort !== undefined) parts.push(value.effort);
  if (parts.some((part) => typeof part !== "string" || !part)) throw new Error(`invalid route for ${key}`);
  return replaceRouteLine(text, key, `${key} = ${formatRoute(value)}`);
}

export function normalizeCatalog(installed, modelResults) {
  const modelsByAgent = new Map(modelResults.map((result) => [result.agent, result.models ?? []]));
  return {
    agents: installed.agents
      .map((agent) => ({
        id: agent.id,
        name: agent.name ?? agent.id,
        models: (modelsByAgent.get(agent.id) ?? []).map(normalizeModel),
      }))
      .filter((agent) => agent.models.length > 0),
  };
}

const normalizeModel = (model) => ({
  id: model.id,
  label: model.label ?? model.id,
  isDefault: model.isDefault === true,
  efforts: (model.efforts ?? []).map(({ value, label }) => ({ value, label: label ?? value })),
  defaultEffort: model.defaultEffort ?? null,
});

function routeCatalogAgent(route, catalog) {
  if (!SUPPORTED_AGENTS.includes(route.agent))
    throw new Error(`agent "${route.agent}" is not supported: ${unsupportedAgentAdvice(route.agent)}`);
  const agent = catalog.agents.find((entry) => entry.id === route.agent);
  if (agent === undefined) {
    const hint = route.agent === "pi" ? "；pi 需要 PATH 上是真 Pi（@earendil-works/pi-coding-agent），运行 doctor 查看" : "";
    throw new Error(`agent "${route.agent}" is not installed or its model catalog is unavailable${hint}`);
  }
  return agent;
}

function availableRouteModels(agent) {
  const models = agent.models.slice(0, 10).map((model) =>
    model.label === model.id ? model.id : `${model.id}（${model.label}）`
  );
  if (agent.models.length > 10) models.push(`等 ${agent.models.length} 个`);
  return models.join("、");
}

function missingRouteModelError(route, agent) {
  return `agent "${route.agent}" does not have model "${route.model}" (available: ${availableRouteModels(agent)})`;
}

function equalsIgnoreCase(left, right) {
  return String(left).toLowerCase() === String(right).toLowerCase();
}

function jsonIdArrayLastElement(id) {
  try {
    const value = JSON.parse(String(id));
    if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string")) return null;
    return value.at(-1);
  } catch {
    return null;
  }
}

export function resolveRouteModel(route, catalog) {
  const agent = routeCatalogAgent(route, catalog);
  const exact = agent.models.find((model) => model.id === route.model);
  if (exact !== undefined) return exact.id;
  const candidates = agent.models.filter((model) =>
    equalsIgnoreCase(model.label, route.model) ||
    equalsIgnoreCase(jsonIdArrayLastElement(model.id), route.model)
  );
  if (candidates.length === 1) return candidates[0].id;
  if (candidates.length > 1) {
    const ids = candidates.map((model) => model.id).join("、");
    throw new Error(`agent "${route.agent}" model "${route.model}" matches multiple catalog models: ${ids}`);
  }
  throw new Error(missingRouteModelError(route, agent));
}

export function validateRoute(route, catalog) {
  const agent = routeCatalogAgent(route, catalog);
  const model = agent.models.find((entry) => entry.id === route.model);
  if (model === undefined) throw new Error(missingRouteModelError(route, agent));
  if (route.effort === undefined) return;
  const efforts = model.efforts.map((entry) => entry.value);
  if (!efforts.includes(route.effort)) {
    throw new Error(
      `${route.agent}/${route.model} does not support effort "${route.effort}" (supported: ${efforts.join(", ")})`,
    );
  }
}

export function buildRoutesMenu(routes, catalog) {
  return {
    stages: ROUTE_STAGES.map((key) => ({
      key,
      current: { ...routes.routes[key], effort: routes.routes[key].effort ?? null },
      note:
        key === "coordinator" ? "Only affects the next Flow or the next resume" : "Takes effect on the next dispatch",
    })),
    agents: catalog.agents.filter((agent) => SUPPORTED_AGENTS.includes(agent.id)),
    reportInterval: routes.reportInterval,
    watchInterval: routes.watchInterval,
  };
}

const FLOW_KINDS = { "flow:feature": "feature", "flow:fix": "fix" };
const FLOW_STATUSES = {
  "flow:active": "active",
  "flow:ready": "ready",
  "flow:done": "done",
  "flow:stopped": "stopped",
};
export const DEFAULT_BASE_BRANCH = "main";
const BASE_BRANCH_MARKER_RE = /<!--\s*flow:base-branch=([^\s<>]+)\s*-->/;
export const FLOW_LABELS = [
  ...Object.keys(FLOW_KINDS),
  ...Object.keys(FLOW_STATUSES),
  "flow:skipped",
  "stage:design",
  "stage:diagnose",
  "stage:implement",
  "stage:review",
  "stage:pr",
];

export const WAIT_LIMIT_MS = 1_440_000;
export const HUMAN_TICKET_POLL_MS = 60_000;
const CI_WAIT_LIMIT_MS = 60 * 60_000;
const CI_POLL_MS = 60_000;
export const TRANSIENT_ORCA_RE = /previous worker still exiting/;
const MAX_TRANSIENT_QUEUE_FAILURES = 3;
export const DIAGNOSIS_MARKER = "<!-- flow:diagnosis -->";
const DIAGNOSIS_MARKER_RE = /<!--\s*flow\s*:\s*diagnosis\s*-->/i;
const DESIGN_DONE_MARKER_RE = /<!--\s*flow\s*:\s*design-done\s*-->/i;
const CHANGE_REQUEST_MARKER = "<!-- flow:change-request -->";
const DESIGN_SESSION_RE =
  /<!--\s*flow:design-session handle=(term_[^ ]+) reason=(initial|resume|change_request)\s*-->/g;
const REVIEW_MARKER_RE =
  /<!--\s*flow\s*:\s*review\s+round\s*=\s*(\d+)\s+findings\s*=\s*(\d+)\s+tradeoff\s*=\s*(yes|no)\s*-->/i;
const FIX_ROUND_RE = /\breview-fix\s+round\s*=\s*(\d+)/gi;
const REVIEW_SUMMARY_RE = /^- \[(重要|次要)\](?:\[(回归|未修好)\])? .+（修复：(小|中|大)）$/;
const TRADEOFF_BLOCK_RE =
  /<!--\s*flow\s*:\s*tradeoff\s*-->([\s\S]*?)<!--\s*\/\s*flow\s*:\s*tradeoff\s*-->/i;
const GATE_MARKER_RE = /<!-- flow:gate round=(\d+) choice=(pr|fix|stop|rereview|t\d+) -->/g;
const RETRY_INTENT_RE = new RegExp(
  "^<!--\\s*flow:gate-retry run=(\\S+) stage=(\\w+)" +
    "(?: ticket=(\\d+))?(?: round=(\\d+))?(?: findings=(\\d+))?(?: rebase=(true))?(?: cifix=(true))?" +
    " attempt=(\\d+) choice=(retry|reroute)\\s*-->$",
);
const AWAIT_HUMAN_MARKER_RE = /^<!--\s*flow:await-human tickets=(\d+(?:,\d+)*)\s*-->$/;
const TASK_TITLE_RE = /^flow-\d+ (\w+) attempt=(\d+)(?: (ticket|round|findings)=(\d+)| (rebase|cifix))?$/;
const PROGRESS_MARKER_RE = /^<!--\s*flow:progress reported=(\d+) stages=(\S*)(?: done=(\d+))?\s*-->$/;
const PROGRESS_STAGE_RE = /^(\w+)@(\d+)@(\S+)$/;
const PROGRESS_ROUTE_KEYS = {
  design: "design",
  diagnose: "diagnose",
  implement: "implement",
  review: "review",
  pr: "implement",
};
const option = (id, label) => ({ id, label });
const hasMarkerLine = (text, pattern) =>
  String(text ?? "").split(/\r?\n/).some((line) => pattern.test(line.trim()));
export const MAX_AUTO_FIX_ROUNDS = 5;
const failureOptions = (id, label) => [
  option("retry", "再试一次"),
  option("reroute", "先改 Route 再试"),
  option(id, label),
];
export const FAILURE_OPTIONS_STAGE = failureOptions("stop", "停止 Flow");
export const STALL_MS = 15 * 60_000;
export const FATAL_QUIET_MS = 60_000;
export const QUOTA_RE = /quota|usage limit|rate limit|insufficient (?:balance|credit)|余额不足|额度/i;
const FIX_STAGES = new Set(["diagnose", "implement", "review", "pr"]);
const FEATURE_STAGES = new Set(["design", "implement", "review", "pr"]);

const TASK_STATUSES = { completed: "done", failed: "failed" };
const flowLabels = (kind) => [`flow:${kind}`, "flow:active", kind === "feature" ? "stage:design" : "stage:diagnose"];
const labelNames = (issue) =>
  (Array.isArray(issue?.labels) ? issue.labels : (issue?.labels?.nodes ?? []))
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter(Boolean);

function issueBaseBranch(issue) {
  const texts = [issue?.body, ...(issue?.comments ?? [])].map((entry) => String(entry?.body ?? entry ?? ""));
  return texts.reverse().reduce((branch, text) => branch ?? BASE_BRANCH_MARKER_RE.exec(text)?.[1] ?? null, null);
}

function baseBranchMarker(baseBranch) {
  return `<!-- flow:base-branch=${baseBranch} -->`;
}

async function rememberBase(id, branch, tracker = trackerFor()) {
  await tracker.addComment(id, baseBranchMarker(branch));
  return branch;
}

export function flowFromIssue(id, issue) {
  const names = labelNames(issue);
  const find = (table) => names.find((name) => typeof name === "string" && name in table);
  const kind = find(FLOW_KINDS);
  const status = find(FLOW_STATUSES);
  const stage = names.find((name) => typeof name === "string" && name.startsWith("stage:"));
  const baseBranch = issueBaseBranch(issue);
  return {
    id,
    kind: FLOW_KINDS[kind ?? ""] ?? null,
    status: FLOW_STATUSES[status ?? ""] ?? null,
    stage: stage ? stage.slice("stage:".length) : null,
    title: issue?.title ?? "",
    url: issue?.url ?? null,
    diagnosis: hasMarkerLine(issue?.body, DIAGNOSIS_MARKER_RE),
    ...(baseBranch ? { baseBranch } : {}),
  };
}

export function adoptPlan({ issue, kind }) {
  const names = labelNames(issue);
  const id =
    issue?.number ??
    Number(
      String(issue?.url ?? "")
        .split("/")
        .at(-1),
    );
  if (String(issue?.state ?? "").toUpperCase() !== "OPEN") return { refuse: `#${id} 已关闭，不能认领` };
  const status = ["flow:active", "flow:ready", "flow:stopped", "flow:done"].find((label) => names.includes(label));
  if (status !== undefined)
    return { refuse: `#${id} 已是 Flow（${FLOW_STATUSES[status]}），用 /flow resume ${id} 或 /flow 查看` };
  if (kind !== undefined && kind !== "feature" && kind !== "fix") return { refuse: "--kind 只能是 feature 或 fix" };
  const flowKind = ["flow:feature", "flow:fix"].find((label) => names.includes(label))?.slice("flow:".length);
  const resolved =
    kind ??
    flowKind ??
    (names.includes("bug")
      ? "fix"
      : names.includes("enhancement") || names.includes("feature")
        ? "feature"
        : undefined);
  return resolved === undefined ? { needKind: true } : { kind: resolved, labels: flowLabels(resolved) };
}

export function ticketsFromGraphql(json) {
  return (json?.data?.repository?.issue?.subIssues?.nodes ?? []).map((node) => ({
    number: node.number,
    state: String(node.state).toLowerCase() === "closed" ? "closed" : "open",
    ...(node.url ? { url: node.url } : {}),
    ...(node.title ? { title: node.title } : {}),
    skipped: (node.labels?.nodes ?? []).some((label) => label?.name === "flow:skipped"),
    human: (node.labels?.nodes ?? []).some((label) => label?.name === "ready-for-human"),
    blockedBy: (node.blockedBy?.nodes ?? []).map((entry) => entry.number),
    ...tradeoffTicketRound(node.body),
  }));
}

function tradeoffTicketRound(body) {
  const match = /^<!-- flow:tradeoff-ticket round=(\d+) -->$/.exec(String(body ?? "").split(/\r?\n/)[0] ?? "");
  return match === null ? {} : { tradeoffRound: Number(match[1]) };
}

function findTradeoffTicket(tickets, flowId, round) {
  const title = `flow-${flowId} 第 ${round} 轮取舍：`;
  return (tickets ?? []).find(
    (entry) => entry.tradeoffRound === round || String(entry.title ?? "").startsWith(title),
  );
}

export function ticketOrder(tickets) {
  const byId = new Map(tickets.map((entry) => [entry.number, entry]));
  const depths = new Map();
  const visiting = new Set();
  const depth = (id) => {
    if (depths.has(id)) return depths.get(id);
    if (visiting.has(id)) return null;
    visiting.add(id);
    let value = 0;
    for (const blocker of (byId.get(id)?.blockedBy ?? []).filter((number) => byId.has(number))) {
      const blockerDepth = depth(blocker);
      if (blockerDepth === null) return null;
      value = Math.max(value, blockerDepth + 1);
    }
    visiting.delete(id);
    depths.set(id, value);
    return value;
  };
  const rows = [...byId.keys()].map((id) => [depth(id), id]);
  if (rows.some(([value]) => value === null)) return null;
  return rows.sort((left, right) => left[0] - right[0] || left[1] - right[1]).map((row) => row[1]);
}

export function designState(comments) {
  const sessions = [];
  let sessionAt = -1;
  (comments ?? []).forEach((comment, index) => {
    const matches = [...String(comment?.body ?? "").matchAll(DESIGN_SESSION_RE)];
    if (matches.length > 0) sessionAt = index;
    sessions.push(...matches.map((match) => ({ handle: match[1], reason: match[2], live: false })));
  });
  const markerAt = (marker) =>
    (comments ?? []).reduce(
      (last, comment, index) =>
        String(comment?.body ?? "")
          .trim()
          .startsWith(marker)
          ? index
          : last,
      -1,
    );
  const doneAt = (comments ?? []).reduce(
    (last, comment, index) => (hasMarkerLine(comment?.body, DESIGN_DONE_MARKER_RE) ? index : last),
    -1,
  );
  const requestAt = markerAt(CHANGE_REQUEST_MARKER);
  return { designDone: doneAt > requestAt, changeRequested: requestAt > sessionAt, designSessions: sessions };
}

export function flowTasks(flowId, taskResult) {
  const prefix = `flow-${flowId} `;
  return (taskResult?.tasks ?? []).flatMap((task) => {
    const title = task.task_title ?? task.title ?? "";
    const match = title.startsWith(prefix) ? TASK_TITLE_RE.exec(title) : null;
    if (match === null) return [];
    const key = match[3] === "findings" ? "findingsRound" : match[3];
    return [
      {
        id: task.id,
        stage: match[1],
        attempt: Number(match[2]),
        ...(match[4] !== undefined ? { [key]: Number(match[4]) } : {}),
        ...(match[5] === "rebase" ? { rebase: true } : {}),
        ...(match[5] === "cifix" ? { ciFix: true } : {}),
        status: TASK_STATUSES[task.status] ?? "active",
        result: task.result ?? null,
      },
    ];
  });
}

export function withWorkerState(tasks, workerList, terminalList) {
  const terminals = new Map((terminalList?.terminals ?? []).map((terminal) => [terminal.handle, terminal]));
  const workers = new Map((workerList?.workers ?? []).map((worker) => [String(worker.taskId), worker]));
  return (tasks ?? []).map((task) => {
    const worker = workers.get(String(task.id));
    const terminal = worker && terminals.get(worker.terminal);
    return worker
      ? {
          ...task,
          dispatchId: worker.dispatchId ?? null,
          liveness: worker.liveness ?? null,
          lastOutputAt: terminal?.lastOutputAt,
          screen: terminal?.preview ?? "",
        }
      : task;
  });
}

async function withQuietTerminalTails(tasks, workerList, { orca = callOrca, now = Date.now() } = {}) {
  const workers = new Map((workerList?.workers ?? []).map((worker) => [String(worker.taskId), worker]));
  return Promise.all(
    (tasks ?? []).map(async (task) => {
      const handle = workers.get(String(task?.id))?.terminal;
      if (
        task?.status !== "active" ||
        typeof task?.lastOutputAt !== "number" ||
        typeof now !== "number" ||
        now - task.lastOutputAt < FATAL_QUIET_MS ||
        handle === undefined ||
        handle === null ||
        handle === ""
      ) {
        return task;
      }
      try {
        const result = await orca("terminal", ["read", "--terminal", String(handle), "--json"]);
        const tail = result?.terminal?.tail;
        if (!Array.isArray(tail)) return task;
        return { ...task, tail: tail.map((line) => String(line)).join("\n") };
      } catch {
        return task;
      }
    }),
  );
}

function stalledReason(task, now) {
  const fatalReason = fatalProviderReason(task, now);
  if (fatalReason !== null) return fatalReason;
  if (task?.liveness === "exited") return "Worker 进程已退出但任务仍是 active";
  if (typeof task?.lastOutputAt === "number" && typeof now === "number" && now - task.lastOutputAt >= STALL_MS)
    return `Worker 已 ${Math.floor((now - task.lastOutputAt) / 60_000)} 分钟无输出`;
  return null;
}

function fatalProviderMatch(text) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => stripAnsi(line))
    .filter((line) => line.trim() !== "")
    .slice(-14);
  for (let index = 0; index < lines.length; index += 1) {
    const next = index + 1 < lines.length ? lines[index] + lines[index + 1] : null;
    for (const line of [lines[index], next]) {
      if (line === null) continue;
      const authCode = /\b(40[13])\b/i.exec(line);
      if (authCode !== null) {
        const phrase = ["invalid api key", "invalid_api_key", "incorrect api key", "authentication_error"]
          .find((candidate) => line.toLowerCase().includes(candidate));
        if (phrase !== undefined) {
          return `Worker 遇到厂商认证错误（${authCode[1]} ${normalizeProviderErrorPhrase(phrase)}），请检查该 Route 的 key`;
        }
      }
      const balancePhrase = ["insufficient balance", "insufficient_balance", "insufficient_quota", "余额不足"]
        .find((candidate) => line.toLowerCase().includes(candidate));
      if (balancePhrase !== undefined) {
        const detail = balancePhrase;
        return `Worker 遇到厂商余额错误（${detail}），请检查该 Route 的账户余额`;
      }
    }
  }
  return null;
}

function fatalProviderReason(task, now) {
  if (typeof task?.lastOutputAt !== "number" || typeof now !== "number") return null;
  if (now - task.lastOutputAt < FATAL_QUIET_MS) return null;
  return fatalProviderMatch(task?.tail || task?.screen);
}

function stripAnsi(text) {
  return String(text ?? "").replace(/\u001B\[[0-9;?]*[A-Za-z]/g, "");
}

function normalizeProviderErrorPhrase(phrase) {
  return phrase.replaceAll("_", " ");
}

export function skipCascade(tickets, ticket) {
  const children = new Map();
  for (const entry of tickets ?? []) {
    for (const blocker of entry.blockedBy ?? [])
      children.set(blocker, [...(children.get(blocker) ?? []), entry.number]);
  }
  const open = new Set((tickets ?? []).filter((entry) => entry.state === "open").map((entry) => entry.number));
  const seen = new Set([ticket]);
  for (const id of seen) {
    for (const child of children.get(id) ?? []) if (open.has(child) && !seen.has(child)) seen.add(child);
  }
  return [...seen].sort((left, right) => left - right);
}

function blockedByHumans(tickets, humans) {
  const liveTickets = (tickets ?? []).filter((entry) => entry.state === "open" && !entry.skipped);
  const blocked = new Set(
    (humans ?? []).flatMap(({ number }) => skipCascade(liveTickets, number).filter((child) => child !== number)),
  );
  return [...blocked].sort((left, right) => left - right);
}

function readyTickets(tickets) {
  const byId = new Map((tickets ?? []).map((entry) => [entry.number, entry]));
  return (tickets ?? []).filter(
    (entry) =>
      entry.state === "open" &&
      !entry.skipped &&
      (entry.blockedBy ?? []).every((number) => {
        const blocker = byId.get(number);
        return blocker === undefined || blocker.state === "closed" || blocker.skipped;
      }),
  );
}

export function candidateRunIds(flowId, runList) {
  return (runList?.runs ?? [])
    .filter((run) => String(run?.objective ?? "").startsWith(`flow-${flowId}: `))
    .map((run) => run.id)
    .filter(Boolean);
}

export function liveCoordinatorHandles(runShows, terminalList) {
  const handles = new Set((runShows ?? []).map((show) => show?.run?.coordinator_handle).filter(Boolean));
  return [...liveHandles(terminalList)].filter((handle) => handles.has(handle));
}

const liveHandles = (terminals) =>
  new Set(
    (terminals?.terminals ?? []).filter((terminal) => terminal.verdict === "live").map((terminal) => terminal.handle),
  );

export function workersToStop(workerList, worktree) {
  return (workerList?.workers ?? []).filter(
    (worker) =>
      worktree !== null &&
      worker?.dispatchId &&
      worker.liveness !== "exited" &&
      String(worker.workspace ?? "").endsWith(`::${worktree}`),
  );
}

export function resumePlan({
  flow,
  pr,
  coordinatorHandles,
  worktree,
  branch,
  baseBranch = DEFAULT_BASE_BRANCH,
  supportsPullRequests,
}) {
  if (flow?.kind === null) return { refuse: `Flow #${flow.id} 不是 Flow issue` };
  if (flow?.status === "done") return { refuse: `Flow #${flow.id} 已完成，不能恢复` };
  if (flow?.status === "ready") {
    const { state, mergeable } = prPrecheck(pr);
    if (state === "OPEN" && mergeable === "UNKNOWN") return { refuse: `Flow #${flow.id} PR 合并状态检查中，稍后再试` };
    if (state !== "CLOSED" && !(state === "OPEN" && mergeable === "CONFLICTING")) {
      return {
        refuse:
          pr === null
            ? `Flow #${flow.id} 未找到 PR，不能恢复`
            : pr.local === true
              ? `Flow #${flow.id} 已可合并/已合并，不需要恢复；下一步：/flow merge ${flow.id}`
              : `Flow #${flow.id} PR 待合并/已合并，不需要恢复：${pr.url ?? "PR URL 未找到"}`,
      };
    }
  }
  if (flow?.status !== "active" && flow?.status !== "stopped" && flow?.status !== "ready") {
    return { refuse: `Flow #${flow.id} 是 ${flow?.status ?? "未知状态"}，不能恢复` };
  }
  if ((coordinatorHandles ?? []).length > 0) {
    return {
      refuse: `Flow #${flow.id} Coordinator 仍在线（handle ${coordinatorHandles.join("、")}），不能同时起第二个`,
    };
  }
  const remove = flow.status === "stopped" ? ["flow:stopped"] : flow.status === "ready" ? ["flow:ready"] : [];
  const add = ["flow:active"];
  // stage:pr 上再次冲突时不能再删 stage:pr：文件 Tracker 先合并 add 再按 remove 过滤，会把它删掉。
  if (!supportsPullRequests && flow.status === "ready" && flow.stage !== null && flow.stage !== "pr") {
    add.push("stage:pr");
    remove.push(`stage:${flow.stage}`);
  }
  const plan = { labels: { add, remove }, worktree: "main" };
  plan.worktree =
    worktree !== null && worktree !== undefined ? "keep" : ({ local: "branch", remote: "remote" }[branch] ?? "main");
  if (plan.worktree === "main")
    plan.warning = `flow-${flow.id} 分支已不存在，从 ${baseBranch} 重建；之前的提交不在新分支上`;
  return plan;
}

export function flowState(flow, info = {}) {
  const state = (text, status, action = {}) => ({
    status,
    description: text.replace(/^#\d+ /, ""),
    steps: [{ text, ...action }],
  });
  const switchState = (text, status, handle) =>
    state(`${text}（/flow switch ${handle}）`, status, { command: `/flow switch ${handle}` });
  const resumeState = (text, status) =>
    state(`${text} → /flow resume ${flow.id}`, status, { command: `/flow resume ${flow.id}` });
  if (flow.status === "active") {
    if (flow.stage === "design" && info.designSessionHandle)
      return switchState(`#${flow.id} 讨论中 → 到 Design session 标签页参与`, "design", info.designSessionHandle);
    if (!info.coordinatorOnline) return resumeState(`#${flow.id} 已中断`, "active");
    if (info.pendingGate)
      return switchState(
        `#${flow.id} 待决 Gate：${summarizeQuestion(info.pendingGate.question)} → 到 Coordinator 标签页回答`,
        "pending_gate",
        info.coordinatorHandle,
      );
    const humans = (info.humanTickets ?? []).filter((ticket) => String(ticket.state).toLowerCase() !== "closed");
    const humanSteps = humans.map((ticket) => {
      const reason = humanReason(ticket);
      const deps = logNumbers(reason ?? "", /#(\d+)/g).filter((id) => info.flowStates?.has(id) && id !== flow.id);
      const order = deps.map((id) => dependencyHint(id, info.flowStates.get(id))).filter(Boolean);
      return {
        text:
          `#${flow.id} 等人工票 #${ticket.number}${reason ? `：${reason}` : "，做完关票即可"}` +
          `${order.length > 0 ? ` → ${order.join("、")}` : ""} → ${ticket.url ?? `#${ticket.number}`}`,
        ...(order.length > 0 ? { hint: order.join("、") } : {}),
        ...(ticket.url ? { link: ticket.url } : {}),
      };
    });
    if (humanSteps.length > 0)
      return { status: "human_ticket", steps: humanSteps, description: humanSteps[0].text.replace(/^#\d+ /, "") };
    return { status: "active", description: "Coordinator 在线", steps: [] };
  }
  if (flow.status === "stopped") return resumeState(`#${flow.id} 已停止`, "stopped");
  if (flow.status !== "ready") return { status: "unknown", description: "未知状态", steps: [] };
  const pr = info.pr ?? null,
    { state: prState, mergeable, draft, ci } = prPrecheck(pr);
  if (prState === "OPEN") {
    if (draft) return state(`#${flow.id} PR 是 draft → 先标记 ready：${pr.url}`, "pr_draft", { link: pr.url });
    if (mergeable === "CONFLICTING") {
      const prPrefix = pr?.local === true ? "" : " PR";
      return state(
        `#${flow.id}${prPrefix} 与 ${flow.baseBranch ?? DEFAULT_BASE_BRANCH} 冲突 → /flow resume ${flow.id}`,
        "pr_conflict",
        { command: `/flow resume ${flow.id}` },
      );
    }
    if (mergeable !== "MERGEABLE") return state(`#${flow.id} PR 合并状态检查中，稍后再看`, "pr_mergeable_unknown");
    if (ci.status === "failed")
      return state(
        `#${flow.id} PR CI 失败：${ciFailureSummary(pr)} → /flow resume ${flow.id}`,
        "pr_ci_failed",
        { command: `/flow resume ${flow.id}` },
      );
    if (ci.status !== "green")
      return state(
        `#${flow.id} PR CI 进行中 → ${ci.url}`,
        "pr_ci_running",
        { link: ci.url },
      );
    return state(`#${flow.id} 已完成 · 只差合并 → /flow merge ${flow.id}`, "pr_open", {
      command: `/flow merge ${flow.id}`,
    });
  }
  if (prState === "MERGED") {
    if (info.cleanup?.ok)
      return state(`#${flow.id} 已合并，已清理（flow:done，issue 已关闭）`, "merged");
    const detail = info.cleanup?.error ? `，清理失败：${info.cleanup.error}` : "，未清理";
    return state(`#${flow.id} 已合并${detail} → /flow`, info.cleanup?.error ? "cleanup_failed" : "merged", {
      command: "/flow",
    });
  }
  if (prState === "CLOSED" || pr === null)
    return resumeState(
      `#${flow.id} ${prState === "CLOSED" ? "PR 已关闭未合并" : "未找到 PR"}`,
      prState === "CLOSED" ? "pr_closed" : "no_pr",
    );
}

export function flowStatusLine(flow, info = {}) {
  const tickets = ticketProgress(info);
  return (
    `#${flow.id}  ${flow.kind ?? "?"}  ${flow.title}  stage:${flow.stage ?? "?"}  ` +
    `票 ${tickets}  ${flowState(flow, info).description}`
  );
}
const ticketProgress = (info) =>
  Number(info.tickets?.total ?? 0) > 0 ? `${Number(info.tickets?.completed ?? 0)}/${Number(info.tickets.total)}` : "-";
const activeText = (flow, info) => info.coordinatorOnline ? `stage:${flow.stage ?? "?"}` : "已中断";
const dependencyHint = (id, state) => state?.status === "pr_open" ? `先 /flow merge ${id}` :
  ["done", "merged", "cleanup_failed"].includes(state?.status)
      ? ""
      : `等 #${id} 完成（当前 ${state?.description ?? "状态未知"}）`;
const humanReason = (ticket) => String(ticket?.title ?? "").trim().replace(/^人工[：:]\s*/, "") || null;
const prMergeState = (pr) => String(pr?.mergeable ?? "").toUpperCase() || "UNKNOWN";
function prPrecheck(pr) {
  return {
    state: String(pr?.state ?? "").toUpperCase(),
    mergeable: prMergeState(pr),
    draft: pr?.isDraft === true,
    ci: ciState(pr),
  };
}
const CI_FAILURE_CONCLUSIONS = [
  "FAILURE", "ERROR", "ACTION_REQUIRED", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "STALE",
];
const CI_FAILURE_STATES = ["FAILURE", "ERROR"];
const checkFailed = (check) => {
  const conclusion = String(check?.conclusion ?? "").toUpperCase();
  const state = String(check?.state ?? "").toUpperCase();
  return CI_FAILURE_CONCLUSIONS.includes(conclusion) || CI_FAILURE_STATES.includes(state);
};
const checkRunning = (check) => {
  const conclusion = String(check?.conclusion ?? "").toUpperCase();
  const state = String(check?.state ?? "").toUpperCase();
  return !CI_FAILURE_CONCLUSIONS.includes(conclusion) &&
    !CI_FAILURE_STATES.includes(state) &&
    !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion) &&
    state !== "SUCCESS";
};

export function failedChecks(pr) {
  return (pr?.statusCheckRollup ?? []).filter(checkFailed).map((check) => {
    const url = check?.detailsUrl ?? check?.targetUrl ?? null;
    const runId = /\/actions\/runs\/(\d+)/.exec(String(url ?? ""))?.[1] ?? null;
    const name = check?.name ?? check?.context ?? "未命名 check";
    return { name, url, runId };
  });
}

export function ciFailureSummary(pr) {
  const names = failedChecks(pr).map(({ name }) => name);
  return names.length > 2 ? `${names.slice(0, 2).join("、")} 等 ${names.length} 项` : names.join("、");
}

export function ciState(pr) {
  let running = null;
  for (const check of pr?.statusCheckRollup ?? []) {
    const url = check?.detailsUrl ?? check?.targetUrl ?? pr?.url;
    if (checkFailed(check)) return { status: "failed", url };
    if (running === null && checkRunning(check)) running = { status: "running", url };
  }
  return running ?? { status: "green" };
}

function ciWaitAction(pr, now) {
  const startedAt = (pr?.statusCheckRollup ?? [])
    .filter(checkRunning)
    .map((check) => {
      const value = check?.startedAt;
      if (value instanceof Date) return value.getTime();
      if (typeof value === "number") return value;
      return Date.parse(String(value ?? ""));
    })
    // gh 把缺失时间输出成 Go 零值（0001-01-01…）；≤0 视为缺失，不触发超时。
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((left, right) => left - right)[0] ?? null;
  if (startedAt !== null && now - startedAt > CI_WAIT_LIMIT_MS) return { type: "finish" };
  return { type: "wait", reason: "ci", waitMs: CI_POLL_MS };
}

export async function switchTerminal(handle, { orca = callOrca } = {}) {
  if (typeof handle !== "string" || handle === "") throw new Error("usage: flowctl switch <handle>");
  await orca("terminal", ["switch", "--terminal", handle, "--json"]);
  return `已切换到标签页 ${handle}`;
}

const WATCH_TITLE = "Flow Watch";
// 当前仓库（进程 cwd 所在仓库）的主克隆，和 userRepositoryMainCheckout 取的是同一份第一项。
// 区别：取不到时不返回 null，而是回退 flowctl 安装目录 REPO_ROOT，且不识别 bare 主仓。
async function mainCheckout(git = callGit) {
  return (await worktreeEntries(git))[0]?.[0] ?? REPO_ROOT;
}
const watchTerminals = (terminalList) =>
  (terminalList?.terminals ?? []).filter((terminal) => terminal?.title === WATCH_TITLE);
async function watchState({ orca = callOrca, git = callGit } = {}) {
  const worktree = await mainCheckout(git);
  return {
    worktree,
    terminals: watchTerminals(await orca("terminal", ["list", "--worktree", `path:${worktree}`, "--json"])),
  };
}

export async function startWatch({ orca = callOrca, git = callGit } = {}) {
  const { worktree, terminals } = await watchState({ orca, git });
  const existing = terminals.find((terminal) => terminal.verdict === "live");
  if (existing) {
    await switchTerminal(existing.handle, { orca });
    return ["已有 Watch 标签页", `已切换到标签页 ${existing.handle}`];
  }
  await orca("terminal", [
    "create",
    "--worktree",
    `path:${worktree}`,
    "--title",
    WATCH_TITLE,
    "--command",
    `exec node ${JSON.stringify(path.join(SKILL_DIR, "flowctl.mjs"))} watch`,
    "--keep-open",
    "--json",
  ]);
  return ["已开启 Watch 标签页"];
}

export async function stopWatch({ orca = callOrca, git = callGit } = {}) {
  const { terminals } = await watchState({ orca, git });
  if (terminals.length === 0) return ["没有 Watch 标签页"];
  const lines = [];
  for (const terminal of terminals) {
    await orca("terminal", ["close", "--terminal", terminal.handle, "--tab", "--json"]);
    lines.push(`已关闭 Watch 标签页 ${terminal.handle}`);
  }
  return lines;
}

export function unclaimedIssues(issues, { limit = 10 } = {}) {
  const rows = (issues ?? [])
    .filter((entry) => !entry.parent && !labelNames(entry).some((name) => name.startsWith("flow:")))
    .sort((left, right) => left.number - right.number);
  return {
    items: rows.slice(0, limit).map((entry) => ({
      number: entry.number,
      text: `#${entry.number} ${entry.title}${triageLabel(entry)} → /flow #${entry.number}`,
      command: `/flow #${entry.number}`,
    })),
    more: Math.max(0, rows.length - limit),
  };
}

const triageLabel = (entry) =>
  labelNames(entry).includes("needs-triage") ? "（待分诊）" : "";

export function parseDependencies(texts) {
  const numbers = [];
  for (const text of texts ?? []) {
    for (const line of String(text ?? "").split(/\r?\n/)) {
      const body = /^依赖[：:]\s*(.*)$/.exec(line.trim())?.[1] ?? "";
      const sequence = /^(?:#\d+(?:[\s,，、]+#\d+)*)/.exec(body);
      if (sequence === null) continue;
      numbers.push(...[...sequence[0].matchAll(/#(\d+)/g)].map((match) => Number(match[1])));
    }
  }
  return [...new Set(numbers)].sort((left, right) => left - right);
}

const ACTION_TIERS = {
  query_failed: 0,
  pending_gate: 1,
  human_ticket: 1,
  design: 1,
  active: 2,
  pr_conflict: 2,
  pr_ci_failed: 2,
  pr_draft: 2,
  pr_closed: 2,
  no_pr: 2,
  pr_open: 3,
  merged: 4,
  cleanup_failed: 4,
  pr_ci_running: 5,
  pr_mergeable_unknown: 5,
  unknown: 5,
};

function splitActionText(text) {
  const value = String(text ?? "");
  const separator = value.lastIndexOf(" → ");
  return separator === -1 ? { label: value, action: null } : {
    label: value.slice(0, separator),
    action: value.slice(separator + 3),
  };
}

function actionModel(flow, step, status, info = {}) {
  const { label, action } = splitActionText(step.text);
  const tier = status === "active" && step.command === `/flow resume ${flow.id}` ? 2 : ACTION_TIERS[status] ?? 5;
  return {
    flowId: flow.id,
    tier,
    status,
    text: step.text,
    label,
    action,
    command: step.command ?? null,
    link: step.link ?? null,
    index: null,
    progress: `stage:${flow.stage ?? "?"} 票 ${ticketProgress(info)}`,
    active: flow.status === "active",
    hint: step.hint ?? null,
  };
}

const keepsCleanupNumber = (item) => item.status === "merged" && item.command === null && item.link === null;

function stageStartTime(flow, info) {
  const stages = (info?.progress?.stages ?? []).filter((entry) => entry.stage === flow.stage);
  const at = stages.length > 0 ? stages.at(-1).at : null;
  return Number.isFinite(at) ? at : null;
}

async function dependencyStates(numbers, tracker = trackerFor()) {
  if (numbers.length === 0) return { states: new Map(), error: null };
  try {
    return { states: await tracker.issueStates(numbers), error: null };
  } catch (error) {
    return { states: new Map(), error: String(error.message).split("\n")[0] };
  }
}


export function renderAwaitHumanComment({ tickets, blockedBy }) {
  const rows = (tickets ?? []).map((number) => {
    const blocked = (blockedBy?.[number] ?? []).map((entry) => `#${entry}`).join("、");
    return `- #${number}（${blocked ? `挡住 ${blocked}` : "不挡其他票"}）`;
  });
  return [
    `<!-- flow:await-human tickets=${(tickets ?? []).join(",")} -->`,
    "等待你完成人工票：",
    ...rows,
    "关票后约 1 分钟内自动继续，不用在 Coordinator 标签页说话。",
  ].join("\n");
}

export function parseReviewMarkers(comments) {
  return (comments ?? []).flatMap((comment) => {
    const lines = String(comment?.body ?? "").split(/\r?\n/);
    return lines.flatMap((line, index) => {
      const match = REVIEW_MARKER_RE.exec(line);
      if (match === null) return [];
      const details = [line.slice(match.index + match[0].length), ...lines.slice(index + 1)].join("\n").trim();
      const marker = {
        round: Number(match[1]),
        findings: Number(match[2]),
        tradeoff: match[3].toLowerCase() === "yes",
        url: comment?.url ?? null,
        details,
        tradeoffBlock: match[3].toLowerCase() === "yes" ? parseTradeoffBlock(details) : null,
      };
      const summaries = [];
      for (let next = index + 1; REVIEW_SUMMARY_RE.test(lines[next] ?? ""); next += 1) {
        const summary = REVIEW_SUMMARY_RE.exec(lines[next]);
        summaries.push({
          text: lines[next].slice(2),
          severity: summary[1],
          source: summary[2] ?? null,
          size: summary[3],
        });
      }
      if (summaries.length > 0 && summaries.length === marker.findings) marker.summaries = summaries;
      return [marker];
    });
  });
}

function parseTradeoffBlock(details) {
  const match = TRADEOFF_BLOCK_RE.exec(String(details ?? ""));
  if (match === null) return null;
  const lines = match[1].split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const background = /^背景\s*[:：]\s*(.+)$/.exec(lines.shift() ?? "");
  if (background === null) return null;
  const leanLine = lines.pop() ?? "";
  const lean = /^倾向\s*[:：]\s*(?:选\s*)?(\d+)\s*[,，。；;]\s*(.+)$/.exec(leanLine);
  if (lean === null) return null;
  const options = [];
  for (const line of lines) {
    const parsedOption = /^(\d+)\s*[.、．]\s*【(改代码|不改|人工)】\s*(.+?)\s*[:：]\s*(.+)$/.exec(line);
    if (parsedOption === null) return null;
    const index = Number(parsedOption[1]);
    if (index !== options.length + 1) return null;
    options.push({ index, kind: parsedOption[2], name: parsedOption[3], text: parsedOption[4] });
  }
  const leanIndex = Number(lean[1]);
  if (options.length < 2 || !options.some((entry) => entry.index === leanIndex)) return null;
  return {
    background: background[1].trim(),
    options,
    lean: { index: leanIndex, reason: lean[2].trim() },
  };
}

export function parseGateMarkers(comments) {
  return (comments ?? []).flatMap((comment) =>
    [...String(comment?.body ?? "").matchAll(GATE_MARKER_RE)].map((match) => {
      const ticketUrl = String(comment?.body ?? "").match(/^人工票：([^\r\n]+)$/m)?.[1] ?? null;
      return {
        round: Number(match[1]),
        choice: match[2],
        url: comment?.url ?? null,
        ...(ticketUrl === null ? {} : { ticketUrl }),
      };
    }),
  );
}

export function parseRetryIntents(comments) {
  return (comments ?? []).flatMap((comment) =>
    String(comment?.body ?? "")
      .split(/\r?\n/)
      .map((line) => RETRY_INTENT_RE.exec(line.trim()))
      .filter((match) => match !== null)
      .map((match) => ({
        run: match[1],
        stage: match[2],
        ...(match[3] !== undefined ? { ticket: Number(match[3]) } : {}),
        ...(match[4] !== undefined ? { round: Number(match[4]) } : {}),
        ...(match[5] !== undefined ? { findingsRound: Number(match[5]) } : {}),
        ...(match[6] !== undefined ? { rebase: true } : {}),
        ...(match[7] !== undefined ? { ciFix: true } : {}),
        attempt: Number(match[8]),
        choice: match[9],
      })),
  );
}

function retryIntentComment(runId, action, choice) {
  const fields = [
    `run=${runId}`,
    `stage=${action.stage}`,
    ...(action.ticket !== undefined ? [`ticket=${action.ticket}`] : []),
    ...(action.round !== undefined ? [`round=${action.round}`] : []),
    ...(action.findingsRound !== undefined ? [`findings=${action.findingsRound}`] : []),
    ...(action.rebase === true ? ["rebase=true"] : []),
    ...(action.ciFix === true ? ["cifix=true"] : []),
    `attempt=${action.attempt}`,
    `choice=${choice}`,
  ];
  const label = choice === "reroute" ? "先改 Route 再试" : "再试一次";
  const intent =
    `用户选择：${label}；已记录重试意图，全局排队时不重复询问，名额空出后自动派发第 ${action.attempt} 次。`;
  return `<!-- flow:gate-retry ${fields.join(" ")} -->\n${intent}`;
}

function timestamp(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = String(value ?? "");
  const parsed = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(" ", "T")}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseAwaitHumanMarkers(comments) {
  return (comments ?? []).flatMap((comment) => {
    const match = AWAIT_HUMAN_MARKER_RE.exec(
      String(comment?.body ?? "")
        .split("\n")[0]
        .trim(),
    );
    if (!match) return [];
    return [
      {
        tickets: match[1].split(",").map(Number),
        createdAt: timestamp(comment?.createdAt),
        url: comment?.url ?? null,
      },
    ];
  });
}

export function parseProgress(comments) {
  for (const comment of comments ?? []) {
    const match = PROGRESS_MARKER_RE.exec(
      String(comment?.body ?? "")
        .split("\n")[0]
        .trim(),
    );
    if (!match) continue;
    const entries = String(match[2]).split(",").filter(Boolean);
    const stages = entries
      .map((entry) => PROGRESS_STAGE_RE.exec(entry))
      .filter(Boolean)
      .map((entry) => ({ stage: entry[1], at: Number(entry[2]), route: entry[3] }));
    if (stages.length !== entries.length) continue;
    return {
      commentUrl: comment?.url ?? null,
      reportedAt: Number(match[1]),
      stages,
      done: match[3] === undefined ? null : Number(match[3]),
    };
  }
  return null;
}

const progressRouteParts = (route) =>
  typeof route === "string"
    ? String(route).replaceAll(" ", "").split("/")
    : routeParts(route).filter(Boolean);
// 进度标记里的 route 每段做 encodeURIComponent，pi 的 "provider/id" 模型才不会被
// 切坏；旧标记不含 "%"，读取端按段 decodeURIComponent 即可兼容。
const progressRoute = (route) => progressRouteParts(route).map((part) => encodeURIComponent(part)).join("/");
const progressRouteText = (route) =>
  String(route ?? "").split("/").map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  }).join("/");
function formatElapsed(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 60) return minutes === 0 ? "<1m" : `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}
const formatWaitElapsed = (ms) => {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  return minutes < 60 ? formatElapsed(ms) : `${Math.floor(minutes / 60)}h`;
};

const ticketState = (ticket, tasks) =>
  ticket.state === "closed"
    ? "已完成"
    : ticket.skipped
      ? "已放下"
      : ticket.human
        ? "待你完成"
        : (tasks ?? []).some((task) => task.status === "active" && task.ticket === ticket.number)
          ? "进行中"
          : "待做";
const taskUnit = (task) =>
  task.ticket != null
    ? `票 #${task.ticket}`
    : task.findingsRound != null
      ? `第 ${task.findingsRound} 轮修复`
      : task.round != null
        ? `第 ${task.round} 轮`
        : "整个 Flow";
const outputAge = (task, now) =>
  typeof task.lastOutputAt === "number" ? `${formatElapsed(now - task.lastOutputAt)} 前` : "无输出记录";
const summarizeQuestion = (question) => {
  const lines = String(question ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const failure = /第 \d+ 次失败(?:（([^）]+)）)?：(.+)/.exec(lines[0] ?? "");
  const evidence = lines.find((_, index) => lines[index - 1] === "flow 分支上最近的提交：") ?? null;
  const event = (failure ? [failure[1], failure[2]].filter(Boolean).join("：") : lines[0] ?? "需要你决定")
    .replace(/Worker 已结束，但 \S+ 上没有.*的提交/, lines.includes("flow 分支上没有新提交")
      ? "Worker 跑完了，但分支上没有新提交" : "Worker 跑完了，但没找到符合要求的提交");
  const fallback = failure
    ? (lines[0].includes("额度用尽") ? "等一会儿再重试" : evidence ? "再试一次，先看证据" : "再试一次")
    : null;
  const advice = lines.find((line) => line.startsWith("系统建议："))?.slice("系统建议：".length) ?? fallback;
  const clip = (value, limit) => {
    const characters = [...String(value)];
    return characters.length > limit ? `${characters.slice(0, limit).join("")}…` : String(value);
  };
  return `${clip(event, 60)}${evidence ? `；证据：${clip(evidence, 45)}` : ""}` +
    (advice === null ? "" : `；建议选：${clip(advice, 25)}`);
};

export function progressReport(snapshot, previous = null, { done = false } = {}) {
  const flow = snapshot.flow ?? {};
  const stages = (previous?.stages ?? []).map(({ stage, at, route }) => ({ stage, at, route }));
  if (flow.stage !== null && flow.stage !== undefined && (stages.length === 0 || stages.at(-1).stage !== flow.stage)) {
    stages.push({
      stage: flow.stage,
      at: snapshot.now,
      route: progressRoute(snapshot.routes?.routes?.[PROGRESS_ROUTE_KEYS[flow.stage] ?? flow.stage]),
    });
  }
  const state = { reportedAt: snapshot.now, stages, done: done ? snapshot.now : (previous?.done ?? null) };
  const rows = state.stages.map((entry, index) => ({
    ...entry,
    duration: (state.stages[index + 1]?.at ?? state.done ?? snapshot.now) - entry.at,
  }));
  const lines = [done ? `Flow #${flow.id} 完成汇总` : `Flow #${flow.id} 进度`];
  if (!done) {
    const current = state.stages.at(-1);
    const globallyQueued = snapshot.globalWorkers?.full === true
      && snapshot.worktree != null
      && readQueued(snapshot.worktree) !== null;
    if (current !== undefined)
      lines.push(
        `当前 Stage：${current.stage}，已持续 ${formatElapsed(snapshot.now - current.at)}` +
          (globallyQueued ? "（全局排队中）" : ""),
      );
    if (state.stages[0] !== undefined) lines.push(`Flow 已运行 ${formatElapsed(snapshot.now - state.stages[0].at)}`);
    const tickets = (snapshot.tickets ?? [])
      .map((ticket) => `#${ticket.number} ${ticketState(ticket, snapshot.tasks)}`)
      .join("、");
    if (flow.kind === "feature") lines.push(`票状态：${tickets || "无"}`);
    if (snapshot.pendingGate?.createdAt !== null && snapshot.pendingGate?.createdAt !== undefined) {
      const gate = snapshot.pendingGate;
      lines.push(
        `等待你：Gate——${summarizeQuestion(gate.question)}（已等 ${formatWaitElapsed(
          snapshot.now - gate.createdAt,
        )}）`,
      );
    }
    for (const human of readyTickets(snapshot.tickets ?? []).filter((entry) => entry.human)) {
      const marker = (snapshot.awaitHumans ?? []).find((entry) => entry.tickets.includes(human.number));
      if (marker?.createdAt === null || marker?.createdAt === undefined) continue;
      const blocked = blockedByHumans(snapshot.tickets ?? [], [human])
        .map((number) => `#${number}`)
        .join("、");
      lines.push(
        `等待你：完成人工票 #${human.number}（挡住 ${blocked || "无"}）（已等 ${formatWaitElapsed(snapshot.now - marker.createdAt)}）`,
      );
    }
    const active = (snapshot.tasks ?? []).filter((task) => task.status === "active");
    lines.push(active.length > 0 ? "Worker：" : "Worker：无");
    for (const task of active) {
      lines.push(
        `- Stage ${task.stage}，${taskUnit(task)}，attempt ${task.attempt ?? "?"}，最近输出 ${outputAge(task, snapshot.now)}`,
      );
    }
  }
  lines.push("Stage 记录：");
  for (const row of rows)
    lines.push(`- Stage ${row.stage}：Route ${progressRouteText(row.route)}，耗时 ${formatElapsed(row.duration)}`);
  if (done)
    lines.push(`总耗时：${formatElapsed((state.done ?? snapshot.now) - (state.stages[0]?.at ?? snapshot.now))}`);
  const stagesText = state.stages.map(({ stage, at, route }) => `${stage}@${at}@${route}`).join(",");
  const doneMarker = state.done === null ? "" : ` done=${state.done}`;
  const marker = `<!-- flow:progress reported=${state.reportedAt} stages=${stagesText}${doneMarker} -->`;
  return { state, body: `${marker}\n${lines.join("\n")}`, text: lines.join("\n") };
}

const unitDispatch = (snapshot, unit, attempt, previous) => ({
  type: "dispatch",
  ...unit.dispatch,
  attempt,
  route: snapshot.routes.routes[unit.routeKey],
  ...(attempt > 1 ? { previous } : {}),
});

function failureGateOptions(tickets, ticket) {
  if (ticket === undefined) return FAILURE_OPTIONS_STAGE;
  const cascaded = skipCascade(tickets, ticket).filter((number) => number !== ticket);
  const downstream = cascaded.map((number) => `#${number}`).join("、");
  return failureOptions(
    "skip",
    downstream ? `放下 #${ticket}（连带放下 ${downstream}），其他票继续` : `放下 #${ticket}，其他票继续`,
  );
}

function failureGate(snapshot, unit, last, reason, quota, fatal = false) {
  const ticket = unit.dispatch.ticket, pending = snapshot.pendingGate;
  const advice = fatal
    ? `修好 key 后用 /flow resume ${snapshot.flow.id} 继续`
    : quota
      ? "等一会儿再重试"
      : /^flow 分支上最近的提交：$/m.test(reason) ? "再试一次，先看证据" : "再试一次";
  const question = fatal
    ? `${unit.label} 第 ${last.attempt} 次失败（厂商错误，需人工处理）\n` +
      `Stage：${unit.dispatch.stage}\n` +
      `Route：${formatRoute(snapshot.routes.routes[unit.routeKey])}\n` +
      `原因：${reason}\n` +
      `系统建议：${advice}`
    : `${unit.label} 第 ${last.attempt} 次失败${quota ? "（额度用尽，未自动重试）" : ""}：${reason}\n系统建议：${advice}`;
  return {
    type: pending ? "await_gate" : "open_gate",
    ...(pending ? { gateId: pending.id } : {}),
    kind: "failure",
    question,
    options: failureGateOptions(snapshot.tickets, ticket),
    routeKey: unit.routeKey,
    ...(ticket !== undefined ? { ticket } : {}),
    retry: unitDispatch(snapshot, unit, Number(last.attempt) + 1, reason),
  };
}

function hasRetryIntent(snapshot, unit, attempt) {
  return (snapshot.retryIntents ?? []).some((intent) =>
    intent.run === (snapshot.run?.id ?? null) &&
    intent.stage === unit.dispatch.stage &&
    intent.attempt === attempt &&
    (intent.ticket ?? undefined) === unit.dispatch.ticket &&
    (intent.round ?? undefined) === unit.dispatch.round &&
    (intent.findingsRound ?? undefined) === unit.dispatch.findingsRound &&
    (intent.rebase ?? undefined) === unit.dispatch.rebase &&
    (intent.ciFix ?? undefined) === unit.dispatch.ciFix);
}

function settleUnit(snapshot, tasks, unit) {
  const active = tasks
    .filter((task) => task.status === "active")
    .reduce((left, right) => (Number(right.attempt) > Number(left?.attempt ?? 0) ? right : left), null);
  if (active) {
    const reason = stalledReason(active, snapshot.now);
    return reason
      ? { type: "stop_worker", taskId: active.id, dispatchId: active.dispatchId ?? null, reason }
      : { type: "wait" };
  }
  const last = tasks.reduce(
    (left, right) => (Number(right.attempt) > Number(left.attempt) ? right : left),
    tasks[0] ?? null,
  );
  if (last === null) return unitDispatch(snapshot, unit, 1);
  const success = last.status === "done" ? (unit.done?.(snapshot) ?? null) : null;
  if (success) return success;
  const reason = last.status === "failed" ? (last.result ?? `${unit.label} Worker 任务失败`) : unit.failure;
  const fatal = /^fatal-provider：/i.test(reason);
  const quota = QUOTA_RE.test(reason);
  const retryAttempt = Number(last.attempt) + 1;
  if (fatal) return failureGate(snapshot, unit, last, reason, false, true);
  if (!quota && Number(last.attempt) < 2) return unitDispatch(snapshot, unit, retryAttempt, reason);
  if (hasRetryIntent(snapshot, unit, retryAttempt)) return unitDispatch(snapshot, unit, retryAttempt, reason);
  return failureGate(snapshot, unit, last, reason, quota);
}

const staleGatePlan = (snapshot) => ({
  stale: true,
  gateId: snapshot.pendingGate.id,
  resolution: "stale",
  say: "Gate 已过时（情况已变化），已继续",
});

function gateDecision(snapshot) {
  const readyHumans = readyTickets(snapshot.tickets ?? []).filter((entry) => entry.human);
  return decideNextCore({ ...snapshot, awaitHumans: [{ tickets: readyHumans.map((entry) => entry.number) }] });
}

function reviewTrendLine(reviews, latest) {
  const counts = reviews.reduce((map, review) => {
    if (!map.has(review.round)) map.set(review.round, review.findings);
    return map;
  }, new Map());
  const trend = [...counts.entries()].sort(([left], [right]) => left - right).map(([, count]) => count);
  if (!Array.isArray(latest.summaries)) return `各轮 findings：${trend.join(" → ")}`;
  const stale = latest.summaries.filter((summary) => summary.source === "未修好").length;
  return `各轮 findings：${trend.join(" → ")}${stale === 0 ? "，旧问题均已修复" : `，有 ${stale} 条旧问题未修好`}`;
}

function reviewAdvice(reviews, latest, supportsPullRequests) {
  if (latest.tradeoff) return "需要你取舍，详见评论";
  const tagged = (review) =>
    (review?.summaries ?? []).some((summary) => summary.source === "回归" || summary.source === "未修好");
  const previous = reviews.find((review) => review.round === latest.round - 1);
  if (latest.summaries.some((summary) => summary.size === "大") || (tagged(latest) && tagged(previous)))
    return "停止（这一块需要重新设计）";
  if (latest.summaries.some((summary) => summary.severity === "重要")) return "再修一轮（还有重要问题）";
  return supportsPullRequests ? "开 PR（只剩次要问题）" : "带遗留 findings 合并（只剩次要问题）";
}

export function openPrLabel(latest, supportsPullRequests) {
  const findings = Number(latest?.findings ?? 0);
  const action = supportsPullRequests ? "开 PR" : "合并";
  if (!supportsPullRequests) return findings === 0 ? action : "带遗留 findings 合并";
  if (findings === 0) return action;
  const summaries = Array.isArray(latest?.summaries) ? latest.summaries : [];
  const minorOnly = summaries.length > 0 && summaries.every((summary) => summary.severity === "次要");
  return minorOnly ? `${action}（剩下的只是次要问题）` : `${action}（还有 ${findings} 条没修）`;
}

function tradeoffTicketPlan(flowId, round, latest, selected) {
  return {
    parent: flowId,
    title: `flow-${flowId} 第 ${round} 轮取舍：${selected.name}`,
    body: [
      `<!-- flow:tradeoff-ticket round=${round} -->`,
      `背景：${latest.tradeoffBlock.background}`,
      `要做的事：${selected.text}`,
      "做完后关掉这张票，Flow 会自动再审查一轮。发现的问题请写在这张票的评论里。",
    ].join("\n"),
    labels: ["ready-for-human"],
  };
}

export function humanTicketComment(action, ticketUrl) {
  return `<!-- flow:gate round=${action.round} choice=${action.choice} -->\n人工票：${ticketUrl}`;
}

function isTradeoffChoice(choice) {
  return /^t\d+$/.test(String(choice ?? ""));
}

function selectedTradeoffOption(review, choice) {
  const match = /^t(\d+)$/.exec(String(choice ?? ""));
  if (match === null) return null;
  return review?.tradeoffBlock?.options.find((option) => option.index === Number(match[1])) ?? null;
}

function regularReviewGateOptions(latest, supportsPullRequests) {
  return [option("pr", openPrLabel(latest, supportsPullRequests)), option("fix", "再修一轮"), option("stop", "停止")];
}

function findingsLines(latest) {
  if (Number(latest?.findings ?? 0) === 0) return [];
  if (!Array.isArray(latest?.summaries) || latest.summaries.length === 0)
    return [`这一轮还有 ${latest.findings} 条问题，详见链接`];
  return [
    `这一轮还有 ${latest.findings} 条问题：`,
    ...latest.summaries.map((summary, index) => `${index + 1}. ${summary.text}`),
  ];
}

function tradeoffGateQuestion(flowId, latest) {
  const block = latest.tradeoffBlock;
  const optionCount = block.options.length;
  const answer =
    optionCount === 2 ? "输入 1 或 2" : `输入 1~${optionCount} 中的一个编号`;
  return [
    `flow-${flowId} 等你做一个决定`,
    `发生了什么：${block.background}`,
    ...findingsLines(latest),
    "你要选一个：",
    ...block.options.map((entry) => `${entry.index}. ${entry.name}：${entry.text}`),
    `审查者倾向：选 ${block.lean.index}，${block.lean.reason}`,
    `怎么回答：在这个标签页${answer}。也可以输入「停止」，放弃这个 Flow。`,
    ...(latest.url ? [`详情：${latest.url}`] : []),
  ].join("\n");
}

function downgradeGateQuestion(flowId, latest) {
  return [
    `flow-${flowId} 等你做一个决定`,
    `审查第 ${latest.round} 轮说需要你取舍，但没写清是什么问题，详见：${latest.url ?? "（评论链接缺失）"}`,
    ...findingsLines(latest),
  ].join("\n");
}

function regularReviewGateQuestion(reviews, latest, supportsPullRequests) {
  const summaries = Array.isArray(latest.summaries);
  const fixedRounds = Math.max(
    0,
    Math.min(latest.round - 1, MAX_AUTO_FIX_ROUNDS - 1),
  );
  const lead =
    latest.findings > 0
      ? `已自动修复 ${fixedRounds} 轮，审查第 ${latest.round} 轮后仍有 ${latest.findings} 条 findings`
      : `审查第 ${latest.round} 轮需要人决定`;
  const detailLines = summaries
    ? latest.summaries.map((summary, index) => `${index + 1}. ${summary.text}`)
    : String(latest.details ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
  const detailText = detailLines.join("\n");
  const detail = detailLines.slice(0, 15).join("\n").slice(0, 1200);
  const omission =
    detailLines.length > 15 || detailText.length > 1200
      ? "\n…（完整内容见链接）"
      : "";
  const excerpt = `${detail}${omission}`;
  const lines = [latest.url && !summaries ? `${lead}：${latest.url}` : lead];
  if (summaries) {
    if (excerpt) lines.push(excerpt);
    if (latest.round >= 2) lines.push(reviewTrendLine(reviews, latest));
  } else {
    lines.push(reviewTrendLine(reviews, latest));
    if (excerpt) lines.push(latest.findings > 0 ? `最新一轮 findings：${excerpt}` : excerpt);
  }
  if (summaries) lines.push(`系统建议：${reviewAdvice(reviews, latest, supportsPullRequests)}`);
  if (latest.url && summaries) lines.push(`详情：${latest.url}`);
  return lines.join("\n");
}

function commitEvidence(snapshot) {
  const rows = (snapshot.recentCommits ?? []).slice(0, 3).map(({ sha, subject }) => {
    const chars = [...`${sha} ${subject}`];
    return chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : chars.join("");
  });
  return rows.length === 0 ? "flow 分支上没有新提交" : `flow 分支上最近的提交：\n${rows.join("\n")}`;
}

function globalWorkerWaitAction(globalWorkers) {
  return {
    type: "wait",
    reason: "global_worker_limit",
    running: globalWorkers.running ?? null,
    limit: globalWorkers.limit ?? null,
    retryAfterMs: 15_000,
  };
}

export function decideNext(snapshot) {
  const action = decideNextCore(snapshot);
  if (
    snapshot.pendingGate !== null &&
    snapshot.pendingGate !== undefined &&
    action.type !== "await_gate" &&
    gateDecision(snapshot).type !== "await_gate"
  ) {
    return { type: "resolve_gate", choice: "stale", ...staleGatePlan(snapshot) };
  }
  if (action.type === "dispatch" && snapshot.globalWorkers?.full === true) {
    return globalWorkerWaitAction(snapshot.globalWorkers);
  }
  return action;
}

function decideNextCore(snapshot) {
  const flow = snapshot.flow;
  // 旧测试的 snapshot 可能省略这个字段，所以只在状态机入口归一化一次。
  const pullRequests = snapshot.supportsPullRequests !== false;
  if (flow.status !== "active")
    return { type: "exit", reason: `Flow #${flow.id} is ${flow.status ?? "not labeled active"}` };
  const stages = flow.kind === "feature" ? FEATURE_STAGES : FIX_STAGES;
  if ((flow.kind !== "feature" && flow.kind !== "fix") || !stages.has(flow.stage)) {
    return { type: "escalate", message: `stage:${flow.stage ?? "?"} 尚未实现（见 #6/#8）` };
  }
  if (flow.kind === "feature" && flow.stage === "design") {
    if (snapshot.designDone) return { type: "set_stage", stage: "implement" };
    if (snapshot.run === null) return { type: "bind_run" };
    if (snapshot.tasks?.some((task) => task.status === "active")) return { type: "wait" };
    if (!snapshot.changeRequested && snapshot.designSessions?.some((session) => session.live)) return { type: "wait" };
    return {
      type: "launch_design",
      reason: snapshot.changeRequested ? "change_request" : snapshot.designSessions?.length > 0 ? "resume" : "initial",
      route: snapshot.routes.routes.design,
    };
  }
  if (snapshot.run === null) return { type: "bind_run" };
  if (flow.kind === "feature" && flow.stage === "implement") {
    const tickets = snapshot.tickets ?? [];
    if (tickets.length === 0) return { type: "escalate", message: `Flow #${flow.id} 没有子 issue（票），无法实现` };
    const order = ticketOrder(tickets);
    if (order === null)
      return {
        type: "escalate",
        message: `Flow #${flow.id} 的票依赖有环：${tickets.map((entry) => entry.number).join(", ")}`,
      };
    const byId = new Map(tickets.map((entry) => [entry.number, entry]));
    const settle = (ticket, tasks) =>
      settleUnit(snapshot, tasks, {
        dispatch: { stage: "implement", ticket },
        routeKey: "implement",
        label: `票 #${ticket} 实现`,
        done: () => ((snapshot.commitRefs ?? []).includes(ticket) ? { type: "close_ticket", ticket } : null),
        failure: `票 #${ticket} 的实现 Worker 已结束，但 flow-${flow.id} 上没有引用 #${ticket} 的提交` +
          `\n${commitEvidence(snapshot)}`,
      });
    const tasksFor = (ticket) =>
      (snapshot.tasks ?? []).filter((entry) => entry.stage === "implement" && entry.ticket === ticket);
    const remaining = tickets.filter((entry) => entry.state === "open" && !entry.skipped);
    if (remaining.length === 0) return { type: "set_stage", stage: "review" };
    const ready = readyTickets(tickets);
    const readyHumans = ready.filter((entry) => entry.human);
    const latest = (snapshot.awaitHumans ?? []).at(-1);
    const known = latest?.tickets ?? [];
    const changed = readyHumans.length !== known.length || readyHumans.some(({ number }) => !known.includes(number));
    if (readyHumans.length > 0 && changed) {
      return {
        type: "notify_human",
        tickets: readyHumans.map((entry) => entry.number),
        blocked: blockedByHumans(tickets, readyHumans),
      };
    }
    const active = (snapshot.tasks ?? []).find(
      (task) => task.status === "active" && task.stage === "implement" && task.ticket != null,
    );
    if (active !== undefined) return settle(active.ticket, tasksFor(active.ticket));
    const readyNumbers = new Set(ready.map((entry) => entry.number));
    const candidates = order
      .map((number) => byId.get(number))
      .filter((entry) => readyNumbers.has(entry.number) && !entry.human);
    const choice = candidates.find((entry) => tasksFor(entry.number).length > 0) ?? candidates[0];
    if (choice === undefined) {
      const humans = remaining.filter((entry) => entry.human);
      if (humans.length === 0)
        return { type: "escalate", message: `Flow #${flow.id} 没有可派的票，也没有等待的人工票` };
      const awaitingHumans = humans.filter((entry) => readyNumbers.has(entry.number));
      return {
        type: "await_human",
        tickets: awaitingHumans.map((entry) => entry.number),
        blocked: blockedByHumans(tickets, awaitingHumans),
      };
    }
    return settle(choice.number, tasksFor(choice.number));
  }
  const tasks = (snapshot.tasks ?? []).filter((task) => task.stage === flow.stage);

  if (flow.stage === "diagnose") {
    if (flow.diagnosis) return { type: "set_stage", stage: "implement" };
    return settleUnit(snapshot, tasks, {
      dispatch: { stage: "diagnose" },
      routeKey: "diagnose",
      label: "诊断",
      done: () => (flow.diagnosis ? { type: "set_stage", stage: "implement" } : null),
      failure: `诊断 Worker 已结束，但 Flow issue 正文里没有 ${DIAGNOSIS_MARKER} 标记` +
        `\n期望一行：${DIAGNOSIS_MARKER}`,
    });
  }
  if (flow.stage === "implement") {
    return settleUnit(snapshot, tasks, {
      dispatch: { stage: "implement" },
      routeKey: "implement",
      label: "修复 Flow 实现",
      done: () => ((snapshot.commits ?? 0) > 0 ? { type: "set_stage", stage: "review" } : null),
      failure: `实现 Worker 已结束，但 flow-${flow.id} 上没有引用 #${flow.id} 的提交` +
        `\n${commitEvidence(snapshot)}`,
    });
  }
  if (flow.stage === "review") {
    const reviews = snapshot.reviews ?? [];
    const latest = reviews.reduce((left, right) => (right.round > left.round ? right : left), reviews[0] ?? null);
    const roundTasks = (round) =>
      (snapshot.tasks ?? []).filter((task) => task.stage === "review" && (task.round ?? 1) === round);
    const reviewUnit = (round, reminder = undefined) => ({
      dispatch: { stage: "review", round, ...(reminder === undefined ? {} : { reminder }) },
      routeKey: "review",
      label: `审查第 ${round} 轮`,
      done: () => null,
      failure: `审查 Worker 已结束，但评论里没有 flow:review round=${round} 标记` +
        `\n期望一行：<!-- flow:review round=${round} findings=<K> tradeoff=<yes|no> -->`,
    });
    if (latest === null) return settleUnit(snapshot, roundTasks(1), reviewUnit(1));
    const round = latest.round;
    const roundChoices = (snapshot.gateChoices ?? []).filter((entry) => entry.round === round);
    const tradeoffChoice = roundChoices.filter((entry) => isTradeoffChoice(entry.choice)).at(-1)?.choice;
    const conventionalChoice = roundChoices
      .filter((entry) => !isTradeoffChoice(entry.choice))
      .at(-1)?.choice;
    const nextReview = (reminder) => settleUnit(snapshot, roundTasks(round + 1), reviewUnit(round + 1, reminder));
    const fixRound = () => {
      if ((snapshot.fixRounds ?? []).includes(round)) return nextReview();
      const fixTasks = (snapshot.tasks ?? []).filter(
        (task) => task.stage === "implement" && task.findingsRound === round,
      );
      return settleUnit(snapshot, fixTasks, {
        dispatch: { stage: "implement", findingsRound: round },
        routeKey: "implement",
        label: `第 ${round} 轮修复`,
        done: () =>
          (snapshot.fixRounds ?? []).includes(round)
            ? { type: "dispatch", stage: "review", round: round + 1, attempt: 1, route: snapshot.routes.routes.review }
            : null,
        failure: `第 ${round} 轮修复 Worker 已结束，但 flow-${flow.id} 上没有 review-fix round=${round} 的提交` +
          `\n${commitEvidence(snapshot)}`,
      });
    };
    const openReviewGate = (question, options) =>
      snapshot.pendingGate !== null && snapshot.pendingGate !== undefined
        ? { type: "await_gate", gateId: snapshot.pendingGate.id, kind: "review", round, question, options }
        : { type: "open_gate", kind: "review", round, question, options };
    const rereviewReminder = "上一轮标了需要取舍，但取舍块缺失或格式不对，这次必须按格式写";
    if (latest.tradeoff) {
      if (tradeoffChoice === undefined) {
        if (!latest.tradeoffBlock) {
          if (conventionalChoice === "rereview") return nextReview(rereviewReminder);
          if (conventionalChoice === "pr")
            return pullRequests ? { type: "set_stage", stage: "pr" } : { type: "finish" };
          return openReviewGate(
            downgradeGateQuestion(flow.id, latest),
            [
              option("rereview", "重新审查一轮"),
              option("pr", openPrLabel(latest, pullRequests)),
              option("stop", "停止"),
            ],
          );
        }
        return openReviewGate(
          tradeoffGateQuestion(flow.id, latest),
          [
            ...latest.tradeoffBlock.options.map((entry) => option(`t${entry.index}`, entry.name)),
            option("stop", "停止"),
          ],
        );
      }
      const selected = selectedTradeoffOption(latest, tradeoffChoice);
      if (selected?.kind === "改代码") return fixRound();
      if (selected?.kind === "人工") {
        const ticket = findTradeoffTicket(snapshot.tickets ?? [], flow.id, round);
        if (ticket !== undefined && ticket.state === "open" && !ticket.skipped) {
          const known = (snapshot.awaitHumans ?? []).at(-1)?.tickets ?? [];
          const blocked = blockedByHumans(snapshot.tickets ?? [], [ticket]);
          if (!known.includes(ticket.number))
            return { type: "notify_human", tickets: [ticket.number], blocked };
          return { type: "await_human", tickets: [ticket.number], blocked };
        }
        if (ticket !== undefined && ticket.state === "closed" && latest.findings === 0) return nextReview();
        if (ticket === undefined)
          return {
            type: "create_human_ticket",
            round,
            choice: tradeoffChoice,
            ticket: tradeoffTicketPlan(flow.id, round, latest, selected),
          };
      }
    }
    if (conventionalChoice === "pr" || latest.findings === 0)
      return pullRequests ? { type: "set_stage", stage: "pr" } : { type: "finish" };
    if (conventionalChoice === "fix" || (latest.findings > 0 && round < MAX_AUTO_FIX_ROUNDS)) return fixRound();
    return openReviewGate(
      regularReviewGateQuestion(reviews, latest, pullRequests),
      regularReviewGateOptions(latest, pullRequests),
    );
  }
  const pr = snapshot.pr,
    prState = String(pr?.state ?? "").toUpperCase(),
    mergeable = prMergeState(pr);
  if (prState === "OPEN" && mergeable !== "MERGEABLE" && mergeable !== "CONFLICTING") return { type: "wait" };
  const initialTasks = tasks.filter((task) => task.rebase !== true && task.ciFix !== true);
  const rebaseTasks = tasks.filter((task) => task.rebase === true);
  const ciFixTasks = tasks.filter((task) => task.ciFix === true);
  const initialUnit = {
    dispatch: { stage: "pr" },
    routeKey: "implement",
    label: "PR",
    failure: "PR Worker 已结束，但没有找到 Flow PR",
  };
  const rebaseUnit = {
    dispatch: { stage: "pr", rebase: true },
    routeKey: "implement",
    label: "rebase 解冲突",
    failure: "rebase Worker 已结束，但 PR 仍与 base 冲突",
  };
  const ciFixUnit = {
    dispatch: { stage: "pr", ciFix: true, checks: failedChecks(pr) },
    routeKey: "implement",
    label: "修 CI",
    failure: `修 CI Worker 已结束，但 PR CI 仍失败：${ciFailureSummary(pr)}`,
  };
  if (prState === "OPEN" && mergeable === "CONFLICTING" && initialTasks.some((task) => task.status === "active"))
    return settleUnit(snapshot, initialTasks, initialUnit);
  if (prState === "OPEN" && mergeable === "CONFLICTING")
    return settleUnit(snapshot, rebaseTasks, rebaseUnit);
  if (prState === "OPEN" && mergeable === "MERGEABLE" && pr?.isDraft !== true) {
    if (tasks.some((task) => task.status === "active")) {
      if (initialTasks.some((task) => task.status === "active"))
        return settleUnit(snapshot, initialTasks, initialUnit);
      if (rebaseTasks.some((task) => task.status === "active"))
        return settleUnit(snapshot, rebaseTasks, rebaseUnit);
      return settleUnit(snapshot, ciFixTasks, ciFixUnit);
    }
    const ci = ciState(pr);
    if (ci.status === "running") return ciWaitAction(pr, snapshot.now);
    if (ci.status !== "failed") return { type: "finish" };
    return settleUnit(snapshot, ciFixTasks, ciFixUnit);
  }
  if (pr !== null && ["OPEN", "MERGED"].includes(prState)) return { type: "finish" };
  return settleUnit(snapshot, initialTasks, initialUnit);
}

export function resolveGatePlan(snapshot, choice) {
  const gate = gateDecision(snapshot);
  if (gate.type !== "await_gate") {
    if (snapshot.pendingGate !== null && snapshot.pendingGate !== undefined) {
      return staleGatePlan(snapshot);
    }
    return { error: "当前没有待决的 Gate" };
  }
  if (!(gate.options ?? []).some((option) => option.id === choice)) {
    return { error: `invalid Gate choice: ${choice ?? "(missing)"}` };
  }
  if (gate.kind !== "review") return { gate, choice };
  const label = (gate.options ?? []).find((option) => option.id === choice)?.label ?? choice;
  if (isTradeoffChoice(choice)) {
    const latest = (snapshot.reviews ?? []).find((review) => review.round === gate.round);
    const selected = selectedTradeoffOption(latest, choice);
    if (selected !== null) {
      const comment = [
        `<!-- flow:gate round=${gate.round} choice=${choice} -->`,
        `第 ${gate.round} 轮取舍：${latest.tradeoffBlock.background}；你选了：` +
          `${selected.name}（${selected.kind}）——${selected.text}`,
      ].join("\n");
      const ticket =
        selected.kind === "人工"
          ? tradeoffTicketPlan(snapshot.flow?.id, gate.round, latest, selected)
          : undefined;
      return { gate, choice, comment, ...(ticket === undefined ? {} : { ticket }), say: `用户选择：${label}` };
    }
  }
  return {
    gate,
    choice,
    comment: `<!-- flow:gate round=${gate.round} choice=${choice} -->\n用户选择：${label}`,
    say: `用户选择：${label}${
      choice === "pr" && snapshot.supportsPullRequests !== false ? "，已进入 stage:pr" : ""
    }`,
  };
}

export function parseRunReceipt(result) {
  if (typeof result?.runId !== "string" || !result.runId) throw new Error("run-create receipt has no result.runId");
  return { runId: result.runId };
}

export function parseWorkerReceipt(result) {
  parseRunReceipt(result);
  if (typeof result.taskId !== "string" || !result.taskId) throw new Error("worker-start receipt has no result.taskId");
  return { runId: result.runId, taskId: result.taskId, dispatchId: result.dispatchId ?? null };
}

export function parseDurationMs(value) {
  const match = DURATION_RE.exec(String(value ?? ""));
  if (!match) throw new Error(`invalid duration: ${value}`);
  return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2]];
}

export const reportWaitMs = (reportedAt, intervalMs, now) =>
  reportedAt == null ? 0 : Number(reportedAt) + Number(intervalMs) - Number(now);

export async function retryTransient(
  attempt,
  delaysMs = [1_000, 2_000, 4_000, 8_000],
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
) {
  for (const delay of [...delaysMs, null]) {
    const run = await attempt();
    if (run.code === 0 || delay === null || !TRANSIENT_ORCA_RE.test(`${run.stderr}\n${run.stdout}`)) return run;
    await sleep(delay);
  }
}

export async function waitWithHumanTickets({
  humanTickets,
  timeoutMs,
  check,
  checkTickets,
  pollIntervalMs = HUMAN_TICKET_POLL_MS,
  sleep = async () => {},
  now = Date.now,
}) {
  if ((humanTickets ?? []).length === 0) return check(timeoutMs);
  const startedAt = now();
  while (now() - startedAt < timeoutMs) {
    const elapsedBefore = now() - startedAt;
    const segmentMs = Math.min(Number(pollIntervalMs), timeoutMs - elapsedBefore);
    const result = await check(segmentMs);
    if (result.type !== "timeout") return result;
    const tickets = await checkTickets(humanTickets).catch(() => []);
    if (tickets.some((ticket) => String(ticket?.state ?? "").toLowerCase() === "closed")) {
      return { type: "timeout", reason: "human_ticket_closed" };
    }
    const consumed = now() - startedAt - elapsedBefore;
    await sleep(Math.max(0, segmentMs - consumed));
  }
  return { type: "timeout" };
}

async function waitGlobalQueue({
  flowId,
  worktree,
  intervalMs,
  previous,
  globalUsage,
  check,
  markQueue,
  random,
  sleep,
  now,
  timeoutMs,
}) {
  const commandStartedAt = now();
  let transientUsageFailures = 0;
  while (now() - commandStartedAt < timeoutMs) {
    const lockFresh = await dispatchLockFresh({ now });
    let usage = null;
    if (!lockFresh) {
      try {
        usage = await globalUsage();
        transientUsageFailures = 0;
      } catch (error) {
        // Orca 偶发瞬时错误时当作"仍满"继续轮询；持续失败才把错误交给上层。
        const transient = TRANSIENT_ORCA_RE.test(String(error?.message ?? ""));
        if (!transient || ++transientUsageFailures >= MAX_TRANSIENT_QUEUE_FAILURES) throw error;
      }
    }
    if (!lockFresh && usage !== null && !usage.full) {
      await clearQueued(worktree);
      return { type: "timeout" };
    }
    if (lockFresh || usage?.full) await markQueue(flowId, worktree);
    const pollMs = 15_000 + Math.floor(Number(random()) * 5_000);
    const remaining = reportWaitMs(previous?.reportedAt, intervalMs, now());
    const waitRemaining = timeoutMs - (now() - commandStartedAt);
    const segmentMs = Math.min(pollMs, remaining, waitRemaining);
    const checkStartedAt = now();
    const result = await check(segmentMs);
    if (result.type !== "timeout") return result;
    const consumed = now() - checkStartedAt;
    await sleep(Math.max(0, segmentMs - consumed));
    if (reportWaitMs(previous?.reportedAt, intervalMs, now()) <= 0) return { type: "report_due" };
    if (now() - commandStartedAt >= timeoutMs) return { type: "timeout" };
  }
  return { type: "timeout" };
}

function messagePayload(message) {
  const payload = message?.payload;
  if (typeof payload !== "string") return payload ?? null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

export function normalizeCheckResult(result) {
  if (result?.timedOut === true) return { type: "report_due" };
  return {
    type: "messages",
    messages: (result?.messages ?? []).map((message) => {
      const type = typeof message?.type === "string" ? message.type : "other";
      const payload = type === "escalation" ? messagePayload(message) : null;
      const needsInput = type === "escalation" && payload?.stopReason === "needs-input";
      return {
        id: message?.id ?? null,
        kind: needsInput ? "needs_input" : type === "question" || type === "worker_done" ? type : "other",
        type,
        from: message?.from_handle ?? message?.from ?? null,
        text: message?.body ?? message?.subject ?? "",
        ...(needsInput ? { payload } : {}),
      };
    }),
  };
}

export function parseCheckOutput(text) {
  const lines = String(text)
    .split("\n")
    .filter((line) => {
      const value = line.trim();
      if (!value || value.startsWith('{"_keepalive"')) return false;
      try {
        return JSON.parse(value)?._keepalive !== true;
      } catch {
        return true;
      }
    });
  if (lines.some((line) => line.includes("Wait timed out; no messages were consumed."))) return { type: "report_due" };
  let parsed;
  for (const candidate of [lines.join("\n"), lines.at(-1) ?? ""]) {
    try {
      parsed = JSON.parse(candidate);
      break;
    } catch {
      parsed = undefined;
    }
  }
  if (parsed === undefined) throw new Error("check returned invalid JSON");
  return normalizeCheckResult(parsed?.result ?? parsed);
}

export function renderDispatchSpec(template, values) {
  return String(template).replace(/\{\{(\w+)\}\}/g, (whole, key) =>
    Object.hasOwn(values, key) ? String(values[key]) : whole,
  );
}

function renderDecisions(reviews, gateChoices) {
  const decisions = new Map();
  for (const entry of gateChoices ?? []) {
    const review = (reviews ?? []).find((item) => item.round === entry.round);
    const selected = selectedTradeoffOption(review, entry?.choice);
    if (selected === null) continue;
    const ticketUrl = entry.ticketUrl === undefined ? "" : `；人工票：${entry.ticketUrl}`;
    decisions.set(entry.round, [
      `- 第 ${entry.round} 轮取舍：${review.tradeoffBlock.background}；用户选了：`,
      `【${selected.kind}】${selected.name}：${selected.text}${ticketUrl}`,
    ].join(""));
  }
  if (decisions.size === 0) return "无";
  return [...decisions.entries()].sort(([left], [right]) => left - right).map(([, line]) => line).join("\n");
}
const flowctlCommand = () => `node "${path.join(SKILL_DIR, "flowctl.mjs")}"`;

export function dispatchTemplateValues(
  flowId,
  issue,
  action,
  {
    repo,
    worktree,
    skipped,
    baseBranch = DEFAULT_BASE_BRANCH,
    baseRevision = `origin/${baseBranch}`,
    fetchStep = `git fetch origin ${baseBranch}`,
    pushStep = `git push --force-with-lease origin flow-${flowId}`,
    ticketReference,
  },
) {
  const ciChecks = action.checks ?? [];
  const ciLogCommands = [
    ...new Set(
      ciChecks
        .map(({ runId }) => (runId === null ? null : `gh run view ${runId} --log-failed`))
        .filter(Boolean),
    ),
  ];
  return {
    FLOW_ID: flowId,
    ISSUE_URL: issue?.url,
    TICKET: action.ticket,
    TICKET_URL: action.ticket === undefined
      ? undefined
      : ticketReference ?? String(issue?.url ?? "").replace(/\/\d+$/, `/${action.ticket}`),
    ROUND: action.round,
    FINDINGS_ROUND: action.findingsRound,
    REPO: repo,
    WORKTREE: worktree,
    BASE_BRANCH: baseBranch,
    BASE_REVISION: baseRevision,
    FETCH_STEP: fetchStep,
    PUSH_STEP: pushStep,
    SKILLS_DIR: path.join(process.env.HOME ?? "", ".agents", "skills"),
    SKIPPED: skipped,
    DECISIONS: renderDecisions(parseReviewMarkers(issue?.comments), parseGateMarkers(issue?.comments)),
    CI_CHECKS: ciChecks.length === 0
      ? "无"
      : ciChecks
          .map(({ name, url, runId }) =>
            `- ${name} — ${url ?? "无详情 URL"} — ${runId === null ? "run id 未解析出" : `run ${runId}`}`)
          .join("\n"),
    CI_LOG_COMMANDS: ciLogCommands.length === 0
      ? "run id 未解析出；请打开失败 check 的详情 URL 查看"
      : ciLogCommands.join("\n"),
    FLOWCTL: flowctlCommand(),
  };
}

export function dispatchTemplate(action) {
  if (action.ciFix) return "ci-fix.md";
  if (action.rebase) return "rebase.md";
  if (action.findingsRound !== undefined) return "review-fix.md";
  return action.ticket === undefined ? `${action.stage}.md` : "ticket.md";
}

export function dispatchTitle(flowId, action) {
  const base = `flow-${flowId} ${action.stage} attempt=${action.attempt}`;
  if (action.ciFix) return `${base} cifix`;
  if (action.ticket !== undefined) return `${base} ticket=${action.ticket}`;
  if (action.round !== undefined) return `${base} round=${action.round}`;
  if (action.findingsRound !== undefined) return `${base} findings=${action.findingsRound}`;
  if (action.rebase) return `${base} rebase`;
  return base;
}

export function dispatchTempName(flowId, title) {
  const prefix = `flow-${flowId} `;
  return String(title).startsWith(prefix) ? String(title).slice(prefix.length) : String(title);
}

function tempDirSpecRules(tempDir) {
  return [
    "Temporary directory rules:",
    `- Put every temporary file, repository copy, test database, and log in ${tempDir}. The directory already`,
    "  exists. Do not put them in the worktree, and do not use the default location of `mktemp -d`.",
    "- Do not delete any temporary file or directory; flowctl removes this Flow's directory after the merge. If you",
    "  need a clean directory, create another subdirectory inside it with a different name.",
    "- When you dispatch subagents, pass on these two rules together with the directory path.",
  ].join("\n");
}

export async function withDispatchTempDir(flowId, dispatchName, spec, { checkout }) {
  const tempDir = await ensureFlowTempDir({ checkout, flowId, dispatchName: dispatchTempName(flowId, dispatchName) });
  return `${spec}\n\n${tempDirSpecRules(tempDir)}`;
}

export function verifyLayers(paths, flowctlDiff = "") {
  const has = (re) => paths.some((file) => re.test(file));
  const adapterDiff = /^[+-](?![+-]{2}).*\b(callOrca|callGh|callGit|captureTool|runProcess)\b/m.test(flowctlDiff);
  return {
    l0: has(/^(skills\/flow\/(flowctl|tracker|tracker-github|state)\.mjs|install\.sh|uninstall\.sh|test\/)/),
    contract:
      has(/^(contract|test\/fixtures)\//) ||
      has(/^skills\/flow\/tracker(-github)?\.mjs$/) ||
      adapterDiff,
    tryStages: [
      ...new Set(paths.map((file) => /^skills\/flow\/stages\/(.+)\.md$/.exec(file)?.[1]).filter(Boolean)),
    ].sort(),
    smoke: has(/^skills\/flow\/(coordinator|SKILL)\.md$/),
  };
}

export function verifyTestPaths(layers) {
  return [layers.l0 && "test/*.test.mjs", layers.contract && "contract/*.test.mjs"].filter(Boolean);
}

export function verifyRunnerPrompt(repoRoot, commands) {
  const numberedCommands = commands.map((command, index) => `${index + 1}. \`${command}\``).join("\n");
  return [
    `在 ${repoRoot} 依次运行以下命令：`,
    numberedCommands,
    "一条跑完再开始下一条，不要并行，也不要另开终端或 Worker 并行跑。",
    "某条失败也继续跑后面的；全部完成后逐条报告通过或失败，失败的附上输出末尾。",
    "输出里带 `e2e 前置缺失：` 的失败报告成「本机跳过（<原因>）」，不要算作失败。",
  ].join("\n");
}

// Adapter layer. All orca/gh calls are collected here.

export function runProcess(file, args, { input, env, cwd, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const output = { stdout: "", stderr: "", code: null, signal: null, error: null };
    // Grandchildren (e.g. git-remote-https) can keep the pipes open after a kill, so never wait on "close" alone.
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            child.kill("SIGTERM");
            output.error = new Error(`timed out after ${timeoutMs} ms`);
            finish();
          }, timeoutMs)
        : null;
    child.on("exit", (code, signal) =>
      setTimeout(() => {
        output.code ??= code;
        output.signal ??= signal;
        finish();
      }, 1000).unref(),
    );
    const finish = () => {
      if (timer) clearTimeout(timer);
      resolve(output);
    };
    child.stdout.on("data", (chunk) => {
      output.stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output.stderr += chunk;
    });
    child.on("error", (error) => {
      output.error = error;
      finish();
    });
    child.on("close", (code, signal) => {
      output.code = code;
      output.signal = signal;
      finish();
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function capture(file, args, options = {}) {
  const invocation = `${file} ${args.join(" ")}`;
  const run = await runProcess(file, args, {
    input: options.input,
    env: options.env,
    cwd: options.cwd,
    timeoutMs: options.timeout ?? 60_000,
  });
  if (run.error) throw new Error(`${invocation} failed: ${run.error.message}`);
  if (run.code === 0) return run.stdout;
  const error = new Error(processDetail(run) || `${invocation} failed (exit ${run.code})`);
  error.exitCode = run.code;
  throw error;
}

export async function callOrca(command, args, options = {}) {
  const invocation = `orca ${command} ${args.join(" ")}`.trim();
  const run = await runProcess("orca", [command, ...args], { ...options, timeoutMs: options.timeout ?? 30_000 });
  const response = parseJson(run.stdout);
  if (run.error) throw new Error(`${invocation} failed: ${run.error.message}`);
  if (response?.ok === true) return response.result;
  const error = new Error(response?.error?.message || processDetail(run) || `${invocation} failed (exit ${run.code})`);
  error.code = response?.error?.code;
  error.data = response?.error?.data;
  error.exitCode = run.code;
  throw error;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function processDetail(run) {
  return [run.stderr, run.stdout].filter(Boolean).join("\n").trim();
}

const captureTool =
  (file) =>
  async (args, options = {}) =>
    capture(file, args, options);
export const callGh = captureTool("gh");
let commandTracker = null;
let commandTrackerBound = false;
let missingTrackerError = null;
const trackerFor = (gh = callGh, git = callGit) => {
  if (commandTrackerBound) {
    if (missingTrackerError !== null) throw missingTrackerError;
    return commandTracker;
  }
  // 未经 CLI 绑定时（单测直接注入 gh）保持原来的回退行为。
  return commandTracker ?? createTracker("github", { cwd: process.cwd(), gh, git });
};
export const callGit = captureTool("git");
const callSsh = captureTool("ssh");

async function bindCommandTracker() {
  const setting = await readTrackerSetting({ cwd: process.cwd(), git: callGit });
  commandTrackerBound = true;
  if (setting === null) {
    const menu = trackerMenu(null, {
      recommendGithub: await hasGithubRemote({ cwd: process.cwd(), git: callGit }),
    });
    missingTrackerError = new Error([TRACKER_REFUSAL, ...trackerMenuLines(menu)].join("\n"));
    commandTracker = null;
    return;
  }
  commandTracker = createTracker(setting.kind, { cwd: process.cwd(), gh: callGh, git: callGit });
  missingTrackerError = null;
}

const ISSUE_USAGE = "usage: issue new|show|list|comment|edit|close|tickets [args]";
const ISSUE_NEW_USAGE =
  "usage: issue new --title <title> [--body-file <path|->] [--parent <N>] [--blocked-by <N,M>] [--label <L>]...";
const ISSUE_SHOW_USAGE = "usage: issue show <N> [--json]";
const ISSUE_LIST_USAGE = "usage: issue list [--state open|closed|all] [--label <L>]";
const ISSUE_COMMENT_USAGE = "usage: issue comment <N> --body-file <path|->";
const ISSUE_EDIT_USAGE = "usage: issue edit <N> --body-file <path|->";
const ISSUE_CLOSE_USAGE = "usage: issue close <N> [--reason completed|not-planned] [--comment <text>]";
const ISSUE_TICKETS_USAGE = "usage: issue tickets <N>";
const PR_USAGE = "usage: pr create --base <B> --head <H> --title <T> --body-file <path|->";
const TRACKER_USAGE = "usage: tracker [--json] | tracker set <github|files> [--global]";
const GLOBAL_TRACKER_REMINDER =
  "提醒：其他依赖全局默认、还有开着的 Flow 的仓库，先在那些仓库里单独设定 Tracker";
const FLOW_KIND_LABELS = new Set(["flow:feature", "flow:fix"]);

async function insideGitRepository({ cwd, git }) {
  try {
    await git(["rev-parse", "--git-dir"], { cwd });
    return true;
  } catch {
    return false;
  }
}

function parseGitRemoteUrl(remoteUrl) {
  const text = String(remoteUrl ?? "").trim();
  const url = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/?#]+@)?([^/?:#]+)/i.exec(text);
  if (url !== null) {
    return { host: url[2].toLowerCase(), resolvesThroughSsh: url[1].toLowerCase() === "ssh" };
  }
  const scpLike = /^(?:[^@/:?#]+@)?([^/:?#]+)(?::|\/)/.exec(text);
  if (scpLike !== null) {
    return { host: scpLike[1].toLowerCase(), resolvesThroughSsh: true };
  }
  return { host: "", resolvesThroughSsh: false };
}

async function resolvedSshRemoteHost(host, ssh) {
  try {
    const config = await ssh(["-G", host]);
    const hostname = /^hostname\s+(\S+)\s*$/im.exec(String(config))?.[1];
    return hostname === undefined ? null : hostname.toLowerCase();
  } catch {
    /* 解析不了主机时不能排除 GitHub，护栏保持拒绝。 */
    return null;
  }
}

function isGitHubHost(host) {
  return host === "github.com" || host.endsWith(".github.com");
}

async function repositoryMayUseGitHub({ cwd, git, ssh = callSsh }) {
  let remotes = "";
  try {
    remotes = await git(["remote", "-v"], { cwd });
  } catch {
    /* 看不了远端时不能证明仓库没有 GitHub Flow，护栏保持拒绝。 */
    return true;
  }
  const urls = new Set(
    String(remotes)
      .split("\n")
      .map((line) => line.trim().split(/\s+/)[1])
      .filter(Boolean),
  );
  for (const url of urls) {
    const remote = parseGitRemoteUrl(url);
    if (isGitHubHost(remote.host)) return true;
    if (remote.host === "" || !remote.resolvesThroughSsh) continue;
    const host = await resolvedSshRemoteHost(remote.host, ssh);
    if (host === null || isGitHubHost(host)) return true;
  }
  return false;
}

async function trackerSwitchNeedsCheck(setting, kind, global, { cwd, git }) {
  if (setting === null || setting.kind === kind) return false;
  if (global) {
    if (setting.scope !== "global" || !(await insideGitRepository({ cwd, git }))) return false;
  } else if (setting.scope !== "local" && !(await insideGitRepository({ cwd, git }))) {
    return false;
  }
  return true;
}

async function refuseTrackerSwitchWhenFlowsAreOpen(setting, { cwd, git, gh, ssh = callSsh }) {
  const oldTracker = createTracker(setting.kind, { cwd, gh, git });
  const openFlowsByNumber = new Map();
  try {
    for (const label of FLOW_KIND_LABELS) {
      const issues = await oldTracker.listIssues({ state: "open", label });
      for (const issue of issues) {
        openFlowsByNumber.set(issue.number, issue);
      }
    }
  } catch (error) {
    if (setting.kind === "github" && !(await repositoryMayUseGitHub({ cwd, git, ssh }))) return;
    throw new Error(
      `不能切换 Tracker：查不了 ${trackerDisplayName(setting.kind)} 里的 Flow（${error.message}），恢复访问后再切换`,
    );
  }
  const openFlows = [...openFlowsByNumber.values()]
    .sort((left, right) => left.number - right.number);
  if (openFlows.length > 0) {
    throw new Error([
      `不能切换 Tracker：${trackerDisplayName(setting.kind)} 里还有开着的 Flow，先把它们做完或关闭：`,
      ...openFlows.map((issue) => `#${issue.number} ${issue.title ?? ""}`),
    ].join("\n"));
  }
}

const ISSUE_COMMANDS = new Set(["new", "show", "list", "comment", "edit", "close", "tickets"]);
const ISSUE_STATES = new Set(["open", "closed", "all"]);
const CLOSE_REASONS = new Set(["completed", "not-planned"]);

function parseCommandOptions(
  args,
  { valueFlags = new Set(), repeatedFlags = new Set(), booleanFlags = new Set(), usage },
) {
  const values = {};
  const repeated = {};
  let positional;
  for (let index = 0; index < args.length;) {
    const arg = args[index];
    if (valueFlags.has(arg)) {
      const value = args[index + 1];
      if (value === undefined) throw new Error(`missing value for ${arg}\n${usage}`);
      if (Object.hasOwn(values, arg)) throw new Error(`duplicate option ${arg}\n${usage}`);
      values[arg] = value;
      index += 2;
    } else if (repeatedFlags.has(arg)) {
      const value = args[index + 1];
      if (value === undefined) throw new Error(`missing value for ${arg}\n${usage}`);
      repeated[arg] ??= [];
      repeated[arg].push(value);
      index += 2;
    } else if (booleanFlags.has(arg)) {
      if (values[arg] === true) throw new Error(`duplicate option ${arg}\n${usage}`);
      values[arg] = true;
      index += 1;
    } else if (positional === undefined && !String(arg).startsWith("--")) {
      positional = arg;
      index += 1;
    } else throw new Error(usage);
  }
  return { values, repeated, positional };
}

function requiredValue(values, flag, usage) {
  const value = values[flag];
  if (value === undefined) throw new Error(usage);
  return value;
}

export function parseIssueCommand(args = []) {
  const [command, ...rest] = args ?? [];
  if (!ISSUE_COMMANDS.has(command)) throw new Error(ISSUE_USAGE);
  if (command === "new") {
    const { values, repeated, positional } = parseCommandOptions(rest, {
      valueFlags: new Set(["--title", "--body-file", "--parent", "--blocked-by"]),
      repeatedFlags: new Set(["--label"]),
      usage: ISSUE_NEW_USAGE,
    });
    if (positional !== undefined) throw new Error(ISSUE_NEW_USAGE);
    return {
      command,
      title: requiredValue(values, "--title", ISSUE_NEW_USAGE),
      bodyFile: values["--body-file"],
      parent: values["--parent"],
      blockedBy: values["--blocked-by"],
      labels: repeated["--label"] ?? [],
    };
  }
  if (command === "show" || command === "tickets") {
    const usage = command === "show" ? ISSUE_SHOW_USAGE : ISSUE_TICKETS_USAGE;
    const { values, positional } = parseCommandOptions(rest, {
      booleanFlags: command === "show" ? new Set(["--json"]) : new Set(),
      usage,
    });
    if (positional === undefined) throw new Error(usage);
    return { command, number: positional, ...(values["--json"] === true ? { json: true } : {}) };
  }
  if (command === "list") {
    const { values, positional } = parseCommandOptions(rest, {
      valueFlags: new Set(["--state", "--label"]),
      usage: ISSUE_LIST_USAGE,
    });
    if (positional !== undefined) throw new Error(ISSUE_LIST_USAGE);
    const state = values["--state"] ?? "open";
    if (!ISSUE_STATES.has(state)) throw new Error(ISSUE_LIST_USAGE);
    return { command, state, label: values["--label"] ?? null };
  }
  if (command === "comment" || command === "edit") {
    const usage = command === "comment" ? ISSUE_COMMENT_USAGE : ISSUE_EDIT_USAGE;
    const { values, positional } = parseCommandOptions(rest, { valueFlags: new Set(["--body-file"]), usage });
    if (positional === undefined) throw new Error(usage);
    return { command, number: positional, bodyFile: requiredValue(values, "--body-file", usage) };
  }
  const { values, positional } = parseCommandOptions(rest, {
    valueFlags: new Set(["--reason", "--comment"]),
    usage: ISSUE_CLOSE_USAGE,
  });
  if (positional === undefined) throw new Error(ISSUE_CLOSE_USAGE);
  const reason = values["--reason"] ?? "completed";
  if (!CLOSE_REASONS.has(reason)) throw new Error(ISSUE_CLOSE_USAGE);
  return { command: "close", number: positional, reason, comment: values["--comment"] };
}

export function parsePrCommand(args = []) {
  const [command, ...rest] = args ?? [];
  if (command !== "create") throw new Error(PR_USAGE);
  const { values, positional } = parseCommandOptions(rest, {
    valueFlags: new Set(["--base", "--head", "--title", "--body-file"]),
    usage: PR_USAGE,
  });
  if (positional !== undefined) throw new Error(PR_USAGE);
  return {
    command,
    base: requiredValue(values, "--base", PR_USAGE),
    head: requiredValue(values, "--head", PR_USAGE),
    title: requiredValue(values, "--title", PR_USAGE),
    bodyFile: requiredValue(values, "--body-file", PR_USAGE),
  };
}

function numberArgument(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new Error(`invalid ${label} number: ${value ?? "(missing)"}`);
  return number;
}

function numbersArgument(value, label) {
  return value
    .split(/[,\s]+/)
    .filter((part) => part !== "")
    .map((part) => numberArgument(part, label));
}

async function readStdin() {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function readBodyFile(file) {
  if (file === "-") return readStdin();
  return fs.readFile(file, "utf8");
}

function issueLines(issue) {
  const labels = (issue?.labels ?? []).join("、") || "无";
  return [
    `#${issue?.number} ${issue?.url ?? ""}`,
    `标题：${issue?.title ?? ""}`,
    `状态：${issue?.state ?? ""}`,
    `标签：${labels}`,
    ...(String(issue?.body ?? "") === "" ? [] : [String(issue?.body ?? "")]),
    ...(issue?.comments ?? []).flatMap((comment) => [
      `评论 ${comment?.id ?? ""}：`,
      String(comment?.body ?? ""),
    ]),
  ];
}

const issueListLine = (row) =>
  `#${row?.number} ${row?.state ?? ""} ${row?.title ?? ""} [${(row?.labels ?? []).join(",")}] ${row?.url ?? ""}`;

const ticketLine = (row) =>
  `#${row?.number} ${row?.state ?? ""} ${row?.title ?? ""} [${(row?.labels ?? []).join(",")}] ` +
  `blockedBy=${(row?.blockedBy ?? []).join(",") || "无"} ${row?.url ?? ""}`;

export async function runIssueCommand(
  args,
  { gh = callGh, tracker = trackerFor(gh), readBodyFile: readBody = readBodyFile } = {},
) {
  const parsed = parseIssueCommand(args);
  if (parsed.command === "new") {
    const body = parsed.bodyFile === undefined ? "" : await readBody(parsed.bodyFile);
    const created = await tracker.createIssue({
      title: parsed.title,
      body,
      labels: parsed.labels,
      parent: parsed.parent === undefined ? null : numberArgument(parsed.parent, "parent issue"),
      blockedBy: parsed.blockedBy === undefined ? [] : numbersArgument(parsed.blockedBy, "blocked issue"),
    });
    return [`#${created.number} ${tracker.ref(created.number)}`];
  }
  if (parsed.command === "show") {
    const number = numberArgument(parsed.number, "issue");
    const issue = await tracker.getIssue(number);
    return parsed.json === true ? [JSON.stringify(issue, null, 2)] : issueLines(issue);
  }
  if (parsed.command === "list") {
    const rows = await tracker.listIssues({ state: parsed.state, label: parsed.label });
    return rows.map(issueListLine);
  }
  if (parsed.command === "tickets") {
    const number = numberArgument(parsed.number, "issue");
    return (await tracker.listTickets(number)).map(ticketLine);
  }
  const number = numberArgument(parsed.number, "issue");
  if (parsed.command === "comment") {
    await tracker.addComment(number, await readBody(parsed.bodyFile));
    return [];
  }
  if (parsed.command === "edit") {
    await tracker.editIssueBody(number, await readBody(parsed.bodyFile));
    return [];
  }
  await tracker.closeIssue(number, {
    reason: parsed.reason === "not-planned" ? "not planned" : parsed.reason,
    comment: parsed.comment ?? null,
  });
  return [];
}

export async function runPrCommand(
  args,
  { gh = callGh, tracker = trackerFor(gh), readBodyFile: readBody = readBodyFile } = {},
) {
  const parsed = parsePrCommand(args);
  if (!tracker.supportsPullRequests) throw new Error("文件模式没有 PR");
  const pullRequest = await tracker.createPullRequest({
    base: parsed.base,
    head: parsed.head,
    title: parsed.title,
    body: await readBody(parsed.bodyFile),
  });
  return [`#${pullRequest.number} ${pullRequest.url}`];
}

export async function runTrackerCommand(
  args = [],
  { git = callGit, gh = callGh, ssh = callSsh, cwd = process.cwd() } = {},
) {
  if (args.length === 0 || (args.length === 1 && args[0] === "--json")) {
    const setting = await readTrackerSetting({ cwd, git });
    const menu = trackerMenu(setting, { recommendGithub: await hasGithubRemote({ cwd, git }) });
    if (args[0] === "--json") {
      console.log(JSON.stringify({ setting, recommendGithub: menu.items[1].recommended, menu }, null, 2));
      return;
    }
    for (const line of trackerMenuLines(menu)) console.log(line);
    return;
  }
  const options = args.slice(2);
  const kind = normalizeTrackerKind(args[1]);
  if (
    args[0] !== "set" ||
    kind === null ||
    options.length > 1 ||
    options.some((arg) => arg !== "--global")
  )
    throw new Error(TRACKER_USAGE);
  const global = options[0] === "--global";
  const setting = await readTrackerSetting({ cwd, git });
  if (await trackerSwitchNeedsCheck(setting, kind, global, { cwd, git })) {
    await refuseTrackerSwitchWhenFlowsAreOpen(setting, { cwd, git, gh, ssh });
  }
  await git(["config", ...(global ? ["--global"] : []), "flow.tracker", kind], { cwd });
  console.log(`Tracker：${trackerDisplayName(kind)}（${global ? "全局" : "本仓库"}）`);
  if (global) console.log(GLOBAL_TRACKER_REMINDER);
}

export const gitEnvironment = () => {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_COMMON_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ])
    delete env[key];
  return env;
};

export async function detectDefaultBranch(git = callGit, options = {}) {
  try {
    const branch = (await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], options))
      .trim()
      .replace(/^origin\//, "");
    if (branch) return branch;
  } catch {
    /* origin/HEAD is often absent; ask the remote next. */
  }
  try {
    const remoteHead = await git(["ls-remote", "--symref", "origin", "HEAD"], options);
    const branch = /ref:\s*refs\/heads\/(\S+)\s+HEAD/.exec(String(remoteHead))?.[1];
    if (branch) return branch;
  } catch {
    /* Fall back to the historical default below. */
  }
  if (options.localFallback === true) {
    const branch = (await git(["branch", "--show-current"], options)).trim();
    if (branch) return branch;
  }
  return DEFAULT_BASE_BRANCH;
}

async function originExists(git = callGit, options = {}) {
  return String(await git(["remote", "get-url", "origin"], options).catch(() => "")).trim() !== "";
}

// mode 把 Tracker 差异里状态机真正关心的部分收在一起：本地 base 用哪个 revision、
// 是否需要 fetch / fast-forward、是否有远程。加新 Tracker 时只改这里和适配器。
async function trackerMode(tracker, { git = callGit, cwd } = {}) {
  const pullRequests = tracker.supportsPullRequests === true;
  const origin = pullRequests || (await originExists(git, { cwd }));
  return {
    pullRequests,
    origin,
    baseRevision(baseBranch) {
      return pullRequests ? `origin/${baseBranch}` : baseBranch;
    },
  };
}

async function syncBaseBranch(mode, { git = callGit, root, baseBranch }) {
  if (!mode.origin) return;
  await git(["fetch", "origin", baseBranch], { timeout: 120_000, cwd: root });
  if (!mode.pullRequests) await fastForwardBaseBranch(git, root, baseBranch);
}

async function fastForwardBaseBranch(git, root, baseBranch) {
  const remote = `origin/${baseBranch}`;
  const localRef = `refs/heads/${baseBranch}`;
  const remoteRef = `refs/remotes/${remote}`;
  const refusal = `本地 base 分支 ${baseBranch} 不能快进到 ${remote}；下一步：先处理本地与远程的分叉，再重试`;
  const isAncestor = (left, right) =>
    git(["merge-base", "--is-ancestor", left, right], { cwd: root }).then(
      () => true,
      () => false,
    );
  if (!(await localBranchExists(localRef, git, { cwd: root }))) {
    await git(["branch", baseBranch, remote], { cwd: root });
    return;
  }
  if (!(await isAncestor(localRef, remoteRef))) {
    if (await isAncestor(remoteRef, localRef)) return;
    throw new Error(refusal);
  }
  const current = (await git(["branch", "--show-current"], { cwd: root })).trim();
  if (current !== baseBranch) {
    // base 分支被其他 worktree 检出时 branch -f 会被 git 拒绝，拒绝文案随 locale 变化；
    // 不解析它，直接到持有该分支的 worktree 里 merge --ff-only。
    const holder = (await worktreeEntries(git)).find(([, name]) => name === `refs/heads/${baseBranch}`);
    if (holder !== undefined) {
      const status = (await git(["status", "--porcelain"], { cwd: holder[0] })).trim();
      if (status !== "")
        throw new Error(`${refusal}；${holder[0]} 检出了 ${baseBranch} 且有未提交改动，先处理再重试`);
      await git(["merge", "--ff-only", remote], { cwd: holder[0] });
      return;
    }
    await git(["branch", "-f", baseBranch, remote], { cwd: root });
    return;
  }
  await git(["merge", "--ff-only", remote], { cwd: root });
}

async function repositoryReference(worktree, { git = callGit } = {}) {
  const remote = String(await git(["remote", "get-url", "origin"]).catch(() => "")).trim();
  return remote || worktree;
}

async function baseLogRevision(flow, baseBranch, { tracker = trackerFor(), git = callGit } = {}) {
  const mode = await trackerMode(tracker, { git });
  return mode.baseRevision(flow.baseBranch ?? baseBranch);
}

async function resolveBaseBranch(flow, issue, { root, git = callGit, tracker = trackerFor() } = {}) {
  const stored = flow?.baseBranch ?? issueBaseBranch(issue);
  if (stored) return stored;
  const checkout = root ?? (await worktreeEntries(git))[0]?.[0] ?? process.cwd();
  const mode = await trackerMode(tracker, { git, cwd: checkout });
  const localFallback = !mode.pullRequests && !mode.origin;
  const baseBranch = await detectDefaultBranch(git, { cwd: checkout, localFallback });
  return rememberBase(flow?.id ?? issue?.number, baseBranch, tracker);
}

export async function versionLabel(root = REPO_ROOT) {
  try {
    const env = gitEnvironment();
    const [describe, sha] = await Promise.all([
      callGit(["describe", "--tags", "--always", "--dirty"], { cwd: root, env }),
      callGit(["rev-parse", "--short", "HEAD"], { cwd: root, env }),
    ]);
    return `orca-workflow ${describe.trim()} (${sha.trim()})`;
  } catch {
    return "orca-workflow unknown";
  }
}

// Local file I/O needed by the skeleton commands.

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SKILL_DIR, "../..");

function routesFilePath() {
  if (process.env.FLOW_ROUTES_FILE) return process.env.FLOW_ROUTES_FILE;
  const configHome = process.env.XDG_CONFIG_HOME ?? `${process.env.HOME ?? ""}/.config`;
  return path.join(configHome, "orca-workflow", "routes");
}

async function readAndParseRoutes(filePath = routesFilePath(), options = {}) {
  const text = await fs.readFile(filePath, "utf8").catch((error) => {
    const routeError = new Error(`cannot read Route table ${filePath}: ${error.message}`);
    routeError.code = error.code;
    throw routeError;
  });
  return { text, routes: parseRoutes(text, options) };
}

const QUEUE_TTL_MS = 60_000;

function queuedWorktree(worktree) {
  return path.resolve(String(worktree));
}

function queuedMarkerFile(worktree) {
  const digest = createHash("sha1").update(queuedWorktree(worktree)).digest("hex");
  return path.join(flowStateDir(), "queue", `${digest}.json`);
}

function queueMarkerValue(flowId, worktree, since) {
  return { flowId, worktree: queuedWorktree(worktree), since };
}

export async function markQueued(flowId, worktree, { now = Date.now } = {}) {
  flowIdArgument(flowId);
  const timestamp = Number(now());
  const existing = readQueued(worktree, { now: () => timestamp });
  const value = queueMarkerValue(flowId, worktree, existing?.since ?? new Date(timestamp).toISOString());
  const file = queuedMarkerFile(worktree);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value)}\n`, "utf8");
  await fs.utimes(file, timestamp / 1000, timestamp / 1000);
  return true;
}

export async function clearQueued(worktree) {
  const file = queuedMarkerFile(worktree);
  const exists = await fs.stat(file).then(() => true).catch(() => false);
  if (!exists) return false;
  await fs.rm(file, { force: true });
  return true;
}

export function readQueued(worktree, { now = Date.now } = {}) {
  const file = queuedMarkerFile(worktree);
  let stats;
  try {
    stats = statSync(file);
  } catch {
    return null;
  }
  if (Number(now()) - stats.mtimeMs > QUEUE_TTL_MS) {
    rmSync(file, { force: true });
    return null;
  }
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (value?.flowId === undefined || value.worktree !== queuedWorktree(worktree) || typeof value.since !== "string")
      return null;
    return queueMarkerValue(Number(value.flowId), worktree, value.since);
  } catch {
    return null;
  }
}

const DISPATCH_LOCK_TTL_MS = 180_000;

async function dispatchLockIdentity(lock) {
  const stats = await fs.stat(lock).catch(() => null);
  if (stats === null) return null;
  const token = await fs.readFile(path.join(lock, "token"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return { mtimeMs: stats.mtimeMs, token };
}

const sameDispatchLock = (held, taken) =>
  held.token !== null
    ? held.token === taken?.token
    : taken?.token === null && held.mtimeMs === taken?.mtimeMs;

async function claimDispatchLock(lock) {
  const token = randomUUID();
  try {
    await fs.mkdir(lock);
  } catch (error) {
    if (error.code === "EEXIST") return null;
    throw error;
  }
  try {
    await fs.writeFile(path.join(lock, "token"), token, "utf8");
    return token;
  } catch (error) {
    await fs.rm(lock, { recursive: true, force: true });
    throw error;
  }
}

export async function acquireDispatchLock({ stateDir = flowStateDir(), now = Date.now } = {}) {
  const lock = path.join(stateDir, "dispatch.lock");
  await fs.mkdir(path.dirname(lock), { recursive: true });
  const claimed = await claimDispatchLock(lock);
  if (claimed !== null) return { token: claimed };
  const held = await dispatchLockIdentity(lock);
  const reclaim = async () => {
    const token = await claimDispatchLock(lock);
    return token === null ? null : { token };
  };
  if (held === null) return reclaim();
  if (Number(now()) - held.mtimeMs <= DISPATCH_LOCK_TTL_MS) return null;
  const abandoned = `${lock}.abandoned-${randomUUID()}`;
  try {
    await fs.rename(lock, abandoned);
  } catch (error) {
    if (error.code === "ENOENT") return reclaim();
    throw error;
  }
  const taken = await dispatchLockIdentity(abandoned);
  if (!sameDispatchLock(held, taken)) {
    await fs.rename(abandoned, lock).catch(() => {});
    return null;
  }
  await fs.rm(abandoned, { recursive: true, force: true });
  return reclaim();
}

export async function releaseDispatchLock({ stateDir = flowStateDir(), token } = {}) {
  const lock = path.join(stateDir, "dispatch.lock");
  // 先就地核对令牌：锁已被别人接管时直接返回，连 rename 都不做，不给第三个进程留下拿锁的空窗。
  const held = await dispatchLockIdentity(lock);
  if (held === null) return;
  if (token !== undefined && held.token !== token) return;
  const abandoned = `${lock}.release-${randomUUID()}`;
  try {
    await fs.rename(lock, abandoned);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  try {
    const taken = await dispatchLockIdentity(abandoned);
    if (taken !== null && token !== undefined && taken.token !== token) {
      // 就地核对之后、rename 之前被别人接管，放回去，不删。
      await restoreDispatchLock(abandoned, lock);
      return;
    }
    await fs.rm(abandoned, { recursive: true, force: true });
  } catch (error) {
    await restoreDispatchLock(abandoned, lock);
    throw error;
  }
}

async function dispatchLockFresh({ stateDir = flowStateDir(), now = Date.now } = {}) {
  const held = await dispatchLockIdentity(path.join(stateDir, "dispatch.lock"));
  return held !== null && Number(now()) - held.mtimeMs <= DISPATCH_LOCK_TTL_MS;
}

async function dispatchLockWaitAction(flowId) {
  const worktree = await flowWorktree(flowId);
  if (worktree === null) return null;
  if (readQueued(worktree)?.flowId !== flowId) return null;
  if (!(await dispatchLockFresh())) return null;
  const usage = await globalWorkerUsage();
  return globalWorkerWaitAction(usage);
}

async function restoreDispatchLock(abandoned, lock) {
  try {
    await fs.rename(abandoned, lock);
  } catch {
    // 原位置已被新持锁者占走，这份副本已过时，直接清理。
    await fs.rm(abandoned, { recursive: true, force: true }).catch(() => {});
  }
}

async function releaseDispatchReservation(reservation) {
  if (reservation?.held !== true) return;
  await releaseDispatchLock({ token: reservation.token });
  reservation.held = false;
}

async function queuedDispatchResult(flowId, worktree, usage, workerLimit) {
  await markQueued(flowId, worktree);
  const running = usage?.running ?? null;
  const limit = usage?.limit ?? workerLimit;
  return {
    queued: true,
    reason: "global_worker_limit",
    running,
    limit,
    say: `全局排队中（Worker ${running ?? "?"}/${limit}）`,
  };
}

async function reserveDispatchSlot({ flowId, worktree, workerLimit }) {
  if (workerLimit === null) return { queued: null, held: false };
  const lock = await acquireDispatchLock();
  if (lock === null) {
    const usage = await globalWorkerUsage().catch(() => null);
    return { queued: await queuedDispatchResult(flowId, worktree, usage, workerLimit), held: false };
  }
  try {
    const usage = await globalWorkerUsage();
    if (usage.full) {
      const queued = await queuedDispatchResult(flowId, worktree, usage, workerLimit);
      await releaseDispatchLock({ token: lock.token });
      return { queued, held: false };
    }
    return { queued: null, held: true, token: lock.token };
  } catch (error) {
    await releaseDispatchLock({ token: lock.token });
    throw error;
  }
}

export function globalOrcaEnv() {
  const env = { ...process.env };
  delete env.ORCA_TERMINAL_HANDLE;
  return env;
}

export async function globalWorkerUsage({
  orca = callOrca,
  readRoutes = readAndParseRoutes,
} = {}) {
  const { routes } = await readRoutes();
  const limit = routes.maxWorkers ?? null;
  if (limit === null) return { running: null, limit: null, full: false };

  let cursor = null;
  let running = 0;
  do {
    const args = [
      "worker-list",
      "--terminal-state",
      "active",
      "--json",
      ...(cursor === null ? [] : ["--cursor", cursor]),
    ];
    const result = await orca("orchestration", args, { env: globalOrcaEnv() });
    running += (result?.workers ?? []).filter((worker) => worker?.terminalState === "active").length;
    cursor = typeof result?.nextCursor === "string" && result.nextCursor !== "" ? result.nextCursor : null;
  } while (cursor !== null);
  return { running, limit, full: running >= limit };
}

export async function fetchRoutesCatalog(call = callOrca, { strict = false, requiredAgents = null } = {}) {
  const installed = await call("agent", ["installed", "--json"]);
  const results = await Promise.all(
    installed.agents.map(async (agent) => {
      try {
        return await call("agent", ["models", "--agent", agent.id, "--json"]);
      } catch (error) {
        const required = requiredAgents === null || requiredAgents.includes(agent.id);
        if (strict && required) throw new Error(`cannot read models for agent "${agent.id}": ${error.message}`);
        return null;
      }
    }),
  );
  return normalizeCatalog(installed, results.filter(Boolean));
}

async function viewIssue(flowId, tracker = trackerFor()) {
  return tracker.getIssue(flowId);
}

async function loadFlow(flowId, tracker = trackerFor()) {
  const issue = await viewIssue(flowId, tracker);
  return { issue, flow: flowFromIssue(flowId, issue) };
}

// 每个 worktree 折叠成一项：[目录, 当前分支或 null（detached/bare）, 是否 bare]。
// 主工作树永远是第一项。
async function worktreeEntries(git = callGit) {
  const entries = [];
  let entry = null;
  for (const line of String(await git(["worktree", "list", "--porcelain"])).split("\n")) {
    if (line.startsWith("worktree ")) {
      entry = [line.slice("worktree ".length), null, false];
      entries.push(entry);
    } else if (line === "bare") {
      if (entry !== null) entry[2] = true;
    } else if (line.startsWith("branch ")) {
      if (entry !== null) entry[1] = line.slice("branch ".length);
    }
  }
  return entries;
}
async function rebaseHeadName(worktree, git = callGit) {
  for (const state of ["rebase-merge", "rebase-apply"]) {
    const args = ["-C", worktree, "rev-parse", "--path-format=absolute", "--git-path", `${state}/head-name`];
    try {
      return (await fs.readFile(String(await git(args)).trim(), "utf8")).trim();
    } catch {
      /* An absent rebase state file is not an error. */
    }
  }
  return null;
}
async function flowWorktree(flowId, git = callGit) {
  const branch = `refs/heads/flow-${flowId}`;
  const entries = await worktreeEntries(git);
  const found = entries.find(([, name]) => name === branch);
  if (found !== undefined) return found[0];
  const attached = new Set(entries.filter(([, name]) => name !== null).map(([dir]) => dir));
  for (const [dir, name] of entries)
    if (name === null && !attached.has(dir) && (await rebaseHeadName(dir, git)) === branch) return dir;
  return null;
}

async function boundRunId() {
  const runId = (await callOrca("orchestration", ["run-current", "--json"]))?.runId;
  if (!runId) throw new Error("no Run is bound to this terminal; bind_run first");
  return runId;
}

async function requiredFlowWorktree(flowId, git = callGit) {
  const worktree = await flowWorktree(flowId, git);
  if (worktree === null) throw new Error(`no worktree found for branch flow-${flowId}`);
  return worktree;
}

async function flowBranchLocation(flowId, git = callGit, mode) {
  // A missing local branch is not an error; check the remote next.
  if (await localBranchExists(`refs/heads/flow-${flowId}`, git)) return "local";
  if (!mode.pullRequests && !mode.origin) return null;
  const remote = await git(["ls-remote", "--heads", "origin", `flow-${flowId}`]);
  return String(remote).trim() === "" ? null : "remote";
}

export async function collectSnapshot(
  flowId,
  {
    gh = callGh,
    orca = callOrca,
    git = callGit,
    tracker,
    readRoutes = readAndParseRoutes,
    globalUsage = globalWorkerUsage,
  } = {},
) {
  const selectedTracker = tracker ?? trackerFor(gh, git);
  const { issue, flow } = await loadFlow(flowId, selectedTracker);
  const baseBranch = await resolveBaseBranch(flow, issue, { git, tracker: selectedTracker });
  const mode = await trackerMode(selectedTracker, { git });
  const state = designState(issue.comments);
  const progressComment = (issue.comments ?? []).find((comment) =>
    PROGRESS_MARKER_RE.test(
      String(comment?.body ?? "")
        .split("\n")[0]
        .trim(),
    ),
  );
  const sessions = await liveDesignSessions(flow, state.designSessions, flowId, { orca, git });
  const baseRevision = mode.baseRevision(baseBranch);
  const routeResult = await readRoutes();
  const [globalWorkers, current, tickets, log, pr] = await Promise.all([
    globalUsage({ orca, readRoutes: async () => routeResult }),
    orca("orchestration", ["run-current", "--json"]),
    fetchFlowTickets(flowId, selectedTracker, { body: true }),
    flowLog(flowId, baseBranch, git, baseRevision),
    selectedTracker.supportsPullRequests
      ? selectedTracker.findPullRequest(`flow-${flowId}`)
      : localPullRequest(flow, selectedTracker, git),
  ]);
  const run = current?.runId ? { id: current.runId } : null;
  const worktree = await flowWorktree(flowId, git);
  const [pendingGate, taskResult, workerList, terminalList] = await Promise.all([
    run === null
      ? null
      : orca("orchestration", ["gate-list", "--run", run.id, "--status", "pending", "--full", "--json"]),
    run === null ? null : orca("orchestration", ["task-list", "--run", run.id, "--full", "--json"]),
    run === null ? null : orca("orchestration", ["worker-list", "--run", run.id, "--json"]),
    worktree === null ? null : orca("terminal", ["list", "--worktree", `path:${worktree}`, "--json"]),
  ]);
  const now = Date.now();
  const tasks =
    run === null
      ? []
      : await withQuietTerminalTails(
          withWorkerState(flowTasks(flowId, taskResult), workerList, terminalList),
          workerList,
          { orca, now },
        );
  const workerCommits = parseWorkerCommits(log, flow.id);
  return {
    flow,
    tickets,
    reviews: parseReviewMarkers(issue.comments),
    progress: parseProgress(issue.comments),
    progressCommentId: progressComment?.id ?? null,
    awaitHumans: parseAwaitHumanMarkers(issue.comments),
    pendingGate: run === null ? null : pendingGateFrom(pendingGate),
    ...workerCommits,
    pr,
    supportsPullRequests: selectedTracker.supportsPullRequests,
    gateChoices: parseGateMarkers(issue.comments).filter((entry) => entry.choice !== undefined),
    retryIntents: parseRetryIntents(issue.comments),
    ...state,
    designSessions: sessions,
    lastEvent: null,
    routes: routeResult.routes,
    globalWorkers,
    run,
    tasks,
    worktree,
    baseBranch,
    now,
  };
}

async function liveDesignSessions(flow, sessions, flowId, { orca = callOrca, git = callGit } = {}) {
  if (flow.kind !== "feature" || flow.stage !== "design" || sessions.length === 0) return sessions;
  const worktree = await flowWorktree(flowId, git);
  if (worktree === null) return sessions;
  const live = liveHandles(await orca("terminal", ["list", "--worktree", `path:${worktree}`, "--json"]));
  return sessions.map((session) => ({ ...session, live: live.has(session.handle) }));
}

async function flowLog(flowId, baseBranch, git = callGit, baseRevision = `origin/${baseBranch}`) {
  return git([
    "log",
    `${baseRevision}..refs/heads/flow-${flowId}`,
    "--format=%h%x1f%s%x1f%B%x00",
  ]).catch((error) => {
    if (!/unknown revision or path not in the working tree/.test(error.message)) throw error;
    return "";
  });
}

function parseFlowLog(log) {
  return String(log ?? "")
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const [sha = "", subject = "", ...body] = entry.split("\x1f");
      return { sha: sha.trim(), subject: subject.trim(), body: body.join("\x1f") };
    });
}

export function parseWorkerCommits(log, flowId) {
  const commits = parseFlowLog(log);
  const bodies = commits.map(({ body }) => body).join("\0");
  return {
    commits: countFlowCommits(bodies, flowId),
    commitRefs: logNumbers(bodies, /#(\d+)/g),
    fixRounds: logNumbers(bodies, FIX_ROUND_RE),
    recentCommits: commits.slice(0, 3).map(({ sha, subject }) => ({ sha, subject })),
  };
}

function ticketsFromTracker(rows) {
  return (rows ?? []).map((row) => ({
    number: row.number,
    state: String(row.state ?? "").toLowerCase() === "closed" ? "closed" : "open",
    ...(row.url ? { url: row.url } : {}),
    ...(row.title ? { title: row.title } : {}),
    skipped: (row.labels ?? []).includes("flow:skipped"),
    human: (row.labels ?? []).includes("ready-for-human"),
    blockedBy: row.blockedBy ?? [],
    ...tradeoffTicketRound(row.body),
  }));
}

async function fetchFlowTickets(flowId, tracker = trackerFor(), { body = false } = {}) {
  return ticketsFromTracker(await tracker.listTickets(flowId, { body }));
}

function logNumbers(text, pattern) {
  return [...new Set([...text.matchAll(pattern)].map((match) => Number(match[1])))];
}

function countFlowCommits(log, flowId) {
  return log.split("\0").filter((body) => new RegExp(`#${flowId}([^0-9]|$)`).test(body)).length;
}



async function flowRunState(flowId, runList, worktree, orca) {
  if (worktree === null) return { handles: [], live: new Set(), liveRunIds: [] };
  const runIds = candidateRunIds(flowId, runList);
  const shows = await Promise.all(
    runIds.map((runId) => orca("orchestration", ["run-show", "--id", runId, "--full", "--json"])),
  );
  const terminals = await orca("terminal", ["list", "--worktree", `path:${worktree}`, "--json"]);
  const handles = liveCoordinatorHandles(shows, terminals);
  const live = liveHandles(terminals);
  return {
    handles,
    live,
    liveRunIds: runIds.filter((runId, index) => live.has(shows[index]?.run?.coordinator_handle)),
  };
}

async function flowRunContext(flowId, worktree, orca) {
  const runList = await orca("orchestration", ["run-list", "--limit", "100", "--json"]);
  return { runList, state: await flowRunState(flowId, runList, worktree, orca) };
}

async function pendingGate(runIds, orca) {
  for (const runId of runIds) {
    const gate = pendingGateFrom(
      await orca("orchestration", ["gate-list", "--run", runId, "--status", "pending", "--full", "--json"]),
    );
    if (gate !== null) return gate;
  }
  return null;
}

function pendingGateFrom(result) {
  const gate = (result?.gates ?? result ?? [])[0];
  return gate?.id ? { id: gate.id, question: gate.question ?? null, createdAt: timestamp(gate.created_at) } : null;
}

// Orca 的 --repo path: 是字符串精确匹配，git 返回的又是物理路径；
// 仓库经软链登记时先试直接路径，再用 realpath 对齐登记条目。没登记过返回 null。
async function orcaRepoArgument(root, { orca = callOrca } = {}) {
  const direct = `path:${root}`;
  try {
    await orca("repo", ["show", "--repo", direct, "--json"]);
    return direct;
  } catch (error) {
    if (error.code !== "repo_not_found" && !/repo_not_found/.test(String(error.message))) throw error;
  }
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    return null;
  }
  const repos = (await orca("repo", ["list", "--json"]))?.repos ?? [];
  for (const repo of repos) {
    const registered = repo?.path;
    if (typeof registered !== "string") continue;
    try {
      if (realpathSync(registered) === realRoot) return `path:${registered}`;
    } catch {
      /* 已不存在的登记条目跳过 */
    }
  }
  return null;
}

async function createWorktree(
  flowId,
  root,
  {
    fromMain = false,
    baseBranch = DEFAULT_BASE_BRANCH,
    mode,
    orca = callOrca,
    git = callGit,
  } = {},
) {
  if (fromMain) await syncBaseBranch(mode, { git, root, baseBranch });
  await orca(
    "worktree",
    [
      "create",
      "--repo",
      (await orcaRepoArgument(root, { orca })) ?? `path:${root}`,
      "--name",
      `flow-${flowId}`,
      "--branch",
      `flow-${flowId}`,
      "--base-branch",
      fromMain ? mode.baseRevision(baseBranch) : `flow-${flowId}`,
      ...(fromMain ? ["--issue", String(flowId)] : []),
      "--no-parent",
      "--json",
    ],
    { timeout: 300_000 },
  );
}

async function cleanupFlowTempDir(flow, git, checkout) {
  try {
    if (checkout === undefined && !flowTempRootExists()) return;
    await removeFlowTempDir({ checkout: checkout ?? await mainCheckout(git), flowId: flow.id });
  } catch {
    /* 临时目录清理尽力而为：失败不影响已完成的清理步骤。 */
  }
}

export async function cleanupMergedFlow(flow, worktree, { orca, tracker, git, checkout }) {
  const branch = `flow-${flow.id}`;
  const steps = [
    [
      "worktree rm",
      async () => {
        if (worktree !== null) await orca("worktree", ["rm", "--worktree", `path:${worktree}`, "--json"]);
      },
    ],
    [
      "删除本地分支",
      async () => {
        if ((await git(["branch", "--list", branch, "--format=%(refname:short)"])).trim() !== "")
          await git(["branch", "-D", branch]);
      },
    ],
    ...tracker.supportsPullRequests
      ? [[
          "删除远程分支",
          async () => {
            try {
              await git(["push", "origin", "--delete", branch]);
            } catch (error) {
              if (!/remote ref does not exist/i.test(error.message)) throw error;
            }
          },
        ]]
      : [],
    [
      "更新标签",
      async () => {
        await tracker.setLabels(flow.id, { add: "flow:done", remove: ["flow:ready"] });
      },
    ],
    [
      "关闭 issue",
      async () => {
        await tracker.closeIssue(flow.id);
      },
    ],
  ];
  let failure = null;
  for (const [step, run] of steps) {
    try {
      await run();
    } catch (error) {
      failure = `${step}：${String(error.message).split("\n")[0]}`;
      break;
    }
  }
  await cleanupFlowTempDir(flow, git, checkout);
  return failure === null ? { ok: true } : { error: failure };
}

function localMergeMessage(flow, tickets) {
  const skipped = (tickets ?? []).filter((ticket) => ticket.skipped);
  return [
    `${flow.title} (#${flow.id})`,
    "",
    `Refs #${flow.id}`,
    ...(skipped.length > 0 ? ["", "放下的票：", ...skipped.map((ticket) => `- #${ticket.number} ${ticket.title}`)] : []),
  ].join("\n");
}

async function localBaseBranch(flow, git, root) {
  if (flow.baseBranch) return flow.baseBranch;
  return detectDefaultBranch(git, {
    cwd: root,
    localFallback: !(await originExists(git, { cwd: root })),
  });
}

async function localMergeState(flow, git, root) {
  const baseBranch = await localBaseBranch(flow, git, root);
  try {
    await git(["merge-tree", "--write-tree", baseBranch, `flow-${flow.id}`], {
      cwd: root,
    });
    return "MERGEABLE";
  } catch (error) {
    if (error.code === 1 || /conflict/i.test(error.message)) return "CONFLICTING";
    throw error;
  }
}

async function localFlowMerged(flow, git, root) {
  const baseBranch = await localBaseBranch(flow, git, root);
  const branch = `refs/heads/flow-${flow.id}`;
  // 清理已删分支、后续步骤失败时，Flow 仍停在 ready：按已合并处理，复用补做清理。
  if (!(await localBranchExists(branch, git, { cwd: root }))) return flow.status === "ready";
  try {
    await git(["merge-base", "--is-ancestor", branch, `refs/heads/${baseBranch}`], { cwd: root });
    return true;
  } catch {
    /* squash 合并不会让 flow 分支成为 base 的祖先，继续比较树。 */
  }
  try {
    const trees = (await git(["rev-parse", `${branch}^{tree}`, `${baseBranch}^{tree}`], { cwd: root }))
      .trim()
      .split(/\s+/);
    return trees.length === 2 && trees[0] === trees[1];
  } catch {
    return false;
  }
}

async function localBranchExists(branch, git, options = {}) {
  try {
    await git(["show-ref", "--verify", "--quiet", branch], options);
    return true;
  } catch {
    return false;
  }
}

async function mergeLocalFlow(flow, tracker, { orca, git }) {
  const root = (await worktreeEntries(git))[0]?.[0] ?? process.cwd();
  const baseBranch = await localBaseBranch(flow, git, root);
  if (!(await localFlowMerged(flow, git, root))) {
    if ((await localMergeState(flow, git, root)) === "CONFLICTING")
      throw new Error(`Flow #${flow.id} 与 ${baseBranch} 冲突；下一步：/flow resume ${flow.id}`);
    const originalBranch = (await git(["branch", "--show-current"], { cwd: root })).trim();
    const status = (await git(["status", "--porcelain"], { cwd: root })).trim();
    if (status !== "")
      throw new Error(
        `主 checkout 有未提交或未跟踪改动，不能合并 Flow #${flow.id}；` +
          `下一步：先处理这些改动，再 /flow merge ${flow.id}`,
      );
    const message = localMergeMessage(flow, await fetchFlowTickets(flow.id, tracker));
    await git(["switch", baseBranch], { cwd: root });
    await git(["merge", "--squash", `flow-${flow.id}`], { cwd: root });
    const staged = (await git(["diff", "--cached", "--name-only"], { cwd: root })).trim();
    if (staged !== "") {
      try {
        await git(["commit", "--message", message], { cwd: root });
      } catch (error) {
        const commitError = String(error.message).split("\n")[0];
        const restoreErrors = [];
        try {
          await git(["reset", "--hard", "HEAD"], { cwd: root });
        } catch (restoreError) {
          restoreErrors.push(`reset：${String(restoreError.message).split("\n")[0]}`);
        }
        if (originalBranch !== "" && originalBranch !== baseBranch) {
          try {
            await git(["switch", originalBranch], { cwd: root });
          } catch (restoreError) {
            restoreErrors.push(`switch：${String(restoreError.message).split("\n")[0]}`);
          }
        }
        const restoreDetail = restoreErrors.length === 0 ? "" : `；恢复原状失败：${restoreErrors.join("；")}`;
        throw new Error(
          `提交被拒绝：${commitError}；处理后重跑 /flow merge ${flow.id}${restoreDetail}`,
        );
      }
    }
    if (originalBranch !== "" && originalBranch !== baseBranch)
      await git(["switch", originalBranch], { cwd: root });
  }
  const [tickets, worktree, remote] = await Promise.all([
    tracker.ticketSummary(flow.id),
    flowWorktree(flow.id, git),
    originExists(git, { cwd: root }),
  ]);
  const cleanup = await cleanupMergedFlow(flow, worktree, { orca, tracker, git, checkout: root });
  return [
    remote
      ? `已合并到本地 ${baseBranch}，需要时自己 push：git push origin ${baseBranch}`
      : `已合并到本地 ${baseBranch}`,
    flowStatusLine(flow, { tickets, pr: { state: "MERGED" }, cleanup }),
  ];
}

async function localPullRequest(flow, tracker, git) {
  const root = (await worktreeEntries(git))[0]?.[0] ?? process.cwd();
  const merged = await localFlowMerged(flow, git, root);
  return {
    number: flow.id,
    url: tracker.ref(flow.id),
    state: merged ? "MERGED" : "OPEN",
    isDraft: false,
    mergeable: merged ? "MERGEABLE" : await localMergeState(flow, git, root),
    statusCheckRollup: [],
    local: true,
  };
}

async function collectFlowRows(
  flows,
  {
    orca = callOrca,
    tracker,
    git = callGit,
    cleanup = true,
    globalUsage = globalWorkerUsage,
    readQueue = readQueued,
  } = {},
) {
  const runList = flows.some((flow) => flow.status === "active")
    ? await orca("orchestration", ["run-list", "--limit", "100", "--json"])
    : { runs: [] };
  const rows = [];
  for (const flow of flows)
    try {
      const [tickets, worktree] = await Promise.all([tracker.ticketSummary(flow.id), flowWorktree(flow.id, git)]);
      const info = { tickets };
      if (flow.status === "active") {
        const issue = await viewIssue(flow.id, tracker),
          state = designState(issue.comments);
        info.progress = parseProgress(issue.comments);
        const runState = await flowRunState(flow.id, runList, worktree, orca);
        const marker = parseAwaitHumanMarkers(issue.comments).at(-1);
        const humans = marker
          ? (await fetchFlowTickets(flow.id, tracker)).filter(
              (ticket) => marker.tickets.includes(ticket.number) && String(ticket.state).toLowerCase() !== "closed",
            )
          : [];
        info.pendingGate = await pendingGate(runState.liveRunIds, orca);
        info.humanTickets = humans;
        info.coordinatorOnline = runState.handles.length > 0;
        info.coordinatorHandle = runState.handles[0] ?? null;
        info.designSessionHandle =
          state.designSessions.filter((session) => runState.live.has(session.handle)).at(-1)?.handle ?? null;
        info.queuedMarker = worktree === null ? null : readQueue(worktree);
      } else {
        info.pr = tracker.supportsPullRequests
          ? await tracker.findPullRequest(`flow-${flow.id}`)
          : flow.status === "ready"
            ? await localPullRequest(flow, tracker, git)
            : null;
        if (cleanup && flow.status === "ready" && String(info.pr?.state ?? "").toUpperCase() === "MERGED")
          info.cleanup = await cleanupMergedFlow(flow, worktree, { orca, tracker, git });
      }
      const state = flowState(flow, info);
      rows.push({ flow, info, steps: state.steps, status: state.status, state });
    } catch (error) {
      rows.push({ flow, error: String(error.message).split("\n")[0], status: "query_failed" });
    }
  const queuedRows = rows.filter((row) => row.info?.queuedMarker != null);
  if (queuedRows.length > 0) {
    const usage = await globalUsage().catch(() => null);
    if (usage?.running != null && usage.limit != null) {
      const label = `全局排队中（Worker ${usage.running}/${usage.limit}）`;
      for (const row of queuedRows) row.info.globalQueueLabel = label;
    }
  }
  const flowStates = new Map(
    rows.map(({ flow, info, status, state }) => [flow.id, {
      status,
      description:
        status === "active" ? activeText(flow, info) : `${state?.description ?? "状态未知"}`.split(" → ")[0].split("：")[0],
    }]),
  );
  for (const row of rows) {
    if (row.info === undefined) continue;
    row.info.flowStates = flowStates;
    row.state = flowState(row.flow, row.info);
    row.steps = row.state.steps;
    row.status = row.state.status;
  }
  return rows;
}

export async function statusFlows(issues, io = {}) {
  const rows = await collectFlowRows(issues.map((issue) => flowFromIssue(issue.number, issue)), {
    ...io,
    tracker: io.tracker ?? trackerFor(io.gh ?? callGh, io.git ?? callGit),
  });
  return rows.map(({ flow, info, error }) =>
    error === undefined ? flowStatusLine(flow, info) : `#${flow.id}  ${flow.title}  查询失败：${error}`,
  );
}

export async function mergeFlow(flowId, { orca = callOrca, gh = callGh, git = callGit, tracker } = {}) {
  const selectedTracker = tracker ?? trackerFor(gh, git);
  const { issue, flow } = await loadFlow(flowId, selectedTracker);
  if (flow.kind === null) throw new Error(`Flow #${flowId} 不是 Flow issue`);
  if (flow.status === "active")
    throw new Error(`Flow #${flowId} 仍在运行，不能合并；下一步：等它到 flow:ready 后用 /flow merge ${flowId}`);
  if (flow.status !== "ready") throw new Error(`Flow #${flowId} 是 ${flow.status ?? "未知状态"}，不能合并`);
  if (!selectedTracker.supportsPullRequests) return mergeLocalFlow(flow, selectedTracker, { orca, git });
  // 合并是写操作：前置检查始终实时读 PR，不信任状态缓存。
  const pr = await selectedTracker.findPullRequest(`flow-${flowId}`, { fresh: true });
  if (pr === null) throw new Error(`Flow #${flowId} 未找到 PR，不能合并`);
  const { state, draft, mergeable, ci } = prPrecheck(pr);
  if (state !== "OPEN")
    throw new Error(
      state === "MERGED"
        ? `PR #${pr.number} 已合并；下一步：运行 /flow 完成清理：${pr.url}`
        : state === "CLOSED"
          ? `PR #${pr.number} 已关闭未合并；下一步：/flow resume ${flowId}：${pr.url}`
          : `PR #${pr.number} 不是 OPEN（${state || "未知"}）；下一步：查看 ${pr.url}`,
    );
  if (draft) throw new Error(`PR #${pr.number} 是 draft；下一步：先标记 ready，再 /flow merge ${flowId}：${pr.url}`);
  if (mergeable !== "MERGEABLE")
    throw new Error(
      mergeable === "CONFLICTING"
        ? `PR #${pr.number} 与 ${flow.baseBranch ?? DEFAULT_BASE_BRANCH} 冲突；下一步：/flow resume ${flowId}：${pr.url}`
        : `PR #${pr.number} mergeable=${mergeable}；下一步：稍后重试 /flow merge ${flowId}：${pr.url}`,
    );
  if (ci.status !== "green")
    throw new Error(
      ci.status === "failed"
        ? `CI 失败（${ciFailureSummary(pr)}）；下一步：/flow resume ${flowId}：${ci.url}`
        : `CI 进行中；下一步：稍后重跑 /flow merge ${flowId}：${ci.url}`,
    );
  await selectedTracker.mergePullRequest(pr.number);
  const [tickets, worktree] = await Promise.all([
    selectedTracker.ticketSummary(flowId),
    flowWorktree(flowId, git),
  ]);
  const cleanup = await cleanupMergedFlow(flow, worktree, { orca, tracker: selectedTracker, git });
  return [
    ...((pr?.statusCheckRollup ?? []).length === 0 ? [`PR #${pr.number} 无 CI，已通过前置检查`] : []),
    flowStatusLine(flow, { tickets, pr: { ...pr, state: "MERGED" }, cleanup }),
  ];
}

export async function collectStatus({
  orca = callOrca,
  gh = callGh,
  git = callGit,
  cleanup = true,
  numbered = true,
  cwd = process.cwd(),
  trackerSetting,
  globalUsage,
  readQueue,
} = {}) {
  const { numbered: renderNumbered, ...io } = {
    numbered,
    orca,
    gh,
    git,
    cleanup,
    cwd,
    trackerSetting,
    globalUsage,
    readQueue,
  };
  return renderStatusText(await statusModel(io), { numbered: renderNumbered });
}

export async function runStatusCommand(args = [], {
  status = statusModel,
  version = versionLabel,
  text = collectStatus,
  print = console.log,
  printError = console.error,
  setExitCode = (code) => {
    process.exitCode = code;
  },
  ...io
} = {}) {
  if (args.length === 1 && args[0] === "--json") {
    try {
      const model = await status({ ...io, cleanup: false, cwd: process.cwd() });
      const flowctlVersion = await version();
      print(JSON.stringify({ ...model, flowctlVersion }, null, 2));
    } catch (error) {
      printError(error.message);
      setExitCode(error?.code === "github_cooldown" ? 75 : 1);
    }
    return;
  }
  if (args[0] === "--json") throw new Error("usage: flowctl status [--json]");
  const lines = await text(io);
  for (const line of lines) print(line);
}

function emptyStatusModel(cooldown = null) {
  return {
    actions: [],
    running: [],
    unclaimed: { items: [], more: 0, mergeFirst: [], error: null },
    waiting: { items: [], more: 0, error: null },
    completed: [],
    cooldown,
    cache: null,
    throttle: null,
  };
}

async function watchIntervalMs({ routes, readRoutes = readAndParseRoutes } = {}) {
  try {
    const value = routes ?? (await readRoutes()).routes;
    return parseDurationMs(value?.watchInterval ?? "60s");
  } catch {
    return 60_000;
  }
}

function trackerMenuActions(recommendGithub) {
  return trackerMenu(null, { recommendGithub }).items.map((item) => {
    const text = `${item.text}${item.recommended ? "（推荐）" : ""} → ${item.command}`;
    return {
      flowId: null,
      tier: 1,
      status: "tracker_unset",
      text,
      ...splitActionText(text),
      command: item.command,
      link: null,
      index: null,
    };
  });
}

function withGithubThrottle(model, baseMs, now) {
  return {
    ...model,
    throttle: model.cooldown === null ? throttledInterval(baseMs, readGithubBudget({ now }), now) : null,
  };
}

async function cooldownStatusModel({ gh, git, cwd, io, cooldown, now }) {
  // 冷却中不发任何 GitHub 请求：只读 tracker-github 落盘的仓库快照，并标注数据年龄。
  const offlineTracker = createTracker("github", { cwd, gh, git, offline: true, now });
  const generatedAt = await offlineTracker.snapshotGeneratedAt().catch(() => null);
  if (generatedAt === null) return emptyStatusModel(cooldown);
  try {
    const model = await collectStatusModel(offlineTracker, { ...io, cleanup: false });
    return { ...model, cooldown, cache: { generatedAt }, throttle: null };
  } catch (error) {
    if (error?.code === "github_cooldown") return emptyStatusModel(cooldown);
    throw error;
  }
}

export async function statusModel({
  orca = callOrca,
  gh = callGh,
  git = callGit,
  cleanup = true,
  cwd = process.cwd(),
  tracker,
  trackerSetting,
  globalUsage,
  readQueue,
  now = Date.now,
  readRoutes = readAndParseRoutes,
  routes,
  stateDir,
  platform,
  release,
} = {}) {
  const updates = await statusUpdates({ orca, git, now, stateDir, platform, release });
  const setting = trackerSetting === undefined ? await readTrackerSetting({ cwd, git }) : trackerSetting;
  if (setting === null) {
    const actions = trackerMenuActions(await hasGithubRemote({ cwd, git }));
    actions.forEach((item, index) => {
      item.index = index + 1;
    });
    return { ...emptyStatusModel(), actions, updates };
  }
  const selectedTracker = tracker ?? createTracker(setting.kind, { cwd, gh, git, now });
  const io = { orca, git, cleanup, globalUsage, readQueue };
  if (selectedTracker.kind === "github") {
    const cooldown = readGithubCooldown({ now });
    if (cooldown !== null) {
      return {
        ...(await cooldownStatusModel({ gh, git, cwd, io, cooldown: { until: cooldown.until }, now })),
        updates,
      };
    }
    const baseMs = await watchIntervalMs({ routes, readRoutes });
    try {
      const model = await collectStatusModel(selectedTracker, io);
      return { ...withGithubThrottle({ ...model, cooldown: null, cache: null }, baseMs, now), updates };
    } catch (error) {
      if (error?.code !== "github_cooldown") throw error;
      return {
        ...(await cooldownStatusModel({ gh, git, cwd, io, cooldown: { until: error.until }, now })),
        updates,
      };
    }
  }

  const model = await collectStatusModel(selectedTracker, { orca, git, cleanup, globalUsage, readQueue });
  return { ...model, cooldown: null, cache: null, throttle: null, updates };
}

async function statusUpdates({ orca, git, now, stateDir, platform, release }) {
  try {
    return await versionOverview({ io: { orca, git, now, stateDir, platform, release } });
  } catch {
    return null;
  }
}

async function collectStatusModel(selectedTracker, { orca, git, cleanup, globalUsage, readQueue }) {
  let active, ready, open;
  [active, ready, open] = await Promise.all([
    ...["flow:active", "flow:ready"].map((label) => selectedTracker.listIssues({ state: "open", label })),
    selectedTracker
      .listIssues({ state: "open", withComments: true })
      .catch((error) => ({ error: String(error.message).split("\n")[0] })),
  ]);
  const issues = [...new Map([...active, ...ready].map((issue) => [issue.number, issue])).values()].sort(
    (left, right) => left.number - right.number,
  );
  const detailedOpenById = new Map((Array.isArray(open) ? open : []).map((entry) => [entry.number, entry]));
  const flows = issues.map((issue) => {
    const detailed = detailedOpenById.get(issue.number);
    if (detailed === undefined) return flowFromIssue(issue.number, issue);
    return flowFromIssue(issue.number, {
      ...issue,
      body: detailed.body,
      comments: detailed.comments,
    });
  });
  const rows = await collectFlowRows(flows, { orca, tracker: selectedTracker, git, cleanup, globalUsage, readQueue });
  const actions = [],
    running = [],
    completed = [];
  for (const row of rows) {
    const { flow, info, steps, error } = row;
    if (error !== undefined) {
      actions.push({
        flowId: flow.id,
        tier: 0,
        status: "query_failed",
        text: `#${flow.id} ${flow.title} 查询失败：${error}`,
        ...splitActionText(`#${flow.id} ${flow.title} 查询失败：${error}`),
        command: null,
        link: null,
        index: null,
      });
      if (flow.status === "active") running.push({
        flowId: flow.id,
        title: flow.title,
        kind: flow.kind,
        stage: flow.stage,
        stageStartedAt: null,
        tickets: { completed: 0, total: 0 },
        coordinator: "interrupted",
        hasAction: true,
      });
      continue;
    }
    actions.push(...steps.map((step) => actionModel(flow, step, row.status, info)));
    if (info.cleanup?.ok) completed.push(flowStatusLine(flow, info));
    if (flow.status === "active") running.push({
      flowId: flow.id,
      title: flow.title,
      kind: flow.kind,
      stage: flow.stage,
      stageStartedAt: stageStartTime(flow, info),
      tickets: {
        completed: Number(info.tickets?.completed ?? 0),
        total: Number(info.tickets?.total ?? 0),
      },
      coordinator: flow.stage === "design" && info.designSessionHandle ? "design" :
        info.coordinatorOnline ? "online" : "interrupted",
      ...(info.globalQueueLabel == null ? {} : { globalQueueLabel: info.globalQueueLabel }),
      hasAction: steps.length > 0,
    });
  }
  actions.sort((left, right) => left.tier - right.tier || left.flowId - right.flowId);
  const baseUnclaimed = Array.isArray(open) ? unclaimedIssues(open, { limit: Infinity }) : { items: [], more: 0 };
  const mergeFirst = rows.filter(({ status }) => status === "pr_open")
    .map(({ flow }) => flow.id).sort((left, right) => left - right);
  const openById = new Map((Array.isArray(open) ? open : []).map((entry) => [entry.number, entry]));
  const candidates = baseUnclaimed.items.map((item) => openById.get(item.number))
    .filter((entry) => entry !== undefined);
  const dependenciesByNumber = new Map(candidates.map((entry) => [entry.number, parseDependencies([
    entry.body, ...(entry.comments ?? []).map((comment) => comment?.body ?? comment ?? ""),
  ])]));
  const dependencyNumbers = [...new Set([...dependenciesByNumber.values()].flat())].sort((left, right) => left - right);
  const { states: dependencyStatus, error: waitingError } = await dependencyStates(dependencyNumbers, selectedTracker);
  const unresolvedDependency = (number) => {
    const state = dependencyStatus?.get(number);
    return state === undefined || state === null || state === "OPEN";
  };
  const hasUnresolvedDependency = (entry) =>
    (dependenciesByNumber.get(entry.number) ?? []).some((number) => unresolvedDependency(number));
  const availableEntries = candidates.filter((entry) => !hasUnresolvedDependency(entry));
  const waitingEntries = candidates.filter(hasUnresolvedDependency);
  const unclaimedItems = availableEntries.slice(0, 10).map((entry) => {
    const triage = labelNames(entry).includes("needs-triage");
    const command = mergeFirst.length > 0 ? null : `/flow #${entry.number}`;
    const label = `#${entry.number} ${entry.title}${triage ? "（待分诊）" : ""}`;
    const text = command === null ? label : `${label} → ${command}`;
    return {
      number: entry.number,
      title: entry?.title ?? "",
      triage,
      text,
      ...splitActionText(text),
      command,
      index: null,
    };
  });
  const waitingItems = waitingEntries.map((entry) => ({
    number: entry.number,
    title: entry.title,
    triage: labelNames(entry).includes("needs-triage"),
    waitingOn: (dependenciesByNumber.get(entry.number) ?? []).filter((number) => unresolvedDependency(number)),
  }));
  let index = 1;
  for (const item of actions) {
    if (item.command !== null || item.link !== null || keepsCleanupNumber(item)) item.index = index++;
  }
  for (const item of unclaimedItems) if (item.command !== null) item.index = index++;
  return {
    actions,
    running: running.sort((left, right) => left.flowId - right.flowId),
    unclaimed: {
      items: unclaimedItems,
      more: Math.max(0, availableEntries.length - 10),
      mergeFirst,
      error: Array.isArray(open) ? null : open.error,
    },
    waiting: {
      items: waitingItems.slice(0, 10),
      more: Math.max(0, waitingItems.length - 10),
      error: waitingError,
    },
    completed,
  };
}

function githubDataAgeMessage(cache, now) {
  const timestamp = Number(typeof now === "function" ? now() : now);
  const seconds = Math.max(0, Math.floor((timestamp - Number(cache?.generatedAt)) / 1000));
  if (seconds < 60) return `GitHub 数据 ${seconds} 秒前`;
  return `GitHub 数据 ${Math.floor(seconds / 60)} 分钟前`;
}

function githubThrottleClock(value) {
  return new Date(value).toLocaleTimeString("sv-SE", { hour12: false, hour: "2-digit", minute: "2-digit" });
}

function throttleIntervalText(intervalMs) {
  const seconds = Math.ceil(Number(intervalMs) / 1000);
  if (!Number.isFinite(seconds) || seconds < 1) return "?";
  return seconds < 60 ? `${seconds} 秒` : `${Math.ceil(seconds / 60)} 分钟`;
}

function githubThrottleMessage(throttle) {
  return `GitHub 额度偏低（${throttle.bucket} 剩 ${Math.floor(Number(throttle.percent))}%，` +
    `${githubThrottleClock(throttle.resetAt)} 重置），刷新放慢到每 ${throttleIntervalText(throttle.intervalMs)}`;
}

export function renderStatusText(model, { numbered = true, now = Date.now() } = {}) {
  const lines = [];
  if (model.cooldown != null) lines.push(githubCooldownMessage(model.cooldown));
  else if (model.throttle != null) lines.push(githubThrottleMessage(model.throttle));
  if (model.cache != null) lines.push(githubDataAgeMessage(model.cache, now));
  const itemLine = (item) => item.index !== null && numbered ? `${item.index}. ${item.text}` : item.text;
  const actionLine = (item) => {
    const text = item.progress === undefined
      ? item.text
      : item.text.replace(/^#(\d+) /, `#$1 ${item.progress} · `);
    return item.index !== null && numbered ? `${item.index}. ${text}` : text;
  };
  const updates = numberedUpdateItems(model);
  const actions = model.actions.filter((item) => keepsCleanupNumber(item) === false);
  if (nothingToHandle(actions, model.unclaimed, updates)) lines.push("无需操作");
  if (actions.length > 0) lines.push("需要你处理：", ...actions.map(actionLine));
  const running = model.running.filter((flow) => flow.hasAction === false)
    .map((flow) => `#${flow.flowId} stage:${flow.stage ?? "?"} 票 ${ticketProgress({ tickets: flow.tickets })}` +
      (flow.globalQueueLabel == null ? "" : ` · ${flow.globalQueueLabel}`));
  if (running.length > 0) lines.push(`运行中：${running.join("、")}`);
  if (model.unclaimed.items.length > 0 || model.unclaimed.error !== null) {
    lines.push(model.unclaimed.mergeFirst.length > 0
      ? `未接手 issue（先 /flow merge ${model.unclaimed.mergeFirst.join("、")} 再开，新 worktree 要基于最新 main）：`
      : "未接手 issue：");
    if (model.unclaimed.error !== null) lines.push(`查询失败：${model.unclaimed.error}`);
    lines.push(...model.unclaimed.items.map(itemLine));
    if (model.unclaimed.more > 0) lines.push(`另有 ${model.unclaimed.more} 个`);
  }
  if (model.waiting.items.length > 0 || model.waiting.error !== null) {
    lines.push("等待中：");
    if (model.waiting.error !== null) lines.push(`查询失败：${model.waiting.error}`);
    for (const item of model.waiting.items) {
      const waitingOn = item.waitingOn.map((number) => `#${number}`).join("、");
      const label = `#${item.number} ${item.title}${item.triage ? "（待分诊）" : ""}`;
      lines.push(`${label} → 等 ${waitingOn} 合并`);
    }
    if (model.waiting.more > 0) lines.push(`另有 ${model.waiting.more} 个`);
  }
  lines.push(...(model.completed ?? []));
  for (const item of updates) {
    lines.push(numbered && item.index !== null ? `${item.index}. ${item.text}` : item.text);
  }
  return lines;
}

function updateHintItems(updates) {
  if (updates === null || updates === undefined) return [];
  const items = [];
  const targets = [
    ["orca-workflow 有新版本", updates.workflow, false],
    ["面板插件有新版本", updates.plugin, true],
  ];
  for (const [title, target, isPlugin] of targets) {
    if (target?.upgradeCommand == null || target.newer?.length === 0) continue;
    if (isPlugin && target.location === "windows") continue;
    const text = `${title} ${target.latest ?? "未知"}（当前 ${target.current ?? "未知"}） → ${target.upgradeCommand}`;
    items.push({ text, command: target.upgradeCommand, ...splitActionText(text) });
  }
  return items;
}

function numberedUpdateItems(model) {
  const items = updateHintItems(model.updates);
  if (items.length === 0) return items;
  let next = 1;
  for (const item of [...(model.actions ?? []), ...(model.unclaimed?.items ?? [])]) {
    if (item?.index != null && Number.isInteger(item.index)) next = Math.max(next, item.index + 1);
  }
  return items.map((item, offset) => ({ ...item, index: next + offset }));
}

const localTime = (value = Date.now()) => new Date(value).toLocaleString("sv-SE", { hour12: false });

const WATCH_WIDTH_LIMIT = 40;
const WIDE_CHARACTER_RE = new RegExp(
  "[\\u1100-\\u115F\\u2329\\u232A\\u2E80-\\u303E\\u3041-\\u33FF\\u3400-\\u9FFF\\uA960-\\uA97F" +
    "\\uAC00-\\uD7A3\\uF900-\\uFAFF\\uFE10-\\uFE6F\\uFF00-\\uFF60\\uFFE0-\\uFFE6\\u{20000}-\\u{3FFFD}]",
  "u",
);
const WATCH_STAGE_NAMES = { design: "设计", diagnose: "诊断", implement: "实现", review: "审查", pr: "PR" };
const FEATURE_STAGE_KEYS = ["design", "implement", "review", "pr"];
const FIX_STAGE_KEYS = ["diagnose", "implement", "review", "pr"];
const COORDINATOR_LABELS = { online: "在线", interrupted: "已中断", design: "讨论中" };
const ANSI_COLORS = { red: 31, green: 32, yellow: 33, cyan: 36, grey: 90 };

export function displayWidth(text) {
  let width = 0;
  for (const character of String(text ?? "")) width += WIDE_CHARACTER_RE.test(character) ? 2 : 1;
  return width;
}

export function truncateDisplay(text, width) {
  const value = String(text ?? "");
  if (width <= 0) return "";
  if (displayWidth(value) <= width) return value;
  let kept = "", used = 0;
  for (const character of value) {
    const characterWidth = WIDE_CHARACTER_RE.test(character) ? 2 : 1;
    if (used + characterWidth > width - 1) break;
    kept += character;
    used += characterWidth;
  }
  return `${kept}…`;
}

const paint = (text, code, color) =>
  color === true && code != null && text !== "" ? `\x1b[${code}m${text}\x1b[0m` : text;
const watchClock = (value) => new Date(value).toLocaleTimeString("sv-SE", { hour12: false });
const numberedLabel = (item) => item.index !== null ? `${item.index}. ${item.label}` : item.label;
const titleWithSuffix = (item, width) => {
  const suffix = item.triage ? "（待分诊）" : "";
  const prefix = item.index != null ? `${item.index}. ` : "";
  const title = `${prefix}#${item.number} ${item.title ?? ""}`;
  const line = `${truncateDisplay(title, width - displayWidth(suffix))}${suffix}`;
  return displayWidth(line) <= width ? line : truncateDisplay(line, width);
};

function renderSegments(segments, width, color) {
  let remaining = width;
  const parts = [];
  for (const segment of segments) {
    if (remaining <= 0) break;
    const visible = truncateDisplay(segment.text, remaining);
    remaining -= displayWidth(visible);
    if (visible !== "") parts.push(paint(visible, segment.code, color));
  }
  return parts.join("");
}

function actionColor(action) {
  if (action.tier === 0 || ["pr_conflict", "pr_ci_failed", "cleanup_failed", "active"].includes(action.status))
    return ANSI_COLORS.red;
  if ([1, 3, 4].includes(action.tier)) return ANSI_COLORS.yellow;
  if (action.tier === 5) return ANSI_COLORS.grey;
  return null;
}

function actionLines(item, width, color) {
  const code = actionColor(item);
  const numbered = numberedLabel(item);
  const hintText = item.hint === null || item.hint === undefined ? null : String(item.hint);
  const labelWithoutHint = hintText === null ? numbered : numbered.endsWith(` → ${hintText}`)
    ? numbered.slice(0, numbered.length - hintText.length - 3)
    : numbered;
  const label = item.active === false && item.progress !== undefined && item.status !== "pr_open"
    ? labelWithoutHint.replace(/^(\d+\. #\d+) /, `$1 ${item.progress} · `)
    : labelWithoutHint;
  const lines = [paint(truncateDisplay(label, width), code, color)];
  if (hintText !== null) {
    lines.push(paint(truncateDisplay(`   ${hintText}`, width), code, color));
  }
  const target = item.command ?? item.link ?? item.action ?? null;
  if (target !== null) {
    const arrow = `   → ${target}`;
    const truncatable = item.command !== null || item.link === null;
    lines.push(paint(truncatable ? truncateDisplay(arrow, width) : arrow, code, color));
  }
  return lines;
}

function stageSegments(flow) {
  const keys = flow.kind === "fix" ? FIX_STAGE_KEYS : FEATURE_STAGE_KEYS;
  const current = keys.indexOf(flow.stage);
  const segments = [];
  keys.forEach((key, index) => {
    const state = index < current ? { text: "✓", code: ANSI_COLORS.green }
      : index === current ? { text: "●", code: ANSI_COLORS.cyan }
        : { text: "○", code: ANSI_COLORS.grey };
    if (index > 0) segments.push({ text: " ", code: null });
    segments.push(state, { text: WATCH_STAGE_NAMES[key] ?? key, code: null });
  });
  return segments;
}

function runningLines(flow, now, width, color, showCoordinator = true) {
  const lines = [truncateDisplay(`#${flow.flowId} ${flow.title}`, width)];
  const indent = " ".repeat(Math.min(2, width));
  lines.push(`${indent}${renderSegments(stageSegments(flow), width - indent.length, color)}`);
  const parts = [];
  if (flow.stage != null && Number.isFinite(flow.stageStartedAt)) {
    parts.push([{
      text: `${WATCH_STAGE_NAMES[flow.stage] ?? flow.stage} ${formatElapsed(now - flow.stageStartedAt)}`,
      code: null,
    }]);
  }
  const tickets = flow.tickets ?? {};
  const completed = Math.max(0, Number(tickets.completed ?? 0));
  const total = Math.max(0, Number(tickets.total ?? 0));
  if (flow.kind !== "fix" && total > 0) {
    if (total > 10) {
      parts.push([{ text: `票 ${completed}/${total}`, code: null }]);
    } else {
      parts.push([
        { text: "票 ", code: null },
        { text: "■".repeat(Math.min(completed, total)), code: ANSI_COLORS.green },
        { text: "□".repeat(Math.max(0, total - Math.min(completed, total))), code: ANSI_COLORS.grey },
        { text: ` ${completed}/${total}`, code: null },
      ]);
    }
  }
  if (showCoordinator) {
    parts.push([{
      text: COORDINATOR_LABELS[flow.coordinator] ?? String(flow.coordinator ?? ""),
      code: flow.coordinator === "interrupted" ? ANSI_COLORS.red : null,
    }]);
  }
  const segments = parts.flatMap((part, index) => index > 0 ? [{ text: " · ", code: null }, ...part] : part);
  if (parts.length > 0) lines.push(`${indent}${renderSegments(segments, width - indent.length, color)}`);
  if (flow.globalQueueLabel != null) lines.push(`${indent}${flow.globalQueueLabel}`);
  return lines;
}

export function renderWatch(model, { now = Date.now(), interval = "60s", color = false, columns } = {}) {
  const width = Number.isFinite(columns) && columns > 0 ? Math.min(columns, WATCH_WIDTH_LIMIT) : WATCH_WIDTH_LIMIT;
  const lines = [];
  if (model.cooldown != null) lines.push(githubCooldownMessage(model.cooldown));
  else if (model.throttle != null) lines.push(githubThrottleMessage(model.throttle));
  if (model.cache != null) lines.push(githubDataAgeMessage(model.cache, now));
  lines.push(paint(truncateDisplay(`Watch ${watchClock(now)} · 每 ${interval} 刷新`, width), ANSI_COLORS.grey, color));
  const grey = (text) => paint(truncateDisplay(text, width), ANSI_COLORS.grey, color);
  const group = (title, count, code) => [paint(truncateDisplay(`【${title} ${count}】`, width), code, color)];
  const groups = [];
  const updates = numberedUpdateItems(model);
  if (nothingToHandle(model.actions, model.unclaimed, updates)) {
    groups.push(["无需操作"]);
  }
  if (model.actions.length > 0) {
    const count = model.actions.filter((action) => action.status !== "query_failed").length;
    const body = group("需要你处理", count, ANSI_COLORS.yellow);
    for (const action of model.actions) body.push(...actionLines(action, width, color));
    groups.push(body);
  }
  if (model.running.length > 0) {
    const body = group("运行中", model.running.length, ANSI_COLORS.cyan);
    const queryFailedFlows = new Set(model.actions.filter((action) => action.status === "query_failed")
      .map((action) => action.flowId));
    for (const flow of model.running) {
      body.push(...runningLines(flow, now, width, color, !queryFailedFlows.has(flow.flowId)));
    }
    groups.push(body);
  }
  if (model.unclaimed.items.length > 0 || model.unclaimed.error !== null) {
    const body = group("未接手", model.unclaimed.items.length, null);
    if (model.unclaimed.mergeFirst.length > 0) {
      body.push(grey(`  先 /flow merge ${model.unclaimed.mergeFirst.join("、")} 再开`));
    }
    if (model.unclaimed.error !== null) {
      body.push(paint(truncateDisplay(`查询失败：${model.unclaimed.error}`, width), ANSI_COLORS.red, color));
    }
    for (const item of model.unclaimed.items) {
      body.push(paint(titleWithSuffix(item, width), null, color));
      if (item.command !== null) body.push(paint(truncateDisplay(`   → ${item.command}`, width), null, color));
    }
    if (model.unclaimed.more > 0) body.push(grey(`另有 ${model.unclaimed.more} 个`));
    groups.push(body);
  }
  if (model.waiting.items.length > 0 || model.waiting.error !== null) {
    const body = group("等待中", model.waiting.items.length, ANSI_COLORS.grey);
    if (model.waiting.error !== null) {
      body.push(grey(`查询失败：${model.waiting.error}`));
    }
    for (const item of model.waiting.items) {
      body.push(paint(titleWithSuffix(item, width), ANSI_COLORS.grey, color));
      body.push(grey(`  等 ${item.waitingOn.map((number) => `#${number}`).join("、")} 合并`));
    }
    if (model.waiting.more > 0) body.push(grey(`另有 ${model.waiting.more} 个`));
    groups.push(body);
  }
  if (updates.length > 0) {
    const body = [paint(truncateDisplay("【可升级】", width), ANSI_COLORS.yellow, color)];
    for (const item of updates) {
      body.push(paint(truncateDisplay(numberedLabel(item), width), null, color));
      body.push(paint(truncateDisplay(`   → ${item.command}`, width), null, color));
    }
    groups.push(body);
  }
  for (const body of groups) lines.push("", ...body);
  return lines;
}

function nothingToHandle(actions, unclaimed, updates) {
  return actions.length === 0 && unclaimed.items.length === 0
    && unclaimed.error === null && updates.length === 0;
}

export async function watchStatus({
  now = Date.now,
  readRoutes = readAndParseRoutes,
  stdout = process.stdout,
  ...io
} = {}) {
  const { routes } = await readRoutes();
  return renderWatch(await statusModel({ ...io, cleanup: false, routes, now }), {
    now: now(),
    interval: routes.watchInterval,
    color: stdout.isTTY === true && !process.env.NO_COLOR,
    columns: stdout.columns,
  });
}

async function stopFlow(flowId, { orca = callOrca, gh = callGh, git = callGit } = {}) {
  const tracker = trackerFor(gh, git);
  const { issue, flow } = await loadFlow(flowId, tracker);
  if (flow.kind === null) throw new Error(`Flow #${flowId} 不是 Flow issue`);
  if (flow.status !== "active" && flow.status !== "ready")
    throw new Error(`Flow #${flowId} 是 ${flow.status ?? "未知状态"}，不能 stop`);
  const worktree = await flowWorktree(flowId, git);
  const { runList, state } = await flowRunContext(flowId, worktree, orca);
  // Close the Coordinator first so it cannot react to its Workers being stopped.
  const handles = state.handles;
  for (const handle of handles) await orca("terminal", ["close", "--terminal", handle, "--tab", "--json"]);
  const workers = await stopFlowWorkers(flowId, runList, worktree, orca);
  const remove = ["flow:active", "flow:ready"].filter((label) =>
    (issue.labels ?? []).some((entry) => (entry.name ?? entry) === label),
  );
  await tracker.setLabels(flowId, { add: "flow:stopped", remove });
  const coordinator = handles.length > 0 ? "已关闭 Coordinator" : "Coordinator 不在线";
  return (
    `Flow #${flowId} 已停止：停了 ${workers} 个 Worker，${coordinator}，` +
    `worktree ${worktree ?? "未找到"} 仍保留`
  );
}

async function stopFlowWorkers(flowId, runList, worktree, orca) {
  const workers = await flowWorkers(flowId, runList, worktree, orca);
  for (const worker of workers) {
    await orca("orchestration", ["worker-stop", "--dispatch", String(worker.dispatchId), "--json"]);
  }
  return workers.length;
}

async function flowWorkers(flowId, runList, worktree, orca) {
  const workers = [];
  for (const runId of candidateRunIds(flowId, runList)) {
    workers.push(...workersToStop(await orca("orchestration", ["worker-list", "--run", runId, "--json"]), worktree));
  }
  return workers;
}

export async function stopFlows(flowId, io = {}) {
  if (flowId !== null && flowId !== undefined) return [await stopFlow(flowId, io)];
  const issues = await trackerFor(io.gh ?? callGh, io.git ?? callGit)
    .listIssues({ state: "open", label: "flow:active" });
  if (issues.length === 0) return ["没有进行中的 Flow"];
  if (issues.length === 1) return [await stopFlow(issues[0].number, io)];
  return [...(await statusFlows(issues, io)), "有多个进行中的 Flow，请用 /flow stop <ID> 指定"];
}

async function resumeRoutesLines(text) {
  if (text !== undefined && text !== null) return String(text).split("\n");
  const file = routesFilePath();
  try {
    return (await fs.readFile(file, "utf8")).split("\n");
  } catch (error) {
    return [`cannot read Route table ${file}: ${error.message}`];
  }
}

export async function resumeFlow(
  flowId,
  {
    orca = callOrca, gh = callGh, git = callGit, launch = launchCoordinator,
    preflight: prepare = preflight, trackerSetting, tracker,
  } = {},
) {
  const setting = trackerSetting === undefined ? await readTrackerSetting({ cwd: process.cwd(), git }) : trackerSetting;
  if (setting === null) {
    await refuseMissingTracker({ git });
    return [];
  }
  const { routes, root, text } = await prepare();
  const selectedTracker = tracker ?? createTracker(setting.kind, { cwd: root, gh, git });
  const { issue, flow } = await loadFlow(flowId, selectedTracker);
  const mode = await trackerMode(selectedTracker, { git, cwd: root });
  const worktree = await flowWorktree(flowId, git);
  const branch = await flowBranchLocation(flowId, git, mode);
  const pr = flow.status === "ready"
    ? selectedTracker.supportsPullRequests
      ? await selectedTracker.findPullRequest(`flow-${flowId}`)
      : await localPullRequest(flow, selectedTracker, git)
    : null;
  const { runList, state } = await flowRunContext(flowId, worktree, orca);
  const handles = state.handles;
  const refused = resumePlan({
    flow,
    pr,
    coordinatorHandles: handles,
    worktree,
    branch,
    baseBranch: flow.baseBranch,
    supportsPullRequests: mode.pullRequests,
  });
  if (refused.refuse) throw new Error(refused.refuse);
  const baseBranch = await resolveBaseBranch(flow, issue, { root, git, tracker: selectedTracker });
  const plan = resumePlan({
    flow,
    pr,
    coordinatorHandles: handles,
    worktree,
    branch,
    baseBranch,
    supportsPullRequests: mode.pullRequests,
  });

  if (plan.worktree === "remote")
    await git(["fetch", "origin", `refs/heads/flow-${flowId}:refs/heads/flow-${flowId}`], { timeout: 120_000 });
  if (plan.worktree !== "keep")
    await createWorktree(flowId, root, {
      fromMain: plan.worktree === "main",
      baseBranch,
      mode,
      orca,
      git,
    });
  const nextWorktree = await requiredFlowWorktree(flowId, git);
  const workers = await stopFlowWorkers(flowId, runList, nextWorktree, orca);

  await selectedTracker.setLabels(flowId, { add: plan.labels.add, remove: plan.labels.remove });
  await launch(flowId, issue.url, nextWorktree, routes);
  const origin =
    { keep: "保留", branch: "从本地分支重建", remote: "从远程分支重建" }[plan.worktree] ?? `从 ${baseBranch} 重建`;
  const stage = plan.labels.add.find((label) => label.startsWith("stage:"))?.slice("stage:".length) ?? flow.stage;
  return [
    `Flow ID: ${flowId}`,
    `Worktree: ${nextWorktree}（${origin}）`,
    `Stage: ${stage ?? "?"}`,
    `Workers stopped: ${workers}`,
    ...(plan.warning ? [`Warning: ${plan.warning}`] : []),
    "Routes:",
    ...(await resumeRoutesLines(text)),
    "Coordinator 已在 Orca 标签页启动，本会话到此结束",
  ];
}

export async function execDispatch(flowId, action, { tracker = trackerFor() } = {}) {
  const { issue, flow } = await loadFlow(flowId, tracker);
  const checkout = await mainCheckout();
  const baseBranch = await resolveBaseBranch(flow, issue, { root: checkout, tracker });
  const mode = await trackerMode(tracker, { git: callGit });
  const baseRevision = mode.baseRevision(baseBranch);
  if (action.rebase === true && !mode.pullRequests && mode.origin)
    await syncBaseBranch(mode, { git: callGit, root: await mainCheckout(callGit), baseBranch });
  const { routes: configuredRoutes } = await readAndParseRoutes();
  const route = action.route ?? configuredRoutes.routes[action.stage];
  if (route === undefined) throw new Error(`no Route for stage ${action.stage}`);
  const runId = await boundRunId();
  const worktree = await requiredFlowWorktree(flowId);
  const workerLimit = configuredRoutes.maxWorkers ?? null;
  const slot = await reserveDispatchSlot({ flowId, worktree, workerLimit });
  if (slot.queued !== null) return slot.queued;
  let receipt;
  try {
    const template = dispatchTemplate(action);
    const skipped =
      action.stage === "pr" && action.rebase !== true && action.ciFix !== true && flow.kind === "feature"
        ? (await fetchFlowTickets(flowId))
            .filter((ticket) => ticket.skipped)
            .map((ticket) => `#${ticket.number}`)
            .join("、")
        : "无";
    const rendered = renderDispatchSpec(
      await fs.readFile(path.join(SKILL_DIR, "stages", template), "utf8"),
      dispatchTemplateValues(flowId, issue, action, {
        repo: await repositoryReference(worktree),
        worktree,
        skipped,
        baseBranch,
        baseRevision,
        ticketReference: action.ticket === undefined ? undefined : tracker.ref(action.ticket),
        fetchStep: mode.origin ? `git fetch origin ${baseBranch}` : "没有 origin，跳过 fetch",
        pushStep: tracker.supportsPullRequests
          ? `git push --force-with-lease origin flow-${flowId}`
          : "不要 push：文件模式从不 push",
      }),
    );
    const reminderPrefix = action.reminder === undefined ? "" : `${action.reminder}\n\n`;
    const retryPrefix =
      `这是第 ${action.attempt} 次尝试。上一次失败：${action.previous}。` +
      "工作区里可能留有上一次的改动，先看 git status / git log 再接着做。";
    const title = dispatchTitle(flowId, action);
    const base =
      action.attempt > 1
        ? `${reminderPrefix}${retryPrefix}\n\n${rendered}`
        : `${reminderPrefix}${rendered}`;
    const spec = await withDispatchTempDir(flowId, title, base, { checkout });
    const args = ["worker-start", "--run", runId, ...routeArgs(route)];
    args.push("--worktree", `path:${worktree}`, "--task-title", title, "--spec-file", "-", "--json");
    try {
      receipt = parseWorkerReceipt(await callOrca("orchestration", args, { input: spec, timeout: 120_000 }));
    } catch (error) {
      if (/timed out/i.test(error.message)) throw error;
      return rejectDispatch(runId, title, error, route);
    }
  } finally {
    await releaseDispatchReservation(slot);
    await clearQueued(worktree);
  }
  return {
    runId: receipt.runId,
    taskId: receipt.taskId,
    dispatchId: receipt.dispatchId,
    say:
      action.findingsRound !== undefined
        ? `第 ${action.findingsRound} 轮审查 findings 修复使用 ${formatRoute(route)}`
        : action.ticket === undefined
          ? `本 Stage（${action.stage}）使用 ${formatRoute(route)}`
          : `票 #${action.ticket} 使用 ${formatRoute(route)}`,
  };
}

async function rejectDispatch(runId, title, error, route) {
  const existing = (
    (await callOrca("orchestration", ["task-list", "--run", runId, "--full", "--json"])).tasks ?? []
  ).find((task) => (task.task_title ?? task.title) === title);
  const taskId =
    existing && !["completed", "failed"].includes(existing.status)
      ? String(existing.id)
      : pickId(
          await callOrca("orchestration", [
            "task-create",
            "--run",
            runId,
            "--task-title",
            title,
            "--spec",
            "派发被 Orca 拒绝",
            "--json",
          ]),
          "task",
        );
  await callOrca("orchestration", [
    "task-update",
    "--id",
    taskId,
    "--status",
    "failed",
    "--result",
    `派发被 Orca 拒绝：${error.message}`,
    "--json",
  ]);
  return { rejected: true, say: `派发被 Orca 拒绝（${formatRoute(route)}）：${error.message}` };
}

async function launchTerminal(route, worktree, prompt) {
  const args = [
    "launch",
    ...routeArgs(route),
    "--surface",
    "terminal",
    "--worktree",
    `path:${worktree}`,
    "--prompt",
    prompt,
    "--json",
  ];
  const env = { ...process.env };
  delete env.ORCA_TERMINAL_HANDLE;
  return callOrca("agent", args, { env, timeout: 120_000 });
}

async function execLaunchDesign(flowId, action) {
  const issue = await viewIssue(flowId);
  const runId = await boundRunId();
  const worktree = await requiredFlowWorktree(flowId);
  const checkout = await mainCheckout();
  const route = action.route ?? (await readAndParseRoutes()).routes.routes.design;
  const values = dispatchTemplateValues(flowId, issue, action, {
    repo: await repositoryReference(worktree),
    worktree,
  });
  Object.assign(values, { RUN_ID: runId, REASON: action.reason });
  const rendered = renderDispatchSpec(await fs.readFile(path.join(SKILL_DIR, "stages", "design.md"), "utf8"), values);
  const spec = await withDispatchTempDir(flowId, "design", rendered, { checkout });
  const handle = (await launchTerminal(route, worktree, spec))?.outcome?.handle;
  if (!handle) throw new Error("agent launch receipt has no result.outcome.handle");
  await trackerFor().addComment(
    flowId,
    `<!-- flow:design-session handle=${handle} reason=${action.reason} -->\nDesign session 已启动（${action.reason}）`,
  );
  return { handle, say: `Design session 已在 Orca 标签页启动（${formatRoute(route)}），请到该标签页参与讨论` };
}

async function execCloseTicket(flowId, action) {
  const issue = await viewIssue(flowId);
  const tracker = trackerFor();
  const flow = flowFromIssue(flowId, issue);
  const baseBranch = await resolveBaseBranch(flow, issue, { tracker });
  const baseRevision = await baseLogRevision(flow, baseBranch, { tracker });
  const commit = (
    await callGit([
      "log",
      `${baseRevision}..refs/heads/flow-${flowId}`,
      "--format=%H",
      "-E",
      "--grep",
      `#${action.ticket}([^0-9]|$)`,
    ])
  )
    .split("\n")
    .filter(Boolean)[0];
  if (commit === undefined) throw new Error(`flow-${flowId} 上没有引用 #${action.ticket} 的提交，按 Worker 失败处理`);
  await trackerFor().closeIssue(action.ticket, {
    comment: `已由 flow-${flowId} 的提交 ${commit.slice(0, 10)} 完成（Flow #${flowId}）`,
  });
  return { ticket: action.ticket, commit, say: `票 #${action.ticket} 已关闭（${commit.slice(0, 10)}）` };
}

async function execStopWorker(flowId, action) {
  const runId = await boundRunId();
  const worktree = await flowWorktree(flowId);
  const [workers, terminals] = await Promise.all([
    callOrca("orchestration", ["worker-list", "--run", runId, "--json"]),
    worktree === null ? null : callOrca("terminal", ["list", "--worktree", `path:${worktree}`, "--json"]),
  ]);
  const state = withWorkerState([{ id: String(action.taskId), status: "active" }], workers, terminals)[0];
  const now = Date.now();
  const [stateWithTail] = await withQuietTerminalTails([state], workers, { now });
  const fatal = fatalProviderReason(stateWithTail, now) !== null;
  const reason = stalledReason(stateWithTail, now);
  if (reason === null) return { say: "Worker 又有输出了，继续等待" };
  const dispatchId = action.dispatchId ?? state.dispatchId;
  if (!dispatchId) throw new Error(`task ${action.taskId} has no dispatchId`);
  const screen = String((stateWithTail.tail || stateWithTail.screen) ?? "")
    .trimEnd()
    .split(/\r?\n/)
    .slice(-5)
    .join("\n");
  await stopAndFailTask({
    taskId: String(action.taskId),
    dispatchId: String(dispatchId),
    reason,
    fatal,
    screen,
  });
  return { say: `任务 ${action.taskId} 判定 ${fatal ? "fatal-provider" : "stalled"}（${reason}），已停止，按失败处理` };
}

async function stopAndFailTask({ taskId, dispatchId, reason, fatal, screen, orca = callOrca }) {
  await orca("orchestration", ["worker-stop", "--dispatch", String(dispatchId), "--json"]).catch(() => {});
  const safeScreen = redactLongTokens(screen);
  await orca("orchestration", [
    "task-update",
    "--id",
    String(taskId),
    "--status",
    "failed",
    "--result",
    `${fatal ? "fatal-provider" : "stalled"}：${reason}；屏幕末尾：${safeScreen}`,
    "--json",
  ]);
}

function redactLongTokens(text) {
  return String(text ?? "").replace(/[A-Za-z0-9_-]{24,}/g, "***");
}

function pickId(result, kind) {
  const value = result?.[`${kind}Id`] ?? result?.id ?? result?.[kind]?.id;
  if (value === undefined || value === null || value === "") throw new Error(`${kind} receipt has no id`);
  return String(value);
}

async function execOpenGate(flowId, action) {
  const runId = await boundRunId();
  const taskId = pickId(
    await callOrca("orchestration", [
      "task-create",
      "--run",
      runId,
      "--task-title",
      `flow-${flowId} gate ${action.kind === "failure" ? "failure" : `round=${action.round}`}`,
      "--spec",
      action.question,
      "--json",
    ]),
    "task",
  );
  const gateId = pickId(
    await callOrca("orchestration", [
      "gate-create",
      "--task",
      taskId,
      "--question",
      action.question,
      "--options",
      JSON.stringify((action.options ?? []).map((option) => option.label)),
      "--json",
    ]),
    "gate",
  );
  return { gateId, say: "已开 Gate，请在本标签页回复" };
}

export async function execResolveGate(
  flowId,
  action,
  { gh = callGh, tracker = trackerFor(gh), collect = collectSnapshot, orca = callOrca } = {},
) {
  const snapshot = await collect(flowId);
  const plan = resolveGatePlan(snapshot, action.choice);
  if (plan.error !== undefined) throw new Error(plan.error);
  if (plan.stale === true) {
    await orca("orchestration", [
      "gate-resolve",
      "--id",
      String(plan.gateId),
      "--resolution",
      plan.resolution,
      "--json",
    ]);
    return { say: plan.say };
  }
  const gate = plan.gate,
    choice = plan.choice;
  if (choice === "retry" || choice === "reroute") {
    const configured = await readAndParseRoutes();
    const route = configured.routes.routes[gate.routeKey];
    const workerLimit = configured.routes.maxWorkers ?? null;
    // 只有设了 Worker 上限才可能全局排队；此时先把选择记成 Flow 进度，名额满也不会丢。未设上限时不写。
    if (workerLimit !== null) {
      await tracker.addComment(flowId, retryIntentComment(snapshot.run?.id, gate.retry, choice));
    }
    await orca("orchestration", ["gate-resolve", "--id", String(gate.gateId), "--resolution", choice, "--json"]);
    const dispatch = await execDispatch(flowId, { ...gate.retry, route }, { tracker });
    return {
      choice,
      ...dispatch,
      say: dispatch.queued || dispatch.rejected
        ? dispatch.say
        : `已按 ${formatRoute(route)} 重新派发（第 ${gate.retry.attempt} 次）`,
    };
  }
  await orca("orchestration", ["gate-resolve", "--id", String(gate.gateId), "--resolution", choice, "--json"]);
  if (gate.kind === "review") {
    const tickets = snapshot.tickets ?? [];
    const existing = plan.ticket === undefined ? undefined : findTradeoffTicket(tickets, flowId, gate.round);
    const created =
      plan.ticket === undefined || existing !== undefined ? null : await tracker.createIssue(plan.ticket);
    const ticket = existing?.number ?? created?.number ?? null;
    const ticketUrl = existing?.url ?? created?.url ?? null;
    const comment = ticketUrl === null ? plan.comment : `${plan.comment}\n人工票：${ticketUrl}`;
    await tracker.addComment(flowId, comment);
    if (ticket !== null) {
      return { choice, ticket, say: plan.say };
    }
    if (choice === "pr") {
      if (!tracker.supportsPullRequests) return execFinish(flowId);
      await execSetStage(flowId, "pr");
    }
    if (choice !== "stop") return { choice, say: plan.say };
  }
  if (choice === "skip") {
    const numbers = skipCascade(snapshot.tickets ?? [], gate.ticket);
    for (const number of numbers) await tracker.setLabels(number, { add: "flow:skipped" });
    return {
      choice,
      say: `已放下票 #${numbers[0]}${
        numbers.length > 1
          ? `（连带 ${numbers
              .slice(1)
              .map((number) => `#${number}`)
              .join("、")}）`
          : ""
      }，其他票继续`,
    };
  }
  await tracker.setLabels(flowId, { add: "flow:stopped", remove: ["flow:active"] });
  return { choice, say: `用户选择：停止，Flow #${flowId} 已停止` };
}

export async function execCreateHumanTicket(
  flowId,
  action,
  { gh = callGh, tracker = trackerFor(gh), collect = collectSnapshot } = {},
) {
  const snapshot = await collect(flowId);
  const existing = findTradeoffTicket(snapshot.tickets ?? [], flowId, action.round);
  const created = existing === undefined ? await tracker.createIssue(action.ticket) : null;
  const ticketUrl = existing?.url ?? created?.url;
  if (ticketUrl !== undefined) await tracker.addComment(flowId, humanTicketComment(action, ticketUrl));
  if (existing !== undefined)
    return { ticket: existing.number, say: `人工票已存在：#${existing.number}，Flow 继续等它完成` };
  return { ticket: created.number, say: `已建人工票 #${created.number}，Flow 会等它完成后再审查一轮` };
}

async function execNotifyHuman(flowId, action) {
  const snapshot = await collectSnapshot(flowId);
  const tickets = snapshot.tickets ?? [];
  const blockedBy = Object.fromEntries(
    (action.tickets ?? []).map((number) => [number, blockedByHumans(tickets, [{ number }])]),
  );
  const body = renderAwaitHumanComment({ tickets: action.tickets, blockedBy });
  await trackerFor().addComment(flowId, body);
  return { tickets: action.tickets, say: `已在 Flow #${flowId} 提醒你完成人工票` };
}

async function execSetStage(flowId, stage) {
  const issue = await viewIssue(flowId);
  const remove = labelNames(issue).filter((name) => name.startsWith("stage:") && name !== `stage:${stage}`);
  await trackerFor().setLabels(flowId, { add: `stage:${stage}`, remove });
  // Design is over once implement starts; a tab the user already closed is fine.
  if (stage === "implement")
    for (const { handle } of designState(issue.comments).designSessions) {
      await callOrca("terminal", ["close", "--terminal", handle, "--tab", "--json"]).catch(() => {});
    }
  return { stage, report: await writeProgress(flowId) };
}

async function execChangeRequest(flowId, action) {
  const { issue, flow } = await loadFlow(flowId);
  if (flow.kind !== "feature" || flow.status !== "active" || flow.stage !== "implement") {
    throw new Error(`只能在功能 Flow 的实现阶段改需求（当前 stage:${flow.stage}）`);
  }
  const text = String(action?.text ?? "").trim();
  if (!text) throw new Error("change_request 需要 text");
  await trackerFor().addComment(
    flowId,
    `${CHANGE_REQUEST_MARKER}\n用户原话：\n\n${text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n")}`,
  );
  const { report } = await execSetStage(flowId, "design");
  return { stage: "design", say: "已记下新需求，Flow 回到 stage:design，将重开 Design session 修订规格和票", report };
}

async function execFinish(flowId) {
  const tracker = trackerFor();
  const pr = tracker.supportsPullRequests ? await tracker.findPullRequest(`flow-${flowId}`) : null;
  const report = await writeProgress(flowId, { done: true }); // before flow:ready, which observers treat as final
  await tracker.setLabels(flowId, { add: "flow:ready", remove: ["flow:active"] });
  // The PR Worker's tab outlives its report, and worker-stop is a no-op once settled: close the tab.
  await callOrca("orchestration", ["run-list", "--limit", "100", "--json"])
    .then(async (runList) => {
      const worktree = await flowWorktree(flowId);
      for (const { terminal } of await flowWorkers(flowId, runList, worktree, callOrca)) {
        if (terminal) await callOrca("terminal", ["close", "--terminal", terminal, "--tab", "--json"]).catch(() => {});
      }
    })
    .catch(() => {});
  console.log(
    JSON.stringify({
      finished: true,
      say: tracker.supportsPullRequests
        ? `Flow #${flowId} 已开 PR ${pr?.url ?? "（未找到）"}，标为 flow:ready，Coordinator 退出`
        : `Flow #${flowId} 已完成，标为 flow:ready，Coordinator 退出`,
      report,
    }),
  );
  // Without --terminal Orca closes the worktree's active tab, not the caller's.
  const self = process.env.ORCA_TERMINAL_HANDLE;
  if (self) await callOrca("terminal", ["close", "--terminal", self, "--tab", "--json"]).catch(() => {});
  return null;
}

async function executeAction(flowId, action) {
  const handlers = {
    bind_run: async (id) => {
      const issue = await viewIssue(id);
      return {
        runId: parseRunReceipt(
          await callOrca("orchestration", ["run-create", "--objective", `flow-${id}: ${issue.title}`, "--json"]),
        ).runId,
      };
    },
    dispatch: execDispatch,
    stop_worker: execStopWorker,
    open_gate: execOpenGate,
    resolve_gate: execResolveGate,
    create_human_ticket: execCreateHumanTicket,
    notify_human: execNotifyHuman,
    launch_design: execLaunchDesign,
    close_ticket: execCloseTicket,
    set_stage: (id, value) => execSetStage(id, value.stage),
    change_request: execChangeRequest,
    finish: execFinish,
    reply: async (id, value) => {
      await callOrca("orchestration", ["reply", "--id", String(value.messageId), "--body-file", "-", "--json"], {
        input: String(value.text ?? ""),
      });
      return { messageId: value.messageId, replied: true };
    },
  };
  if (Object.hasOwn(handlers, action?.type)) return handlers[action.type](flowId, action);
  throw new Error(`exec action not implemented: ${action?.type ?? "(missing type)"}`);
}

async function writeProgress(flowId, { done = false } = {}) {
  const snapshot = await collectSnapshot(flowId);
  const { body, text } = progressReport(snapshot, snapshot.progress, { done });
  const tracker = trackerFor();
  const commentId = tracker.supportsPullRequests
    ? Number(String(snapshot.progress?.commentUrl ?? "").match(/(?:issues\/comments\/|issuecomment-)(\d+)/)?.[1])
    : snapshot.progressCommentId ?? null;
  if (tracker.supportsPullRequests ? commentId > 0 : commentId !== null) await tracker.editComment(commentId, body);
  else await tracker.addComment(flowId, body);
  return text;
}

function flowIdArgument(value) {
  const flowId = Number(value);
  if (!Number.isInteger(flowId) || flowId <= 0) throw new Error(`invalid Flow ID: ${value ?? "(missing)"}`);
  return flowId;
}

async function printLines(lines) {
  for (const line of await lines) console.log(line);
}

function reportCooldownCliError(error) {
  console.error(error.message);
  process.exitCode = 75;
}

async function runExec(flowId, actionJson) {
  try {
    const action = JSON.parse(actionJson ?? "");
    const result = await executeAction(flowId, action);
    if (result !== null) console.log(JSON.stringify(result));
  } catch (error) {
    if (error?.code === "github_cooldown") {
      reportCooldownCliError(error);
      return;
    }
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}

const WORKER_DONE_ESCALATION_RE =
  /ended its turn without sending worker_done for task "[^"\n]+"\s*\((task_[A-Za-z0-9]+)\)/;
const DISPATCH_ID_RE = /dispatch:(ctx_[A-Za-z0-9]+)/;
// Orca 的 escalation：「Last output:」后先是一行反引号，内容之后可能有收尾反引号或「Full output: …」行。
function escalationLastOutput(text) {
  const start = text.indexOf("Last output:");
  if (start === -1) return "";
  const body = text.slice(start + "Last output:".length).split(/\r?\nFull output:/)[0];
  return body.split(/\r?\n/).filter((line) => !/^\s*`{1,3}\s*$/.test(line)).join("\n").trim();
}

const NEEDS_INPUT_BORDER_RE = /^[\s`═─━╌┄┅┉=_~*·-]+$/;
function needsInputDialog(text) {
  const start = text.indexOf("Last output:");
  if (start === -1) return "";
  const body = text.slice(start + "Last output:".length).split(/\r?\nFull output:/)[0];
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.trim() !== "" && !NEEDS_INPUT_BORDER_RE.test(line));
  return lines.slice(-15).join("\n");
}

function needsInputNotice(flowId, message) {
  const payload = messagePayload(message);
  const text = String(message?.text ?? message?.body ?? "");
  const task = /running task "([^"\n]+)"/.exec(text)?.[1];
  const terminal = payload?.handle ?? message?.from_handle ?? message?.from ?? "未知";
  const summary = payload?.approval?.summary;
  const dialog = summary === undefined || summary === null
    ? needsInputDialog(text)
    : [summary.detail, summary.reason].filter(Boolean).join("\n");
  return [
    `Flow #${flowId} 的 Worker 卡在确认弹窗，等你处理。`,
    `终端：${terminal}${task === undefined ? "" : `（任务 "${task}"）`}`,
    "弹窗内容：",
    dialog,
    "请到该终端选择；处理后 Worker 会自动继续。",
  ].join("\n");
}

function isNeedsInputMessage(message) {
  return message?.kind === "needs_input" ||
    (message?.type === "escalation" && messagePayload(message)?.stopReason === "needs-input");
}

function withNeedsInputNotices(flowId, messages) {
  return messages.map((message) =>
    isNeedsInputMessage(message)
      ? { ...message, kind: "needs_input", notice: needsInputNotice(flowId, message) }
      : message
  );
}

async function currentFlowTasks(flowId, orca) {
  const runId = (await orca("orchestration", ["run-current", "--json"]))?.runId;
  if (!runId) return null;
  return flowTasks(flowId, await orca("orchestration", ["task-list", "--run", runId, "--full", "--json"]));
}

async function suppressFatalEscalations(flowId, messages, { orca = callOrca } = {}) {
  if (!messages.some((message) => message?.type === "escalation")) return messages;
  let tasks;
  try {
    tasks = await currentFlowTasks(flowId, orca);
  } catch {
    return messages;
  }
  const owned = new Set((tasks ?? []).map((task) => String(task.id)));
  const kept = [];
  for (const message of messages) {
    const text = String(message?.text ?? "");
    const match = message?.type === "escalation" ? WORKER_DONE_ESCALATION_RE.exec(text) : null;
    const taskId = match?.[1];
    const dispatchId = match === null ? null : DISPATCH_ID_RE.exec(text)?.[1] ?? null;
    const lastOutput = match === null ? "" : escalationLastOutput(text);
    const reason = lastOutput === "" ? null : fatalProviderMatch(lastOutput);
    if (taskId === undefined || !owned.has(taskId) || dispatchId === null || reason === null) {
      kept.push(message);
      continue;
    }
    await stopAndFailTask({ taskId, dispatchId, reason, fatal: true, screen: lastOutput, orca });
  }
  return kept;
}

export async function runWait(
  flowId,
  {
    tracker = trackerFor(),
    view = viewIssue,
    readRoutes = readAndParseRoutes,
    progress = writeProgress,
    wait = waitWithHumanTickets,
    print = console.log,
    now = Date.now,
    check = null,
    globalUsage = globalWorkerUsage,
    readQueue = readQueued,
    markQueue = markQueued,
    worktree = null,
    random = Math.random,
    sleep = delay,
    waitMs = null,
    orca = callOrca,
  } = {},
) {
  flowIdArgument(flowId);
  if (waitMs !== null && (!Number.isInteger(waitMs) || waitMs <= 0))
    throw new Error(`invalid waitMs: ${waitMs} (expected a positive integer)`);
  const waitLimitMs = waitMs === null ? WAIT_LIMIT_MS : Math.min(waitMs, WAIT_LIMIT_MS);
  const waitCheck = check ?? (async (segmentMs) => {
    const checkArgs = ["orchestration", "check", "--wait", "--timeout-ms", String(segmentMs), "--json"];
    const run = await retryTransient(() => runProcess("orca", checkArgs, { timeoutMs: segmentMs + 60_000 }));
    if (run.signal === "SIGINT" || run.code === 130) return { type: "interrupted" };
    if (run.code !== 0)
      throw new Error(
        [run.stderr, run.stdout].filter(Boolean).join("\n").trim() || `orchestration check failed (exit ${run.code})`,
      );
    const result = parseCheckOutput(run.stdout);
    return result.type === "messages" ? result : { type: "timeout" };
  });
  const timestamp = now();
  const cooldown = tracker.kind === "github" ? readGithubCooldown({ now: () => timestamp }) : null;
  if (cooldown !== null) {
    const result = await waitCheck(Math.min(cooldown.until - timestamp, waitLimitMs));
    if (result.type === "messages") {
      const messages = await suppressFatalEscalations(flowId, result.messages, { orca });
      if (messages.length === 0) return print(JSON.stringify({ type: "timeout" }));
      const noticed = withNeedsInputNotices(flowId, messages);
      return print(JSON.stringify({ type: "messages", messages: noticed }));
    }
    if (result.type === "interrupted") return print(JSON.stringify(result));
    return print(JSON.stringify({ type: "timeout" }));
  }
  const issue = await view(flowId);
  const previous = parseProgress(issue.comments);
  const { routes } = await readRoutes();
  const intervalMs = parseDurationMs(routes.reportInterval);
  const reportDue = async () =>
    print(JSON.stringify({ type: "report_due", report: await progress(flowId) }));
  const remaining = reportWaitMs(previous?.reportedAt, intervalMs, now());
  if (remaining <= 0) return reportDue();
  const queueWorktree = worktree ?? await flowWorktree(flowId);
  const globallyQueued = queueWorktree !== null && readQueue(queueWorktree) !== null;
  const marker = parseAwaitHumanMarkers(issue.comments).at(-1);
  const watchTickets = globallyQueued || marker === undefined
    ? []
    : await awaitedHumanTickets(
      flowId,
      marker.tickets,
      (id) => fetchFlowTickets(id, tracker),
    );
  const timeoutMs = Math.min(remaining, waitLimitMs);
  const humanThrottle = tracker.kind === "github"
    ? throttledInterval(HUMAN_TICKET_POLL_MS, readGithubBudget({ now }), now)
    : null;
  const result = globallyQueued
    ? await waitGlobalQueue({
        flowId,
        worktree: queueWorktree,
        intervalMs,
        previous,
        globalUsage,
        check: waitCheck,
        markQueue,
        random,
        sleep,
        now,
        timeoutMs,
      })
    : await wait({
        humanTickets: watchTickets,
        timeoutMs,
        check: waitCheck,
        checkTickets: async (tickets) => {
          // 人工票可能在网页上被关闭：每次轮询都重开一轮变化检测，而不是沿用本进程的快照。
          await tracker.resetRound?.();
          return (await fetchFlowTickets(flowId, tracker)).filter((entry) => tickets.includes(entry.number));
        },
        pollIntervalMs: humanThrottle?.intervalMs ?? HUMAN_TICKET_POLL_MS,
        sleep,
      });
  if (result.type === "messages") {
    const messages = await suppressFatalEscalations(flowId, result.messages, { orca });
    if (messages.length === 0) return print(JSON.stringify({ type: "timeout" }));
    const noticed = withNeedsInputNotices(flowId, messages);
    return print(
      JSON.stringify({ type: "messages", messages: noticed, report: await progress(flowId) }),
    );
  }
  if (result.type === "interrupted" || result.reason === "human_ticket_closed") {
    return print(JSON.stringify(result));
  }
  if (reportWaitMs(previous?.reportedAt, intervalMs, now()) <= 0) return reportDue();
  print(JSON.stringify({ type: "timeout" }));
}

export async function awaitedHumanTickets(flowId, tickets, fetch = fetchFlowTickets) {
  try {
    const states = await fetch(flowId);
    return tickets.filter((number) =>
      states.some((ticket) => ticket.number === number && ticket.state === "open" && !ticket.skipped),
    );
  } catch {
    return tickets;
  }
}

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function runWatchLoop({
  readRoutes = readAndParseRoutes,
  status = watchStatus,
  sleep = delay,
  print = console.log,
  now = Date.now,
} = {}) {
  const intervalMs = parseDurationMs((await readRoutes()).routes.watchInterval);
  for (;;) {
    try {
      print(`\x1b[2J\x1b[H${(await status()).join("\n")}`);
    } catch (error) {
      print(`\x1b[2J\x1b[H${localTime()} 查询失败：${String(error.message).split("\n")[0]}`);
    }
    const throttle = throttledInterval(intervalMs, readGithubBudget({ now }), now);
    await sleep(throttle?.intervalMs ?? intervalMs);
  }
}

async function runVerify(base = "HEAD") {
  const git = async (...args) => (await callGit(args, { cwd: REPO_ROOT })).split("\n").filter(Boolean);
  const paths = [
    ...(await git("diff", "--name-only", base)),
    ...(await git("ls-files", "--others", "--exclude-standard")),
  ];
  const layers = verifyLayers(paths, (await git("diff", base, "--", "skills/flow/flowctl.mjs")).join("\n"));
  const local = verifyTestPaths(layers);
  const background = [
    ...layers.tryStages.map((stage) => `npm run try -- ${stage}`),
    ...(layers.smoke ? ["npm run smoke"] : []),
  ];
  for (const dir of local) {
    console.log(`verify: node --test ${dir}`);
    if (spawnSync(process.execPath, ["--test", dir], { cwd: REPO_ROOT, stdio: "inherit" }).status !== 0)
      process.exitCode = 1;
  }
  const route = background.length > 0 ? (await readAndParseRoutes()).routes.routes.coordinator : null;
  if (background.length > 0) {
    await launchTerminal(
      route,
      REPO_ROOT,
      verifyRunnerPrompt(REPO_ROOT, background),
    );
    console.log(`verify: ${background.join(" → ")} → 后台 Orca 标签页（逐个运行）`);
  }
  if (local.length + background.length === 0) console.log("verify: nothing to run");
}

function preflightFailure(message, fix) {
  return Object.assign(new Error(message), { fix });
}

function routeInitFix() {
  const flowctl = path.join(SKILL_DIR, "flowctl.mjs");
  return `run node ${flowctl} setup (recommended); or ask the user to pick a Route preset ` +
    `and run: node ${flowctl} routes init <preset> [--codex-model <id>]`;
}

function routeSetFix(stage, route, { effortUnsupported = false } = {}) {
  const flowctl = path.join(SKILL_DIR, "flowctl.mjs");
  const agent = effortUnsupported ? route.agent : "<agent>";
  const model = effortUnsupported ? route.model : "<model>";
  const effort = effortUnsupported ? "" : " [effort]";
  return `run: node ${flowctl} routes set ${stage} ${agent} ${model}${effort} ` +
    `(list choices: node ${flowctl} routes menu --json)`;
}

async function assertSymlink(link, label) {
  try {
    const stats = await fs.lstat(link);
    if (stats.isSymbolicLink()) {
      await fs.stat(link);
      return;
    }
  } catch {
    /* fall through */
  }
  throw preflightFailure(
    `${label} is not a valid symlink: ${link}`,
    "rerun install.sh from the orca-workflow repository",
  );
}

async function symlinkTarget(target) {
  let stats;
  try {
    stats = await fs.lstat(target);
  } catch {
    return null;
  }
  return stats.isSymbolicLink() ? await fs.readlink(target) : false;
}

const isDirectory = (target) => fs.stat(target).then((stats) => stats.isDirectory());
const directoryExists = (target) => isDirectory(target).catch(() => false);

async function upstreamWarning() {
  try {
    const upstream = Object.fromEntries(
      (await fs.readFile(path.join(REPO_ROOT, "UPSTREAM"), "utf8"))
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")).trim(), line.slice(line.indexOf("=") + 1).trim()]),
    );
    const installed = await mattpocockSource();
    const checkout = installed?.source === "checkout",
      version = installed?.version ?? "unknown";
    const sha = installed?.gitCommitSha ?? "unknown";
    const actual = checkout ? sha : `${version} (${sha})`;
    const expected = checkout ? upstream.gitCommitSha : `${upstream.version} (${upstream.gitCommitSha})`;
    const source = checkout ? " checkout" : "";
    return actual === expected
      ? null
      : `mattpocock-skills${source} ${actual} differs from UPSTREAM ${expected}; smoke-test before relying on it`;
  } catch (error) {
    return `cannot verify mattpocock-skills version: ${error.message}`;
  }
}

async function mattpocockPlugin() {
  const file = path.join(process.env.HOME ?? "", ".claude", "plugins", "installed_plugins.json");
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const metadata = parseJson(text);
  const entries = metadata?.plugins?.["mattpocock-skills@mattpocock"];
  const plugin = Array.isArray(entries) ? entries[0] : entries;
  if (!plugin?.installPath) throw new Error(`cannot read installPath for mattpocock-skills@mattpocock from ${file}`);
  return { ...plugin, source: "plugin" };
}

async function mattpocockSource({ includeSha = true } = {}) {
  const plugin = await mattpocockPlugin();
  if (plugin) return plugin;
  const checkout = path.join(process.env.HOME ?? "", ".agents", "mattpocock-skills");
  if (await directoryExists(checkout)) {
    let gitCommitSha = "unknown";
    if (includeSha) {
      try {
        gitCommitSha = (await callGit(["rev-parse", "HEAD"], { cwd: checkout, env: gitEnvironment() })).trim();
      } catch {
        /* preflight reports the unknown sha */
      }
    }
    return { installPath: checkout, gitCommitSha, source: "checkout" };
  }
  const upstream =
    (await fs.readFile(path.join(REPO_ROOT, "UPSTREAM"), "utf8")).match(/^gitCommitSha=(.+)$/m)?.[1] ?? "unknown";
  throw missingMattpocockSourceFailure(checkout, upstream, null);
}

const MATTPCCOCK_SOURCE_URL = "https://github.com/mattpocock/skills";
const MATTPCCOCK_CLONE_TIMEOUT_MS = 300_000;

async function mattpocockUpstreamSha() {
  return (await fs.readFile(path.join(REPO_ROOT, "UPSTREAM"), "utf8")).match(/^gitCommitSha=(.+)$/m)?.[1] ?? null;
}

function missingMattpocockSourceFailure(checkout, upstream, reason) {
  const error = preflightFailure(
    `no mattpocock-skills source: Claude plugin registry and ${checkout} are both missing`,
    `install the Claude plugin, or run: git clone ${MATTPCCOCK_SOURCE_URL} "${checkout}" ` +
      `&& git -C "${checkout}" checkout ${upstream}`,
  );
  if (reason !== null) error.message = `${error.message}: ${reason}`;
  return error;
}

async function cloneMattpocockSource({ git, stdout, upstreamSha }) {
  const home = process.env.HOME ?? "";
  const checkout = path.join(home, ".agents", "mattpocock-skills");
  const temporary = path.join(home, ".agents", `mattpocock-skills.tmp-${process.pid}`);
  const upstream = upstreamSha === undefined ? await mattpocockUpstreamSha() : upstreamSha;
  try {
    if (!upstream) throw new Error("UPSTREAM has no gitCommitSha");
    await fs.mkdir(path.dirname(temporary), { recursive: true });
    await git(["clone", MATTPCCOCK_SOURCE_URL, temporary], {
      env: gitEnvironment(),
      timeout: MATTPCCOCK_CLONE_TIMEOUT_MS,
    });
    await git(["checkout", upstream], {
      cwd: temporary,
      env: gitEnvironment(),
      timeout: MATTPCCOCK_CLONE_TIMEOUT_MS,
    });
    await fs.rename(temporary, checkout);
    stdout.write(`create: ${checkout}（mattpocock-skills @ ${upstream.slice(0, 7)}）\n`);
    return { installPath: checkout, gitCommitSha: upstream, source: "checkout" };
  } catch (error) {
    await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
    throw missingMattpocockSourceFailure(checkout, upstream ?? "unknown", error.message);
  }
}

async function installSymlink(source, target) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const current = await symlinkTarget(target);
  if (current === null) {
    console.log(`create: ${target} -> ${source}`);
  } else if (current === false) {
    throw new Error(`refusing to overwrite real file or directory: ${target}`);
  } else if (current === source) {
    return console.log(`skip: ${target}`);
  } else {
    console.log(`update: ${target} -> ${source}`);
    await fs.unlink(target);
  }
  await fs.symlink(source, target);
}

const INSTALL_TRACKER_PROMPT = "选择默认 Tracker：1. 文件 Tracker（不用 GitHub，推荐）  2. GitHub  3. 先跳过";
const INSTALL_TRACKER_REMINDER = "还没选 Tracker：在仓库里运行 /flow tracker 选择 GitHub 或文件 Tracker";

async function configureInstallTracker({ stdin = process.stdin, stdout = process.stdout, git = callGit } = {}) {
  if (stdin.isTTY !== true) {
    stdout.write(`${INSTALL_TRACKER_REMINDER}\n`);
    return;
  }
  stdout.write(`${INSTALL_TRACKER_PROMPT}\n`);
  let choice = null;
  for await (const chunk of stdin) {
    choice = String(chunk).trim();
    break;
  }
  if (choice === "1" || choice === "2") {
    const kind = choice === "1" ? "files" : "github";
    await git(["config", "--global", "flow.tracker", kind]);
    stdout.write(`Tracker：${trackerDisplayName(kind)}（全局）\n`);
    return;
  }
  stdout.write(`${INSTALL_TRACKER_REMINDER}\n`);
}

export async function runInstall(
  args = [],
  { stdin = process.stdin, stdout = process.stdout, git = callGit, platform = process.platform, upstreamSha } = {},
) {
  if (args.length > 0) throw new Error("usage: flowctl install");
  if (platform === "win32")
    throw preflightFailure(
      "native Windows is not supported: run install inside a WSL2 distribution (see docs/setup/windows.md)",
      "follow docs/setup/windows.md",
    );
  const flowSource = path.join(REPO_ROOT, "skills", "flow");
  if (!(await isDirectory(flowSource))) throw new Error(`missing skill directory: ${flowSource}`);
  let source;
  try {
    source = await mattpocockSource({ includeSha: false });
  } catch (error) {
    if (!String(error.message).startsWith("no mattpocock-skills source:")) throw error;
    source = await cloneMattpocockSource({ git, stdout, upstreamSha });
  }
  if (!(await directoryExists(source.installPath))) {
    throw new Error(`mattpocock-skills source directory does not exist: ${source.installPath}`);
  }
  const home = process.env.HOME ?? "";
  for (const scope of [".claude", ".agents"])
    await installSymlink(flowSource, path.join(home, scope, "skills", "flow"));
  for (const name of MATTPCCOCK_SKILLS) {
    const root = path.join(source.installPath, "skills");
    const candidates = (await fs.readdir(root, { withFileTypes: true })).map((category) =>
      path.join(root, category.name, name),
    );
    const exists = await Promise.all(candidates.map(directoryExists));
    const skill = candidates[exists.indexOf(true)] ?? null;
    if (skill === null) throw new Error(`missing mattpocock skill: ${name} under ${root}/*`);
    await installSymlink(skill, path.join(home, ".agents", "skills", name));
  }
  const routes = routesFilePath();
  if (
    await fs
      .lstat(routes)
      .then(() => true)
      .catch(() => false)
  ) {
    console.log(`skip: ${routes}`);
  } else {
    console.log(`Route table not created: ${routes}`);
    console.log(`[人工] ${routeInitFix()}`);
  }
  await configureInstallTracker({ stdin, stdout, git });
}

async function removeOwnedSymlink(target, owned) {
  const current = await symlinkTarget(target);
  if (current === null) return console.log(`skip (missing): ${target}`);
  if (current === false) return console.log(`skip (not a symlink): ${target}`);
  if (!owned(current)) return console.log(`skip (not owned): ${target}`);
  await fs.unlink(target);
  console.log(`remove: ${target}`);
}

async function runUninstall(args = []) {
  if (args.length > 0) throw new Error("usage: flowctl uninstall");
  const plugin = await mattpocockPlugin();
  const home = process.env.HOME ?? "";
  const flowSource = path.join(REPO_ROOT, "skills", "flow");
  const sources = [path.join(home, ".agents", "mattpocock-skills")];
  if (plugin) sources.push(path.resolve(path.dirname(path.dirname(plugin.installPath))));
  for (const scope of [".claude", ".agents"])
    await removeOwnedSymlink(path.join(home, scope, "skills", "flow"), (source) => source === flowSource);
  for (const name of MATTPCCOCK_SKILLS) {
    await removeOwnedSymlink(path.join(home, ".agents", "skills", name), (source) =>
      sources.some((root) => source.startsWith(`${root}${path.sep}`)),
    );
  }
  console.log(`Route table kept: ${routesFilePath()}`);
}

// 用户仓库的主克隆：`git worktree list --porcelain` 的第一项永远是主工作树。
// 与 mainCheckout 取的是同一份第一项；区别：bare 主仓或取不到时返回 null，
// 由调用方（preflight）回退到 --show-toplevel，而 mainCheckout 不识别 bare、取不到时回退 REPO_ROOT。
async function userRepositoryMainCheckout(git = callGit) {
  const [main] = await worktreeEntries(git);
  return main !== undefined && !main[2] ? main[0] : null;
}

async function preflight() {
  const tracker = trackerFor();
  try {
    await callOrca("agent", ["installed", "--json"]);
  } catch (error) {
    throw preflightFailure(`orca is unavailable or not running: ${error.message}`, "install/start Orca and retry");
  }
  try {
    await tracker.check();
  } catch (error) {
    throw preflightFailure(error.message, error.fix);
  }
  if (!tracker.supportsPullRequests) {
    const version = String(await callGit(["--version"])).trim();
    const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
    const supported = match !== null &&
      (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 38));
    if (!supported)
      throw preflightFailure(
        `${version} does not support git merge-tree --write-tree`,
        "升级 Git 到 2.38 或更高（需要支持 git merge-tree --write-tree）",
      );
  }
  const home = process.env.HOME ?? "";
  await assertSymlink(path.join(home, ".claude", "skills", "flow"), "Claude flow skill");
  for (const name of ["flow", ...MATTPCCOCK_SKILLS]) {
    await assertSymlink(path.join(home, ".agents", "skills", name), `agent skill ${name}`);
  }
  let routes, text;
  try {
    ({ routes, text } = await readAndParseRoutes());
  } catch (error) {
    if (error.code === "ENOENT") {
      throw preflightFailure(`Route table missing: ${routesFilePath()}`, routeInitFix());
    }
    const fix = "fix the Route table, or run: " +
      `node ${SKILL_DIR}/flowctl.mjs routes set <stage> <agent> <model> [effort]`;
    throw preflightFailure(error.message, fix);
  }
  let catalog;
  try {
    const agents = [...new Set(ROUTE_STAGES.map((stage) => routes.routes[stage]?.agent).filter(Boolean))];
    catalog = await fetchRoutesCatalog(callOrca, { strict: true, requiredAgents: agents });
  } catch (error) {
    throw preflightFailure(`cannot read the Orca model catalog: ${error.message}`, "start Orca and retry");
  }
  for (const stage of ROUTE_STAGES) {
    const route = routes.routes[stage];
    try {
      validateRoute(route, catalog);
    } catch (error) {
      throw preflightFailure(
        `route ${stage}: ${error.message}`,
        routeSetFix(stage, route, {
          effortUnsupported: route.effort !== undefined && error.message.includes("does not support effort"),
        }),
      );
    }
  }
  const root = (await userRepositoryMainCheckout(callGit)) ??
    (await callGit(["rev-parse", "--show-toplevel"])).trim();
  for (const key of ["user.name", "user.email"])
    if (!(await callGit(["config", key]).catch(() => "")).trim())
      throw preflightFailure(
        "git identity is not configured",
        "run: git config --global user.name <name> && git config --global user.email <email>",
      );
  if (tracker.supportsPullRequests) {
    const origin = (await callGit(["remote", "get-url", "origin"]).catch(() => "")).trim();
    let originUrl;
    try { originUrl = new URL(origin); } catch {}
    if (origin.startsWith("https://") && !originUrl?.password) {
      const helper = (await callGit(["config", "--get-urlmatch", "credential.helper", origin]).catch(() => "")).trim();
      const safeOrigin = origin.replace(/^https:\/\/[^/@]+@/, "https://");
      if (!helper) throw preflightFailure(`git has no credential helper for ${safeOrigin}`, "run: gh auth setup-git");
    }
  }
  if ((await orcaRepoArgument(root)) === null) {
    await callOrca("repo", ["add", "--path", root, "--json"]);
    console.log(`preflight: registered Orca repo ${root}`);
  }
  for (const name of await tracker.ensureLabels(FLOW_LABELS))
    console.log(`preflight: created label ${name}`);
  const warning = await upstreamWarning();
  if (warning) console.error(`warning: ${warning}`);
  return { routes, root, text };
}

async function launchCoordinator(flowId, issueUrl, worktree, routes) {
  const route = routes.routes.coordinator;
  const routesFile = process.env.FLOW_ROUTES_FILE;
  const prefix = routesFile ? `FLOW_ROUTES_FILE="${routesFile}" ` : "";
  const flowctl = `${prefix}node "${SKILL_DIR}/flowctl.mjs"`;
  const prompt =
    `You are the Coordinator for Flow #${flowId} (${issueUrl}).\n` +
    `First read ${SKILL_DIR}/coordinator.md completely and follow it.\nRun flowctl as: ${flowctl}\n`;
  await launchTerminal(route, worktree, prompt);
}

const START_USAGE = 'usage: start fix|feature "<description>" | start adopt <N> [--kind feature|fix]';
const TRACKER_REFUSAL = "本仓库还没选 Tracker（GitHub 还是文件 Tracker），请先选：";

async function refuseMissingTracker({ git = callGit } = {}) {
  const menu = trackerMenu(null, { recommendGithub: await hasGithubRemote({ cwd: process.cwd(), git }) });
  console.log(TRACKER_REFUSAL);
  for (const line of trackerMenuLines(menu)) console.log(line);
  process.exitCode = 1;
}

export async function finishStart(
  flowId,
  issueUrl,
  kind,
  {
    routes,
    root,
    text,
    tracker,
    git = callGit,
    gh = callGh,
    orca = callOrca,
    launch = launchCoordinator,
  } = {},
) {
  const mode = await trackerMode(tracker ?? trackerFor(gh, git), { git, cwd: root });
  const baseBranch = await detectDefaultBranch(git, { cwd: root, localFallback: !mode.origin });
  await rememberBase(flowId, baseBranch, tracker ?? trackerFor(gh, git));
  await createWorktree(flowId, root, { fromMain: true, baseBranch, mode, orca, git });
  const worktree = await requiredFlowWorktree(flowId, git);
  await launch(flowId, issueUrl, worktree, routes);
  await printLines([`Flow ID: ${flowId}`, `Issue: ${issueUrl}`, `Worktree: ${worktree}`, `Type: ${kind}`, "Routes:"]);
  process.stdout.write(text);
  console.log("Coordinator 已在 Orca 标签页启动，本会话到此结束");
}

export async function runStart(
  kind,
  args = [],
  {
    trackerSetting,
    git = callGit,
    gh = callGh,
    orca = callOrca,
    launch = launchCoordinator,
    preflight: prepare = preflight,
  } = {},
) {
  const setting = trackerSetting === undefined ? await readTrackerSetting({ cwd: process.cwd(), git }) : trackerSetting;
  if (kind === "adopt") {
    const [issueValue, flag, requestedKind, ...extra] = args;
    if (
      issueValue === undefined ||
      extra.length > 0 ||
      (flag !== undefined && (flag !== "--kind" || requestedKind === undefined))
    )
      throw new Error(START_USAGE);
    const flowId = flowIdArgument(issueValue);
    if (setting === null) return refuseMissingTracker({ git });
    const prepared = await prepare();
    const tracker = createTracker(setting.kind, { cwd: prepared.root, gh, git });
    const issue = await viewIssue(flowId, tracker);
    const plan = adoptPlan({ issue, kind: requestedKind });
    if (plan.needKind) {
      console.log(`需要类型：#${flowId} 是功能还是修复？用 start adopt ${flowId} --kind feature|fix 重跑`);
      process.exitCode = 3;
      return;
    }
    if (plan.refuse) throw new Error(plan.refuse);
    await tracker.setLabels(flowId, { add: plan.labels });
    return finishStart(flowId, issue.url, plan.kind, { ...prepared, tracker, git, gh, orca, launch });
  }
  const description = args.join(" ").trim();
  if ((kind !== "feature" && kind !== "fix") || !description) throw new Error(START_USAGE);
  if (setting === null) return refuseMissingTracker({ git });
  const prepared = await prepare();
  const tracker = createTracker(setting.kind, { cwd: prepared.root, gh, git });
  const title = description.length > 80 ? `${description.slice(0, 77)}…` : description;
  const created = await tracker.createIssue({
    title,
    body: description,
    labels: flowLabels(kind),
  });
  return finishStart(created.number, created.url, kind, { ...prepared, tracker, git, gh, orca, launch });
}

async function runRoutes(command, args = []) {
  if (command === "init") {
    const { preset, force, codexModel } = parseRoutesInitArgs(args);
    const file = routesFilePath();
    if (!force && (await fs.lstat(file).then(() => true).catch(() => false))) {
      throw new Error(`Route table already exists: ${file} (use --force to overwrite)`);
    }
    const agents = [...new Set(Object.values(ROUTE_PRESETS[preset]).map((route) => route.agent))];
    const catalog = await fetchRoutesCatalog(callOrca, { strict: true, requiredAgents: agents });
    const usesCodex = Object.values(ROUTE_PRESETS[preset]).some((route) => route.agent === "codex");
    const model =
      codexModel ??
      (usesCodex ? defaultCodexModel(catalog) : undefined);
    if (usesCodex && !catalog.agents.some((agent) => agent.id === "codex")) {
      throw new Error('agent "codex" is not installed');
    }
    if (model === undefined && usesCodex) {
      throw new Error("codex has no default model; pass --codex-model <id>");
    }
    const routes = instantiateRoutePreset(preset, model, catalog);
    for (const stage of ROUTE_STAGES) validateRoute(routes[stage], catalog);
    const text = formatRoutesText(preset, routes);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, "utf8");
    process.stdout.write(text);
    return;
  }
  if (command === "default") {
    return process.stdout.write(
      [
        "Route presets:",
        "- claude: coordinator uses Claude Sonnet at low effort; " +
          "every other Stage uses Claude Opus at high effort.",
        "- codex: every Stage uses one codex model from --codex-model or the catalog default; " +
          "coordinator low, others high.",
        "- mixed: coordinator and implement use codex; design, review, and diagnose use Claude Opus at high effort.",
        "Unsupported preset efforts are omitted so the model default is used.",
        "usage: routes init <claude|codex|mixed> [--codex-model <id>] [--force]",
        "",
      ].join("\n"),
    );
  }
  if (command === "show") return process.stdout.write((await readAndParseRoutes()).text);
  if (command === "menu" && args[0] === "--json") {
    console.log(
      JSON.stringify(buildRoutesMenu((await readAndParseRoutes()).routes, await fetchRoutesCatalog()), null, 2),
    );
    return;
  }
  if (command === "set") {
    const { text } = await readAndParseRoutes(routesFilePath(), { complete: false });
    const [key, ...values] = args;
    if (key === MAX_WORKERS_KEY) {
      if (values.length !== 1) throw new Error(`usage: routes set ${key} <positive-integer>`);
      await fs.writeFile(routesFilePath(), setRoutesText(text, key, values[0]), "utf8");
      console.log(`${key} = ${values[0]}`);
      return;
    }
    if (INTERVALS[key]) {
      if (values.length !== 1) throw new Error(`usage: routes set ${key} <duration>`);
      await fs.writeFile(routesFilePath(), setRoutesText(text, key, values[0]), "utf8");
      console.log(`${key} = ${values[0]}`);
      return;
    }
    if (!ROUTE_STAGES.includes(key)) throw new Error(`unknown route key: ${key ?? "(missing)"}`);
    if (values.length < 2 || values.length > 3) throw new Error("usage: routes set <stage> <agent> <model> [effort]");
    const route = { agent: values[0], model: values[1] };
    if (values[2] !== undefined) route.effort = values[2];
    const catalog = await fetchRoutesCatalog();
    route.model = resolveRouteModel(route, catalog);
    validateRoute(route, catalog);
    await fs.writeFile(routesFilePath(), setRoutesText(text, key, route), "utf8");
    console.log(`${key} = ${formatRoute(route)}`);
    return;
  }

  throw new Error(
    command === "menu" ? "usage: routes menu --json" : `not implemented: routes ${command ?? ""}`.trimEnd(),
  );
}

async function runCli() {
  const [command, first, ...rest] = process.argv.slice(2);
  const trackerCommands = [
    "preflight", "start", "issue", "pr", "next", "status", "stop", "watch", "merge", "resume", "exec", "wait",
  ];
  if (trackerCommands.includes(command))
    await bindCommandTracker();
  const commands = {
    routes: () => runRoutes(first, rest),
    setup: async () => {
      const { runSetup } = await import("./setup.mjs");
      return runSetup(first, rest);
    },
    preflight: async () => {
      await preflight();
      console.log("preflight: ok");
    },
    install: () => runInstall(process.argv.slice(3)),
    uninstall: () => runUninstall(process.argv.slice(3)),
    start: () => runStart(first, rest),
    issue: () => printLines(runIssueCommand(process.argv.slice(3))),
    pr: () => printLines(runPrCommand(process.argv.slice(3))),
    tracker: () => runTrackerCommand(process.argv.slice(3)),
    next: async () => {
      const flowId = flowIdArgument(first);
      const lockQueuedAction = await dispatchLockWaitAction(flowId);
      const action = lockQueuedAction ?? decideNext(await collectSnapshot(flowId));
      if (action.type === "wait" && action.reason === "global_worker_limit") {
        const worktree = await flowWorktree(flowId);
        if (worktree !== null) await markQueued(flowId, worktree);
      }
      console.log(JSON.stringify(action));
    },
    status: () => runStatusCommand(process.argv.slice(3)),
    stop: () =>
      printLines(first === "watch" ? stopWatch() : stopFlows(first === undefined ? null : flowIdArgument(first))),
    watch: () => (first === "start" ? printLines(startWatch()) : runWatchLoop()),
    merge: () => runMerge(first === undefined ? rest : [first, ...rest]),
    resume: () => printLines(resumeFlow(flowIdArgument(first))),
    switch: async () => {
      if (rest.length > 0) throw new Error("usage: flowctl switch <handle>");
      console.log(await switchTerminal(first));
    },
    exec: () => runExec(flowIdArgument(first), rest[0]),
    wait: () => runWait(first, parseWaitOptions(rest)),
    verify: () => runVerify(first),
    version: () => runVersionCommand(process.argv.slice(3)),
    upgrade: () => runUpgradeCommand(process.argv.slice(3)),
    plugin: () => runPluginCommand(process.argv.slice(3)),
  };
  if (!Object.hasOwn(commands, command)) {
    const help = ["--help", "-h", "help"].includes(command),
      usage = `usage: flowctl <${Object.keys(commands).join("|")}> [args]`;
    if (help) return console.log(usage);
    console.error(command === undefined ? usage : `not implemented: ${command}\n${usage}`);
    return void (process.exitCode = 2);
  }
  await commands[command]();
}

async function runMerge(args = []) {
  if (args.length !== 1) throw new Error("usage: flowctl merge <ID>");
  await printLines(mergeFlow(flowIdArgument(args[0])));
}

function parseWaitOptions(args = []) {
  if (args.length === 0) return {};
  if (args.length !== 2 || args[0] !== "--wait-ms")
    throw new Error("usage: flowctl wait <ID> [--wait-ms <ms>]");
  const waitMs = Number(args[1]);
  if (!Number.isInteger(waitMs) || waitMs <= 0)
    throw new Error(`invalid --wait-ms: ${args[1]} (expected a positive integer)`);
  return { waitMs };
}

function invokedDirectly() {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  runCli().catch((error) => {
    if (error?.code === "github_cooldown") {
      reportCooldownCliError(error);
      return;
    }
    console.error(`flowctl: ${error.message}`);
    if (error.fix) console.error(`fix: ${error.fix}`);
    process.exitCode = 1;
  });
}
