import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  buildRoutesMenu,
  fetchRoutesCatalog,
  formatRoute,
  isReportInterval,
  normalizeCatalog,
  parseRoutes,
  resolveRouteModel,
  routeArgs,
  setRoutesText,
  validateRoute,
} from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

function fixture(name) {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
  );
}

const installed = fixture("orca-agent-installed.json").result;
const codexModels = fixture("orca-agent-models-codex.json").result;
const claudeModels = fixture("orca-agent-models-claude.json").result;
const piModels = fixture("orca-agent-models-pi.json").result;
const dshModels = fixture("orca-agent-models-dsh.json").result;
const failedModels = fixture("orca-agent-models-error.json");
const catalog = normalizeCatalog(installed, [codexModels, claudeModels]);
const piCatalog = normalizeCatalog(installed, [codexModels, claudeModels, piModels]);
const installedWithDsh = { ...installed, agents: [...installed.agents, { id: "dsh" }] };
const dshCatalog = normalizeCatalog(installedWithDsh, [codexModels, claudeModels, piModels, dshModels]);
const flowctl = fileURLToPath(new URL("../skills/flow/flowctl.mjs", import.meta.url));

async function orcaPath({
  codexModels: customCodexModels = codexModels,
  installed: customInstalled = installed,
  piModels: customPiModels = piModels,
  dshModels: customDshModels = dshModels,
} = {}) {
  const root = await trackedMkdtemp(join(tmpdir(), "flow-routes-orca-"));
  const bin = join(root, "bin");
  const files = {
    installed: join(root, "installed.json"),
    codex: join(root, "codex.json"),
    claude: join(root, "claude.json"),
    pi: join(root, "pi.json"),
    dsh: join(root, "dsh.json"),
  };
  await fs.mkdir(bin, { recursive: true });
  await writeFile(files.installed, JSON.stringify({ ok: true, result: customInstalled }), "utf8");
  await writeFile(files.codex, JSON.stringify({ ok: true, result: customCodexModels }), "utf8");
  await writeFile(files.claude, JSON.stringify({ ok: true, result: claudeModels }), "utf8");
  await writeFile(files.pi, JSON.stringify({ ok: true, result: customPiModels }), "utf8");
  await writeFile(files.dsh, JSON.stringify({ ok: true, result: customDshModels }), "utf8");
  await writeFile(join(bin, "orca"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "agent installed --json") cat "$FLOW_ORCA_INSTALLED" ;;',
    '  "agent models --agent codex --json") cat "$FLOW_ORCA_CODEX" ;;',
    '  "agent models --agent claude --json") cat "$FLOW_ORCA_CLAUDE" ;;',
    '  "agent models --agent pi --json") cat "$FLOW_ORCA_PI" ;;',
    '  "agent models --agent dsh --json") cat "$FLOW_ORCA_DSH" ;;',
    '  "agent models --agent "*) echo \'{"ok":true,"result":{"models":[]}}\' ;;',
    "  *) echo 'unexpected orca call: '$* >&2; exit 2 ;;",
    "esac",
    "",
  ].join("\n"), "utf8");
  await chmod(join(bin, "orca"), 0o755);
  return { bin, files };
}

async function orcaEnv(files, bin) {
  // 调用方 shell 里的 FLOW_ROUTES_FILE 不能盖过测试自己的临时 Route 文件。
  const { FLOW_ROUTES_FILE: _ignored, ...inherited } = process.env;
  return {
    ...inherited,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    FLOW_ORCA_INSTALLED: files.installed,
    FLOW_ORCA_CODEX: files.codex,
    FLOW_ORCA_CLAUDE: files.claude,
    FLOW_ORCA_PI: files.pi,
    FLOW_ORCA_DSH: files.dsh,
  };
}

