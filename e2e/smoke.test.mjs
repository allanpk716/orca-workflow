import assert from "node:assert/strict";
import test from "node:test";

import {
  TOY_REPO,
  assertFlowClean,
  cleanup,
  closeTerminal,
  createRoutesFile,
  createTerminal,
  dumpFailureTerminals,
  flowPRs,
  flowctl,
  formatDuration,
  hasDesignDone,
  issueView,
  log,
  pendingGates,
  readTerminal,
  runCurrentFor,
  runListFor,
  runShow,
  sendTerminal,
  sleep,
  subIssues,
  terminalsIn,
} from "./helpers.mjs";

const description = `给 greet.mjs 加一个 --version 参数。

预设设计决定：
- --version 是无值布尔开关。
- 传 --version 时输出 greet 0.1.0 并以退出码 0 结束，不输出问候。
- 不传 --version 时，--times、--lang 和默认 name 的现有行为不变。
- README 和脚本 Usage 注释补充 --version，并添加 CLI 测试。

以下是用户预先给出的全部回答，不要再提问，直接定稿；只建 1 张票。`;

const labelsOf = (issue) => (issue.labels ?? []).map((label) => label.name ?? label);
const stageOf = (issue) => labelsOf(issue).find((label) => label.startsWith("stage:"))?.slice("stage:".length);

function designHandle(issue) {
  for (const comment of [...(issue.comments ?? [])].reverse()) {
    const match = String(comment.body ?? "").match(/<!--\s*flow:design-session handle=(term_[^ ]+)/);
    if (match) return match[1];
  }
  return null;
}

async function answerDesign(issue, sent) {
  const handle = designHandle(issue);
  if (handle === null) return;
  if (hasDesignDone(issue.comments)) return;
  if (!sent.has(handle)) sent.set(handle, { at: Date.now(), count: 0, lastAt: 0 });
  const state = sent.get(handle);
  if (state.count >= 3) return;
  const age = Date.now() - state.at;
  if (age < 20_000 || Date.now() - state.lastAt < 45_000) return;
  const terminal = await readTerminal(handle, 120).catch(() => ({}));
  const tail = String((terminal.tail ?? []).join("\n")).trimEnd().slice(-2500);
  const asking = /[?？]|question|问题/.test(tail.split("\n").slice(-8).join("\n"));
  if (!asking && age < 90_000) return;
  log(`Design session asks a question; sending preset reply ${state.count + 1}/3`);
  await sendTerminal(handle, "按 issue 正文里的预设回答决定，不要再问；只建 1 张票，直接定稿并发 design-done。");
  state.count += 1;
  state.lastAt = Date.now();
}

async function answerGates(runId, coordinatorHandle, sent) {
  if (runId === null || coordinatorHandle === null) return;
  for (const gate of await pendingGates(runId)) {
    const id = String(gate.id ?? gate.gateId ?? "");
    if (!id) continue;
    if (!sent.has(id)) sent.set(id, { count: 0, lastAt: 0 });
    const state = sent.get(id);
    if (state.count >= 3 || Date.now() - state.lastAt < 30_000) continue;
    const question = String(gate.question ?? gate.spec ?? gate.title ?? "");
    const choice = /失败|failure|retry/i.test(question) ? "retry" : "pr";
    log(`Gate pending (${question.slice(0, 100)}); replying ${choice}`);
    await sendTerminal(coordinatorHandle, choice);
    state.count += 1;
    state.lastAt = Date.now();
  }
}

