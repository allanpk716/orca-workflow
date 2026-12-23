import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { retryTransient, runWait, TRANSIENT_ORCA_RE } from "../skills/flow/flowctl.mjs";
import { trackedMkdtemp, trackedMkdtempSync } from "./helpers/tempdir.mjs";

const run = (overrides = {}) => ({ stdout: "", stderr: "", code: 0, signal: null, error: null, ...overrides });
const transientFailure = () => run({ code: 1, stderr: "orchestration read failed: previous worker still exiting" });
const testState = await trackedMkdtemp(join(tmpdir(), "wait-retry-state-"));
process.env.XDG_STATE_HOME = testState;

function recorder(runs) {
  const calls = [];
  const sleeps = [];
  const queue = [...runs];
  return {
    attempt: async () => {
      const result = queue.shift();
      calls.push(result);
      return result;
    },
    calls,
    sleeps,
    sleep: async (ms) => { sleeps.push(ms); },
  };
}

test("retryTransient：临时错误一次后重试成功", async () => {
  const failure = transientFailure();
  const success = run({ stdout: '{"ok":true}' });
  const recorded = recorder([failure, success]);
  assert.match(failure.stderr, TRANSIENT_ORCA_RE);

  const result = await retryTransient(recorded.attempt, undefined, recorded.sleep);

  assert.equal(result, success);
  assert.equal(recorded.calls.length, 2);
  assert.deepEqual(recorded.sleeps, [1000]);
});

test("retryTransient：一直临时错误时用完 5 次调用后返回最后一次失败", async () => {
  const runs = Array.from({ length: 5 }, transientFailure);
  const recorded = recorder(runs);

  const result = await retryTransient(recorded.attempt, undefined, recorded.sleep);

  assert.equal(result, runs.at(-1));
  assert.equal(recorded.calls.length, 5);
  assert.deepEqual(recorded.sleeps, [1000, 2000, 4000, 8000]);
});

test("retryTransient：非临时错误立即返回，不重试", async () => {
  const failure = run({ code: 1, stderr: "orchestration read failed: worker spawn failed" });
  const recorded = recorder([failure]);
  assert.doesNotMatch(failure.stderr, TRANSIENT_ORCA_RE);

  const result = await retryTransient(recorded.attempt, undefined, recorded.sleep);

  assert.equal(result, failure);
  assert.equal(recorded.calls.length, 1);
  assert.deepEqual(recorded.sleeps, []);
});

test("retryTransient：首次成功时不等待", async () => {
  const success = run({ stdout: '{"result":{"messages":[]}}' });
  const recorded = recorder([success]);

  const result = await retryTransient(recorded.attempt, undefined, recorded.sleep);

  assert.equal(result, success);
  assert.equal(recorded.calls.length, 1);
  assert.deepEqual(recorded.sleeps, []);
});

