import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

import { runUpgradeCommand, upgradeWorkflow, versionOverview } from "../skills/flow/upgrade.mjs";

const flowctl = path.resolve("skills/flow/flowctl.mjs");

function makeUpgradeIo({
  dirty = "",
  statusError = null,
  forEachRefError = null,
  revParseError = null,
  fetchError = null,
  describe = "v1.3.0",
  tags = defaultTags(),
  head = COMMITS.v130,
  containsHead = null,
  checkoutError = null,
  runs = [],
  orcaReadError = null,
  terminals = [],
  workers = [],
  install = { code: 0, stdout: "", stderr: "" },
  doctor = { code: 0, results: [] },
  root = "/repo/orca-workflow",
} = {}) {
  const gitCalls = [];
  const orcaCalls = [];
  const execCalls = [];
  const checkouts = [];
  const printed = [];
  const contained = containsHead ?? new Set(tags.filter(({ commit }) => commit === head).map(({ commit }) => commit));
  const git = async (args, options = {}) => {
    gitCalls.push({ args, options });
    const [first, ...rest] = args;
    if (first === "status" && rest[0] === "--porcelain") {
      if (statusError !== null) throw new Error(statusError);
      return dirty;
    }
    if (first === "fetch") {
      if (fetchError !== null) throw new Error(fetchError);
      return "";
    }
    if (first === "describe") return `${describe}\n`;
    if (first === "for-each-ref") {
      if (forEachRefError !== null) throw new Error(forEachRefError);
      return `${tags.map(({ tag, commit, object = "" }) => `${tag}\t${object || commit}\t${object ? commit : ""}`).join("\n")}\n`;
    }
    if (first === "rev-parse" && rest[0] === "HEAD") {
      if (revParseError !== null) throw new Error(revParseError);
      return `${head}\n`;
    }
    if (first === "merge-base" && rest[0] === "--is-ancestor" && rest[1] === "HEAD") {
      if (contained.has(rest[2])) return "";
      throw new Error(`not an ancestor: HEAD ${rest[2]}`);
    }
    if (first === "checkout" && rest[0] === "--detach") {
      checkouts.push(args);
      if (checkoutError !== null) throw new Error(checkoutError);
      return `HEAD is now at ${head}\n`;
    }
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  const orca = async (command, args, options = {}) => {
    orcaCalls.push({ command, args, options });
    if (command === "orchestration" && args[0] === "run-list") {
      if (orcaReadError !== null) throw new Error(orcaReadError);
      return { runs, nextCursor: null };
    }
    if (command === "orchestration" && args[0] === "run-show") {
      const id = args[args.indexOf("--id") + 1];
      const run = runs.find((entry) => entry.id === id);
      if (run === undefined) return { run: null };
      const { workers: _workers, terminals: _terminals, ...shown } = run;
      return { run: shown };
    }
    if (command === "terminal" && args[0] === "list") return { terminals, nextCursor: null };
    if (command === "orchestration" && args[0] === "worker-list") return { workers, nextCursor: null };
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const exec = async (file, args, options = {}) => {
    execCalls.push({ file, args, options });
    const script = args[0];
    if (script.endsWith("flowctl.mjs") && args[1] === "install") {
      if (install.error !== undefined) return { ...install, code: null, stdout: "", stderr: "" };
      return { ...install, error: null };
    }
    if (script.endsWith("doctor.mjs") && args[1] === "--json") {
      if (doctor.error !== undefined) return { code: null, stdout: "", stderr: "", error: new Error(doctor.error) };
      if (doctor.stdout !== undefined) return { code: doctor.code, stdout: doctor.stdout, stderr: "", error: null };
      return { code: doctor.code, stdout: JSON.stringify({ results: doctor.results, exitCode: doctor.code }), stderr: "", error: null };
    }
    throw new Error(`unexpected exec call: ${file} ${args.join(" ")}`);
  };
  return {
    git, orca, exec, gitCalls, orcaCalls, execCalls, checkouts, printed, root,
    print: (line) => printed.push(line),
    now: () => 1_000, platform: "darwin", release: "",
  };
}

const COMMITS = {
  v120: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  v130: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  v140: "cccccccccccccccccccccccccccccccccccccccc",
};

function defaultTags() {
  return [
    { tag: "v1.2.0", commit: COMMITS.v120 },
    { tag: "v1.3.0", commit: COMMITS.v130 },
    { tag: "v1.4.0", commit: COMMITS.v140 },
  ];
}

async function stateIo(overrides = {}) {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-upgrade-"));
  return { ...makeUpgradeIo(overrides), stateDir };
}

async function writeVersionCache(stateDir, cache) {
  await fs.writeFile(path.join(stateDir, "version-check.json"), `${JSON.stringify(cache, null, 2)}\n`);
}

async function versionCacheIo() {
  const io = await stateIo();
  const workflowUrl = "https://example.invalid/workflow.git";
  const pluginUrl = "https://example.invalid/plugin.git";
  let currentHead = COMMITS.v130;
  let currentDescribe = "v1.3.0";
  const workflowRemoteCalls = [];
  const git = async (args, options = {}) => {
    if (args[0] === "remote" && args[1] === "get-url") return `${workflowUrl}\n`;
    if (args[0] === "ls-remote") {
      if (args.at(-1) === workflowUrl) {
        workflowRemoteCalls.push(args);
        return `${COMMITS.v140}\trefs/tags/v1.4.0\n`;
      }
      return `${COMMITS.v130}\trefs/tags/v0.4.0\n`;
    }
    if (args[0] === "describe") return `${currentDescribe}\n`;
    if (args[0] === "rev-parse" && args[1] === "HEAD") return `${currentHead}\n`;
    if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
      const [left, right] = [args[2], args[3]];
      if ((left === currentHead && right === "HEAD") || (left === "HEAD" && right === currentHead)) return "";
      const error = new Error(`not an ancestor: ${left} ${right}`);
      error.exitCode = 1;
      throw error;
    }
    const output = await io.git(args, options);
    if (args[0] === "checkout" && args[1] === "--detach") {
      currentHead = COMMITS.v140;
      currentDescribe = "v1.4.0";
    }
    return output;
  };
  const orca = async (command, args, options = {}) => {
    if (command === "plugin" && args[0] === "list") {
      return {
        plugins: [{
          pluginKey: "allanpk716.flow",
          version: "0.4.0",
          source: { url: pluginUrl },
        }],
      };
    }
    return io.orca(command, args, options);
  };
  return { ...io, git, orca, workflowRemoteCalls };
}

test("upgradeWorkflow checks out the latest release, then reruns install and doctor", async () => {
  const io = await stateIo();
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "upgraded", from: "v1.3.0", to: "v1.4.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.checkouts, [["checkout", "--detach", "v1.4.0"]]);
  assert.deepEqual(io.execCalls.map(({ args, options }) => [path.basename(args[0]), args[1], options.cwd]), [
    ["flowctl.mjs", "install", io.root],
    ["doctor.mjs", "--json", process.cwd()],
  ]);
});

test("upgradeWorkflow invalidates a fresh workflow version cache after fetching", async () => {
  const io = await versionCacheIo();
  const cache = {
    workflow: {
      url: "https://example.invalid/workflow.git",
      tags: [{ tag: "v1.3.0", commit: COMMITS.v130 }],
      checkedAt: 1_000,
      error: null,
    },
    plugin: {
      url: "https://example.invalid/plugin.git",
      tags: [{ tag: "v0.4.0", commit: COMMITS.v130 }],
      checkedAt: 1_000,
      error: null,
    },
  };
  await writeVersionCache(io.stateDir, cache);

  const result = await upgradeWorkflow({ io });
  assert.equal(result.status, "upgraded");
  assert.equal(io.workflowRemoteCalls.length, 0);
  const invalidated = JSON.parse(await fs.readFile(path.join(io.stateDir, "version-check.json"), "utf8"));
  assert.equal(Object.hasOwn(invalidated, "workflow"), false);
  assert.deepEqual(invalidated.plugin, cache.plugin);

  const overview = await versionOverview({ io });
  assert.equal(overview.workflow.current, "v1.4.0");
  assert.equal(overview.workflow.latest, "v1.4.0");
  assert.equal(io.workflowRemoteCalls.length, 1);
});

test("upgradeWorkflow succeeds when the version cache state directory is read-only", async () => {
  const io = await stateIo();
  const cachePath = path.join(io.stateDir, "version-check.json");
  const cache = {
    workflow: {
      url: "https://example.invalid/workflow.git",
      tags: [{ tag: "v1.3.0", commit: COMMITS.v130 }],
      checkedAt: 1_000,
      error: null,
    },
  };
  await writeVersionCache(io.stateDir, cache);
  await fs.chmod(cachePath, 0o400);
  await fs.chmod(io.stateDir, 0o500);

  try {
    const result = await upgradeWorkflow({ io });
    assert.equal(result.status, "upgraded");
    assert.deepEqual(io.checkouts, [["checkout", "--detach", "v1.4.0"]]);
  } finally {
    await fs.chmod(cachePath, 0o600);
    await fs.chmod(io.stateDir, 0o700);
  }
  const unchanged = JSON.parse(await fs.readFile(cachePath, "utf8"));
  assert.deepEqual(unchanged, cache);
});

test("runUpgradeCommand prints the success line and exits zero", async () => {
  const io = await stateIo({
    doctor: { code: 0, results: [{ id: "upstream", status: "warn", summary: "UPSTREAM pin 不一致", fix: "手动执行修复" }] },
  });
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  let exitCode;
  let result;
  try {
    result = await runUpgradeCommand(["workflow"], io);
    exitCode = process.exitCode;
  } finally {
    process.exitCode = originalExitCode;
  }

  assert.equal(result.status, "upgraded");
  assert.equal(exitCode, undefined);
  assert.deepEqual(io.printed, [
    "orca-workflow 已从 v1.3.0 升到 v1.4.0；重开 agent 会话后生效",
    "[warn] upstream：UPSTREAM pin 不一致",
    "         fix: 手动执行修复",
  ]);
});

test("runUpgradeCommand --json outputs the UpgradeResult and exits zero", async () => {
  const io = await stateIo();
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  let exitCode;
  let parsed;
  try {
    await runUpgradeCommand(["workflow", "--json"], io);
    exitCode = process.exitCode;
    parsed = JSON.parse(io.printed.join("\n"));
  } finally {
    process.exitCode = originalExitCode;
  }

  assert.equal(exitCode, undefined);
  assert.deepEqual(parsed, {
    target: "workflow", status: "upgraded", from: "v1.3.0", to: "v1.4.0",
    reason: null, approval: null, rollback: null,
  });
});

test("upgradeWorkflow refuses a dirty workspace before fetching", async () => {
  const io = await stateIo({ dirty: " M skills/flow/upgrade.mjs\n" });
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  let exitCode;
  let result;
  try {
    result = await runUpgradeCommand(["workflow"], io);
    exitCode = process.exitCode;
  } finally {
    process.exitCode = originalExitCode;
  }

  assert.deepEqual(result, {
    target: "workflow", status: "refused", from: null, to: null,
    reason: "工作区有未提交改动，不升级", approval: null, rollback: null,
  });
  assert.equal(exitCode, 1);
  assert.deepEqual(io.printed, ["工作区有未提交改动，不升级"]);
  assert.deepEqual(io.gitCalls.map(({ args }) => args[0]), ["status"]);
  assert.deepEqual(io.execCalls, []);
});

test("upgradeWorkflow refuses a development checkout even with a tag and --force", async () => {
  const head = "dddddddddddddddddddddddddddddddddddddddd";
  for (const args of [["workflow"], ["workflow", "v1.4.0"], ["workflow", "--force"]]) {
    const io = await stateIo({ head, containsHead: new Set() });
    const result = await upgradeWorkflow({ tag: args.includes("v1.4.0") ? "v1.4.0" : null, force: args.includes("--force"), io });
    assert.deepEqual(result, {
      target: "workflow", status: "refused", from: "v1.3.0",
      to: "v1.4.0",
      reason: "这是开发检出（HEAD 有未进入发布版本的提交），不升级；请手动 git checkout",
      approval: null, rollback: null,
    });
    assert.deepEqual(io.checkouts, []);
    assert.deepEqual(io.execCalls, []);
  }
});

test("upgradeWorkflow refuses while local Flows are running and lists flow id and repository", async () => {
  const io = await stateIo({
    runs: [{ id: "run_7", objective: "flow-7: Fix greeting output", coordinator_handle: "term_coord" }],
    terminals: [{ handle: "term_coord", verdict: "live", worktreePath: "/repo/other/flow-7" }],
    workers: [{ terminalState: "active", terminal: "term_worker", workspace: "wt-9::/repo/flow-9" }],
  });
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  let exitCode;
  let result;
  try {
    result = await runUpgradeCommand(["workflow"], io);
    exitCode = process.exitCode;
  } finally {
    process.exitCode = originalExitCode;
  }

  assert.equal(result.status, "refused");
  assert.equal(
    result.reason,
    "本机还有 Flow 在跑：#7（/repo/other/flow-7）、#9（/repo/flow-9）；确认要升级请加 --force",
  );
  assert.equal(exitCode, 1);
  assert.deepEqual(io.printed, [
    "本机还有 Flow 在跑：#7（/repo/other/flow-7）、#9（/repo/flow-9）；确认要升级请加 --force",
  ]);
  assert.deepEqual(io.checkouts, []);
});

test("upgradeWorkflow --force upgrades while local Flows are running", async () => {
  const io = await stateIo({
    runs: [{ id: "run_7", objective: "flow-7: Fix greeting output", coordinator_handle: "term_coord" }],
    terminals: [{ handle: "term_coord", verdict: "live", worktreePath: "/repo/other/flow-7" }],
  });
  const result = await upgradeWorkflow({ force: true, io });

  assert.equal(result.status, "upgraded");
  assert.deepEqual(io.checkouts, [["checkout", "--detach", "v1.4.0"]]);
});

test("upgradeWorkflow refuses when Orca state cannot be read, and --force overrides", async () => {
  const io = await stateIo({ orcaReadError: "orca is not running" });
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "refused", from: "v1.3.0", to: "v1.4.0",
    reason: "无法确认本机有没有 Flow 在跑：orca is not running；确认要升级请加 --force",
    approval: null, rollback: null,
  });
  assert.deepEqual(io.checkouts, []);
  assert.deepEqual(io.execCalls, []);

  const forcedIo = await stateIo({ orcaReadError: "orca is not running" });
  const forced = await upgradeWorkflow({ force: true, io: forcedIo });
  assert.equal(forced.status, "upgraded");
  assert.deepEqual(forcedIo.checkouts, [["checkout", "--detach", "v1.4.0"]]);
});

