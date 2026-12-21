import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  answerDesign,
  answerGates,
  cleanupLocalMode,
  closeTerminal,
  createLocalSmokeRepository,
  createRoutesFile,
  createTerminal,
  flowctl,
  formatDuration,
  localIssueView,
  log,
  removeRoutesFile,
  run,
  runListFor,
  runShow,
  sleep,
} from "./helpers.mjs";

// Manual L3 local-mode smoke. Prerequisites: Node 22+, git, the Orca CLI, and
// Route models that can run the cheap e2e Routes. It creates a temporary
// repository with no remote and does not use GitHub or `gh`.
// Run it with: npm run local-smoke.

const localTimeout = Number(process.env.E2E_LOCAL_TIMEOUT_MS ?? 660_000);

const description = `给 greet.mjs 加一个 --version 参数。

预设设计决定：
--version 是无值布尔开关。
传 --version 时输出 local-smoke 0.1.0 并以退出码 0 结束，不输出问候。
不传 --version 时现有行为不变。
给 greet.mjs 添加 CLI 测试。

以下是用户预先给出的全部回答，不要再提问，直接定稿；只建 1 张票。`;

const labelsOf = (issue) => issue.labels ?? [];
const stageOf = (issue) => labelsOf(issue).find((label) => String(label).startsWith("stage:"))?.slice("stage:".length);

