import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  parseVersionTag,
  judgeNodeVersion,
  judgePlatform,
  isWsl,
  judgeWslCommandPaths,
  judgeHomeEnv,
  judgeFlowSkill,
  judgeRoutes,
  judgeRouteModels,
  judgeCredentialHelper,
  judgeTracker,
  judgeUpstream,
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
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(config, { recursive: true });
  await fs.writeFile(path.join(bin, "gh"), '#!/bin/sh\ncase "$*" in "auth status") ;; *) exit 2 ;; esac\n');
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
    git: "/mnt/c/Program Files/Git/cmd/git",
  };
  const warnings = judgeWslCommandPaths("linux", "5.15.167.4-microsoft-standard-WSL2", paths);

  assert.deepEqual(warnings.map((result) => result.id), ["wsl-path-codex", "wsl-path-git"]);
  assert.equal(warnings[0].status, "warn");
  assert.match(warnings[0].summary, /codex 解析到 Windows 版 \/mnt\/c\//);
  assert.match(warnings[0].fix, /appendWindowsPath=false/);
  assert.deepEqual(judgeWslCommandPaths("darwin", "24.1.0", paths), []);
  assert.deepEqual(
    judgeWslCommandPaths("linux", "5.15.167.4-microsoft-standard-WSL2", { codex: "/usr/bin/codex" }),
    [],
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
    routes: { routes: { design: { agent: "codex", model: "glm-5.4" }, implement: { agent: "codex", model: "glm-5.3-flash" } } },
  });
  assert.equal(good.status, "ok");
  assert.match(good.summary, /design=codex\/glm-5.4/);
  const empty = judgeRoutes({ routes: { routes: {} } });
  assert.equal(empty.status, "ok");
  assert.equal(empty.summary, "");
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

test("judgeCredentialHelper mirrors preflight for https origins only", () => {
  assert.equal(judgeCredentialHelper({ origin: "git@github.com:o/r.git", helper: "" }), null);
  assert.equal(judgeCredentialHelper({ origin: "", helper: "" }), null);
  assert.equal(judgeCredentialHelper({ origin: "https://user:pass@github.com/o/r", helper: "" }), null);
  const noHelper = judgeCredentialHelper({ origin: "https://github.com/o/r.git", helper: "" });
  assert.equal(noHelper.status, "warn");
  assert.match(noHelper.fix, /gh auth setup-git/);
  assert.equal(judgeCredentialHelper({ origin: "https://github.com/o/r.git", helper: "gh  \n" }).status, "ok");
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
