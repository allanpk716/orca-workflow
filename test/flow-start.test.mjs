import assert from "node:assert/strict";
import test from "node:test";

import { adoptPlan } from "../skills/flow/flowctl.mjs";

function issue(labels, state = "OPEN") {
  return { number: 12, state, labels, title: "Existing issue", url: "https://example.test/issues/12" };
}

test("adoptPlan：bug → fix", () => {
  assert.deepEqual(adoptPlan({ issue: issue(["bug"]), kind: undefined }), {
    kind: "fix", labels: ["flow:fix", "flow:active", "stage:diagnose"],
  });
});

test("adoptPlan：enhancement 或 feature → feature", () => {
  assert.deepEqual(adoptPlan({ issue: issue(["enhancement"]), kind: undefined }), {
    kind: "feature", labels: ["flow:feature", "flow:active", "stage:design"],
  });
  assert.equal(adoptPlan({ issue: issue(["feature"]), kind: undefined }).kind, "feature");
});

test("adoptPlan：无相关标签 → needKind", () => {
  assert.deepEqual(adoptPlan({ issue: issue(["needs-triage"]), kind: undefined }), { needKind: true });
});

test("adoptPlan：--kind 覆盖标签判断", () => {
  assert.equal(adoptPlan({ issue: issue(["bug", "enhancement"]), kind: "feature" }).kind, "feature");
});

test("adoptPlan：flow kind 标签但没有状态标签 → 对应类型", () => {
  assert.deepEqual(adoptPlan({ issue: issue(["flow:feature"]), kind: undefined }), {
    kind: "feature", labels: ["flow:feature", "flow:active", "stage:design"],
  });
  assert.equal(adoptPlan({ issue: issue(["flow:fix"]), kind: undefined }).kind, "fix");
});

test("adoptPlan：已关闭 → refuse", () => {
  assert.deepEqual(adoptPlan({ issue: issue(["bug"], "CLOSED"), kind: "fix" }), {
    refuse: "#12 已关闭，不能认领",
  });
});

test("adoptPlan：已有 Flow 状态标签 → refuse", () => {
  for (const [label, status] of [
    ["flow:active", "active"], ["flow:ready", "ready"], ["flow:stopped", "stopped"], ["flow:done", "done"],
  ]) {
    assert.deepEqual(adoptPlan({ issue: issue([label]), kind: undefined }), {
      refuse: `#12 已是 Flow（${status}），用 /flow resume 12 或 /flow 查看`,
    });
  }
});

test("adoptPlan：非法 kind → refuse", () => {
  assert.equal(adoptPlan({ issue: issue(["bug"]), kind: "chore" }).refuse, "--kind 只能是 feature 或 fix");
});
