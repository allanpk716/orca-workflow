import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  DEFAULT_ROUTES_TEXT,
  buildRoutesMenu,
  fetchRoutesCatalog,
  isReportInterval,
  normalizeCatalog,
  parseRoutes,
  serializeRoutes,
  setRoutesText,
  validateRoute,
} from "../skills/flow/flowctl.mjs";

function fixture(name) {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
  );
}

const installed = fixture("orca-agent-installed.json").result;
const codexModels = fixture("orca-agent-models-codex.json").result;
const claudeModels = fixture("orca-agent-models-claude.json").result;
const failedModels = fixture("orca-agent-models-error.json");
const catalog = normalizeCatalog(installed, [codexModels, claudeModels]);

test("default Route text → parsed structure matches the fixture", () => {
  const fixtureRoutes = JSON.parse(
    readFileSync(new URL("./fixtures/default-routes.json", import.meta.url), "utf8"),
  );

  assert.deepEqual(parseRoutes(DEFAULT_ROUTES_TEXT), fixtureRoutes);
});

test("parse → serialize → parse round trip is stable", () => {
  const once = parseRoutes(DEFAULT_ROUTES_TEXT);
  const serialized = serializeRoutes(once);

  assert.deepEqual(parseRoutes(serialized), once);
  assert.equal(serialized, serializeRoutes(parseRoutes(serialized)));
});

test("set rewrites only the selected Route line and preserves formatting", () => {
  const text = `# Routes

coordinator = codex / glm-5.3 / low
design = claude / opus / high
# comment stays
review = claude / opus / high

diagnose = claude / opus / high
implement = codex / glm-5.3 / high
report_interval = 30m
`;
  const next = setRoutesText(text, "review", {
    agent: "claude",
    model: "sonnet",
    effort: "high",
  });

  assert.equal(
    next,
    `# Routes

coordinator = codex / glm-5.3 / low
design = claude / opus / high
# comment stays
review = claude / sonnet / high

diagnose = claude / opus / high
implement = codex / glm-5.3 / high
report_interval = 30m
`,
  );
  assert.deepEqual(parseRoutes(next).routes.review, {
    agent: "claude",
    model: "sonnet",
    effort: "high",
  });
});

test("set appends a missing Route line to a partial table", () => {
  const text = `# L2 Routes

coordinator = codex / glm-5.3 / low
report_interval = 15m
`;
  const next = setRoutesText(text, "implement", {
    agent: "codex",
    model: "glm-5.3",
    effort: "low",
  });

  assert.equal(
    next,
    `# L2 Routes

coordinator = codex / glm-5.3 / low
report_interval = 15m
implement = codex / glm-5.3 / low
`,
  );
});

test("Route validation rejects unknown agents, models, and efforts", () => {
  assert.throws(
    () => validateRoute({ agent: "unknown", model: "opus" }, catalog),
    /agent "unknown" is not installed/,
  );
  assert.throws(
    () => validateRoute({ agent: "claude", model: "unknown" }, catalog),
    /agent "claude" does not have model "unknown"/,
  );
  assert.throws(
    () =>
      validateRoute(
        { agent: "codex", model: "glm-5.3", effort: "medium" },
        catalog,
      ),
    /codex\/glm-5\.3 does not support effort "medium" \(supported: low, high, max\)/,
  );
});

test("Route text rejects unknown keys, bad lines, and missing Stage lines", () => {
  assert.throws(
    () =>
      setRoutesText(DEFAULT_ROUTES_TEXT, "unknown", {
        agent: "claude",
        model: "opus",
      }),
    /unknown route key: unknown/,
  );
  assert.throws(
    () =>
      parseRoutes(
        DEFAULT_ROUTES_TEXT.replace("design = claude / opus / high", "bogus line"),
      ),
    /invalid route line 3: bogus line/,
  );
  assert.throws(
    () =>
      parseRoutes(
        DEFAULT_ROUTES_TEXT.replace("design = claude / opus / high\n", ""),
      ),
    /missing route: design/,
  );
});

test("report_interval accepts positive durations and rejects other formats", () => {
  assert.equal(isReportInterval("30m"), true);
  assert.equal(isReportInterval("1h"), true);
  for (const value of ["0m", "30x", "m", "1.5h"]) {
    assert.equal(isReportInterval(value), false);
  }
  assert.throws(
    () => setRoutesText(DEFAULT_ROUTES_TEXT, "report_interval", "30x"),
    /invalid report_interval: 30x/,
  );
});

test("menu data marks current and default values and omits failed agents", async () => {
  assert.equal(failedModels.ok, false);
  const catalogWithFailure = await fetchRoutesCatalog(async (command, args) => {
    if (command === "agent" && args[0] === "models" && args.includes("pi")) {
      throw new Error(failedModels.error.message);
    }
    if (args.includes("codex")) return codexModels;
    return command === "agent" && args[0] === "installed"
      ? installed
      : claudeModels;
  });
  const menu = buildRoutesMenu(parseRoutes(DEFAULT_ROUTES_TEXT), catalogWithFailure);

  assert.deepEqual(
    menu.stages.map((stage) => stage.key),
    ["coordinator", "design", "implement", "review", "diagnose"],
  );
  assert.deepEqual(
    menu.stages.find((stage) => stage.key === "review").current,
    { agent: "claude", model: "opus", effort: "high" },
  );
  assert.match(
    menu.stages.find((stage) => stage.key === "coordinator").note,
    /next Flow or the next resume/,
  );

  assert.deepEqual(
    menu.agents.map((agent) => agent.id),
    ["claude", "codex"],
  );
  assert.deepEqual(menu.agents[0].models[1], {
    id: "opus",
    label: "Opus",
    isDefault: false,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
  });
  assert.deepEqual(menu.agents[1].models[0].efforts, ["low", "high", "max"]);
  assert.equal(menu.agents[1].models[0].isDefault, true);
  assert.equal(menu.reportInterval, "30m");
});
