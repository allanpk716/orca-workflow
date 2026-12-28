import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

import {
  PLUGIN_KEY,
  PLUGIN_SOURCE,
  runPluginCommand,
  runUpgradeCommand,
  upgradePlugin,
} from "../skills/flow/upgrade.mjs";

const flowctl = path.resolve("skills/flow/flowctl.mjs");
const PLUGIN_URL = "https://example.invalid/plugin.git";

const COMMITS = {
  v120: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  v130: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  v140: "cccccccccccccccccccccccccccccccccccccccc",
};

const PLUGIN_COMMITS = {
  v040: "4444444444444444444444444444444444444444",
  v050: "5555555555555555555555555555555555555555",
};

function approvalData({ command } = {}) {
  return {
    pluginKey: PLUGIN_KEY,
    version: "0.5.0",
    approvalFingerprint: "ap1-test-fingerprint",
    grants: {
      execution: "trusted-worker",
      executionDescription: "Runs its own code in a separate Node.js process.",
      capabilities: [{ kind: "workspace:read", description: "Read files in workspaces." }],
      contributions: [{ kind: "panel", name: "Flow 进度" }],
    },
    ...(command === null ? {} : { command: command ?? "orca plugin update allanpk716.flow --json --approve ap1-test-fingerprint" }),
  };
}

function orcaError({ code = "approval_required", exitCode = 3, message, data } = {}) {
  const error = new Error(message);
  error.code = code;
  error.exitCode = exitCode;
  error.data = data;
  return error;
}

