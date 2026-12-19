import assert from "node:assert/strict";
import test from "node:test";

import { parseReviewMarkers } from "../skills/flow/flowctl.mjs";
import {
  assertFlowClean,
  cleanup,
  commitBodies,
  createFlowWorktree,
  createIssue,
  createRoutesFile,
  createSubIssue,
  createTerminal,
  dumpFailureTerminals,
  drive,
  flowPRs,
  formatDuration,
  issueComment,
  issueView,
  log,
  makeDesignInteractor,
  run,
  seedCommit,
  subIssues,
} from "./helpers.mjs";

const stageTimeout = Number(process.env.E2E_STAGE_TIMEOUT_MS ?? 480_000);
const designTimeout = Number(process.env.E2E_DESIGN_TIMEOUT_MS ?? 600_000);

const bugBody = [
  "## 症状",
  "",
  "`node greet.mjs bob --times 2` 只输出 1 行 `hello, bob`（期望 2 行）；`--times 3` 只输出 2 行。",
  "",
  "复现命令：`node greet.mjs bob --times 2`。请诊断根因并给出修复计划，不要改代码。",
].join("\n");

const diagnosisBody = [
  bugBody,
  "",
  "<!-- flow:diagnosis -->",
  "## 诊断",
  "",
  "- 根因：`greet.mjs` 的输出循环条件是 `i < times`，比正确的 `i <= times` 少迭代一次。",
  "- 修复计划：把循环条件改回 `i <= times`，并运行 `node --test 'test/*.test.mjs'` 验证。",
].join("\n");

const exclaimSpec = "给 greet.mjs 增加一个 --exclaim flag：在问候行末尾追加感叹号（`node greet.mjs bob --exclaim` 输出 `hello, bob!`）。与 `--times` 组合时每行都追加。带 CLI 测试。其他行为不变。";
const exclaimEdits = [
  ["let times = 1;", "let times = 1;\nlet exclaim = false;"],
  [
    "    continue; // unknown -- arguments are ignored, never treated as the name",
    "    if (arg === \"--exclaim\") exclaim = true;\n    continue; // unknown -- arguments are ignored, never treated as the name",
  ],
  ["  console.log(greet(name));", "  const line = greet(name);\n  console.log(exclaim ? line + \"!\" : line);"],
];
const exclaimTests = [
  "",
  'test("appends an exclamation mark for --exclaim", () => {',
  '  assert.deepEqual(run(["bob", "--exclaim"]), ["hello, bob!"]);',
  "});",
  "",
  'test("combines --exclaim with --times", () => {',
  '  assert.deepEqual(run(["bob", "--exclaim", "--times", "2"]), ["hello, bob!", "hello, bob!"]);',
  "});",
  "",
].join("\n");

const reviewFinding = [
  "<!-- flow:review round=1 findings=1 tradeoff=no -->",
  "Findings:",
  "",
  "1. `--exclaim` 缺少测试：请补充覆盖单独使用以及与 `--times` 组合的用例。",
].join("\n");

const reviewPassed = [
  "<!-- flow:review round=1 findings=0 tradeoff=no -->",
  "第 1 轮审查通过，无 findings。",
].join("\n");

async function seedBug(worktree) {
  await seedCommit(worktree, {
    replace: { "greet.mjs": [["for (let i = 1; i <= times; i++) {", "for (let i = 1; i < times; i++) {"]] },
  }, "Seed bug: --times prints one line too few");
}

async function seedExclaim(worktree, flowId, { withTests }) {
  const append = withTests ? { "test/greet.test.mjs": exclaimTests } : {};
  await seedCommit(worktree, {
    replace: { "greet.mjs": exclaimEdits }, append,
  }, `Add --exclaim flag (e2e seed for flow #${flowId})`);
}

async function setupTry(spec) {
  const routes = await createRoutesFile();
  const context = {
    cwd: "/Volumes/Datas/orca/orca-workflow-toy",
    routes,
    routesFile: routes.file,
    terminalHandle: null,
    flowId: null,
    worktree: null,
    startedAt: Date.now(),
  };
  try {
    context.flowId = await createIssue({
      title: spec.title,
      body: spec.body,
      labels: [`flow:${spec.kind}`, "flow:active", `stage:${spec.stage}`],
    });
    context.worktree = await createFlowWorktree(context.flowId);
    if (spec.seed) await spec.seed(context.worktree, context.flowId);
    for (const ticket of spec.tickets ?? []) {
      await createSubIssue(context.flowId, ticket);
    }
    for (const comment of spec.comments ?? []) {
      await issueComment(context.flowId, comment);
    }
    context.terminalHandle = await createTerminal(context.worktree, `e2e flow-${context.flowId}`);
    return context;
  } catch (error) {
    await cleanup(context).catch(() => {});
    throw error;
  }
}

