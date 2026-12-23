import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const REPO_ROOT = path.resolve(import.meta.dirname, "..");
export const FLOWCTL = path.join(REPO_ROOT, "skills/flow/flowctl.mjs");
export const TOY_REPO = path.resolve(
  process.env.FLOW_E2E_TOY_REPO || "/Volumes/Datas/orca/orca-workflow-toy",
);
export const TOY_GITHUB = "allanpk716/orca-workflow-toy";
export const PRESET_REPLY = "按 issue 正文里的预设回答决定，不要再问，直接定稿；只建 1 张票。";

export const CHEAPEST_ROUTES = [
  "# e2e Route table: every Stage uses the cheapest Route",
  "coordinator = codex / glm-5.3 / low",
  "design = codex / glm-5.3 / low",
  "diagnose = codex / glm-5.3 / low",
  "implement = codex / glm-5.3 / low",
  "review = codex / glm-5.3 / low",
  "report_interval = 30s",
  "",
].join("\n");

const ORCA_CONTEXT_ENV_KEYS = [
  "ORCA_AGENT_HOOK_ENDPOINT", "ORCA_AGENT_HOOK_TOKEN", "ORCA_AGENT_HOOK_PORT",
  "ORCA_AGENT_HOOK_ENV", "ORCA_AGENT_HOOK_TRANSPORT", "ORCA_AGENT_HOOK_VERSION",
  "ORCA_AGENT_PANE", "ORCA_PANE_KEY", "ORCA_TAB_ID", "ORCA_WORKSPACE_ID", "ORCA_WORKTREE_ID",
];

export function isolatedEnv(handle = null, extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of ORCA_CONTEXT_ENV_KEYS) delete env[key];
  if (handle === null) delete env.ORCA_TERMINAL_HANDLE;
  else env.ORCA_TERMINAL_HANDLE = handle;
  return env;
}

export function log(...args) {
  console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...args);
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

