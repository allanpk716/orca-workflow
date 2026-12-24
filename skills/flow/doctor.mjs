#!/usr/bin/env node
// doctor.mjs — orca-workflow 安装/配置体检（只读、零副作用）。
// 用法: node skills/flow/doctor.mjs [--json]（仓库内或经技能软链调用均可）
// 定位: install.sh / preflight 之前的环境自检，告诉一台新机器（尤其 Windows）还缺什么。
// 刻意独立成文件: 不改 flowctl.mjs，也不计入 test/budget.mjs 的 CODE_FILES（见 docs/adr/0012）。

import fs from "node:fs/promises";
import { accessSync, constants as fsConstants, existsSync, lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MATTPCCOCK_SKILLS, SUPPORTED_AGENTS, formatRoute, parseRoutes, unsupportedAgentAdvice } from "./flowctl.mjs";
import { TRACKER_KINDS, readTrackerSetting, trackerDisplayName } from "./tracker.mjs";

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SKILL_DIR, "../..");

// ---- 纯判断函数（test/doctor.test.mjs 覆盖；I/O 只在下面 collect 段出现） ----

export const ok = (id, summary) => ({ id, status: "ok", summary });
export const warn = (id, summary, fix) => ({ id, status: "warn", summary, fix });
export const fail = (id, summary, fix) => ({ id, status: "fail", summary, fix });
export const skip = (id, summary) => ({ id, status: "skip", summary });

export function parseVersionTag(text) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(text).trim());
  if (match === null) return null;
  return { major: Number(match[1]), minor: Number(match[2] ?? 0), patch: Number(match[3] ?? 0) };
}

export function judgeNodeVersion(text, minMajor = 22) {
  const parsed = parseVersionTag(text);
  if (parsed === null) return fail("node", `无法解析 Node 版本 "${text}"`, "重装 Node.js 22 或更高");
  return parsed.major >= minMajor
    ? ok("node", `${text}（要求 >= v${minMajor}）`)
    : fail("node", `${text} 低于 v${minMajor}`, `安装 Node.js ${minMajor} 或更高`);
}

export function judgePlatform(platform, release = "") {
  if (platform === "win32")
    return warn(
      "platform",
      "原生 Windows 环境",
      "官方支持路线是 WSL2（README “Windows (WSL2)”）；原生复制安装可用，但 flowctl preflight 会因非软链而失败",
    );
  return ok("platform", `${platform} ${release}`.trim());
}

export function isWsl(platform, release = "") {
  return platform === "linux" && /microsoft/i.test(String(release));
}

export function judgeWslCommandPaths(platform, release, paths = {}) {
  if (!isWsl(platform, release)) return [];
  return Object.entries(paths).flatMap(([command, resolvedPath]) => {
    if (typeof resolvedPath !== "string" || !resolvedPath.startsWith("/mnt/")) return [];
    return [
      warn(
        `wsl-path-${command}`,
        `WSL 里 ${command} 解析到 Windows 版 ${resolvedPath}`,
        "请把 WSL 原生安装的目录放到 PATH 前面，或在 /etc/wsl.conf 设 [interop] appendWindowsPath=false",
      ),
    ];
  });
}

// flowctl 全程只认 HOME（routesFilePath、install、技能目录），Windows 的 USERPROFILE 不被识别；
// 所以这里只看 HOME 是否存在，与 flowctl 的视角一致。
export function judgeHomeEnv(platform, hasHome) {
  if (platform !== "win32" || hasHome) return null;
  return warn(
    "home-env",
    "Windows 下未设置 HOME（flowctl 不识别 USERPROFILE）",
    "PowerShell 里先 $env:HOME=\"$env:USERPROFILE\" 再跑 flowctl/doctor；git-bash 里 HOME 默认存在",
  );
}

// scope: ".claude" | ".agents"；kind: "symlink" | "broken-symlink" | "copy" | "missing"。
// copy 时 matchesRepo 表示技能目录里的 flowctl.mjs 与本仓库一致。
export function judgeFlowSkill(scope, kind, matchesRepo = false) {
  const id = `skill-flow(${scope})`;
  if (kind === "symlink") return ok(id, "软链安装（官方 install.sh 路线）");
  if (kind === "broken-symlink")
    return fail(id, "软链存在但目标不可达（仓库挪动或外置盘未挂载？）", "回到 orca-workflow 仓库根目录重跑 ./install.sh");
  if (kind === "missing") return fail(id, "flow 技能未安装", "在 orca-workflow 仓库根目录运行 ./install.sh");
  return warn(
    id,
    matchesRepo ? "复制安装，内容与本仓库一致" : "复制安装，flowctl.mjs 与本仓库不一致（版本漂移）",
    matchesRepo
      ? "复制安装可用但 preflight 的软链断言会失败；每次升级需从仓库重新复制 skills/flow"
      : "从 orca-workflow 仓库重新复制 skills/flow 到技能目录（robocopy /MIR）",
  );
}

