import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { gitEnvironment, versionLabel } from "../skills/flow/flowctl.mjs";
import { runVersionCommand, versionOverview } from "../skills/flow/upgrade.mjs";

const flowctl = path.resolve("skills/flow/flowctl.mjs");

function makeVersionIo({
  gitResults = {},
  plugin,
  pluginListError = null,
  lsRemoteError = null,
  now = () => 1_000,
  platform = "darwin",
  release = "",
  unknownCommits = new Set(),
  unknownBeforeFetch = new Set(),
  fetchError = null,
} = {}) {
  const gitCalls = [];
  const orcaCalls = [];
  let tagsFetched = false;
  const git = async (args, options = {}) => {
    gitCalls.push({ args, options });
    if (args[0] === "remote" && args[1] === "get-url") return "https://example.invalid/workflow.git\n";
    if (args[0] === "describe") return `${gitResults.describe ?? "v1.3.0"}\n`;
    if (args[0] === "fetch") {
      if (fetchError !== null) throw new Error(fetchError);
      tagsFetched = true;
      return "";
    }
    if (args[0] === "ls-remote") {
      if (lsRemoteError !== null) throw new Error(lsRemoteError);
      const remote = args.at(-1);
      const remoteTags = gitResults.lsRemote?.[remote] ?? gitResults.lsRemote?.default ?? "";
      return `${remoteTags}\n`;
    }
    if (args[0] === "merge-base") {
      const [left, right] = [args[2], args[3]];
      if (left !== "HEAD" && right === "HEAD" && gitResults.ancestors?.has(left)) return "";
      if (left === "HEAD" && right !== "HEAD" && gitResults.headAncestors?.has(right)) return "";
      const unknown = tagsFetched ? unknownCommits : new Set([...unknownCommits, ...unknownBeforeFetch]);
      if (left !== "HEAD" && unknown.has(left)) {
        throw gitFailure(`fatal: Not a valid commit name ${left}`, 128);
      }
      if (right !== "HEAD" && unknown.has(right)) {
        throw gitFailure(`fatal: Not a valid commit name ${right}`, 128);
      }
      throw gitFailure(`not an ancestor: ${left} ${right}`, 1);
    }
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  const orca = async (command, args) => {
    orcaCalls.push({ command, args });
    if (command === "plugin" && args[0] === "list") {
      if (pluginListError !== null) throw new Error(pluginListError);
      return { plugins: plugin === null ? [] : [plugin] };
    }
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  return { git, orca, gitCalls, orcaCalls, now, platform, release };
}

function gitFailure(message, exitCode) {
  const error = new Error(message);
  error.exitCode = exitCode;
  return error;
}

function git(args, cwd) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnvironment() });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

function runFlowctl(args, file = flowctl) {
  return spawnSync(process.execPath, [file, ...args], { encoding: "utf8" });
}

async function fakeVersionCommands() {
  const stateRoot = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-cli-"));
  const bin = path.join(stateRoot, "bin");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, "git"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "remote get-url origin") echo "https://example.invalid/workflow.git" ;;',
    '  "describe --tags") echo "v1.3.0" ;;',
    '  "fetch --tags origin") ;;',
    '  "ls-remote --tags https://example.invalid/workflow.git")',
    '    echo "2222222222222222222222222222222222222222\trefs/tags/v1.3.0"',
    '    echo "3333333333333333333333333333333333333333\trefs/tags/v1.4.0" ;;',
    '  "ls-remote --tags https://example.invalid/plugin.git")',
    '    echo "4444444444444444444444444444444444444444\trefs/tags/v0.4.0"',
    '    echo "5555555555555555555555555555555555555555\trefs/tags/v0.5.0" ;;',
    '  "merge-base --is-ancestor 2222222222222222222222222222222222222222 HEAD") ;;',
    '  "merge-base --is-ancestor 3333333333333333333333333333333333333333 HEAD") exit 1 ;;',
    '  "merge-base --is-ancestor HEAD 2222222222222222222222222222222222222222") ;;',
    '  "merge-base --is-ancestor HEAD 3333333333333333333333333333333333333333") exit 1 ;;',
    '  *) echo "unexpected git call: $*" >&2; exit 2 ;;',
    "esac",
    "",
  ].join("\n"));
  await fs.writeFile(path.join(bin, "orca"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "plugin list --json")',
    '    echo \'{"ok":true,"result":{"plugins":[{"pluginKey":"allanpk716.flow","version":"0.4.0","source":{"url":"https://example.invalid/plugin.git"}}]}}\' ;;',
    '  *) echo "unexpected orca call: $*" >&2; exit 2 ;;',
    "esac",
    "",
  ].join("\n"));
  await Promise.all([fs.chmod(path.join(bin, "git"), 0o755), fs.chmod(path.join(bin, "orca"), 0o755)]);
  return { stateRoot, bin };
}

