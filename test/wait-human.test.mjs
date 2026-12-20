import assert from "node:assert/strict";
import test from "node:test";

import { HUMAN_TICKET_POLL_MS, waitWithHumanTickets } from "../skills/flow/flowctl.mjs";

test("waitWithHumanTickets：人工票分段后关闭，提前返回 human_ticket_closed", async () => {
  let now = 0;
  const checks = [];
  const ticketChecks = [];
  const sleeps = [];
  const result = await waitWithHumanTickets({
    humanTickets: [63, 64],
    timeoutMs: 150_000,
    check: async (timeoutMs) => {
      checks.push(timeoutMs);
      return { type: "timeout" };
    },
    checkTickets: async () => {
      const state = ticketChecks.length === 0 ? "open" : "closed";
      ticketChecks.push(state);
      return [
        { number: 63, state },
        { number: 64, state: "open" },
      ];
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    now: () => now,
  });

  assert.deepEqual(result, { type: "timeout", reason: "human_ticket_closed" });
  assert.deepEqual(checks, [HUMAN_TICKET_POLL_MS, HUMAN_TICKET_POLL_MS]);
  assert.deepEqual(ticketChecks, ["open", "closed"]);
  assert.deepEqual(sleeps, [HUMAN_TICKET_POLL_MS]);
});

test("waitWithHumanTickets：期间有消息时立即返回 messages，不查票", async () => {
  const checks = [];
  const ticketChecks = [];
  const result = await waitWithHumanTickets({
    humanTickets: [63],
    timeoutMs: 150_000,
    check: async (timeoutMs) => {
      checks.push(timeoutMs);
      return { type: "messages", messages: [{ id: "msg_1" }] };
    },
    checkTickets: async () => {
      ticketChecks.push("called");
      return [];
    },
  });

  assert.deepEqual(result, { type: "messages", messages: [{ id: "msg_1" }] });
  assert.deepEqual(checks, [HUMAN_TICKET_POLL_MS]);
  assert.deepEqual(ticketChecks, []);
});

test("waitWithHumanTickets：查票出错时继续分段等待", async () => {
  let now = 0;
  const checks = [];
  const ticketChecks = [];
  const sleeps = [];
  const result = await waitWithHumanTickets({
    humanTickets: [63],
    timeoutMs: 150_000,
    check: async (timeoutMs) => {
      checks.push(timeoutMs);
      return { type: "timeout" };
    },
    checkTickets: async () => {
      ticketChecks.push(ticketChecks.length);
      throw new Error("GitHub timeout");
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    now: () => now,
  });

  assert.deepEqual(result, { type: "timeout" });
  assert.deepEqual(checks, [60_000, 60_000, 30_000]);
  assert.equal(ticketChecks.length, 3);
  assert.deepEqual(sleeps, [60_000, 60_000, 30_000]);
});

test("waitWithHumanTickets：check 自己消耗时间时不额外 sleep", async () => {
  let now = 0;
  const checks = [];
  const sleeps = [];
  const result = await waitWithHumanTickets({
    humanTickets: [63],
    timeoutMs: 150_000,
    check: async (timeoutMs) => {
      checks.push(timeoutMs);
      now += timeoutMs;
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
  assert.deepEqual(checks, [60_000, 60_000, 30_000]);
  assert.deepEqual(sleeps, [0, 0, 0]);
});

test("waitWithHumanTickets：没有开着的人工票时只调用一次 check，不查票", async () => {
  const checks = [];
  const ticketChecks = [];
  const result = await waitWithHumanTickets({
    humanTickets: [],
    timeoutMs: 150_000,
    check: async (timeoutMs) => {
      checks.push(timeoutMs);
      return { type: "timeout" };
    },
    checkTickets: async () => {
      ticketChecks.push("called");
      return [];
    },
  });

  assert.deepEqual(result, { type: "timeout" });
  assert.deepEqual(checks, [150_000]);
  assert.deepEqual(ticketChecks, []);
});
