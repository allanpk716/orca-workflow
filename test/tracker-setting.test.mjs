import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  createTracker,
  normalizeTrackerKind,
  readTrackerSetting,
  trackerMenu,
} from "../skills/flow/tracker.mjs";
import { runTrackerCommand } from "../skills/flow/flowctl.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";

const flowctl = path.resolve("skills/flow/flowctl.mjs");
const testState = await trackedMkdtemp(path.join(os.tmpdir(), "tracker-setting-state-"));
process.env.XDG_STATE_HOME = testState;
let fakeGithubRepoSequence = 0;

function gitRecorder(output = "") {
  const calls = [];
  return {
    calls,
    git: async (args, options = {}) => {
      calls.push({ args, options });
      return output;
    },
  };
}

function run(args, env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [flowctl, ...args], { cwd, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function repository(origin = null) {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-tracker-cli-"));
  await fs.mkdir(path.join(root, "bin"), { recursive: true });
  await runGit(root, ["init", "--initial-branch=main"]);
  if (origin !== null) await runGit(root, ["remote", "add", "origin", origin]);
  return root;
}

async function githubCliStub(root, issues = []) {
  const bin = path.join(root, "bin");
  const helper = JSON.stringify(pathToFileURL(path.resolve("test/helpers/fake-github.mjs")).href);
  const name = `repo${++fakeGithubRepoSequence}`;
  const preload = path.join(bin, "github-fetch.mjs");
  await fs.writeFile(
    preload,
    `import { fakeGithub } from ${helper};\n` +
      `const github = fakeGithub({ owner: "example", name: ${JSON.stringify(name)}, issues: ${JSON.stringify(issues)} });\n` +
      `github.state.defaultRepo = ${JSON.stringify(`example/${name}`)};\n` +
      "globalThis.fetch = github.fetch;\n",
    "utf8",
  );
  await fs.writeFile(
    path.join(bin, "gh"),
    `#!/bin/sh\ncase "$1" in auth) echo ghp_fake_token;; repo) echo example/${name};; *) exit 1;; esac\n`,
    "utf8",
  );
  await fs.chmod(path.join(bin, "gh"), 0o755);
  return {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
  };
}

function runGit(cwd, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr))));
  });
}

function isolatedGit(root) {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: path.join(root, "empty-git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (args, options = {}) => runGit(options.cwd ?? root, args, env);
  return { env, git };
}

function fakeGh({ issues = [], error = null } = {}) {
  const calls = [];
  const owner = "example";
  const name = `repo${++fakeGithubRepoSequence}`;
  const normalizedIssues = issues.map((issue) => ({
    ...issue,
    labels: (issue.labels ?? []).map((label) => label?.name ?? label),
  }));
  const github = fakeGithub({ owner, name, issues: normalizedIssues });
  github.state.defaultRepo = `${owner}/${name}`;
  if (error !== null) github.state.networkError = error;
  const gh = async (args, options = {}) => {
    calls.push(args);
    return github.gh(args, options);
  };
  gh.fetch = github.fetch;
  return { calls, gh, github };
}

function fakeSsh({ hostname = "example.test", error = null } = {}) {
  const calls = [];
  const ssh = async (args) => {
    calls.push(args);
    if (error !== null) throw error;
    return `user git\nhostname ${hostname}\nport 22\n`;
  };
  return { calls, ssh };
}

async function captureTrackerOutput(args, options) {
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await runTrackerCommand(args, options);
  } finally {
    console.log = originalLog;
  }
  return lines;
}