export async function run(file, args, { cwd, env, input, timeout = 120_000 } = {}) {
  const childEnv = env ?? isolatedEnv(null);
  try {
    const { stdout } = await execFileAsync(file, args, {
      cwd, env: childEnv, input, timeout, encoding: "utf8", maxBuffer: 20 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const detail = [error.stderr, error.stdout].filter(Boolean).join("\n").trim();
    if (detail) error.message = `${error.message}\n${detail}`;
    throw error;
  }
}

export function parseJsonOutput(text) {
  const value = String(text).trim();
  try { return JSON.parse(value); } catch { /* flowctl may print one JSON line. */ }
  for (const line of value.split("\n").reverse()) {
    try { return JSON.parse(line); } catch { /* Try the previous line. */ }
  }
  throw new Error(`output is not JSON:\n${value.slice(0, 2000)}`);
}

function toyRepoProblemText(dir, reason) {
  return [
    "e2e 前置缺失：",
    `toy 仓库 ${dir} ${reason}。`,
    `准备：gh repo clone ${TOY_GITHUB} ${dir}；或设 FLOW_E2E_TOY_REPO=<已克隆的路径>。`,
    "（npm run file-smoke 不需要 toy 仓库）",
  ].join("");
}

function isToyRepoOrigin(url) {
  const normalized = String(url).trim().replace(/\.git$/, "");
  return [
    `https://github.com/${TOY_GITHUB}`,
    `git@github.com:${TOY_GITHUB}`,
    `ssh://git@github.com/${TOY_GITHUB}`,
  ].includes(normalized);
}

export async function toyRepoProblem(dir = TOY_REPO) {
  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) return toyRepoProblemText(dir, "不是目录");
  } catch (error) {
    if (error.code === "ENOENT") return toyRepoProblemText(dir, "不存在");
    return toyRepoProblemText(dir, `无法检查（${error.message}）`);
  }
  try {
    await run("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
  } catch {
    return toyRepoProblemText(dir, "不是 git 仓库");
  }
  let origin = "";
  try {
    origin = (await run("git", ["-C", dir, "remote", "get-url", "origin"])).trim();
  } catch { /* A missing origin is reported by the check below. */ }
  if (!isToyRepoOrigin(origin)) {
    const actual = origin || "<未设置>";
    return toyRepoProblemText(dir, `的 origin 不是 ${TOY_GITHUB}，实际是 ${actual}`);
  }
  return null;
}

export async function requireToyRepo() {
  const problem = await toyRepoProblem();
  if (problem) {
    const error = new Error(problem);
    error.stack = problem;
    throw error;
  }
}

export async function orca(args, options = {}) {
  const parsed = parseJsonOutput(await run("orca", args, options));
  if (parsed?.ok !== true) throw new Error(`orca ${args.join(" ")} failed: ${parsed?.error?.message ?? "unknown error"}`);
  return parsed.result;
}

export async function gh(args, options = {}) {
  return run("gh", args, { cwd: TOY_REPO, ...options });
}

export async function ghJson(args, options = {}) {
  return parseJsonOutput(await gh(args, options));
}

export async function git(args, { cwd = TOY_REPO, ...options } = {}) {
  return run("git", args, { cwd, ...options });
}

export async function flowctl(context, args, { timeout = 150_000 } = {}) {
  return run("node", [FLOWCTL, ...args], {
    cwd: context.cwd ?? TOY_REPO,
    env: isolatedEnv(context.terminalHandle, { FLOW_ROUTES_FILE: context.routesFile }),
    timeout,
  });
}

export async function createRoutesFile() {
  const directory = (await run("mktemp", ["-d"])).trim();
  const file = path.join(directory, "routes");
  await fs.writeFile(file, CHEAPEST_ROUTES, "utf8");
  return { directory, file };
}

export async function removeRoutesFile(routes) {
  if (!routes) return;
  await fs.rm(routes.file, { force: true });
  await fs.rmdir(routes.directory);
}

export async function createIssue({ title, body, labels }) {
  const url = (await gh(["issue", "create", "--title", title, "--body", body, "--label", labels.join(",")])).trim();
  const id = Number(url.split("/").at(-1));
  assert.ok(Number.isInteger(id) && id > 0, `unexpected issue URL: ${url}`);
  return id;
}

async function ensureReadyForHumanLabel() {
  const labels = await ghJson(["label", "list", "--json", "name", "--limit", "100"]);
  if (labels.some((label) => label.name === "ready-for-human")) return;
  await gh(["label", "create", "ready-for-human", "--color", "0E8A16", "--description", "必须由负责人完成"]);
}

export async function createSubIssue(flowId, { title, body, labels = [], blockedBy = [] }) {
  if (labels.includes("ready-for-human")) await ensureReadyForHumanLabel();
  const args = [
    "issue", "create", "--parent", String(flowId), "--title", title, "--body", body,
    ...(labels.length > 0 ? ["--label", labels.join(",")] : []),
    ...(blockedBy.length > 0 ? ["--blocked-by", blockedBy.map(String).join(",")] : []),
  ];
  const url = (await gh(args)).trim();
  const id = Number(url.split("/").at(-1));
  assert.ok(Number.isInteger(id) && id > 0, `unexpected sub-issue URL: ${url}`);
  return id;
}

export async function issueView(flowId, fields = "labels,state,body,title,url,comments") {
  return ghJson(["issue", "view", String(flowId), "--json", fields]);
}

export async function issueComment(flowId, body) {
  return gh(["issue", "comment", String(flowId), "--body", body]);
}

export async function subIssues(flowId) {
  return ghJson(["api", `repos/${TOY_GITHUB}/issues/${flowId}/sub_issues`]);
}

export async function flowPRs(flowId) {
  return ghJson(["pr", "list", "--head", `flow-${flowId}`, "--state", "all", "--json", "number,url,state,body", "--limit", "5"]);
}

export async function worktreeFor(flowId) {
  const text = await git(["worktree", "list", "--porcelain"]);
  let current = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
    if (line === `branch refs/heads/flow-${flowId}` && current) return current;
  }
  return null;
}

