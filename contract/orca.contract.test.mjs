import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_ROUTES_TEXT,
  callOrca,
  normalizeCatalog,
  parseRoutes,
  validateRoutes,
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
  validateRoutes(parseRoutes(DEFAULT_ROUTES_TEXT), catalog);
});
