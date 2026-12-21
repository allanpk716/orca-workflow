import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { hasGithubRemote, readTrackerSetting, trackerMenu } from "../skills/flow/tracker.mjs";

const flowctl = path.resolve("skills/flow/flowctl.mjs");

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
  const runGit = (args) => new Promise((resolve) => {
    const child = spawn("git", args, { cwd: root });
    child.on("close", (code) => resolve(code));
  });
  await runGit(["init", "--initial-branch=main"]);
  if (origin !== null) await runGit(["remote", "add", "origin", origin]);
  return root;
}

test("readTrackerSetting 解析来源并拒绝未知值", async () => {
  const local = gitRecorder("local local\n");
  assert.deepEqual(await readTrackerSetting({ cwd: "/repo", git: local.git }), { kind: "local", scope: "local" });
  assert.deepEqual(local.calls, [{ args: ["config", "--show-scope", "--get", "flow.tracker"], options: { cwd: "/repo" } }]);

  const global = gitRecorder("global github\n");
  assert.deepEqual(await readTrackerSetting({ cwd: "/repo", git: global.git }), { kind: "github", scope: "global" });
  for (const output of ["", "local sqlite\n", "global gitlab\n", "github\n"]) {
    const invalid = gitRecorder(output);
    assert.equal(await readTrackerSetting({ cwd: "/repo", git: invalid.git }), null);
  }
});

test("trackerMenu 按远程推荐并保留共享文案", () => {
  assert.deepEqual(trackerMenu({ kind: "github", scope: "global" }, { recommendGithub: true }), {
    title: "当前 Tracker：github（全局）",
    items: [
      { number: 1, text: "本仓库用本地模式", command: "/flow tracker local", recommended: false },
      { number: 2, text: "本仓库用 GitHub", command: "/flow tracker github", recommended: true },
      { number: 3, text: "所有仓库默认用本地模式", command: "/flow tracker local --global", recommended: false },
      { number: 4, text: "所有仓库默认用 GitHub", command: "/flow tracker github --global", recommended: true },
    ],
  });

  const local = trackerMenu(null, { recommendGithub: false });
  assert.equal(local.title, "当前 Tracker：未设置");
  assert.deepEqual(local.items.map((item) => item.recommended), [true, false, true, false]);
  assert.deepEqual(local.items.map((item) => item.command), [
    "/flow tracker local", "/flow tracker github", "/flow tracker local --global", "/flow tracker github --global",
  ]);
});

test("hasGithubRemote 只认 github.com 主机", async () => {
  for (const [origin, expected] of [
    ["https://github.com/example/repo.git", true],
    ["git@github.com:example/repo.git", true],
    ["https://api.github.com/example", false],
    ["https://github.com.evil.test/repo.git", false],
    ["https://example.test/github.com", false],
  ]) {
    const { git } = gitRecorder(`${origin}\n`);
    assert.equal(await hasGithubRemote({ cwd: "/repo", git }), expected);
  }
});

test("tracker 子命令写全局或本仓库配置并显示来源", async () => {
  const root = await repository("https://github.com/example/repo.git");
  const globalConfig = path.join(root, "git-config");
  const env = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" };
  try {
    const human = await run(["tracker"], env, root);
    assert.equal(human.code, 0);
    assert.deepEqual(human.stdout.split("\n").filter(Boolean), [
      "当前 Tracker：未设置",
      "1. 本仓库用本地模式 → /flow tracker local",
      "2. 本仓库用 GitHub（推荐） → /flow tracker github",
      "3. 所有仓库默认用本地模式 → /flow tracker local --global",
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
    assert.equal(setGlobal.stdout, "Tracker：github（全局）\n");
    assert.equal(await fs.readFile(globalConfig, "utf8"), "[flow]\n\ttracker = github\n");

    await run(["tracker", "set", "local"], env, root);
    const changed = await run(["tracker", "--json"], env, root);
    assert.deepEqual(JSON.parse(changed.stdout).setting, { kind: "local", scope: "local" });
    assert.match(changed.stdout, /"title":\s*"当前 Tracker：local（本仓库）"/);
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
      assert.match(result.stdout, /^本仓库还没选 Tracker（GitHub 还是本地模式），请先选：$/m);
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
      assert.match(output, /本仓库还没选 Tracker（GitHub 还是本地模式），请先选：/);
      assert.match(output, /^4\. 所有仓库默认用 GitHub → \/flow tracker github --global$/m);
      assert.doesNotMatch(output, /unexpected (gh|orca) call/);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