export async function createFlowWorktree(flowId) {
  await git(["fetch", "origin", "main"], { timeout: 120_000 });
  await orca([
    "worktree", "create", "--repo", `path:${TOY_REPO}`, "--name", `flow-${flowId}`,
    "--branch", `flow-${flowId}`, "--base-branch", "origin/main", "--issue", String(flowId),
    "--no-parent", "--json",
  ], { timeout: 300_000 });
  const worktree = await worktreeFor(flowId);
  assert.ok(worktree, `no worktree was created for flow-${flowId}`);
  return worktree;
}

export async function createTerminal(worktree, title) {
  const result = await orca([
    "terminal", "create", "--worktree", `path:${worktree}`, "--title", title,
    "--command", "printf 'e2e isolated terminal\\n'", "--json",
  ], { timeout: 60_000 });
  const handle = result?.terminal?.handle;
  assert.equal(typeof handle, "string", "terminal create returned no handle");
  return handle;
}

export async function closeTerminal(handle) {
  if (!handle) return;
  await orca(["terminal", "close", "--terminal", handle, "--tab", "--json"], { timeout: 60_000 }).catch(() => {});
}

export async function terminalsIn(worktree) {
  return (await orca(["terminal", "list", "--worktree", `path:${worktree}`, "--json"])).terminals ?? [];
}

export async function readTerminal(handle, limit = 120) {
  const result = await orca(["terminal", "read", "--terminal", handle, "--limit", String(limit), "--json"], { timeout: 30_000 });
  return result?.terminal ?? {};
}

export async function sendTerminal(handle, text) {
  return orca(["terminal", "send", "--terminal", handle, "--text", text, "--enter", "--json"], { timeout: 60_000 });
}

export async function runCurrentFor(handle) {
  return (await orca(["orchestration", "run-current", "--from", handle, "--json"]))?.runId ?? null;
}

export async function runShow(runId) {
  return orca(["orchestration", "run-show", "--id", runId, "--full", "--json"]);
}

export async function runListFor(flowId) {
  const list = await orca(["orchestration", "run-list", "--limit", "100", "--json"]);
  return (list.runs ?? []).filter((entry) => String(entry.objective ?? "").startsWith(`flow-${flowId}: `));
}

export async function tasksFor(runId) {
  const result = await orca(["orchestration", "task-list", "--run", String(runId), "--full", "--json"], { timeout: 60_000 });
  return result?.tasks ?? [];
}

export async function pendingGates(runId) {
  const result = await orca(["orchestration", "gate-list", "--run", runId, "--status", "pending", "--json"]);
  return result?.gates ?? result ?? [];
}

export async function assertRunBinding(handle, runId) {
  assert.equal(await runCurrentFor(handle), runId, "run-current does not point at the isolated terminal");
  const shown = await runShow(runId);
  assert.equal(shown?.run?.coordinator_handle, handle, "run-create bound another terminal");
}

export async function seedCommit(worktree, { replace = {}, append = {} }, message) {
  const files = new Set([...Object.keys(replace), ...Object.keys(append)]);
  for (const [file, replacements] of Object.entries(replace)) {
    const target = path.join(worktree, file);
    let source = await fs.readFile(target, "utf8");
    for (const [from, to] of replacements) {
      assert.ok(source.includes(from), `seed source ${file} does not contain: ${from}`);
      source = source.replace(from, to);
    }
    await fs.writeFile(target, source, "utf8");
  }
  for (const [file, text] of Object.entries(append)) {
    await fs.appendFile(path.join(worktree, file), text, "utf8");
  }
  await git(["add", "--", ...files], { cwd: worktree });
  await git(["-c", "user.name=orca-e2e", "-c", "user.email=orca-e2e@example.invalid", "commit", "-m", message], { cwd: worktree });
}

export async function commitBodies(worktree) {
  const text = await git(["log", "origin/main..HEAD", "--format=%B%x00"], { cwd: worktree });
  return text.split("\0").map((body) => body.trim()).filter(Boolean);
}

async function flowctlExec(context, action) {
  return parseJsonOutput(await flowctl(context, ["exec", String(context.flowId), JSON.stringify(action)], { timeout: 180_000 }));
}