function makePluginIo({
  plugin = { pluginKey: PLUGIN_KEY, version: "0.4.0", source: { url: PLUGIN_URL } },
  pluginListError = null,
  installResult = { pluginKey: PLUGIN_KEY, version: "0.5.0", previousVersion: null, approval: "kept" },
  updateResult = { pluginKey: PLUGIN_KEY, version: "0.5.0", status: "updated", reason: null },
  actionError = null,
  remoteTags = `${PLUGIN_COMMITS.v040}\trefs/tags/v0.4.0\n${PLUGIN_COMMITS.v050}\trefs/tags/v0.5.0\n`,
  platform = "darwin",
  release = "",
} = {}) {
  const orcaCalls = [];
  const gitCalls = [];
  const printed = [];
  const orca = async (command, args) => {
    orcaCalls.push({ command, args });
    if (command === "plugin" && args[0] === "list" && args[1] === "--json") {
      if (pluginListError !== null) throw new Error(pluginListError);
      return { plugins: plugin === null ? [] : [plugin] };
    }
    if (command === "plugin" && args[0] === "install") {
      if (actionError !== null) throw actionError;
      return installResult;
    }
    if (command === "plugin" && args[0] === "update") {
      if (actionError !== null) throw actionError;
      return updateResult;
    }
    if (command === "terminal" && args[0] === "list") return { terminals: [], nextCursor: null };
    if (command === "orchestration" && args[0] === "run-list") return { runs: [], nextCursor: null };
    if (command === "orchestration" && args[0] === "worker-list") return { workers: [], nextCursor: null };
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const git = async (args) => {
    gitCalls.push({ args });
    if (args[0] === "ls-remote") return remoteTags;
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  return {
    orca,
    git,
    orcaCalls,
    gitCalls,
    printed,
    print: (line) => printed.push(line),
    now: () => 1_000,
    platform,
    release,
    root: "/repo/orca-workflow",
  };
}

async function stateIo(overrides = {}) {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-plugin-"));
  return { ...makePluginIo(overrides), stateDir };
}

async function withExitCode(action) {
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  let exitCode;
  try {
    const value = await action();
    exitCode = process.exitCode;
    return { value, exitCode };
  } finally {
    process.exitCode = originalExitCode;
  }
}

test("upgradePlugin installs the panel plugin from the fixed source when it is not installed", async () => {
  const io = await stateIo({ plugin: null });
  const result = await upgradePlugin({ install: true, io });

  assert.deepEqual(result, {
    target: "plugin", status: "upgraded", from: null, to: "v0.5.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.orcaCalls.map(({ command, args }) => [command, ...args]), [
    ["plugin", "install", PLUGIN_SOURCE, "--json"],
  ]);
  assert.deepEqual(io.gitCalls, []);
});

test("upgradePlugin install pins the source to the requested release tag", async () => {
  const io = await stateIo({
    installResult: { pluginKey: PLUGIN_KEY, version: "0.4.0", previousVersion: "0.5.0", approval: "kept" },
  });
  const result = await upgradePlugin({ install: true, tag: "v0.4.0", io });

  assert.deepEqual(result, {
    target: "plugin", status: "upgraded", from: "v0.5.0", to: "v0.4.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.orcaCalls.map(({ command, args }) => [command, ...args]), [
    ["plugin", "install", `${PLUGIN_SOURCE}@v0.4.0`, "--json"],
  ]);
});

test("upgradePlugin updates the installed plugin by key when no version is given", async () => {
  const io = await stateIo();
  const result = await upgradePlugin({ io });

  assert.deepEqual(result, {
    target: "plugin", status: "upgraded", from: "v0.4.0", to: "v0.5.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.orcaCalls.map(({ command, args }) => [command, ...args]), [
    ["plugin", "list", "--json"],
    ["plugin", "update", PLUGIN_KEY, "--json"],
  ]);
  assert.deepEqual(io.gitCalls.map(({ args }) => args), [["ls-remote", "--tags", PLUGIN_URL]]);
});

test("upgradePlugin with a tag reinstalls that exact tag over the installed plugin", async () => {
  const io = await stateIo({
    plugin: { pluginKey: PLUGIN_KEY, version: "0.5.0", source: { url: PLUGIN_URL } },
    installResult: { pluginKey: PLUGIN_KEY, version: "0.4.0", previousVersion: "0.5.0", approval: "kept" },
  });
  const result = await upgradePlugin({ tag: "v0.4.0", io });

  assert.deepEqual(result, {
    target: "plugin", status: "upgraded", from: "v0.5.0", to: "v0.4.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.orcaCalls.map(({ command, args }) => [command, ...args]), [
    ["plugin", "list", "--json"],
    ["plugin", "install", `${PLUGIN_SOURCE}@v0.4.0`, "--json"],
  ]);
});

test("upgradePlugin reports up-to-date when the requested tag is already installed", async () => {
  const io = await stateIo();
  const result = await upgradePlugin({ tag: "v0.4.0", io });

  assert.deepEqual(result, {
    target: "plugin", status: "up-to-date", from: "v0.4.0", to: "v0.4.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.orcaCalls.map(({ command, args }) => [command, ...args]), [
    ["plugin", "list", "--json"],
  ]);
});

test("upgradePlugin without a tag reports up-to-date at the latest release", async () => {
  const io = await stateIo({
    plugin: { pluginKey: PLUGIN_KEY, version: "0.5.0", source: { url: PLUGIN_URL } },
  });
  const result = await upgradePlugin({ io });

  assert.deepEqual(result, {
    target: "plugin", status: "up-to-date", from: "v0.5.0", to: "v0.5.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.orcaCalls.map(({ command, args }) => [command, ...args]), [
    ["plugin", "list", "--json"],
  ]);
  assert.deepEqual(io.gitCalls.map(({ args }) => args), [["ls-remote", "--tags", PLUGIN_URL]]);
});

test("upgradePlugin refreshes remote tags even when a fresh cache says the plugin is latest", async () => {
  const io = await stateIo();
  await fs.writeFile(path.join(io.stateDir, "version-check.json"), `${JSON.stringify({
    plugin: {
      url: PLUGIN_URL,
      tags: [{ tag: "v0.4.0", commit: PLUGIN_COMMITS.v040 }],
      checkedAt: 1_000 - 60 * 60 * 1000,
      error: null,
    },
  }, null, 2)}\n`);

  const result = await upgradePlugin({ io });

  assert.deepEqual(result, {
    target: "plugin", status: "upgraded", from: "v0.4.0", to: "v0.5.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.orcaCalls.map(({ command, args }) => [command, ...args]), [
    ["plugin", "list", "--json"],
    ["plugin", "update", PLUGIN_KEY, "--json"],
  ]);
  assert.deepEqual(io.gitCalls.map(({ args }) => args), [["ls-remote", "--tags", PLUGIN_URL]]);
  const cache = JSON.parse(await fs.readFile(path.join(io.stateDir, "version-check.json"), "utf8"));
  assert.deepEqual(cache.plugin.tags.map(({ tag }) => tag), ["v0.4.0", "v0.5.0"]);
  assert.equal(cache.plugin.checkedAt, 1_000);
  assert.equal(cache.plugin.error, null);
});

test("upgradePlugin with a tag does not first-install a missing plugin", async () => {
  const io = await stateIo({ plugin: null });
  const result = await upgradePlugin({ tag: "v0.4.0", io });

  assert.deepEqual(result, {
    target: "plugin", status: "refused", from: null, to: "v0.4.0",
    reason: "面板插件未安装，请先运行 /flow plugin install", approval: null, rollback: null,
  });
  assert.deepEqual(io.orcaCalls.map(({ command, args }) => [command, ...args]), [
    ["plugin", "list", "--json"],
  ]);
});

test("upgradePlugin relays orca approval without ever adding --approve itself", async () => {
  const message = [
    `${PLUGIN_KEY} 0.5.0 needs approval before it can run.`,
    `Approving Flow 进度 (${PLUGIN_KEY} 0.5.0) grants:`,
    "- Runs its own code in a separate Node.js process.",
    `Fingerprint: ap1-test-fingerprint`,
  ].join("\n");
  const io = await stateIo({
    actionError: orcaError({ message, data: approvalData() }),
  });
  const { value: result, exitCode } = await withExitCode(() => runUpgradeCommand(["plugin"], io));

  assert.equal(result.status, "approval_required");
  assert.equal(result.reason, message);
  assert.deepEqual(result.approval, {
    fingerprint: "ap1-test-fingerprint",
    access: approvalData().grants,
    command: "orca plugin update allanpk716.flow --json --approve ap1-test-fingerprint",
  });
  assert.equal(exitCode, 3);
  assert.deepEqual(io.printed, [...message.split("\n"), "重跑：orca plugin update allanpk716.flow --json --approve ap1-test-fingerprint"]);
  for (const { args } of io.orcaCalls) assert.ok(!args.includes("--approve"));
});

test("upgradePlugin builds the rerun command itself when orca omits it", async () => {
  const io = await stateIo({
    actionError: orcaError({ message: "needs approval", data: approvalData({ command: null }) }),
  });
  const result = await upgradePlugin({ install: true, io });

  assert.equal(result.status, "approval_required");
  assert.equal(result.approval.command, `orca plugin install ${PLUGIN_SOURCE} --json --approve ap1-test-fingerprint`);
});

test("upgradePlugin passes the user's --approve fingerprint through to orca", async () => {
  const io = await stateIo();
  await upgradePlugin({ approve: "ap1-user-approved", io });

  assert.deepEqual(io.orcaCalls.at(-1).args, ["update", PLUGIN_KEY, "--approve", "ap1-user-approved", "--json"]);
});

test("upgradePlugin refuses on WSL and prints the Windows PowerShell command instead", async () => {
  const wsl = { platform: "linux", release: "5.15.153.1-microsoft-standard-WSL2" };
  const upgradeIo = await stateIo({ ...wsl });
  const upgrade = await upgradePlugin({ io: upgradeIo });
  assert.deepEqual(upgrade, {
    target: "plugin", status: "refused", from: null, to: null,
    reason: "面板插件装在 Orca for Windows：请在 Windows PowerShell 里运行 orca plugin update allanpk716.flow",
    approval: null, rollback: null,
  });
  assert.deepEqual(upgradeIo.orcaCalls, []);
  assert.deepEqual(upgradeIo.gitCalls, []);

  const installIo = await stateIo({ ...wsl, plugin: null });
  const install = await upgradePlugin({ install: true, io: installIo });
  assert.equal(
    install.reason,
    `面板插件装在 Orca for Windows：请在 Windows PowerShell 里运行 orca plugin install ${PLUGIN_SOURCE}`,
  );
  assert.deepEqual(installIo.orcaCalls, []);

  const tagIo = await stateIo({ ...wsl });
  const tag = await upgradePlugin({ tag: "v0.4.0", io: tagIo });
  assert.equal(
    tag.reason,
    `面板插件装在 Orca for Windows：请在 Windows PowerShell 里运行 orca plugin install ${PLUGIN_SOURCE}@v0.4.0`,
  );
  assert.deepEqual(tagIo.orcaCalls, []);
});

test("upgradePlugin reports orca failures that are not approvals", async () => {
  const io = await stateIo({
    actionError: orcaError({
      code: "plugin_install_failed",
      exitCode: 1,
      message: "git_auth_failed: cannot read the repository",
    }),
  });
  const { value: result, exitCode } = await withExitCode(() => runUpgradeCommand(["plugin"], io));

  assert.deepEqual(result, {
    target: "plugin", status: "failed", from: "v0.4.0", to: "v0.5.0",
    reason: "git_auth_failed: cannot read the repository", approval: null, rollback: null,
  });
  assert.equal(exitCode, 1);
  assert.deepEqual(io.printed, ["面板插件升级失败：git_auth_failed: cannot read the repository"]);
});

test("runPluginCommand prints install output, JSON, and usage errors", async () => {
  const io = await stateIo({ plugin: null });
  const text = await withExitCode(() => runPluginCommand(["install"], io));
  assert.equal(text.exitCode, undefined);
  assert.deepEqual(io.printed, ["面板插件已安装 v0.5.0"]);

  const jsonIo = await stateIo({ plugin: null });
  const json = await withExitCode(() => runPluginCommand(["install", "--json"], jsonIo));
  assert.equal(json.exitCode, undefined);
  assert.deepEqual(JSON.parse(jsonIo.printed.join("\n")), {
    target: "plugin", status: "upgraded", from: null, to: "v0.5.0",
    reason: null, approval: null, rollback: null,
  });

  for (const args of [[], ["nonsense"], ["install", "vX"], ["install", "v0.5.0", "extra"]]) {
    await assert.rejects(() => runPluginCommand(args, io), /usage: flowctl plugin install/);
  }
});

test("runUpgradeCommand upgrades workflow then plugin and reports both independently", async () => {
  const io = await makeCombinedIo();
  const { value, exitCode } = await withExitCode(() => runUpgradeCommand(["--json"], io));
  assert.equal(exitCode, undefined);
  assert.equal(value.workflow.status, "upgraded");
  assert.equal(value.workflow.to, "v1.4.0");
  assert.equal(value.plugin.status, "upgraded");
  assert.equal(value.plugin.to, "v0.5.0");
  assert.deepEqual(io.orcaCalls.filter(({ command }) => command === "plugin").map(({ command, args }) => [command, ...args]), [
    ["plugin", "list", "--json"],
    ["plugin", "update", PLUGIN_KEY, "--json"],
  ]);
  assert.deepEqual(io.checkouts, [["checkout", "--detach", "v1.4.0"]]);
});

test("runUpgradeCommand without --json prints both results in order", async () => {
  const io = await makeCombinedIo();
  const { exitCode } = await withExitCode(() => runUpgradeCommand([], io));
  assert.equal(exitCode, undefined);
  assert.deepEqual(io.printed, [
    "orca-workflow 已从 v1.3.0 升到 v1.4.0；重开 agent 会话后生效",
    "面板插件已从 v0.4.0 升到 v0.5.0",
  ]);
});

test("runUpgradeCommand keeps upgrading the plugin when the workflow side is refused", async () => {
  const io = await makeCombinedIo({ dirty: " M skills/flow/upgrade.mjs\n" });
  const { value, exitCode } = await withExitCode(() => runUpgradeCommand([], io));

  assert.equal(value.workflow.status, "refused");
  assert.equal(value.plugin.status, "upgraded");
  assert.equal(exitCode, 1);
  assert.deepEqual(io.printed, [
    "工作区有未提交改动，不升级",
    "面板插件已从 v0.4.0 升到 v0.5.0",
  ]);
  assert.deepEqual(io.checkouts, []);
});

test("runUpgradeCommand reports both sides when the workflow git status fails", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-upgrade-status-"));
  const io = { ...makeCombinedIo({ statusError: "not a git repository" }), stateDir };
  const { value, exitCode } = await withExitCode(() => runUpgradeCommand([], io));

  assert.deepEqual(value.workflow, {
    target: "workflow", status: "failed", from: null, to: null,
    reason: "git status --porcelain 失败：not a git repository", approval: null, rollback: null,
  });
  assert.equal(value.plugin.status, "upgraded");
  assert.equal(exitCode, 1);
  assert.deepEqual(io.printed, [
    "升级失败：git status --porcelain 失败：not a git repository",
    "面板插件已从 v0.4.0 升到 v0.5.0",
  ]);
  assert.deepEqual(io.checkouts, []);
});

test("runUpgradeCommand refuses instead of first-installing a missing panel plugin", async () => {
  const io = await makeCombinedIo({ plugin: null });
  const { value, exitCode } = await withExitCode(() => runUpgradeCommand([], io));

  assert.equal(value.workflow.status, "upgraded");
  assert.deepEqual(value.plugin, {
    target: "plugin", status: "refused", from: null, to: null,
    reason: "面板插件未安装，请先运行 /flow plugin install", approval: null, rollback: null,
  });
  assert.equal(exitCode, 1);
  assert.deepEqual(io.orcaCalls.filter(({ command }) => command === "plugin").map(({ command, args }) => [command, ...args]), [
    ["plugin", "list", "--json"],
  ]);
  assert.deepEqual(io.printed, [
    "orca-workflow 已从 v1.3.0 升到 v1.4.0；重开 agent 会话后生效",
    "面板插件未安装，请先运行 /flow plugin install",
  ]);
});

test("runUpgradeCommand reports plugin failure when the installed plugin cannot be read", async () => {
  const io = await makeCombinedIo({ pluginListError: "orca is not running" });
  const { value, exitCode } = await withExitCode(() => runUpgradeCommand([], io));

  assert.equal(value.workflow.status, "upgraded");
  assert.deepEqual(value.plugin, {
    target: "plugin", status: "failed", from: null, to: null,
    reason: "无法读取面板插件状态：orca is not running", approval: null, rollback: null,
  });
  assert.equal(exitCode, 1);
  assert.deepEqual(io.orcaCalls.filter(({ command }) => command === "plugin").map(({ command, args }) => [command, ...args]), [
    ["plugin", "list", "--json"],
  ]);
  assert.deepEqual(io.printed, [
    "orca-workflow 已从 v1.3.0 升到 v1.4.0；重开 agent 会话后生效",
    "面板插件升级失败：无法读取面板插件状态：orca is not running",
  ]);
});

test("runUpgradeCommand prints the fixed line when both targets are already latest", async () => {
  const io = await makeCombinedIo({
    head: COMMITS.v140,
    describe: "v1.4.0",
    containsHead: new Set([COMMITS.v140]),
    plugin: { pluginKey: PLUGIN_KEY, version: "0.5.0", source: { url: PLUGIN_URL } },
  });
  const { exitCode } = await withExitCode(() => runUpgradeCommand([], io));

  assert.equal(exitCode, undefined);
  assert.deepEqual(io.printed, ["orca-workflow 和面板插件都已是最新版本"]);
});

test("runUpgradeCommand exits 3 when the plugin upgrade needs approval", async () => {
  const io = await makeCombinedIo({
    actionError: orcaError({ message: "needs approval", data: approvalData() }),
  });
  const { value, exitCode } = await withExitCode(() => runUpgradeCommand([], io));

  assert.equal(value.workflow.status, "upgraded");
  assert.equal(value.plugin.status, "approval_required");
  assert.equal(exitCode, 3);
});

test("runUpgradeCommand rejects flags on the wrong target", async () => {
  const io = await makeCombinedIo();
  await assert.rejects(
    () => runUpgradeCommand(["plugin", "--force"], io),
    /usage: flowctl upgrade \[workflow\|plugin\]/,
  );
  await assert.rejects(
    () => runUpgradeCommand(["v1.4.0"], io),
    /usage: flowctl upgrade \[workflow\|plugin\]/,
  );
});

function makeCombinedIo({
  dirty = "",
  statusError = null,
  describe = "v1.3.0",
  head = COMMITS.v130,
  containsHead = null,
  plugin = { pluginKey: PLUGIN_KEY, version: "0.4.0", source: { url: PLUGIN_URL } },
  pluginListError = null,
  actionError = null,
} = {}) {
  const tags = [
    { tag: "v1.2.0", commit: COMMITS.v120 },
    { tag: "v1.3.0", commit: COMMITS.v130 },
    { tag: "v1.4.0", commit: COMMITS.v140 },
  ];
  const pluginIo = makePluginIo({ plugin, pluginListError, actionError });
  const checkouts = [];
  const execCalls = [];
  const printed = [];
  const git = async (args) => {
    pluginIo.gitCalls.push({ args });
    const [first, ...rest] = args;
    if (first === "status" && rest[0] === "--porcelain") {
      if (statusError !== null) throw new Error(statusError);
      return dirty;
    }
    if (first === "fetch") return "";
    if (first === "describe") return `${describe}\n`;
    if (first === "for-each-ref")
      return `${tags.map(({ tag, commit }) => `${tag}\t${commit}\t`).join("\n")}\n`;
    if (first === "rev-parse" && rest[0] === "HEAD") return `${head}\n`;
    if (first === "merge-base" && rest[0] === "--is-ancestor" && rest[1] === "HEAD") {
      const contained = containsHead ?? new Set(tags.filter(({ commit }) => commit === head).map(({ commit }) => commit));
      if (contained.has(rest[2])) return "";
      throw new Error(`not an ancestor: HEAD ${rest[2]}`);
    }
    if (first === "ls-remote") return `${PLUGIN_COMMITS.v040}\trefs/tags/v0.4.0\n${PLUGIN_COMMITS.v050}\trefs/tags/v0.5.0\n`;
    if (first === "checkout" && rest[0] === "--detach") {
      checkouts.push(args);
      return "";
    }
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  const exec = async (file, args, options = {}) => {
    execCalls.push({ file, args, options });
    const script = args[0];
    if (script.endsWith("flowctl.mjs") && args[1] === "install") return { code: 0, stdout: "", stderr: "", error: null };
    if (script.endsWith("doctor.mjs") && args[1] === "--json") {
      return { code: 0, stdout: JSON.stringify({ results: [], exitCode: 0 }), stderr: "", error: null };
    }
    throw new Error(`unexpected exec call: ${file} ${args.join(" ")}`);
  };
  return {
    ...pluginIo,
    git,
    exec,
    execCalls,
    checkouts,
    printed,
    print: (line) => printed.push(line),
    root: "/repo/orca-workflow",
  };
}

async function fakePluginCommands({ approval = false } = {}) {
  const stateRoot = await trackedMkdtemp(path.join(os.tmpdir(), "flow-plugin-cli-"));
  const bin = path.join(stateRoot, "bin");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, "git"), ['#!/bin/sh', 'echo "unexpected git call: $*" >&2', "exit 2", ""].join("\n"));
  const success = { ok: true, result: { pluginKey: PLUGIN_KEY, version: "0.5.0", previousVersion: null, approval: "approve-flag" } };
  const failure = {
    ok: false,
    error: {
      code: "approval_required",
      message: `${PLUGIN_KEY} 0.5.0 needs approval before it can run.\nFingerprint: ap1-cli-test`,
      data: approvalData({ command: `orca plugin install ${PLUGIN_SOURCE} --json --approve ap1-test-fingerprint` }),
    },
  };
  // printf keeps backslash escapes in the JSON payload intact, unlike echo.
  const payload = JSON.stringify(approval ? failure : success).replaceAll("'", "'\\''");
  await fs.writeFile(path.join(bin, "orca"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "plugin install allanpk716/flow-orca-plugin --json")',
    `    printf '%s\n' '${payload}'`,
    approval ? "    exit 3 ;;" : "    ;;",
    '  *) echo "unexpected orca call: $*" >&2; exit 2 ;;',
    "esac",
    "",
  ].join("\n"));
  await Promise.all([fs.chmod(path.join(bin, "git"), 0o755), fs.chmod(path.join(bin, "orca"), 0o755)]);
  return { stateRoot, bin };
}