async function runTryStage({ name, spec, driveOptions, verify }) {
  const context = await setupTry(spec);
  let failure = null;
  try {
    log(`stage ${name}: flow #${context.flowId}, worktree ${context.worktree}, terminal ${context.terminalHandle}`);
    const result = await drive(context, driveOptions);
    if (verify) await verify(context, result);
  } catch (error) {
    failure = error;
  } finally {
    if (failure) await dumpFailureTerminals(context, failure).catch((error) => log(`terminal dump failed: ${error.message}`));
    const cleanupErrors = await cleanup(context);
    if (cleanupErrors.length > 0 && failure === null) failure = new Error(`cleanup failed:\n- ${cleanupErrors.join("\n- ")}`);
    else if (cleanupErrors.length > 0) log(`cleanup warnings: ${cleanupErrors.join(" | ")}`);
  }
  if (failure === null) await assertFlowClean();
  else await assertFlowClean().catch((error) => log(`clean assertion failed: ${error.message}`));
  if (failure) throw failure;
  log(`stage ${name}: passed in ${formatDuration(Date.now() - context.startedAt)}`);
}

test("stage: design", { timeout: designTimeout }, async () => {
  await runTryStage({
    name: "design",
    spec: {
      kind: "feature",
      stage: "design",
      title: "greet.mjs 增加 --caps",
      body: [
        "给 greet.mjs 增加一个 `--caps` flag：把名字转成大写后输出（`node greet.mjs bob --caps` 输出 `hello, BOB`）。与 `--times`、`--lang` 可组合，每行都生效。带 CLI 测试。",
        "",
        "以下是用户预先给出的全部回答，不要再提问，直接定稿；只建 1 张票：",
        "- `--caps` 是无值 flag；名字转大写；默认行为不变；带测试。",
        "- 只建 1 张票：实现 `--caps` 与其测试，不拆多张。",
      ].join("\n"),
    },
    driveOptions: {
      deadlineMs: designTimeout - 30_000,
      interact: makeDesignInteractor(),
      complete: async (action, context) => {
        if (action?.type !== "set_stage" || action.stage !== "implement") return false;
        const issue = await issueView(context.flowId);
        assert.ok(issue.comments.some((comment) => String(comment.body).trim().startsWith("<!-- flow:design-done -->")), "design-done marker missing");
        const tickets = await subIssues(context.flowId);
        assert.equal(tickets.filter((ticket) => String(ticket.state).toUpperCase() !== "CLOSED").length, 1, "design did not leave one open ticket");
        assert.ok((issue.labels ?? []).some((label) => (label.name ?? label) === "stage:implement"));
        return true;
      },
    },
  });
});

test("stage: diagnose", { timeout: stageTimeout }, async () => {
  await runTryStage({
    name: "diagnose",
    spec: { kind: "fix", stage: "diagnose", title: "e2e diagnose --times bug", body: bugBody, seed: seedBug },
    driveOptions: {
      deadlineMs: stageTimeout - 30_000,
      complete: async (action, context) => {
        if (action?.type !== "set_stage" || action.stage !== "implement") return false;
        const issue = await issueView(context.flowId, "labels,body");
        assert.ok(String(issue.body).includes("<!-- flow:diagnosis -->"), "diagnosis marker missing");
        assert.ok((issue.labels ?? []).some((label) => (label.name ?? label) === "stage:implement"));
        return true;
      },
    },
  });
});

test("stage: implement", { timeout: stageTimeout }, async () => {
  await runTryStage({
    name: "implement",
    spec: { kind: "fix", stage: "implement", title: "e2e implement --times fix", body: diagnosisBody, seed: seedBug },
    driveOptions: {
      deadlineMs: stageTimeout - 30_000,
      complete: async (action, context) => {
        if (action?.type !== "set_stage" || action.stage !== "review") return false;
        const bodies = await commitBodies(context.worktree);
        assert.ok(bodies.some((body) => new RegExp(`#${context.flowId}([^0-9]|$)`).test(body)), "no commit references the Flow issue");
        const output = await run(process.execPath, ["greet.mjs", "bob", "--times", "2"], { cwd: context.worktree, timeout: 15_000 });
        assert.equal(output.trim(), "hello, bob\nhello, bob", "seeded bug was not fixed");
        return true;
      },
    },
  });
});