export async function drive(context, {
  complete, interact, deadlineMs = 480_000, answerQuestion, onAwaitHuman, onDispatch,
} = {}) {
  const deadline = Date.now() + deadlineMs;
  const checkComplete = async (action = null) => complete !== undefined && await complete(action, context);
  while (Date.now() < deadline) {
    const action = parseJsonOutput(await flowctl(context, ["next", String(context.flowId)]));
    log(`next → ${JSON.stringify(action).slice(0, 240)}`);
    switch (action.type) {
      case "bind_run": {
        const receipt = await flowctlExec(context, action);
        context.runId = receipt.runId;
        await assertRunBinding(context.terminalHandle, receipt.runId);
        log(`Run ${receipt.runId} bound to disposable terminal ${context.terminalHandle} (verified)`);
        break;
      }
      case "launch_design": {
        const receipt = await flowctlExec(context, action);
        context.designHandle = receipt.handle;
        log(`design session launched: ${receipt.handle}`);
        break;
      }
      case "dispatch": {
        const receipt = await flowctlExec(context, action);
        if (receipt.rejected || receipt.error) throw new Error(`dispatch rejected: ${receipt.say ?? receipt.error}`);
        log(`dispatched task ${receipt.taskId} (dispatch ${receipt.dispatchId})`);
        if (onDispatch) await onDispatch(action, context, receipt);
        break;
      }
      case "notify_human": {
        const receipt = await flowctlExec(context, action);
        log(`notify_human → ${receipt.say ?? JSON.stringify(receipt)}`);
        break;
      }
      case "set_stage":
      case "close_ticket": {
        const receipt = await flowctlExec(context, action);
        log(`${action.type} → ${receipt.say ?? receipt.stage ?? ""}`);
        if (await checkComplete(action)) return { complete: true };
        break;
      }
      case "finish": {
        const receipt = await flowctlExec(context, action);
        return { finished: true, receipt };
      }
      case "await_human":
      case "wait": {
        if (action.type === "await_human" && onAwaitHuman && await onAwaitHuman(action, context)) break;
        if (interact) await interact(context);
        const output = await flowctl(context, ["wait", String(context.flowId)], { timeout: Math.min(deadline - Date.now() + 10_000, 90_000) });
        const result = parseJsonOutput(output);
        for (const message of result.messages ?? []) {
          if (message.kind === "question") {
            const text = answerQuestion ? answerQuestion(message, context) : "按 Flow issue 正文中的预设信息回答；不要提问。";
            await flowctlExec(context, { type: "reply", messageId: message.id, text });
          }
        }
        if (await checkComplete(null)) return { complete: true };
        break;
      }
      case "open_gate":
      case "await_gate":
        throw new Error(`unexpected Gate in a single-Stage try: ${JSON.stringify(action)}`);
      case "stop_worker":
        throw new Error(`worker stalled: ${JSON.stringify(action)}`);
      case "exit":
        throw new Error(`Flow exited early: ${action.reason}`);
      case "escalate":
        throw new Error(`Flow escalated: ${action.message}`);
      default:
        throw new Error(`unexpected action: ${JSON.stringify(action)}`);
    }
  }
  throw new Error(`stage timed out after ${formatDuration(deadlineMs)}`);
}

export function makeDesignInteractor({ maxSends = 3, minAgeMs = 30_000, cooldownMs = 45_000, forceAfterMs = 120_000 } = {}) {
  const state = { sent: 0, lastAt: 0, bornAt: Date.now() };
  return async (context) => {
    if (!context.designHandle || state.sent >= maxSends) return;
    if (context.flowId && hasDesignDone((await issueView(context.flowId, "comments")).comments)) return;
    const age = Date.now() - state.bornAt;
    if (age < minAgeMs || Date.now() - state.lastAt < cooldownMs) return;
    const terminal = await readTerminal(context.designHandle, 100).catch(() => ({}));
    const tail = String((terminal.tail ?? []).join("\n")).trimEnd().slice(-2500);
    const asking = /[?？]|question|问题/.test(tail.split("\n").slice(-8).join("\n"));
    if (!asking && age < forceAfterMs) return;
    log(`sending preset Design answer ${state.sent + 1}/${maxSends}`);
    await sendTerminal(context.designHandle, PRESET_REPLY);
    state.sent += 1;
    state.lastAt = Date.now();
  };
}

