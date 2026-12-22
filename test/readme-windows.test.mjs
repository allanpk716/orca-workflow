import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const humanStepFields = ["Agent tells the human:", "Human does:", "Confirm with:"];

function installSection(readme) {
  const section = readme.match(/## Install\n\n([\s\S]*?)\n### Uninstall/)?.[1];
  assert.ok(section, "README must have an Install section before Uninstall");
  return section;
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

async function readFileTrackerSection() {
  const readme = await readFile("README.md");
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

test("README marks gh as a GitHub-mode prerequisite only", async () => {
  const readme = await readFile("README.md");
  const ghStep = readme
    .split("\n")
    .find((line) => line === "### Step 8. [人工] Authenticate GitHub CLI with the device code");

  assert.ok(ghStep, "README must document the GitHub CLI authentication step");
  assert.match(readme, /repository uses the GitHub Tracker/);
  assert.match(readme, /In File mode, skip this step/);
  assert.match(readme, /In File mode, skip this step/);
});

test("README install checklist pins the UPSTREAM sha", async () => {
  const upstream = await readFile("UPSTREAM");
  const expectedSha = upstream.match(/^gitCommitSha=(.+)$/m)?.[1];
  assert.ok(expectedSha, "UPSTREAM must pin a mattpocock-skills gitCommitSha");

  const section = installSection(await readFile("README.md"));
  const checkoutSha = section.match(/git -C ~\/\.agents\/mattpocock-skills checkout ([0-9a-f]{40})/)?.[1];

  assert.equal(checkoutSha, expectedSha);
});

test("README requires Node 22, recommends nvm in WSL, and rejects apt Node 18", async () => {
  const readme = await readFile("README.md");
  const section = installSection(readme);
  const nodeRows = section
    .split("\n")
    .filter((line) => line.startsWith("### Step 4. [agent] Install Node 22"));

  assert.equal(nodeRows.length, 1);
  assert.match(nodeRows[0], /Install Node 22 \(macOS and WSL\)/);
  assert.match(section, /Do not use Ubuntu's\s+apt `nodejs`/);
  assert.match(section, /nvm\/v0\.40\.3\/install\.sh \| bash/);
  assert.match(stepBlock(section, "[agent] Install Node 22 (macOS and WSL)"), /Use nvm on macOS and WSL/);
  assert.doesNotMatch(section, /official Node\.js installer/);
  assert.ok(section.includes("node --version"));
  assert.ok(section.includes("must print v22 or later"));
});

test("README has a Bootstrap order section with the human-first handoff", async () => {
  const section = installSection(await readFile("README.md"));
  const block = section.match(/#### Bootstrap order\n\n([\s\S]*?)\n### Step /)?.[1];
  assert.ok(block, "README must have a Bootstrap order subsection");
  assert.match(block, /step-0 group of `\[人工\]`/);
  assert.match(block, /install and\s+start the Orca app/);
  assert.match(block, /wsl --install -d Ubuntu-24\.04/);
  assert.match(block, /add\s+this distribution as the WSL2 host in Orca for Windows/);
  assert.match(block, /bootstrap one\s+working agent CLI in the WSL host/);
  assert.match(block, /plain WSL shell/);
  assert.match(block, /Step 4's commands/);
  assert.match(block, /npm install -g @openai\/codex/);
  assert.match(block, /Step 12 config and key/);
  assert.match(block, /agent takes over\s+from Step 3/);
});

test("README gives platform-specific confirmation for installing Orca", async () => {
  const section = installSection(await readFile("README.md"));
  const block = humanBlocks(section, "Install and start the Orca app")[0];

  assert.ok(block, "README must have an Orca installation step");
  assert.match(block, /macOS: `orca --version` prints a version/);
  assert.match(block, /Windows: the Orca app window is open and signed in/);
  assert.match(block, /recheck `orca --version`\s+after Step 2/);
  assert.doesNotMatch(block, /in a new terminal, `orca --version` prints a version\./);
});

test("README sets the git identity before confirming it", async () => {
  const section = installSection(await readFile("README.md"));
  const block = humanBlocks(section, "Provide git name and email")[0];

  assert.ok(block, "README must have a git identity step");
  const confirmIndex = block.indexOf("Confirm with:");
  const setNameIndex = block.indexOf("git config --global user.name <name>");
  assert.ok(confirmIndex >= 0, "git identity step must have a confirmation");
  assert.ok(setNameIndex >= 0, "git identity step must show the set command");
  assert.ok(setNameIndex < confirmIndex, "the agent must set the identity before confirming it");
});

test("README labels every install step as agent or human", async () => {
  const section = installSection(await readFile("README.md"));
  const steps = checklist(section);
  const stepNumbers = steps.map((title) => Number(title.match(/^### Step ([0-9]+)/)?.[1]));

  assert.ok(stepNumbers.length >= 10, "README must have an ordered install checklist");
  assert.deepEqual(stepNumbers, stepNumbers.map((_, index) => index + 1));
  for (const title of steps) {
    assert.match(title, /^### Step [0-9]+[.:] (?:\[agent\]|\[人工\])/);
  }
  assert.ok(section.includes("macOS and WSL"));
  assert.ok(section.includes("(WSL)"));
  assert.ok(!section.includes("### Windows (WSL2)"));
});

test("README human steps all have the agreed prompt, action, and confirmation fields", async () => {
  const section = installSection(await readFile("README.md"));
  const blocks = section
    .split(/^### Step [0-9]+[.:] /m)
    .slice(1)
    .map((block) => block.split("\n### ")[0]);
  const humanBlocksList = blocks.filter((block) => block.startsWith("[人工]"));
  assert.equal(humanBlocksList.length, 8, "README must cover the specified human steps");

  for (const block of humanBlocksList) {
    for (const field of humanStepFields) {
      assert.ok(
        block.split("\n").some((line) => line.startsWith(field)),
        `Every human step must include ${field}`,
      );
    }
  }
});

test("README includes every human step named by Flow #84", async () => {
  const section = installSection(await readFile("README.md"));
  const requiredSteps = [
    "Install and start the Orca app",
    "Create the Ubuntu-24.04 WSL2 distribution and add the WSL2 host (WSL)",
    "Authenticate GitHub CLI with the device code",
    "Provide git name and email",
    "Configure the codex provider and write the provider API key (codex/mixed; macOS/WSL)",
    "Install the Claude Code plugins (claude/mixed)",
    "Pick the Route preset",
    "Install and sign in to Claude Code (claude/mixed)",
  ];

  for (const step of requiredSteps) {
    assert.ok(
      humanBlocks(section, step).length >= 1,
      `Install checklist must have a human step for: ${step}`,
    );
  }
});

test("README chooses the Route preset before steps that depend on it", async () => {
  const section = installSection(await readFile("README.md"));
  const preset = stepNumber(section, "Pick the Route preset");
  const tools = stepNumber(section, "Install the command-line tools");
  const codexProvider = stepNumber(
    section,
    "Configure the codex provider and write the provider API key \\(codex/mixed; macOS/WSL\\)",
  );
  assert.ok(preset > 0, "README must have a Route preset step");
  assert.ok(tools > 0, "README must have a command-line tools step");
  assert.ok(codexProvider > 0, "README must have a codex provider step");
  assert.ok(preset < tools, "the human must choose the Route preset before tool installation");
  assert.ok(preset < codexProvider, "the human must choose the Route preset before provider configuration");
  assert.match(stepBlock(section, "[agent] Install the command-line tools"), /chosen Route preset/);
  assert.match(
    stepBlock(section, "[人工] Configure the codex provider and write the provider API key (codex/mixed; macOS/WSL)"),
    /chosen Route preset uses codex/,
  );
  assert.doesNotMatch(stepBlock(section, "[agent] Install the command-line tools"), /claude-free/);
  assert.match(stepBlock(section, "[agent] Install the command-line tools"), /npm install -g @openai\/codex/);
});

test("README installs gh on WSL without sudo", async () => {
  const section = installSection(await readFile("README.md"));
  const block = stepBlock(section, "[agent] Install the command-line tools");

  assert.ok(block, "README must have a command-line tools step");
  assert.match(block, /On WSL, install `gh` into\s+`~\/\.local\/bin` without `sudo`/);
  assert.match(block, /cli\/cli\/releases\/download/);
  assert.match(block, /tar -xzf/);
  assert.doesNotMatch(block, /sudo apt/);
});

test("README confirms gh on PATH in a fresh login shell", async () => {
  const section = installSection(await readFile("README.md"));
  const block = stepBlock(section, "[agent] Install the command-line tools");

  assert.ok(block, "README must have a command-line tools step");
  assert.match(block, /zsh -lc 'command -v gh && gh --version'/);
  assert.match(block, /bash -lc 'command -v gh && gh --version'/);
  assert.doesNotMatch(block, /~\/\.local\/bin\/gh --version/);
  assert.match(
    block,
    /PATH was fixed before `~\/\.local\/bin` existed[\s\S]*?restart the agent session or run[\s\S]*?`export PATH="\$HOME\/\.local\/bin:\$PATH"`[\s\S]*?before each later command/,
  );
});

test("README labels the WSL-only gh tarball and covers macOS without Homebrew", async () => {
  const section = installSection(await readFile("README.md"));
  const block = stepBlock(section, "[agent] Install the command-line tools");

  assert.ok(block, "README must have a command-line tools step");
  assert.match(block, /# WSL only/);
  assert.match(block, /brew install gh/);
  assert.match(block, /macOS without Homebrew/);
  assert.match(block, /gh_\$\{GH_VERSION\}_macOS_\$\{GH_ARCH\}\.zip/);
  assert.match(block, /arm64\) GH_ARCH=arm64/);
  assert.match(block, /unzip -oq/);
  assert.match(block, /for profile in "\$HOME\/\.zprofile" "\$HOME\/\.profile"/);
  assert.doesNotMatch(block, /sudo apt/);
});

test("README includes a human Claude Code install and sign-in step", async () => {
  const section = installSection(await readFile("README.md"));
  const block = humanBlocks(section, "Install and sign in to Claude Code (claude/mixed)")[0];
  assert.ok(block, "README must have a Claude Code human step");
  assert.match(block, /claude\/mixed/);
  assert.match(block, /I cannot\s+complete the browser sign-in/);
  assert.match(block, /claude --version/);
  assert.match(block, /orca agent models --agent claude --json/);
});

test("README writes the codex placeholder config before the human edits it", async () => {
  const section = installSection(await readFile("README.md"));
  const block = humanBlocks(
    section,
    "Configure the codex provider and write the provider API key (codex/mixed; macOS/WSL)",
  )[0];
  assert.ok(block, "README must have a codex provider human step");
  const agentDoes = block.indexOf("Agent does:");
  const humanDoes = block.indexOf("Human does:");
  const confirm = block.indexOf("Confirm with:");
  assert.ok(agentDoes >= 0, "codex provider step must show what the agent writes first");
  assert.ok(agentDoes < humanDoes, "the agent must create the placeholder before the human edits it");
  assert.ok(humanDoes < confirm, "the human must edit the key before confirmation");
  assert.match(block.slice(agentDoes, humanDoes), /~\/\.codex\/config\.toml/);
  assert.match(block.slice(agentDoes, humanDoes), /<ZAI_API_KEY>/);
  assert.match(block.slice(agentDoes, humanDoes), /~\/\.codex\/models\.json/);
  assert.match(block.slice(humanDoes, confirm), /replace `<ZAI_API_KEY>`/);
});

test("README documents the generic codex provider configuration and key check", async () => {
  const section = installSection(await readFile("README.md"));

  for (const text of [
    "model_provider",
    "model_catalog_json",
    "check_for_update_on_startup = false",
    "first `[table]`",
    "[model_providers.<id>]",
    "base_url",
    'wire_api = "responses"',
    "env_key",
    "experimental_bearer_token",
    "not started from a login shell",
    "https://open.bigmodel.cn/api/v1",
    "chmod 600 ~/.codex/config.toml",
    "orca agent models --agent codex --json",
  ]) {
    assert.ok(section.includes(text), `Install section must document: ${text}`);
  }
  assert.doesNotMatch(section, /printenv ZAI_API_KEY/);

  const modelsJson = section.match(/```json\n(.*?)\n```/s)?.[1];
  assert.ok(modelsJson, "README must show a models.json example");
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
    "README must not contain a real-looking API key",
  );
});

test("README keeps the verification prerequisites without the old default-table model check", async () => {
  const section = installSection(await readFile("README.md"));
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

test("README's Route step separates the human choice from the agent command", async () => {
  const section = installSection(await readFile("README.md"));
  const block = humanBlocks(section, "Pick the Route preset")[0];
  assert.ok(block, "README must have a human Route preset step");
  assert.match(block, /Route preset: claude/);
  assert.match(block, /codex or mixed/);
  assert.match(block, /codex provider and model id/);
  const agentRun = section.match(/node [^\n]+routes init (?:<preset>|claude\|codex\|mixed)/);
  assert.ok(agentRun, "README must show the agent-run routes init command");
  assert.ok(!section.includes("routes set coordinator codex glm-5.3-flash low"));
  assert.ok(!section.includes("routes set design codex glm-5.3 high"));
  assert.ok(!section.includes("routes set review codex glm-5.3 high"));
  assert.ok(!section.includes("routes set diagnose codex glm-5.3 high"));
  assert.ok(!section.includes("routes set implement codex glm-5.3 high"));
});

test("README asks for the codex provider and model once, before writing provider config", async () => {
  const section = installSection(await readFile("README.md"));
  const presetBlock = humanBlocks(section, "Pick the Route preset")[0];
  const providerBlock = humanBlocks(
    section,
    "Configure the codex provider and write the provider API key (codex/mixed; macOS/WSL)",
  )[0];
  assert.ok(presetBlock, "README must have a Route preset step");
  assert.ok(providerBlock, "README must have a codex provider step");

  assert.match(presetBlock, /codex provider and model id/);
  assert.match(presetBlock, /catalog default applies when\s+only one model is configured/);
  assert.doesNotMatch(presetBlock, /model id from your catalog/);
  assert.match(providerBlock, /provider and model chosen in Step 5/);
  assert.doesNotMatch(
    providerBlock,
    /Human does:[\s\S]*?choose the provider and model/,
  );
});

test("README's install step points to its own routes init command", async () => {
  const section = installSection(await readFile("README.md"));
  const block = stepBlock(section, "[agent] Install the workflow");
  assert.ok(block, "README must have an install workflow step");
  assert.match(block, /decision from Step 5/);
  assert.match(block, /command\s+shown above/);
  assert.doesNotMatch(block, /command shown in Step 5/);
});

test("README's troubleshooting table carries the three ADR 0006 external pitfalls", async () => {
  const section = installSection(await readFile("README.md"));
  const table = section.match(/#### Troubleshooting\n\n\|[^|]+\|[^|]+\|\n\|---\|---\|\n([\s\S]*?)(?=\n\n|$)/)?.[1];
  assert.ok(table, "README must have an install troubleshooting table");
  const rows = table.split("\n").filter((line) => line.startsWith("|"));

  assert.ok(rows.some((row) => row.includes("Orca for Windows upgrades") && row.includes("WSL")));
  assert.ok(rows.some((row) => row.includes("/S") && row.includes("orca-sidecar.exe")));
  assert.ok(rows.some((row) => row.includes("non-interactive shell") && row.includes("~/.orca/cli/bin")));
});

test("README's WSL verification line is reusable across retests", async () => {
  const section = installSection(await readFile("README.md"));
  const lastVerified = section
    .split("\n")
    .find((line) => line.startsWith("Last verified:"));

  assert.ok(lastVerified, "Install checklist must have a Last verified line");
  assert.match(lastVerified, /^Last verified: \d{4}-\d{2}-\d{2},/);
  assert.match(lastVerified, /\b[0-9a-f]{7,40}\b/);
});

test("README's install checklist supports fresh WSL and the UPSTREAM checkout", async () => {
  const section = installSection(await readFile("README.md"));

  for (const text of [
    "create the default Linux user",
    "wsl --set-default Ubuntu-24.04",
    "UPSTREAM",
    "git clone https://github.com/mattpocock/skills ~/.agents/mattpocock-skills",
  ]) {
    assert.ok(section.includes(text), `Install checklist must keep: ${text}`);
  }
});
