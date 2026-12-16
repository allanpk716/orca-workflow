#!/usr/bin/env node

import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// =====================================================================
// Pure core: no I/O. Inputs and outputs are strings or JSON-like values.
// =====================================================================

export const DEFAULT_ROUTES_TEXT = `# Default Route table
coordinator = codex / glm-5.3 / low
design = claude / opus / high
review = claude / opus / high
diagnose = claude / opus / high
implement = codex / glm-5.3 / high
report_interval = 30m
`;

export const CODE_LIMIT = 1500;
export const SKILL_MD_LIMIT = 150;
export const SKILL_MARKDOWN_LIMIT = 600;

const CODE_FILES = new Set(["skills/flow/flowctl.mjs", "install.sh", "uninstall.sh"]);

export const SUBCOMMANDS = [
  "start", "next", "exec", "wait", "report", "status", "stop", "resume",
  "routes", "preflight", "verify", "try", "contract", "budget",
];

export const ROUTE_STAGES = ["coordinator", "design", "implement", "review", "diagnose"];

const ROUTE_KEYS = new Set([...ROUTE_STAGES, "report_interval"]);
const REPORT_INTERVAL = /^[1-9][0-9]*(?:s|m|h)$/;

function normalizeRepoPath(value) {
  return String(value).replaceAll("\\", "/").replace(/^\.\//, "");
}

function isCodeFile(value) {
  return CODE_FILES.has(normalizeRepoPath(value));
}

function isSkillMarkdown(value) {
  const filePath = normalizeRepoPath(value);
  return filePath.startsWith("skills/") && filePath.endsWith(".md");
}

function isSkillMd(value) {
  return /(^|\/)SKILL\.md$/.test(normalizeRepoPath(value));
}

export function parseRoutes(text, { complete = true } = {}) {
  if (typeof text !== "string") {
    throw new TypeError("parseRoutes expects route table text");
  }

  const parsed = { routes: {}, reportInterval: null };
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line || line.startsWith("#")) continue;

    const separator = line.indexOf("=");
    if (separator === -1) {
      throw new Error(`invalid route line ${index + 1}: ${line}`);
    }

    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (!key || !value) {
      throw new Error(`invalid route line ${index + 1}: ${line}`);
    }
    if (!ROUTE_KEYS.has(key)) {
      throw new Error(`unknown route key on line ${index + 1}: ${key}`);
    }

    if (key === "report_interval") {
      if (parsed.reportInterval !== null) {
        throw new Error(`duplicate report_interval on line ${index + 1}`);
      }
      if (!REPORT_INTERVAL.test(value)) {
        throw new Error(
          `invalid report_interval on line ${index + 1}: ${value} ` +
            "(expected <positive-number>s, m, or h)",
        );
      }
      parsed.reportInterval = value;
      continue;
    }

    const parts = value.split("/").map((part) => part.trim());
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !part)) {
      throw new Error(`invalid route value on line ${index + 1}: ${value}`);
    }

    const [agent, model, effort] = parts;
    if (key in parsed.routes) {
      throw new Error(`duplicate route on line ${index + 1}: ${key}`);
    }
    parsed.routes[key] =
      effort === undefined
        ? { agent, model }
        : { agent, model, effort };
  }

  if (complete) {
    const missing = ROUTE_STAGES.filter((stage) => !(stage in parsed.routes));
    if (missing.length > 0) throw new Error(`missing route: ${missing.join(", ")}`);
    if (parsed.reportInterval === null) throw new Error("missing route: report_interval");
  }

  return parsed;
}

export function isReportInterval(value) {
  return typeof value === "string" && REPORT_INTERVAL.test(value);
}

export function serializeRoutes(routes) {
  if (routes === null || typeof routes !== "object") {
    throw new TypeError("serializeRoutes expects a parsed route object");
  }
  const lines = Object.entries(routes.routes ?? {}).map(([stage, route]) => {
    if (route === null || typeof route !== "object") {
      throw new Error(`invalid route: ${stage}`);
    }
    const parts = [route.agent, route.model];
    if (route.effort !== undefined) parts.push(route.effort);
    if (parts.some((part) => typeof part !== "string" || !part)) {
      throw new Error(`invalid route: ${stage}`);
    }
    return `${stage} = ${parts.join(" / ")}`;
  });
  if (routes.reportInterval != null) {
    lines.push(`report_interval = ${routes.reportInterval}`);
  }
  return `${lines.join("\n")}\n`;
}