export function hasDesignDone(comments) {
  return (comments ?? []).some((comment) => String(comment.body ?? "").trim().startsWith("<!-- flow:design-done -->"));
}

export function designSessionHandles(comments) {
  const handles = [];
  for (const comment of comments ?? []) {
    const match = String(comment.body ?? "").match(/<!--\s*flow:design-session handle=(term_[^ ]+)/);
    if (match) handles.push(match[1]);
  }
  return [...new Set(handles)];
}

async function runIdsFor(context) {
  const listed = context.flowId ? await runListFor(context.flowId).catch(() => []) : [];
  return [...new Set([...(context.runId ? [context.runId] : []), ...listed.map((run) => run.id)])].filter(Boolean);
}

async function addRunCoordinatorTargets(context, targets) {
  for (const runId of await runIdsFor(context)) {
    const handle = (await runShow(runId).catch(() => null))?.run?.coordinator_handle;
    if (handle) targets.push({ role: "coordinator", handle, runId });
  }
}

async function addWorkerTargets(context, targets) {
  for (const runId of await runIdsFor(context)) {
    const workers = await orca(["orchestration", "worker-list", "--run", runId, "--json"], { timeout: 60_000 }).catch(() => null);
    for (const worker of workers?.workers ?? []) {
      if (!worker.terminal) continue;
      targets.push({
        role: "worker",
        handle: worker.terminal,
        runId,
        taskId: worker.taskId ?? null,
        dispatchId: worker.dispatchId ?? null,
        liveness: worker.liveness ?? null,
      });
    }
  }
}

function dumpFileSafe(value) {
  return String(value).replace(/[^a-zA-Z0-9_.-]/g, "_");
}