test("runWait：冷却中不读 GitHub，只用 Orca 等到恢复时间", async () => {
  const state = await trackedMkdtemp(join(tmpdir(), "wait-cooldown-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const now = { value: new Date(2026, 11, 22, 12, 0).getTime() };
  const until = now.value + 30_000;
  const output = [];
  const checks = [];
  try {
    const markerFile = join(state, "orca-workflow", "github-cooldown.json");
    mkdirSync(dirname(markerFile), { recursive: true });
    writeFileSync(markerFile, `${JSON.stringify({ until, level: 0, reason: "GraphQL: API rate limit exceeded" })}\n`);
    await runWait(7, {
      view: async () => {
        throw new Error("view must not run during cooldown");
      },
      readRoutes: async () => {
        throw new Error("routes must not run during cooldown");
      },
      check: async (timeoutMs) => {
        checks.push(timeoutMs);
        return { type: "timeout" };
      },
      print: (line) => output.push(line),
      now: () => now.value,
    });

    assert.deepEqual(checks, [30_000]);
    assert.deepEqual(output, [JSON.stringify({ type: "timeout" })]);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("runWait：冷却等待期间收到 Orca 消息时照常返回", async () => {
  const state = await trackedMkdtemp(join(tmpdir(), "wait-cooldown-message-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const now = { value: new Date(2026, 11, 22, 12, 0).getTime() };
  const until = now.value + 30_000;
  const output = [];
  try {
    const markerFile = join(state, "orca-workflow", "github-cooldown.json");
    mkdirSync(dirname(markerFile), { recursive: true });
    writeFileSync(markerFile, `${JSON.stringify({ until, level: 0, reason: "GraphQL: API rate limit exceeded" })}\n`);
    const messages = [{ id: "msg_1", body: "worker done" }];
    await runWait(7, {
      view: async () => {
        throw new Error("view must not run during cooldown");
      },
      check: async () => ({ type: "messages", messages }),
      print: (line) => output.push(line),
      now: () => now.value,
    });

    assert.deepEqual(output, [JSON.stringify({ type: "messages", messages })]);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("runWait：文件模式不受整机 GitHub 冷却影响", async () => {
  const state = await trackedMkdtemp(join(tmpdir(), "wait-cooldown-files-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const now = new Date(2026, 11, 22, 12, 0).getTime();
  const until = now + 30_000;
  const output = [];
  const checks = [];
  try {
    const markerFile = join(state, "orca-workflow", "github-cooldown.json");
    mkdirSync(dirname(markerFile), { recursive: true });
    writeFileSync(markerFile, `${JSON.stringify({ until, level: 0, reason: "GraphQL: API rate limit exceeded" })}\n`);
    let viewed = false;
    await runWait(7, {
      tracker: { kind: "files" },
      view: async () => {
        viewed = true;
        return { comments: [{ body: `<!-- flow:progress reported=${now - 1_800_000} stages= -->` }] };
      },
      readRoutes: async () => ({ routes: { reportInterval: "30m" } }),
      progress: async () => "progress report",
      check: async (timeoutMs) => {
        checks.push(timeoutMs);
        return { type: "timeout" };
      },
      print: (line) => output.push(line),
      now: () => now,
    });

    assert.equal(viewed, true);
    assert.deepEqual(checks, []);
    assert.deepEqual(output, [JSON.stringify({ type: "report_due", report: "progress report" })]);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("runWait：waitMs 限制普通等待时长", async () => {
  const output = [];
  const checks = [];
  const now = 1_700_000_000_000;
  await runWait(7, {
    tracker: { kind: "files" },
    view: async () => ({
      comments: [{ body: `<!-- flow:progress reported=${now - 60_000} stages= -->` }],
    }),
    readRoutes: async () => ({ routes: { reportInterval: "30m" } }),
    progress: async () => "progress report",
    waitMs: 60_000,
    check: async (timeoutMs) => {
      checks.push(timeoutMs);
      return { type: "timeout" };
    },
    print: (line) => output.push(line),
    now: () => now,
  });

  assert.deepEqual(checks, [60_000]);
  assert.deepEqual(output, [JSON.stringify({ type: "timeout" })]);
});

test("runWait：waitMs 也限制限流冷却等待时长", async () => {
  const state = await trackedMkdtemp(join(tmpdir(), "wait-wait-ms-cooldown-"));
  const previous = process.env.XDG_STATE_HOME;
  const now = 1_700_000_000_000;
  const output = [];
  const checks = [];
  process.env.XDG_STATE_HOME = state;
  try {
    const markerFile = join(state, "orca-workflow", "github-cooldown.json");
    mkdirSync(dirname(markerFile), { recursive: true });
    writeFileSync(markerFile, `${JSON.stringify({ until: now + 30 * 60_000, level: 0, reason: "rate limit" })}\n`);
    await runWait(7, {
      tracker: { kind: "github" },
      waitMs: 60_000,
      check: async (timeoutMs) => {
        checks.push(timeoutMs);
        return { type: "timeout" };
      },
      print: (line) => output.push(line),
      now: () => now,
    });

    assert.deepEqual(checks, [60_000]);
    assert.deepEqual(output, [JSON.stringify({ type: "timeout" })]);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});

test("flowctl CLI：冷却错误只输出一行文案并退出 75", () => {
  const state = trackedMkdtempSync(join(tmpdir(), "wait-cooldown-cli-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  // until 取未来时间，期望文案按本地时区动态生成，避免写死日期过期后测试失效。
  const cooldownUntil = new Date(Date.now() + 3_600_000);
  const until = cooldownUntil.getTime();
  const hhmm = `${String(cooldownUntil.getHours()).padStart(2, "0")}:${String(cooldownUntil.getMinutes()).padStart(2, "0")}`;
  try {
    const markerFile = join(state, "orca-workflow", "github-cooldown.json");
    mkdirSync(dirname(markerFile), { recursive: true });
    writeFileSync(markerFile, `${JSON.stringify({ until, level: 0, reason: "GraphQL: API rate limit exceeded" })}\n`);
    // 子进程的 tracker 选择读 git config；注入隔离的 global 配置，不依赖本机是否选过 Tracker。
    const gitConfig = join(state, "git-config");
    writeFileSync(gitConfig, "[flow]\n\ttracker = github\n");
    const flowctl = fileURLToPath(new URL("../skills/flow/flowctl.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [flowctl, "issue", "show", "7"], {
      cwd: state,
      encoding: "utf8",
      env: {
        ...process.env,
        XDG_STATE_HOME: state,
        GIT_CONFIG_GLOBAL: gitConfig,
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    });

    assert.equal(result.status, 75);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `GitHub 限流冷却中，至 ${hhmm} 恢复\n`);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  }
});