test("upgradeWorkflow reports up-to-date at the latest release without checkout", async () => {
  const io = await stateIo({ head: COMMITS.v140, containsHead: new Set([COMMITS.v140]), describe: "v1.4.0" });
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "up-to-date", from: "v1.4.0", to: "v1.4.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.checkouts, []);
  assert.deepEqual(io.execCalls, []);
});

test("upgradeWorkflow reports up-to-date when the requested tag is the current release", async () => {
  const io = await stateIo();
  const result = await upgradeWorkflow({ tag: "v1.3.0", io });

  assert.equal(result.status, "up-to-date");
  assert.deepEqual(io.checkouts, []);
  assert.deepEqual(io.execCalls, []);
});

test("upgradeWorkflow can roll back to an older release tag", async () => {
  const io = await stateIo();
  const result = await upgradeWorkflow({ tag: "v1.2.0", io });

  assert.deepEqual(result, {
    target: "workflow", status: "upgraded", from: "v1.3.0", to: "v1.2.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.checkouts, [["checkout", "--detach", "v1.2.0"]]);
});

test("upgradeWorkflow upgrades a main checkout that only lags the newest release", async () => {
  const head = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const io = await stateIo({
    head,
    describe: "v1.2.0-3-geeeeeee",
    containsHead: new Set([COMMITS.v130, COMMITS.v140]),
  });
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "upgraded", from: "v1.2.0-3-geeeeeee", to: "v1.4.0",
    reason: null, approval: null, rollback: null,
  });
  assert.deepEqual(io.checkouts, [["checkout", "--detach", "v1.4.0"]]);
});

