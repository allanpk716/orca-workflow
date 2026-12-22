import assert from "node:assert/strict";
import test from "node:test";

import { parseReviewMarkers } from "../skills/flow/flowctl.mjs";
import {
  TOY_REPO,
  assertFlowClean,
  cleanup,
  collectFlowCleanBaseline,
  commitBodies,
  createFlowWorktree,
  createIssue,
  createRoutesFile,
  createSubIssue,
  createTerminal,
  dumpFailureTerminals,
  drive,
  flowPRs,
  flowctl,
  formatDuration,
  gh,
  issueComment,
  issueView,
  log,
  makeDesignInteractor,
  pendingGates,
  requireToyRepo,
  run,
  runListFor,
  seedCommit,
  subIssues,
  tasksFor,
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

const reviewLeftover = [
  "<!-- flow:review round=1 findings=1 tradeoff=no -->",
  "- [次要] --exclaim 缺少 CLI 测试（修复：小）",
  "第 1 轮审查：--exclaim 已实现，但缺少 CLI 测试。",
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
  await requireToyRepo();
  const routes = await createRoutesFile();
  const baseline = await collectFlowCleanBaseline();
  const context = {
    cwd: TOY_REPO,
    routes,
    routesFile: routes.file,
    terminalHandle: null,
    flowId: null,
    worktree: null,
    startedAt: Date.now(),
    baseline,
  };
  try {
    context.flowId = await createIssue({
      title: spec.title,
      body: spec.body,
      labels: [`flow:${spec.kind}`, "flow:active", `stage:${spec.stage}`],
    });
    context.worktree = await createFlowWorktree(context.flowId);
    if (spec.seed) await spec.seed(context.worktree, context.flowId);
    const ticketIds = [];
    const ticketIdsByKey = new Map();
    for (const ticket of spec.tickets ?? []) {
      const blockedBy = (ticket.blockedBy ?? []).map((reference) => {
        const blocker = ticketIdsByKey.get(reference);
        if (blocker === undefined) throw new Error(`unknown ticket reference: ${reference}`);
        return blocker;
      });
      const id = await createSubIssue(context.flowId, {
        title: ticket.title,
        body: ticket.body,
        ...(ticket.labels ? { labels: ticket.labels } : {}),
        blockedBy,
      });
      ticketIds.push(id);
      if (ticket.key) ticketIdsByKey.set(ticket.key, id);
    }
    context.ticketIds = ticketIds;
    context.ticketIdsByKey = Object.fromEntries(ticketIdsByKey);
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
  if (failure === null) await assertFlowClean(context.baseline);
  else await assertFlowClean(context.baseline).catch((error) => log(`clean assertion failed: ${error.message}`));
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

const humanTicketBody = [
  "给 greet.mjs 增加两个小改动：",
  "- `--upper`：把名字转成大写后输出。",
  "- `--exclaim`：在问候行末尾追加感叹号。",
  "两个 flag 都可与 `--times` 组合，每行都生效，并带 CLI 测试。",
  "`--upper` 的行为由负责人在人工票中确认；人工票不派 Worker。",
].join("\n");

async function assertNoHumanTicketWorkerOrGate(context) {
  const human = context.ticketIdsByKey.human;
  const runs = await runListFor(context.flowId);
  assert.ok(runs.length > 0, "no Run found for human-ticket Stage");
  for (const run of runs) {
    const titles = (await tasksFor(run.id)).map((task) => task.task_title ?? task.title ?? "");
    assert.ok(
      !titles.some((title) => new RegExp(`^flow-${context.flowId} implement attempt=\\d+ ticket=${human}$`).test(title)),
      `a Worker task was created for human ticket #${human}`,
    );
    assert.deepEqual(await pendingGates(run.id), [], "a Gate was created during the human-ticket Stage");
  }
}

test("stage: human-ticket", { timeout: stageTimeout }, async () => {
  await runTryStage({
    name: "human-ticket",
    spec: {
      kind: "feature",
      stage: "implement",
      title: "greet.mjs 增加 --upper 与 --exclaim",
      body: humanTicketBody,
      tickets: [
        {
          key: "agent",
          title: "实现 --upper",
          body: "在 `greet.mjs` 实现无值 flag `--upper`：名字转大写后输出。提交信息包含本票号和 `Refs #<Flow>`。",
        },
        {
          key: "human",
          title: "负责人确认 --upper",
          body: "本票由负责人完成，不派 Worker。负责人确认 `node greet.mjs bob --upper` 输出 `hello, BOB` 后关闭本票。",
          labels: ["ready-for-human"],
        },
        {
          key: "blocked",
          title: "实现 --exclaim",
          body: "在 `greet.mjs` 实现无值 flag `--exclaim`：在问候行末尾追加感叹号。与 `--times`、`--upper` 组合时每行都生效。提交信息包含本票号和 `Refs #<Flow>`。",
          blockedBy: ["human"],
        },
      ],
    },
    driveOptions: {
      deadlineMs: stageTimeout - 30_000,
      onAwaitHuman: async (action, context) => {
        const { agent, human, blocked } = context.ticketIdsByKey;
        assert.deepEqual(action, { type: "await_human", tickets: [human], blocked: [blocked] });
        await assertNoHumanTicketWorkerOrGate(context);
        const report = await flowctl(context, ["report", String(context.flowId)]);
        assert.match(report, new RegExp(`#${human} 待你完成`));
        assert.match(report, new RegExp(`等待你：完成人工票 #${human}（挡住 #${blocked}）`));
        await gh(["issue", "close", String(human), "--comment", "e2e: 负责人已完成人工票"]);
        context.humanClosedAt = Date.now();
        return true;
      },
      onDispatch: async (action, context) => {
        context.dispatchedTickets ??= [];
        context.dispatchedTickets.push(action.ticket);
        if (action.ticket !== context.ticketIdsByKey.blocked) return;
        assert.ok(context.humanClosedAt, "blocked ticket was dispatched before the human ticket was closed");
        context.humanToBlockedDispatchMs = Date.now() - context.humanClosedAt;
      },
      complete: async (action, context) => {
        if (action?.type !== "set_stage" || action.stage !== "review") return false;
        const { agent, human, blocked } = context.ticketIdsByKey;
        assert.deepEqual(context.dispatchedTickets, [agent, blocked]);
        assert.ok(Number.isFinite(context.humanToBlockedDispatchMs), "blocked ticket dispatch was not measured");
        await assertNoHumanTicketWorkerOrGate(context);
        const tickets = await subIssues(context.flowId);
        assert.equal(tickets.length, 3, "expected exactly three tickets");
        assert.ok(tickets.every((ticket) => String(ticket.state).toUpperCase() === "CLOSED"), "not every ticket was closed");
        const upper = await run(process.execPath, ["greet.mjs", "bob", "--upper"], { cwd: context.worktree, timeout: 15_000 });
        assert.equal(upper.trim(), "hello, BOB", "agent ticket feature was not implemented");
        const exclaim = await run(process.execPath, ["greet.mjs", "bob", "--exclaim"], { cwd: context.worktree, timeout: 15_000 });
        assert.equal(exclaim.trim(), "hello, bob!", "blocked ticket feature was not implemented");
        const combined = await run(process.execPath, ["greet.mjs", "bob", "--upper", "--exclaim"], { cwd: context.worktree, timeout: 15_000 });
        assert.equal(combined.trim(), "hello, BOB!", "blocked ticket did not compose with the agent ticket feature");
        log(`human ticket #${human} closed → ticket #${blocked} dispatched after ${context.humanToBlockedDispatchMs}ms`);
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
      seed: (worktree, flowId) => seedExclaim(worktree, flowId, { withTests: false }),
    },
    driveOptions: {
      deadlineMs: stageTimeout - 30_000,
      complete: async (_action, context) => {
        const markers = parseReviewMarkers((await issueView(context.flowId, "comments")).comments);
        const round1 = markers.filter((marker) => marker.round === 1);
        if (round1.length === 0) return false;
        assert.ok(round1.every((marker) => Number.isInteger(marker.findings) && marker.findings >= 0));
        assert.ok(round1.every((marker) => typeof marker.tradeoff === "boolean"));
        assert.ok(round1.every((marker) => marker.findings > 0 && Array.isArray(marker.summaries)),
          "review comment must carry one compliant summary line per finding");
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
      comments: [reviewLeftover],
    },
    driveOptions: { deadlineMs: stageTimeout - 30_000 },
    verify: async (context, result) => {
      assert.equal(result.finished, true, "finish was not executed");
      const pr = (await flowPRs(context.flowId)).find((entry) => String(entry.state).toUpperCase() === "OPEN");
      assert.ok(pr, "no open Flow PR");
      assert.match(pr.body ?? "", new RegExp(`Refs #${context.flowId}`), "PR body does not reference the Flow issue");
      assert.match(pr.body ?? "", /^- \[次要\] --exclaim 缺少 CLI 测试（修复：小）$/m,
        "PR body does not list the leftover finding summary line");
      const issue = await issueView(context.flowId, "labels,comments");
      assert.ok((issue.labels ?? []).some((label) => (label.name ?? label) === "flow:ready"));
      assert.ok((issue.comments ?? []).some((comment) =>
        /^<!--\s*flow:progress reported=\d+ stages=\S+ done=\d+\s*-->$/.test(String(comment.body).split("\n")[0].trim())));
    },
  });
});
