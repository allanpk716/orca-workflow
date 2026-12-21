import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  DIAGNOSIS_MARKER,
  decideNext,
  designState,
  dispatchTemplateValues,
  flowFromIssue,
  parseReviewMarkers,
  parseRoutes,
  parseWorkerCommits,
  renderDispatchSpec,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

const routes = parseRoutes(ROUTE_TABLE_TEXT);

function renderStage(name, action) {
  const issue = { url: "https://example.test/issues/52" };
  return renderDispatchSpec(
    readFileSync(new URL(`../skills/flow/stages/${name}`, import.meta.url), "utf8"),
    dispatchTemplateValues(52, issue, action, {
      repo: "git@example.test:fixture/flow.git",
      worktree: "/worktrees/flow-52",
      skipped: "无",
      baseBranch: "main",
    }),
  );
}

function commitSubject(rendered) {
  const lines = rendered.split("\n");
  const index = lines.findIndex((line) => line === "Commit message first line, copy exactly:");
  assert.ok(index >= 0, "commit subject template is missing");
  const subjectLine = lines.slice(index + 1).find((line) => line.trim() !== "");
  assert.match(subjectLine ?? "", /^`.+`$/);
  return subjectLine.slice(1, -1).replaceAll("<one-line summary>", "fix marker parsing");
}

function logFor(subject, sha = "1717cc0") {
  return `${sha}\x1f${subject}\x1f${subject}\n\n- change\n\0`;
}

test("diagnose.md 的标记渲染后能被 flowFromIssue 识别", () => {
  const rendered = renderStage("diagnose.md", { stage: "diagnose" });
  assert.equal(rendered.includes("`<!-- flow:diagnosis -->`"), true);
  assert.equal(flowFromIssue(52, { body: `诊断\n\n<!-- flow:diagnosis -->` }).diagnosis, true);
});

test("design.md 的 design-done 标记渲染后能被 designState 识别", () => {
  const rendered = renderDispatchSpec(
    readFileSync(new URL("../skills/flow/stages/design.md", import.meta.url), "utf8"),
    { FLOW_ID: 52, ISSUE_URL: "https://example.test/issues/52", RUN_ID: "run_1", REASON: "initial" },
  );
  const marker = rendered.split("\n").find((line) => line === "`<!-- flow:design-done -->`")?.slice(1, -1);
  assert.equal(marker, "<!-- flow:design-done -->");
  assert.equal(designState([{ body: marker }]).designDone, true);
});

test("review.md 的标记渲染后能被 parseReviewMarkers 识别", () => {
  const rendered = renderStage("review.md", { stage: "review", round: 2 });
  const template = "`<!-- flow:review round=2 findings=<K> tradeoff=<yes|no> -->`";
  const markerLine = rendered.split("\n").find((line) => line === template);
  assert.ok(markerLine, "review marker template is missing");
  const marker = markerLine.slice(1, -1).replaceAll("<K>", "3").replaceAll("<yes|no>", "yes");
  assert.equal(marker, "<!-- flow:review round=2 findings=3 tradeoff=yes -->");
  assert.deepEqual(parseReviewMarkers([{ body: marker }]), [
    { round: 2, findings: 3, tradeoff: true, url: null, details: "" },
  ]);
});

test("implement.md 的提交首行渲染后能被提交解析器识别", () => {
  const subject = commitSubject(renderStage("implement.md", { stage: "implement" }));
  assert.deepEqual(parseWorkerCommits(logFor(subject), 52), {
    commits: 1,
    commitRefs: [52],
    fixRounds: [],
    recentCommits: [{ sha: "1717cc0", subject }],
  });
});

test("ticket.md 的提交首行同时引用票号和 Flow 号", () => {
  const subject = commitSubject(renderStage("ticket.md", { stage: "implement", ticket: 5 }));
  const parsed = parseWorkerCommits(logFor(subject), 52);
  assert.equal(parsed.commits, 1);
  assert.deepEqual(parsed.commitRefs, [5, 52]);
  assert.deepEqual(parsed.fixRounds, []);
});

test("rebase.md 的提交首行渲染后能被提交解析器识别", () => {
  const subject = commitSubject(renderStage("rebase.md", { stage: "pr", rebase: true }));
  assert.deepEqual(parseWorkerCommits(logFor(subject), 52), {
    commits: 1,
    commitRefs: [52],
    fixRounds: [],
    recentCommits: [{ sha: "1717cc0", subject }],
  });
});