test("upgradeWorkflow reports failed with a rollback command when install fails", async () => {
  const io = await stateIo({ install: { code: 1, stdout: "", stderr: "install exploded" } });
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  let exitCode;
  let result;
  try {
    result = await runUpgradeCommand(["workflow"], io);
    exitCode = process.exitCode;
  } finally {
    process.exitCode = originalExitCode;
  }

  assert.deepEqual(result, {
    target: "workflow", status: "failed", from: "v1.3.0", to: "v1.4.0",
    reason: "install 失败：install exploded", approval: null,
    rollback: `git -C ${io.root} checkout ${COMMITS.v130}`,
  });
  assert.equal(exitCode, 1);
  assert.deepEqual(io.printed, [
    "升级失败：install 失败：install exploded",
    `退回：git -C ${io.root} checkout ${COMMITS.v130}`,
  ]);
});

test("upgradeWorkflow stays upgraded and relays doctor fail and warn items with fixes", async () => {
  const io = await stateIo({
    doctor: {
      code: 1,
      results: [
        { id: "gh", status: "fail", summary: "gh 未登录", fix: "运行 gh auth login" },
        { id: "upstream", status: "warn", summary: "UPSTREAM pin 不一致", fix: "手动修复" },
      ],
    },
  });
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  let exitCode;
  let result;
  try {
    result = await runUpgradeCommand(["workflow"], io);
    exitCode = process.exitCode;
  } finally {
    process.exitCode = originalExitCode;
  }

  assert.deepEqual(result, {
    target: "workflow", status: "upgraded", from: "v1.3.0", to: "v1.4.0",
    reason: null, approval: null, rollback: null,
  });
  assert.equal(exitCode, undefined);
  assert.deepEqual(io.printed, [
    "orca-workflow 已从 v1.3.0 升到 v1.4.0；重开 agent 会话后生效",
    "[fail] gh：gh 未登录",
    "         fix: 运行 gh auth login",
    "[warn] upstream：UPSTREAM pin 不一致",
    "         fix: 手动修复",
  ]);
});

