import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  claudeAliasMappings,
  judgeClaudeBackend,
  judgeCodexBackend,
  judgeDshBackend,
  parseVersionTag,
  parseCodexConfig,
  judgePiBackend,
  judgeNodeVersion,
  judgePlatform,
  isWsl,
  judgeWslCommandPaths,
  judgeHomeEnv,
  judgeFlowSkill,
  judgeRoutes,
  judgeRouteModels,
  judgeCredentialHelper,
  judgeGh,
  judgeTracker,
  judgeUpstream,
  wslPathCommands,
  doctorExitCode,
  renderResults,
} from "../skills/flow/doctor.mjs";

const DOCTOR = path.resolve("skills/flow/doctor.mjs");

function runDoctor(env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DOCTOR, "--json"], { cwd, env: { ...process.env, ...env } });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("close", (code) => resolve({ code, stdout }));
  });
}

async function doctorFixture() {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-doctor-"));
  const home = path.join(root, "home");
  const config = path.join(root, "config");
  const bin = path.join(root, "bin");
  const routes = path.join(config, "routes");
  const ghLog = path.join(root, "gh.log");
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(config, { recursive: true });
  await fs.writeFile(path.join(bin, "gh"), [
    "#!/bin/sh",
    `echo "$*" >> ${JSON.stringify(ghLog)}`,
    'case "$*" in "auth status") ;; *) exit 2 ;; esac',
    "",
  ].join("\n"));
  await fs.writeFile(path.join(bin, "orca"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "agent installed --json") echo \'{"ok":true,"result":{"agents":[]}}\' ;;',
    '  "agent models "*) echo \'{"ok":true,"result":{"models":[]}}\' ;;',
    "  *) exit 2 ;;",
    "esac",
    "",
  ].join("\n"));
  await Promise.all([
    fs.chmod(path.join(bin, "gh"), 0o755),
    fs.chmod(path.join(bin, "orca"), 0o755),
    fs.writeFile(routes, "report_interval = 30m\nwatch_interval = 30s\n"),
  ]);
  return {
    root,
    ghLog,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: config,
      FLOW_ROUTES_FILE: routes,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: path.join(root, "git-config"),
      GIT_CONFIG_NOSYSTEM: "1",
    },
  };
}

test("parseVersionTag accepts v-prefixed and bare versions", () => {
  assert.deepEqual(parseVersionTag("v26.13.0"), { major: 26, minor: 13, patch: 0 });
  assert.deepEqual(parseVersionTag("22"), { major: 22, minor: 0, patch: 0 });
  assert.equal(parseVersionTag("not-a-version"), null);
});

test("judgeNodeVersion flags old, broken, and current Node", () => {
  assert.equal(judgeNodeVersion("v18.20.4").status, "fail");
  const good = judgeNodeVersion("v22.1.0");
  assert.equal(good.status, "ok");
  assert.match(good.summary, /v22\.1\.0（要求 >= v22）/);
  assert.equal(judgeNodeVersion("garbage").status, "fail");
});

test("judgePlatform warns only on native Windows", () => {
  assert.equal(judgePlatform("linux", "6.8").status, "ok");
  const win = judgePlatform("win32", "10.0");
  assert.equal(win.status, "warn");
  assert.match(win.fix, /WSL2/);
});

test("isWsl only detects Linux Microsoft releases", () => {
  assert.equal(isWsl("linux", "5.15.167.4-microsoft-standard-WSL2"), true);
  assert.equal(isWsl("linux", "6.8.0-Microsoft"), true);
  assert.equal(isWsl("linux", "6.8.0-1017-azure"), false);
  assert.equal(isWsl("darwin", "24.1.0"), false);
  assert.equal(isWsl("win32", "10.0-microsoft"), false);
});

