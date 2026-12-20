import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { collectStatus, flowState, switchTerminal, unclaimedIssues } from "../skills/flow/flowctl.mjs";

function json(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
}

const runList = json("orca-run-list-flow.json"), runShow = json("orca-run-show-flow.json");
const terminalList = json("orca-terminal-list-flow.json");

function issue(number, overrides = {}) {
  return {
    number, title: `Issue ${number}`, url: `https://example.test/issues/${number}`, labels: [],
    ...overrides,
  };
}

function makeStatusIo({
  active = [], ready = [], views = {}, summaries = {}, unclaimed = [], gates = {},
} = {}) {
  const calls = [];
  const dynamicRunList = {
    runs: [
      { id: "run_7", objective: "flow-7: Fix greeting output" },
      { id: "run_8", objective: "flow-8: Second Flow" },
    ],
  };
  const terminals = {
    terminals: [
      { handle: "term_coord", worktreePath: "/worktrees/flow-7", verdict: "live" },
      { handle: "term_8", worktreePath: "/worktrees/flow-8", verdict: "live" },
    ],
  };
  const orca = async (command, args) => {
    calls.push({ tool: "orca", command, args });
    if (command === "orchestration" && args[0] === "run-list") return dynamicRunList;
    if (command === "orchestration" && args[0] === "run-show") {
      return { run: { coordinator_handle: args[2] === "run_7" ? "term_coord" : "term_8" } };
    }
    if (command === "terminal" && args[0] === "list") return terminals;
    if (command === "orchestration" && args[0] === "gate-list") return { gates: gates[args[2]] ?? [] };
    return {};
  };
  const gh = async (args) => {
    calls.push({ tool: "gh", command: args[0], args });
    if (args[0] === "issue" && args[1] === "list") return JSON.stringify(args[5] === "flow:ready" ? ready : active);
    if (args[0] === "issue" && args[1] === "view") {
      const id = Number(args[2]);
      return JSON.stringify(views[id] ?? issue(id, { labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] }));
    }
    if (args[0] === "api" && String(args[1]).startsWith("repos/")) {
      const id = Number(String(args[1]).split("/").at(-1));
      if (summaries[id] instanceof Error) throw summaries[id];
      return JSON.stringify(summaries[id] ?? { completed: 4, total: 14 });
    }
    if (args[0] === "api" && args[1] === "graphql") {
      if (args.some((arg) => arg.startsWith("number="))) return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [] } } } } });
      if (unclaimed instanceof Error) throw unclaimed;
      return JSON.stringify({ data: { repository: { issues: { nodes: unclaimed, pageInfo: { hasNextPage: false, endCursor: null } } } } });
    }
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify([]);
    return "";
  };
  const git = async (args) => {
    calls.push({ tool: "git", command: args[0], args });
    if (args[0] === "worktree" && args[1] === "list") {
      return "worktree /worktrees/flow-7\nbranch refs/heads/flow-7\nworktree /worktrees/flow-8\nbranch refs/heads/flow-8\n";
    }
    return "";
  };
  return { calls, orca, gh, git };
}

const flow = { id: 7, kind: "fix", status: "ready", stage: "pr", title: "Fix greeting output" };