test("upgradeWorkflow reports failed with a rollback command when doctor output cannot be parsed", async () => {
  const io = await stateIo({ doctor: { code: 1, stdout: "doctor crashed\n" } });
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "failed", from: "v1.3.0", to: "v1.4.0",
    reason: "doctor 失败：无法解析 doctor 输出（exit 1）", approval: null,
    rollback: `git -C ${io.root} checkout ${COMMITS.v130}`,
  });
});

test("upgradeWorkflow reports failed instead of throwing when git status fails", async () => {
  const io = await stateIo({ statusError: "not a git repository" });
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "failed", from: null, to: null,
    reason: "git status --porcelain 失败：not a git repository", approval: null, rollback: null,
  });
  assert.deepEqual(io.checkouts, []);
  assert.deepEqual(io.execCalls, []);
});

test("upgradeWorkflow reports failed when reading local release tags fails", async () => {
  const io = await stateIo({ forEachRefError: "git unavailable" });
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "failed", from: "v1.3.0", to: null,
    reason: "git for-each-ref refs/tags 失败：git unavailable", approval: null, rollback: null,
  });
});

test("upgradeWorkflow reports failed when reading HEAD fails", async () => {
  const io = await stateIo({ revParseError: "ambiguous HEAD" });
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "failed", from: "v1.3.0", to: "v1.4.0",
    reason: "git rev-parse HEAD 失败：ambiguous HEAD", approval: null, rollback: null,
  });
});