test("stage: ticket", { timeout: stageTimeout }, async () => {
  await runTryStage({
    name: "ticket",
    spec: {
      kind: "feature",
      stage: "implement",
      title: "greet.mjs 增加 --upper",
      body: "给 greet.mjs 增加一个 `--upper` flag：把名字转成大写后输出（`node greet.mjs bob --upper` 输出 `hello, BOB`）。与 `--times` 组合时每行都生效。带 CLI 测试。",
      tickets: [{
        title: "实现 --upper",
        body: "在 `greet.mjs` 实现无值 flag `--upper`：名字转大写后输出。在 `test/greet.test.mjs` 增加用例：`--upper bob` 输出 `hello, BOB`；`--upper --times 2 bob` 输出两行 `hello, BOB`。提交信息包含本票号和 `Refs #<Flow>`。",
      }],
    },
    driveOptions: {
      deadlineMs: stageTimeout - 30_000,
      complete: async (action, context) => {
        if (action?.type !== "close_ticket") return false;
        const tickets = await subIssues(context.flowId);
        assert.equal(tickets.length, 1, "expected exactly one ticket");
        assert.equal(String(tickets[0].state).toUpperCase(), "CLOSED", "ticket was not closed");
        const output = await run(process.execPath, ["greet.mjs", "bob", "--upper"], { cwd: context.worktree, timeout: 15_000 });
        assert.equal(output.trim(), "hello, BOB", "ticket feature was not implemented");
        return true;
      },
    },
  });
});

test("stage: review", { timeout: stageTimeout }, async () => {
  await runTryStage({
    name: "review",
    spec: {
      kind: "feature",
      stage: "review",
      title: "greet.mjs 增加 --exclaim",
      body: exclaimSpec,
      seed: (worktree, flowId) => seedExclaim(worktree, flowId, { withTests: true }),
    },
    driveOptions: {
      deadlineMs: stageTimeout - 30_000,
      complete: async (_action, context) => {
        const markers = parseReviewMarkers((await issueView(context.flowId, "comments")).comments);
        const round1 = markers.filter((marker) => marker.round === 1);
        if (round1.length === 0) return false;
        assert.ok(round1.every((marker) => Number.isInteger(marker.findings) && marker.findings >= 0));
        assert.ok(round1.every((marker) => typeof marker.tradeoff === "boolean"));
        log(`review markers parsed by flowctl: ${JSON.stringify(round1)}`);
        return true;
      },
    },
  });
});

test("stage: review-fix", { timeout: stageTimeout }, async () => {
  await runTryStage({
    name: "review-fix",
    spec: {
      kind: "feature",
      stage: "review",
      title: "greet.mjs 增加 --exclaim",
      body: exclaimSpec,
      seed: (worktree, flowId) => seedExclaim(worktree, flowId, { withTests: false }),
      comments: [reviewFinding],
    },
    driveOptions: {
      deadlineMs: stageTimeout - 30_000,
      complete: async (_action, context) => {
        const fixes = (await commitBodies(context.worktree)).filter((body) => /review-fix round=1/.test(body));
        if (fixes.length === 0) return false;
        assert.ok(fixes.some((body) => new RegExp(`#${context.flowId}([^0-9]|$)`).test(body)), "review-fix commit does not reference the Flow issue");
        return true;
      },
    },
    verify: async (context) => {
      await run(process.execPath, ["--test", "test/*.test.mjs"], { cwd: context.worktree, timeout: 120_000 });
    },
  });
});

test("stage: pr", { timeout: stageTimeout }, async () => {
  await runTryStage({
    name: "pr",
    spec: {
      kind: "feature",
      stage: "pr",
      title: "greet.mjs 增加 --exclaim",
      body: exclaimSpec,
      seed: (worktree, flowId) => seedExclaim(worktree, flowId, { withTests: true }),
      comments: [reviewPassed],
    },
    driveOptions: { deadlineMs: stageTimeout - 30_000 },
    verify: async (context, result) => {
      assert.equal(result.finished, true, "finish was not executed");
      const pr = (await flowPRs(context.flowId)).find((entry) => String(entry.state).toUpperCase() === "OPEN");
      assert.ok(pr, "no open Flow PR");
      assert.match(pr.body ?? "", new RegExp(`Refs #${context.flowId}`), "PR body does not reference the Flow issue");
      const issue = await issueView(context.flowId, "labels,comments");
      assert.ok((issue.labels ?? []).some((label) => (label.name ?? label) === "flow:ready"));
      assert.ok((issue.comments ?? []).some((comment) =>
        /^<!--\s*flow:progress reported=\d+ stages=\S+ done=\d+\s*-->$/.test(String(comment.body).split("\n")[0].trim())));
    },
  });
});
