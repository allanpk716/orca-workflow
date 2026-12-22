import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  flowStateDir,
  renderStatusText,
  renderWatch,
  runWatchLoop,
  runWait,
  statusModel,
  watchStatus,
  waitWithHumanTickets,
} from "../skills/flow/flowctl.mjs";
import { throttledInterval } from "../skills/flow/github-api.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

const testState = await trackedMkdtemp(path.join(os.tmpdir(), "github-throttle-state-"));
process.env.XDG_STATE_HOME = testState;

function emptyModel(throttle = null) {
  return {
    actions: [],
    running: [],
    unclaimed: { items: [], more: 0, mergeFirst: [], error: null },
    waiting: { items: [], more: 0, error: null },
    completed: [],
    cooldown: null,
    cache: null,
    throttle,
  };
}

test("throttledInterval uses the slowest low-quota bucket and returns null at or above 20%", () => {
  const now = 1_800_000_000_000;
  const budget = {
    version: 1,
    buckets: {
      core: { limit: 1000, remaining: 80, reset: now + 600_000, observedAt: now },
      graphql: { limit: 5000, remaining: 50, reset: now + 300_000, observedAt: now },
    },
    lastRoundCost: 15,
  };

  assert.equal(throttledInterval(60_000, {
    version: 1,
    buckets: { graphql: { limit: 5000, remaining: 1000, reset: now + 300_000, observedAt: now } },
    lastRoundCost: 15,
  }, () => now), null);
  assert.deepEqual(throttledInterval(60_000, budget, () => now), {
    intervalMs: 112_500,
    bucket: "core",
    percent: 8,
    resetAt: now + 600_000,
  });
  assert.equal(throttledInterval(60_000, { ...budget, lastRoundCost: 1 }, () => now).intervalMs, 60_000);
});

test("throttledInterval keeps a finite interval when quota is depleted", () => {
  const now = 1_800_000_000_000;
  const budget = {
    version: 1,
    buckets: {
      core: { limit: 1000, remaining: 0, reset: now + 600_000, observedAt: now },
    },
    lastRoundCost: 15,
  };

  assert.deepEqual(throttledInterval(60_000, budget, () => now), {
    intervalMs: 600_000,
    bucket: "core",
    percent: 0,
    resetAt: now + 600_000,
  });
  const expired = {
    version: 1,
    buckets: { core: { limit: 1000, remaining: 0, reset: now - 1, observedAt: now } },
    lastRoundCost: 15,
  };
  assert.equal(throttledInterval(60_000, expired, () => now), null);
});

test("throttledInterval ignores a low quota bucket whose reset has passed", () => {
  const now = 1_800_000_000_000;
  const budget = {
    version: 1,
    buckets: {
      core: { limit: 1000, remaining: 900, reset: now + 600_000, observedAt: now },
      graphql: { limit: 5000, remaining: 120, reset: now - 7_200_000, observedAt: now },
    },
    lastRoundCost: 15,
  };

  assert.equal(throttledInterval(60_000, budget, () => now), null);
});

test("renderStatusText shows the shared throttle line and uses seconds under one minute", () => {
  const resetAt = new Date(2026, 11, 22, 14, 5).getTime();
  const now = resetAt - 15 * 60_000;
  const model = emptyModel({ bucket: "graphql", percent: 12, resetAt, intervalMs: 180_000 });

  assert.deepEqual(renderStatusText(model, { now: () => now }), [
    "GitHub 额度偏低（graphql 剩 12%，14:05 重置），刷新放慢到每 3 分钟",
    "无需操作",
  ]);
  assert.deepEqual(renderStatusText(emptyModel({ ...model.throttle, intervalMs: 45_000 }), { now: () => now }), [
    "GitHub 额度偏低（graphql 剩 12%，14:05 重置），刷新放慢到每 45 秒",
    "无需操作",
  ]);
});

test("renderWatch shows throttle at the banner position and cooldown replaces it", () => {
  const resetAt = new Date(2026, 11, 22, 14, 5).getTime();
  const now = resetAt - 15 * 60_000;
  const throttle = { bucket: "graphql", percent: 12, resetAt, intervalMs: 180_000 };
  const message = "GitHub 额度偏低（graphql 剩 12%，14:05 重置），刷新放慢到每 3 分钟";

  assert.equal(renderWatch(emptyModel(throttle), { now, color: false, columns: 40 })[0], message);

  const withCooldown = renderWatch({ ...emptyModel(throttle), cooldown: { until: resetAt } }, {
    now,
    color: false,
    columns: 40,
  });

  assert.equal(withCooldown[0], "GitHub 限流冷却中，14:05 恢复");
  assert.equal(withCooldown.includes(message), false);
});

test("waitWithHumanTickets uses the throttled interval for human-ticket polls", async () => {
  let now = 0;
  const checks = [];
  const sleeps = [];
  const result = await waitWithHumanTickets({
    humanTickets: [63],
    timeoutMs: 400_000,
    pollIntervalMs: 180_000,
    check: async (segmentMs) => {
      checks.push(segmentMs);
      return { type: "timeout" };
    },
    checkTickets: async () => [{ number: 63, state: "open" }],
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    now: () => now,
  });

  assert.deepEqual(result, { type: "timeout" });
  assert.deepEqual(checks, [180_000, 180_000, 40_000]);
  assert.deepEqual(sleeps, [180_000, 180_000, 40_000]);
});