test("upgradeWorkflow reports failed without rollback when the checkout itself fails", async () => {
  const io = await stateIo({ checkoutError: "refs/tags/v1.4.0: no such tag" });
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "failed", from: "v1.3.0", to: "v1.4.0",
    reason: "git checkout --detach v1.4.0 失败：refs/tags/v1.4.0: no such tag",
    approval: null, rollback: null,
  });
});

test("upgradeWorkflow reports failed when fetching tags fails", async () => {
  const io = await stateIo({ fetchError: "network unreachable" });
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "failed", from: null, to: null,
    reason: "git fetch --tags origin 失败：network unreachable", approval: null, rollback: null,
  });
  assert.deepEqual(io.checkouts, []);
  assert.deepEqual(io.execCalls, []);
});

test("upgradeWorkflow resolves annotated tags to their commit", async () => {
  const io = await stateIo({
    tags: [
      { tag: "v1.3.0", commit: COMMITS.v130 },
      { tag: "v1.4.0", commit: COMMITS.v140, object: "ffffffffffffffffffffffffffffffffffffffff" },
    ],
    head: COMMITS.v140,
    containsHead: new Set([COMMITS.v140]),
    describe: "v1.4.0",
  });
  const result = await upgradeWorkflow({ io });

  assert.equal(result.status, "up-to-date");
  assert.deepEqual(io.checkouts, []);
});