async function runRoutesInit(args, { file, codexModels: customCodexModels, installed: customInstalled } = {}) {
  const { bin, files } = await orcaPath({ codexModels: customCodexModels, installed: customInstalled });
  return spawnSync(process.execPath, [flowctl, "routes", "init", ...args], {
    env: {
      FLOW_ROUTES_FILE: file,
      ...(await orcaEnv(files, bin)),
    },
    encoding: "utf8",
  });
}

test("Route table text parses every Stage and interval", () => {
  assert.deepEqual(parseRoutes(ROUTE_TABLE_TEXT), {
    routes: {
      coordinator: { agent: "claude", model: "sonnet", effort: "low" },
      design: { agent: "claude", model: "opus", effort: "high" },
      implement: { agent: "claude", model: "opus", effort: "high" },
      review: { agent: "claude", model: "opus", effort: "high" },
      diagnose: { agent: "claude", model: "opus", effort: "high" },
    },
    reportInterval: "30m",
    watchInterval: "30s",
    maxWorkers: null,
  });
});

test("Route text parses the spaced separator and keeps slashes inside model ids", () => {
  const text = ROUTE_TABLE_TEXT
    .replace("implement = claude / opus / high", "implement = pi / zai-coding-cn/glm-5.3 / high")
    .replace("diagnose = claude / opus / high", 'diagnose = dsh / ["deepseek-official","deepseek-v4-flash"] / high');

  assert.deepEqual(parseRoutes(text).routes.implement, {
    agent: "pi",
    model: "zai-coding-cn/glm-5.3",
    effort: "high",
  });
  assert.deepEqual(parseRoutes(text).routes.diagnose, {
    agent: "dsh",
    model: '["deepseek-official","deepseek-v4-flash"]',
    effort: "high",
  });
});

test("Route text keeps parsing the legacy slash-only format", () => {
  const legacy = [
    "coordinator = claude/sonnet/low",
    "design = claude/opus/high",
    "implement = codex/glm-5.3/high",
    "review = claude/opus",
    "diagnose = codex/glm-5.3",
    "report_interval = 30m",
    "",
  ].join("\n");

  assert.deepEqual(parseRoutes(legacy).routes, {
    coordinator: { agent: "claude", model: "sonnet", effort: "low" },
    design: { agent: "claude", model: "opus", effort: "high" },
    implement: { agent: "codex", model: "glm-5.3", effort: "high" },
    review: { agent: "claude", model: "opus" },
    diagnose: { agent: "codex", model: "glm-5.3" },
  });
});

test("setRoutesText round-trips a pi model that contains slashes", () => {
  const text = `# Routes

coordinator = claude / sonnet / low
design = claude / opus / high
implement = claude / opus / high
review = claude / opus / high
diagnose = claude / opus / high
report_interval = 30m
`;
  const next = setRoutesText(text, "implement", {
    agent: "pi",
    model: "zai-coding-cn/glm-5.3",
    effort: "high",
  });

  assert.match(next, /implement = pi \/ zai-coding-cn\/glm-5\.3 \/ high/);
  assert.deepEqual(parseRoutes(next).routes.implement, {
    agent: "pi",
    model: "zai-coding-cn/glm-5.3",
    effort: "high",
  });
});

test("Route text rejects empty segments and more than three segments", () => {
  for (const value of ["pi /  / high", "claude /  / opus / high", "pi / a / b / high", "claude//high"]) {
    assert.throws(
      () => parseRoutes(ROUTE_TABLE_TEXT.replace("implement = claude / opus / high", `implement = ${value}`)),
      /invalid route value/,
      value,
    );
  }
});

