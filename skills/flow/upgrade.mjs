import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isWsl } from "./doctor.mjs";
import { callGit, callOrca, gitEnvironment, globalOrcaEnv, runProcess } from "./flowctl.mjs";
import { flowStateDir } from "./state.mjs";

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SKILL_DIR, "../..");
const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const SUCCESS_TTL = 24 * 60 * 60 * 1000;
const FAILURE_TTL = 60 * 60 * 1000;

export const PLUGIN_KEY = "allanpk716.flow";
export const PLUGIN_SOURCE = "allanpk716/flow-orca-plugin";
export const PLUGIN_URL = "https://github.com/allanpk716/flow-orca-plugin";

function parseReleaseTag(tag) {
  const match = RELEASE_TAG.exec(String(tag));
  if (match === null) return null;
  return { tag: match[0], major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function compareReleaseTags(left, right) {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

function sortedReleases(tags, direction = -1) {
  return [...tags]
    .map((entry) => ({ ...entry, release: parseReleaseTag(entry.tag) }))
    .filter((entry) => entry.release !== null)
    .sort((left, right) => direction * compareReleaseTags(left.release, right.release));
}

function parseRemoteTags(text) {
  const tags = new Map();
  for (const line of String(text).split("\n")) {
    const match = /^([0-9a-f]{40})\trefs\/tags\/(v\d+\.\d+\.\d+)(?:\^\{\})?$/.exec(line.trim());
    if (match === null) continue;
    const previous = tags.get(match[2]) ?? { tag: match[2], commit: match[1] };
    previous.commit = line.includes("^{}") ? match[1] : previous.commit;
    tags.set(match[2], previous);
  }
  return [...tags.values()];
}

function normalizeVersion(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const prefixed = value.trim().startsWith("v") ? value.trim() : `v${value.trim()}`;
  return parseReleaseTag(prefixed)?.tag ?? prefixed;
}

function platformParts(io) {
  if (typeof io.platform === "object" && io.platform !== null) {
    return { platform: io.platform.platform, release: io.platform.release ?? "" };
  }
  return { platform: io.platform ?? process.platform, release: io.release ?? os.release() };
}

function isWindowsPlugin(io) {
  const { platform, release } = platformParts(io);
  return isWsl(platform, release);
}

function normalizeIo(io = {}) {
  return {
    git: io.git ?? callGit,
    orca: io.orca ?? callOrca,
    now: io.now ?? Date.now,
    stateDir: io.stateDir ?? flowStateDir(),
    root: io.root ?? REPO_ROOT,
    print: io.print ?? console.log,
    platform: io.platform,
    release: io.release,
    exec: io.exec ?? runProcess,
  };
}

function cacheFile(stateDir) {
  return path.join(stateDir, "version-check.json");
}

async function readCache(stateDir) {
  try {
    const value = JSON.parse(await fs.readFile(cacheFile(stateDir), "utf8"));
    return value !== null && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

async function invalidateCacheEntry(stateDir, target) {
  const cache = await readCache(stateDir);
  if (!Object.hasOwn(cache, target)) return;
  const nextCache = { ...cache };
  delete nextCache[target];
  try {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(cacheFile(stateDir), `${JSON.stringify(nextCache, null, 2)}\n`);
  } catch {
    // A read-only state directory must not block the upgrade itself.
  }
}

function cacheEntryFresh(entry, now) {
  if (entry === null || typeof entry !== "object") return false;
  if (typeof entry.checkedAt !== "number") return false;
  const age = now() - entry.checkedAt;
  const ttl = entry.error === null ? SUCCESS_TTL : FAILURE_TTL;
  return age < ttl;
}

async function remoteTags(target, url, { cache, nextCache, git, root, now, refresh }) {
  const cached = cache[target];
  if (url !== "" && !refresh && cached?.url === url && cacheEntryFresh(cached, now)) {
    return { entry: cached, refreshed: false };
  }
  let entry;
  if (url === "") {
    entry = { url, tags: [], checkedAt: now(), error: "cannot read remote URL" };
  } else {
    try {
      const output = await git(["ls-remote", "--tags", url], { cwd: root, env: gitEnvironment() });
      entry = { url, tags: parseRemoteTags(output), checkedAt: now(), error: null };
    } catch (error) {
      entry = { url, tags: [], checkedAt: now(), error: error.message };
    }
  }
  nextCache[target] = entry;
  return { entry, refreshed: true };
}

async function mergeBaseRelation(git, root, left, right) {
  try {
    await git(["merge-base", "--is-ancestor", left, right], { cwd: root, env: gitEnvironment() });
    return "ancestor";
  } catch (error) {
    // Exit 1 is git's definitive "no"; anything else (commonly exit 128 for a
    // commit that has not been fetched) means the relation is unknown.
    return error?.exitCode === 1 ? "not-ancestor" : "unknown";
  }
}

async function workflowTagRelations(tags, git, root) {
  const inHead = new Set();
  const containsHead = new Set();
  const unknown = new Set();
  for (const { commit } of tags) {
    const commitRelation = await mergeBaseRelation(git, root, commit, "HEAD");
    if (commitRelation === "ancestor") inHead.add(commit);
    if (commitRelation === "unknown") unknown.add(commit);
    const headRelation = await mergeBaseRelation(git, root, "HEAD", commit);
    if (headRelation === "ancestor") containsHead.add(commit);
    if (headRelation === "unknown") unknown.add(commit);
  }
  return { inHead, containsHead, unknown };
}

function newerTags(tags, baselineTag, excludedCommits = new Set()) {
  const baseline = baselineTag === null ? null : parseReleaseTag(baselineTag);
  if (baseline === null) return sortedReleases(tags).map(({ tag }) => tag).slice(0, 5);
  const candidates = tags.filter(({ tag, commit }) =>
    compareReleaseTags(parseReleaseTag(tag), baseline) > 0 && !excludedCommits.has(commit));
  return sortedReleases(candidates)
    .map(({ tag }) => tag)
    .slice(0, 5);
}

async function workflowOverview({ git, root, remote }) {
  let current = null;
  let describeError = null;
  try {
    const describe = await git(["describe", "--tags"], { cwd: root, env: gitEnvironment() });
    current = describe.trim() || null;
  } catch (error) {
    describeError = error.message;
  }
  const relations = await workflowTagRelations(remote.tags, git, root);
  const includedTags = remote.tags.filter(({ commit }) => relations.inHead.has(commit));
  const baseline = sortedReleases(includedTags)[0]?.tag ?? null;
  const undetermined = relations.unknown.size > 0 && remote.error !== null;
  const devCheckout = remote.tags.length > 0
    && relations.unknown.size === 0
    && !remote.tags.some(({ commit }) => relations.containsHead.has(commit));
  const newer = newerTags(remote.tags, baseline, relations.inHead);
  const latest = sortedReleases(remote.tags)[0]?.tag ?? null;
  const errors = [remote.error, describeError].filter(Boolean);
  return {
    current,
    latest,
    newer,
    devCheckout,
    upgradeCommand: devCheckout || undetermined || newer.length === 0 ? null : "/flow upgrade workflow",
    note: devCheckout ? "开发检出，请手动 git 管理" : null,
    checkedAt: remote.checkedAt,
    error: errors.length === 0 ? null : errors.join("; "),
  };
}

function pluginOverview({ plugin, remote, windows, readError = null }) {
  const installed = plugin !== null;
  const current = plugin === null ? null : normalizeVersion(plugin.version);
  const latest = sortedReleases(remote.tags)[0]?.tag ?? null;
  const currentRelease = current === null ? null : parseReleaseTag(current);
  const newer = currentRelease === null
    ? []
    : sortedReleases(
        remote.tags.filter(({ tag }) => compareReleaseTags(parseReleaseTag(tag), currentRelease) > 0),
      ).map(({ tag }) => tag).slice(0, 5);
  return {
    installed,
    location: windows ? "windows" : "local",
    current,
    latest,
    newer,
    upgradeCommand: installed ? (newer.length === 0 ? null : "/flow upgrade plugin") : "/flow plugin install",
    note: windows
      ? "面板插件在 Windows 侧，无法读取"
      : readError === null ? null : `无法读取面板插件状态：${readError}`,
    checkedAt: remote.checkedAt,
    error: remote.error,
  };
}

async function readPlugin(orca) {
  const result = await orca("plugin", ["list", "--json"]);
  const plugins = Array.isArray(result?.plugins) ? result.plugins : [];
  return plugins.find((entry) => entry?.pluginKey === PLUGIN_KEY) ?? null;
}

export async function versionOverview({ refresh = false, io = {} } = {}) {
  const normalized = normalizeIo(io);
  const gitOptions = { cwd: normalized.root, env: gitEnvironment() };
  const cache = await readCache(normalized.stateDir);
  const nextCache = { ...cache };
  let workflowUrl = "";
  try {
    workflowUrl = (await normalized.git(["remote", "get-url", "origin"], gitOptions)).trim();
  } catch {
    workflowUrl = "";
  }
  const workflowRemote = await remoteTags("workflow", workflowUrl, {
    cache,
    nextCache,
    git: normalized.git,
    root: normalized.root,
    now: normalized.now,
    refresh,
  });
  let fetchError = null;
  if (workflowRemote.refreshed && workflowUrl !== "" && workflowRemote.entry.error === null) {
    try {
      // merge-base needs the remote tag objects locally to tell a dev checkout
      // apart from a checkout that only lags the newest release.
      await normalized.git(["fetch", "--tags", "origin"], gitOptions);
    } catch (error) {
      fetchError = error.message;
    }
  }
  if (fetchError !== null) {
    // The tag list alone cannot classify the checkout without the fetched
    // objects, so record the failure: its TTL throttles the retry instead of
    // caching a success that keeps showing an upgrade hint for 24 hours.
    workflowRemote.entry.error = fetchError;
  }

  const windows = isWindowsPlugin(normalized);
  let pluginUrl = PLUGIN_URL;
  let plugin = null;
  let pluginReadError = null;
  if (!windows) {
    try {
      plugin = await readPlugin(normalized.orca);
    } catch (error) {
      pluginReadError = error.message;
    }
    if (typeof plugin?.source?.url === "string" && plugin.source.url !== "") pluginUrl = plugin.source.url;
  }
  const pluginRemote = await remoteTags("plugin", pluginUrl, {
    cache,
    nextCache,
    git: normalized.git,
    root: normalized.root,
    now: normalized.now,
    refresh,
  });

  if (Object.keys(nextCache).length !== 0) {
    await fs.mkdir(normalized.stateDir, { recursive: true });
    await fs.writeFile(cacheFile(normalized.stateDir), `${JSON.stringify(nextCache, null, 2)}\n`);
  }

  return {
    workflow: await workflowOverview({
      git: normalized.git, root: normalized.root, remote: workflowRemote.entry,
    }),
    plugin: pluginOverview({ plugin, remote: pluginRemote.entry, windows, readError: pluginReadError }),
  };
}

function displayValue(value) {
  return value ?? "未知";
}

function renderVersionOverview(overview) {
  const lines = [];
  const targets = [
    ["orca-workflow", overview.workflow],
    ["面板插件", overview.plugin],
  ];
  for (const [title, target] of targets) {
    lines.push(`${title}：`);
    const windowsSide = target.location === "windows";
    const pluginStateUnknown = target.installed !== undefined && target.note !== null;
    if (target.installed !== undefined && !pluginStateUnknown) {
      lines.push(`已安装：${target.installed ? "是" : "否"}`);
    }
    if (target.location !== undefined) lines.push(`位置：${target.location === "local" ? "本机" : "Windows 侧"}`);
    lines.push(`当前：${displayValue(target.current)}`);
    lines.push(`最新：${displayValue(target.latest)}`);
    lines.push(`较新：${target.newer.length === 0 ? "无" : target.newer.join("、")}`);
    if (target.note !== null) lines.push(`说明：${target.note}`);
    if (target.upgradeCommand !== null && !windowsSide && !pluginStateUnknown) {
      lines.push(`升级：${target.upgradeCommand}`);
    }
    if (target.error !== null) lines.push(`查询失败：${target.error}`);
  }
  return lines;
}

export async function runVersionCommand(args = [], io = {}) {
  const flags = new Set(["--json", "--refresh"]);
  if (args.some((arg) => !flags.has(arg))) throw new Error("usage: flowctl version [--json] [--refresh]");
  const refresh = args.includes("--refresh");
  const overview = await versionOverview({ refresh, io });
  const print = io.print ?? console.log;
  if (args.includes("--json")) {
    print(JSON.stringify(overview, null, 2));
  } else {
    for (const line of renderVersionOverview(overview)) print(line);
  }
  return overview;
}

const UPGRADE_USAGE = "usage: flowctl upgrade [workflow|plugin] [vX.Y.Z] [--force] [--approve <fp>] [--json]";
const VERSION_ARGUMENT = /^v\d+\.\d+\.\d+$/;

function parseLocalTags(text) {
  return String(text)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => {
      const [tag = "", object = "", dereference = ""] = line.split("\t");
      return { tag, commit: dereference !== "" ? dereference : object };
    });
}

async function localReleaseTags(git, root) {
  const output = await git(
    ["for-each-ref", "refs/tags", "--format=%(refname:short)%09%(objectname)%09%(*objectname)"],
    { cwd: root, env: gitEnvironment() },
  );
  return sortedReleases(parseLocalTags(output));
}

async function describeCurrent(git, root) {
  try {
    const output = await git(["describe", "--tags"], { cwd: root, env: gitEnvironment() });
    return output.trim() === "" ? null : output.trim();
  } catch {
    return null;
  }
}

async function headContainedInRelease(releases, git, root) {
  for (const { commit } of releases) {
    if (await mergeBaseRelation(git, root, "HEAD", commit) === "ancestor") return true;
  }
  return false;
}

function flowIdFromPath(value) {
  return /(?:^|[/\\])flow-(\d+)$/.exec(String(value ?? ""))?.[1] ?? null;
}

function flowIdFromObjective(value) {
  return /^flow-(\d+):/.exec(String(value ?? ""))?.[1] ?? null;
}

function workspaceRepository(workspace) {
  const text = String(workspace ?? "");
  const separator = text.indexOf("::");
  return separator === -1 ? null : text.slice(separator + 2) || null;
}

async function pagedOrca(orca, command, args, { env } = {}) {
  const pages = [];
  let cursor = null;
  do {
    const page = await orca(command, [...args, ...(cursor === null ? [] : ["--cursor", cursor])], { env });
    pages.push(page);
    cursor = typeof page?.nextCursor === "string" && page.nextCursor !== "" ? page.nextCursor : null;
  } while (cursor !== null);
  return pages;
}

async function runningFlows({ orca }) {
  const found = new Map();
  const add = (flowId, repository) => {
    found.set(`${flowId ?? "?"}::${repository ?? "?"}`, { flowId, repository });
  };
  try {
    const [runPages, workerPages, terminalList] = await Promise.all([
      pagedOrca(orca, "orchestration", ["run-list", "--limit", "100", "--json"]),
      pagedOrca(orca, "orchestration", ["worker-list", "--terminal-state", "active", "--json"], {
        env: globalOrcaEnv(),
      }),
      orca("terminal", ["list", "--json"]),
    ]);
    const liveTerminals = new Map(
      (terminalList?.terminals ?? [])
        .filter((terminal) => terminal?.verdict === "live")
        .map((terminal) => [terminal.handle, terminal]),
    );
    for (const run of runPages.flatMap((page) => page?.runs ?? [])) {
      const show = await orca("orchestration", ["run-show", "--id", run.id, "--full", "--json"]);
      const terminal = liveTerminals.get(show?.run?.coordinator_handle);
      if (terminal === undefined) continue;
      const repository = terminal.worktreePath ?? null;
      add(flowIdFromObjective(run.objective) ?? flowIdFromPath(repository), repository);
    }
    for (const worker of workerPages.flatMap((page) => page?.workers ?? [])) {
      if (worker?.terminalState !== "active") continue;
      const repository =
        workspaceRepository(worker.workspace) ?? liveTerminals.get(worker.terminal)?.worktreePath ?? null;
      add(flowIdFromPath(repository), repository);
    }
  } catch (error) {
    return { flows: [...found.values()], error };
  }
  return { flows: [...found.values()], error: null };
}

function flowLabel({ flowId, repository }) {
  const id = flowId === null ? "未知 Flow" : `#${flowId}`;
  return repository === null ? id : `${id}（${repository}）`;
}

function workflowResult(status, { from = null, to = null, reason = null, rollback = null } = {}) {
  return { target: "workflow", status, from, to, reason, approval: null, rollback };
}

function execDetail(run) {
  if (run.error !== null && run.error !== undefined) return run.error.message;
  return [run.stderr, run.stdout].filter(Boolean).join("\n").trim() || `exit ${run.code}`;
}

function doctorFindings(run) {
  if (run.error !== null && run.error !== undefined) return { error: run.error.message, items: [] };
  let parsed = null;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    return { error: `无法解析 doctor 输出（exit ${run.code}）`, items: [] };
  }
  const items = (parsed?.results ?? []).filter((item) => item?.status === "fail" || item?.status === "warn");
  return { error: null, items };
}

export async function upgradeWorkflow({ tag = null, force = false, io = {} } = {}) {
  const normalized = normalizeIo(io);
  const git = normalized.git;
  const gitOptions = { cwd: normalized.root, env: gitEnvironment() };
  const target = tag === null ? null : normalizeVersion(tag);

  let status;
  try {
    status = await git(["status", "--porcelain"], gitOptions);
  } catch (error) {
    return workflowResult("failed", { to: target, reason: `git status --porcelain 失败：${error.message}` });
  }
  if (String(status).trim() !== "") {
    return workflowResult("refused", { to: target, reason: "工作区有未提交改动，不升级" });
  }
  try {
    await git(["fetch", "--tags", "origin"], gitOptions);
  } catch (error) {
    return workflowResult("failed", { to: target, reason: `git fetch --tags origin 失败：${error.message}` });
  }
  await invalidateCacheEntry(normalized.stateDir, "workflow");
  const current = await describeCurrent(git, normalized.root);
  let releases;
  try {
    releases = await localReleaseTags(git, normalized.root);
  } catch (error) {
    return workflowResult("failed", {
      from: current, to: target, reason: `git for-each-ref refs/tags 失败：${error.message}`,
    });
  }
  const resolved = target ?? releases[0]?.tag ?? null;
  if (resolved === null) {
    return workflowResult("failed", { from: current, reason: "没有可用的发布版本" });
  }
  const release = releases.find((entry) => entry.tag === resolved);
  if (release === undefined) {
    return workflowResult("failed", { from: current, to: target, reason: `找不到发布版本 ${resolved}` });
  }
  let head;
  try {
    head = (await git(["rev-parse", "HEAD"], gitOptions)).trim();
  } catch (error) {
    return workflowResult("failed", { from: current, to: resolved, reason: `git rev-parse HEAD 失败：${error.message}` });
  }
  if (!(await headContainedInRelease(releases, git, normalized.root))) {
    return workflowResult("refused", {
      from: current,
      to: resolved,
      reason: "这是开发检出（HEAD 有未进入发布版本的提交），不升级；请手动 git checkout",
    });
  }
  if (release.commit === head) {
    return workflowResult("up-to-date", { from: current ?? resolved, to: resolved });
  }
  const { flows, error } = await runningFlows({ orca: normalized.orca });
  if (error !== null && !force) {
    return workflowResult("refused", {
      from: current,
      to: resolved,
      reason: `无法确认本机有没有 Flow 在跑：${error.message}；确认要升级请加 --force`,
    });
  }
  if (flows.length > 0 && !force) {
    return workflowResult("refused", {
      from: current,
      to: resolved,
      reason: `本机还有 Flow 在跑：${flows.map(flowLabel).join("、")}；确认要升级请加 --force`,
    });
  }
  try {
    await git(["checkout", "--detach", resolved], gitOptions);
  } catch (error) {
    return workflowResult("failed", {
      from: current,
      to: resolved,
      reason: `git checkout --detach ${resolved} 失败：${error.message}`,
    });
  }
  const rollback = `git -C ${normalized.root} checkout ${head}`;
  const flowctlScript = path.join(normalized.root, "skills", "flow", "flowctl.mjs");
  const install = await normalized.exec(process.execPath, [flowctlScript, "install"], {
    cwd: normalized.root,
    env: gitEnvironment(),
  });
  if (install.error !== null && install.error !== undefined || install.code !== 0) {
    return workflowResult("failed", {
      from: current,
      to: resolved,
      reason: `install 失败：${execDetail(install)}`,
      rollback,
    });
  }
  const doctorScript = path.join(normalized.root, "skills", "flow", "doctor.mjs");
  const doctorRun = await normalized.exec(process.execPath, [doctorScript, "--json"], {
    // Run from the caller's directory so doctor's tracker check sees the
    // user's project settings, not the orca-workflow checkout.
    cwd: process.cwd(),
    env: gitEnvironment(),
  });
  const doctor = doctorFindings(doctorRun);
  if (doctor.error !== null) {
    return workflowResult("failed", { from: current, to: resolved, reason: `doctor 失败：${doctor.error}`, rollback });
  }
  const result = workflowResult("upgraded", { from: current, to: resolved });
  // doctorItems stays out of the UpgradeResult JSON shape; runUpgradeCommand relays it as text only.
  Object.defineProperty(result, "doctorItems", { value: doctor.items, enumerable: false });
  return result;
}

function renderWorkflowUpgrade(result) {
  const lines = [];
  if (result.status === "upgraded") {
    lines.push(`orca-workflow 已从 ${result.from} 升到 ${result.to}；重开 agent 会话后生效`);
    for (const item of result.doctorItems ?? []) {
      lines.push(`${item.status === "fail" ? "[fail]" : "[warn]"} ${item.id}：${item.summary}`);
      if (item.fix !== undefined) lines.push(`         fix: ${item.fix}`);
    }
  } else if (result.status === "up-to-date") {
    lines.push(`orca-workflow 已是 ${result.to}，无需升级`);
  } else if (result.status === "refused") {
    lines.push(result.reason);
  } else {
    lines.push(`升级失败：${result.reason}`);
    if (result.rollback !== null) lines.push(`退回：${result.rollback}`);
  }
  return lines;
}

const PLUGIN_USAGE = "usage: flowctl plugin install [vX.Y.Z] [--approve <fp>] [--json]";

function pluginResult(status, { from = null, to = null, reason = null, approval = null } = {}) {
  return { target: "plugin", status, from, to, reason, approval, rollback: null };
}

function isApprovalError(error) {
  return error?.exitCode === 3 || error?.code === "approval_required" || error?.code === "approval_stale";
}

function pluginOrcaArgs({ install, target, approve, json = true }) {
  const args = install || target !== null
    ? ["install", target === null ? PLUGIN_SOURCE : `${PLUGIN_SOURCE}@${target}`]
    : ["update", PLUGIN_KEY];
  if (approve !== null && approve !== undefined) args.push("--approve", approve);
  if (json) args.push("--json");
  return args;
}

function orcaCommandText(args) {
  return ["orca", "plugin", ...args].join(" ");
}

function windowsPluginCommand({ install, target, approve }) {
  return orcaCommandText(pluginOrcaArgs({ install: install || target !== null, target, approve, json: false }));
}

function approvalInfo(error, commandText) {
  const data = error?.data ?? null;
  const fingerprint = typeof data?.approvalFingerprint === "string" ? data.approvalFingerprint : null;
  const access = data !== null && data.grants !== undefined ? data.grants : null;
  const command = typeof data?.command === "string" && data.command !== ""
    ? data.command
    : fingerprint === null ? null : `${commandText} --approve ${fingerprint}`;
  return { fingerprint, access, command };
}

async function pluginLatestRelease({ git, root, stateDir, now, plugin }) {
  let pluginUrl = PLUGIN_URL;
  if (typeof plugin?.source?.url === "string" && plugin.source.url !== "") pluginUrl = plugin.source.url;
  const cache = await readCache(stateDir);
  const nextCache = { ...cache };
  const { entry: remote } = await remoteTags("plugin", pluginUrl, {
    cache, nextCache, git, root, now, refresh: true,
  });
  if (nextCache.plugin !== cache.plugin) {
    try {
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(cacheFile(stateDir), `${JSON.stringify(nextCache, null, 2)}\n`);
    } catch {
      // A read-only state directory must not block the upgrade itself.
    }
  }
  return sortedReleases(remote.tags)[0]?.tag ?? null;
}

export async function upgradePlugin({ tag = null, approve = null, install = false, io = {} } = {}) {
  const normalized = normalizeIo(io);
  const target = tag === null ? null : normalizeVersion(tag);
  if (target !== null && !RELEASE_TAG.test(target)) {
    return pluginResult("failed", { to: target, reason: `找不到发布版本 ${target}` });
  }
  if (isWindowsPlugin(normalized)) {
    return pluginResult("refused", {
      to: target,
      reason: `面板插件装在 Orca for Windows：请在 Windows PowerShell 里运行 ${windowsPluginCommand({ install, target, approve })}`,
    });
  }

  let current = null;
  let latest = null;
  let plugin = null;
  if (!install) {
    try {
      plugin = await readPlugin(normalized.orca);
    } catch (error) {
      return pluginResult("failed", {
        to: target,
        reason: `无法读取面板插件状态：${error.message}`,
      });
    }
    if (plugin === null) {
      return pluginResult("refused", {
        to: target,
        reason: "面板插件未安装，请先运行 /flow plugin install",
      });
    }
    current = normalizeVersion(plugin.version);
    if (target === null) {
      latest = await pluginLatestRelease({
        git: normalized.git, root: normalized.root, stateDir: normalized.stateDir, now: normalized.now, plugin,
      });
      if (current === latest) return pluginResult("up-to-date", { from: current, to: latest });
    }
    if (target !== null && current === target) {
      return pluginResult("up-to-date", { from: current, to: target });
    }
  }
  // Orca's plugin install replaces an installed plugin in place, so pinning a
  // version (including a rollback) of an installed plugin also uses install.
  const useInstall = install || target !== null;
  const orcaArgs = pluginOrcaArgs({ install: useInstall, target, approve });
  const commandText = orcaCommandText(orcaArgs);
  try {
    const run = await normalized.orca("plugin", orcaArgs);
    const to = normalizeVersion(run?.version) ?? target ?? latest;
    const from = current ?? normalizeVersion(run?.previousVersion) ?? null;
    if (!useInstall && run?.status !== undefined && run.status !== "updated") {
      return pluginResult("up-to-date", { from, to });
    }
    return pluginResult("upgraded", { from, to });
  } catch (error) {
    if (isApprovalError(error)) {
      return pluginResult("approval_required", {
        from: current, to: target ?? latest, reason: error.message,
        approval: approvalInfo(error, commandText),
      });
    }
    return pluginResult("failed", { from: current, to: target ?? latest, reason: error.message });
  }
}

function renderPluginUpgrade(result) {
  const lines = [];
  if (result.status === "upgraded") {
    lines.push(result.from === null ? `面板插件已安装 ${result.to}` : `面板插件已从 ${result.from} 升到 ${result.to}`);
  } else if (result.status === "up-to-date") {
    lines.push(`面板插件已是 ${result.to}，无需升级`);
  } else if (result.status === "refused") {
    lines.push(result.reason);
  } else if (result.status === "approval_required") {
    lines.push(...String(result.reason ?? "").split("\n"));
    if (result.approval?.command != null) lines.push(`重跑：${result.approval.command}`);
  } else {
    lines.push(`面板插件升级失败：${result.reason}`);
  }
  return lines;
}

function applyUpgradeExitCode(results) {
  if (results.some((result) => result.status === "approval_required")) process.exitCode = 3;
  else if (results.some((result) => result.status === "refused" || result.status === "failed")) process.exitCode = 1;
}

export async function runPluginCommand(args = [], io = {}) {
  const positional = [];
  let json = false;
  let approve = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") json = true;
    else if (arg === "--approve") {
      approve = args[index + 1];
      if (approve === undefined) throw new Error(PLUGIN_USAGE);
      index += 1;
    } else positional.push(arg);
  }
  const [subcommand, tag, ...extra] = positional;
  if (subcommand !== "install" || extra.length > 0) throw new Error(PLUGIN_USAGE);
  if (tag !== undefined && !VERSION_ARGUMENT.test(normalizeVersion(tag))) throw new Error(PLUGIN_USAGE);
  const result = await upgradePlugin({
    tag: tag === undefined ? null : normalizeVersion(tag), approve, install: true, io,
  });
  const print = io.print ?? console.log;
  if (json) print(JSON.stringify(result, null, 2));
  else for (const line of renderPluginUpgrade(result)) print(line);
  applyUpgradeExitCode([result]);
  return result;
}

export async function runUpgradeCommand(args = [], io = {}) {
  const positional = [];
  let force = false;
  let json = false;
  let approve = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") json = true;
    else if (arg === "--force") force = true;
    else if (arg === "--approve") {
      approve = args[index + 1];
      if (approve === undefined) throw new Error(UPGRADE_USAGE);
      index += 1;
    } else positional.push(arg);
  }
  const [target, tag, ...extra] = positional;
  if (extra.length > 0 || (target !== undefined && target !== "workflow" && target !== "plugin")) {
    throw new Error(UPGRADE_USAGE);
  }
  if (tag !== undefined && !VERSION_ARGUMENT.test(normalizeVersion(tag))) throw new Error(UPGRADE_USAGE);
  if (target !== "plugin" && approve !== null) throw new Error(UPGRADE_USAGE);
  if (target === "plugin" && force) throw new Error(UPGRADE_USAGE);
  if (target === undefined && tag !== undefined) throw new Error(UPGRADE_USAGE);
  const normalizedTag = tag === undefined ? null : normalizeVersion(tag);
  const print = io.print ?? console.log;
  let workflowResult = null;
  let pluginUpgrade = null;
  if (target === undefined) {
    workflowResult = await upgradeWorkflow({ force, io });
    pluginUpgrade = await upgradePlugin({ io });
  } else if (target === "workflow") {
    workflowResult = await upgradeWorkflow({ tag: normalizedTag, force, io });
  } else {
    pluginUpgrade = await upgradePlugin({ tag: normalizedTag, approve, io });
  }
  if (json) {
    print(JSON.stringify(workflowResult !== null && pluginUpgrade !== null
      ? { workflow: workflowResult, plugin: pluginUpgrade }
      : (workflowResult ?? pluginUpgrade), null, 2));
  } else if (workflowResult !== null && pluginUpgrade !== null) {
    if (workflowResult.status === "up-to-date" && pluginUpgrade.status === "up-to-date") {
      print("orca-workflow 和面板插件都已是最新版本");
    } else {
      for (const line of renderWorkflowUpgrade(workflowResult)) print(line);
      for (const line of renderPluginUpgrade(pluginUpgrade)) print(line);
    }
  } else if (workflowResult !== null) {
    for (const line of renderWorkflowUpgrade(workflowResult)) print(line);
  } else {
    for (const line of renderPluginUpgrade(pluginUpgrade)) print(line);
  }
  applyUpgradeExitCode([workflowResult, pluginUpgrade].filter((result) => result !== null));
  return workflowResult !== null && pluginUpgrade !== null
    ? { workflow: workflowResult, plugin: pluginUpgrade }
    : (workflowResult ?? pluginUpgrade);
}