async function fakeUpgradeCommands() {
  const stateRoot = await trackedMkdtemp(path.join(os.tmpdir(), "flow-upgrade-cli-"));
  const bin = path.join(stateRoot, "bin");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, "git"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "status --porcelain") echo " M skills/flow/upgrade.mjs" ;;',
    '  *) echo "unexpected git call: $*" >&2; exit 2 ;;',
    "esac",
    "",
  ].join("\n"));
  await fs.writeFile(path.join(bin, "orca"), [
    "#!/bin/sh",
    'echo "unexpected orca call: $*" >&2',
    "exit 2",
    "",
  ].join("\n"));
  await Promise.all([fs.chmod(path.join(bin, "git"), 0o755), fs.chmod(path.join(bin, "orca"), 0o755)]);
  return { stateRoot, bin };
}

function runFlowctlWithCommands(args, { stateRoot, bin }, env = {}) {
  return spawnSync(process.execPath, [flowctl, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: bin, XDG_STATE_HOME: stateRoot, ...env },
  });
}

test("flowctl upgrade workflow is wired into the CLI and refuses a dirty workspace", async () => {
  const commands = await fakeUpgradeCommands();
  try {
    const run = runFlowctlWithCommands(["upgrade", "workflow"], commands);
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stdout, "工作区有未提交改动，不升级\n");

    const json = runFlowctlWithCommands(["upgrade", "workflow", "--json"], commands);
    assert.equal(json.status, 1, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), {
      target: "workflow", status: "refused", from: null, to: null,
      reason: "工作区有未提交改动，不升级", approval: null, rollback: null,
    });
  } finally {
    await fs.rm(commands.stateRoot, { recursive: true, force: true });
  }
});

test("flowctl upgrade rejects unsupported targets and malformed arguments", async () => {
  const commands = await fakeUpgradeCommands();
  try {
    const cases = [
      [["upgrade", "nonsense"], `usage: flowctl upgrade [workflow|plugin] [vX.Y.Z] [--force] [--approve <fp>] [--json]`],
      [["upgrade", "workflow", "vX"], `usage: flowctl upgrade [workflow|plugin] [vX.Y.Z] [--force] [--approve <fp>] [--json]`],
      [["upgrade", "workflow", "v1.4.0", "--approve", "fp"], `usage: flowctl upgrade [workflow|plugin] [vX.Y.Z] [--force] [--approve <fp>] [--json]`],
    ];
    for (const [args, message] of cases) {
      const run = runFlowctlWithCommands(args, commands);
      assert.equal(run.status, 1, run.stderr);
      assert.equal(run.stderr, `flowctl: ${message}\n`);
    }
  } finally {
    await fs.rm(commands.stateRoot, { recursive: true, force: true });
  }
});