test("review-fix.md 的提交首行同时包含轮次和 Flow 号", () => {
  const subject = commitSubject(renderStage("review-fix.md", { stage: "implement", findingsRound: 1 }));
  assert.deepEqual(parseWorkerCommits(logFor(subject), 52), {
    commits: 1,
    commitRefs: [52],
    fixRounds: [1],
    recentCommits: [{ sha: "1717cc0", subject }],
  });
});

test("Worker 标记的大小写和空白偏差可识别", () => {
  assert.equal(flowFromIssue(52, { body: "诊断\n<!--flow:Diagnosis-->" }).diagnosis, true);
  assert.equal(designState([{ body: "  <!-- flow : design-done -->  " }]).designDone, true);
  assert.deepEqual(parseReviewMarkers([{ body: "<!--FLOW:REVIEW round = 2 findings = 3 tradeoff = yes-->" }]), [
    { round: 2, findings: 3, tradeoff: true, url: null, details: "" },
  ]);
  const parsed = parseWorkerCommits(logFor("Review-Fix  round = 1 #52：fix parsing"), 52);
  assert.deepEqual(parsed.commitRefs, [52]);
  assert.deepEqual(parsed.fixRounds, [1]);
});

test("宽容解析不会把相邻数字误识别", () => {
  const ten = parseWorkerCommits(logFor("review-fix round=10 #52"), 52);
  assert.deepEqual(ten.fixRounds, [10]);
  assert.equal(ten.fixRounds.includes(1), false);
  assert.deepEqual(parseWorkerCommits(logFor("prereview-fix round=1 #52"), 52).fixRounds, []);
  assert.deepEqual(parseWorkerCommits(logFor("implement #52: wrong flow"), 5).commitRefs, [52]);
  assert.equal(parseWorkerCommits(logFor("implement #5: wrong flow"), 52).commits, 0);
});

function snapshot(overrides = {}) {
  return {
    flow: { id: 52, kind: "fix", status: "active", stage: "implement" },
    tickets: [], reviews: [], commits: 0, commitRefs: [], fixRounds: [],
    gateChoices: [], pendingGate: null, pr: null, lastEvent: null, routes,
    run: { id: "run_1" }, tasks: [], recentCommits: [], ...overrides,
  };
}

test("提交缺失的失败说明带最近提交证据", () => {
  const recentCommits = [
    { sha: "1717cc0", subject: "Review-Fix round=1 #52: fix parsing" },
    { sha: "0d7e1b5", subject: "压缩预算" },
    { sha: "8ad4ca5", subject: "识别 review-fix 提交" },
    { sha: "abcdef9", subject: "不应出现" },
  ];
  const action = decideNext(snapshot({
    tickets: [{ number: 5, state: "open", skipped: false, blockedBy: [] }],
    tasks: [{ id: "task_1", stage: "implement", ticket: 5, attempt: 1, status: "done" }],
    recentCommits,
  }));
  assert.match(action.previous, /flow 分支上最近的提交：\n1717cc0 Review-Fix round=1 #52: fix parsing/);
  assert.match(action.previous, /0d7e1b5 压缩预算\n8ad4ca5 识别 review-fix 提交/);
  assert.doesNotMatch(action.previous, /abcdef9/);
  assert.match(decideNext(snapshot({
    tasks: [{ id: "task_1", stage: "implement", attempt: 1, status: "done" }],
  })).previous, /flow 分支上没有新提交/);
});

test("标记缺失的失败说明写明期望字样", () => {
  const diagnosis = decideNext(snapshot({
    flow: { id: 52, kind: "fix", status: "active", stage: "diagnose" },
    tasks: [{ id: "task_1", stage: "diagnose", attempt: 1, status: "done" }],
  }));
  assert.match(diagnosis.previous, new RegExp(`期望一行：${DIAGNOSIS_MARKER}`));

  const review = decideNext(snapshot({
    flow: { id: 52, kind: "fix", status: "active", stage: "review" },
    tasks: [{ id: "task_1", stage: "review", round: 1, attempt: 1, status: "done" }],
  }));
  assert.match(review.previous, /期望一行：<!-- flow:review round=1 findings=<K> tradeoff=<yes|no> -->/);
});

test("标记与其他文字同一行、tradeoff 大写时仍按原意识别", () => {
  assert.equal(flowFromIssue(52, { body: "诊断 <!-- flow:diagnosis --> 根因如下" }).diagnosis, true);
  assert.equal(designState([{ body: "<!-- flow:design-done --> 票：#1" }]).designDone, true);
  const [marker] = parseReviewMarkers([{ body: "> <!-- flow:review round=1 findings=2 tradeoff=Yes --> 见下" }]);
  assert.equal(marker.round, 1);
  assert.equal(marker.tradeoff, true);
});
