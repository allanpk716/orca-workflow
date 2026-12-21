import assert from "node:assert/strict";
import test from "node:test";

import {
  callOrca,
  normalizeCatalog,
  validateRoute,
} from "../skills/flow/flowctl.mjs";

test("real Orca responses match the Route catalog contract", async () => {
  const installed = await callOrca("agent", ["installed", "--json"]);
  const codex = await callOrca("agent", ["models", "--agent", "codex", "--json"]);
  const claude = await callOrca("agent", ["models", "--agent", "claude", "--json"]);

  assert.ok(Array.isArray(installed.agents));
  for (const agent of installed.agents) {
    assert.equal(typeof agent.id, "string");
    assert.ok(agent.id.length > 0);
  }

  for (const result of [codex, claude]) {
    assert.ok(Array.isArray(result.models));
    for (const model of result.models) {
      assert.equal(typeof model.id, "string");
      assert.equal(typeof model.isDefault, "boolean");
      assert.ok(Array.isArray(model.efforts));
      for (const effort of model.efforts) {
        assert.equal(typeof effort.value, "string");
      }
    }
    const defaultModel = result.models.find((model) => model.isDefault);
    assert.ok(defaultModel);
    assert.equal(typeof defaultModel.defaultEffort, "string");
  }

  const codexModel = codex.models.find((model) => model.id === "glm-5.3");
  assert.ok(codexModel);
  assert.deepEqual(
    codexModel.efforts.map((effort) => effort.value),
    ["low", "high", "max"],
  );
  assert.equal(
    codexModel.efforts.some((effort) => effort.value === "medium"),
    false,
  );

  assert.ok(claude.models.some((model) => model.id === "claude-opus-5-5"));
  assert.ok(claude.models.some((model) => model.id === "opus"));

  const catalog = normalizeCatalog(installed, [codex, claude]);
  validateRoute({ agent: "claude", model: "opus", effort: "high" }, catalog);
});

test("real Orca keeps the status and stop response fields", async () => {
  const runs = await callOrca("orchestration", ["run-list", "--json", "--limit", "10"]);
  assert.ok(Array.isArray(runs.runs));
  assert.ok(runs.runs.length > 0);
  for (const run of runs.runs) {
    assert.equal(typeof run.id, "string");
    assert.equal(typeof run.objective, "string");
  }

  const shown = await callOrca("orchestration", ["run-show", "--id", runs.runs[0].id, "--full", "--json"]);
  assert.ok(shown.run);
  assert.equal(typeof shown.run.id, "string");
  assert.equal(typeof shown.run.objective, "string");
  assert.ok(Object.hasOwn(shown.run, "coordinator_handle"));

  let workerRow = null;
  for (const run of runs.runs) {
    const workers = await callOrca("orchestration", ["worker-list", "--run", run.id, "--json"]);
    assert.ok(Array.isArray(workers.workers));
    if (workers.workers.length > 0) {
      workerRow = workers.workers[0];
      break;
    }
  }
  assert.ok(workerRow, "no run with workers found");
  assert.equal(typeof workerRow.dispatchId, "string");
  assert.equal(typeof workerRow.taskId, "string");
  assert.equal(typeof workerRow.terminal, "string");
  assert.equal(typeof workerRow.liveness, "string");
  assert.equal(typeof workerRow.workspace, "string");

  const terminals = await callOrca("terminal", ["list", "--worktree", `path:${process.cwd()}`, "--json"]);
  assert.ok(Array.isArray(terminals.terminals));
  assert.ok(terminals.terminals.length > 0, "no terminal in this worktree");
  for (const terminal of terminals.terminals) {
    assert.equal(typeof terminal.handle, "string");
    assert.equal(typeof terminal.lastOutputAt, "number");
    assert.equal(typeof terminal.preview, "string");
    assert.equal(typeof terminal.verdict, "string");
    assert.equal(typeof terminal.worktreePath, "string");
  }
});

test("real Orca keeps the snapshot query and inbox message fields", async (t) => {
  const current = await callOrca("orchestration", ["run-current", "--json"]);
  if (current?.runId !== null && current?.runId !== undefined) {
    assert.equal(typeof current.runId, "string");
    assert.ok(current.runId.length > 0);
  }

  const runs = await callOrca("orchestration", ["run-list", "--json", "--limit", "100"]);
  assert.ok(runs.runs.length > 0);
  let gateRow = null;
  for (const run of runs.runs) {
    const gates = await callOrca("orchestration", ["gate-list", "--run", run.id, "--full", "--json"]);
    assert.ok(Array.isArray(gates.gates));
    if (gates.gates.length > 0) {
      gateRow = gates.gates[0];
      break;
    }
  }
  if (gateRow === null) {
    t.skip("no gate found; cannot verify gate snapshot fields");
    return;
  }
  assert.equal(typeof gateRow.id, "string");
  assert.equal(typeof gateRow.created_at, "string");

  // check --all 是 flowctl check --wait 的只读同类查询：不标记已读。
  const terminals = await callOrca("terminal", ["list", "--worktree", `path:${process.cwd()}`, "--json"]);
  assert.ok(terminals.terminals.length > 0, "no terminal in this worktree");
  const checked = await callOrca("orchestration", ["check", "--all", "--terminal", terminals.terminals[0].handle, "--json"]);
  assert.ok(Array.isArray(checked.messages));
  for (const message of checked.messages) {
    assert.equal(typeof message.id, "string");
    assert.equal(typeof message.type, "string");
    assert.equal(typeof (message.from_handle ?? message.from), "string");
    assert.equal(typeof (message.body ?? message.subject), "string");
  }
});

test("real Orca keeps the global active worker-list fields", async () => {
  const env = { ...process.env };
  delete env.ORCA_TERMINAL_HANDLE;
  const result = await callOrca("orchestration", [
    "worker-list",
    "--terminal-state",
    "active",
    "--json",
  ], { env });

  assert.ok(Array.isArray(result.workers));
  for (const worker of result.workers) {
    assert.equal(worker.terminalState, "active");
  }
  assert.equal(result.scope?.source, "all");
  if (Object.hasOwn(result, "nextCursor")) {
    assert.equal(typeof result.nextCursor, "string");
    assert.ok(result.nextCursor.length > 0);
  }
});