test("runWait derives the human-ticket poll interval from the GitHub budget", async () => {
  const now = 1_800_000_000_000;
  await fs.mkdir(flowStateDir(), { recursive: true });
  await fs.writeFile(path.join(flowStateDir(), "github-budget.json"), `${JSON.stringify({
    version: 1,
    buckets: {
      core: { limit: 1000, remaining: 80, reset: now + 600_000, observedAt: now },
    },
    lastRoundCost: 15,
  })}\n`);
  const waitOptions = [];

  await runWait(42, {
    tracker: { kind: "github" },
    view: async () => ({ comments: [{ body: `<!-- flow:progress reported=${now} stages= -->` }] }),
    readRoutes: async () => ({ routes: { reportInterval: "30m" } }),
    wait: async (options) => {
      waitOptions.push(options);
      return { type: "timeout" };
    },
    print: () => {},
    now: () => now,
    worktree: "/worktrees/flow-42",
  });

  assert.equal(waitOptions.length, 1);
  assert.equal(waitOptions[0].pollIntervalMs, 112_500);
});

test("runWatchLoop sleeps for the throttled Watch interval", async () => {
  const now = 1_800_000_000_000;
  await fs.writeFile(path.join(flowStateDir(), "github-budget.json"), `${JSON.stringify({
    version: 1,
    buckets: {
      core: { limit: 1000, remaining: 80, reset: now + 600_000, observedAt: now },
    },
    lastRoundCost: 15,
  })}\n`);
  const sleeps = [];

  await assert.rejects(() => runWatchLoop({
    readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
    status: async () => [],
    sleep: async (ms) => {
      sleeps.push(ms);
      if (sleeps.length === 2) throw new Error("stop test");
    },
    print: () => {},
    now: () => now,
  }), /stop test/);

  assert.deepEqual(sleeps, [112_500, 112_500]);
});

test("runWatchLoop sleeps until reset instead of spinning when quota is depleted", async () => {
  const now = 1_800_000_000_000;
  await fs.writeFile(path.join(flowStateDir(), "github-budget.json"), `${JSON.stringify({
    version: 1,
    buckets: {
      core: { limit: 1000, remaining: 0, reset: now + 600_000, observedAt: now },
    },
    lastRoundCost: 15,
  })}\n`);
  const sleeps = [];

  await assert.rejects(() => runWatchLoop({
    readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
    status: async () => [],
    sleep: async (ms) => {
      assert.ok(Number.isFinite(ms));
      assert.ok(ms >= 60_000);
      sleeps.push(ms);
      if (sleeps.length === 2) throw new Error("stop test");
    },
    print: () => {},
    now: () => now,
  }), /stop test/);

  assert.deepEqual(sleeps, [600_000, 600_000]);
});

test("runWait resets the GitHub tracker round before checking human tickets", async () => {
  const resetCalls = [];
  const tracker = {
    kind: "github",
    resetRound: async () => {
      resetCalls.push("reset");
    },
    listTickets: async () => [{ number: 63, state: "OPEN" }],
  };

  await runWait(42, {
    tracker,
    view: async () => ({
      comments: [
        { body: "<!-- flow:progress reported=1000 stages= -->" },
        { body: "<!-- flow:await-human tickets=63 -->" },
      ],
    }),
    readRoutes: async () => ({ routes: { reportInterval: "30m" } }),
    wait: async (options) => {
      assert.deepEqual(await options.checkTickets([63]), [{
        number: 63,
        state: "open",
        skipped: false,
        human: false,
        blockedBy: [],
      }]);
      return { type: "timeout" };
    },
    print: () => {},
    now: () => 1_000,
    worktree: "/worktrees/flow-42",
  });

  assert.deepEqual(resetCalls, ["reset"]);
});

test("statusModel and Watch fill model.throttle from the shared budget", async () => {
  // 用本地时间构造（UTC+8 下与 1_800_000_000_000 同一时刻）：时钟断言 16:10 依赖
  // toLocaleTimeString 的本地时区渲染，纪元常量在 UTC CI 上会漂成 08:10。
  const now = new Date(2027, 0, 15, 16, 0).getTime();
  const resetAt = now + 600_000;
  await fs.writeFile(path.join(flowStateDir(), "github-budget.json"), `${JSON.stringify({
    version: 1,
    buckets: {
      core: { limit: 1000, remaining: 80, reset: resetAt, observedAt: now },
    },
    lastRoundCost: 15,
  })}\n`);
  const commonDir = await trackedMkdtemp(path.join(os.tmpdir(), "github-throttle-common-"));
  const options = {
    tracker: { kind: "github", listIssues: async () => [] },
    trackerSetting: { kind: "github", scope: "global" },
    git: async (args) => args[0] === "rev-parse" && args[1] === "--git-common-dir" ? `${commonDir}\n` : "",
    orca: async () => ({}),
    cleanup: false,
    readRoutes: async () => ({ routes: { watchInterval: "60s" } }),
    now: () => now,
  };

  const model = await statusModel(options);
  assert.deepEqual(model.throttle, {
    intervalMs: 112_500,
    bucket: "core",
    percent: 8,
    resetAt,
  });
  assert.equal(
    renderStatusText(model, { now: () => now })[0],
    "GitHub 额度偏低（core 剩 8%，16:10 重置），刷新放慢到每 2 分钟",
  );

  const lines = await watchStatus({ ...options, stdout: { isTTY: false, columns: 40 } });
  assert.equal(lines[0], "GitHub 额度偏低（core 剩 8%，16:10 重置），刷新放慢到每 2 分钟");
});