function runFlowctlWithCommands(args, { stateRoot, bin }) {
  return spawnSync(process.execPath, [flowctl, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: bin, XDG_STATE_HOME: stateRoot },
  });
}

test("flowctl plugin install is wired into the CLI and relays the orca result", async () => {
  const commands = await fakePluginCommands();
  try {
    const run = runFlowctlWithCommands(["plugin", "install"], commands);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "面板插件已安装 v0.5.0\n");

    const json = runFlowctlWithCommands(["plugin", "install", "--json"], commands);
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), {
      target: "plugin", status: "upgraded", from: null, to: "v0.5.0",
      reason: null, approval: null, rollback: null,
    });
  } finally {
    await fs.rm(commands.stateRoot, { recursive: true, force: true });
  }
});

test("flowctl plugin install exits 3 with the approval payload when orca needs approval", async () => {
  const commands = await fakePluginCommands({ approval: true });
  try {
    const json = runFlowctlWithCommands(["plugin", "install", "--json"], commands);
    assert.equal(json.status, 3, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.status, "approval_required");
    assert.equal(parsed.approval.fingerprint, "ap1-test-fingerprint");
    assert.deepEqual(parsed.approval.access, approvalData().grants);
    assert.equal(parsed.approval.command, `orca plugin install ${PLUGIN_SOURCE} --json --approve ap1-test-fingerprint`);

    const text = runFlowctlWithCommands(["plugin", "install"], commands);
    assert.equal(text.status, 3, text.stderr);
    assert.match(text.stdout, /needs approval before it can run\./);
    assert.match(text.stdout, /重跑：orca plugin install allanpk716\/flow-orca-plugin --json --approve ap1-test-fingerprint/);
  } finally {
    await fs.rm(commands.stateRoot, { recursive: true, force: true });
  }
});