test("SKILL.md and help.md document /flow upgrade workflow", async () => {
  const skill = await fs.readFile(new URL("../skills/flow/SKILL.md", import.meta.url), "utf8");
  const help = await fs.readFile(new URL("../skills/flow/help.md", import.meta.url), "utf8");

  assert.match(skill, /`\/flow upgrade workflow \[vX\.Y\.Z\]`/);
  const lines = skill.split("\n");
  const index = lines.findIndex((line) => line.startsWith("- `/flow upgrade workflow"));
  const entry = index === -1 ? "" : lines.slice(index, index + 5).join("\n");
  assert.ok(entry, "SKILL.md must have a /flow upgrade workflow entry");
  assert.match(entry, /flowctl\.mjs upgrade workflow/);
  assert.match(entry, /doctor fail\/warn/);
  assert.match(help, /- `\/flow upgrade workflow`：.*示例：`\/flow upgrade workflow v1\.4\.0`。/);
});

test("upgradeWorkflow runs the new version's install and doctor as non-TTY subprocesses", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-upgrade-exec-"));
  const skillDir = path.join(root, "skills", "flow");
  const installMarker = path.join(root, "install-tty");
  const doctorMarker = path.join(root, "doctor-tty");
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, "flowctl.mjs"),
    [
      'import fs from "node:fs/promises";',
      `await fs.writeFile(${JSON.stringify(installMarker)}, String(process.stdin.isTTY));`,
      "",
    ].join("\n"),
  );
  await fs.writeFile(
    path.join(skillDir, "doctor.mjs"),
    [
      'import fs from "node:fs/promises";',
      `await fs.writeFile(${JSON.stringify(doctorMarker)}, String(process.stdin.isTTY));`,
      'console.log(JSON.stringify({ results: [], exitCode: 0 }));',
      "",
    ].join("\n"),
  );
  const { exec: _exec, print: _print, printed: _printed, ...io } = makeUpgradeIo({ root });

  const result = await upgradeWorkflow({ io: { ...io, stateDir: root } });

  assert.equal(result.status, "upgraded");
  assert.equal(await fs.readFile(installMarker, "utf8"), "undefined");
  assert.equal(await fs.readFile(doctorMarker, "utf8"), "undefined");
});

test("upgradeWorkflow reports a missing requested release as failed", async () => {
  const io = await stateIo();
  const result = await upgradeWorkflow({ tag: "v9.9.9", io });

  assert.deepEqual(result, {
    target: "workflow", status: "failed", from: "v1.3.0", to: "v9.9.9",
    reason: "找不到发布版本 v9.9.9", approval: null, rollback: null,
  });
  assert.deepEqual(io.checkouts, []);
});

test("upgradeWorkflow lists a Flow once when its Coordinator and Worker are both running", async () => {
  const io = await stateIo({
    runs: [{ id: "run_7", objective: "flow-7: Fix greeting output", coordinator_handle: "term_coord" }],
    terminals: [{ handle: "term_coord", verdict: "live", worktreePath: "/repo/flow-7" }],
    workers: [{ terminalState: "active", terminal: "term_coord", workspace: "wt-7::/repo/flow-7" }],
  });
  const result = await upgradeWorkflow({ io });

  assert.equal(result.status, "refused");
  assert.equal(result.reason, "本机还有 Flow 在跑：#7（/repo/flow-7）；确认要升级请加 --force");
});

test("upgradeWorkflow reports failed when doctor cannot run", async () => {
  const io = await stateIo({ doctor: { error: "spawn doctor.mjs failed" } });
  const result = await upgradeWorkflow({ io });

  assert.deepEqual(result, {
    target: "workflow", status: "failed", from: "v1.3.0", to: "v1.4.0",
    reason: "doctor 失败：spawn doctor.mjs failed", approval: null,
    rollback: `git -C ${io.root} checkout ${COMMITS.v130}`,
  });
});
