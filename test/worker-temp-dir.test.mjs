import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  cleanupMergedFlow,
  dispatchTempName,
  dispatchTitle,
  normalizeCheckResult,
  runWait,
  withDispatchTempDir,
} from "../skills/flow/flowctl.mjs";
import {
  ensureFlowTempDir,
  flowTempPaths,
  flowTempRoot,
  safeTempName,
} from "../skills/flow/state.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "worker-temp-dir-"));
const tempRoot = path.join(testState, "flow-temp");
process.env.FLOW_TEMP_ROOT = tempRoot;

const exists = async (value) => fs.stat(value).then(() => true).catch(() => false);
const escapeRegExp = (value) => String(value).replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
const makeCheckout = async () => {
  const parent = await fs.mkdtemp(path.join(testState, "checkouts-"));
  const dir = path.join(parent, "repo");
  await fs.mkdir(dir);
  return dir;
};

test("flowTempRoot：FLOW_TEMP_ROOT 覆盖，缺省是 /tmp/flow-<uid>", () => {
  assert.equal(flowTempRoot(), tempRoot);
  const previous = process.env.FLOW_TEMP_ROOT;
  delete process.env.FLOW_TEMP_ROOT;
  try {
    assert.equal(flowTempRoot(), path.join("/tmp", `flow-${process.getuid()}`));
  } finally {
    process.env.FLOW_TEMP_ROOT = previous;
  }
});

test("flowTempPaths：同一 Flow 稳定、同名仓库不冲突、子目录名安全", async () => {
  const one = await makeCheckout();
  const two = await makeCheckout();
  const first = flowTempPaths({ checkout: one, flowId: 238, dispatchName: "review attempt=1 round=6" });
  const repeat = flowTempPaths({ checkout: one, flowId: 238, dispatchName: "review attempt=1 round=6" });
  const second = flowTempPaths({ checkout: two, flowId: 238, dispatchName: "review attempt=1 round=6" });

  assert.equal(repeat.dispatchDir, first.dispatchDir);
  assert.notEqual(second.repoDir, first.repoDir);
  assert.equal(path.basename(first.repoDir).startsWith("repo-"), true);
  assert.equal(first.root, tempRoot);
  assert.match(first.dispatchDir, /\/238\/review-attempt-1-round-6$/);
  assert.equal(safeTempName("review attempt=1 round=6"), "review-attempt-1-round-6");
  assert.equal(dispatchTempName(238, dispatchTitle(238, { stage: "review", attempt: 1, round: 6 })), "review attempt=1 round=6");
});

test("flowTempPaths：flowId 必须是正整数", async () => {
  const checkout = await makeCheckout();
  for (const flowId of [0, -1, 1.5, "7", null]) {
    assert.throws(() => flowTempPaths({ checkout, flowId }), /invalid Flow ID/, `flowId=${String(flowId)}`);
  }
});

test("ensureFlowTempDir：根目录是符号链接时拒绝使用", async () => {
  const checkout = await makeCheckout();
  const real = await fs.mkdtemp(path.join(testState, "real-root-"));
  const link = path.join(testState, "link-root");
  await fs.symlink(real, link);
  const previous = process.env.FLOW_TEMP_ROOT;
  process.env.FLOW_TEMP_ROOT = link;
  try {
    await assert.rejects(ensureFlowTempDir({ checkout, flowId: 238, dispatchName: "design" }), /符号链接/);
  } finally {
    process.env.FLOW_TEMP_ROOT = previous;
    await fs.rm(link, { force: true });
  }
});