export async function dumpFailureTerminals(context, failure) {
  if (!context?.flowId && !context?.worktree) return null;
  const directory = (await run("mktemp", ["-d"])).trim();
  const targets = [];
  if (context.coordinatorHandle) targets.push({ role: "coordinator", handle: context.coordinatorHandle, runId: context.runId ?? null });
  else if (context.terminalHandle) targets.push({ role: "coordinator", handle: context.terminalHandle, runId: context.runId ?? null });
  await addRunCoordinatorTargets(context, targets).catch(() => {});
  const issue = context.flowId ? await issueView(context.flowId, "comments").catch(() => ({})) : {};
  const designHandles = new Set([
    ...(context.designHandle ? [context.designHandle] : []),
    ...designSessionHandles(issue.comments),
  ]);
  for (const handle of designHandles) targets.push({ role: "design", handle, runId: context.runId ?? null });
  await addWorkerTargets(context, targets).catch(() => {});

  const seen = new Set();
  const unique = targets.filter((target) => {
    if (!target.handle || seen.has(`${target.role}:${target.handle}`)) return false;
    seen.add(`${target.role}:${target.handle}`);
    return true;
  });
  const summary = { directory, failure: String(failure?.message ?? failure ?? ""), flowId: context.flowId ?? null, worktree: context.worktree ?? null, terminals: [] };

  for (const [index, target] of unique.entries()) {
    const read = await readTerminal(target.handle, 240).catch((error) => ({ readError: String(error.message) }));
    const tail = (read.tail ?? []).map((line) => String(line));
    const metadata = [
      `role: ${target.role}`,
      `handle: ${target.handle}`,
      `runId: ${target.runId ?? "unknown"}`,
      ...target.taskId ? [`taskId: ${target.taskId}`] : [],
      ...target.dispatchId ? [`dispatchId: ${target.dispatchId}`] : [],
      ...target.liveness ? [`liveness: ${target.liveness}`] : [],
      `status: ${read.status ?? "unknown"}`,
      `source: ${read.source ?? "unknown"}`,
      `truncated: ${read.truncated ?? "unknown"}`,
      `limited: ${read.limited ?? "unknown"}`,
      `returnedLineCount: ${read.returnedLineCount ?? tail.length}`,
      ...read.readError ? [`readError: ${read.readError}`] : [],
      "tail:",
    ];
    const file = path.join(directory, `${String(index + 1).padStart(2, "0")}-${dumpFileSafe(target.role)}-${dumpFileSafe(target.handle)}.txt`);
    await fs.writeFile(file, [...metadata, ...tail].join("\n"), "utf8");
    summary.terminals.push({ role: target.role, handle: target.handle, file, status: read.status ?? "unknown" });
    log(`failure terminal dump: ${file}`);
    console.log(`===== ${target.role} ${target.handle} (last ${Math.min(40, tail.length)} lines) =====`);
    console.log(tail.slice(-40).join("\n") || "(no terminal output)");
  }
  await fs.writeFile(path.join(directory, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  log(`failure terminal dump directory: ${directory}${unique.length === 0 ? " (no terminals found)" : ""}`);
  return directory;
}

async function stopLiveWorkers(flowId, worktree) {
  for (const run of await runListFor(flowId)) {
    const workers = await orca(["orchestration", "worker-list", "--run", run.id, "--json"]);
    for (const worker of workers.workers ?? []) {
      if (worker.dispatchId && worker.liveness !== "exited" && String(worker.workspace ?? "").endsWith(`::${worktree}`)) {
        await orca(["orchestration", "worker-stop", "--dispatch", String(worker.dispatchId), "--json"], { timeout: 60_000 }).catch(() => {});
      }
    }
  }
}

async function closeIssues(flowId) {
  for (const ticket of await subIssues(flowId).catch(() => [])) {
    if (String(ticket.state).toUpperCase() === "OPEN") {
      await gh(["issue", "close", String(ticket.number), "--comment", "orca-workflow e2e cleanup"]);
    }
  }
  const issue = await issueView(flowId, "state");
  if (String(issue.state).toUpperCase() === "OPEN") {
    await gh(["issue", "close", String(flowId), "--comment", "orca-workflow e2e cleanup"]);
  }
}

export async function cleanup(context) {
  if (!context) return [];
  const errors = [];
  const step = (label, task) => task().catch((error) => {
    errors.push(`${label}: ${String(error.message).split("\n")[0]}`);
    log(`cleanup ${label} failed: ${String(error.message).split("\n")[0]}`);
  });
  const branch = `flow-${context.flowId}`;

  if (context.flowId) await step("flowctl stop", async () => {
    const issue = await issueView(context.flowId, "labels,state");
    const status = (issue.labels ?? []).map((label) => label.name ?? label).find((label) => label.startsWith("flow:"));
    if (status === "flow:active" || status === "flow:ready") {
      const output = await flowctl({ ...context, terminalHandle: null }, ["stop", String(context.flowId)], { timeout: 180_000 });
      log(`flowctl stop → ${output.trim().split("\n").at(-1)}`);
    }
  });
  if (context.worktree) {
    await step("stop workers", () => stopLiveWorkers(context.flowId, context.worktree));
    await step("close worktree terminals", () => orca([
      "terminal", "close", "--worktree", `path:${context.worktree}`, "--all", "--json",
    ], { timeout: 120_000 }));
  }
  await step("close isolated terminal", () => closeTerminal(context.terminalHandle));
  if (context.flowId) {
    await step("close PR", async () => {
      const pr = (await flowPRs(context.flowId)).find((entry) => String(entry.state).toUpperCase() === "OPEN");
      if (pr) await gh(["pr", "close", String(pr.number), "--comment", "orca-workflow e2e cleanup"]);
    });
    await step("delete remote branch", async () => {
      try { await git(["push", "origin", "--delete", branch]); }
      catch (error) { if (!/remote ref does not exist/i.test(String(error.message))) throw error; }
    });
    await step("close issues", () => closeIssues(context.flowId));
  }
  if (context.worktree) {
    await step("remove worktree", () => orca([
      "worktree", "rm", "--worktree", `path:${context.worktree}`, "--force", "--json",
    ], { timeout: 180_000 }));
  }
  if (context.flowId) {
    await step("delete local branch", async () => {
      try { await git(["branch", "-D", branch]); }
      catch (error) { if (!/branch.*not found/i.test(String(error.message))) throw error; }
    });
  }
  await step("prune", () => git(["fetch", "--prune", "origin"]));
  await step("remove Route file", () => removeRoutesFile(context.routes));
  return errors;
}

async function flowCleanState() {
  const [issues, prs, branches, worktrees] = await Promise.all([
    ghJson(["issue", "list", "--state", "open", "--json", "number", "--limit", "100"]),
    ghJson(["pr", "list", "--state", "open", "--json", "number", "--limit", "100"]),
    git(["branch", "-a", "--list", "*flow-*"]),
    git(["worktree", "list", "--porcelain"]),
  ]);
  return {
    issues: issues.map((issue) => issue.number).sort((left, right) => left - right),
    prs: prs.map((pr) => pr.number).sort((left, right) => left - right),
    branches: branches.split("\n").map((line) => line.trim()).filter((line) => line.includes("flow-")).sort(),
    worktrees: worktrees.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length)).sort(),
  };
}