function runFlowctlWithCommands(args, { stateRoot, bin }, file = flowctl, env = {}) {
  return spawnSync(process.execPath, [file, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: bin, XDG_STATE_HOME: stateRoot, ...env },
  });
}

function assertVersionOverviewOutput(run) {
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /orca-workflow：\n当前：v1\.3\.0\n最新：v1\.4\.0\n较新：v1\.4\.0\n升级：\/flow upgrade workflow\n/);
  assert.match(run.stdout, /面板插件：\n已安装：是\n位置：本机\n当前：v0\.4\.0\n最新：v0\.5\.0\n较新：v0\.5\.0\n升级：\/flow upgrade plugin\n/);
}

async function repository() {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-"));
  await fs.writeFile(path.join(root, "file.txt"), "initial\n");
  git(["init"], root);
  git(["config", "user.email", "test@example.com"], root);
  git(["config", "user.name", "Test User"], root);
  git(["add", "."], root);
  git(["commit", "--message", "initial"], root);
  return root;
}

test("versionOverview reports current, latest, newer versions, and commands", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-overview-"));
  const io = makeVersionIo({
    gitResults: {
      describe: "v1.3.0",
      lsRemote: {
        "https://example.invalid/workflow.git": [
          "1111111111111111111111111111111111111111\trefs/tags/v1.2.0",
          "2222222222222222222222222222222222222222\trefs/tags/v1.3.0",
          "3333333333333333333333333333333333333333\trefs/tags/v1.4.0",
        ].join("\n"),
        "https://example.invalid/plugin.git": [
          "4444444444444444444444444444444444444444\trefs/tags/v0.4.0",
          "5555555555555555555555555555555555555555\trefs/tags/v0.5.0",
        ].join("\n"),
      },
      ancestors: new Set(["2222222222222222222222222222222222222222"]),
      headAncestors: new Set(["2222222222222222222222222222222222222222"]),
    },
    plugin: {
      pluginKey: "allanpk716.flow",
      version: "0.4.0",
      source: { url: "https://example.invalid/plugin.git" },
    },
  });
  try {
    assert.deepEqual(await versionOverview({ io: { ...io, stateDir } }), {
      workflow: {
        current: "v1.3.0",
        latest: "v1.4.0",
        newer: ["v1.4.0"],
        devCheckout: false,
        upgradeCommand: "/flow upgrade workflow",
        note: null,
        checkedAt: 1_000,
        error: null,
      },
      plugin: {
        installed: true,
        location: "local",
        current: "v0.4.0",
        latest: "v0.5.0",
        newer: ["v0.5.0"],
        upgradeCommand: "/flow upgrade plugin",
        note: null,
        checkedAt: 1_000,
        error: null,
      },
    });
    assert.deepEqual(
      io.gitCalls.find(({ args }) => args[0] === "describe")?.args,
      ["describe", "--tags"],
    );
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("versionOverview marks only a checkout ahead of a release as dev", async () => {
  const tagA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const tagB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const cases = [
    {
      describe: "v1.3.0-1-gcccccc",
      ancestors: new Set([tagA]),
      headAncestors: new Set(),
      devCheckout: true,
      newer: ["v1.4.0"],
      upgradeCommand: null,
      note: "开发检出，请手动 git 管理",
    },
    {
      describe: "v1.3.0",
      ancestors: new Set([tagA]),
      headAncestors: new Set([tagA]),
      devCheckout: false,
      newer: ["v1.4.0"],
      upgradeCommand: "/flow upgrade workflow",
      note: null,
    },
    {
      describe: "v1.3.0-1-gcccccc",
      ancestors: new Set([tagA]),
      headAncestors: new Set([tagB]),
      devCheckout: false,
      newer: ["v1.4.0"],
      upgradeCommand: "/flow upgrade workflow",
      note: null,
    },
  ];
  for (const testCase of cases) {
    const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-dev-"));
    const io = makeVersionIo({
      gitResults: {
        describe: testCase.describe,
        lsRemote: {
          default: [
            `${tagA}\trefs/tags/v1.3.0`,
            `${tagB}\trefs/tags/v1.4.0`,
          ].join("\n"),
        },
        ancestors: testCase.ancestors,
        headAncestors: testCase.headAncestors,
      },
      plugin: null,
    });
    try {
      const { workflow } = await versionOverview({ io: { ...io, stateDir } });
      assert.equal(workflow.devCheckout, testCase.devCheckout, testCase.describe);
      assert.deepEqual(workflow.newer, testCase.newer, testCase.describe);
      assert.equal(workflow.upgradeCommand, testCase.upgradeCommand, testCase.describe);
      assert.equal(workflow.note, testCase.note, testCase.describe);
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  }
});

test("versionOverview excludes release tags already in HEAD history from newer", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-history-"));
  const io = makeVersionIo({
    gitResults: {
      describe: "v1.3.0-2-gcccccc",
      lsRemote: {
        default: [
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/tags/v1.3.0",
          "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/tags/v1.4.0",
          "cccccccccccccccccccccccccccccccccccccccc\trefs/tags/v1.5.0",
        ].join("\n"),
      },
      ancestors: new Set(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]),
      headAncestors: new Set(),
    },
    plugin: null,
  });
  try {
    const { workflow } = await versionOverview({ io: { ...io, stateDir } });
    assert.deepEqual(workflow.newer, ["v1.5.0"]);
    assert.equal(workflow.devCheckout, true);
    assert.equal(workflow.upgradeCommand, null);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("versionOverview withholds the workflow upgrade hint when a tag commit stays unknown after fetching fails", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-unknown-"));
  const tagA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const tagB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const io = makeVersionIo({
    gitResults: {
      describe: "v1.3.0-1-gcccccc",
      lsRemote: { default: `${tagA}\trefs/tags/v1.3.0\n${tagB}\trefs/tags/v1.4.0\n` },
      ancestors: new Set([tagA]),
      headAncestors: new Set(),
    },
    unknownCommits: new Set([tagB]),
    fetchError: "network unreachable",
    plugin: null,
  });
  try {
    const { workflow } = await versionOverview({ io: { ...io, stateDir } });
    assert.equal(workflow.devCheckout, false);
    assert.deepEqual(workflow.newer, ["v1.4.0"]);
    assert.equal(workflow.upgradeCommand, null);
    assert.equal(workflow.note, null);
    assert.match(workflow.error, /network unreachable/);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("versionOverview fetches tags on refresh so an unfetched dev checkout is detected", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-fetch-dev-"));
  const tagA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const tagB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const io = makeVersionIo({
    gitResults: {
      describe: "v1.3.0-1-gcccccc",
      lsRemote: { default: `${tagA}\trefs/tags/v1.3.0\n${tagB}\trefs/tags/v1.4.0\n` },
      ancestors: new Set([tagA]),
      headAncestors: new Set(),
    },
    unknownBeforeFetch: new Set([tagB]),
    plugin: null,
  });
  try {
    const { workflow } = await versionOverview({ io: { ...io, stateDir } });
    assert.equal(workflow.devCheckout, true);
    assert.deepEqual(workflow.newer, ["v1.4.0"]);
    assert.equal(workflow.upgradeCommand, null);
    assert.equal(workflow.note, "开发检出，请手动 git 管理");
    assert.deepEqual(
      io.gitCalls.filter(({ args }) => args[0] === "fetch").map(({ args }) => args),
      [["fetch", "--tags", "origin"]],
    );

    await versionOverview({ io: { ...io, stateDir } });
    assert.equal(io.gitCalls.filter(({ args }) => args[0] === "fetch").length, 1);
    assert.equal(io.gitCalls.filter(({ args }) => args[0] === "ls-remote").length, 2);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("versionOverview caches a fetch failure and keeps withholding the hint until the retry", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-fetch-failure-cache-"));
  const tagA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const tagB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  let currentTime = 1_000;
  const io = makeVersionIo({
    gitResults: {
      describe: "v1.3.0-1-gcccccc",
      lsRemote: { default: `${tagA}\trefs/tags/v1.3.0\n${tagB}\trefs/tags/v1.4.0\n` },
      ancestors: new Set([tagA]),
      headAncestors: new Set(),
    },
    unknownCommits: new Set([tagB]),
    fetchError: "network unreachable",
    plugin: null,
    now: () => currentTime,
  });
  const fetchCalls = () => io.gitCalls.filter(({ args }) => args[0] === "fetch").length;
  const lsRemoteCalls = () => io.gitCalls.filter(({ args }) => args[0] === "ls-remote").length;
  try {
    const first = await versionOverview({ io: { ...io, stateDir } });
    assert.equal(first.workflow.devCheckout, false);
    assert.equal(first.workflow.upgradeCommand, null);
    assert.equal(first.workflow.error, "network unreachable");
    const cache = JSON.parse(await fs.readFile(path.join(stateDir, "version-check.json"), "utf8"));
    assert.equal(cache.workflow.error, "network unreachable");
    assert.deepEqual(cache.workflow.tags.map(({ tag }) => tag), ["v1.3.0", "v1.4.0"]);

    const second = await versionOverview({ io: { ...io, stateDir } });
    assert.equal(second.workflow.devCheckout, false);
    assert.equal(second.workflow.upgradeCommand, null);
    assert.match(second.workflow.error, /network unreachable/);
    assert.equal(second.workflow.checkedAt, 1_000);
    assert.equal(fetchCalls(), 1);
    assert.equal(lsRemoteCalls(), 2);

    currentTime = 1_000 + 60 * 60 * 1000 + 1;
    const third = await versionOverview({ io: { ...io, stateDir } });
    assert.equal(third.workflow.upgradeCommand, null);
    assert.match(third.workflow.error, /network unreachable/);
    assert.equal(fetchCalls(), 2);
    assert.equal(lsRemoteCalls(), 3);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("versionOverview does not fetch when the workflow tag lookup failed", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-no-fetch-on-error-"));
  const io = makeVersionIo({
    gitResults: { describe: "v1.3.0" },
    lsRemoteError: "network unavailable",
    plugin: null,
  });
  try {
    const { workflow } = await versionOverview({ io: { ...io, stateDir } });
    assert.match(workflow.error, /network unavailable/);
    assert.equal(workflow.upgradeCommand, null);
    assert.equal(io.gitCalls.filter(({ args }) => args[0] === "fetch").length, 0);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("versionOverview detects a real dev checkout whose newest release was never fetched", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-real-dev-"));
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-real-"));
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const release = path.join(root, "release");
  git(["init", "--bare", remote]);
  git(["clone", remote, work]);
  git(["config", "user.email", "test@example.com"], work);
  git(["config", "user.name", "Test User"], work);
  await fs.writeFile(path.join(work, "file.txt"), "initial\n");
  git(["add", "."], work);
  git(["commit", "--message", "initial"], work);
  git(["tag", "v1.0.0"], work);
  git(["push", "origin", "HEAD", "--tags"], work);
  await fs.writeFile(path.join(work, "file.txt"), "local work\n");
  git(["add", "."], work);
  git(["commit", "--message", "local work"], work);

  git(["clone", remote, release]);
  git(["config", "user.email", "test@example.com"], release);
  git(["config", "user.name", "Test User"], release);
  await fs.writeFile(path.join(release, "file.txt"), "release\n");
  git(["add", "."], release);
  git(["commit", "--message", "release"], release);
  git(["tag", "v1.1.0"], release);
  git(["push", "origin", "HEAD", "--tags"], release);

  const realGit = async (args, options = {}) => {
    const run = spawnSync("git", args, { cwd: options.cwd, encoding: "utf8", env: gitEnvironment() });
    if (run.status !== 0) {
      const error = new Error(run.stderr || `git ${args.join(" ")} failed (exit ${run.status})`);
      error.exitCode = run.status;
      throw error;
    }
    return run.stdout;
  };
  const io = {
    git: realGit,
    orca: async () => ({ plugins: [] }),
    now: () => 1_000,
    stateDir,
    root: work,
  };
  try {
    const { workflow } = await versionOverview({ io });

    assert.equal(workflow.current, "v1.0.0-1-g" + git(["rev-parse", "--short", "HEAD"], work));
    assert.equal(workflow.latest, "v1.1.0");
    assert.equal(workflow.devCheckout, true);
    assert.equal(workflow.upgradeCommand, null);
    assert.equal(workflow.note, "开发检出，请手动 git 管理");
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionOverview caches successful remote tag checks for 24 hours", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-cache-"));
  let timestamp = 1_000;
  const io = makeVersionIo({
    gitResults: {
      describe: "v1.3.0",
      lsRemote: { default: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/tags/v1.3.0" },
      ancestors: new Set(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
      headAncestors: new Set(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
    },
    plugin: null,
  });
  try {
    const injected = { ...io, now: () => timestamp, stateDir };
    await versionOverview({ io: injected });
    const cached = JSON.parse(await fs.readFile(path.join(stateDir, "version-check.json"), "utf8"));
    assert.equal(cached.workflow.url, "https://example.invalid/workflow.git");
    assert.deepEqual(cached.workflow.tags, [{ tag: "v1.3.0", commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]);
    assert.equal(cached.workflow.checkedAt, 1_000);
    assert.equal(cached.workflow.error, null);
    assert.equal(cached.plugin.url, "https://github.com/allanpk716/flow-orca-plugin");
    assert.deepEqual(cached.plugin.tags, [{ tag: "v1.3.0", commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]);
    assert.equal(cached.plugin.checkedAt, 1_000);
    assert.equal(cached.plugin.error, null);

    timestamp = 1_000 + 23 * 60 * 60 * 1000;
    const remoteCalls = io.gitCalls.filter(({ args }) => args[0] === "ls-remote").length;
    await versionOverview({ io: injected });
    assert.equal(io.gitCalls.filter(({ args }) => args[0] === "ls-remote").length, remoteCalls);

    timestamp = 1_000 + 24 * 60 * 60 * 1000 + 1;
    await versionOverview({ io: injected });
    assert.equal(io.gitCalls.filter(({ args }) => args[0] === "ls-remote").length, remoteCalls + 2);

    await fs.rm(path.join(stateDir, "version-check.json"));
    await versionOverview({ io: injected });
    assert.equal(io.gitCalls.filter(({ args }) => args[0] === "ls-remote").length, remoteCalls + 4);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("versionOverview retries failed checks after one hour and honors refresh", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-failure-cache-"));
  let timestamp = 1_000;
  let failRemote = true;
  const base = makeVersionIo({
    gitResults: {
      describe: "v1.3.0",
      lsRemote: { default: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/tags/v1.3.0" },
      ancestors: new Set(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
      headAncestors: new Set(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
    },
    plugin: null,
  });
  const git = async (args, options = {}) => {
    if (args[0] === "ls-remote" && failRemote) throw new Error("network unavailable");
    return base.git(args, options);
  };
  const injected = { ...base, git, now: () => timestamp, stateDir };
  try {
    const failed = await versionOverview({ io: injected });
    assert.match(failed.workflow.error, /network unavailable/);
    assert.match(failed.plugin.error, /network unavailable/);
    const cache = JSON.parse(await fs.readFile(path.join(stateDir, "version-check.json"), "utf8"));
    assert.equal(cache.workflow.error, "network unavailable");
    assert.deepEqual(cache.workflow.tags, []);

    timestamp = 1_000 + 30 * 60 * 1000;
    const calls = base.gitCalls.filter(({ args }) => args[0] === "ls-remote").length;
    await versionOverview({ io: injected });
    assert.equal(base.gitCalls.filter(({ args }) => args[0] === "ls-remote").length, calls);

    timestamp = 1_000 + 60 * 60 * 1000 + 1;
    failRemote = false;
    const recovered = await versionOverview({ io: injected });
    assert.equal(recovered.workflow.error, null);
    const recoveredCalls = base.gitCalls.filter(({ args }) => args[0] === "ls-remote").length;
    assert.equal(recoveredCalls, calls + 2);

    await versionOverview({ refresh: true, io: injected });
    assert.equal(base.gitCalls.filter(({ args }) => args[0] === "ls-remote").length, recoveredCalls + 2);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("versionOverview sorts release tags, ignores prereleases, and limits newer to five", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-semver-"));
  const io = makeVersionIo({
    gitResults: {
      describe: "v1.0.0",
      lsRemote: {
        "https://example.invalid/workflow.git": [
          "1111111111111111111111111111111111111111\trefs/tags/v1.0.0",
          "2222222222222222222222222222222222222222\trefs/tags/v1.1.0",
          "3333333333333333333333333333333333333333\trefs/tags/v1.2.0",
          "4444444444444444444444444444444444444444\trefs/tags/v1.3.0",
          "5555555555555555555555555555555555555555\trefs/tags/v1.4.0",
          "6666666666666666666666666666666666666666\trefs/tags/v1.5.0",
          "7777777777777777777777777777777777777777\trefs/tags/v1.6.0",
          "8888888888888888888888888888888888888888\trefs/tags/v1.7.0-beta.1",
          "9999999999999999999999999999999999999999\trefs/tags/v2.0.0",
        ].join("\n"),
        "https://example.invalid/plugin.git": [
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/tags/v0.1.0",
          "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/tags/v0.2.0",
          "cccccccccccccccccccccccccccccccccccccccc\trefs/tags/v0.3.0",
          "dddddddddddddddddddddddddddddddddddddddd\trefs/tags/v0.4.0",
          "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\trefs/tags/v0.5.0",
          "ffffffffffffffffffffffffffffffffffffffff\trefs/tags/v0.6.0",
          "1010101010101010101010101010101010101010\trefs/tags/v0.7.0",
          "1212121212121212121212121212121212121212\trefs/tags/v0.8.0",
          "1313131313131313131313131313131313131313\trefs/tags/v0.9.0-rc.1",
        ].join("\n"),
      },
      ancestors: new Set(["1111111111111111111111111111111111111111"]),
      headAncestors: new Set(["1111111111111111111111111111111111111111"]),
    },
    plugin: { pluginKey: "allanpk716.flow", version: "0.1.0", source: { url: "https://example.invalid/plugin.git" } },
  });
  try {
    const overview = await versionOverview({ io: { ...io, stateDir } });
    assert.equal(overview.workflow.latest, "v2.0.0");
    assert.deepEqual(overview.workflow.newer, ["v2.0.0", "v1.6.0", "v1.5.0", "v1.4.0", "v1.3.0"]);
    assert.equal(overview.plugin.latest, "v0.8.0");
    assert.deepEqual(overview.plugin.newer, ["v0.8.0", "v0.7.0", "v0.6.0", "v0.5.0", "v0.4.0"]);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("versionOverview handles missing and Windows-side panel plugins", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-plugin-"));
  const gitResults = {
    describe: "v1.3.0",
    lsRemote: {
      "https://example.invalid/workflow.git": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/tags/v1.3.0",
      "https://example.invalid/plugin.git": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/tags/v0.5.0",
    },
    ancestors: new Set(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
    headAncestors: new Set(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
  };
  try {
    const missing = makeVersionIo({ gitResults, plugin: null });
    const missingOverview = await versionOverview({ io: { ...missing, stateDir } });
    assert.equal(missingOverview.plugin.installed, false);
    assert.equal(missingOverview.plugin.location, "local");
    assert.equal(missingOverview.plugin.current, null);
    assert.equal(missingOverview.plugin.upgradeCommand, "/flow plugin install");

    const windows = makeVersionIo({
      gitResults,
      plugin: { pluginKey: "allanpk716.flow", version: "0.4.0", source: { url: "https://example.invalid/plugin.git" } },
      platform: "linux",
      release: "5.15.153.1-microsoft-standard-WSL2",
    });
    const lines = [];
    const windowsOverview = await runVersionCommand([], {
      git: windows.git,
      orca: windows.orca,
      now: () => 2_000,
      stateDir,
      platform: "linux",
      release: "5.15.153.1-microsoft-standard-WSL2",
      print: (line) => lines.push(line),
    });
    assert.equal(windows.orcaCalls.length, 0);
    const text = lines.join("\n");
    assert.match(text, /面板插件在 Windows 侧，无法读取/);
    assert.doesNotMatch(text, /已安装：/);
    assert.doesNotMatch(text, /升级：/);
    assert.equal(windowsOverview.plugin.installed, false);
    assert.equal(windowsOverview.plugin.upgradeCommand, "/flow plugin install");
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("versionOverview explains why the local panel plugin cannot be read", async () => {
  const stateDir = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-plugin-read-"));
  const io = makeVersionIo({
    gitResults: {
      describe: "v1.3.0",
      lsRemote: {
        "https://example.invalid/workflow.git": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/tags/v1.3.0",
        "https://github.com/allanpk716/flow-orca-plugin": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/tags/v0.5.0",
      },
      ancestors: new Set(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
      headAncestors: new Set(["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
    },
    pluginListError: "orca is not running",
  });
  try {
    const lines = [];
    const overview = await runVersionCommand([], { ...io, stateDir, print: (line) => lines.push(line) });
    const text = lines.join("\n");

    assert.match(text, /面板插件：\n位置：本机\n当前：未知\n最新：v0\.5\.0\n较新：无\n说明：无法读取面板插件状态：orca is not running$/);
    assert.doesNotMatch(text, /已安装：/);
    assert.doesNotMatch(text, /升级：/);
    assert.equal(overview.plugin.installed, false);
    assert.equal(overview.plugin.current, null);
    assert.equal(overview.plugin.upgradeCommand, "/flow plugin install");
    assert.equal(overview.plugin.note, "无法读取面板插件状态：orca is not running");
    assert.equal(overview.plugin.error, null);
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

test("flowctl version --json outputs the version overview", async () => {
  const commands = await fakeVersionCommands();
  try {
    const run = runFlowctlWithCommands(["version", "--json"], commands);
    assert.equal(run.status, 0, run.stderr);
    const overview = JSON.parse(run.stdout);
    assert.equal(overview.workflow.current, "v1.3.0");
    assert.equal(overview.workflow.latest, "v1.4.0");
    assert.equal(overview.plugin.current, "v0.4.0");
    assert.equal(overview.plugin.latest, "v0.5.0");
  } finally {
    await fs.rm(commands.stateRoot, { recursive: true, force: true });
  }
});

test("versionLabel returns the tag and short sha at a tagged HEAD", async () => {
  const root = await repository();
  try {
    git(["tag", "v1.0.0"], root);
    const sha = git(["rev-parse", "--short", "HEAD"], root);

    assert.equal(await versionLabel(root), `orca-workflow v1.0.0 (${sha})`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionLabel returns describe text after a tag when HEAD has newer commits", async () => {
  const root = await repository();
  try {
    git(["tag", "v1.0.0"], root);
    await fs.writeFile(path.join(root, "file.txt"), "newer\n");
    git(["add", "."], root);
    git(["commit", "--message", "newer"], root);
    const sha = git(["rev-parse", "--short", "HEAD"], root);

    assert.equal(await versionLabel(root), `orca-workflow v1.0.0-1-g${sha} (${sha})`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionLabel marks an uncommitted workspace as dirty", async () => {
  const root = await repository();
  try {
    git(["tag", "v1.0.0"], root);
    await fs.writeFile(path.join(root, "file.txt"), "dirty\n");
    const sha = git(["rev-parse", "--short", "HEAD"], root);

    assert.equal(await versionLabel(root), `orca-workflow v1.0.0-dirty (${sha})`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionLabel falls back to the short sha when no tag exists", async () => {
  const root = await repository();
  try {
    const sha = git(["rev-parse", "--short", "HEAD"], root);

    assert.equal(await versionLabel(root), `orca-workflow ${sha} (${sha})`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionLabel returns unknown outside a git repository", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-"));
  try {
    assert.equal(await versionLabel(root), "orca-workflow unknown");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("versionLabel ignores inherited git hook environment variables", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-"));
  const gitDir = git(["rev-parse", "--absolute-git-dir"], process.cwd());
  const commonDir = git(["rev-parse", "--git-common-dir"], process.cwd());
  const previous = process.env.GIT_DIR;
  const previousCommon = process.env.GIT_COMMON_DIR;
  process.env.GIT_DIR = gitDir;
  process.env.GIT_COMMON_DIR = commonDir;
  try {
    assert.equal(await versionLabel(root), "orca-workflow unknown");
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previous;
    if (previousCommon === undefined) delete process.env.GIT_COMMON_DIR;
    else process.env.GIT_COMMON_DIR = previousCommon;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("flowctl version ignores inherited git hook environment variables", () => {
  return fakeVersionCommands().then((commands) => {
    const run = runFlowctlWithCommands(["version"], commands, flowctl, {
      GIT_DIR: "/not-a-repository",
      GIT_INDEX_FILE: "/not-a-repository/index",
    });
    assertVersionOverviewOutput(run);
    return fs.rm(commands.stateRoot, { recursive: true, force: true });
  });
});

test("flowctl version prints the overview and exits zero", async () => {
  const commands = await fakeVersionCommands();
  try {
    assertVersionOverviewOutput(runFlowctlWithCommands(["version"], commands));
  } finally {
    await fs.rm(commands.stateRoot, { recursive: true, force: true });
  }
});

test("flowctl version rejects extra arguments", () => {
  const run = runFlowctl(["version", "ignored"]);
  assert.equal(run.status, 1);
  assert.equal(run.stderr, "flowctl: usage: flowctl version [--json] [--refresh]\n");
});

test("flowctl version uses the real repository behind a skill symlink", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-version-"));
  const commands = await fakeVersionCommands();
  try {
    const link = path.join(root, "flow");
    await fs.symlink(path.dirname(flowctl), link, "dir");
    const linked = runFlowctlWithCommands(["version"], commands, path.join(link, "flowctl.mjs"));
    const real = runFlowctlWithCommands(["version"], commands);

    assertVersionOverviewOutput(linked);
    assertVersionOverviewOutput(real);
    assert.equal(linked.stdout, real.stdout);
  } finally {
    await fs.rm(commands.stateRoot, { recursive: true, force: true });
    await fs.rm(root, { recursive: true, force: true });
  }
});