test("Worker 派发 spec 末尾追加临时目录规则并创建 0700 目录", async () => {
  const checkout = await makeCheckout();
  const title = dispatchTitle(238, { stage: "review", attempt: 1, round: 6 });
  const spec = await withDispatchTempDir(238, title, "WORKER SPEC", { checkout });
  const { dispatchDir, flowDir } = flowTempPaths({ checkout, flowId: 238, dispatchName: "review attempt=1 round=6" });

  assert.equal(spec.startsWith("WORKER SPEC\n\nTemporary directory rules:\n"), true);
  assert.match(spec, new RegExp(escapeRegExp(dispatchDir)));
  assert.match(spec, /Put every temporary file, repository copy, test database, and log in/);
  assert.match(spec, /do not use the default location of `mktemp -d`/);
  assert.match(spec, /Do not delete any temporary file or directory/);
  assert.match(spec, /pass on these two rules together with the directory path/);
  assert.equal((await fs.stat(dispatchDir)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(flowDir)).mode & 0o777, 0o700);
});

test("Design spec 使用 design 子目录并带同一组规则", async () => {
  const checkout = await makeCheckout();
  const spec = await withDispatchTempDir(238, "design", "DESIGN SPEC", { checkout });
  const { dispatchDir } = flowTempPaths({ checkout, flowId: 238, dispatchName: "design" });

  assert.equal(path.basename(dispatchDir), "design");
  assert.match(spec, new RegExp(escapeRegExp(dispatchDir)));
  assert.match(spec, /Temporary directory rules:/);
  assert.equal(await exists(dispatchDir), true);
});

function cleanupIo(checkout) {
  return {
    orca: async () => ({}),
    tracker: { supportsPullRequests: false, setLabels: async () => {}, closeIssue: async () => {} },
    git: async () => "",
    checkout,
  };
}

test("合并清理删除本 Flow 临时目录并保留同仓库其他 Flow", async () => {
  const checkout = await makeCheckout();
  const mine = flowTempPaths({ checkout, flowId: 238 });
  const other = flowTempPaths({ checkout, flowId: 239 });
  await fs.mkdir(path.join(mine.flowDir, "review-attempt-1-round-6"), { recursive: true });
  await fs.mkdir(path.join(other.flowDir, "design"), { recursive: true });

  assert.deepEqual(await cleanupMergedFlow({ id: 238 }, null, cleanupIo(checkout)), { ok: true });
  assert.equal(await exists(mine.flowDir), false);
  assert.equal(await exists(mine.repoDir), true);
  assert.equal(await exists(other.flowDir), true);
});

test("合并清理不跟随目录内指向外部的符号链接", async () => {
  const checkout = await makeCheckout();
  const { flowDir } = flowTempPaths({ checkout, flowId: 238 });
  await fs.mkdir(flowDir, { recursive: true });
  const outside = path.join(testState, "outside-target.txt");
  await fs.writeFile(outside, "keep\n");
  await fs.symlink(outside, path.join(flowDir, "outside-link"));

  await cleanupMergedFlow({ id: 238 }, null, cleanupIo(checkout));
  assert.equal(await exists(outside), true);
  assert.equal(await exists(flowDir), false);
});

test("临时目录删除失败时清理结果仍是 ok", async () => {
  const checkout = await makeCheckout();
  const { flowDir, repoDir } = flowTempPaths({ checkout, flowId: 238 });
  await fs.mkdir(path.join(flowDir, "review-attempt-1-round-6"), { recursive: true });
  await fs.chmod(repoDir, 0o500);
  try {
    assert.deepEqual(await cleanupMergedFlow({ id: 238 }, null, cleanupIo(checkout)), { ok: true });
    assert.equal(await exists(flowDir), true);
  } finally {
    await fs.chmod(repoDir, 0o700);
  }
});

const noApprovalMessage = {
  id: "msg_rest_x",
  type: "escalation",
  from: "term_5b14077a",
  subject: "Worker is waiting on a prompt",
  body: [
    'Worker term_5b14077a is stopped at a prompt that needs a person (approval or a question) while running task "flow-238 review attempt=1 round=6" (task_8793c0c32e69).',
    "A message does not answer it: a person must, where the worker runs. The Dispatch is still open; retry it or stop the worker if it stays stuck.",
    "Last output:",
    "────────────",
    " Bash command · from the general-purpose agent",
    " Run shell command",
    "╌╌╌╌╌╌╌╌",
    ' │ find /tmp -name x | while read f; do d=$(dirname "$f"); rm -rf "$d"; done',
    "╌╌╌╌╌╌╌╌",
    ' │ Dangerous rm operation on possibly-empty variable path: "$d" in `rm -rf "$d"`',
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    "Full output: orchestration worker-read --dispatch ctx_9287f7183d9e",
  ].join("\n"),
  priority: "high",
  payload: {
    taskId: "task_8793c0c32e69",
    dispatchId: "ctx_9287f7183d9e",
    handle: "term_5b14077a",
    stopReason: "needs-input",
  },
};

