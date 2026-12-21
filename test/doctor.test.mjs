import test from "node:test";
import assert from "node:assert/strict";
import {
  parseVersionTag,
  judgeNodeVersion,
  judgePlatform,
  judgeHomeEnv,
  judgeFlowSkill,
  judgeRoutes,
  judgeRouteModels,
  judgeCredentialHelper,
  judgeUpstream,
  doctorExitCode,
  renderResults,
} from "../skills/flow/doctor.mjs";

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
