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

function renderStageWithComments(name, action, comments) {
  const issue = { url: "https://example.test/issues/52", comments };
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
    { round: 2, findings: 3, tradeoff: true, url: null, details: "", tradeoffBlock: null },
  ]);
});

test("review.md 的取舍块示例渲染后能被 parseReviewMarkers 识别", () => {
  const rendered = renderStage("review.md", { stage: "review", round: 2 });
  const start = rendered.indexOf("<!-- flow:tradeoff -->");
  const end = rendered.indexOf("<!-- /flow:tradeoff -->");
  assert.ok(start >= 0 && end > start, "review tradeoff example is missing");
  const close = "<!-- /flow:tradeoff -->";
  const block = rendered.slice(start, end + close.length);
  const body = `<!-- flow:review round=2 findings=0 tradeoff=yes -->\n${block}`;
  assert.deepEqual(parseReviewMarkers([{ body }]), [{
    round: 2,
    findings: 0,
    tradeoff: true,
    url: null,
    details: block,
    tradeoffBlock: {
      background: "安装文档改过后，还没在干净机器上照新文档走过一遍。",
      options: [
        { index: 1, kind: "改代码", name: "补自动复测", text: "把复测自动化；代价是安装流程要多一个脚本。" },
        { index: 2, kind: "不改", name: "先直接合并", text: "合并更快；风险是新用户可能配错 API key。" },
      ],
      lean: { index: 1, reason: "复测能挡住新用户一定会遇到的问题。" },
    },
  }]);
});

test("review 和 review-fix 模板把取舍选择渲染进 DECISIONS", () => {
  const reviewBody = [
    "<!-- flow:review round=3 findings=0 tradeoff=yes -->",
    "<!-- flow:tradeoff -->",
    "背景：安装文档改过后，还没在干净机器上照新文档走过一遍。",
    "1. 【改代码】补自动复测：把复测自动化；代价是安装流程要多一个脚本。",
    "2. 【不改】先直接合并：合并更快；风险是新用户可能配错 API key。",
    "倾向：1，复测能挡住新用户一定会遇到的问题。",
    "<!-- /flow:tradeoff -->",
  ].join("\n");
  const decision = "- 第 3 轮取舍：安装文档改过后，还没在干净机器上照新文档走过一遍。" +
    "；用户选了：【改代码】补自动复测：把复测自动化；代价是安装流程要多一个脚本。";
  const comments = [
    { body: reviewBody },
    { body: "<!-- flow:gate round=3 choice=t1 -->\n第 3 轮取舍：..." },
  ];
  const review = renderStageWithComments("review.md", { stage: "review", round: 4 }, comments);
  const reviewFix = renderStageWithComments(
    "review-fix.md",
    { stage: "implement", findingsRound: 3 },
    comments,
  );
  assert.ok(review.includes(`Decisions already made in this Flow:\n${decision}`));
  assert.ok(reviewFix.includes(`Decisions already made in this Flow:\n${decision}`));
  assert.match(reviewFix, /If the decision for review-fix round 3 is 【改代码】/);
  assert.equal(review.includes("{{DECISIONS}}"), false);
  assert.equal(reviewFix.includes("{{DECISIONS}}"), false);
});

test("取舍人工票链接也渲染进 DECISIONS", () => {
  const reviewBody = [
    "<!-- flow:review round=3 findings=0 tradeoff=yes -->",
    "<!-- flow:tradeoff -->",
    "背景：安装文档改过后，还没在干净机器上照新文档走过一遍。",
    "1. 【人工】人工复测：在新机器上照文档走一遍；要人操作。",
    "2. 【不改】先直接合并：合并更快；风险是 API key 配错。",
    "倾向：1，复测能挡住新用户一定会遇到的问题。",
    "<!-- /flow:tradeoff -->",
  ].join("\n");
  const gateBody = [
    "<!-- flow:gate round=3 choice=t1 -->",
    "第 3 轮取舍：安装文档改过后，还没在干净机器上照新文档走过一遍。；" +
      "你选了：人工复测（人工）——在新机器上照文档走一遍；要人操作。",
    "人工票：https://example.test/issues/60",
  ].join("\n");
  const comments = [{ body: reviewBody }, { body: gateBody }];
  const review = renderStageWithComments("review.md", { stage: "review", round: 4 }, comments);
  const reviewFix = renderStageWithComments(
    "review-fix.md",
    { stage: "implement", findingsRound: 3 },
    comments,
  );
  const expected = "用户选了：【人工】人工复测：在新机器上照文档走一遍；要人操作。" +
    "；人工票：https://example.test/issues/60";
  assert.ok(review.includes(expected));
  assert.ok(reviewFix.includes(expected));
});