function replaceRouteLine(text, key, replacement) {
  const lines = text.split("\n");
  let found = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\r$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator === -1) continue;
    if (line.slice(0, separator).trim() !== key) continue;
    lines[index] = replacement;
    found = true;
    break;
  }

  if (!found) {
    if (text.endsWith("\n")) lines.pop();
    if (lines.length === 1 && lines[0] === "") lines.pop();
    return `${lines.join("\n")}\n${replacement}\n`;
  }

  return lines.join("\n");
}

export function setRoutesText(text, key, value) {
  parseRoutes(text, { complete: false });
  if (key === "report_interval") {
    if (!isReportInterval(value)) {
      throw new Error(
        `invalid report_interval: ${value} ` +
          "(expected <positive-number>s, m, or h)",
      );
    }
    return replaceRouteLine(text, key, `report_interval = ${value}`);
  }
  if (!ROUTE_STAGES.includes(key)) {
    throw new Error(`unknown route key: ${key}`);
  }
  if (value === null || typeof value !== "object") {
    throw new TypeError("setRoutesText expects a route object");
  }
  const parts = [value.agent, value.model];
  if (value.effort !== undefined) parts.push(value.effort);
  if (parts.some((part) => typeof part !== "string" || !part)) {
    throw new Error(`invalid route for ${key}`);
  }
  return replaceRouteLine(text, key, `${key} = ${parts.join(" / ")}`);
}

export function normalizeCatalog(installed, modelResults) {
  const modelsByAgent = new Map(
    modelResults.map((result) => [result.agent, result.models ?? []]),
  );
  return {
    agents: installed.agents
      .map((agent) => {
        const models = (modelsByAgent.get(agent.id) ?? []).map((model) => ({
          id: model.id,
          label: model.label ?? model.id,
          isDefault: model.isDefault === true,
          efforts: (model.efforts ?? []).map((effort) => ({
            value: effort.value,
            label: effort.label ?? effort.value,
          })),
          defaultEffort: model.defaultEffort ?? null,
        }));
        return { id: agent.id, name: agent.name ?? agent.id, models };
      })
      .filter((agent) => agent.models.length > 0),
  };
}

export function validateRoute(route, catalog) {
  const agent = catalog.agents.find((entry) => entry.id === route.agent);
  if (agent === undefined) {
    throw new Error(`agent "${route.agent}" is not installed`);
  }
  const model = agent.models.find((entry) => entry.id === route.model);
  if (model === undefined) {
    throw new Error(`agent "${route.agent}" does not have model "${route.model}"`);
  }
  if (route.effort === undefined) return;
  const efforts = model.efforts.map((entry) => entry.value);
  if (!efforts.includes(route.effort)) {
    throw new Error(
      `${route.agent}/${route.model} does not support effort ` +
        `"${route.effort}" (supported: ${efforts.join(", ")})`,
    );
  }
}

export function validateRoutes(routes, catalog) {
  for (const stage of ROUTE_STAGES) validateRoute(routes.routes[stage], catalog);
}

export function buildRoutesMenu(routes, catalog) {
  return {
    stages: ROUTE_STAGES.map((key) => ({
      key,
      current: {
        agent: routes.routes[key].agent,
        model: routes.routes[key].model,
        effort: routes.routes[key].effort ?? null,
      },
      note:
        key === "coordinator"
          ? "Only affects the next Flow or the next resume"
          : "Takes effect on the next dispatch",
    })),
    agents: catalog.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      models: agent.models.map((model) => ({
        id: model.id,
        label: model.label,
        isDefault: model.isDefault,
        efforts: model.efforts.map((effort) => effort.value),
        defaultEffort: model.defaultEffort,
      })),
    })),
    reportInterval: routes.reportInterval,
  };
}

export const FLOW_LABELS = ["flow:feature", "flow:fix", "flow:active", "flow:ready", "flow:done", "flow:stopped", "flow:skipped", "stage:design", "stage:diagnose", "stage:implement", "stage:review", "stage:pr"];

export const WAIT_LIMIT_MS = 1_440_000;
export const DIAGNOSIS_MARKER = "<!-- flow:diagnosis -->";

const FLOW_KINDS = { "flow:feature": "feature", "flow:fix": "fix" };
const FLOW_STATUSES = { "flow:active": "active", "flow:ready": "ready", "flow:done": "done", "flow:stopped": "stopped" };
const TASK_STATUSES = { completed: "done", failed: "failed" };