export function judgeRoutes({ error, routes } = {}) {
  const flowctl = path.join(SKILL_DIR, "flowctl.mjs");
  if (error !== undefined)
    return fail(
      "routes",
      `Route 表不可用：${error}`,
      "ask the user to pick a Route preset (claude, codex, mixed), then run: " +
        `node ${flowctl} routes init <preset> [--codex-model <id>]`,
    );
  const unsupported = [
    ...new Set(
      Object.values(routes.routes)
        .map((route) => route.agent)
        .filter((agent) => !SUPPORTED_AGENTS.includes(agent)),
    ),
  ];
  if (unsupported.length > 0)
    return fail(
      "routes",
      `Route 表里有不支持的 agent：${unsupported.join("、")}`,
      unsupported.map(unsupportedAgentAdvice).join("；"),
    );
  const lines = Object.entries(routes.routes).map(([key, route]) => `${key}=${formatRoute(route)}`);
  return ok("routes", lines.join("，"));
}

// routeModels: { agent: [model...] }；catalogs: { agent: [id 或完整模型对象] }；errors: { agent: 原因 }。
// Route 表用到的每个 agent 的每个模型，都应在 orca 的该 agent 模型目录里（codex 查 models.json，
// claude 查订阅目录——两边同一口径，flowctl routes set 校验用的也是这份目录）。
// options.claudeMappings：claude 档位 → 已映射的厂商模型（见 claudeAliasMappings）；
// options.routeEntries：Route 表原始条目，用于 effort 校验（沿用 flowctl 的报错口径）；
// options.codexCatalogFile：config.toml 里 model_catalog_json 指向的文件。
export function judgeRouteModels(routeModels, catalogs, errors = {}, options = {}) {
  const { codexCatalogFile = null, claudeMappings = {}, routeEntries = [] } = options;
  const entries = Object.entries(routeModels ?? {});
  const missing = [];
  for (const [agent, models] of entries) {
    if (errors[agent] !== undefined) continue;
    const agentModels = (catalogs[agent] ?? []).map((entry) => (typeof entry === "string" ? { id: entry } : entry));
    for (const model of models) if (!agentModels.some((entry) => entry.id === model)) missing.push(`${agent}/${model}`);
  }
  const effortProblems = [];
  for (const route of routeEntries) {
    if (route.effort === undefined || errors[route.agent] !== undefined) continue;
    const agentModels = (catalogs[route.agent] ?? []).map((entry) =>
      typeof entry === "string" ? { id: entry } : entry,
    );
    const model = agentModels.find((entry) => entry.id === route.model);
    if (!Array.isArray(model?.efforts)) continue;
    const efforts = model.efforts.map((entry) => entry.value);
    if (efforts.includes(route.effort)) continue;
    const note = route.agent === "claude" && claudeMappings[route.model] !== undefined
      ? `（该档位已映射到 ${claudeMappings[route.model]}）`
      : "";
    effortProblems.push({
      agent: route.agent,
      text:
        `${route.agent}/${route.model} does not support effort "${route.effort}" ` +
        `(supported: ${efforts.join(", ")})${note}`,
    });
  }
  if (missing.length > 0 || effortProblems.length > 0)
    return fail(
      "route-models",
      `Route 表的模型/effort 校验未通过：${[...missing, ...effortProblems.map((problem) => problem.text)].join("、")}`,
      routeModelFix(missing, effortProblems, codexCatalogFile),
    );
  const listed = entries.flatMap(([agent, models]) => models.map((model) => `${agent}/${model}`)).join("、");
  const unverified = entries.filter(([agent]) => errors[agent] !== undefined).map(([agent]) => agent);
  if (unverified.length === entries.length)
    return skip("route-models", `模型目录均未能查询（${unverified.map((agent) => errors[agent]).join("；")}），跳过核对`);
  const note = unverified.length > 0 ? `（${unverified.join("、")} 的目录未能查询，未核对）` : "";
  return ok("route-models", `Route 用到的模型齐全：${listed}${note}`);
}