const approvalMessage = {
  ...noApprovalMessage,
  id: "msg_stop_y",
  from: "term_4444da67",
  body: 'Worker term_4444da67 is waiting for permission while running task "flow-238 review attempt=1 round=6" (task_51b9dbed87cd): Allow Bash? ...',
  payload: {
    taskId: "task_51b9dbed87cd",
    dispatchId: "ctx_7cfbd16339f2",
    handle: "term_4444da67",
    stopReason: "needs-input",
    approval: {
      v: 1,
      approvalId: "apr_658199b0c5b81b61",
      state: "open",
      summary: {
        title: "Allow Bash?",
        tool: "Bash",
        detail: 'find /tmp -name x | while read f; do rm -rf "$d"; done',
        reason: "Dangerous rm operation on possibly-empty variable path",
      },
      allowedActions: ["allow", "deny"],
    },
  },
};

test("normalizeCheckResult：needs-input escalation 标记 kind 并保留字段", () => {
  assert.deepEqual(normalizeCheckResult({ messages: [noApprovalMessage] }).messages, [{
    id: "msg_rest_x",
    kind: "needs_input",
    type: "escalation",
    from: "term_5b14077a",
    text: noApprovalMessage.body,
    payload: noApprovalMessage.payload,
  }]);
});

test("normalizeCheckResult：payload 是 JSON 字符串也识别，坏 JSON 当没有", () => {
  const asString = { ...noApprovalMessage, payload: JSON.stringify(noApprovalMessage.payload) };
  assert.equal(normalizeCheckResult({ messages: [asString] }).messages[0].kind, "needs_input");
  const badJson = { ...noApprovalMessage, payload: "{bad json" };
  assert.deepEqual(normalizeCheckResult({ messages: [badJson] }).messages, [{
    id: "msg_rest_x",
    kind: "other",
    type: "escalation",
    from: "term_5b14077a",
    text: noApprovalMessage.body,
  }]);
});

test("normalizeCheckResult：普通 escalation、question、worker_done 形状不变", () => {
  const messages = [
    { id: "msg_1", type: "escalation", from: "term_a", body: "fatal" },
    { id: "msg_2", type: "question", from: "term_b", body: "question body", payload: { stopReason: "needs-input" } },
    { id: "msg_3", type: "worker_done", from: "term_c", body: "done" },
  ];
  assert.deepEqual(normalizeCheckResult({ messages }).messages, [
    { id: "msg_1", kind: "other", type: "escalation", from: "term_a", text: "fatal" },
    { id: "msg_2", kind: "question", type: "question", from: "term_b", text: "question body" },
    { id: "msg_3", kind: "worker_done", type: "worker_done", from: "term_c", text: "done" },
  ]);
});

function waitOutputOptions(messages, output) {
  return {
    tracker: { kind: "files" },
    view: async () => ({ comments: [{ body: "<!-- flow:progress reported=1000 stages= -->" }] }),
    readRoutes: async () => ({ routes: { reportInterval: "30m" } }),
    progress: async () => "progress report",
    wait: async () => ({ type: "messages", messages }),
    readQueue: () => null,
    worktree: "/worktrees/flow-238",
    print: (line) => output.push(line),
    now: () => 1_000,
    orca: async (command, args) => {
      if (command === "orchestration" && args[0] === "run-current") return {};
      throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
    },
  };
}