test("L3 smoke: feature Flow from start to PR", { timeout: 660_000 }, async () => {
  const startedAt = Date.now();
  const routes = await createRoutesFile();
  let launcherHandle = null;
  let context = null;
  let failure = null;

  try {
    launcherHandle = await createTerminal(TOY_REPO, "orca-workflow e2e smoke launcher");
    assert.equal(await runCurrentFor(launcherHandle), null, "launcher terminal already has a Run");
    const startContext = {
      cwd: TOY_REPO,
      routes,
      routesFile: routes.file,
      terminalHandle: launcherHandle,
      flowId: null,
      worktree: null,
    };
    const output = await flowctl(startContext, ["start", "feature", description], { timeout: 300_000 });
    const flowId = Number(/^Flow ID: (\d+)$/m.exec(output)?.[1]);
    assert.ok(Number.isInteger(flowId) && flowId > 0, `start did not report a Flow ID:\n${output}`);
    const worktree = /Worktree: (.+)$/m.exec(output)?.[1]?.trim();
    assert.ok(worktree, `start did not report a worktree:\n${output}`);
    await closeTerminal(launcherHandle);
    launcherHandle = null;
    context = { ...startContext, terminalHandle: null, flowId, worktree };
    log(`smoke Flow #${flowId} started in ${worktree}`);

    const stageAt = new Map([["design", startedAt]]);
    const designSent = new Map();
    const gateSent = new Map();
    const progressSeen = new Set();
    let runId = null;
    let coordinatorHandle = null;
    let bindingChecked = false;
    const deadline = Date.now() + 570_000;

    while (Date.now() < deadline) {
      const issue = await issueView(flowId);
      const stage = stageOf(issue);
      if (stage !== undefined && !stageAt.has(stage)) stageAt.set(stage, Date.now());
      if (stage === "design") await answerDesign(issue, designSent);
      const progressComments = (issue.comments ?? []).filter((c) => /^<!--\s*flow:progress /.test(String(c.body ?? "")));
      assert.ok(progressComments.length <= 1, `Flow issue has ${progressComments.length} progress comments`);
      const reported = /reported=(\d+)/.exec(progressComments[0]?.body ?? "")?.[1];
      if (reported) progressSeen.add(reported);

      if (runId === null) {
        const [run] = await runListFor(flowId);
        if (run) runId = run.id;
        context.runId = runId;
      }
      if (runId !== null && coordinatorHandle === null) {
        coordinatorHandle = (await runShow(runId))?.run?.coordinator_handle ?? null;
        context.coordinatorHandle = coordinatorHandle;
      }
      if (runId !== null && coordinatorHandle !== null && !bindingChecked) {
        assert.equal(await runCurrentFor(coordinatorHandle), runId, "Coordinator terminal is not bound to the Flow Run");
        const terminals = await terminalsIn(worktree);
        assert.ok(terminals.some((terminal) => terminal.handle === coordinatorHandle && terminal.verdict === "live"),
          "Coordinator handle is not a live terminal in the Flow worktree");
        bindingChecked = true;
        log(`Coordinator Run ${runId} bound to isolated terminal ${coordinatorHandle} (verified)`);
      }
      await answerGates(runId, coordinatorHandle, gateSent);

      const labels = labelsOf(issue);
      const pr = (await flowPRs(flowId)).find((entry) => String(entry.state).toUpperCase() === "OPEN");
      if (labels.includes("flow:ready") && pr) {
        assert.match(pr.body ?? "", new RegExp(`Refs #${flowId}`), "PR body does not reference the Flow issue");
        assert.equal((await subIssues(flowId)).length, 1, "smoke did not create exactly one ticket");
        const finalIssue = await issueView(flowId);
        const progress = (finalIssue.comments ?? []).filter((comment) =>
          /^<!--\s*flow:progress .*done=\d+/.test(String(comment.body ?? "").split("\n")[0])).at(-1);
        assert.ok(progress, "finish did not write a done progress report");
        assert.ok(progressSeen.size >= 2, `progress comment was updated only ${progressSeen.size} time(s)`);
        log(`progress comment: 1 comment, ${progressSeen.size} distinct reports observed`);
        const order = ["design", "implement", "review", "pr"];
        const timings = order.map((stageName, index) => {
          const at = stageAt.get(stageName);
          if (at === undefined) return null;
          const next = stageAt.get(order[index + 1]) ?? Date.now();
          return `${stageName}=${formatDuration(next - at)}`;
        }).filter(Boolean);
        console.log(`L3 smoke completed in ${formatDuration(Date.now() - startedAt)}; Flow #${flowId}; PR #${pr.number}`);
        console.log(`stage timings: ${timings.join("; ")}`);
        console.log(progress.body);
        return;
      }
      if (labels.includes("flow:stopped")) throw new Error("smoke Flow was stopped before opening a PR");
      await sleep(3_000);
    }
    throw new Error("smoke did not reach an open PR and flow:ready within 10 minutes");
  } catch (error) {
    failure = error;
  } finally {
    if (failure && context) {
      await dumpFailureTerminals(context, failure).catch((error) => log(`terminal dump failed: ${error.message}`));
    }
    if (launcherHandle) await closeTerminal(launcherHandle);
    if (context) {
      const errors = await cleanup(context);
      if (errors.length > 0 && failure === null) failure = new Error(`cleanup failed:\n- ${errors.join("\n- ")}`);
      else if (errors.length > 0) log(`cleanup warnings: ${errors.join(" | ")}`);
      const cleanError = await assertFlowClean().catch((error) => error);
      if (cleanError && failure === null) failure = cleanError;
      else if (cleanError) log(`clean assertion failed: ${cleanError.message}`);
    }
  }
  if (failure) throw failure;
});