test("flowState covers every user-visible next-step state", () => {
  const pr = (overrides = {}) => ({
    state: "OPEN", url: "https://example.test/pull/9", isDraft: false,
    mergeable: "MERGEABLE",
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.test/9" }],
    ...overrides,
  });
  assert.deepEqual(flowState(flow, { pr: pr() }).steps, [
    { text: "#7 PR 待合并，CI 绿 → /flow merge 7", command: "/flow merge 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.test/failed" }] }) }).steps, [
    { text: "#7 PR CI 失败 → https://ci.test/failed", link: "https://ci.test/failed" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://ci.test/running" }] }) }).steps, [
    { text: "#7 PR CI 进行中 → https://ci.test/running", link: "https://ci.test/running" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ statusCheckRollup: [
    { status: "IN_PROGRESS", conclusion: null, detailsUrl: "https://ci.test/running" },
    { status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.test/failed" },
  ] }) }).steps, [
    { text: "#7 PR CI 失败 → https://ci.test/failed", link: "https://ci.test/failed" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ isDraft: true }) }).steps, [
    { text: "#7 PR 是 draft → 先标记 ready：https://example.test/pull/9", link: "https://example.test/pull/9" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ mergeable: "CONFLICTING" }) }).steps, [
    { text: "#7 PR 与 main 冲突 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState({ ...flow, baseBranch: "master" }, { pr: pr({ mergeable: "CONFLICTING" }) }).steps, [
    { text: "#7 PR 与 master 冲突 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ mergeable: "UNKNOWN" }) }).steps, [
    { text: "#7 PR 合并状态检查中，稍后再看" },
  ]);
  assert.deepEqual(flowState(flow, { pr: pr({ mergeable: undefined }) }).steps, [
    { text: "#7 PR 合并状态检查中，稍后再看" },
  ]);

  const active = { ...flow, status: "active", stage: "implement" };
  assert.deepEqual(flowState(active, { coordinatorOnline: true }).steps, []);
  assert.deepEqual(flowState(active, { coordinatorOnline: false }).steps, [
    { text: "#7 已中断 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(active, {
    coordinatorOnline: true, coordinatorHandle: "term_coord", pendingGate: { question: "合并前确认" },
  }).steps, [
    { text: "#7 待决 Gate：合并前确认 → 到 Coordinator 标签页回答（/flow switch term_coord）", command: "/flow switch term_coord" },
  ]);
  assert.deepEqual(flowState(active, { pendingGate: { question: "合并前确认" } }).steps, [
    { text: "#7 已中断 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(active, { coordinatorOnline: true, humanTickets: [{ number: 12, state: "open", url: "https://example.test/issues/12" }] }).steps, [
    { text: "#7 等人工票 #12 → https://example.test/issues/12，做完关票即可", link: "https://example.test/issues/12" },
  ]);
  const design = { ...active, stage: "design", status: "active" };
  assert.deepEqual(flowState(design, { designSessionHandle: "term_design" }).steps, [
    { text: "#7 讨论中 → 到 Design session 标签页参与（/flow switch term_design）", command: "/flow switch term_design" },
  ]);
  assert.deepEqual(flowState(design, { coordinatorOnline: true }).steps, [
  ]);
  assert.deepEqual(flowState(design, {
    coordinatorOnline: true, coordinatorHandle: "term_coord", pendingGate: { question: "合并前确认" },
  }).steps, [
    { text: "#7 待决 Gate：合并前确认 → 到 Coordinator 标签页回答（/flow switch term_coord）", command: "/flow switch term_coord" },
  ]);

  assert.deepEqual(flowState(flow, { pr: { state: "CLOSED" } }).steps, [
    { text: "#7 PR 已关闭未合并 → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: null }).steps, [
    { text: "#7 未找到 PR → /flow resume 7", command: "/flow resume 7" },
  ]);
  assert.deepEqual(flowState(flow, { pr: { state: "MERGED" } }).steps, [
    { text: "#7 已合并，未清理 → /flow", command: "/flow" },
  ]);
  assert.deepEqual(flowState(flow, { pr: { state: "MERGED" }, cleanup: { error: "删除远程分支：protected branch" } }).steps, [
    { text: "#7 已合并，清理失败：删除远程分支：protected branch → /flow", command: "/flow" },
  ]);
  assert.deepEqual(flowState({ ...flow, status: "stopped" }, {}).steps, []);
});

test("switchTerminal asks Orca to switch to the exact handle", async () => {
  const calls = [];
  const orca = async (command, args) => {
    calls.push([command, ...args]);
    return { ok: true };
  };
  assert.equal(await switchTerminal("term_coord", { orca }), "已切换到标签页 term_coord");
  assert.deepEqual(calls, [["terminal", "switch", "--terminal", "term_coord", "--json"]]);
  await assert.rejects(() => switchTerminal("", { orca }), /usage: flowctl switch <handle>/);
});

test("unclaimedIssues excludes Flow and child issues, marks triage, and caps at ten", () => {
  const rows = Array.from({ length: 12 }, (_, index) => issue(101 + index));
  rows.push(issue(113, { parent: { number: 7 } }));
  rows.push(issue(114, { labels: [{ name: "flow:fix" }] }));
  rows[3].labels = { nodes: [{ name: "needs-triage" }] };
  rows.at(-1).labels = { nodes: [{ name: "flow:fix" }] };
  const result = unclaimedIssues(rows);
  assert.equal(result.items.length, 10);
  assert.equal(result.more, 2);
  assert.deepEqual(result.items[3], { text: "#104 Issue 104（待分诊） → /flow #104", command: "/flow #104" });
});

test("collectStatus renders no-op, running Flows, numbering, and unclaimed issues", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const secondFlow = issue(8, { title: "Second Flow", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:review" }] });
  const io = makeStatusIo({ active: [secondFlow, activeFlow] });
  assert.deepEqual(await collectStatus(io), [
    "无需操作",
    "运行中：#7 stage:implement 票 4/14、#8 stage:review 票 4/14",
  ]);

  const rows = Array.from({ length: 12 }, (_, index) => issue(101 + index));
  rows[3].labels = [{ name: "needs-triage" }];
  const empty = makeStatusIo({ unclaimed: rows });
  assert.deepEqual(await collectStatus(empty), [
    "未接手 issue：",
    "1. #101 Issue 101 → /flow #101",
    "2. #102 Issue 102 → /flow #102",
    "3. #103 Issue 103 → /flow #103",
    "4. #104 Issue 104（待分诊） → /flow #104",
    "5. #105 Issue 105 → /flow #105",
    "6. #106 Issue 106 → /flow #106",
    "7. #107 Issue 107 → /flow #107",
    "8. #108 Issue 108 → /flow #108",
    "9. #109 Issue 109 → /flow #109",
    "10. #110 Issue 110 → /flow #110",
    "另有 2 个",
  ]);
});

test("collectStatus keeps other Flows visible when one Flow query fails", async () => {
  const failed = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const running = issue(8, { title: "Second Flow", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:review" }] });
  const io = makeStatusIo({ active: [failed, running], summaries: { 7: new Error("boom"), 8: { completed: 1, total: 2 } } });
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "#7 Fix greeting output 查询失败：boom",
    "运行中：#8 stage:review 票 1/2",
  ]);
});

test("collectStatus isolates an unclaimed-issue query failure", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const io = makeStatusIo({ active: [activeFlow], unclaimed: new Error("GraphQL timeout") });
  assert.deepEqual(await collectStatus(io), [
    "运行中：#7 stage:implement 票 4/14",
    "未接手 issue：",
    "查询失败：GraphQL timeout",
  ]);
});

test("collectStatus finds pending Gates outside the current Run", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const io = makeStatusIo({ active: [activeFlow], gates: { run_7: [{ id: "gate_1", question: "合并前确认" }] } });
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 待决 Gate：合并前确认 → 到 Coordinator 标签页回答（/flow switch term_coord）",
  ]);
  assert.equal(io.calls.some((call) => call.tool === "orca" && call.args.includes("run-current")), false);
  assert.deepEqual(io.calls.filter((call) => call.tool === "orca" && call.args[0] === "gate-list").map((call) => call.args[2]), ["run_7"]);
});