test("formatRoute renders agent / model / effort and routeArgs passes pi models through", () => {
  const route = { agent: "pi", model: "zai-coding-cn/glm-5.3", effort: "high" };
  assert.equal(formatRoute(route), "pi / zai-coding-cn/glm-5.3 / high");
  assert.deepEqual(routeArgs(route), [
    "--agent",
    "pi",
    "--model",
    "zai-coding-cn/glm-5.3",
    "--effort",
    "high",
  ]);
  assert.deepEqual(routeArgs({ agent: "dsh", model: '["deepseek-official","deepseek-v4-flash"]' }), [
    "--agent",
    "dsh",
    "--model",
    '["deepseek-official","deepseek-v4-flash"]',
  ]);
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
    () => validateRoute({ agent: "dsh", model: "deepseek-v4" }, catalog),
    /agent "dsh" is not installed/,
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

test("resolveRouteModel canonicalizes dsh labels and JSON array ids", () => {
  const pro = '["deepseek-official","deepseek-v4-pro"]';
  const flash = '["deepseek-official","DeepSeek-V4.1-Flash"]';

  assert.equal(resolveRouteModel({ agent: "dsh", model: pro }, dshCatalog), pro);
  assert.equal(resolveRouteModel({ agent: "dsh", model: "deepseek-v4-pro" }, dshCatalog), pro);
  assert.equal(resolveRouteModel({ agent: "dsh", model: "deepseek-v4.1-flash" }, dshCatalog), flash);
  assert.throws(
    () => resolveRouteModel({ agent: "dsh", model: "unknown" }, dshCatalog),
    /does not have model "unknown" \(available: .*deepseek-v4-pro/
  );

  const ambiguous = normalizeCatalog(
    { agents: [{ id: "dsh" }] },
    [{
      agent: "dsh",
      models: [
        { id: '["deepseek-official","same"]', label: "same", efforts: [] },
        { id: '["other","same"]', label: "other", efforts: [] },
      ],
    }],
  );
  assert.throws(
    () => resolveRouteModel({ agent: "dsh", model: "same" }, ambiguous),
    /matches multiple catalog models: \["deepseek-official","same"\]、\["other","same"\]/
  );
});

test("validateRoute lists available models when a model is unknown", () => {
  const pro = '["deepseek-official","deepseek-v4-pro"]';
  const flash = '["deepseek-official","DeepSeek-V4.1-Flash"]';

  assert.throws(
    () => validateRoute({ agent: "dsh", model: "unknown" }, dshCatalog),
    (error) =>
      error.message ===
        `agent "dsh" does not have model "unknown" (available: ${pro}（deepseek-v4-pro）、${flash}（DeepSeek-V4.1-Flash）)`
  );
});

test("Route validation rejects agents outside the Supported agent list with advice", () => {
  const cases = [
    [
      { agent: "kimi", model: "moonshot-v1" },
      /Kimi 模型请用 pi 接，例如 pi \/ moonshotai\/<模型>（或 kimi-coding\/<模型>）/,
    ],
    [
      { agent: "minimax-code", model: "MiniMax-M1" },
      /MiniMax 请用 pi 接：pi \/ minimax\/<模型>/,
    ],
    [
      { agent: "qwen-code", model: "qwen3-coder" },
      /Qwen 请用 pi 接：pi \/ qwen-token-plan\/<模型>/,
    ],
    [
      { agent: "opencode", model: "glm-5.3" },
      /flow 只支持 claude、codex、pi、dsh；其他厂商的模型请用 pi 接（模型写成 provider\/id），见 ADR 0019/,
    ],
    [
      { agent: "omp", model: "glm-5.3" },
      /flow 只支持 claude、codex、pi、dsh；其他厂商的模型请用 pi 接（模型写成 provider\/id），见 ADR 0019/,
    ],
  ];
  for (const [route, pattern] of cases) {
    assert.throws(() => validateRoute(route, piCatalog), pattern, route.agent);
  }
});

test("Route validation accepts pi provider/id models and efforts from the catalog", () => {
  assert.doesNotThrow(() =>
    validateRoute({ agent: "pi", model: "zai-coding-cn/glm-5.3", effort: "high" }, piCatalog),
  );
  assert.throws(
    () => validateRoute({ agent: "pi", model: "zai-coding-cn/glm-5.3", effort: "medium" }, piCatalog),
    /pi\/zai-coding-cn\/glm-5\.3 does not support effort "medium" \(supported: low, high, max\)/,
  );
});

test("Route text rejects unknown keys, bad lines, and missing Stage lines", () => {
  assert.throws(
    () =>
      setRoutesText(ROUTE_TABLE_TEXT, "unknown", {
        agent: "claude",
        model: "opus",
      }),
    /unknown route key: unknown/,
  );
  assert.throws(
    () =>
      parseRoutes(
        ROUTE_TABLE_TEXT.replace("design = claude / opus / high", "bogus line"),
      ),
    /invalid route line 3: bogus line/,
  );
  assert.throws(
    () =>
      parseRoutes(
        ROUTE_TABLE_TEXT.replace("design = claude / opus / high\n", ""),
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
    () => setRoutesText(ROUTE_TABLE_TEXT, "report_interval", "30x"),
    /invalid report_interval: 30x/,
  );
});

test("watch_interval parses, validates, defaults, and renders in the menu", () => {
  assert.match(ROUTE_TABLE_TEXT, /watch_interval = 30s/);
  assert.equal(parseRoutes(ROUTE_TABLE_TEXT).watchInterval, "30s");

  const oldText = ROUTE_TABLE_TEXT.replace("watch_interval = 30s\n", "");
  assert.equal(parseRoutes(oldText).watchInterval, "60s");
  assert.throws(() => parseRoutes(`${oldText}watch_interval = 0m\n`), /invalid watch_interval.*0m/);
  assert.throws(() => setRoutesText(oldText, "watch_interval", "5x"), /invalid watch_interval: 5x/);

  const next = setRoutesText(oldText, "watch_interval", "1h");
  assert.equal(parseRoutes(next).watchInterval, "1h");
  assert.equal(buildRoutesMenu(parseRoutes(next), { agents: [] }).watchInterval, "1h");
  assert.throws(() => setRoutesText(ROUTE_TABLE_TEXT, "watch", { agent: "codex", model: "glm-5.3" }), /unknown route key: watch/);
});

test("flowctl routes set updates watch_interval in the Route table", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-")), "routes");
  await writeFile(file, ROUTE_TABLE_TEXT, "utf8");
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../skills/flow/flowctl.mjs", import.meta.url)), "routes", "set", "watch_interval", "1h"], {
    env: { ...process.env, FLOW_ROUTES_FILE: file },
    encoding: "utf8",
  });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, "watch_interval = 1h\n");
  assert.match(await readFile(file, "utf8"), /watch_interval = 1h/);
});