test("runWait：无 approval 的 needs-input 生成中文提醒", async () => {
  const output = [];
  await runWait(238, waitOutputOptions([noApprovalMessage], output));
  const parsed = JSON.parse(output[0]);
  assert.equal(parsed.type, "messages");
  assert.equal(parsed.report, "progress report");
  const lines = parsed.messages[0].notice.split("\n");
  assert.equal(lines[0], "Flow #238 的 Worker 卡在确认弹窗，等你处理。");
  assert.equal(lines[1], '终端：term_5b14077a（任务 "flow-238 review attempt=1 round=6"）');
  assert.equal(lines[2], "弹窗内容：");
  assert.ok(lines.includes(" Bash command · from the general-purpose agent"));
  assert.ok(lines.includes(' │ find /tmp -name x | while read f; do d=$(dirname "$f"); rm -rf "$d"; done'));
  assert.ok(lines.includes(' │ Dangerous rm operation on possibly-empty variable path: "$d" in `rm -rf "$d"`'));
  assert.ok(lines.includes(" Do you want to proceed?"));
  assert.ok(lines.includes(" ❯ 1. Yes"));
  assert.equal(lines.at(-1), "请到该终端选择；处理后 Worker 会自动继续。");
  assert.equal(lines.some((line) => /^[─╌\s]+$/.test(line)), false);
});

test("runWait：有 approval 的 needs-input 用 detail 和 reason", async () => {
  const output = [];
  await runWait(238, waitOutputOptions([approvalMessage], output));
  const lines = JSON.parse(output[0]).messages[0].notice.split("\n");
  assert.equal(lines[0], "Flow #238 的 Worker 卡在确认弹窗，等你处理。");
  assert.equal(lines[1], '终端：term_4444da67（任务 "flow-238 review attempt=1 round=6"）');
  assert.ok(lines.includes('find /tmp -name x | while read f; do rm -rf "$d"; done'));
  assert.ok(lines.includes("Dangerous rm operation on possibly-empty variable path"));
  assert.equal(lines.some((line) => line.includes("Last output:")), false);
  assert.equal(lines.at(-1), "请到该终端选择；处理后 Worker 会自动继续。");
});

test("runWait：弹窗内容最多保留最后 15 行", async () => {
  const content = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n");
  const message = { ...noApprovalMessage, body: `running task "flow-238 review attempt=1 round=6"\nLast output:\n${content}` };
  const output = [];
  await runWait(238, waitOutputOptions([message], output));
  const lines = JSON.parse(output[0]).messages[0].notice.split("\n");
  assert.equal(lines.filter((line) => /^line \d+$/.test(line)).length, 15);
  assert.equal(lines.includes("line 5"), false);
  assert.equal(lines.includes("line 6"), true);
  assert.equal(lines.includes("line 20"), true);
});

test("runWait：冷却分支的 needs-input 也带 notice", async () => {
  const state = await trackedMkdtemp(path.join(os.tmpdir(), "needs-input-cooldown-"));
  const previous = process.env.XDG_STATE_HOME;
  const now = 1_700_000_000_000;
  const output = [];
  process.env.XDG_STATE_HOME = state;
  try {
    const markerFile = path.join(state, "orca-workflow", "github-cooldown.json");
    await fs.mkdir(path.dirname(markerFile), { recursive: true });
    await fs.writeFile(markerFile, `${JSON.stringify({ until: now + 30_000, level: 0, reason: "rate limit" })}\n`);
    await runWait(238, {
      tracker: { kind: "github" },
      waitMs: 60_000,
      check: async () => ({ type: "messages", messages: [approvalMessage] }),
      print: (line) => output.push(line),
      now: () => now,
      orca: async (command, args) => {
        if (command === "orchestration" && args[0] === "run-current") return {};
        throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
      },
    });
    const parsed = JSON.parse(output[0]);
    assert.equal(parsed.type, "messages");
    assert.equal(parsed.report, undefined);
    assert.match(parsed.messages[0].notice, /Flow #238 的 Worker 卡在确认弹窗，等你处理。/);
    assert.match(parsed.messages[0].notice, /请到该终端选择；处理后 Worker 会自动继续。/);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});