test("flowctl plugin rejects wrong subcommands and flags", async () => {
  const usage = "usage: flowctl plugin install [vX.Y.Z] [--approve <fp>] [--json]\n";
  const cases = [
    ["plugin"],
    ["plugin", "nonsense"],
    ["plugin", "install", "vX"],
  ];
  for (const args of cases) {
    const run = spawnSync(process.execPath, [flowctl, ...args], { encoding: "utf8" });
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stderr, `flowctl: ${usage}`);
  }
});

test("SKILL.md, help.md and usage.md document the plugin commands and approval rule", async () => {
  const skill = await fs.readFile(new URL("../skills/flow/SKILL.md", import.meta.url), "utf8");
  const help = await fs.readFile(new URL("../skills/flow/help.md", import.meta.url), "utf8");
  const readme = await fs.readFile(new URL("../docs/usage.md", import.meta.url), "utf8");

  const entry = (prefix) => {
    const lines = skill.split("\n");
    const index = lines.findIndex((line) => line.startsWith(prefix));
    return index === -1 ? "" : lines.slice(index, index + 8).join("\n");
  };

  assert.match(entry("- `/flow upgrade`:"), /flowctl\.mjs upgrade \[--json\]/);
  assert.match(entry("- `/flow upgrade plugin"), /flowctl\.mjs upgrade plugin/);
  assert.match(entry("- `/flow plugin install"), /flowctl\.mjs plugin install/);
  const pluginRules = skill.slice(skill.indexOf("- `/flow upgrade plugin"));
  assert.match(pluginRules, /确认授权/);
  assert.match(pluginRules, /--approve/);
  assert.match(pluginRules, /Windows PowerShell/);

  assert.match(help, /- `\/flow upgrade`：.*示例：/);
  assert.match(help, /- `\/flow upgrade plugin`：.*示例：/);
  assert.match(help, /- `\/flow plugin install`：.*示例：/);

  const section = readme.match(/## Orca panel plugin \(optional\)\n\n([\s\S]*?)\n## Flow commands/)?.[1];
  assert.ok(section, "README must keep the Orca panel plugin section");
  assert.match(section, /\/flow plugin install/);
  assert.match(section, /\/flow upgrade plugin/);
  assert.match(section, /\/flow upgrade/);
  assert.match(section, /--approve/);
});