test("routes set writes a pi provider/id model and validates it against the pi catalog", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-pi-")), "routes");
  await writeFile(file, ROUTE_TABLE_TEXT, "utf8");
  const { bin, files } = await orcaPath();
  const result = spawnSync(
    process.execPath,
    [flowctl, "routes", "set", "implement", "pi", "zai-coding-cn/glm-5.3", "high"],
    { env: { FLOW_ROUTES_FILE: file, ...(await orcaEnv(files, bin)) }, encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "implement = pi / zai-coding-cn/glm-5.3 / high\n");
  const text = await readFile(file, "utf8");
  assert.match(text, /implement = pi \/ zai-coding-cn\/glm-5\.3 \/ high/);
  assert.deepEqual(parseRoutes(text).routes.implement, {
    agent: "pi",
    model: "zai-coding-cn/glm-5.3",
    effort: "high",
  });
});

test("routes set writes the canonical dsh model id when the user gives its label", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-dsh-")), "routes");
  await writeFile(file, ROUTE_TABLE_TEXT, "utf8");
  const { bin, files } = await orcaPath({ installed: installedWithDsh });
  const result = spawnSync(
    process.execPath,
    [flowctl, "routes", "set", "implement", "dsh", "deepseek-v4-pro", "high"],
    { env: { FLOW_ROUTES_FILE: file, ...(await orcaEnv(files, bin)) }, encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'implement = dsh / ["deepseek-official","deepseek-v4-pro"] / high\n');
  const text = await readFile(file, "utf8");
  assert.match(text, /implement = dsh \/ \["deepseek-official","deepseek-v4-pro"\] \/ high/);
  assert.deepEqual(parseRoutes(text).routes.implement, {
    agent: "dsh",
    model: '["deepseek-official","deepseek-v4-pro"]',
    effort: "high",
  });
});