test("judgeWslCommandPaths warns only for WSL commands under /mnt", () => {
  const paths = {
    codex: "/mnt/c/Users/example/npm/codex",
    node: "/usr/bin/node",
    gh: null,
    pi: "/mnt/c/Users/example/npm/pi",
    git: "/mnt/c/Program Files/Git/cmd/git",
  };
  const warnings = judgeWslCommandPaths("linux", "5.15.167.4-microsoft-standard-WSL2", paths);

  assert.deepEqual(warnings.map((result) => result.id), ["wsl-path-codex", "wsl-path-pi", "wsl-path-git"]);
  assert.equal(warnings[0].status, "warn");
  assert.match(warnings[0].summary, /codex 解析到 Windows 版 \/mnt\/c\//);
  assert.match(warnings[0].fix, /appendWindowsPath=false/);
  assert.match(warnings[0].fix, /agent CLI 要在 WSL 里单独安装/);
  assert.match(warnings[0].fix, /npm install -g @earendil-works\/pi-coding-agent/);
  assert.deepEqual(judgeWslCommandPaths("darwin", "24.1.0", paths), []);
  assert.deepEqual(
    judgeWslCommandPaths("linux", "5.15.167.4-microsoft-standard-WSL2", { codex: "/usr/bin/codex" }),
    [],
  );
});

test("wslPathCommands follows Tracker and actually used Route agents", () => {
  assert.deepEqual(wslPathCommands({ trackerKind: "files", routes: null }), ["node", "git"]);
  assert.deepEqual(wslPathCommands({ trackerKind: "github", routes: null }), ["node", "git", "gh"]);
  assert.deepEqual(
    wslPathCommands({
      trackerKind: "files",
      routes: { routes: { coordinator: { agent: "pi" }, design: { agent: "dsh" } } },
    }),
    ["node", "git", "pi", "dsh"],
  );
  assert.deepEqual(
    wslPathCommands({
      trackerKind: "github",
      routes: { routes: { coordinator: { agent: "codex" } } },
    }),
    ["node", "git", "gh", "codex"],
  );
});

test("judgeHomeEnv fires on win32 without HOME (USERPROFILE is irrelevant to flowctl)", () => {
  assert.equal(judgeHomeEnv("linux", false), null);
  assert.equal(judgeHomeEnv("win32", true), null);
  const warnResult = judgeHomeEnv("win32", false);
  assert.equal(warnResult.status, "warn");
  assert.match(warnResult.summary, /不识别 USERPROFILE/);
});

test("judgeFlowSkill distinguishes symlink, broken link, copy, drift, and missing, per scope", () => {
  assert.deepEqual(
    [judgeFlowSkill(".claude", "symlink").id, judgeFlowSkill(".agents", "symlink").id],
    ["skill-flow(.claude)", "skill-flow(.agents)"],
  );
  assert.equal(judgeFlowSkill(".claude", "broken-symlink").status, "fail");
  assert.match(judgeFlowSkill(".claude", "broken-symlink").summary, /目标不可达/);
  assert.equal(judgeFlowSkill(".claude", "copy", true).status, "warn");
  assert.match(judgeFlowSkill(".claude", "copy", true).summary, /一致/);
  assert.match(judgeFlowSkill(".claude", "copy", false).summary, /不一致/);
  assert.equal(judgeFlowSkill(".claude", "missing").status, "fail");
});

test("judgeRoutes reports parse errors and summarises a healthy table", () => {
  const bad = judgeRoutes({ error: "missing route: design" });
  assert.equal(bad.status, "fail");
  assert.match(bad.fix, /routes init <preset>/);
  assert.doesNotMatch(bad.fix, /<orca-workflow>/);
  assert.match(bad.fix, /flowctl\.mjs routes init/);
  const good = judgeRoutes({
    routes: {
      routes: {
        design: { agent: "pi", model: "zai-coding-cn/glm-5.3", effort: "high" },
        implement: { agent: "codex", model: "glm-5.3" },
      },
    },
  });
  assert.equal(good.status, "ok");
  assert.match(good.summary, /design=pi \/ zai-coding-cn\/glm-5\.3 \/ high/);
  assert.match(good.summary, /implement=codex \/ glm-5\.3/);
  const empty = judgeRoutes({ routes: { routes: {} } });
  assert.equal(empty.status, "ok");
  assert.equal(empty.summary, "");
});

test("judgeRoutes rejects agents outside the Supported agent list with advice", () => {
  const result = judgeRoutes({
    routes: {
      routes: {
        design: { agent: "kimi", model: "moonshot-v1" },
        implement: { agent: "qwen-code", model: "qwen3" },
      },
    },
  });
  assert.equal(result.status, "fail");
  assert.match(result.summary, /kimi、qwen-code/);
  assert.match(result.fix, /Kimi 模型请用 pi 接/);
  assert.match(result.fix, /Qwen 请用 pi 接/);
});

test("claudeAliasMappings and judgeClaudeBackend tell official from third-party mappings", () => {
  const officialModels = [
    { id: "claude-opus-5-5", label: "Opus 5.5" },
    { id: "opus", label: "Opus" },
    { id: "sonnet", label: "Sonnet" },
    { id: "haiku", label: "Haiku" },
  ];
  assert.deepEqual(claudeAliasMappings(officialModels), {});
  const official = judgeClaudeBackend(officialModels);
  assert.equal(official.status, "ok");
  assert.equal(official.summary, "claude：Anthropic 官方");

  const mappedModels = [
    { id: "glm-5.3", label: "glm-5.3" },
    { id: "opus", label: "glm-5.3" },
    { id: "sonnet", label: "Sonnet" },
  ];
  assert.deepEqual(claudeAliasMappings(mappedModels), { opus: "glm-5.3" });
  const mapped = judgeClaudeBackend(mappedModels);
  assert.equal(mapped.status, "ok");
  assert.match(mapped.summary, /claude\/opus → glm-5\.3（第三方厂商，由 Orca 设置 → Agents → Claude 的环境变量决定）/);
  assert.doesNotMatch(mapped.summary, /claude\/sonnet/);
});

test("parseCodexConfig reads top-level keys and the selected provider base_url", () => {
  const config = [
    "check_for_update_on_startup = false",
    'model_provider = "zai"',
    'model_catalog_json = "~/.codex/models.json"',
    "",
    "[model_providers.zai]",
    'name = "Zhipu"',
    'base_url = "https://open.bigmodel.cn/api/v1"',
    'experimental_bearer_token = "sk-secret"',
    "",
    "[model_providers.other]",
    'base_url = "https://other.example/v1"',
    "",
  ].join("\n");

  assert.deepEqual(parseCodexConfig(config), {
    provider: "zai",
    baseUrl: "https://open.bigmodel.cn/api/v1",
    catalogFile: "~/.codex/models.json",
  });
  assert.deepEqual(parseCodexConfig(""), { provider: null, baseUrl: null, catalogFile: null });
  assert.equal(parseCodexConfig(null).provider, null);
});

test("parseCodexConfig never reads or exposes key or token lines", () => {
  const config = [
    'model_provider = "zai"',
    "[model_providers.zai]",
    'base_url = "https://api.example/?token=sk-secret"',
    'env_key = "ZAI_TOKEN"',
    'experimental_bearer_token = "sk-secret-token-value"',
    "",
  ].join("\n");
  const parsed = parseCodexConfig(config);
  const rendered = JSON.stringify([parsed, judgeCodexBackend(config)]);

  assert.equal(parsed.provider, "zai");
  assert.equal(parsed.baseUrl, null);
  assert.doesNotMatch(rendered, /sk-secret|ZAI_TOKEN/);
});

test("judgeCodexBackend shows the configured provider or the OpenAI default", () => {
  const official = judgeCodexBackend("check_for_update_on_startup = false\n");
  assert.equal(official.status, "ok");
  assert.match(official.summary, /codex：OpenAI 官方（model_provider 未设置）/);

  const custom = judgeCodexBackend([
    'model_provider = "zai"',
    "[model_providers.zai]",
    'base_url = "https://open.bigmodel.cn/api/v1"',
    "",
  ].join("\n"));
  assert.equal(custom.status, "ok");
  assert.match(custom.summary, /codex：provider=zai（https:\/\/open\.bigmodel\.cn\/api\/v1）/);
});

test("judgePiBackend fails fake pi, accepts a real catalog, and skips when unused", () => {
  assert.equal(judgePiBackend({ used: false }).status, "skip");

  const healthy = judgePiBackend({ used: true, catalogOk: true, models: ["zai-coding-cn/glm-5.3"] });
  assert.equal(healthy.status, "ok");
  assert.match(healthy.summary, /pi：zai-coding-cn（每条 Route 可选不同厂商）/);

  const fake = judgePiBackend({ used: true, catalogError: "查询失败", version: "2.1.346 (Claude Code)" });
  assert.equal(fake.status, "fail");
  assert.match(fake.summary, /PATH 上的 pi 不是真 Pi（Orca 1\.4\.321 起用 Pi RPC 探测模型）/);
  assert.match(fake.fix, /安装 @earendil-works\/pi-coding-agent；flow 不会自动覆盖已有的 pi 命令/);
  assert.equal(judgePiBackend({ used: true, catalogError: "查询失败", version: "pi 1.11" }).status, "fail");
  assert.equal(judgePiBackend({ used: true, catalogError: "查询失败", version: null }).status, "fail");
  assert.equal(judgePiBackend({ used: true, catalogError: "查询失败", version: "1.11.0" }).status, "warn");
});

test("judgeDshBackend explains Chat mode and skips when dsh is unused", () => {
  assert.equal(judgeDshBackend(false).status, "skip");
  assert.match(judgeDshBackend(false).summary, /Route 未用到 dsh/);
  const used = judgeDshBackend(true);
  assert.equal(used.status, "ok");
  assert.match(used.summary, /dsh 固定接 DeepSeek；model\/effort 只在 Chat 模式下生效，请在 Orca 里把 dsh 设为 Chat 模式/);
});

test("judgeRouteModels checks every agent's catalog and degrades on query errors", () => {
  const missing = judgeRouteModels({ codex: ["glm-5.4", "glm-5.3-flash"], claude: ["opus"] }, { codex: ["glm-5.3"], claude: ["opus", "sonnet"] }, {});
  assert.equal(missing.status, "fail");
  assert.match(missing.summary, /codex\/glm-5\.4/);
  assert.doesNotMatch(missing.summary, /claude\/opus/);
  const good = judgeRouteModels({ codex: ["glm-5.3"], claude: ["opus"] }, { codex: ["glm-5.3"], claude: ["opus"] }, {});
  assert.equal(good.status, "ok");
  assert.match(good.summary, /claude\/opus/);
  const partial = judgeRouteModels({ codex: ["glm-5.3"], claude: ["opus"] }, { codex: ["glm-5.3"] }, { claude: "查询失败" });
  assert.equal(partial.status, "ok");
  assert.match(partial.summary, /claude 的目录未能查询，未核对/);
  assert.equal(judgeRouteModels({ codex: ["glm-5.3"] }, {}, { codex: "查询失败" }).status, "skip");
  const empty = judgeRouteModels({ codex: [] }, { codex: [] }, {});
  assert.equal(empty.status, "ok");
});

test("judgeRouteModels adds agent-specific fixes, effort errors, and claude mapping notes", () => {
  const result = judgeRouteModels(
    { codex: ["glm-5.4"], claude: ["opus"] },
    {
      codex: [{ id: "glm-5.3", efforts: [{ value: "low" }, { value: "high" }] }],
      claude: [{ id: "opus", label: "glm-5.3", efforts: [{ value: "low" }, { value: "high" }] }],
    },
    {},
    {
      codexCatalogFile: "~/.codex/custom-models.json",
      claudeMappings: { opus: "glm-5.3" },
      routeEntries: [
        { agent: "claude", model: "opus", effort: "max" },
        { agent: "codex", model: "glm-5.3", effort: "high" },
      ],
    },
  );

  assert.equal(result.status, "fail");
  assert.match(result.summary, /codex\/glm-5\.4/);
  assert.match(result.summary, /claude\/opus does not support effort "max" \(supported: low, high\)/);
  assert.match(result.summary, /该档位已映射到 glm-5\.3/);
  assert.match(result.fix, /~\/\.codex\/custom-models\.json/);
  assert.match(result.fix, /Orca 设置 → Agents → Claude/);
  assert.match(result.fix, /调整 Route/);
});

test("judgeCredentialHelper mirrors preflight for https origins only", () => {
  assert.equal(judgeCredentialHelper({ origin: "git@github.com:o/r.git", helper: "" }), null);
  assert.equal(judgeCredentialHelper({ origin: "", helper: "" }), null);
  assert.equal(judgeCredentialHelper({ origin: "https://user:pass@github.com/o/r", helper: "" }), null);
  const noHelper = judgeCredentialHelper({ origin: "https://github.com/o/r.git", helper: "" });
  assert.equal(noHelper.status, "warn");
  assert.match(noHelper.fix, /gh auth setup-git/);
  assert.equal(judgeCredentialHelper({ origin: "https://github.com/o/r.git", helper: "gh  \n" }).status, "ok");
});

test("judgeGh is GitHub-only and keeps GitHub's three outcomes", () => {
  assert.deepEqual(judgeGh({ kind: "files", installed: false, loggedIn: false }), {
    id: "gh", status: "skip", summary: "文件 Tracker 不需要 gh",
  });
  assert.deepEqual(judgeGh({ kind: null, installed: true, loggedIn: true }), {
    id: "gh", status: "skip", summary: "先选 Tracker；只有 GitHub Tracker 需要 gh",
  });
  assert.deepEqual(judgeGh({ kind: "github", installed: false, loggedIn: false }), {
    id: "gh", status: "fail", summary: "gh CLI 不可用（未安装或查询超时）", fix: "安装 GitHub CLI 后 gh auth login",
  });
  assert.deepEqual(judgeGh({ kind: "github", installed: true, loggedIn: false }), {
    id: "gh", status: "fail", summary: "gh 已安装但未登录", fix: "gh auth login，然后 gh auth setup-git",
  });
  assert.deepEqual(judgeGh({ kind: "github", installed: true, loggedIn: true }), {
    id: "gh", status: "ok", summary: "gh 已安装且已登录",
  });
});

test("judgeTracker reports the selected kind and source, and fails when unset", () => {
  assert.deepEqual(judgeTracker({ kind: "github", scope: "global" }), {
    id: "tracker", status: "ok", summary: "Tracker：GitHub（全局）",
  });
  assert.deepEqual(judgeTracker({ kind: "files", scope: "local" }), {
    id: "tracker", status: "ok", summary: "Tracker：文件 Tracker（本仓库）",
  });
  assert.deepEqual(judgeTracker(null), {
    id: "tracker", status: "fail", summary: "Tracker：未设置", fix: "运行 /flow tracker",
  });
});

test("doctor CLI reads the repository Tracker setting and fails when unset", async () => {
  const fixture = await doctorFixture();
  const repository = path.join(fixture.root, "repo");
  const runGit = (args) => new Promise((resolve) => {
    const child = spawn("git", args, { cwd: repository });
    child.on("close", (code) => resolve(code));
  });
  try {
    await fs.mkdir(repository);
    await runGit(["init", "--initial-branch=main"]);
    const unset = JSON.parse((await runDoctor(fixture.env, repository)).stdout);
    assert.deepEqual(unset.results.find((result) => result.id === "tracker"), {
      id: "tracker", status: "fail", summary: "Tracker：未设置", fix: "运行 /flow tracker",
    });

    for (const kind of ["local", "files"]) {
      await runGit(["config", "flow.tracker", kind]);
      const selected = JSON.parse((await runDoctor(fixture.env, repository)).stdout);
      assert.deepEqual(selected.results.find((result) => result.id === "tracker"), {
        id: "tracker", status: "ok", summary: "Tracker：文件 Tracker（本仓库）",
      });
    }
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("doctor skips gh and credential helper for file Tracker", async () => {
  const fixture = await doctorFixture();
  const repository = path.join(fixture.root, "repo");
  const runGit = (args) => new Promise((resolve) => {
    const child = spawn("git", args, { cwd: repository });
    child.on("close", (code) => resolve(code));
  });
  try {
    await fs.mkdir(repository);
    await runGit(["init", "--initial-branch=main"]);
    await runGit(["remote", "add", "origin", "https://github.com/example/x.git"]);
    await runGit(["config", "flow.tracker", "files"]);
    const selected = JSON.parse((await runDoctor(fixture.env, repository)).stdout);
    const ids = selected.results.map((result) => result.id);

    assert.ok(ids.includes("git"));
    assert.ok(ids.includes("tracker"));
    assert.ok(!ids.includes("credential-helper"));
    assert.deepEqual(selected.results.find((result) => result.id === "gh"), {
      id: "gh", status: "skip", summary: "文件 Tracker 不需要 gh",
    });
    assert.ok(ids.indexOf("git") < ids.indexOf("tracker") && ids.indexOf("tracker") < ids.indexOf("gh"));
    assert.equal(await fs.readFile(fixture.ghLog, "utf8").catch(() => ""), "");
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("judgeUpstream handles missing pin, missing source, and plugin version drift", () => {
  assert.equal(judgeUpstream({}, { kind: "plugin", sha: "abc", version: "1.3.1" }).status, "warn");
  const pin = { sha: "5beb35b040e3de97", version: "1.3.1" };
  assert.equal(judgeUpstream(pin, null).status, "warn");
  assert.equal(judgeUpstream(pin, { kind: "plugin", sha: pin.sha, version: "1.3.1" }).status, "ok");
  const versionDrift = judgeUpstream(pin, { kind: "plugin", sha: pin.sha, version: "1.2.0" });
  assert.equal(versionDrift.status, "warn");
  assert.match(versionDrift.summary, /version 1\.2\.0/);
  assert.equal(judgeUpstream(pin, { kind: "checkout", sha: pin.sha, version: null }).status, "ok");
  assert.equal(judgeUpstream(pin, { kind: "checkout", sha: "deadbeef0000", version: null }).status, "warn");
});

test("doctorExitCode fails only on fail", () => {
  assert.equal(doctorExitCode([{ status: "ok" }, { status: "warn" }, { status: "skip" }]), 0);
  assert.equal(doctorExitCode([{ status: "warn" }, { status: "fail" }]), 1);
});

test("renderResults prints fix hints and a tally", () => {
  const text = renderResults([
    { id: "node", status: "ok", summary: "v26.13.0" },
    { id: "gh", status: "fail", summary: "未登录", fix: "gh auth login" },
    { id: "orca", status: "warn", summary: "不在 PATH", fix: "export PATH" },
    { id: "codex-models", status: "skip", summary: "跳过" },
  ]);
  assert.match(text, /\[fail\] gh：未登录/);
  assert.match(text, /fix: gh auth login/);
  assert.match(text, /\[warn\] orca：不在 PATH/);
  assert.match(text, /\[skip\] codex-models：跳过/);
  assert.match(text, /checks: 4（1 ok \/ 1 warn \/ 1 fail \/ 1 skip）/);
});