export function flowFromIssue(id, issue) {
  const names = (issue?.labels ?? []).map((label) => (typeof label === "string" ? label : label?.name));
  const find = (table) => names.find((name) => typeof name === "string" && name in table);
  const kind = find(FLOW_KINDS);
  const status = find(FLOW_STATUSES);
  const stage = names.find((name) => typeof name === "string" && name.startsWith("stage:"));
  return { id, kind: FLOW_KINDS[kind ?? ""] ?? null, status: FLOW_STATUSES[status ?? ""] ?? null, stage: stage ? stage.slice("stage:".length) : null, title: issue?.title ?? "", url: issue?.url ?? null, diagnosis: String(issue?.body ?? "").includes(DIAGNOSIS_MARKER) };
}

export function flowTasks(flowId, taskResult) {
  const prefix = `flow-${flowId} `;
  return (taskResult?.tasks ?? [])
    .map((task) => ({ task, title: task.task_title ?? task.title ?? "" }))
    .filter(({ title }) => title.startsWith(prefix))
    .map(({ task, title }) => {
      const match = /^flow-\d+ (\w+) attempt=(\d+)$/.exec(title);
      return { id: task.id, stage: match?.[1] ?? null, attempt: match ? Number(match[2]) : null, status: TASK_STATUSES[task.status] ?? "active", result: task.result ?? null };
    });
}

export function decideNext(snapshot) {
  const flow = snapshot.flow;
  if (flow.status !== "active") return { type: "exit", reason: `Flow #${flow.id} is ${flow.status ?? "not labeled active"}` };
  if (flow.kind === "fix" && flow.stage === "diagnose") {
    if (snapshot.run === null) return { type: "bind_run" };
    if (flow.diagnosis) return { type: "set_stage", stage: "implement" };
    if (snapshot.tasks.some((task) => task.status === "active")) return { type: "wait" };
    const last = snapshot.tasks.at(-1) ?? null;
    if (last?.status === "done") return { type: "escalate", message: `诊断 Worker 已结束，但 Flow issue 正文里没有 ${DIAGNOSIS_MARKER} 标记` };
    if (last?.status === "failed") return { type: "escalate", message: last.result ?? "诊断 Worker 任务失败" };
    return { type: "dispatch", stage: "diagnose", route: snapshot.routes.routes.diagnose, attempt: 1 };
  }
  return { type: "escalate", message: `stage:${flow.stage ?? "?"} 尚未实现（见 #6/#8）` };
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
  const match = /^([1-9][0-9]*)([smh])$/.exec(String(value ?? ""));
  if (!match) throw new Error(`invalid duration: ${value}`);
  return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2]];
}

function checkMessage(message) {
  const type = typeof message?.type === "string" ? message.type : "other";
  const kind = type === "question" || type === "worker_done" ? type : "other";
  return { id: message?.id ?? null, kind, type, from: message?.from_handle ?? message?.from ?? null, text: message?.body ?? message?.subject ?? "" };
}

export function normalizeCheckResult(result) {
  if (result?.timedOut === true) return { type: "report_due" };
  return { type: "messages", messages: (result?.messages ?? []).map(checkMessage) };
}

export function parseCheckOutput(text) {
  const lines = String(text).split("\n").filter((line) => {
    const value = line.trim();
    if (!value || value.startsWith('{"_keepalive"')) return false;
    try { return JSON.parse(value)?._keepalive !== true; } catch { return true; }
  });
  if (lines.some((line) => line.includes("Wait timed out; no messages were consumed."))) return { type: "report_due" };
  let parsed;
  for (const candidate of [lines.join("\n"), lines.at(-1) ?? ""]) {
    try { parsed = JSON.parse(candidate); break; } catch { parsed = undefined; }
  }
  if (parsed === undefined) throw new Error("check returned invalid JSON");
  return normalizeCheckResult(parsed?.result ?? parsed);
}

export function renderDispatchSpec(template, values) {
  return String(template).replace(/\{\{(\w+)\}\}/g, (whole, key) => (Object.hasOwn(values, key) ? String(values[key]) : whole));
}

function budgetEntries(files) {
  if (!Array.isArray(files)) {
    throw new TypeError("budget functions expect [{path, lines}]");
  }

  return files.map((entry) => {
    if (
      entry === null ||
      typeof entry !== "object" ||
      typeof entry.path !== "string" ||
      !Number.isInteger(entry.lines) ||
      entry.lines < 0
    ) {
      throw new TypeError("budget entries expect {path, lines}");
    }
    return { path: normalizeRepoPath(entry.path), lines: entry.lines };
  });
}