test("routes set accepts only a positive integer for max_workers", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-")), "routes");
  await writeFile(file, ROUTE_TABLE_TEXT, "utf8");
  const run = (value) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../skills/flow/flowctl.mjs", import.meta.url)), "routes", "set", "max_workers", value],
      { env: { ...process.env, FLOW_ROUTES_FILE: file }, encoding: "utf8" },
    );

  const accepted = run("2");
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stdout, "max_workers = 2\n");
  assert.match(await readFile(file, "utf8"), /max_workers = 2\n/);

  for (const value of ["0", "-1", "1.5", "two"]) {
    const rejected = run(value);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /invalid max_workers: /);
  }
});

test("routes init claude writes the Claude Route preset", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-init-")), "routes");
  const result = await runRoutesInit(["claude"], { file });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    await readFile(file, "utf8"),
    [
      "# Route preset: claude",
      "coordinator = claude / sonnet / low",
      "design = claude / opus / high",
      "implement = claude / opus / high",
      "review = claude / opus / high",
      "diagnose = claude / opus / high",
      "report_interval = 30m",
      "watch_interval = 60s",
      "",
    ].join("\n"),
  );
  assert.equal(result.stdout, await readFile(file, "utf8"));
});

test("routes init creates the config directory when it is missing", async () => {
  const root = await trackedMkdtemp(join(tmpdir(), "flow-routes-init-missing-"));
  const file = join(root, "config", "orca-workflow", "routes");
  const result = await runRoutesInit(["claude"], { file });

  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(file, "utf8"), /# Route preset: claude/);
  assert.match(await readFile(file, "utf8"), /coordinator = claude \/ sonnet \/ low/);
});

test("routes init codex uses the catalog's default codex model", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-init-")), "routes");
  const result = await runRoutesInit(["codex"], { file });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    await readFile(file, "utf8"),
    [
      "# Route preset: codex",
      "coordinator = codex / glm-5.3 / low",
      "design = codex / glm-5.3 / high",
      "implement = codex / glm-5.3 / high",
      "review = codex / glm-5.3 / high",
      "diagnose = codex / glm-5.3 / high",
      "report_interval = 30m",
      "watch_interval = 60s",
      "",
    ].join("\n"),
  );
});

test("routes init mixed uses the requested codex model for its codex Stages", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-init-")), "routes");
  const result = await runRoutesInit(["mixed", "--codex-model", "glm-5.4"], { file });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    await readFile(file, "utf8"),
    [
      "# Route preset: mixed",
      "coordinator = codex / glm-5.4 / low",
      "design = claude / opus / high",
      "implement = codex / glm-5.4 / high",
      "review = claude / opus / high",
      "diagnose = claude / opus / high",
      "report_interval = 30m",
      "watch_interval = 60s",
      "",
    ].join("\n"),
  );
});

test("routes init claude ignores --codex-model", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-init-")), "routes");
  const result = await runRoutesInit(["claude", "--codex-model", "glm-5.4"], { file });

  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(file, "utf8"), /coordinator = claude \/ sonnet \/ low/);
  assert.doesNotMatch(await readFile(file, "utf8"), /codex/);
});

test("routes init requires --codex-model when the codex catalog has no default", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-init-")), "routes");
  const noDefault = { ...codexModels, models: codexModels.models.map((model) => ({ ...model, isDefault: false })) };
  const result = await runRoutesInit(["codex"], { file, codexModels: noDefault });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /codex has no default model; pass --codex-model <id>/);
  await assert.rejects(readFile(file));
});