export async function collectFlowCleanBaseline() {
  return flowCleanState();
}

export async function assertFlowClean(baseline = null) {
  const current = await flowCleanState();
  if (baseline === null) {
    assert.deepEqual(current.issues, [], "open issue remains");
    assert.deepEqual(current.prs, [], "open PR remains");
    assert.deepEqual(current.branches, [], "flow branch remains");
    assert.equal(current.worktrees.length, 1, "flow worktree remains");
    return;
  }
  const unexpected = {
    issues: current.issues.filter((number) => !baseline.issues.includes(number)),
    prs: current.prs.filter((number) => !baseline.prs.includes(number)),
    branches: current.branches.filter((branch) => !baseline.branches.includes(branch)),
    worktrees: current.worktrees.filter((worktree) => !baseline.worktrees.includes(worktree)),
  };
  assert.deepEqual(unexpected.issues, [], "open issue remains");
  assert.deepEqual(unexpected.prs, [], "open PR remains");
  assert.deepEqual(unexpected.branches, [], "flow branch remains");
  assert.deepEqual(unexpected.worktrees, [], "flow worktree remains");
}

export async function createFileSmokeRepository() {
  const root = (await run("mktemp", ["-d", "/tmp/orca-flow-file-XXXXXX"])).trim();
  await git(["init", "--initial-branch", "main"], { cwd: root });
  await git(["config", "user.name", "orca-e2e"], { cwd: root });
  await git(["config", "user.email", "orca-e2e@example.invalid"], { cwd: root });
  await git(["config", "flow.tracker", "files"], { cwd: root });
  await fs.mkdir(path.join(root, "test"), { recursive: true });
  await fs.writeFile(path.join(root, "greet.mjs"), [
    "const args = process.argv.slice(2);",
    "const name = args.find((arg) => !arg.startsWith(\"--\")) ?? \"world\";",
    "console.log(`hello, ${name}`);",
    "",
  ].join("\n"), "utf8");
  await fs.writeFile(path.join(root, "test/greet.test.mjs"), [
    "import assert from \"node:assert/strict\";",
    "import { execFile } from \"node:child_process\";",
    "import test from \"node:test\";",
    "import { promisify } from \"node:util\";",
    "",
    "const run = promisify(execFile);",
    "test(\"greets the given name\", async () => {",
    "  assert.equal((await run(process.execPath, [\"greet.mjs\", \"bob\"])).stdout.trim(), \"hello, bob\");",
    "});",
    "",
  ].join("\n"), "utf8");
  await git(["add", "--", "greet.mjs", "test/greet.test.mjs"], { cwd: root });
  await git(["commit", "-m", "Seed file-mode smoke repository"], { cwd: root });
  return (await git(["rev-parse", "--show-toplevel"], { cwd: root })).trim();
}

export async function fileIssueView(context, flowId) {
  return parseJsonOutput(await flowctl(context, ["issue", "show", String(flowId), "--json"]));
}

