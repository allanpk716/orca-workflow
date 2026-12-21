import test from "node:test";
import assert from "node:assert/strict";
import {
  parseVersionTag,
  judgeNodeVersion,
  judgePlatform,
  judgeHomeEnv,
  judgeFlowSkill,
  judgeRoutes,
  judgeCodexModels,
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
  assert.equal(judgeNodeVersion("v22.1.0").status, "ok");
  assert.equal(judgeNodeVersion("garbage").status, "fail");
});

test("judgePlatform warns only on native Windows", () => {
  assert.equal(judgePlatform("linux", "6.8").status, "ok");
  const win = judgePlatform("win32", "10.0");
  assert.equal(win.status, "warn");
  assert.match(win.fix, /WSL2/);
});

test("judgeHomeEnv only fires on win32 without HOME", () => {
  assert.equal(judgeHomeEnv("linux", false), null);
  assert.equal(judgeHomeEnv("win32", true), null);
  assert.equal(judgeHomeEnv("win32", false).status, "warn");
});

test("judgeFlowSkill distinguishes symlink, copy, drift, and missing", () => {
  assert.equal(judgeFlowSkill("symlink").status, "ok");
  assert.equal(judgeFlowSkill("copy", true).status, "warn");
  assert.match(judgeFlowSkill("copy", true).summary, /一致/);
  assert.match(judgeFlowSkill("copy", false).summary, /不一致/);
  assert.equal(judgeFlowSkill("missing").status, "fail");
});

test("judgeRoutes reports parse errors and summarises a healthy table", () => {
  const bad = judgeRoutes({ error: "missing route: design" });
  assert.equal(bad.status, "fail");
  const good = judgeRoutes({
    routes: { routes: { design: { agent: "codex", model: "glm-5.4" }, implement: { agent: "codex", model: "glm-5.3-flash" } } },
  });
  assert.equal(good.status, "ok");
  assert.match(good.summary, /design=codex\/glm-5.4/);
});

test("judgeCodexModels catches missing models and skips on catalog errors", () => {
  const missing = judgeCodexModels(["glm-5.4", "glm-5.3-flash"], ["glm-5.3"]);
  assert.equal(missing.status, "fail");
  assert.match(missing.summary, /glm-5.4/);
  assert.equal(judgeCodexModels(["glm-5.3"], ["glm-5.3"], null).status, "ok");
  assert.equal(judgeCodexModels(["glm-5.3"], [], "boom").status, "skip");
});

test("doctorExitCode fails only on fail", () => {
  assert.equal(doctorExitCode([{ status: "ok" }, { status: "warn" }, { status: "skip" }]), 0);
  assert.equal(doctorExitCode([{ status: "warn" }, { status: "fail" }]), 1);
});

test("renderResults prints fix hints and a tally", () => {
  const text = renderResults([
    { id: "node", status: "ok", summary: "v26.13.0" },
    { id: "gh", status: "fail", summary: "未登录", fix: "gh auth login" },
  ]);
  assert.match(text, /\[fail\] gh：未登录/);
  assert.match(text, /fix: gh auth login/);
  assert.match(text, /checks: 2（1 ok \/ 1 fail）/);
});