test("routes init reports a missing codex agent instead of a missing default model", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-init-")), "routes");
  const installedWithoutCodex = {
    ...installed,
    agents: installed.agents.filter((agent) => agent.id !== "codex"),
  };
  const result = await runRoutesInit(["codex"], { file, installed: installedWithoutCodex });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /agent "codex" is not installed/);
  assert.doesNotMatch(result.stderr, /codex has no default model/);
  await assert.rejects(readFile(file));
});

test("routes init omits effort when the codex model does not support it", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-init-")), "routes");
  const noEfforts = { ...codexModels, models: [{ id: "glm-5-turbo", label: "GLM 5 Turbo", isDefault: true }] };
  const result = await runRoutesInit(["codex"], { file, codexModels: noEfforts });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    await readFile(file, "utf8"),
    [
      "# Route preset: codex",
      "coordinator = codex / glm-5-turbo",
      "design = codex / glm-5-turbo",
      "implement = codex / glm-5-turbo",
      "review = codex / glm-5-turbo",
      "diagnose = codex / glm-5-turbo",
      "report_interval = 30m",
      "watch_interval = 60s",
      "",
    ].join("\n"),
  );
});

test("routes init refuses invalid Routes and never writes a partial table", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-init-")), "routes");
  const result = await runRoutesInit(["codex", "--codex-model", "unknown"], { file });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /agent "codex" does not have model "unknown"/);
  await assert.rejects(readFile(file));
});

test("routes init overwrites an existing Route table only with --force", async () => {
  const file = join(await trackedMkdtemp(join(tmpdir(), "flow-routes-init-")), "routes");
  await writeFile(file, "keep\n", "utf8");
  const refused = await runRoutesInit(["codex"], { file });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Route table already exists: .* \(use --force to overwrite\)/);
  assert.equal(await readFile(file, "utf8"), "keep\n");

  const forced = await runRoutesInit(["codex", "--force"], { file });
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(await readFile(file, "utf8"), /# Route preset: codex/);
});

test("routes default describes the three presets and routes init usage", () => {
  const result = spawnSync(process.execPath, [flowctl, "routes", "default"], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /- claude: /);
  assert.match(result.stdout, /- codex: /);
  assert.match(result.stdout, /- mixed: /);
  assert.match(result.stdout, /usage: routes init <claude\|codex\|mixed> \[--codex-model <id>\] \[--force\]/);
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
  const menu = buildRoutesMenu(parseRoutes(ROUTE_TABLE_TEXT), catalogWithFailure);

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
    efforts: [
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
      { value: "xhigh", label: "Extra high" },
      { value: "max", label: "Max" },
    ],
    defaultEffort: "medium",
  });
  assert.deepEqual(menu.agents[1].models[0].efforts.map((effort) => effort.value), ["low", "high", "max"]);
  assert.equal(menu.agents[1].models[0].isDefault, true);
  assert.equal(menu.reportInterval, "30m");
});

test("menu data lists only the four Supported agents", () => {
  const installedWithOthers = {
    ...installed,
    agents: [
      ...installed.agents,
      { id: "kimi", name: "Kimi" },
      { id: "opencode", name: "OpenCode" },
    ],
  };
  const kimiModels = {
    agent: "kimi",
    models: [{ id: "moonshot-v1", label: "Moonshot v1", isDefault: true, efforts: [{ value: "low" }] }],
  };
  const opencodeModels = {
    agent: "opencode",
    models: [{ id: "glm-5.3", label: "GLM 5.3", isDefault: true, efforts: [{ value: "low" }] }],
  };
  const catalogWithOthers = normalizeCatalog(
    installedWithOthers,
    [codexModels, claudeModels, piModels, kimiModels, opencodeModels],
  );
  const menu = buildRoutesMenu(parseRoutes(ROUTE_TABLE_TEXT), catalogWithOthers);

  assert.deepEqual(menu.agents.map((agent) => agent.id), ["claude", "codex", "pi"]);
  assert.deepEqual(
    menu.agents.find((agent) => agent.id === "pi").models.map((model) => model.id),
    ["zai-coding-cn/glm-5.3", "zai-coding-cn/glm-5.3-flash"],
  );
});
