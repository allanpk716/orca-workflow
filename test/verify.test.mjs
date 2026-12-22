import assert from "node:assert/strict";
import test from "node:test";

import { verifyLayers, verifyRunnerPrompt, verifyTestPaths } from "../skills/flow/flowctl.mjs";

const NONE = { l0: false, contract: false, tryStages: [], smoke: false };

test("verifyTestPaths：L0 和契约都使用 Node 22 起可用的文件 glob", () => {
  assert.deepEqual(verifyTestPaths({ ...NONE, l0: true, contract: true }), [
    "test/*.test.mjs",
    "contract/*.test.mjs",
  ]);
  assert.deepEqual(verifyTestPaths({ ...NONE, l0: true }), ["test/*.test.mjs"]);
  assert.deepEqual(verifyTestPaths({ ...NONE, contract: true }), ["contract/*.test.mjs"]);
  assert.deepEqual(verifyTestPaths(NONE), []);
});

test("verifyRunnerPrompt：同一个 runner 按给定顺序串行运行多条命令", () => {
  const prompt = verifyRunnerPrompt("/repo/root", ["npm run try -- design", "npm run smoke"]);
  assert.ok(prompt.includes("/repo/root"));
  const first = prompt.indexOf("1. `npm run try -- design`");
  const second = prompt.indexOf("2. `npm run smoke`");
  assert.ok(first !== -1);
  assert.ok(second !== -1);
  assert.ok(first < second);
  assert.ok(prompt.includes("一条跑完再开始下一条，不要并行"));
  assert.ok(prompt.includes("不要另开终端或 Worker 并行跑"));
  assert.ok(prompt.includes("某条失败也继续跑后面的"));
  assert.ok(prompt.includes("失败的附上输出末尾"));
  assert.ok(prompt.includes("输出里带 `e2e 前置缺失：` 的失败报告成「本机跳过（<原因>）」，不要算作失败"));
});

test("verifyRunnerPrompt：单条命令也生成编号和串行要求", () => {
  const prompt = verifyRunnerPrompt("/repo/root", ["npm run smoke"]);
  assert.ok(prompt.includes("1. `npm run smoke`"));
  assert.ok(prompt.includes("不要并行"));
});

test("verifyLayers：flowctl、状态目录、安装脚本和 test/** 选 L0", () => {
  const paths = [
    "skills/flow/flowctl.mjs",
    "skills/flow/state.mjs",
    "install.sh",
    "uninstall.sh",
    "test/routes.test.mjs",
  ];
  for (const path of paths) {
    assert.deepEqual(verifyLayers([path]), { ...NONE, l0: true });
  }
});

test("verifyLayers：只改状态机函数不加契约，适配层增删行才加", () => {
  const stateMachineDiff = `@@ -1,3 +1,3 @@
-  const stages = FIX_STAGES;
+  const stages = FEATURE_STAGES;
`;
  assert.equal(verifyLayers([], stateMachineDiff).contract, false);
  for (const flowctlDiff of [
    `+  await callGh(["issue", "close", "7"]);`,
    `-  const text = await runProcess("gh", args);`,
    `+  const gh = captureTool("gh");`,
  ]) {
    assert.equal(verifyLayers([], flowctlDiff).contract, true);
  }
});

test("verifyLayers：diff 文件头 +++/--- 不算适配层改动", () => {
  const flowctlDiff = [
    "--- a/skills/flow/flowctl.mjs",
    "+++ b/skills/flow/flowctl.mjs",
    "--- a/skills/flow/callGh.js",
    "+++ b/skills/flow/runProcess.js",
  ].join("\n");
  assert.equal(verifyLayers([], flowctlDiff).contract, false);
});

test("verifyLayers：contract/** 只有契约层，test/fixtures 同时选 L0 和契约", () => {
  assert.deepEqual(verifyLayers(["contract/flow.contract.test.mjs"]), { ...NONE, contract: true });
  assert.deepEqual(verifyLayers(["test/fixtures/orca-worker-list-flow.json"]), { ...NONE, l0: true, contract: true });
});

test("verifyLayers：Stage 派发说明选对应 try，文件名原样、去重并排序", () => {
  assert.deepEqual(verifyLayers(["skills/flow/stages/review-fix.md"]).tryStages, ["review-fix"]);
  const paths = [
    "skills/flow/stages/ticket.md",
    "skills/flow/stages/review-fix.md",
    "skills/flow/stages/ticket.md",
  ];
  assert.deepEqual(verifyLayers(paths).tryStages, ["review-fix", "ticket"]);
});

test("verifyLayers：剧本和入口技能选 L3 smoke", () => {
  for (const path of ["skills/flow/coordinator.md", "skills/flow/SKILL.md"]) {
    assert.deepEqual(verifyLayers([path]), { ...NONE, smoke: true });
  }
});

test("verifyLayers：e2e 和文档不选任何层", () => {
  for (const path of ["e2e/ticket.e2e.test.mjs", "README.md", "docs/adr/0003-flowctl.md", "package.json"]) {
    assert.deepEqual(verifyLayers([path]), NONE);
  }
});

test("verifyLayers：混合改动各层叠加", () => {
  const paths = [
    "skills/flow/flowctl.mjs",
    "skills/flow/stages/ticket.md",
    "skills/flow/coordinator.md",
    "docs/adr/0004-growth.md",
  ];
  const flowctlDiff = `+  const run = await runProcess("node", args);\n`;
  assert.deepEqual(verifyLayers(paths, flowctlDiff), {
    l0: true,
    contract: true,
    tryStages: ["ticket"],
    smoke: true,
  });
});
