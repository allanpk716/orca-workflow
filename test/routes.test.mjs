import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  DEFAULT_ROUTES_TEXT,
  parseRoutes,
  serializeRoutes,
} from "../skills/flow/flowctl.mjs";

test("default Route text → parsed structure matches the fixture", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/default-routes.json", import.meta.url), "utf8"),
  );

  assert.deepEqual(parseRoutes(DEFAULT_ROUTES_TEXT), fixture);
});

test("parse → serialize → parse round trip is stable", () => {
  const text = `# Routes

coordinator = codex / glm-5.3 / low
custom = claude / opus
report_interval = 15m
`;
  const once = parseRoutes(text);
  const serialized = serializeRoutes(once);
  const twice = parseRoutes(serialized);

  assert.deepEqual(twice, once);
  assert.equal(serialized, serializeRoutes(twice));
});