test("tracker 显示和 JSON 对 local 与 files 配置都归一成 files", async () => {
  const root = await repository();
  const env = { GIT_CONFIG_GLOBAL: path.join(root, "empty-git-config"), GIT_CONFIG_NOSYSTEM: "1" };
  try {
    for (const kind of ["local", "files"]) {
      await runGit(root, ["config", "flow.tracker", kind]);
      const human = await run(["tracker"], env, root);
      assert.equal(human.code, 0);
      assert.equal(human.stdout.split("\n")[0], "当前 Tracker：文件 Tracker（本仓库）");
      const json = JSON.parse((await run(["tracker", "--json"], env, root)).stdout);
      assert.deepEqual(json.setting, { kind: "files", scope: "local" });
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("readTrackerSetting 解析来源、归一别名并拒绝未知值", async () => {
  const local = gitRecorder("local local\n");
  assert.deepEqual(await readTrackerSetting({ cwd: "/repo", git: local.git }), { kind: "files", scope: "local" });
  assert.deepEqual(local.calls, [{ args: ["config", "--show-scope", "--get", "flow.tracker"], options: { cwd: "/repo" } }]);

  const global = gitRecorder("global github\n");
  assert.deepEqual(await readTrackerSetting({ cwd: "/repo", git: global.git }), { kind: "github", scope: "global" });
  for (const output of ["", "local sqlite\n", "global gitlab\n", "github\n"]) {
    const invalid = gitRecorder(output);
    assert.equal(await readTrackerSetting({ cwd: "/repo", git: invalid.git }), null);
  }
});

test("normalizeTrackerKind 只认 github、files 和 local 别名", () => {
  assert.equal(normalizeTrackerKind("github"), "github");
  assert.equal(normalizeTrackerKind("files"), "files");
  assert.equal(normalizeTrackerKind("local"), "files");
  assert.equal(normalizeTrackerKind("gitlab"), null);
  assert.equal(normalizeTrackerKind(""), null);
  assert.equal(normalizeTrackerKind(null), null);
});

test("trackerMenu 一律推荐文件 Tracker 并保留共享文案", () => {
  assert.deepEqual(trackerMenu({ kind: "github", scope: "global" }), {
    title: "当前 Tracker：GitHub（全局）",
    items: [
      { number: 1, text: "本仓库用文件 Tracker（不用 GitHub）", command: "/flow tracker files", recommended: true },
      { number: 2, text: "本仓库用 GitHub", command: "/flow tracker github", recommended: false },
      {
        number: 3,
        text: "所有仓库默认用文件 Tracker（不用 GitHub）",
        command: "/flow tracker files --global",
        recommended: true,
      },
      { number: 4, text: "所有仓库默认用 GitHub", command: "/flow tracker github --global", recommended: false },
    ],
  });

  const local = trackerMenu(null);
  assert.equal(local.title, "当前 Tracker：未设置");
  assert.deepEqual(local.items.map((item) => item.recommended), [true, false, true, false]);
  assert.deepEqual(local.items.map((item) => item.command), [
    "/flow tracker files", "/flow tracker github", "/flow tracker files --global", "/flow tracker github --global",
  ]);
});

test("tracker 子命令写全局或本仓库配置并显示来源", async () => {
  const root = await repository("https://github.com/example/repo.git");
  const globalConfig = path.join(root, "git-config");
  const env = {
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    ...(await githubCliStub(root)),
  };
  try {
    const human = await run(["tracker"], env, root);
    assert.equal(human.code, 0);
    assert.deepEqual(human.stdout.split("\n").filter(Boolean), [
      "当前 Tracker：未设置",
      "1. 本仓库用文件 Tracker（不用 GitHub） → /flow tracker files",
      "2. 本仓库用 GitHub（推荐） → /flow tracker github",
      "3. 所有仓库默认用文件 Tracker（不用 GitHub） → /flow tracker files --global",
      "4. 所有仓库默认用 GitHub（推荐） → /flow tracker github --global",
    ]);

    const json = JSON.parse((await run(["tracker", "--json"], env, root)).stdout);
    assert.equal(json.setting, null);
    assert.equal(json.recommendGithub, true);
    assert.deepEqual(json.menu.items.at(-1), {
      number: 4, text: "所有仓库默认用 GitHub", command: "/flow tracker github --global", recommended: true,
    });

    const setGlobal = await run(["tracker", "set", "github", "--global"], env, root);
    assert.equal(setGlobal.code, 0);
    assert.equal(
      setGlobal.stdout,
      "Tracker：GitHub（全局）\n提醒：其他依赖全局默认、还有开着的 Flow 的仓库，先在那些仓库里单独设定 Tracker\n",
    );
    assert.equal(await fs.readFile(globalConfig, "utf8"), "[flow]\n\ttracker = github\n");

    const setGlobalAlias = await run(["tracker", "set", "local", "--global"], env, root);
    assert.equal(setGlobalAlias.code, 0);
    assert.equal(
      setGlobalAlias.stdout,
      "Tracker：文件 Tracker（全局）\n提醒：其他依赖全局默认、还有开着的 Flow 的仓库，先在那些仓库里单独设定 Tracker\n",
    );
    assert.equal(await fs.readFile(globalConfig, "utf8"), "[flow]\n\ttracker = files\n");

    const setAlias = await run(["tracker", "set", "local"], env, root);
    assert.equal(setAlias.code, 0);
    assert.equal(setAlias.stdout, "Tracker：文件 Tracker（本仓库）\n");
    assert.match(await fs.readFile(path.join(root, ".git", "config"), "utf8"), /tracker = files/);
    const changed = await run(["tracker", "--json"], env, root);
    assert.deepEqual(JSON.parse(changed.stdout).setting, { kind: "files", scope: "local" });
    assert.match(changed.stdout, /"title":\s*"当前 Tracker：文件 Tracker（本仓库）"/);

    const setCanonical = await run(["tracker", "set", "files"], env, root);
    assert.equal(setCanonical.code, 0);
    assert.equal(setCanonical.stdout, "Tracker：文件 Tracker（本仓库）\n");

    const unknown = await run(["tracker", "set", "sqlite"], env, root);
    assert.equal(unknown.code, 1);
    assert.equal(unknown.stderr, "flowctl: usage: tracker [--json] | tracker set <github|files> [--global]\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 拒绝切换还有开着的 Flow 的 GitHub Tracker 且不写配置", async () => {
  const root = await repository("https://github.com/example/repo.git");
  const { env, git } = isolatedGit(root);
  const openFlow = {
    number: 7,
    title: "Fix login",
    url: "https://example.test/issues/7",
    state: "OPEN",
    labels: [{ name: "flow:fix" }],
    parent: null,
  };
  try {
    await runGit(root, ["config", "flow.tracker", "github"], env);
    const gh = fakeGh({ issues: [openFlow] });
    const message = [
      "不能切换 Tracker：GitHub 里还有开着的 Flow，先把它们做完或关闭：",
      "#7 Fix login",
    ].join("\n");
    await assert.rejects(
      () => runTrackerCommand(["set", "files"], { cwd: root, git, gh: gh.gh }),
      { message },
    );
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "github\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 切换护栏按 Flow label 查询 GitHub 开着的 Flow", async () => {
  const root = await repository("https://github.com/example/repo.git");
  const { env, git } = isolatedGit(root);
  const featureFlow = {
    number: 4,
    title: "Add import",
    url: "https://example.test/issues/4",
    state: "OPEN",
    labels: [{ name: "flow:feature" }],
    parent: null,
  };
  const fixFlow = {
    number: 7,
    title: "Fix login",
    url: "https://example.test/issues/7",
    state: "OPEN",
    labels: [{ name: "flow:fix" }],
    parent: null,
  };
  const { gh, github } = fakeGh({ issues: [featureFlow, fixFlow] });
  try {
    await runGit(root, ["config", "flow.tracker", "github"], env);
    await assert.rejects(
      () => runTrackerCommand(["set", "files"], { cwd: root, git, gh }),
      {
        message: [
          "不能切换 Tracker：GitHub 里还有开着的 Flow，先把它们做完或关闭：",
          "#4 Add import",
          "#7 Fix login",
        ].join("\n"),
      },
    );
    assert.equal(
      github.requests.some((request) => request.kind === "graphql" && request.query.includes("states:OPEN")),
      true,
    );
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "github\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 有开着的 Flow 时经 CLI 非零退出", async () => {
  const root = await repository("https://github.com/example/repo.git");
  const { env } = isolatedGit(root);
  const bin = path.join(root, "bin");
  try {
    await runGit(root, ["config", "flow.tracker", "github"], env);
    const stub = await githubCliStub(root, [{
      number: 7,
      title: "Fix login",
      labels: ["flow:fix"],
    }]);
    const result = await run(
      ["tracker", "set", "files"],
      { ...env, ...stub },
      root,
    );
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      "flowctl: 不能切换 Tracker：GitHub 里还有开着的 Flow，先把它们做完或关闭：\n#7 Fix login\n",
    );
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "github\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 没有开着的 Flow 时放行", async () => {
  const root = await repository("https://github.com/example/repo.git");
  const { env, git } = isolatedGit(root);
  try {
    await runGit(root, ["config", "flow.tracker", "github"], env);
    const gh = fakeGh({ issues: [] });
    const lines = await captureTrackerOutput(
      ["set", "files"],
      { cwd: root, git, gh: gh.gh },
    );
    assert.deepEqual(lines, ["Tracker：文件 Tracker（本仓库）"]);
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "files\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 查不了旧 Tracker 时拒绝", async () => {
  const root = await repository("https://github.com/example/repo.git");
  const { env, git } = isolatedGit(root);
  try {
    await runGit(root, ["config", "flow.tracker", "github"], env);
    const gh = fakeGh({ error: new Error("gh is down") });
    await assert.rejects(
      () => runTrackerCommand(["set", "files"], { cwd: root, git, gh: gh.gh }),
      {
        message:
          "不能切换 Tracker：查不了 GitHub 里的 Flow（GitHub 请求失败：gh is down），恢复访问后再切换",
      },
    );
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "github\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 在 gh 认不出 GitHub 仓库时放行", async () => {
  for (const origin of [null, "https://gitlab.example/example/repo.git"]) {
    const root = await repository(origin);
    const { env, git } = isolatedGit(root);
    const globalConfig = path.join(root, "empty-git-config");
    try {
      await fs.writeFile(globalConfig, "", "utf8");
      await runGit(root, ["config", "--global", "flow.tracker", "github"], env);
      const message = origin === null
        ? "no git remotes found"
        : "none of the git remotes configured for this repository point to a known GitHub host. " +
          "To tell gh about a new GitHub host, please use `gh auth login`";
      const gh = fakeGh({ error: new Error(message) });
      const lines = await captureTrackerOutput(
        ["set", "files"],
        { cwd: root, git, gh: gh.gh },
      );
      assert.deepEqual(lines, ["Tracker：文件 Tracker（本仓库）"]);
      assert.deepEqual(gh.calls[0], ["repo", "set-default", "--view"]);
      assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "files\n");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("tracker set --global 在 gh 认不出 GitHub 仓库时放行", async () => {
  const root = await repository();
  const { env, git } = isolatedGit(root);
  const globalConfig = path.join(root, "empty-git-config");
  try {
    await fs.writeFile(globalConfig, "", "utf8");
    await runGit(root, ["config", "--global", "flow.tracker", "github"], env);
    const gh = fakeGh({ error: new Error("no git remotes found") });
    const lines = await captureTrackerOutput(
      ["set", "files", "--global"],
      { cwd: root, git, gh: gh.gh },
    );
    assert.deepEqual(lines, [
      "Tracker：文件 Tracker（全局）",
      "提醒：其他依赖全局默认、还有开着的 Flow 的仓库，先在那些仓库里单独设定 Tracker",
    ]);
    assert.equal(gh.calls.length, 2);
    assert.equal(await fs.readFile(globalConfig, "utf8"), "[flow]\n\ttracker = files\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 在指向 github.com 的 ssh 远端仓库仍检查", async () => {
  const root = await repository("git@github.com:example/repo.git");
  const { env, git } = isolatedGit(root);
  try {
    await runGit(root, ["config", "flow.tracker", "github"], env);
    const gh = fakeGh({ error: new Error("gh is down") });
    await assert.rejects(
      () => runTrackerCommand(["set", "files"], { cwd: root, git, gh: gh.gh }),
      {
        message:
          "不能切换 Tracker：查不了 GitHub 里的 Flow（GitHub 请求失败：gh is down），恢复访问后再切换",
      },
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 在 SSH 主机别名远端仍拒绝", async () => {
  const root = await repository("git@github-alias:example/repo.git");
  const { env, git } = isolatedGit(root);
  const openFlow = {
    number: 7,
    title: "Fix login",
    url: "https://example.test/issues/7",
    state: "OPEN",
    labels: [{ name: "flow:feature" }],
    parent: null,
  };
  try {
    await runGit(root, ["config", "flow.tracker", "github"], env);
    const gh = fakeGh({ issues: [openFlow] });
    const ssh = fakeSsh({ hostname: "github.com" });
    await assert.rejects(
      () => runTrackerCommand(["set", "files"], { cwd: root, git, gh: gh.gh, ssh: ssh.ssh }),
      {
        message: "不能切换 Tracker：查不了 GitHub 里的 Flow（暂只支持 github.com（当前 host：github-alias）），恢复访问后再切换",
      },
    );
    assert.deepEqual(ssh.calls, [["-G", "github-alias"]]);
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "github\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 在 gh 不可用且没有 GitHub 远端时放行", async () => {
  const cases = [
    {
      origin: null,
      ghError: "To get started with GitHub CLI, please run: gh auth login",
    },
    {
      origin: "https://gitlab.com/allanpk716/orca-workflow.git",
      ghError:
        "gh issue list --state open --label flow:feature --json number,title,labels,url,state,parent failed: spawn gh ENOENT",
    },
    {
      origin: "git@gitlab-alias:allanpk716/orca-workflow.git",
      ghError:
        "gh issue list --state open --label flow:feature --json number,title,labels,url,state,parent failed: spawn gh ENOENT",
      sshHostname: "gitlab.com",
    },
  ];
  for (const { origin, ghError, sshHostname = "example.test" } of cases) {
    const root = await repository(origin);
    const { env, git } = isolatedGit(root);
    const globalConfig = path.join(root, "empty-git-config");
    try {
      await fs.writeFile(globalConfig, "", "utf8");
      await runGit(root, ["config", "--global", "flow.tracker", "github"], env);
      const gh = fakeGh({ error: new Error(ghError) });
      const ssh = fakeSsh({ hostname: sshHostname });
      const lines = await captureTrackerOutput(
        ["set", "files"],
        { cwd: root, git, gh: gh.gh, ssh: ssh.ssh },
      );
      assert.deepEqual(lines, ["Tracker：文件 Tracker（本仓库）"]);
      assert.deepEqual(gh.calls[0], ["repo", "set-default", "--view"]);
      assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "files\n");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("tracker set 在 gh 未登录且有 GitHub 远端时仍拒绝", async () => {
  const root = await repository("https://github.com/example/repo.git");
  const { env, git } = isolatedGit(root);
  try {
    await runGit(root, ["config", "flow.tracker", "github"], env);
    const gh = fakeGh({ error: new Error("To get started with GitHub CLI, please run: gh auth login") });
    const ssh = fakeSsh({ hostname: "github.com" });
    await assert.rejects(
      () => runTrackerCommand(["set", "files"], { cwd: root, git, gh: gh.gh, ssh: ssh.ssh }),
      {
        message:
          "不能切换 Tracker：查不了 GitHub 里的 Flow（GitHub 请求失败：To get started with GitHub CLI, please run: gh auth login），恢复访问后再切换",
      },
    );
    assert.deepEqual(ssh.calls, []);
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "github\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 在 gh 不可用且 SSH 别名指向 GitHub 时仍拒绝", async () => {
  const root = await repository("git@github-alias:example/repo.git");
  const { env, git } = isolatedGit(root);
  try {
    await runGit(root, ["config", "flow.tracker", "github"], env);
    const gh = fakeGh({ error: new Error("To get started with GitHub CLI, please run: gh auth login") });
    const ssh = fakeSsh({ hostname: "github.com" });
    await assert.rejects(
      () => runTrackerCommand(["set", "files"], { cwd: root, git, gh: gh.gh, ssh: ssh.ssh }),
      {
        message:
          "不能切换 Tracker：查不了 GitHub 里的 Flow（暂只支持 github.com（当前 host：github-alias）），恢复访问后再切换",
      },
    );
    assert.deepEqual(ssh.calls, [["-G", "github-alias"]]);
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "github\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 在无法解析 SSH 远端主机时仍拒绝", async () => {
  const root = await repository("git@github-alias:example/repo.git");
  const { env, git } = isolatedGit(root);
  try {
    await runGit(root, ["config", "flow.tracker", "github"], env);
    const gh = fakeGh({ error: new Error("To get started with GitHub CLI, please run: gh auth login") });
    const ssh = fakeSsh({ error: new Error("spawn ssh ENOENT") });
    await assert.rejects(
      () => runTrackerCommand(["set", "files"], { cwd: root, git, gh: gh.gh, ssh: ssh.ssh }),
      {
        message:
          "不能切换 Tracker：查不了 GitHub 里的 Flow（暂只支持 github.com（当前 host：github-alias）），恢复访问后再切换",
      },
    );
    assert.deepEqual(ssh.calls, [["-G", "github-alias"]]);
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "github\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 在 gh 不可用且 GitHub 子域名远端时仍拒绝", async () => {
  const ghError =
    "gh issue list --state open --label flow:feature --json number,title,labels,url,state,parent failed: spawn gh ENOENT";
  const cases = [
    {
      origin: "ssh://git@ssh.github.com:443/example/repo.git",
      expectedMessage: `GitHub 请求失败：${ghError}`,
      sshCalls: [],
    },
    {
      origin: "https://www.github.com/example/repo.git",
      expectedMessage: "暂只支持 github.com（当前 host：www.github.com）",
      sshCalls: [],
    },
    {
      origin: "git@github-443:example/repo.git",
      expectedMessage: "暂只支持 github.com（当前 host：github-443）",
      sshHostname: "ssh.github.com",
      sshCalls: [["-G", "github-443"]],
    },
  ];
  for (const { origin, expectedMessage, sshHostname = "example.test", sshCalls } of cases) {
    const root = await repository(origin);
    const { env, git } = isolatedGit(root);
    try {
      await runGit(root, ["config", "flow.tracker", "github"], env);
      const gh = fakeGh({ error: new Error(ghError) });
      const ssh = fakeSsh({ hostname: sshHostname });
      await assert.rejects(
        () => runTrackerCommand(["set", "files"], { cwd: root, git, gh: gh.gh, ssh: ssh.ssh }),
        {
          message: `不能切换 Tracker：查不了 GitHub 里的 Flow（${expectedMessage}），恢复访问后再切换`,
        },
      );
      assert.deepEqual(ssh.calls, sshCalls);
      assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "github\n");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("tracker set 从文件 Tracker 切到 GitHub 前同样检查开着的 Flow", async () => {
  const root = await repository();
  const { env, git } = isolatedGit(root);
  try {
    await runGit(root, ["config", "flow.tracker", "files"], env);
    const tracker = createTracker("files", { cwd: root, git });
    await tracker.createIssue({ title: "Add export", labels: ["flow:feature"] });
    const gh = fakeGh();
    await assert.rejects(
      () => runTrackerCommand(["set", "github"], { cwd: root, git, gh: gh.gh }),
      {
        message: [
          "不能切换 Tracker：文件 Tracker 里还有开着的 Flow，先把它们做完或关闭：",
          "#1 Add export",
        ].join("\n"),
      },
    );
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "files\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set 重设同种 Tracker 时不检查旧 Tracker", async () => {
  const root = await repository();
  const { env, git } = isolatedGit(root);
  try {
    await runGit(root, ["config", "flow.tracker", "local"], env);
    const gh = fakeGh({ error: new Error("must not query") });
    const lines = await captureTrackerOutput(
      ["set", "files"],
      { cwd: root, git, gh: gh.gh },
    );
    assert.deepEqual(lines, ["Tracker：文件 Tracker（本仓库）"]);
    assert.deepEqual(gh.calls, []);
    assert.equal(await runGit(root, ["config", "--get", "flow.tracker"], env), "files\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set --global 只在当前仓库使用全局设置时检查", async () => {
  const root = await repository("https://github.com/example/repo.git");
  const { env, git } = isolatedGit(root);
  const globalConfig = path.join(root, "empty-git-config");
  try {
    await runGit(root, ["config", "flow.tracker", "files"], env);
    await runGit(root, ["config", "--global", "flow.tracker", "github"], env);
    const gh = fakeGh({ error: new Error("must not query") });
    const lines = await captureTrackerOutput(
      ["set", "github", "--global"],
      { cwd: root, git, gh: gh.gh },
    );
    assert.deepEqual(lines, [
      "Tracker：GitHub（全局）",
      "提醒：其他依赖全局默认、还有开着的 Flow 的仓库，先在那些仓库里单独设定 Tracker",
    ]);
    assert.deepEqual(gh.calls, []);
    assert.equal(await fs.readFile(globalConfig, "utf8"), "[flow]\n\ttracker = github\n");

    await runGit(root, ["config", "--unset", "flow.tracker"], env);
    const blocker = fakeGh({
      issues: [{
        number: 8,
        title: "Add import",
        url: "https://example.test/issues/8",
        state: "OPEN",
        labels: [{ name: "flow:feature" }],
        parent: null,
      }],
    });
    await assert.rejects(
      () => runTrackerCommand(["set", "files", "--global"], { cwd: root, git, gh: blocker.gh }),
      {
        message: [
          "不能切换 Tracker：GitHub 里还有开着的 Flow，先把它们做完或关闭：",
          "#8 Add import",
        ].join("\n"),
      },
    );
    assert.equal(await fs.readFile(globalConfig, "utf8"), "[flow]\n\ttracker = github\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tracker set --global 在仓库外不检查当前全局设置", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-tracker-outside-"));
  const { env, git } = isolatedGit(root);
  const globalConfig = path.join(root, "empty-git-config");
  try {
    await fs.writeFile(globalConfig, "", "utf8");
    await runGit(root, ["config", "--global", "flow.tracker", "github"], env);
    const gh = fakeGh({ error: new Error("must not query") });
    const lines = await captureTrackerOutput(
      ["set", "files", "--global"],
      { cwd: root, git, gh: gh.gh },
    );
    assert.deepEqual(lines, [
      "Tracker：文件 Tracker（全局）",
      "提醒：其他依赖全局默认、还有开着的 Flow 的仓库，先在那些仓库里单独设定 Tracker",
    ]);
    assert.deepEqual(gh.calls, []);
    assert.equal(await fs.readFile(globalConfig, "utf8"), "[flow]\n\ttracker = files\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("start 和 resume 在未选 Tracker 时经 CLI 拒绝且不调用外部工具", async () => {
  const root = await repository();
  const bin = path.join(root, "bin");
  for (const name of ["gh", "orca"]) {
    await fs.writeFile(path.join(bin, name), "#!/bin/sh\necho \"unexpected ${0} call\" >&2\nexit 99\n");
    await fs.chmod(path.join(bin, name), 0o755);
  }
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: path.join(root, "empty-git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  try {
    for (const args of [["start", "feature", "加一个开关"], ["resume", "7"]]) {
      const result = await run(args, env, root);
      assert.equal(result.code, 1);
      assert.equal(result.stderr, "");
      assert.match(result.stdout, /^本仓库还没选 Tracker（GitHub 还是文件 Tracker），请先选：$/m);
      assert.match(result.stdout, /^4\. 所有仓库默认用 GitHub → \/flow tracker github --global$/m);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("issue 和 merge 在未选 Tracker 时拒绝而不是悄悄回落 GitHub", async () => {
  const root = await repository();
  const bin = path.join(root, "bin");
  for (const name of ["gh", "orca"]) {
    await fs.writeFile(path.join(bin, name), "#!/bin/sh\necho \"unexpected ${0} call\" >&2\nexit 99\n");
    await fs.chmod(path.join(bin, name), 0o755);
  }
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: path.join(root, "empty-git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  try {
    for (const args of [["issue", "list"], ["merge", "7"], ["next", "7"], ["stop"], ["preflight"]]) {
      const result = await run(args, env, root);
      const output = `${result.stdout}${result.stderr}`;

      assert.equal(result.code, 1, JSON.stringify(result));
      assert.match(output, /本仓库还没选 Tracker（GitHub 还是文件 Tracker），请先选：/);
      assert.match(output, /^4\. 所有仓库默认用 GitHub → \/flow tracker github --global$/m);
      assert.doesNotMatch(output, /unexpected (gh|orca) call/);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