test("L3 local-mode smoke: feature Flow starts, finishes, and merges locally", { timeout: localTimeout }, async () => {
  const startedAt = Date.now();
  const routes = await createRoutesFile();
  let context = null;
  let failure = null;

  try {
    const root = await createLocalSmokeRepository();
    context = {
      cwd: root,
      root,
      routes,
      routesFile: routes.file,
      terminalHandle: null,
      flowId: null,
      worktree: null,
      worktreeParent: null,
      startedAt,
    };
    assert.equal((await run("git", ["remote"], { cwd: root })).trim(), "", "temporary repository must have no remote");
    const trackerOutput = await flowctl(context, ["tracker", "set", "local"]);
    assert.equal(trackerOutput.trim(), "Tracker：local（本仓库）");
    await flowctl(context, ["preflight"], { timeout: 180_000 });

    context.terminalHandle = await createTerminal(root, "orca-workflow local-mode smoke launcher");
    const startOutput = await flowctl(context, ["start", "feature", description], { timeout: 300_000 });
    const flowId = Number(/^Flow ID: (\d+)$/m.exec(startOutput)?.[1]);
    const worktree = /Worktree: (.+)$/m.exec(startOutput)?.[1]?.trim();
    const issueRef = /Issue: (.+)$/m.exec(startOutput)?.[1]?.trim();
    assert.ok(Number.isInteger(flowId) && flowId > 0, `start did not report a Flow ID:\n${startOutput}`);
    assert.ok(worktree, `start did not report a worktree:\n${startOutput}`);
    assert.equal(issueRef, `/flow issue show ${flowId}`);
    context.flowId = flowId;
    context.worktree = worktree;
    context.worktreeParent = path.dirname(worktree);
    await closeTerminal(context.terminalHandle);
    context.terminalHandle = null;
    log(`local-mode smoke Flow #${flowId} started in ${worktree}`);

    const designSent = new Map();
    const gateSent = new Map();
    const progressSeen = new Set();
    let runId = null;
    let coordinatorHandle = null;
    const deadline = Date.now() + (localTimeout - 90_000);

    while (Date.now() < deadline) {
      const issue = await localIssueView(context, flowId);
      const labels = labelsOf(issue);
      const stage = stageOf(issue);
      if (stage === "design") await answerDesign(issue, designSent);
      const progressComments = (issue.comments ?? []).filter((comment) =>
        /^<!--\s*flow:progress /.test(String(comment.body ?? "")));
      assert.ok(progressComments.length <= 1, `Flow issue has ${progressComments.length} progress comments`);
      const reported = /reported=(\d+)/.exec(progressComments[0]?.body ?? "")?.[1];
      if (reported) progressSeen.add(reported);

      if (runId === null) {
        const [firstRun] = await runListFor(flowId);
        runId = firstRun?.id ?? null;
        context.runId = runId;
      }
      if (runId !== null && coordinatorHandle === null) {
        coordinatorHandle = (await runShow(runId))?.run?.coordinator_handle ?? null;
        context.coordinatorHandle = coordinatorHandle;
      }
      await answerGates(runId, coordinatorHandle, gateSent);

      if (labels.includes("flow:ready")) {
        assert.equal(labels.includes("stage:pr"), false, "local mode must not enter the PR Stage");
        const ticketRows = (await flowctl(context, ["issue", "tickets", String(flowId)])).trim().split("\n");
        assert.equal(ticketRows.filter(Boolean).length, 1, "local smoke expected exactly one ticket");
        assert.match(ticketRows[0], /^#\d+ CLOSED /, "the local ticket was not closed before finish");
        const finalIssue = await localIssueView(context, flowId);
        const progress = (finalIssue.comments ?? []).filter((comment) =>
          /^<!--\s*flow:progress .*done=\d+/.test(String(comment.body ?? "").split("\n")[0])).at(-1);
        assert.ok(progress, "finish did not write a done progress report");
        assert.ok(progressSeen.size >= 2, `progress comment was updated only ${progressSeen.size} time(s)`);
        const issueList = await flowctl(context, ["issue", "list", "--state", "open"]);
        assert.match(issueList, new RegExp(`^#${flowId} OPEN `, "m"));
        assert.equal(issueList.trim().endsWith(`/flow issue show ${flowId}`), true);

        const mergeOutput = await flowctl(context, ["merge", String(flowId)], { timeout: 180_000 });
        assert.match(mergeOutput, /已合并到本地 main/);
        const mergedIssue = await localIssueView(context, flowId);
        assert.equal(mergedIssue.state, "CLOSED");
        assert.equal(labelsOf(mergedIssue).includes("flow:done"), true);
        assert.equal(labelsOf(mergedIssue).includes("stage:pr"), false);
        const version = await run(process.execPath, ["greet.mjs", "--version"], { cwd: root, timeout: 15_000 });
        assert.equal(version.trim(), "local-smoke 0.1.0");
        const commitBody = await run("git", ["log", "-1", "--format=%B"], { cwd: root });
        assert.match(commitBody, new RegExp(`^.*\\(#${flowId}\\)$`, "m"));
        assert.match(commitBody, new RegExp(`^Refs #${flowId}$`, "m"));
        assert.equal((await run("git", ["rev-list", "--count", "HEAD"], { cwd: root })).trim(), "2");
        assert.equal((await run("git", ["remote"], { cwd: root })).trim(), "", "merge must not add a remote");
        await assert.rejects(
          () => run("git", ["rev-parse", "--verify", `refs/heads/flow-${flowId}`], { cwd: root }),
          /unknown revision|Needed a single revision/,
        );
        context.worktree = null;
        console.log(`L3 local-mode smoke completed in ${formatDuration(Date.now() - startedAt)}; Flow #${flowId}`);
        return;
      }
      if (labels.includes("flow:stopped")) throw new Error("local smoke Flow was stopped before it became ready");
      await sleep(3_000);
    }
    throw new Error("local smoke did not reach flow:ready within its timeout");
  } catch (error) {
    failure = error;
  } finally {
    if (context) {
      const errors = await cleanupLocalMode(context);
      if (errors.length > 0 && failure === null) failure = new Error(`cleanup failed:\n- ${errors.join("\n- ")}`);
      else if (errors.length > 0) log(`cleanup warnings: ${errors.join(" | ")}`);
    } else {
      await removeRoutesFile(routes).catch(() => {});
    }
  }
  if (failure) throw failure;
});