test("collectStatus ignores pending Gates from Runs without a live Coordinator", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const io = makeStatusIo({ active: [activeFlow] });
  const original = io.orca;
  io.orca = async (command, args) => {
    io.calls.push({ tool: "orca", command, args });
    if (command === "orchestration" && args[0] === "run-list") {
      return { runs: [
        { id: "run_old", objective: "flow-7: Old Run" },
        { id: "run_new", objective: "flow-7: New Run" },
      ] };
    }
    if (command === "orchestration" && args[0] === "run-show") {
      return { run: { id: args[2], coordinator_handle: args[2] === "run_old" ? "term_old" : "term_new" } };
    }
    if (command === "terminal" && args[0] === "list") {
      return { terminals: [{ handle: "term_new", verdict: "live" }] };
    }
    if (command === "orchestration" && args[0] === "gate-list") {
      return { gates: args[2] === "run_old" ? [{ id: "gate_old", question: "旧 Gate" }] : [] };
    }
    return original(command, args);
  };
  assert.deepEqual(await collectStatus(io), ["无需操作", "运行中：#7 stage:implement 票 4/14"]);
  assert.deepEqual(io.calls.filter((call) => call.tool === "orca" && call.args[0] === "gate-list").map((call) => call.args[2]), ["run_new"]);
});