function routeModelFix(missing, effortProblems, codexCatalogFile) {
  const parts = [];
  if (missing.length > 0) {
    const agents = new Set(missing.map((item) => item.split("/")[0]));
    if (agents.has("codex")) parts.push(`codex：在 ${codexCatalogFile ?? "~/.codex/models.json"} 补条目`);
    if (agents.has("claude")) parts.push("claude：检查订阅/登录或 Orca 设置 → Agents → Claude 的环境变量映射");
    if (agents.has("pi")) parts.push("pi：确认真 Pi 已安装并登录");
    parts.push("或 flowctl routes set 换成目录里已有的模型");
  }
  if (effortProblems.length > 0) {
    if (effortProblems.some((problem) => problem.agent === "claude"))
      parts.push("claude：档位映射可在 Orca 设置 → Agents → Claude 的环境变量里调整");
    parts.push("按报错里支持的 effort 调整 Route（flowctl routes set）");
  }
  return parts.join("；");
}

// ---- Agent backend（agent 接入哪家厂商）识别（ADR 0019）----

// claude 目录里的档位别名：官方订阅下 label 就是 Claude 自家名字；接第三方厂商时
// Orca 会把别名映射到厂商模型，label 变成该模型 id（例如 opus → glm-5.3）。
const CLAUDE_TIER_ALIASES = ["opus", "sonnet", "haiku", "fable"];

export function claudeAliasMappings(models) {
  const mappings = {};
  for (const model of models ?? []) {
    if (!CLAUDE_TIER_ALIASES.includes(model.id)) continue;
    const label = String(model.label ?? "");
    const official = label.toLowerCase().startsWith("claude") || label.toLowerCase() === model.id;
    if (!official && label !== "") mappings[model.id] = label;
  }
  return mappings;
}

export function judgeClaudeBackend(models) {
  const entries = Object.entries(claudeAliasMappings(models)).map(([alias, model]) => `claude/${alias} → ${model}`);
  if (entries.length === 0) return ok("backend-claude", "claude：Anthropic 官方");
  return ok(
    "backend-claude",
    `${entries.join("；")}（第三方厂商，由 Orca 设置 → Agents → Claude 的环境变量决定）`,
  );
}

// 只读解析 codex config.toml 顶层的 model_provider / model_catalog_json 和
// [model_providers.<id>] 的 base_url。任何含 key/token 的行整行跳过：绝不读取、
// 也绝不输出密钥（ADR 0019）。够用的行解析，不引入 TOML 依赖。
export function parseCodexConfig(text) {
  const parsed = { provider: null, baseUrl: null, catalogFile: null };
  let section = null;
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      section = line;
      continue;
    }
    if (/key|token/i.test(line)) continue;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (match === null) continue;
    const value = tomlValue(match[2]);
    if (section === null) {
      if (match[1] === "model_provider") parsed.provider = value;
      if (match[1] === "model_catalog_json") parsed.catalogFile = value;
      continue;
    }
    const providerSection = /^\[model_providers\.([^\]]+)\]$/.exec(section);
    if (providerSection !== null && providerSection[1] === parsed.provider && match[1] === "base_url")
      parsed.baseUrl = value;
  }
  return parsed;
}