export function summarizeBudget(files) {
  const entries = budgetEntries(files);
  const code = entries.filter((entry) => isCodeFile(entry.path));
  const skillMarkdown = entries.filter((entry) => isSkillMarkdown(entry.path));
  const skillMd = skillMarkdown.filter((entry) => isSkillMd(entry.path));

  return {
    code: {
      files: code,
      lines: code.reduce((total, entry) => total + entry.lines, 0),
      limit: CODE_LIMIT,
    },
    skillMarkdown: {
      files: skillMarkdown,
      lines: skillMarkdown.reduce((total, entry) => total + entry.lines, 0),
      limit: SKILL_MARKDOWN_LIMIT,
    },
    skillMd,
  };
}

export function calculateBudget(files) {
  const summary = summarizeBudget(files);
  const violations = [];

  if (summary.code.lines > CODE_LIMIT) {
    violations.push(
      `code budget exceeded: ${summary.code.lines} lines > ${CODE_LIMIT} ` +
        `(${summary.code.files.map((entry) => entry.path).join(", ")})`,
    );
  }

  for (const entry of summary.skillMd) {
    if (entry.lines > SKILL_MD_LIMIT) {
      violations.push(
        `SKILL.md exceeds ${SKILL_MD_LIMIT} lines: ${entry.path} ` +
          `(${entry.lines} lines)`,
      );
    }
  }

  if (summary.skillMarkdown.lines > SKILL_MARKDOWN_LIMIT) {
    violations.push(
      `skill markdown total exceeds ${SKILL_MARKDOWN_LIMIT} lines: ` +
        `${summary.skillMarkdown.lines} lines ` +
        `(${summary.skillMarkdown.files.map((entry) => entry.path).join(", ")})`,
    );
  }

  return { ok: violations.length === 0, violations };
}

function helpText() {
  return `Usage: flowctl <subcommand> [arguments]

Subcommands:
${SUBCOMMANDS.map((command) => `  ${command}`).join("\n")}

Implemented: budget, contract, preflight, start fix, next, exec, wait,
routes default/show/menu/set.
Everything else prints "not implemented" and exits with code 2.`;
}

// =====================================================================
// Adapter layer. All orca/gh calls are collected here.
// =====================================================================