test("collectStatus keeps human-ticket links only", async () => {
  const activeFlow = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:implement" }] });
  const view = { ...activeFlow, body: "", comments: [{ body: "<!-- flow:await-human tickets=12 -->", createdAt: "2026-12-20T00:00:00Z" }] };
  const io = makeStatusIo({ active: [activeFlow], views: { 7: view } });
  const originalGh = io.gh;
  io.gh = async (args) => {
    if (args[0] === "api" && args[1] === "graphql" && args.some((arg) => arg.startsWith("number="))) {
      return JSON.stringify({ data: { repository: { issue: { subIssues: { nodes: [{ number: 12, state: "OPEN", url: "https://example.test/issues/12" }] } } } } });
    }
    return originalGh(args);
  };
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 等人工票 #12 → https://example.test/issues/12，做完关票即可",
  ]);
});

test("collectStatus switches to a live Design session", async () => {
  const activeFlow = issue(7, { title: "Add feature", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:design" }] });
  const view = { ...activeFlow, body: "", comments: [{ body: "<!-- flow:design-session handle=term_design reason=initial -->" }] };
  const io = makeStatusIo({ active: [activeFlow], views: { 7: view } });
  io.orca = async (command, args) => {
    if (command === "terminal" && args[0] === "list") {
      return { terminals: [{ handle: "term_coord", verdict: "live" }, { handle: "term_design", verdict: "live" }] };
    }
    const original = makeStatusIo({ active: [activeFlow], views: { 7: view } }).orca;
    return original(command, args);
  };
  assert.deepEqual(await collectStatus(io), [
    "需要你处理：",
    "1. #7 讨论中 → 到 Design session 标签页参与（/flow switch term_design）",
  ]);
});

test("collectStatus treats a design gap with a live Coordinator as running", async () => {
  const activeFlow = issue(7, { title: "Add feature", labels: [{ name: "flow:feature" }, { name: "flow:active" }, { name: "stage:design" }] });
  const io = makeStatusIo({ active: [activeFlow] });
  assert.deepEqual(await collectStatus(io), ["无需操作", "运行中：#7 stage:design 票 4/14"]);
});

test("collectStatus still cleans up a merged Flow and reports the result", async () => {
  const ready = issue(7, { title: "Fix greeting output", labels: [{ name: "flow:fix" }, { name: "flow:ready" }, { name: "stage:pr" }] });
  const io = makeStatusIo({ ready: [ready], summaries: { 7: { completed: 4, total: 14 } } });
  const originalGh = io.gh, originalGit = io.git;
  io.gh = async (args) => {
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify([{ number: 9, url: "https://example.test/pull/9", state: "MERGED" }]);
    return originalGh(args);
  };
  io.git = async (args) => {
    if (args[0] === "branch" && args[1] === "--list") return "flow-7\n";
    return originalGit(args);
  };
  assert.deepEqual(await collectStatus(io), [
    "无需操作",
    "#7  fix  Fix greeting output  stage:pr  票 4/14  已合并，已清理（flow:done，issue 已关闭）",
  ]);
  const commands = io.calls.map(({ tool, command, args }) => {
    const rest = tool === "gh" || tool === "git" ? args.slice(1) : args;
    return `${tool} ${command ?? ""} ${rest.join(" ")}`.replace(/\s+/g, " ").trim();
  });
  assert.deepEqual(commands.filter((text) => /worktree rm|branch -D|push origin|issue edit|issue close/.test(text)), [
    "orca worktree rm --worktree path:/worktrees/flow-7 --json",
    "git branch -D flow-7",
    "git push origin --delete flow-7",
    "gh issue edit 7 --add-label flow:done --remove-label flow:ready",
    "gh issue close 7",
  ]);
});

test("skill and README document numbered execution and the recommended workflow", () => {
  const skill = readFileSync(new URL("../skills/flow/SKILL.md", import.meta.url), "utf8");
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(skill, /show the Next steps list/);
  assert.match(skill, /execute the\s+command shown on that exact numbered line/);
  assert.match(skill, /flowctl\.mjs switch <handle>/);
  assert.match(readme, /## Recommended workflow/);
  assert.match(readme, /\| `\/flow` \| Show Next steps/);
  assert.match(readme, /\| `\/flow watch`, `\/flow stop watch` \|/);
});
