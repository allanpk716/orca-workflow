import assert from "node:assert/strict";
import test from "node:test";

import { retryTransient, TRANSIENT_ORCA_RE } from "../skills/flow/flowctl.mjs";

const run = (overrides = {}) => ({ stdout: "", stderr: "", code: 0, signal: null, error: null, ...overrides });
const transientFailure = () => run({ code: 1, stderr: "orchestration read failed: previous worker still exiting" });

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