test("没有取舍选择时 DECISIONS 渲染为无", () => {
  assert.match(renderStage("review.md", { stage: "review", round: 1 }), /Decisions already made in this Flow:\n无/);
  assert.match(renderStage("review-fix.md", { stage: "implement", findingsRound: 1 }), /Decisions already made in this Flow:\n无/);
});

test("parseReviewMarkers 宽容解析合法取舍块", () => {
  const body = [
    "<!-- FLOW : REVIEW round=1 findings=2 tradeoff=YES -->",
    "- [次要] 两个做法各有取舍（修复：小）",
    "先写正文。",
    "<!--  flow : tradeoff  -->",
    "背景 ：安装文档还没在新机器复测。",
    "1、 【改代码】 补自动复测 ：把复测自动化；代价是安装流程要多一个脚本。",
    "2． 【不改】 先直接合并 ：合并更快；风险是新用户可能配错 API key。",
    "倾向 ： 1 ，理由是复测能挡住新用户的问题。",
    "<!--  / flow : tradeoff  -->",
    "后面还可以有正文。",
  ].join("\n");
  const [marker] = parseReviewMarkers([{ body, url: "https://example.test/c/1" }]);
  assert.equal(marker.tradeoffBlock.background, "安装文档还没在新机器复测。");
  assert.deepEqual(marker.tradeoffBlock.options, [
    { index: 1, kind: "改代码", name: "补自动复测", text: "把复测自动化；代价是安装流程要多一个脚本。" },
    { index: 2, kind: "不改", name: "先直接合并", text: "合并更快；风险是新用户可能配错 API key。" },
  ]);
  assert.deepEqual(marker.tradeoffBlock.lean, { index: 1, reason: "理由是复测能挡住新用户的问题。" });
});

test("parseReviewMarkers 宽容解析倾向行的自然写法", () => {
  for (const leanLine of [
    "倾向：选 1，理由是复测能挡住新用户的问题。",
    "倾向：1。理由是复测能挡住新用户的问题。",
    "倾向：选 1；理由是复测能挡住新用户的问题。",
    "倾向：1；理由是复测能挡住新用户的问题。",
  ]) {
    const body = [
      "<!-- flow:review round=1 findings=0 tradeoff=yes -->",
      "<!-- flow:tradeoff -->",
      "背景：安装文档还没在新机器复测。",
      "1. 【改代码】补自动复测：把复测自动化。",
      "2. 【不改】先直接合并：合并更快。",
      leanLine,
      "<!-- /flow:tradeoff -->",
    ].join("\n");
    const [marker] = parseReviewMarkers([{ body }]);
    assert.deepEqual(
      marker.tradeoffBlock.lean,
      { index: 1, reason: "理由是复测能挡住新用户的问题。" },
      leanLine,
    );
  }
});

test("parseReviewMarkers 遇到非法取舍块或 tradeoff=no 时返回 null", () => {
  const legal = [
    "<!-- flow:tradeoff -->",
    "背景：安装文档还没复测。",
    "1. 【改代码】补自动复测：把复测自动化。",
    "2. 【不改】先直接合并：合并更快。",
    "倾向：1，复测能挡住问题。",
    "<!-- /flow:tradeoff -->",
  ].join("\n");
  const invalid = [
    "no-background:1. 【改代码】补自动复测：把复测自动化。2. 【不改】先直接合并：合并更快。倾向：1，理由。",
    "number-skip:背景：复测。1. 【改代码】补自动复测：自动化。3. 【不改】直接合并：更快。倾向：1，理由。",
    "one-option:背景：复测。1. 【改代码】补自动复测：自动化。倾向：1，理由。",
    "bad-kind:背景：复测。1. 【修改】补自动复测：自动化。2. 【不改】直接合并：更快。倾向：1，理由。",
    "bad-lean:背景：复测。1. 【改代码】补自动复测：自动化。2. 【不改】直接合并：更快。倾向：3，理由。",
    "missing-lean:背景：复测。1. 【改代码】补自动复测：自动化。2. 【不改】直接合并：更快。",
    "missing-close:背景：复测。1. 【改代码】补自动复测：自动化。2. 【不改】直接合并：更快。倾向：1，理由。",
  ].map((caseName) => {
    const [name, text] = caseName.split(":", 2);
    return { name, body: `<!-- flow:review round=${name.length} findings=0 tradeoff=yes -->\n${text}` };
  });
  for (const { body } of invalid) assert.equal(parseReviewMarkers([{ body }])[0].tradeoffBlock, null);
  const no = `<!-- flow:review round=8 findings=0 tradeoff=no -->\n${legal}`;
  assert.equal(parseReviewMarkers([{ body: no }])[0].tradeoffBlock, null);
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
    { round: 2, findings: 3, tradeoff: true, url: null, details: "", tradeoffBlock: null },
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