function tomlValue(raw) {
  const text = raw.trim();
  const quoted = /^(['"])(.*)\1(?:\s+#.*)?$/.exec(text);
  if (quoted !== null) return quoted[2];
  return text.replace(/\s+#.*$/, "");
}

export function judgeCodexBackend(configText) {
  const parsed = parseCodexConfig(configText);
  if (parsed.provider === null) return ok("backend-codex", "codex：OpenAI 官方（model_provider 未设置）");
  const endpoint = parsed.baseUrl === null ? "base_url 未设置" : parsed.baseUrl;
  return ok("backend-codex", `codex：provider=${parsed.provider}（${endpoint}）`);
}

const PURE_VERSION_RE = /^v?\d+(?:\.\d+)*$/;

export function judgePiBackend({ used = false, catalogOk = false, catalogError, version, models = [] } = {}) {
  if (!used) return skip("backend-pi", "Route 未用到 pi，跳过接入检查");
  if (catalogOk) {
    const providers = [
      ...new Set(
        models
          .filter((model) => String(model).includes("/"))
          .map((model) => String(model).split("/")[0]),
      ),
    ];
    return ok(
      "backend-pi",
      providers.length > 0 ? `pi：${providers.join("、")}（每条 Route 可选不同厂商）` : "pi：模型目录可用",
    );
  }
  if (catalogError === undefined) return skip("backend-pi", "pi 的模型目录未查询，跳过接入检查");
  const versionText = String(version ?? "").trim();
  if (version === null)
    return fail(
      "backend-pi",
      "PATH 上没有可用的 pi",
      "安装 @earendil-works/pi-coding-agent；flow 不会自动覆盖已有的 pi 命令",
    );
  if (versionText.includes("Claude Code") || !PURE_VERSION_RE.test(versionText))
    return fail(
      "backend-pi",
      "PATH 上的 pi 不是真 Pi（Orca 1.4.321 起用 Pi RPC 探测模型）",
      "安装 @earendil-works/pi-coding-agent；flow 不会自动覆盖已有的 pi 命令",
    );
  return warn(
    "backend-pi",
    "pi 版本是纯版本号，但模型目录查询失败",
    "确认 Pi 已登录且 Orca 能连上 Pi RPC 后重跑 doctor；或 flowctl routes set 换成目录里已有的模型",
  );
}

export function judgeDshBackend(used = false) {
  if (!used) return skip("backend-dsh", "Route 未用到 dsh，跳过接入检查");
  return ok("backend-dsh", "dsh 固定接 DeepSeek；model/effort 只在 Chat 模式下生效，请在 Orca 里把 dsh 设为 Chat 模式");
}

// 对齐 flowctl preflight 的 HTTPS 凭证检查：https origin 且 URL 不自带凭证时必须有 credential
// helper（preflight 在目标仓库查；doctor 在 orca-workflow 仓库的 origin 上近似机器状态——helper
// 通常由 gh auth setup-git 配成全局）。SSH remote 或带凭证的 URL 不适用，返回 null。
export function judgeCredentialHelper({ origin, helper } = {}) {
  const trimmed = String(origin ?? "").trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    parsed = null;
  }
  if (!trimmed.startsWith("https://") || parsed?.password) return null;
  return String(helper ?? "").trim()
    ? ok("credential-helper", `git 对 ${trimmed.replace(/^https:\/\/[^/@]+@/, "https://")} 有 credential helper`)
    : warn("credential-helper", `git 对 ${trimmed.replace(/^https:\/\/[^/@]+@/, "https://")} 没有 credential helper`, "run: gh auth setup-git");
}

export function judgeTracker(setting) {
  if (setting === null || setting === undefined)
    return fail("tracker", "Tracker：未设置", "运行 /flow tracker");
  if (!TRACKER_KINDS.includes(setting.kind) || !["local", "global"].includes(setting.scope))
    return fail(
      "tracker",
      `Tracker 配置无效：${setting.kind ?? "(missing)"}（${setting.scope ?? "(missing)"}）`,
      "运行 /flow tracker",
    );
  return ok("tracker", `Tracker：${trackerDisplayName(setting.kind)}（${setting.scope === "local" ? "本仓库" : "全局"}）`);
}

// upstream 是 UPSTREAM 文件解析出的 { sha, version }；source 为 null 表示两条来源路线都没找到。
// plugin 来源带 version 时连 version 一起比（对齐 flowctl upstreamWarning 的口径）；checkout 只比 sha。
export function judgeUpstream(upstream, source) {
  if (typeof upstream?.sha !== "string")
    return warn("upstream", "UPSTREAM 文件缺失或没有 gitCommitSha", "从完整的 orca-workflow 仓库运行 doctor；不影响其他检查");
  const pin = `${upstream.sha.slice(0, 7)}${upstream.version ? ` / ${upstream.version}` : ""}`;
  if (source === null)
    return warn("upstream", "找不到 mattpocock-skills 来源（插件注册表与 checkout 均无）", "参照 README 安装 mattpocock 来源；不影响其他检查");
  if (source.sha === null)
    return warn("upstream", `mattpocock-skills（${source.kind}）取不到版本号`, "不影响使用；参照 README 重装 mattpocock 来源");
  const shaOk = source.sha === upstream.sha;
  const versionOk = source.version === null || source.version === upstream.version;
  if (shaOk && versionOk) return ok("upstream", `mattpocock-skills（${source.kind}）与 UPSTREAM 一致（${pin}）`);
  const detail = [
    shaOk ? null : `在 ${source.sha.slice(0, 7)}`,
    versionOk ? null : `version ${source.version} ≠ ${upstream.version ?? "?"}`,
  ].filter(Boolean).join("，");
  return warn("upstream", `mattpocock-skills（${source.kind}）${detail}，UPSTREAM 固定 ${pin}`, "按 README 对齐 UPSTREAM；不一致仅警告");
}

export function doctorExitCode(results) {
  return results.some((result) => result.status === "fail") ? 1 : 0;
}

const STATUS_LABEL = { ok: "[ok]  ", warn: "[warn]", fail: "[fail]", skip: "[skip]" };

export function renderResults(results) {
  const lines = results.map((result) => {
    const head = `${STATUS_LABEL[result.status]} ${result.id}：${result.summary}`;
    return result.fix === undefined ? head : `${head}\n         fix: ${result.fix}`;
  });
  const count = (status) => results.filter((result) => result.status === status).length;
  const parts = ["ok", "warn", "fail", "skip"].filter((status) => count(status) > 0).map((s) => `${count(s)} ${s}`);
  lines.push("", `checks: ${results.length}（${parts.join(" / ")}）`);
  return lines.join("\n");
}

// ---- I/O 收集段 ----

// 与 flowctl 同口径：全程只认 process.env.HOME（缺失时它会把路径拼到相对/盘根位置——
// doctor 如实报告 flowctl 的视角，由 judgeHomeEnv 负责解释 Windows 下缺失 HOME 的后果）。
const flowctlHome = () => process.env.HOME ?? "";

function run(command, args, { timeout = 30_000, cwd } = {}) {
  // 原生 Windows 的 .cmd 垫片（git/gh/orca 等）需要 shell；参数里有动态路径（HOME、注册表
  // installPath），统一双引号包裹防空格断词。注入面评估：参数均来自本机配置文件与自家环境
  // 变量，非攻击者可控内容。
  const onWindows = process.platform === "win32";
  const result = onWindows
    ? spawnSync([command, ...args.map((arg) => `"${arg}"`)].join(" "), { timeout, cwd, encoding: "utf8", windowsHide: true, shell: true })
    : spawnSync(command, args, { timeout, cwd, encoding: "utf8", windowsHide: true });
  if (result.error !== undefined) return null;
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function commandPath(command, pathValue = process.env.PATH) {
  for (const directory of String(pathValue ?? "").split(path.delimiter)) {
    if (directory === "") continue;
    for (const suffix of ["", ".exe"]) {
      const candidate = path.join(directory, `${command}${suffix}`);
      if (!existsSync(candidate)) continue;
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

// 与 flowctl 的 routesFilePath 逐字同口径（FLOW_ROUTES_FILE > XDG_CONFIG_HOME > $HOME/.config）。
function routesPath() {
  if (process.env.FLOW_ROUTES_FILE) return process.env.FLOW_ROUTES_FILE;
  const configHome = process.env.XDG_CONFIG_HOME ?? path.join(flowctlHome(), ".config");
  return path.join(configHome, "orca-workflow", "routes");
}

// codex 的 provider 配置位置：$CODEX_HOME/config.toml，未设置时 ~/.codex/config.toml。
// 只在 Route 用到 codex 时读取，且解析器跳过一切含 key/token 的行。
function codexConfigPath() {
  return path.join(process.env.CODEX_HOME || path.join(flowctlHome(), ".codex"), "config.toml");
}

function skillEntryKind(entryPath) {
  let stat;
  try {
    stat = lstatSync(entryPath);
  } catch {
    return "missing";
  }
  if (!stat.isSymbolicLink()) return "copy";
  // 断链软链（仓库挪动/外置盘未挂载）lstat 成功但 follow 失败——flowctl 的 assertSymlink 会挂。
  return existsSync(entryPath) ? "symlink" : "broken-symlink";
}

async function sameFlowctl(copyPath) {
  const [ours, theirs] = await Promise.all([
    fs.readFile(path.join(SKILL_DIR, "flowctl.mjs"), "utf8").catch(() => null),
    fs.readFile(path.join(copyPath, "flowctl.mjs"), "utf8").catch(() => null),
  ]);
  return ours !== null && ours === theirs;
}

// 与 flowctl 的 mattpocockSource 同序：先查 Claude 插件注册表（条目自带 gitCommitSha 与
// version），命中即用；~/.agents/mattpocock-skills checkout 只是 fallback。注册表缺失或
// 损坏都不阻断（按无来源处理）。
async function mattpocockSource() {
  const registry = path.join(flowctlHome(), ".claude", "plugins", "installed_plugins.json");
  let entry = null;
  try {
    entry = JSON.parse(await fs.readFile(registry, "utf8"))?.plugins?.["mattpocock-skills@mattpocock"]?.[0] ?? null;
  } catch {
    entry = null;
  }
  if (entry !== null)
    return {
      kind: "plugin",
      sha: typeof entry.gitCommitSha === "string" ? entry.gitCommitSha : null,
      version: typeof entry.version === "string" ? entry.version : null,
    };
  const checkout = path.join(flowctlHome(), ".agents", "mattpocock-skills");
  if (existsSync(checkout))
    return { kind: "checkout", sha: run("git", ["-C", checkout, "rev-parse", "HEAD"])?.stdout.trim() || null, version: null };
  return null;
}

async function collectResults() {
  const results = [];
  results.push(judgePlatform(process.platform, os.release()));
  results.push(judgeNodeVersion(process.version));
  const homeWarning = judgeHomeEnv(process.platform, Boolean(process.env.HOME));
  if (homeWarning !== null) results.push(homeWarning);
  if (isWsl(process.platform, os.release())) {
    const paths = {};
    for (const command of ["codex", "node", "gh", "git"]) paths[command] = commandPath(command);
    results.push(...judgeWslCommandPaths(process.platform, os.release(), paths));
  }

  const gitVersion = run("git", ["--version"]);
  if (gitVersion === null || gitVersion.code !== 0)
    results.push(fail("git", "git 不可用（未安装或查询超时）", "安装 git 并加入 PATH"));
  else {
    const name = run("git", ["config", "user.name"], { cwd: REPO_ROOT })?.stdout.trim() ?? "";
    const email = run("git", ["config", "user.email"], { cwd: REPO_ROOT })?.stdout.trim() ?? "";
    const missing = ["user.name", "user.email"].filter((key, index) => (index === 0 ? name : email) === "");
    if (missing.length > 0)
      results.push(fail("git", `git 身份未配置：缺 ${missing.join("、")}`, "git config --global user.name <名字>；user.email 同理"));
    else results.push(ok("git", `身份 ${name} <${email}>`));
    const origin = run("git", ["remote", "get-url", "origin"], { cwd: REPO_ROOT })?.stdout ?? "";
    const helper =
      origin.trim() === ""
        ? ""
        : run("git", ["config", "--get-urlmatch", "credential.helper", origin.trim()], { cwd: REPO_ROOT })?.stdout ?? "";
    const credential = judgeCredentialHelper({ origin, helper });
    if (credential !== null) results.push(credential);
  }

  results.push(judgeTracker(await readTrackerSetting({
    cwd: process.cwd(),
    git: async (args, options = {}) => run("git", args, options)?.stdout ?? "",
  })));

  if (run("gh", ["--version"]) === null)
    results.push(fail("gh", "gh CLI 不可用（未安装或查询超时）", "安装 GitHub CLI 后 gh auth login"));
  else {
    const auth = run("gh", ["auth", "status"]);
    results.push(
      auth !== null && auth.code === 0
        ? ok("gh", "gh 已安装且已登录")
        : fail("gh", "gh 已安装但未登录", "gh auth login，然后 gh auth setup-git"),
    );
  }

  const orcaProbe = run("orca", ["agent", "installed", "--json"]);
  const orcaOk = orcaProbe !== null && orcaProbe.code === 0;
  if (orcaOk) results.push(ok("orca", "orca CLI 可用"));
  else {
    const wslHint = existsSync(path.join(flowctlHome(), ".orca", "cli", "bin", "orca"))
      ? "检测到 ~/.orca/cli/bin/orca：export PATH=\"$HOME/.orca/cli/bin:$PATH\" 后重试"
      : "安装 Orca 应用并启动（WSL 路线见 README “Windows (WSL2)”）";
    results.push(warn("orca", "orca 不在 PATH 或未运行", wslHint));
  }

  for (const scope of [".claude", ".agents"]) {
    const entry = path.join(flowctlHome(), scope, "skills", "flow");
    const kind = skillEntryKind(entry);
    results.push(judgeFlowSkill(scope, kind, kind === "copy" ? await sameFlowctl(entry) : false));
  }

  const missingSkills = MATTPCCOCK_SKILLS.filter((name) => skillEntryKind(path.join(flowctlHome(), ".agents", "skills", name)) === "missing");
  if (missingSkills.length > 0)
    results.push(fail("mattpocock", `缺 mattpocock 技能：${missingSkills.join("、")}`, "在 orca-workflow 仓库根目录运行 ./install.sh"));
  else results.push(ok("mattpocock", `${MATTPCCOCK_SKILLS.length} 个 mattpocock 技能都在位`));

  let routes = null;
  try {
    const text = await fs.readFile(routesPath(), "utf8");
    routes = parseRoutes(text);
    results.push(judgeRoutes({ routes }));
  } catch (error) {
    results.push(judgeRoutes({ error: error.message }));
  }

  if (routes === null) {
    // Route 表读不到时无法知道要核对哪些模型和接入。
  } else {
    const routeEntries = Object.values(routes.routes);
    const byAgent = {};
    for (const route of routeEntries)
      byAgent[route.agent] = [...new Set([...(byAgent[route.agent] ?? []), route.model])];
    const agents = Object.keys(byAgent);
    if (agents.length === 0) results.push(skip("route-models", "Route 表没有条目，跳过核对"));
    else if (!orcaOk) results.push(skip("route-models", "orca 不可用，跳过模型目录核对"));
    else {
      const catalogs = {};
      const errors = {};
      for (const agent of agents) {
        const catalog = run("orca", ["agent", "models", "--agent", agent, "--json"]);
        if (catalog === null || catalog.code !== 0) {
          errors[agent] = "查询失败";
          continue;
        }
        try {
          catalogs[agent] = JSON.parse(catalog.stdout).result.models;
        } catch (error) {
          errors[agent] = `无法解析输出：${error.message}`;
        }
      }
      let codexCatalogFile = null;
      if (byAgent.codex !== undefined) {
        const configText = await fs.readFile(codexConfigPath(), "utf8").catch(() => "");
        codexCatalogFile = parseCodexConfig(configText).catalogFile;
        results.push(judgeCodexBackend(configText));
      }
      if (byAgent.claude !== undefined && catalogs.claude !== undefined)
        results.push(judgeClaudeBackend(catalogs.claude));
      let piVersion = null;
      if (byAgent.pi !== undefined && catalogs.pi === undefined) {
        const probe = run("pi", ["--version"]);
        piVersion = probe === null ? null : `${probe.stdout} ${probe.stderr}`.trim();
      }
      // pi 未用到时只报 skip（不探测、不变红）；用到且目录查询失败才跑 pi --version。
      results.push(
        judgePiBackend({
          used: byAgent.pi !== undefined,
          models: byAgent.pi ?? [],
          catalogOk: catalogs.pi !== undefined,
          catalogError: errors.pi,
          version: piVersion,
        }),
      );
      if (byAgent.dsh !== undefined) results.push(judgeDshBackend(true));
      results.push(
        judgeRouteModels(byAgent, catalogs, errors, {
          codexCatalogFile,
          claudeMappings: catalogs.claude === undefined ? {} : claudeAliasMappings(catalogs.claude),
          routeEntries,
        }),
      );
    }
  }

  const upstreamText = await fs.readFile(path.join(REPO_ROOT, "UPSTREAM"), "utf8").catch(() => "");
  const upstream = {
    sha: upstreamText.match(/gitCommitSha=(\w+)/)?.[1],
    version: upstreamText.match(/^version=(.+)$/m)?.[1]?.trim(),
  };
  results.push(judgeUpstream(upstream, await mattpocockSource()));

  return results;
}

// ---- 入口 ----

async function main() {
  const asJson = process.argv.includes("--json");
  const results = await collectResults();
  console.log(asJson ? JSON.stringify({ results, exitCode: doctorExitCode(results) }, null, 2) : renderResults(results));
  process.exitCode = doctorExitCode(results);
}

// 与 flowctl 的 invokedDirectly() 同构：realpathSync 解析软链（官方 install.sh 的技能入口就是
// 软链，path.resolve 不解析会让经软链调用的 doctor 零输出、exit 0——假成功）。
function invokedDirectly() {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

try {
  if (invokedDirectly()) await main();
} catch (error) {
  console.error(`doctor: ${error.message}`);
  process.exitCode = 1;
}
