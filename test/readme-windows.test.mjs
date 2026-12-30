import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manualInstallPath = "docs/setup/manual-install.md";
const humanStepFields = ["Agent 告诉用户：", "用户做：", "确认："];

function installSection(manual) {
  assert.ok(manual.includes("## 逐项安装清单"), "manual install must have a checklist section");
  return manual;
}

function checklist(section) {
  return section
    .split("\n")
    .filter((line) => /^### Step [0-9]+[.:] /.test(line));
}

function humanBlocks(section, stepTitle) {
  return section
    .split(/^### Step [0-9]+[.:] /m)
    .filter((block) => block.startsWith(`[人工] ${stepTitle}\n`))
    .map((block) => block.split("\n### ")[0]);
}

function stepBlock(section, stepTitle) {
  return section
    .split(/^### Step [0-9]+[.:] /m)
    .filter((block) => block.startsWith(`${stepTitle}\n`))
    .map((block) => block.split("\n### ")[0])[0];
}

function stepNumber(section, stepTitle) {
  return Number(section.match(new RegExp(`^### Step ([0-9]+)\\. (?:\\[agent\\]|\\[人工\\]) ${stepTitle}$`, "m"))?.[1]);
}

async function readFile(relativePath) {
  return fsp.readFile(path.join(repoRoot, relativePath), "utf8");
}

async function readManual() {
  return readFile(manualInstallPath);
}

async function readFileTrackerSection() {
  const readme = await readFile("docs/usage.md");
  const fileTrackerSection = readme.match(/## File tracker \(no GitHub\)\n\n([\s\S]*?)\n## Recommended workflow/)?.[1];
  assert.ok(fileTrackerSection, "README must have a File tracker section");
  return fileTrackerSection;
}

test("README documents File tracker setup, storage, commands, differences, and risks", async () => {
  const fileTrackerSection = await readFileTrackerSection();
  const normalized = fileTrackerSection.replace(/\s+/g, " ");

  for (const text of [
    "During installation, choose a global default Tracker",
    "skip and choose later",
    "`/flow tracker`",
    "`local` is an alias for `files`",
    "1. File tracker for this repository",
    "2. GitHub for this repository",
    "3. File tracker everywhere",
    "4. GitHub everywhere",
    "`<git-common-dir>/flow/`",
    "is not committed",
    "all worktrees in the repository share it",
    "`/flow issue new`, `/flow issue list`, `/flow issue show <ID>`, `/flow issue comment`, and `/flow issue close`",
    "there is no PR or CI Stage",
    "Review approval makes the Flow ready and `/flow merge <ID>` squash-merges it locally",
    "never pushes",
    "Flow fetches the base branch only when it opens or rebases the Flow",
    "without an `origin`, it uses the local base branch directly",
    "single machine",
    "no backup",
    "not visible on a phone",
    "Deleting `.git` or cloning the repository again loses the Flow records",
    "ADR 0013",
  ]) {
    assert.ok(normalized.includes(text), `File tracker documentation must include: ${text}`);
  }
});

test("README documents the user commands that refuse an unsafe Tracker switch", async () => {
  const fileTrackerSection = await readFileTrackerSection();
  const normalized = fileTrackerSection.replace(/\s+/g, " ");

  assert.ok(
    normalized.includes("`/flow tracker files` / `/flow tracker github` refuses otherwise"),
    "README must show the usable commands for the Tracker switch guard",
  );
  assert.ok(
    !fileTrackerSection.includes("`/flow tracker set`"),
    "README must not document the internal tracker set slash command",
  );
});

test("manual install marks gh as a GitHub-mode prerequisite only", async () => {
  const manual = await readManual();
  const ghStep = manual
    .split("\n")
    .find((line) => line === "### Step 8. [人工] 用设备码登录 GitHub CLI");

  assert.ok(ghStep, "manual install must document the GitHub CLI authentication step");
  assert.match(manual, /使用 GitHub Tracker 时才需要 GitHub 登录/);
  assert.match(manual, /File mode 跳过本步/);
  assert.match(manual, /File mode 跳过本步/);
});

test("manual install checklist pins the UPSTREAM sha", async () => {
  const upstream = await readFile("UPSTREAM");
  const expectedSha = upstream.match(/^gitCommitSha=(.+)$/m)?.[1];
  assert.ok(expectedSha, "UPSTREAM must pin a mattpocock-skills gitCommitSha");

  const section = installSection(await readManual());
  const checkoutSha = section.match(/git -C ~\/\.agents\/mattpocock-skills checkout ([0-9a-f]{40})/)?.[1];

  assert.equal(checkoutSha, expectedSha);
});

test("manual install requires Node 22, recommends nvm in WSL, and rejects apt Node 18", async () => {
  const section = installSection(await readManual());
  const nodeRows = section
    .split("\n")
    .filter((line) => line.startsWith("### Step 4. [agent] 安装 Node 22"));

  assert.equal(nodeRows.length, 1);
  assert.match(nodeRows[0], /安装 Node 22（macOS 和 WSL）/);
  assert.match(section, /不要使用 Ubuntu apt 的 `nodejs`/);
  assert.match(section, /nvm\/v0\.40\.3\/install\.sh \| bash/);
  assert.match(stepBlock(section, "[agent] 安装 Node 22（macOS 和 WSL）"), /macOS 和 WSL 都使用 nvm/);
  assert.doesNotMatch(section, /official Node\.js installer/);
  assert.ok(section.includes("node --version"));
  assert.ok(section.includes("must print v22 or later"));
});

test("manual install has a Bootstrap order section with the human-first handoff", async () => {
  const section = installSection(await readManual());
  const block = section.match(/#### 启动顺序\n\n([\s\S]*?)\n### Step /)?.[1];
  assert.ok(block, "manual install must have a Bootstrap order subsection");
  assert.match(block, /第 0 组 `\[人工\]`/);
  assert.match(block, /安装并启动 Orca/);
  assert.match(block, /wsl --install -d Ubuntu-24\.04/);
  assert.match(block, /把这个发行版加入 Orca for Windows 的 WSL2 host/);
  assert.match(block, /先准备一个能用的 agent CLI/);
  assert.match(block, /普通 WSL shell/);
  assert.match(block, /Step 4 的命令/);
  assert.match(block, /npm install -g @openai\/codex/);
  assert.match(block, /Step 12 手工完成配置和 key/);
  assert.match(block, /agent 从 Step 3 接手/);
});

test("manual install gives platform-specific confirmation for installing Orca", async () => {
  const section = installSection(await readManual());
  const block = humanBlocks(section, "安装并启动 Orca App")[0];

  assert.ok(block, "manual install must have an Orca installation step");
  assert.match(block, /macOS 在新 terminal 运行 `orca --version`/);
  assert.match(block, /Windows 先确认 Orca 窗口已打开并登录/);
  assert.match(block, /Step 2 之后在属于 WSL2 host 的 terminal 里再运行 `orca --version`/);
  assert.doesNotMatch(block, /in a new terminal, `orca --version` prints a version\./);
});

test("manual install sets the git identity before confirming it", async () => {
  const section = installSection(await readManual());
  const block = humanBlocks(section, "提供 git name 和 email")[0];

  assert.ok(block, "manual install must have a git identity step");
  const confirmIndex = block.indexOf("确认：");
  const setNameIndex = block.indexOf("git config --global user.name <name>");
  assert.ok(confirmIndex >= 0, "git identity step must have a confirmation");
  assert.ok(setNameIndex >= 0, "git identity step must show the set command");
  assert.ok(setNameIndex < confirmIndex, "the agent must set the identity before confirming it");
});

test("manual install labels every install step as agent or human", async () => {
  const section = installSection(await readManual());
  const steps = checklist(section);
  const stepNumbers = steps.map((title) => Number(title.match(/^### Step ([0-9]+)/)?.[1]));

  assert.ok(stepNumbers.length >= 10, "manual install must have an ordered checklist");
  assert.deepEqual(stepNumbers, stepNumbers.map((_, index) => index + 1));
  for (const title of steps) {
    assert.match(title, /^### Step [0-9]+[.:] (?:\[agent\]|\[人工\])/);
  }
  assert.ok(section.includes("macOS 和 WSL"));
  assert.ok(section.includes("（WSL）"));
  assert.ok(!section.includes("### Windows (WSL2)"));
});

test("manual install human steps all have the agreed prompt, action, and confirmation fields", async () => {
  const section = installSection(await readManual());
  const blocks = section
    .split(/^### Step [0-9]+[.:] /m)
    .slice(1)
    .map((block) => block.split("\n### ")[0]);
  const humanBlocksList = blocks.filter((block) => block.startsWith("[人工]"));
  assert.equal(humanBlocksList.length, 10, "manual install must cover the specified human steps");

  for (const block of humanBlocksList) {
    for (const field of humanStepFields) {
      assert.ok(
        block.split("\n").some((line) => line.startsWith(field)),
        `Every human step must include ${field}`,
      );
    }
  }
});

test("manual install includes every human step named by Flow #84", async () => {
  const section = installSection(await readManual());
  const requiredSteps = [
    "安装并启动 Orca App",
    "创建 Ubuntu-24.04 WSL2 发行版并加入 WSL2 host（仅 WSL）",
    "用设备码登录 GitHub CLI",
    "提供 git name 和 email",
    "配置 codex provider 并写入 API key（codex / mixed；macOS / WSL）",
    "安装 Claude Code 插件（claude / mixed）",
    "确定 Route 方案",
    "安装并登录 Claude Code（claude / mixed）",
    "安装真 Pi 并登录（方案 A / Pi Route）",
    "claude 接第三方厂商（可选）",
  ];

  for (const step of requiredSteps) {
    assert.ok(
      humanBlocks(section, step).length >= 1,
      `Install checklist must have a human step for: ${step}`,
    );
  }
});

test("manual install chooses the Route plan before steps that depend on it", async () => {
  const section = installSection(await readManual());
  const preset = stepNumber(section, "确定 Route 方案");
  const tools = stepNumber(section, "安装命令行工具");
  const codexProvider = stepNumber(
    section,
    "配置 codex provider 并写入 API key（codex / mixed；macOS / WSL）",
  );
  assert.ok(preset > 0, "manual install must have a Route plan step");
  assert.ok(tools > 0, "manual install must have a command-line tools step");
  assert.ok(codexProvider > 0, "manual install must have a codex provider step");
  assert.ok(preset < tools, "the human must choose the Route plan before tool installation");
  assert.ok(preset < codexProvider, "the human must choose the Route plan before provider configuration");
  assert.match(stepBlock(section, "[agent] 安装命令行工具"), /所选方案使用 codex 时/);
  assert.match(
    stepBlock(section, "[人工] 配置 codex provider 并写入 API key（codex / mixed；macOS / WSL）"),
    /Step 5 选定的非敏感配置/,
  );
  assert.doesNotMatch(stepBlock(section, "[agent] 安装命令行工具"), /claude-free/);
  assert.match(stepBlock(section, "[agent] 安装命令行工具"), /npm install -g @openai\/codex/);
});

test("manual install installs gh on WSL without sudo", async () => {
  const section = installSection(await readManual());
  const block = stepBlock(section, "[agent] 安装命令行工具");

  assert.ok(block, "manual install must have a command-line tools step");
  assert.match(block, /WSL 把 `gh` 安装到 `~\/\.local\/bin`，不用 sudo/);
  assert.match(block, /cli\/cli\/releases\/download/);
  assert.match(block, /tar -xzf/);
  assert.doesNotMatch(block, /sudo apt/);
});

test("manual install confirms gh on PATH in a fresh login shell", async () => {
  const section = installSection(await readManual());
  const block = stepBlock(section, "[agent] 安装命令行工具");

  assert.ok(block, "manual install must have a command-line tools step");
  assert.match(block, /zsh -lc 'command -v gh && gh --version'/);
  assert.match(block, /bash -lc 'command -v gh && gh --version'/);
  assert.doesNotMatch(block, /~\/\.local\/bin\/gh --version/);
  assert.match(
    block,
    /PATH 在 `~\/\.local\/bin` 存在前已被固定[\s\S]*?重启 agent 会话[\s\S]*?命令前运行 `export PATH="\$HOME\/\.local\/bin:\$PATH"`/,
  );
});

test("manual install labels the WSL-only gh tarball and covers macOS without Homebrew", async () => {
  const section = installSection(await readManual());
  const block = stepBlock(section, "[agent] 安装命令行工具");

  assert.ok(block, "manual install must have a command-line tools step");
  assert.match(block, /# WSL only/);
  assert.match(block, /brew install gh/);
  assert.match(block, /macOS without Homebrew/);
  assert.match(block, /gh_\$\{GH_VERSION\}_macOS_\$\{GH_ARCH\}\.zip/);
  assert.match(block, /arm64\) GH_ARCH=arm64/);
  assert.match(block, /unzip -oq/);
  assert.match(block, /for profile in "\$HOME\/\.zprofile" "\$HOME\/\.profile"/);
  assert.doesNotMatch(block, /sudo apt/);
});

test("manual install includes a human Claude Code install and sign-in step", async () => {
  const section = installSection(await readManual());
  const block = humanBlocks(section, "安装并登录 Claude Code（claude / mixed）")[0];
  assert.ok(block, "manual install must have a Claude Code human step");
  assert.match(block, /claude \/ mixed/);
  assert.match(block, /我无法替你完成浏览器登录/);
  assert.match(block, /claude --version/);
  assert.match(block, /orca agent models --agent claude --json/);
});

test("manual install writes the codex placeholder config before the human edits it", async () => {
  const section = installSection(await readManual());
  const block = humanBlocks(
    section,
    "配置 codex provider 并写入 API key（codex / mixed；macOS / WSL）",
  )[0];
  assert.ok(block, "manual install must have a codex provider human step");
  const agentDoes = block.indexOf("Agent 先做：");
  const humanDoes = block.indexOf("用户做：");
  const confirm = block.indexOf("确认：");
  assert.ok(agentDoes >= 0, "codex provider step must show what the agent writes first");
  assert.ok(agentDoes < humanDoes, "the agent must create the placeholder before the human edits it");
  assert.ok(humanDoes < confirm, "the human must edit the key before confirmation");
  assert.match(block.slice(agentDoes, humanDoes), /setup codex --provider <id> --yes/);
  assert.match(block.slice(agentDoes, humanDoes), /<API_KEY>/);
  assert.match(block.slice(agentDoes, humanDoes), /~\/\.codex\/models\.json/);
  assert.match(block.slice(humanDoes, confirm), /把 `~\/\.codex\/config\.toml` 里的 `<API_KEY>` 换成真实 key/);
});

test("manual install documents the generic codex provider configuration and key check", async () => {
  const section = installSection(await readManual());

  for (const text of [
    "model_provider",
    "model_catalog_json",
    "check_for_update_on_startup = false",
    "第一个 `[table]`",
    "[model_providers.<id>]",
    "base_url",
    'wire_api = "responses"',
    "env_key",
    "experimental_bearer_token",
    "不是从 login shell 启动",
    "https://open.bigmodel.cn/api/v1",
    "chmod 600 ~/.codex/config.toml",
    "orca agent models --agent codex --json",
  ]) {
    assert.ok(section.includes(text), `Install section must document: ${text}`);
  }
  assert.doesNotMatch(section, /printenv ZAI_API_KEY/);

  const modelsJson = section.match(/```json\n(.*?)\n```/s)?.[1];
  assert.ok(modelsJson, "manual install must show a models.json example");
  const parsedModels = JSON.parse(modelsJson);
  const model = parsedModels.models.find((entry) => entry.slug === "glm-5.3");
  assert.ok(model, "models.json example must include glm-5.3");
  assert.ok(Array.isArray(model.supported_reasoning_levels));
  assert.ok(model.supported_reasoning_levels.length >= 3);
  for (const level of model.supported_reasoning_levels) {
    assert.equal(typeof level, "object");
    assert.match(level.effort, /^(low|high|max)$/);
    assert.equal(typeof level.description, "string");
  }
  assert.equal(typeof model.context_window, "number");
  assert.equal(typeof model.max_context_window, "number");
  assert.doesNotMatch(
    section,
    /(?:api[-_ ]?key|token)\s*[:=]\s*["'][A-Za-z0-9_-]{16,}["']/i,
    "manual install must not contain a real-looking API key",
  );
});

test("manual install keeps the verification prerequisites without the old default-table model check", async () => {
  const section = installSection(await readManual());
  for (const text of [
    "gh auth setup-git",
    "~/.orca/cli/bin",
    "user.email",
    "check_for_update_on_startup = false",
    "$flow",
  ]) {
    assert.ok(section.includes(text), `Install checklist must keep: ${text}`);
  }
  assert.ok(!section.includes("default Routes only"));
  assert.ok(!section.includes("lists `glm-5.3`"));
});

test("manual install Route step separates the human choice from the agent command", async () => {
  const section = installSection(await readManual());
  const block = humanBlocks(section, "确定 Route 方案")[0];
  assert.ok(block, "manual install must have a human Route plan step");
  assert.match(block, /setup plan --accounts <ids> --json/);
  assert.match(block, /`claude`、`codex` 或 `mixed`/);
  assert.match(block, /codex provider 和 model id/);
  const agentRun = section.match(/node [^\n]+routes init (?:<preset>|claude\|codex\|mixed)/);
  assert.ok(agentRun, "manual install must show the agent-run routes init command");
  assert.ok(!section.includes("routes set coordinator codex glm-5.3-flash low"));
  assert.ok(!section.includes("routes set design codex glm-5.3 high"));
  assert.ok(!section.includes("routes set review codex glm-5.3 high"));
  assert.ok(!section.includes("routes set diagnose codex glm-5.3 high"));
  assert.ok(!section.includes("routes set implement codex glm-5.3 high"));
});

test("manual install asks for the codex provider and model once, before writing provider config", async () => {
  const section = installSection(await readManual());
  const presetBlock = humanBlocks(section, "确定 Route 方案")[0];
  const providerBlock = humanBlocks(
    section,
    "配置 codex provider 并写入 API key（codex / mixed；macOS / WSL）",
  )[0];
  assert.ok(presetBlock, "manual install must have a Route plan step");
  assert.ok(providerBlock, "manual install must have a codex provider step");

  assert.match(presetBlock, /codex provider 和 model id/);
  assert.match(presetBlock, /只有一个已配置模型时可以使用目录默认模型/);
  assert.doesNotMatch(presetBlock, /model id from your catalog/);
  assert.match(providerBlock, /Step 5 选定的非敏感配置/);
  assert.doesNotMatch(
    providerBlock,
    /用户做：[\s\S]*?选择 provider 和 model/,
  );
});

test("manual install step points to its own routes init command", async () => {
  const section = installSection(await readManual());
  const block = stepBlock(section, "[agent] 安装 workflow");
  assert.ok(block, "manual install must have an install workflow step");
  assert.match(block, /Step 5 没有生成写入方案/);
  assert.match(block, /后备命令/);
  assert.doesNotMatch(block, /command shown in Step 5/);
});

test("troubleshooting table carries the three ADR 0006 external pitfalls", async () => {
  const troubleshooting = await readFile("docs/setup/troubleshooting.md");
  const table = troubleshooting.match(/# 安装与配置排障\n\n[^\n]+\n\n\|[^|]+\|[^|]+\|\n\|---\|---\|\n([\s\S]*?)(?=\n返回：|$)/)?.[1];
  assert.ok(table, "setup docs must have a troubleshooting table");
  const rows = table.split("\n").filter((line) => line.startsWith("|"));

  assert.ok(rows.some((row) => row.includes("Orca for Windows 升级了") && row.includes("WSL")));
  assert.ok(rows.some((row) => row.includes("/S") && row.includes("orca-sidecar.exe")));
  assert.ok(rows.some((row) => row.includes("非交互 shell 找不到 `orca`") && row.includes("~/.orca/cli/bin")));
});

test("manual install WSL verification line is reusable across retests", async () => {
  const section = installSection(await readManual());
  const lastVerified = section
    .split("\n")
    .find((line) => line.startsWith("Last verified:"));

  assert.ok(lastVerified, "Install checklist must have a Last verified line");
  assert.match(lastVerified, /^Last verified: \d{4}-\d{2}-\d{2},/);
  assert.match(lastVerified, /\b[0-9a-f]{7,40}\b/);
});

test("manual install checklist supports fresh WSL and the UPSTREAM checkout", async () => {
  const section = installSection(await readManual());

  for (const text of [
    "创建默认 Linux 用户",
    "wsl --set-default Ubuntu-24.04",
    "UPSTREAM",
    "git clone https://github.com/mattpocock/skills ~/.agents/mattpocock-skills",
  ]) {
    assert.ok(section.includes(text), `Install checklist must keep: ${text}`);
  }
});
