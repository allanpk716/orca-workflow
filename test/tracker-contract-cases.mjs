import assert from "node:assert/strict";
import test from "node:test";

function issueShape(issue) {
  assert.equal(typeof issue.number, "number");
  assert.equal(typeof issue.title, "string");
  assert.ok(["OPEN", "CLOSED"].includes(issue.state));
  assert.equal(typeof issue.body, "string");
  assert.ok(Array.isArray(issue.labels));
  assert.equal(typeof issue.url, "string");
  assert.ok(issue.parent === null || typeof issue.parent === "number");
}

function commentShape(comment, urlPattern) {
  assert.ok(comment.id === null || ["string", "number"].includes(typeof comment.id));
  assert.equal(typeof comment.body, "string");
  assert.ok(comment.createdAt === null || typeof comment.createdAt === "string");
  assert.ok(comment.url === null || urlPattern.test(comment.url));
}

export function defineTrackerContractTests({
  name,
  tracker,
  fixture,
  writable = true,
  urlPattern = /^.+$/,
}) {
  test(`${name}: kind, PR support, and ref`, () => {
    assert.equal(tracker.kind, fixture.kind);
    assert.equal(tracker.supportsPullRequests, fixture.supportsPullRequests);
  });

  test(`${name}: ref uses a readable issue reference`, async () => {
    const issue = await tracker.getIssue(fixture.flowId);
    assert.match(tracker.ref(fixture.flowId), fixture.refPattern);
    assert.equal(tracker.ref(fixture.flowId), issue.url);
  });

  test(`${name}: getIssue returns the issue and comments in time order`, async () => {
    const issue = await tracker.getIssue(fixture.issueWithComments);
    issueShape(issue);
    assert.ok(Array.isArray(issue.comments));
    assert.ok(issue.comments.length > 0);
    for (const comment of issue.comments) commentShape(comment, urlPattern);
    for (let index = 1; index < issue.comments.length; index += 1) {
      const previous = issue.comments[index - 1].createdAt;
      const current = issue.comments[index].createdAt;
      if (typeof previous === "string" && typeof current === "string")
        assert.ok(previous <= current, `comment ${index - 1} is after comment ${index}`);
    }
  });

  test(`${name}: listTickets, ticketSummary, and issueStates`, async () => {
    const tickets = await tracker.listTickets(fixture.flowId);
    assert.ok(Array.isArray(tickets));
    assert.ok(tickets.length > 0);
    for (const ticket of tickets) {
      assert.equal(typeof ticket.number, "number");
      assert.ok(["OPEN", "CLOSED"].includes(ticket.state));
      assert.equal(typeof ticket.title, "string");
      assert.equal(typeof ticket.url, "string");
      assert.ok(Array.isArray(ticket.labels));
      assert.ok(Array.isArray(ticket.blockedBy));
      for (const blocker of ticket.blockedBy) assert.equal(typeof blocker, "number");
    }

    const summary = await tracker.ticketSummary(fixture.flowId);
    assert.equal(typeof summary.completed, "number");
    assert.equal(typeof summary.total, "number");
    assert.ok(summary.completed <= summary.total);

    const states = await tracker.issueStates([fixture.flowId, fixture.missingNumber]);
    assert.ok(states instanceof Map);
    assert.ok(["OPEN", "CLOSED"].includes(states.get(fixture.flowId)));
    assert.equal(states.get(fixture.missingNumber), null);
  });

  test(`${name}: listIssues filters state, label, and comments`, async () => {
    const closed = await tracker.listIssues({ state: "closed", label: fixture.closedLabel });
    assert.ok(Array.isArray(closed));
    assert.ok(closed.length > 0);
    for (const issue of closed) {
      assert.equal(issue.state, "CLOSED");
      assert.ok(issue.labels.includes(fixture.closedLabel));
    }

    const open = await tracker.listIssues({ state: "open", label: fixture.openLabel });
    assert.ok(Array.isArray(open));
    for (const issue of open) {
      assert.equal(issue.state, "OPEN");
      assert.ok(issue.labels.includes(fixture.openLabel));
      assert.equal(issue.comments, undefined);
    }

    const withComments = await tracker.listIssues({
      state: "all",
      label: fixture.flowLabel,
      withComments: true,
    });
    assert.ok(Array.isArray(withComments));
    assert.ok(withComments.length > 0);
    for (const issue of withComments) {
      assert.equal(typeof issue.body, "string");
      assert.ok(Array.isArray(issue.comments));
    }
  });

  test(`${name}: creates an issue with parent and blockedBy`, { skip: !writable }, async () => {
    const parent = await tracker.createIssue({ title: "contract parent", body: "parent body" });
    const blocker = await tracker.createIssue({ title: "contract blocker", body: "blocker body" });
    const ticket = await tracker.createIssue({
      title: "contract ticket",
      body: "ticket body",
      parent: parent.number,
      blockedBy: [blocker.number],
    });
    const issue = await tracker.getIssue(ticket.number);
    assert.equal(issue.parent, parent.number);
    const tickets = await tracker.listTickets(parent.number);
    assert.deepEqual(tickets.map((row) => row.blockedBy), [[blocker.number]]);
  });

  test(`${name}: adds and edits comments`, { skip: !writable }, async () => {
    const issue = await tracker.createIssue({ title: "comments", body: "comments body" });
    const first = await tracker.addComment(issue.number, "first");
    const second = await tracker.addComment(issue.number, "second");
    await tracker.editComment(second.id, "second updated");

    const shown = await tracker.getIssue(issue.number);
    assert.deepEqual(shown.comments.map(({ body }) => body), ["first", "second updated"]);
    assert.equal(shown.comments[0].id, first.id);
    assert.equal(shown.comments[1].id, second.id);
  });

  test(`${name}: updates labels, body, and closes both ways`, { skip: !writable }, async () => {
    const notPlanned = await tracker.createIssue({
      title: "not planned",
      body: "old body",
      labels: ["contract:old"],
    });
    await tracker.setLabels(notPlanned.number, { add: ["contract:new"], remove: ["contract:old"] });
    await tracker.editIssueBody(notPlanned.number, "new body");
    await tracker.closeIssue(notPlanned.number, { reason: "not planned", comment: "closed" });
    const shown = await tracker.getIssue(notPlanned.number);
    assert.equal(shown.state, "CLOSED");
    assert.deepEqual(shown.labels, ["contract:new"]);
    assert.equal(shown.body, "new body");
    assert.deepEqual(shown.comments.map(({ body }) => body), ["closed"]);

    const completed = await tracker.createIssue({ title: "completed", body: "" });
    await tracker.closeIssue(completed.number);
    assert.equal((await tracker.getIssue(completed.number)).state, "CLOSED");
  });

  test(`${name}: concurrent issue numbers and comments do not collide`, { skip: !writable }, async () => {
    const issues = await Promise.all(
      Array.from({ length: 8 }, (_, index) => tracker.createIssue({ title: `issue ${index}`, body: "" })),
    );
    const firstNumber = Math.min(...issues.map(({ number }) => number));
    assert.deepEqual(
      issues.map(({ number }) => number).sort((left, right) => left - right),
      Array.from({ length: 8 }, (_, index) => firstNumber + index),
    );

    const comments = await Promise.all(
      Array.from({ length: 8 }, (_, index) => tracker.addComment(issues[0].number, `comment ${index}`)),
    );
    const shown = await tracker.getIssue(issues[0].number);
    assert.equal(shown.comments.length, 8);
    assert.equal(new Set(comments.map(({ id }) => id)).size, 8);
  });
}