export async function cleanupFileMode(context) {
  if (!context) return [];
  const errors = [];
  const step = (label, task) => task().catch((error) => {
    errors.push(`${label}: ${String(error.message).split("\n")[0]}`);
    log(`local cleanup ${label} failed: ${String(error.message).split("\n")[0]}`);
  });
  const branch = context.flowId ? `flow-${context.flowId}` : null;

  if (context.flowId) await step("flowctl stop", async () => {
    const issue = await fileIssueView(context, context.flowId);
    const labels = issue.labels ?? [];
    if (issue.state === "OPEN" && (labels.includes("flow:active") || labels.includes("flow:ready"))) {
      await flowctl({ ...context, terminalHandle: null }, ["stop", String(context.flowId)], { timeout: 180_000 });
    }
  });
  if (context.worktree) {
    await step("close worktree terminals", () => orca([
      "terminal", "close", "--worktree", `path:${context.worktree}`, "--all", "--json",
    ], { timeout: 120_000 }));
  }
  await step("close isolated terminal", () => closeTerminal(context.terminalHandle));
  if (context.worktree) {
    await step("remove worktree", () => orca([
      "worktree", "rm", "--worktree", `path:${context.worktree}`, "--force", "--json",
    ], { timeout: 180_000 }));
  }
  if (context.worktreeParent) {
    await step("remove worktree parent", async () => {
      try { await fs.rmdir(context.worktreeParent); }
      catch (error) { if (error.code !== "ENOTEMPTY") throw error; }
    });
  }
  if (branch !== null) {
    await step("delete local branch", async () => {
      try { await git(["branch", "-D", branch], { cwd: context.root }); }
      catch (error) { if (!/branch.*not found/i.test(String(error.message))) throw error; }
    });
  }
  if (context.root) {
    await step("unregister Orca repo", async () => {
      const setups = await orca(["project", "setups", "--json"], { timeout: 120_000 });
      const setup = (setups.setups ?? []).find((entry) => entry.path === context.root);
      if (setup === undefined) return;
      await orca([
        "project", "setup-delete", "--setup", setup.id, "--force", "--json",
      ], { timeout: 120_000 });
    });
  }
  if (context.root) {
    await step("remove temporary repository", () => fs.rm(context.root, { recursive: true, force: true }));
  }
  await step("remove Route file", () => removeRoutesFile(context.routes));
  return errors;
}

export function flowDesignHandle(issue) {
  for (const comment of [...(issue.comments ?? [])].reverse()) {
    const match = String(comment.body ?? "").match(/<!--\s*flow:design-session handle=(term_[^ ]+)/);
    if (match) return match[1];
  }
  return null;
}

export async function answerDesign(issue, sent) {
  const handle = flowDesignHandle(issue);
  if (handle === null || hasDesignDone(issue.comments)) return;
  if (!sent.has(handle)) sent.set(handle, { at: Date.now(), count: 0, lastAt: 0 });
  const state = sent.get(handle);
  if (state.count >= 3) return;
  if (Date.now() - state.at < 20_000 || Date.now() - state.lastAt < 45_000) return;
  const terminal = await readTerminal(handle, 120).catch(() => ({}));
  const tail = String((terminal.tail ?? []).join("\n")).trimEnd().slice(-2500);
  const asking = /[?？]|question|问题/.test(tail.split("\n").slice(-8).join("\n"));
  if (!asking && Date.now() - state.at < 90_000) return;
  log(`Design session asks a question; sending preset reply ${state.count + 1}/3`);
  await sendTerminal(handle, PRESET_REPLY);
  state.count += 1;
  state.lastAt = Date.now();
}

export async function answerGates(runId, coordinatorHandle, sent) {
  if (runId === null || coordinatorHandle === null) return;
  for (const gate of await pendingGates(runId)) {
    const id = String(gate.id ?? gate.gateId ?? "");
    if (!id) continue;
    if (!sent.has(id)) sent.set(id, { count: 0, lastAt: 0 });
    const state = sent.get(id);
    if (state.count >= 3 || Date.now() - state.lastAt < 30_000) continue;
    const question = String(gate.question ?? gate.spec ?? gate.title ?? "");
    const choice = /失败|failure|retry/i.test(question) ? "retry" : "pr";
    log(`Gate pending (${question.slice(0, 100)}); replying ${choice}`);
    await sendTerminal(coordinatorHandle, choice);
    state.count += 1;
    state.lastAt = Date.now();
  }
}