function runProcess(file, args, { input, env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    const output = { stdout: "", stderr: "", code: null, signal: null, error: null };
    // Grandchildren (e.g. git-remote-https) can keep the pipes open after a kill, so never wait on "close" alone.
    const timer = timeoutMs > 0 ? setTimeout(() => { child.kill("SIGTERM"); output.error = new Error(`timed out after ${timeoutMs} ms`); finish(); }, timeoutMs) : null;
    child.on("exit", (code, signal) => setTimeout(() => { output.code ??= code; output.signal ??= signal; finish(); }, 1000).unref());
    const finish = () => {
      if (timer) clearTimeout(timer);
      resolve(output);
    };
    child.stdout.on("data", (chunk) => { output.stdout += chunk; });
    child.stderr.on("data", (chunk) => { output.stderr += chunk; });
    child.on("error", (error) => { output.error = error; finish(); });
    child.on("close", (code, signal) => { output.code = code; output.signal = signal; finish(); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function capture(file, args, options = {}) {
  const invocation = `${file} ${args.join(" ")}`;
  const run = await runProcess(file, args, {
    input: options.input,
    timeoutMs: options.timeout ?? 60_000,
  });
  if (run.error) throw new Error(`${invocation} failed: ${run.error.message}`);
  if (run.code === 0) return run.stdout;
  const detail = [run.stderr, run.stdout].filter(Boolean).join("\n").trim();
  throw new Error(detail || `${invocation} failed (exit ${run.code})`);
}

export async function callOrca(command, args, options = {}) {
  const invocation = `orca ${command} ${args.join(" ")}`.trim();
  const run = await runProcess("orca", [command, ...args], {
    input: options.input,
    env: options.env,
    timeoutMs: options.timeout ?? 30_000,
  });
  let response = null;
  try {
    response = JSON.parse(run.stdout);
  } catch {
    response = null;
  }
  if (run.error) throw new Error(`${invocation} failed: ${run.error.message}`);
  if (response?.ok === true) return response.result;
  const detail = [run.stderr, run.stdout].filter(Boolean).join("\n").trim();
  const message = response?.error?.message || detail ||
    `${invocation} failed (exit ${run.code})`;
  const error = new Error(message);
  error.code = response?.error?.code;
  throw error;
}

export async function callGh(args, options = {}) {
  return capture("gh", args, options);
}

function callGit(args, options = {}) {
  return capture("git", args, options);
}

// Local file I/O needed by the skeleton commands.

function skillDir() {
  return path.dirname(fileURLToPath(import.meta.url));
}

function repoRoot() {
  return path.resolve(skillDir(), "../..");
}

async function gitRepoRoot() {
  return (await callGit(["rev-parse", "--show-toplevel"])).trim();
}

function routesFilePath() {
  if (process.env.FLOW_ROUTES_FILE) return process.env.FLOW_ROUTES_FILE;
  const configHome =
    process.env.XDG_CONFIG_HOME ?? `${process.env.HOME ?? ""}/.config`;
  return path.join(configHome, "orca-workflow", "routes");
}

async function readRoutesFile(filePath = routesFilePath()) {
  return fs.readFile(filePath, "utf8");
}

async function readAndParseRoutes(filePath = routesFilePath(), options = {}) {
  let text;
  try {
    text = await readRoutesFile(filePath);
  } catch (error) {
    throw new Error(`cannot read Route table ${filePath}: ${error.message}`);
  }
  return { text, routes: parseRoutes(text, options) };
}

export async function fetchRoutesCatalog(call = callOrca) {
  const installed = await call("agent", ["installed", "--json"]);
  const results = await Promise.all(
    installed.agents.map(async (agent) => {
      try {
        return await call("agent", [
          "models",
          "--agent",
          agent.id,
          "--json",
        ]);
      } catch {
        return null;
      }
    }),
  );
  return normalizeCatalog(installed, results.filter(Boolean));
}

async function viewIssue(flowId) {
  return JSON.parse(await callGh(["issue", "view", String(flowId), "--json", "labels,body,title,url"]));
}

async function flowWorktree(flowId) {
  const wanted = `branch refs/heads/flow-${flowId}`;
  let worktree = null;
  const text = await callGit(["worktree", "list", "--porcelain"]);
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) worktree = line.slice("worktree ".length);
    if (line === wanted && worktree) return worktree;
  }
  return null;
}

async function collectSnapshot(flowId) {
  const flow = flowFromIssue(flowId, await viewIssue(flowId));
  const { routes } = await readAndParseRoutes();
  const current = await callOrca("orchestration", ["run-current", "--json"]);
  const run = current?.runId ? { id: current.runId } : null;
  const tasks = run === null ? [] : flowTasks(flowId, await callOrca("orchestration", ["task-list", "--run", run.id, "--full", "--json"]));
  return { flow, tickets: [], reviews: [], pr: null, lastEvent: null, routes, run, tasks };
}

async function execDispatch(flowId, action) {
  const issue = await viewIssue(flowId);
  const routes = (await readAndParseRoutes()).routes;
  const route = action.route ?? routes.routes[action.stage];
  if (route === undefined) throw new Error(`no Route for stage ${action.stage}`);
  const runId = (await callOrca("orchestration", ["run-current", "--json"]))?.runId;
  if (!runId) throw new Error("no Run is bound to this terminal; bind_run first");
  const worktree = await flowWorktree(flowId);
  if (worktree === null) throw new Error(`no worktree found for branch flow-${flowId}`);
  const spec = renderDispatchSpec(await fs.readFile(path.join(skillDir(), "stages", `${action.stage}.md`), "utf8"), {
    FLOW_ID: flowId,
    ISSUE_URL: issue.url,
    REPO: (await callGit(["remote", "get-url", "origin"])).trim(),
    WORKTREE: worktree,
    SKILL_PATH: path.join(process.env.HOME ?? "", ".agents", "skills", "diagnosing-bugs", "SKILL.md"),
  });
  const args = ["worker-start", "--run", runId, "--agent", route.agent, "--model", route.model];
  if (route.effort !== undefined) args.push("--effort", route.effort);
  args.push("--worktree", `path:${worktree}`, "--task-title", `flow-${flowId} ${action.stage} attempt=${action.attempt}`, "--spec-file", "-", "--json");
  const receipt = parseWorkerReceipt(await callOrca("orchestration", args, { input: spec, timeout: 120_000 }));
  const parts = [route.agent, route.model];
  if (route.effort !== undefined) parts.push(route.effort);
  return { runId: receipt.runId, taskId: receipt.taskId, dispatchId: receipt.dispatchId, say: `本 Stage（${action.stage}）使用 ${parts.join(" / ")}` };
}

async function execSetStage(flowId, stage) {
  const issue = await viewIssue(flowId);
  const remove = (issue.labels ?? [])
    .map((label) => label.name ?? label)
    .filter((name) => name.startsWith("stage:") && name !== `stage:${stage}`);
  const args = ["issue", "edit", String(flowId), "--add-label", `stage:${stage}`];
  if (remove.length > 0) args.push("--remove-label", remove.join(","));
  await callGh(args);
  return { stage };
}

async function executeAction(flowId, action) {
  if (action?.type === "bind_run") {
    const issue = await viewIssue(flowId);
    const receipt = parseRunReceipt(await callOrca("orchestration", ["run-create", "--objective", `flow-${flowId}: ${issue.title}`, "--json"]));
    return { runId: receipt.runId };
  }
  if (action?.type === "dispatch") return execDispatch(flowId, action);
  if (action?.type === "set_stage") return execSetStage(flowId, action.stage);
  if (action?.type === "reply") {
    await callOrca("orchestration", ["reply", "--id", String(action.messageId), "--body-file", "-", "--json"], { input: String(action.text ?? "") });
    return { messageId: action.messageId, replied: true };
  }
  throw new Error(`exec action not implemented: ${action?.type ?? "(missing type)"}`);
}

function flowIdArgument(value) {
  const flowId = Number(value);
  if (!Number.isInteger(flowId) || flowId <= 0) throw new Error(`invalid Flow ID: ${value ?? "(missing)"}`);
  return flowId;
}

async function runNext(flowId) {
  console.log(JSON.stringify(decideNext(await collectSnapshot(flowId))));
}

async function runExec(flowId, actionJson) {
  try {
    const action = JSON.parse(actionJson ?? "");
    console.log(JSON.stringify(await executeAction(flowId, action)));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  }
}

async function runWait(flowId) {
  flowIdArgument(flowId);
  const { routes } = await readAndParseRoutes();
  const timeoutMs = Math.min(parseDurationMs(routes.reportInterval), WAIT_LIMIT_MS);
  const run = await runProcess("orca", ["orchestration", "check", "--wait", "--timeout-ms", String(timeoutMs), "--json"], { timeoutMs: timeoutMs + 60_000 });
  if (run.signal === "SIGINT" || run.code === 130) return console.log(JSON.stringify({ type: "interrupted" }));
  if (run.code !== 0) throw new Error([run.stderr, run.stdout].filter(Boolean).join("\n").trim() || `orchestration check failed (exit ${run.code})`);
  console.log(JSON.stringify(parseCheckOutput(run.stdout)));
}

const MATTPCCOCK_SKILLS = ["grill-with-docs", "grilling", "domain-modeling", "to-spec", "to-tickets", "diagnosing-bugs", "implement", "tdd", "code-review", "pr"];

function preflightFailure(message, fix) {
  return Object.assign(new Error(message), { fix });
}

async function assertSymlink(link, label) {
  try {
    const stats = await fs.lstat(link);
    if (stats.isSymbolicLink()) {
      await fs.stat(link);
      return;
    }
  } catch { /* fall through */ }
  throw preflightFailure(`${label} is not a valid symlink: ${link}`, "rerun install.sh from the orca-workflow repository");
}

async function upstreamWarning() {
  try {
    const pairs = (await fs.readFile(path.join(repoRoot(), "UPSTREAM"), "utf8"))
      .split("\n").filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")).trim(), line.slice(line.indexOf("=") + 1).trim()]);
    const upstream = Object.fromEntries(pairs);
    const metadata = JSON.parse(await fs.readFile(path.join(process.env.HOME ?? "", ".claude", "plugins", "installed_plugins.json"), "utf8"));
    const entry = metadata.plugins?.["mattpocock-skills@mattpocock"] ?? null;
    const installed = Array.isArray(entry) ? entry[0] : entry;
    const [version, sha] = [installed?.version ?? "unknown", installed?.gitCommitSha ?? "unknown"];
    if (version !== upstream.version || sha !== upstream.gitCommitSha) return `mattpocock-skills ${version} (${sha}) differs from UPSTREAM ${upstream.version} (${upstream.gitCommitSha}); smoke-test before relying on it`;
    return null;
  } catch (error) {
    return `cannot verify mattpocock-skills version: ${error.message}`;
  }
}

async function preflight() {
  try {
    await callOrca("agent", ["installed", "--json"]);
  } catch (error) { throw preflightFailure(`orca is unavailable or not running: ${error.message}`, "install/start Orca and retry"); }
  try {
    await capture("gh", ["auth", "status"], { timeout: 15_000 });
  } catch (error) { throw preflightFailure(`gh auth status failed: ${error.message}`, "run: gh auth login"); }
  const home = process.env.HOME ?? "";
  await assertSymlink(path.join(home, ".claude", "skills", "flow"), "Claude flow skill");
  for (const name of ["flow", ...MATTPCCOCK_SKILLS]) {
    await assertSymlink(path.join(home, ".agents", "skills", name), `agent skill ${name}`);
  }
  let routes;
  try { ({ routes } = await readAndParseRoutes()); }
  catch (error) { throw preflightFailure(error.message, "fix the Route table, or recreate it from flowctl routes default"); }
  const root = await gitRepoRoot();
  try {
    await callOrca("repo", ["show", "--repo", `path:${root}`, "--json"]);
  } catch (error) {
    if (error.code !== "repo_not_found" && !/repo_not_found/.test(error.message)) throw error;
    await callOrca("repo", ["add", "--path", root, "--json"]);
    console.log(`preflight: registered Orca repo ${root}`);
  }
  const labels = JSON.parse(await callGh(["label", "list", "--json", "name", "--limit", "200"]));
  const existing = new Set(labels.map((label) => label.name));
  for (const name of FLOW_LABELS) {
    if (existing.has(name)) continue;
    await callGh(["label", "create", name]);
    console.log(`preflight: created label ${name}`);
  }
  const warning = await upstreamWarning();
  if (warning) console.error(`warning: ${warning}`);
  return { routes, root };
}

async function runPreflight() {
  await preflight();
  console.log("preflight: ok");
}

async function launchCoordinator(flowId, issueUrl, worktree, routes) {
  const route = routes.routes.coordinator;
  const dir = skillDir();
  const flowctl = process.env.FLOW_ROUTES_FILE
    ? `FLOW_ROUTES_FILE="${process.env.FLOW_ROUTES_FILE}" node "${dir}/flowctl.mjs"`
    : `node "${dir}/flowctl.mjs"`;
  const prompt = `You are the Coordinator for Flow #${flowId} (${issueUrl}).\nFirst read ${dir}/coordinator.md completely and follow it.\nRun flowctl as: ${flowctl}\n`;
  const args = ["launch", "--agent", route.agent, "--model", route.model];
  if (route.effort !== undefined) args.push("--effort", route.effort);
  args.push("--surface", "terminal", "--worktree", `path:${worktree}`, "--prompt", prompt, "--json");
  const env = { ...process.env };
  delete env.ORCA_TERMINAL_HANDLE;
  await callOrca("agent", args, { env, timeout: 120_000 });
}

async function runStart(kind, description) {
  if (kind !== "fix" || !description) throw new Error('usage: start fix "<symptom>"');
  const { routes, root } = await preflight();
  const title = description.length > 80 ? `${description.slice(0, 77)}…` : description;
  const issueUrl = (await callGh(["issue", "create", "--title", title, "--body", description, "--label", "flow:fix,flow:active,stage:diagnose"])).trim();
  const flowId = Number(issueUrl.split("/").at(-1));
  if (!Number.isInteger(flowId) || flowId <= 0) throw new Error(`gh issue create returned an unexpected URL: ${issueUrl}`);
  await callGit(["fetch", "origin", "main"], { timeout: 120_000 });
  await callOrca("worktree", ["create", "--repo", `path:${root}`, "--name", `flow-${flowId}`, "--branch", `flow-${flowId}`, "--base-branch", "origin/main", "--issue", String(flowId), "--no-parent", "--json"], { timeout: 300_000 });
  const worktree = await flowWorktree(flowId);
  if (worktree === null) throw new Error(`no worktree found for branch flow-${flowId}`);
  await launchCoordinator(flowId, issueUrl, worktree, routes);
  const { text } = await readAndParseRoutes();
  console.log(`Flow ID: ${flowId}`);
  console.log(`Issue: ${issueUrl}`);
  console.log(`Worktree: ${worktree}`);
  console.log("Routes:");
  process.stdout.write(text);
  console.log("Coordinator 已在 Orca 标签页启动，本会话到此结束");
}

function lineCount(content) {
  return content.split("\n").length - 1;
}

async function collectBudgetFiles(root = repoRoot()) {
  const files = [];

  async function walk(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const filePath = path.join(directory, entry.name);
      const relative = normalizeRepoPath(path.relative(root, filePath));
      if (entry.isDirectory()) {
        await walk(filePath);
      } else if (entry.isFile() && (isCodeFile(relative) || isSkillMarkdown(relative))) {
        const content = await fs.readFile(filePath, "utf8");
        files.push({ path: relative, lines: lineCount(content) });
      }
    }
  }

  await walk(root);
  files.sort((left, right) => left.path.localeCompare(right.path));
  return files;
}

async function printBudget() {
  const files = await collectBudgetFiles();
  const summary = summarizeBudget(files);
  const result = calculateBudget(files);

  console.log(`code: ${summary.code.lines}/${CODE_LIMIT} lines`);
  for (const entry of summary.code.files) {
    console.log(`  ${entry.path}: ${entry.lines}`);
  }

  console.log(
    `skill markdown: ${summary.skillMarkdown.lines}/${SKILL_MARKDOWN_LIMIT} lines`,
  );
  for (const entry of summary.skillMarkdown.files) {
    console.log(`  ${entry.path}: ${entry.lines}`);
  }

  for (const entry of summary.skillMd) {
    console.log(
      `SKILL.md ${entry.path}: ${entry.lines}/${SKILL_MD_LIMIT} lines`,
    );
  }

  if (!result.ok) {
    for (const violation of result.violations) console.error(violation);
    process.exitCode = 1;
    return;
  }

  console.log("budget: ok");
}

async function runRoutes(command, args = []) {
  if (command === "default") {
    process.stdout.write(DEFAULT_ROUTES_TEXT);
    return;
  }

  if (command === "show") {
    const { text } = await readAndParseRoutes();
    process.stdout.write(text);
    return;
  }

  if (command === "menu" && args[0] === "--json") {
    const { routes } = await readAndParseRoutes();
    const menu = buildRoutesMenu(routes, await fetchRoutesCatalog());
    console.log(JSON.stringify(menu, null, 2));
    return;
  }

  if (command === "set") {
    const { text } = await readAndParseRoutes(routesFilePath(), {
      complete: false,
    });
    const [key, ...values] = args;
    if (key === "report_interval") {
      if (values.length !== 1) {
        throw new Error("usage: routes set report_interval <duration>");
      }
      const next = setRoutesText(text, key, values[0]);
      await fs.writeFile(routesFilePath(), next, "utf8");
      console.log(`report_interval = ${values[0]}`);
      return;
    }
    if (!ROUTE_STAGES.includes(key)) {
      throw new Error(`unknown route key: ${key ?? "(missing)"}`);
    }
    if (values.length < 2 || values.length > 3) {
      throw new Error("usage: routes set <stage> <agent> <model> [effort]");
    }
    const route = { agent: values[0], model: values[1] };
    if (values[2] !== undefined) route.effort = values[2];
    validateRoute(route, await fetchRoutesCatalog());
    const next = setRoutesText(text, key, route);
    await fs.writeFile(routesFilePath(), next, "utf8");
    const parts = [route.agent, route.model];
    if (route.effort !== undefined) parts.push(route.effort);
    console.log(`${key} = ${parts.join(" / ")}`);
    return;
  }

  throw new Error(
    command === "menu"
      ? "usage: routes menu --json"
      : `not implemented: routes ${command ?? ""}`.trimEnd(),
  );
}

async function runContract() {
  await new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", "contract/"], {
      cwd: repoRoot(),
      stdio: "inherit",
    });
    child.on("error", (error) => {
      console.error(`flowctl: cannot run contract tests: ${error.message}`);
      process.exitCode = 1;
      resolve();
    });
    child.on("close", (code) => {
      process.exitCode = code ?? 1;
      resolve();
    });
  });
}

async function runCli() {
  const command = process.argv[2];
  if (command === "--help" || command === "-h") {
    console.log(helpText());
    return;
  }

  if (command === "budget") {
    await printBudget();
    return;
  }

  if (command === "routes") {
    await runRoutes(process.argv[3], process.argv.slice(4));
    return;
  }

  if (command === "preflight") {
    await runPreflight();
    return;
  }

  if (command === "start") {
    await runStart(process.argv[3], process.argv.slice(4).join(" "));
    return;
  }

  if (command === "next") {
    await runNext(flowIdArgument(process.argv[3]));
    return;
  }

  if (command === "exec") {
    await runExec(flowIdArgument(process.argv[3]), process.argv[4]);
    return;
  }

  if (command === "wait") {
    await runWait(process.argv[3]);
    return;
  }

  if (command === "contract") {
    await runContract();
    return;
  }

  console.error(`not implemented: ${command ?? "(missing subcommand)"}`);
  process.exitCode = 2;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  runCli().catch((error) => {
    console.error(`flowctl: ${error.message}`);
    if (error.fix) console.error(`fix: ${error.fix}`);
    process.exitCode = 1;
  });
}
