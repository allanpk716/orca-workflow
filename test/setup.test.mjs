import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  claudeEnvironment,
  detectEnvironment,
  loadProviders,
  mergeCodexConfig,
  mergeModelsCatalog,
  piStatus,
  planSetup,
  renderPlan,
  renderDetect,
  renderVerify,
  verifySetup,
} from "../skills/flow/setup.mjs";
import { normalizeCatalog } from "../skills/flow/flowctl.mjs";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";

const flowctl = fileURLToPath(new URL("../skills/flow/flowctl.mjs", import.meta.url));
const installed = { agents: [{ id: "claude" }, { id: "codex" }, { id: "pi" }] };
const models = {
  claude: {
    agent: "claude",
    models: [
      { id: "opus", label: "Opus", isDefault: true, efforts: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
      { id: "sonnet", label: "Sonnet", efforts: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
      { id: "haiku", label: "Haiku", efforts: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
    ],
  },
  codex: {
    agent: "codex",
    models: [
      { id: "gpt-test", label: "GPT Test", isDefault: true, efforts: [{ value: "low" }, { value: "high" }] },
      { id: "glm-5.3", label: "glm-5.3", efforts: [{ value: "low" }, { value: "high" }] },
    ],
  },
  pi: {
    agent: "pi",
    models: [
      { id: "openai/gpt-test", isDefault: true, efforts: [{ value: "low" }, { value: "high" }] },
      { id: "zai-coding-cn/glm-5.3", efforts: [{ value: "low" }, { value: "high" }] },
      { id: "zai-coding-cn/glm-5.3-flash", efforts: [{ value: "low" }, { value: "high" }] },
    ],
  },
  dsh: {
    agent: "dsh",
    models: [
      {
        id: '["deepseek-official","deepseek-v4-pro"]',
        label: "deepseek-v4-pro",
        isDefault: true,
        efforts: [{ value: "low" }, { value: "high" }],
      },
      {
        id: '["deepseek-official","DeepSeek-V4.1-Flash"]',
        label: "DeepSeek-V4.1-Flash",
        isDefault: false,
        efforts: [{ value: "low" }, { value: "high" }],
      },
    ],
  },
};
const catalog = normalizeCatalog(installed, [models.codex, models.claude, models.pi]);
const dshCatalog = normalizeCatalog({ agents: [{ id: "dsh" }] }, [models.dsh]);
const thirdPartyClaudeCatalog = {
  agent: "claude",
  models: [
    { id: "opus", label: "deepseek-v4-pro", isDefault: true, efforts: [{ value: "low" }, { value: "high" }] },
  ],
};

function claudeJson(fields) {
  return [
    "warning before json",
    JSON.stringify({ subtype: "success", ...fields }),
    "warning after json",
  ].join("\n");
}

function claudeRun({ code = 0, error = null, fields = {} } = {}) {
  return { stdout: claudeJson(fields), stderr: "", code, signal: null, error };
}

async function writeClaudeRoutes(routesFile, model = "opus") {
  const stages = ["coordinator", "design", "implement", "review", "diagnose"];
  const lines = stages.map((stage) => `${stage} = claude / ${model} / high`);
  await writeFile(routesFile, `${[...lines, "report_interval = 30m"].join("\n")}\n`, "utf8");
}

function expectedClaudeCommand(model) {
  return [
    "claude",
    "-p",
    "只回复 ok",
    "--model",
    model,
    "--output-format",
    "json",
    "--no-session-persistence",
    "--safe-mode",
    "--tools",
    "",
  ];
}

async function verifyClaude({
  routesFile,
  claudeCatalog = models.claude,
  run,
  env = {},
} = {}) {
  const orca = async (command, args) => {
    if (command === "agent" && args[0] === "installed") return { agents: [{ id: "claude" }] };
    if (command === "agent" && args[0] === "models") return claudeCatalog;
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  return verifySetup({ routesFile, orca, run, smoke: true, env });
}

test("provider recipes load and reject broken or incomplete data", async () => {
  const providers = loadProviders();
  assert.deepEqual(
    providers.providers.map((provider) => provider.id),
    ["anthropic", "openai", "glm", "kimi", "minimax", "qwen", "deepseek", "openrouter"],
  );
  assert.equal(providers.providers.find((provider) => provider.id === "glm").codingRank, 1);
  assert.equal(providers.providers.find((provider) => provider.id === "anthropic").judgmentRank, 1);
  const minimax = providers.providers.find((provider) => provider.id === "minimax");
  assert.equal(minimax.keyUrl, "https://platform.minimaxi.com/user-center/basic-information/interface-key");
  assert.deepEqual(
    minimax.agents.pi,
    {
      provider: "minimax-cn",
      models: {
        strong: "minimax-cn/MiniMax-M4",
        coding: "minimax-cn/MiniMax-M4",
        cheap: "minimax-cn/MiniMax-M3.1-Flash",
      },
      status: "docs-only",
    },
  );
  const deepseek = providers.providers.find((provider) => provider.id === "deepseek");
  assert.equal(deepseek.agents.pi.status, "verified");
  assert.deepEqual(
    deepseek.agents.pi.models,
    {
      strong: "deepseek/deepseek-v4-pro",
      coding: "deepseek/deepseek-v4-pro",
      cheap: "deepseek/deepseek-flash",
    },
  );
  assert.deepEqual(
    deepseek.agents.dsh.models,
    {
      strong: "deepseek-v4-pro",
      coding: "deepseek-v4-pro",
      cheap: "deepseek-v4-flash",
    },
  );
  assert.deepEqual(
    Object.fromEntries(providers.providers.map((provider) => [provider.id, provider.modelsDocUrl ?? null])),
    {
      anthropic: null,
      openai: null,
      glm: "https://docs.bigmodel.cn/cn/coding-plan/quick-start",
      kimi: "https://platform.kimi.ai/docs/api/overview",
      minimax: "https://platform.minimax.io/docs/guides/text-generation",
      qwen: "https://help.aliyun.com/en/model-studio/claude-code",
      deepseek: "https://api-docs.deepseek.com/guides/anthropic_api",
      openrouter: "https://openrouter.ai/models",
    },
  );

  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-provider-"));
  const bad = path.join(root, "providers.json");
  await writeFile(bad, "{", "utf8");
  assert.throws(() => loadProviders(bad), /providers.json is invalid/);
  await writeFile(bad, JSON.stringify({ providers: [{ id: "glm", name: "GLM", keyUrl: "https://example", agents: {} }] }), "utf8");
  assert.throws(() => loadProviders(bad), /provider "glm" is missing judgmentRank/);
});

test("plan assigns Kimi to codex without Pi and to Pi when Pi is available", () => {
  const providers = loadProviders();
  const noPi = planSetup({
    accounts: ["kimi"],
    detection: { installedAgents: ["codex"], piReal: false },
    providers,
    catalog,
  });
  assert.deepEqual(noPi.assignment.codex, { provider: "kimi" });
  assert.equal(noPi.routes.design.agent, "codex");

  const withPi = planSetup({
    accounts: ["kimi"],
    detection: { installedAgents: ["codex", "pi"], piReal: true },
    providers,
    catalog,
  });
  assert.deepEqual(withPi.assignment.pi, [{ provider: "kimi" }]);
  assert.equal(withPi.routes.design.agent, "pi");

  const claudeFallback = planSetup({
    accounts: ["kimi"],
    detection: { installedAgents: ["claude"], piReal: false },
    providers,
    catalog,
  });
  assert.deepEqual(claudeFallback.assignment.claude, { provider: "kimi" });
  assert.equal(claudeFallback.routes.design.agent, "claude");
});

test("plan uses Claude for every Stage when Anthropic is the only account", () => {
  const plan = planSetup({
    accounts: ["anthropic"],
    detection: { installedAgents: ["claude"], piReal: false },
    providers: loadProviders(),
    catalog,
  });

  assert.deepEqual(plan.assignment.claude, { provider: "anthropic" });
  assert.deepEqual(plan.routes.coordinator, { agent: "claude", model: "haiku", effort: "low" });
  for (const stage of ["design", "implement", "review", "diagnose"]) {
    assert.deepEqual(plan.routes[stage], { agent: "claude", model: "opus", effort: "high" });
  }
});

test("plan warns when an Anthropic or OpenAI account has no matching agent", () => {
  const providers = loadProviders();
  const anthropic = planSetup({
    accounts: ["anthropic", "glm"],
    detection: { installedAgents: ["pi"], piReal: true },
    providers,
    catalog,
  });
  assert.deepEqual(anthropic.unassigned, ["anthropic"]);
  assert.deepEqual(anthropic.warnings, [{
    provider: "anthropic",
    agent: "claude",
    message: "Anthropic 账号没用上：Orca 没检测到 claude，推荐 Route 里不会有它的模型。装好 claude 后重跑 setup plan",
    command: "npm install -g @anthropic-ai/claude-code@latest",
  }]);
  assert.deepEqual(anthropic.assignment.pi, [{ provider: "glm" }]);
  assert.equal(anthropic.routes.design.agent, "pi");
  assert.deepEqual(anthropic.steps.find((step) => step.provider === "anthropic"), {
    actor: "human",
    agent: null,
    provider: "anthropic",
    summary: "Anthropic 账号没用上：Orca 没检测到 claude，推荐 Route 里不会有它的模型。装好 claude 后重跑 setup plan",
    command: "npm install -g @anthropic-ai/claude-code@latest",
  });
  const anthropicPlanText = renderPlan(anthropic);
  assert.match(anthropicPlanText, /^警告：$/m);
  assert.match(anthropicPlanText, /^- Anthropic 账号没用上：Orca 没检测到 claude[^\n]*$/m);
  assert.match(anthropicPlanText, /npm install -g @anthropic-ai\/claude-code@latest/);

  const openai = planSetup({
    accounts: ["openai", "glm"],
    detection: { installedAgents: ["pi"], piReal: true },
    providers,
    catalog,
  });
  assert.deepEqual(openai.unassigned, ["openai"]);
  assert.deepEqual(openai.warnings, [{
    provider: "openai",
    agent: "codex",
    message: "OpenAI 账号没用上：Orca 没检测到 codex，推荐 Route 里不会有它的模型。装好 codex 后重跑 setup plan",
    command: "npm install -g @openai/codex",
  }]);
  assert.equal(openai.routes.design.agent, "pi");
  assert.match(renderPlan(openai), /^警告：\n- OpenAI 账号没用上[^\n]*codex[^\n]*npm install -g @openai\/codex$/m);

  const complete = planSetup({
    accounts: ["anthropic", "openai", "glm"],
    detection: { installedAgents: ["claude", "codex", "pi"], piReal: true },
    providers,
    catalog,
  });
  assert.deepEqual(complete.unassigned, []);
  assert.deepEqual(complete.warnings, []);
  assert.ok(!renderPlan(complete).includes("警告"));
});

test("plan throws with install commands when no account can be assigned", () => {
  let error;
  try {
    planSetup({
      accounts: ["anthropic"],
      detection: { installedAgents: [], piReal: false },
      providers: loadProviders(),
      catalog,
    });
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error instanceof Error);
  assert.match(error.message, /^no provider can be assigned to an installed agent[^\n]*\n/);
  assert.match(error.message, /Orca 没检测到 claude/);
  assert.match(error.message, /npm install -g @anthropic-ai\/claude-code@latest/);
});

test("plan warns for an unassigned third-party account and preserves the account order", () => {
  const plan = planSetup({
    accounts: ["kimi", "anthropic", "glm"],
    detection: { installedAgents: ["codex"], piReal: false },
    providers: loadProviders(),
    catalog,
  });

  assert.deepEqual(plan.assignment.codex, { provider: "glm" });
  assert.deepEqual(plan.unassigned, ["kimi", "anthropic"]);
  assert.deepEqual(plan.warnings.map((warning) => warning.provider), ["kimi", "anthropic"]);
  assert.deepEqual(plan.warnings[0], {
    provider: "kimi",
    agent: "pi",
    message: "Kimi 账号没用上：没检测到真 Pi，推荐 Route 里不会有它的模型。装好真 Pi 后重跑 setup plan",
    command: "npm install -g @earendil-works/pi-coding-agent",
  });
  assert.deepEqual(plan.steps.find((step) => step.provider === "kimi"), {
    actor: "human",
    agent: null,
    provider: "kimi",
    summary: "Kimi 账号没用上：没检测到真 Pi，推荐 Route 里不会有它的模型。装好真 Pi 后重跑 setup plan",
    command: "npm install -g @earendil-works/pi-coding-agent",
  });
});

test("plan includes the dsh setup step only when a recommended Route uses dsh", () => {
  const providers = loadProviders();
  const noDshRoute = planSetup({
    accounts: ["anthropic", "glm", "deepseek"],
    detection: { installedAgents: ["claude", "codex", "dsh"], piReal: false, dshAvailable: true },
    providers,
    catalog,
  });

  assert.deepEqual(noDshRoute.assignment.dsh, { provider: "deepseek" });
  assert.ok(Object.values(noDshRoute.routes).every((route) => route.agent !== "dsh"));
  assert.ok(!noDshRoute.steps.some((step) => step.agent === "dsh"));

  const usesDsh = planSetup({
    accounts: ["deepseek"],
    detection: { installedAgents: ["dsh"], piReal: false, dshAvailable: true },
    providers,
    catalog: dshCatalog,
  });
  assert.ok(Object.values(usesDsh.routes).every((route) => route.agent === "dsh"));
  assert.equal(
    usesDsh.steps.find((step) => step.agent === "dsh")?.summary,
    "在 Orca 里把 dsh 设为 Chat 模式并登录 DeepSeek",
  );
});

test("plan resolves dsh recipe labels to catalog model ids", () => {
  const pro = '["deepseek-official","deepseek-v4-pro"]';
  const flash = '["deepseek-official","deepseek-v4-flash"]';
  const cheapLabelCatalog = normalizeCatalog(
    { agents: [{ id: "dsh" }] },
    [{
      agent: "dsh",
      models: [
        {
          id: pro,
          label: "deepseek-v4-pro",
          isDefault: true,
          efforts: [{ value: "low" }, { value: "high" }],
        },
        {
          id: flash,
          label: "deepseek-v4-flash",
          isDefault: false,
          efforts: [{ value: "low" }, { value: "high" }],
        },
      ],
    }],
  );
  const detection = { installedAgents: ["dsh"], piReal: false, dshAvailable: true };

  const plan = planSetup({
    accounts: ["deepseek"],
    detection,
    providers: loadProviders(),
    catalog: cheapLabelCatalog,
  });
  for (const stage of ["design", "review", "diagnose", "implement"]) {
    assert.deepEqual(plan.routes[stage], { agent: "dsh", model: pro, effort: "high" }, stage);
  }
  assert.deepEqual(plan.routes.coordinator, { agent: "dsh", model: flash, effort: "low" });

  const providers = loadProviders();
  providers.providers.find((provider) => provider.id === "deepseek").agents.dsh.models.strong = "unknown-model";
  const fallback = planSetup({
    accounts: ["deepseek"],
    detection,
    providers,
    catalog: dshCatalog,
  });
  assert.equal(fallback.routes.review.model, pro);
  assert.deepEqual(fallback.missingModels, []);
});

test("plan puts judgment on Claude and implementation on GLM through Pi when possible", () => {
  const plan = planSetup({
    accounts: ["anthropic", "glm"],
    detection: { installedAgents: ["claude", "codex", "pi"], piReal: true },
    providers: loadProviders(),
    catalog,
  });

  assert.deepEqual(plan.assignment.claude, { provider: "anthropic" });
  assert.deepEqual(plan.assignment.pi, [{ provider: "glm" }]);
  assert.deepEqual(plan.routes.design, { agent: "claude", model: "opus", effort: "high" });
  assert.deepEqual(plan.routes.implement, { agent: "pi", model: "zai-coding-cn/glm-5.3", effort: "high" });
  assert.deepEqual(plan.routes.coordinator, {
    agent: "pi",
    model: "zai-coding-cn/glm-5.3-flash",
    effort: "low",
  });

  const noPi = planSetup({
    accounts: ["anthropic", "glm"],
    detection: { installedAgents: ["claude", "codex"], piReal: false },
    providers: loadProviders(),
    catalog,
  });
  assert.deepEqual(noPi.assignment.codex, { provider: "glm" });
  assert.deepEqual(noPi.routes.implement, { agent: "codex", model: "glm-5.3", effort: "high" });
});

test("plan uses OpenAI catalog defaults for judgment and Pi GLM for implementation", () => {
  const plan = planSetup({
    accounts: ["openai", "glm"],
    detection: { installedAgents: ["codex", "pi"], piReal: true },
    providers: loadProviders(),
    catalog,
  });

  assert.deepEqual(plan.assignment.codex, { provider: "openai" });
  assert.deepEqual(plan.routes.design, { agent: "codex", model: "gpt-test", effort: "high" });
  assert.deepEqual(plan.routes.implement, { agent: "pi", model: "zai-coding-cn/glm-5.3", effort: "high" });
});

test("plan leaves an OpenAI placeholder when the codex catalog has no OpenAI model", () => {
  const providers = loadProviders();
  const glmOnlyCatalog = normalizeCatalog(
    { agents: [{ id: "codex" }] },
    [{
      agent: "codex",
      models: [{ id: "glm-5.3", label: "glm-5.3", efforts: [{ value: "low" }, { value: "high" }] }],
    }],
  );
  const detection = {
    installedAgents: ["codex"],
    piReal: false,
    codexLoggedIn: false,
    codexConfig: {
      provider: "custom",
      baseUrl: "https://open.bigmodel.cn/api/v1",
      catalogFile: "~/.codex/models.json",
    },
  };

  const plan = planSetup({
    accounts: ["openai"],
    detection,
    providers,
    catalog: glmOnlyCatalog,
  });

  assert.deepEqual(plan.routes.design, { agent: "codex", model: "<OpenAI 模型 id>", effort: "high" });
  assert.deepEqual(plan.routes.implement, { agent: "codex", model: "<OpenAI 模型 id>", effort: "high" });
  assert.deepEqual(plan.missingModels.map((provider) => provider.id), ["openai"]);
  assert.match(
    plan.steps.find((step) => step.summary.includes("OpenAI 目录还没有模型"))?.summary ?? "",
    /先完成 codex login 与 setup codex --provider openai，再重跑 setup routes/,
  );

  const overridden = planSetup({
    accounts: ["openai"],
    detection,
    providers,
    catalog: glmOnlyCatalog,
    modelOverrides: { openai: "gpt-test" },
  });
  assert.deepEqual(overridden.routes.design, { agent: "codex", model: "gpt-test", effort: "high" });
  assert.deepEqual(overridden.missingModels, []);
  assert.match(
    overridden.steps.find((step) => step.agent === "routes").command,
    /--model openai=gpt-test/,
  );
});

test("plan review keeps OpenAI selected while its model is pending", () => {
  const providers = loadProviders();
  const detection = {
    installedAgents: ["claude", "codex", "pi"],
    piReal: true,
    dshAvailable: false,
    codexLoggedIn: false,
    codexConfig: {
      provider: "custom",
      baseUrl: "https://open.bigmodel.cn/api/v1",
      catalogFile: "~/.codex/models.json",
    },
  };
  const noOpenAiCatalog = normalizeCatalog(installed, [
    {
      agent: "codex",
      models: [{ id: "glm-5.3", label: "glm-5.3", efforts: [{ value: "low" }, { value: "high" }] }],
    },
    models.claude,
    models.pi,
  ]);

  const available = planSetup({
    accounts: ["anthropic", "openai", "glm"],
    detection,
    providers,
    catalog,
  });
  assert.deepEqual(available.routes.review, { agent: "codex", model: "gpt-test", effort: "high" });

  const pending = planSetup({
    accounts: ["anthropic", "openai", "glm"],
    detection,
    providers,
    catalog: noOpenAiCatalog,
  });
  assert.deepEqual(pending.routes.review, { agent: "codex", model: "<OpenAI 模型 id>", effort: "high" });
  assert.deepEqual(pending.missingModels.map((provider) => provider.id), ["openai"]);
  assert.match(pending.routeReasons.review, /模型待你确认/);
  assert.match(
    pending.steps.find((step) => step.summary.includes("OpenAI 目录还没有模型"))?.summary ?? "",
    /先完成 codex login 与 setup codex --provider openai，再重跑 setup routes/,
  );
});

test("plan review prefers a different provider from implementation and design when possible", () => {
  const detection = {
    installedAgents: ["claude", "codex", "pi"],
    piReal: true,
    dshAvailable: false,
  };
  const cases = [
    {
      accounts: ["glm", "minimax", "deepseek"],
      design: { agent: "pi", model: "zai-coding-cn/glm-5.4", effort: "high" },
      diagnose: { agent: "pi", model: "zai-coding-cn/glm-5.4", effort: "high" },
      implement: { agent: "pi", model: "zai-coding-cn/glm-5.3", effort: "high" },
      review: { agent: "pi", model: "deepseek/deepseek-v4-pro", effort: "high" },
      coordinator: { agent: "pi", model: "zai-coding-cn/glm-5.3-flash", effort: "low" },
    },
    {
      accounts: ["anthropic", "glm"],
      design: { agent: "claude", model: "opus", effort: "high" },
      diagnose: { agent: "claude", model: "opus", effort: "high" },
      implement: { agent: "pi", model: "zai-coding-cn/glm-5.3", effort: "high" },
      review: { agent: "claude", model: "opus", effort: "high" },
      coordinator: { agent: "pi", model: "zai-coding-cn/glm-5.3-flash", effort: "low" },
    },
    {
      accounts: ["anthropic", "openai", "glm"],
      design: { agent: "claude", model: "opus", effort: "high" },
      diagnose: { agent: "claude", model: "opus", effort: "high" },
      implement: { agent: "pi", model: "zai-coding-cn/glm-5.3", effort: "high" },
      review: { agent: "codex", model: "gpt-test", effort: "high" },
      coordinator: { agent: "pi", model: "zai-coding-cn/glm-5.3-flash", effort: "low" },
    },
    {
      accounts: ["anthropic", "openai"],
      design: { agent: "claude", model: "opus", effort: "high" },
      diagnose: { agent: "claude", model: "opus", effort: "high" },
      implement: { agent: "codex", model: "gpt-test", effort: "high" },
      review: { agent: "claude", model: "opus", effort: "high" },
      coordinator: { agent: "codex", model: "gpt-test", effort: "low" },
    },
  ];
  for (const expected of cases) {
    const plan = planSetup({
      accounts: expected.accounts,
      detection,
      providers: loadProviders(),
      catalog,
    });
    for (const stage of ["design", "diagnose", "implement", "review", "coordinator"]) {
      assert.deepEqual(plan.routes[stage], expected[stage], `${expected.accounts.join(",")} ${stage}`);
    }
    assert.match(plan.routeReasons.review, /和实现用不同厂商，交叉检查/);
    assert.equal(plan.steps.filter((step) => step.agent === "routes").length, 1);
  }
});

test("plan reasons group stages by their actual Route and describe cross-provider review", () => {
  const plan = planSetup({
    accounts: ["glm", "minimax", "deepseek"],
    detection: { installedAgents: ["pi"], piReal: true, dshAvailable: false },
    providers: loadProviders(),
    catalog,
  });

  assert.equal(
    plan.reasons.judgment,
    "设计、诊断用 pi / zai-coding-cn/glm-5.4（智谱 GLM）：你账号里判断最强。",
  );
  assert.equal(
    plan.reasons.review,
    "审查用 pi / deepseek/deepseek-v4-pro（DeepSeek）：你账号里判断次强、和实现用不同厂商，交叉检查。",
  );
  assert.equal(
    plan.reasons.implement,
    "实现用 pi / zai-coding-cn/glm-5.3（智谱 GLM）：写代码性价比最高。",
  );
  assert.equal(plan.routeReasons.review, plan.reasons.review);
  assert.equal(plan.routeReasons.design, plan.reasons.judgment);
  assert.equal(plan.routeReasons.diagnose, plan.reasons.judgment);
  assert.match(plan.routeReasons.design, /^设计、诊断用/);
  assert.ok(!plan.routeReasons.review.includes("判断最强"));
});

test("plan treats OpenAI Codex as ChatGPT subscription login rather than an API key", () => {
  const providers = loadProviders();
  const pending = planSetup({
    accounts: ["openai"],
    detection: {
      installedAgents: ["codex"],
      piReal: false,
      codexLoggedIn: false,
      codexConfig: { provider: "custom", baseUrl: "https://open.bigmodel.cn/api/v1", catalogFile: "~/.codex/models.json" },
    },
    providers,
    catalog,
  });
  const codexSteps = pending.steps.filter((step) => step.agent === "codex");
  assert.deepEqual(
    codexSteps.map((step) => [step.actor, step.summary]),
    [
      ["human", "运行 codex login，用 ChatGPT 账号登录"],
      ["flow", "把 codex 切到 OpenAI 订阅并改用内置模型目录"],
    ],
  );
  assert.ok(!pending.steps.some((step) => step.summary.includes("<API_KEY>")));

  const done = planSetup({
    accounts: ["openai"],
    detection: {
      installedAgents: ["codex"],
      piReal: false,
      codexLoggedIn: true,
      codexConfig: { provider: "openai", baseUrl: null, catalogFile: null },
    },
    providers,
    catalog,
  });
  assert.equal(done.steps.filter((step) => step.agent === "codex").length, 1);
  assert.equal(done.steps.find((step) => step.agent === "codex").actor, "done");

  const catalogPending = planSetup({
    accounts: ["openai"],
    detection: {
      installedAgents: ["codex"],
      piReal: false,
      codexLoggedIn: true,
      codexConfig: { provider: "openai", baseUrl: null, catalogFile: "~/.codex/models.json" },
      codexCatalogModels: ["glm-5.3"],
    },
    providers,
    catalog,
  });
  assert.deepEqual(
    catalogPending.steps.filter((step) => step.agent === "codex").map((step) => [step.actor, step.summary]),
    [["flow", "把 codex 切到 OpenAI 订阅并改用内置模型目录"]],
  );
});

test("plan uses provider-scoped models and asks for missing model ids", () => {
  const providers = loadProviders();
  const codexBelongsToGlm = {
    installedAgents: ["codex"],
    piReal: false,
    codexConfig: {
      provider: "zhipu",
      baseUrl: "https://open.bigmodel.cn/api/v1",
      catalogFile: "~/.codex/models.json",
    },
  };
  const plan = planSetup({
    accounts: ["kimi"],
    detection: codexBelongsToGlm,
    providers,
    catalog,
  });

  assert.deepEqual(plan.routes.design, { agent: "codex", model: "<Kimi 模型 id>", effort: "high" });
  assert.deepEqual(plan.routes.implement, { agent: "codex", model: "<Kimi 模型 id>", effort: "high" });
  assert.ok(!JSON.stringify(plan.routes).includes("glm"));
  const prompt = plan.steps.find((step) => step.actor === "human" && step.summary.includes("查 Kimi 的模型 id"));
  assert.ok(prompt);
  assert.match(prompt.summary, /https:\/\/platform\.kimi\.ai\/docs\/api\/overview/);
  assert.match(
    prompt.summary,
    /setup plan --accounts kimi --model kimi=<id>/,
  );

  const overridden = planSetup({
    accounts: ["kimi"],
    detection: codexBelongsToGlm,
    providers,
    catalog,
    modelOverrides: { kimi: "k-test" },
  });
  assert.deepEqual(overridden.routes.design, { agent: "codex", model: "k-test", effort: "high" });
  const routeStep = overridden.steps.find((step) => step.agent === "routes");
  assert.match(routeStep.command, /--model kimi=k-test/);

  const kimiPiCatalog = normalizeCatalog(
    { agents: [{ id: "pi" }] },
    [
      {
        agent: "pi",
        models: [
          { id: "openai/gpt-test", isDefault: true, efforts: [{ value: "low" }, { value: "high" }] },
          { id: "moonshotai-cn/x", efforts: [{ value: "low" }, { value: "high" }] },
        ],
      },
    ],
  );
  const piPlan = planSetup({
    accounts: ["kimi"],
    detection: { installedAgents: ["pi"], piReal: true },
    providers,
    catalog: kimiPiCatalog,
  });
  assert.deepEqual(piPlan.routes.implement, { agent: "pi", model: "moonshotai-cn/x", effort: "high" });
});

test("plan marks already connected agents as done", () => {
  const providers = loadProviders();
  const codexMissingModels = planSetup({
    accounts: ["glm"],
    detection: {
      installedAgents: ["codex"],
      piReal: false,
      codexConfig: {
        provider: "custom",
        baseUrl: "https://open.bigmodel.cn/api/v1/",
        catalogFile: "~/.codex/models.json",
      },
      codexCatalogModels: ["glm-5.4", "glm-5.3"],
    },
    providers,
    catalog,
  });
  const missingStep = codexMissingModels.steps.find((step) => step.agent === "codex");
  assert.equal(missingStep.actor, "flow");
  assert.match(
    missingStep.summary,
    /^flow 补充 models\.json 里缺的模型：glm-5\.3-flash$/,
  );
  assert.equal(missingStep.command, "node skills/flow/flowctl.mjs setup codex --provider glm");
  assert.ok(!codexMissingModels.steps.some((step) => step.summary.includes("<API_KEY>")));

  const codexDone = planSetup({
    accounts: ["glm"],
    detection: {
      installedAgents: ["codex"],
      piReal: false,
      codexConfig: {
        provider: "custom",
        baseUrl: "https://open.bigmodel.cn/api/v1/",
        catalogFile: "~/.codex/models.json",
      },
      codexCatalogModels: ["glm-5.4", "glm-5.3", "glm-5.3-flash"],
    },
    providers,
    catalog,
  });
  assert.equal(codexDone.steps.filter((step) => step.agent === "codex").length, 1);
  assert.equal(codexDone.steps.find((step) => step.agent === "codex").actor, "done");
  assert.match(
    codexDone.steps.find((step) => step.agent === "codex").summary,
    /^已配置：codex 已接 智谱 GLM（provider=custom），无需操作$/,
  );
  assert.ok(!codexDone.steps.some((step) => step.summary.includes("<API_KEY>")));

  const glmClaudeCatalog = normalizeCatalog(
    { agents: [{ id: "claude" }] },
    [
      {
        agent: "claude",
        models: ["opus", "sonnet", "haiku"].map((id) => ({
          id,
          label: "glm-5.4",
          efforts: [{ value: "low" }, { value: "high" }],
        })),
      },
    ],
  );
  const claudeDone = planSetup({
    accounts: ["glm"],
    detection: { installedAgents: ["claude"], piReal: false },
    providers,
    catalog: glmClaudeCatalog,
  });
  assert.equal(claudeDone.steps.find((step) => step.agent === "claude").actor, "done");

  const piDone = planSetup({
    accounts: ["glm"],
    detection: { installedAgents: ["pi"], piReal: true, piReadyProviders: { glm: true } },
    providers,
    catalog,
  });
  assert.equal(piDone.steps.find((step) => step.agent === "pi").actor, "done");
});

test("detectEnvironment checks Pi auth only for selected accounts", async () => {
  const previousCodexHome = process.env.CODEX_HOME;
  const home = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-detect-"));
  process.env.CODEX_HOME = home;
  const calls = [];
  const orca = async (command, args) => {
    if (command === "agent" && args[0] === "installed") return { agents: [{ id: "pi" }] };
    if (command === "agent" && args[0] === "models") return models.pi;
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const run = async (file, args) => {
    calls.push([file, ...args]);
    if (args[0] === "--version") return { stdout: "1.11.0", stderr: "", code: 0, error: null };
    if (args[0] === "auth" && args[1] === "check")
      return { stdout: "provider zai-coding-cn is ready", stderr: "", code: 0, error: null };
    throw new Error(`unexpected pi call: ${args.join(" ")}`);
  };

  try {
    const detection = await detectEnvironment({ orca, run, accounts: ["glm"] });
    assert.equal(detection.piReal, true);
    assert.deepEqual(detection.piReadyProviders, { glm: true });
    assert.deepEqual(calls, [
      ["pi", "--version"],
      ["pi", "auth", "check", "--provider", "zai-coding-cn"],
    ]);
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
});

test("detectEnvironment reports whether Codex is logged in with ChatGPT", async () => {
  const previousCodexHome = process.env.CODEX_HOME;
  const home = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-codex-login-"));
  process.env.CODEX_HOME = home;
  const orca = async (command, args) => {
    if (command === "agent" && args[0] === "installed") return { agents: [{ id: "codex" }] };
    if (command === "agent" && args[0] === "models") return models.codex;
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const run = async (file, args) => {
    if (file === "codex" && args[0] === "login" && args[1] === "status")
      return { stdout: "Not logged in", stderr: "", code: 1, signal: null, error: null };
    if (file === "pi" && args[0] === "--version")
      return { stdout: "", stderr: "not found", code: 127, signal: null, error: new Error("not found") };
    throw new Error(`unexpected process call: ${file} ${args.join(" ")}`);
  };
  try {
    const loggedOut = await detectEnvironment({ orca, run });
    assert.equal(loggedOut.codexLoggedIn, false);
    assert.match(renderDetect(loggedOut), /codex 是否已用 ChatGPT 登录：否/);

    const loggedIn = await detectEnvironment({
      orca,
      run: async (file, args) => {
        if (file === "codex" && args[0] === "login" && args[1] === "status")
          return { stdout: "Logged in", stderr: "", code: 0, signal: null, error: null };
        return run(file, args);
      },
    });
    assert.equal(loggedIn.codexLoggedIn, true);
    assert.match(renderDetect(loggedIn), /codex 是否已用 ChatGPT 登录：是/);
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
});

test("detectEnvironment checks Pi auth with the MiniMax CN provider id", async () => {
  const previousCodexHome = process.env.CODEX_HOME;
  const home = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-detect-minimax-"));
  process.env.CODEX_HOME = home;
  const calls = [];
  const orca = async (command, args) => {
    if (command === "agent" && args[0] === "installed") return { agents: [{ id: "pi" }] };
    if (command === "agent" && args[0] === "models") return models.pi;
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const run = async (file, args) => {
    calls.push([file, ...args]);
    if (args[0] === "--version") return { stdout: "1.11.0", stderr: "", code: 0, signal: null, error: null };
    if (args[0] === "auth" && args[1] === "check")
      return { stdout: "provider minimax-cn is ready", stderr: "", code: 0, signal: null, error: null };
    throw new Error(`unexpected pi call: ${args.join(" ")}`);
  };
  try {
    const detection = await detectEnvironment({ orca, run, accounts: ["minimax"] });
    assert.deepEqual(detection.piReadyProviders, { minimax: true });
    assert.deepEqual(calls, [
      ["pi", "--version"],
      ["pi", "auth", "check", "--provider", "minimax-cn"],
    ]);
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
});

test("detect and plan read codex models.json before calling the setup complete", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-codex-plan-"));
  const config = path.join(root, "config.toml");
  const modelsJson = path.join(root, "models.json");
  const token = "sk-plan-secret-never-print";
  const originalModels = ["glm-5.4", "glm-5.3", "glm-5-turbo", "deepseek-flash"].map((slug) => ({
    slug,
    display_name: slug,
  }));
  await writeFile(config, [
    'model_provider = "custom"',
    'model_catalog_json = "~/.codex/models.json"',
    "",
    "[model_providers.custom]",
    'name = "Custom GLM"',
    'base_url = "https://open.bigmodel.cn/api/v1/"',
    'wire_api = "responses"',
    `experimental_bearer_token = "${token}"`,
  ].join("\n"), "utf8");
  await writeFile(modelsJson, JSON.stringify({ models: originalModels }, null, 2), "utf8");
  const orca = async (command, args) => {
    if (command === "agent" && args[0] === "installed") return { agents: [{ id: "codex" }] };
    if (command === "agent" && args[0] === "models" && args[2] === "codex") {
      return {
        agent: "codex",
        models: ["glm-5.3", "glm-5.3-flash"].map((id) => ({
          id,
          label: id,
          efforts: [{ value: "low" }, { value: "high" }],
        })),
      };
    }
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const run = async () => ({ stdout: "", stderr: "", code: 1, signal: null, error: new Error("pi unavailable") });
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;

  try {
    const detection = await detectEnvironment({ orca, run, accounts: ["glm"] });
    assert.deepEqual(
      detection.codexCatalogModels,
      originalModels.map((model) => model.slug),
    );
    const plan = planSetup({ accounts: ["glm"], detection, providers: loadProviders(), catalog: detection.catalog });
    const step = plan.steps.find((candidate) => candidate.agent === "codex");
    assert.equal(step.actor, "flow");
    assert.equal(step.summary, "flow 补充 models.json 里缺的模型：glm-5.3-flash");
    assert.equal(step.command, "node skills/flow/flowctl.mjs setup codex --provider glm");
    assert.ok(!JSON.stringify(plan).includes(token));

    await writeFile(
      modelsJson,
      JSON.stringify({ models: [...originalModels, { slug: "glm-5.3-flash", display_name: "glm-5.3-flash" }] }, null, 2),
      "utf8",
    );
    const complete = await detectEnvironment({ orca, run, accounts: ["glm"] });
    const completePlan = planSetup({
      accounts: ["glm"],
      detection: complete,
      providers: loadProviders(),
      catalog: complete.catalog,
    });
    assert.equal(completePlan.steps.find((candidate) => candidate.agent === "codex").actor, "done");
    assert.deepEqual(readdirSync(root).filter((name) => name.includes(".bak-")), []);
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
});

test("plan reasons name the selected agent and model", () => {
  const selected = planSetup({
    accounts: ["anthropic", "glm"],
    detection: { installedAgents: ["claude", "pi"], piReal: true },
    providers: loadProviders(),
    catalog,
  });
  assert.match(
    selected.reasons.judgment,
    /^设计、审查、诊断用 claude \/ opus（Anthropic）：你账号里判断最强、和实现用不同厂商，交叉检查/,
  );
  assert.match(selected.reasons.implement, /实现用 pi \/ zai-coding-cn\/glm-5\.3（智谱 GLM）：写代码性价比最高/);

  const pending = planSetup({
    accounts: ["kimi"],
    detection: { installedAgents: ["codex"], piReal: false },
    providers: loadProviders(),
    catalog,
  });
  assert.match(
    Object.values(pending.reasons)[0],
    /^设计、审查、诊断、实现、协调用 codex \/ <Kimi 模型 id>（Kimi）.*（模型待你确认）/,
  );
});

test("codex config merge preserves unrelated lines and an existing token", () => {
  const original = [
    "# keep me",
    'model_provider = "old"',
    'model_catalog_json = "~/.codex/models.json"',
    'experimental_reuse_last = true',
    "",
    "[projects.test]",
    'cwd = "/tmp/test"',
    "",
    "[model_providers.zhipu]",
    'name = "Old GLM"',
    'base_url = "https://old.example/v1"',
    'wire_api = "chat"',
    'experimental_bearer_token = "sk-existing-secret"',
    "",
    "[hooks]",
    'command = "keep"',
  ].join("\n");
  const merged = mergeCodexConfig(original, {
    providerId: "zhipu",
    name: "Zhipu GLM",
    baseUrl: "https://open.bigmodel.cn/api/v1",
  });

  assert.match(merged, /# keep me/);
  assert.match(merged, /\[projects\.test\]/);
  assert.match(merged, /cwd = "\/tmp\/test"/);
  assert.match(merged, /\[hooks\]/);
  assert.match(merged, /command = "keep"/);
  assert.match(merged, /name = "Zhipu GLM"/);
  assert.match(merged, /base_url = "https:\/\/open\.bigmodel\.cn\/api\/v1"/);
  assert.match(merged, /wire_api = "responses"/);
  assert.match(merged, /experimental_bearer_token = "sk-existing-secret"/);
  assert.equal((merged.match(/model_provider = "zhipu"/g) ?? []).length, 1);

  const openai = mergeCodexConfig(original, { providerId: "openai", name: "OpenAI", baseUrl: "" });
  assert.match(openai, /^model_provider = "openai"$/m);
  assert.match(openai, /^model_catalog_json = "~\/\.codex\/models\.json"$/m);
});

test("mergeCodexConfig switches OpenAI to the bundled catalog and preserves custom providers", () => {
  const original = [
    'model_provider = "custom"',
    'model_catalog_json = "~/.codex/models.json"',
    'experimental_reuse_last = true',
    "",
    "[model_providers.custom]",
    'name = "Custom GLM"',
    'base_url = "https://open.bigmodel.cn/api/v1"',
    'wire_api = "responses"',
    'experimental_bearer_token = "sk-existing-secret"',
    "",
    "[projects.test]",
    'cwd = "/tmp/test"',
  ].join("\n");
  const merged = mergeCodexConfig(original, {
    providerId: "openai",
    name: "OpenAI",
    baseUrl: "",
    official: true,
    commentCatalog: true,
  });

  assertTomlShape(merged);
  assert.match(merged, /^model_provider = "openai"$/m);
  assert.match(merged, /^# flow: disabled for openai — model_catalog_json = "~\/\.codex\/models\.json"$/m);
  assert.match(merged, /^\[model_providers\.custom\]$/m);
  assert.match(merged, /^base_url = "https:\/\/open\.bigmodel\.cn\/api\/v1"$/m);
  assert.match(merged, /^experimental_bearer_token = "sk-existing-secret"$/m);
  assert.doesNotMatch(merged, /<API_KEY>/);
  assert.doesNotMatch(merged, /^model_catalog_json =/m);
});

function assertTomlShape(text) {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      assert.match(line, /^\[[^\]\n]+\]$/);
      continue;
    }
    assert.match(line, /^[A-Za-z0-9_-]+\s*=\s*(?:"[^"\n]*"|'[^'\n]*'|[^#\n]+)$/);
  }
}

test("models.json merges new slugs and preserves existing entries", () => {
  const original = JSON.stringify({ models: [{ slug: "existing", display_name: "Existing" }] });
  const merged = JSON.parse(
    mergeModelsCatalog(original, [
      { slug: "existing", display_name: "Changed" },
      { slug: "glm-5.3", display_name: "glm-5.3", supported_reasoning_levels: ["low", "high"] },
    ]),
  );

  assert.equal(merged.models.length, 2);
  assert.deepEqual(merged.models[0], { slug: "existing", display_name: "Existing" });
  assert.equal(merged.models[1].slug, "glm-5.3");
  assert.equal(merged.models[1].shell_type, "shell_command");
  assert.equal(merged.models[1].priority, 1);
});

test("claude environment prints every tier with a placeholder key and no secrets", () => {
  const lines = claudeEnvironment(loadProviders().providers.find((provider) => provider.id === "glm"));

  assert.match(lines, /ANTHROPIC_BASE_URL=https:\/\/open\.bigmodel\.cn\/api\/anthropic/);
  assert.match(lines, /ANTHROPIC_AUTH_TOKEN=<API_KEY>/);
  for (const tier of ["OPUS", "SONNET", "HAIKU", "FABLE"]) {
    assert.match(lines, new RegExp(`ANTHROPIC_DEFAULT_${tier}_MODEL=glm-`));
  }
  assert.doesNotMatch(lines, /sk-/);
});

test("claude environment points null tiers at the provider model documentation", () => {
  const lines = claudeEnvironment(loadProviders().providers.find((provider) => provider.id === "kimi"));

  for (const tier of ["OPUS", "SONNET", "HAIKU", "FABLE"]) {
    assert.match(
      lines,
      new RegExp(`ANTHROPIC_DEFAULT_${tier}_MODEL=<模型 id，见 https://platform\\.kimi\\.ai/docs/api/overview>`),
    );
  }
});

test("setup claude provider-specific reminders are conditional", () => {
  const run = (provider) =>
    spawnSync(process.execPath, [flowctl, "setup", "claude", "--provider", provider, "--json"], {
      encoding: "utf8",
    });

  const anthropic = run("anthropic");
  assert.equal(anthropic.status, 0, anthropic.stderr);
  const anthropicResult = JSON.parse(anthropic.stdout);
  assert.match(
    anthropicResult.content,
    /清空 ANTHROPIC_BASE_URL、ANTHROPIC_AUTH_TOKEN 和 ANTHROPIC_DEFAULT_\*_MODEL/,
  );
  assert.match(anthropicResult.content, /\/login/);
  assert.ok(!anthropicResult.reminder);
  assert.doesNotMatch(anthropic.stdout, /也走该厂商/);
  assert.doesNotMatch(anthropic.stdout, /Qwen/);

  const kimi = run("kimi");
  assert.equal(kimi.status, 0, kimi.stderr);
  assert.match(JSON.parse(kimi.stdout).reminder, /这会让 Orca 里手动打开的 claude 也走该厂商/);
  assert.doesNotMatch(kimi.stdout, /Qwen/);

  const qwen = run("qwen");
  assert.equal(qwen.status, 0, qwen.stderr);
  assert.match(JSON.parse(qwen.stdout).reminder, /Qwen 需先替换 workspace 域名/);
});

test("pi status distinguishes missing, fake, and real Pi", () => {
  assert.match(piStatus({ version: null, provider: "zai-coding-cn" }), /没有可用的 pi/);
  assert.match(piStatus({ version: "2.1.346 (Claude Code)", provider: "zai-coding-cn" }), /不是真 Pi/);
  assert.match(piStatus({ version: "1.11.0", provider: "zai-coding-cn", ready: true }), /已就绪/);
  assert.match(
    piStatus({ version: "1.11.0", provider: "zai-coding-cn", ready: false }),
    /pi auth login zai-coding-cn --api-key/,
  );
});

test("detect output marks a fake pi without calling it an installed Supported agent", () => {
  const detection = {
    installedAgents: ["claude", "codex", "pi", "dsh"],
    backends: [],
    models: {},
    piReal: false,
    dshAvailable: true,
  };

  assert.match(renderDetect(detection), /已安装 Supported agent：claude、codex、pi（不是真 Pi）、dsh/);

  assert.match(
    renderDetect({ ...detection, piReal: true }),
    /已安装 Supported agent：claude、codex、pi、dsh/,
  );
});

test("detect notes that Pi auth only proves a key is present", () => {
  const detection = {
    installedAgents: ["pi"],
    backends: [{ id: "backend-pi", status: "ok", summary: "pi：deepseek、zai-coding-cn" }],
    models: {},
    piReal: true,
    dshAvailable: false,
  };

  assert.match(
    renderDetect(detection),
    /pi：deepseek、zai-coding-cn（只代表已填 key；有效性请跑 setup verify --smoke）/,
  );
});

test("setup codex confirmation says recipe models supplement existing entries", async () => {
  const home = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-codex-confirm-"));
  const run = spawnSync(process.execPath, [flowctl, "setup", "codex", "--provider", "glm"], {
    input: "n\n",
    encoding: "utf8",
    env: { ...process.env, CODEX_HOME: home },
  });

  assert.equal(run.status, 0, run.stderr);
  assert.match(
    run.stdout,
    /- 配方模型：glm-5\.4, glm-5\.3, glm-5\.3-flash（models\.json 已有的条目全部保留）/,
  );
  assert.doesNotMatch(run.stdout, /^- models：/m);
});

test("setup codex openai switches a custom provider inside a temporary CODEX_HOME", async () => {
  const home = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-codex-openai-"));
  const config = path.join(home, "config.toml");
  const modelsJson = path.join(home, "models.json");
  const token = "sk-openai-switch-secret-never-print";
  await writeFile(config, [
    'model_provider = "custom"',
    'model_catalog_json = "~/.codex/models.json"',
    "",
    "[model_providers.custom]",
    'name = "Custom GLM"',
    'base_url = "https://open.bigmodel.cn/api/v1"',
    'wire_api = "responses"',
    `experimental_bearer_token = "${token}"`,
  ].join("\n"), "utf8");
  await writeFile(
    modelsJson,
    JSON.stringify({ models: ["glm-5.4", "glm-5.3"].map((slug) => ({ slug, display_name: slug })) }, null, 2),
    "utf8",
  );

  const run = spawnSync(process.execPath, [
    flowctl, "setup", "codex", "--provider", "openai", "--yes", "--json",
  ], { encoding: "utf8", env: { ...process.env, CODEX_HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(!run.stdout.includes(token), "token leaked to stdout");
  assert.ok(!run.stderr.includes(token), "token leaked to stderr");
  const text = await readFile(config, "utf8");
  assertTomlShape(text);
  assert.match(text, /^model_provider = "openai"$/m);
  assert.match(text, /^# flow: disabled for openai — model_catalog_json = "~\/\.codex\/models\.json"$/m);
  assert.match(text, /^\[model_providers\.custom\]$/m);
  assert.match(text, /^base_url = "https:\/\/open\.bigmodel\.cn\/api\/v1"$/m);
  assert.match(text, /^experimental_bearer_token = "sk-openai-switch-secret-never-print"$/m);
  const result = JSON.parse(run.stdout);
  assert.match(result.next, /codex 将从 custom（https:\/\/open\.bigmodel\.cn\/api\/v1）切到 OpenAI 订阅/);
  assert.ok(readdirSync(home).some((name) => name.startsWith("config.toml.bak-")));
});

test("setup codex writes explicit models plus recipe recommendations without printing the token", async () => {
  const home = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-codex-"));
  const config = path.join(home, "config.toml");
  const modelsJson = path.join(home, "models.json");
  const token = "sk-test-secret-never-print";
  await writeFile(config, [
    'model_provider = "old"',
    'model_catalog_json = "~/.codex/models.json"',
    "",
    "[model_providers.zhipu]",
    `experimental_bearer_token = "${token}"`,
    "",
    "[hooks]",
    'command = "keep"',
  ].join("\n"), "utf8");
  await writeFile(modelsJson, JSON.stringify({ models: [] }), "utf8");

  const run = spawnSync(process.execPath, [
    flowctl, "setup", "codex", "--provider", "glm", "--model", "glm-5.3,glm-5.4", "--yes", "--json",
  ], {
    encoding: "utf8",
    env: { ...process.env, CODEX_HOME: home },
  });

  assert.equal(run.status, 0, run.stderr);
  assert.ok(!run.stdout.includes(token), "token leaked to stdout");
  assert.ok(!run.stderr.includes(token), "token leaked to stderr");
  const text = await readFile(config, "utf8");
  assert.ok(text.includes(token));
  assert.match(text, /\[hooks\]\ncommand = "keep"/);
  assert.match(text, /model_provider = "zhipu"/);
  const catalog = JSON.parse(await readFile(modelsJson, "utf8"));
  assert.deepEqual(catalog.models.map((model) => model.slug), ["glm-5.3", "glm-5.4", "glm-5.3-flash"]);
  const backups = readdirSync(home).filter((name) => name.includes(".bak-"));
  assert.equal(backups.length, 2);
  assert.equal(statSync(config).mode & 0o777, 0o600);
});

test("setup codex reuses an existing provider table and does not rewrite a working config", async () => {
  const home = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-codex-done-"));
  const config = path.join(home, "config.toml");
  const modelsJson = path.join(home, "models.json");
  const token = "sk-existing-secret-never-print";
  const configText = [
    'model_provider = "custom"',
    'model_catalog_json = "~/.codex/models.json"',
    "",
    "[model_providers.custom]",
    'name = "Custom GLM"',
    'base_url = "https://open.bigmodel.cn/api/v1/"',
    'wire_api = "responses"',
    `experimental_bearer_token = "${token}"`,
    "",
    "[hooks]",
    'command = "keep"',
  ].join("\n");
  const modelsText = `${JSON.stringify({
    models: ["glm-5.3", "glm-5.4", "glm-5.3-flash"].map((slug) => ({ slug, display_name: slug })),
  }, null, 2)}\n`;
  await writeFile(config, configText, "utf8");
  await writeFile(modelsJson, modelsText, "utf8");

  const run = spawnSync(
    process.execPath,
    [flowctl, "setup", "codex", "--provider", "glm", "--yes", "--json"],
    { encoding: "utf8", env: { ...process.env, CODEX_HOME: home } },
  );

  assert.equal(run.status, 0, run.stderr);
  assert.ok(!run.stdout.includes(token), "token leaked to stdout");
  assert.ok(!run.stderr.includes(token), "token leaked to stderr");
  assert.match(run.stdout, /codex 已接 智谱 GLM（provider=custom），无需修改/);
  assert.equal(await readFile(config, "utf8"), configText);
  assert.equal(await readFile(modelsJson, "utf8"), modelsText);
  assert.deepEqual(readdirSync(home).filter((name) => name.includes(".bak-")), []);

  const missingModelsHome = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-codex-models-"));
  const missingModels = path.join(missingModelsHome, "models.json");
  const originalModels = [
    "glm-5.4",
    "glm-5.3",
    "glm-5-turbo",
    "deepseek-flash",
  ].map((slug) => ({ slug, display_name: slug, description: `${slug} custom entry` }));
  await writeFile(path.join(missingModelsHome, "config.toml"), configText, "utf8");
  await writeFile(missingModels, JSON.stringify({ models: originalModels }, null, 2), "utf8");
  const missingRun = spawnSync(
    process.execPath,
    [flowctl, "setup", "codex", "--provider", "glm", "--yes", "--json"],
    { encoding: "utf8", env: { ...process.env, CODEX_HOME: missingModelsHome } },
  );
  assert.equal(missingRun.status, 0, missingRun.stderr);
  assert.equal(await readFile(path.join(missingModelsHome, "config.toml"), "utf8"), configText);
  const merged = JSON.parse(await readFile(missingModels, "utf8"));
  assert.deepEqual(merged.models.slice(0, originalModels.length), originalModels);
  assert.equal(merged.models.at(-1).slug, "glm-5.3-flash");
  const missingBackups = readdirSync(missingModelsHome).filter((name) => name.includes(".bak-"));
  assert.equal(missingBackups.length, 1);
  assert.ok(missingBackups[0].startsWith(`${path.basename(missingModels)}.bak-`));
  assert.match(missingRun.stdout, /补充模型：glm-5\.3-flash/);
  assert.ok(!missingRun.stdout.includes(token), "token leaked to stdout");
  assert.ok(!missingRun.stderr.includes(token), "token leaked to stderr");
});

test("setup codex follows model_catalog_json when supplementing missing models", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-codex-catalog-"));
  const codexHome = path.join(root, "codex");
  const catalogDir = path.join(root, "catalogs");
  const config = path.join(codexHome, "config.toml");
  const modelsJson = path.join(catalogDir, "custom-models.json");
  const token = "sk-catalog-secret-never-print";
  const originalModels = ["glm-5.4", "glm-5.3", "glm-5-turbo"].map((slug) => ({
    slug,
    display_name: slug,
  }));
  const configText = [
    'model_provider = "custom"',
    `model_catalog_json = ${JSON.stringify(modelsJson)}`,
    "",
    "[model_providers.custom]",
    'name = "Custom GLM"',
    'base_url = "https://open.bigmodel.cn/api/v1"',
    'wire_api = "responses"',
    `experimental_bearer_token = "${token}"`,
  ].join("\n");
  await mkdir(catalogDir, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  await writeFile(config, configText, "utf8");
  await writeFile(modelsJson, JSON.stringify({ models: originalModels }, null, 2), "utf8");

  const run = spawnSync(process.execPath, [flowctl, "setup", "codex", "--provider", "glm", "--yes"], {
    encoding: "utf8",
    env: { ...process.env, CODEX_HOME: codexHome },
  });

  assert.equal(run.status, 0, run.stderr);
  assert.equal(await readFile(config, "utf8"), configText);
  const merged = JSON.parse(await readFile(modelsJson, "utf8"));
  assert.deepEqual(merged.models.slice(0, originalModels.length), originalModels);
  assert.equal(merged.models.at(-1).slug, "glm-5.3-flash");
  assert.equal(readdirSync(catalogDir).filter((name) => name.includes(".bak-")).length, 1);
  assert.deepEqual(readdirSync(codexHome), ["config.toml"]);
  assert.ok(!run.stdout.includes(token), "token leaked to stdout");
  assert.ok(!run.stderr.includes(token), "token leaked to stderr");
});

test("setup routes validates after codex models are supplemented", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-codex-routes-"));
  const bin = path.join(root, "bin");
  const codexHome = path.join(root, "codex");
  const config = path.join(codexHome, "config.toml");
  const modelsJson = path.join(codexHome, "models.json");
  const routes = path.join(root, "routes");
  const token = "sk-routes-secret-never-print";
  const configText = [
    'model_provider = "custom"',
    'model_catalog_json = "~/.codex/models.json"',
    "",
    "[model_providers.custom]",
    'name = "Custom GLM"',
    'base_url = "https://open.bigmodel.cn/api/v1/"',
    'wire_api = "responses"',
    `experimental_bearer_token = "${token}"`,
  ].join("\n");
  const originalModels = ["glm-5.4", "glm-5.3", "glm-5-turbo", "deepseek-flash"].map((slug) => ({
    slug,
    display_name: slug,
  }));
  await mkdir(bin, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  await writeFile(config, configText, "utf8");
  await writeFile(modelsJson, JSON.stringify({ models: originalModels }, null, 2), "utf8");
  await writeFile(path.join(bin, "pi"), "#!/bin/sh\nexit 1\n", "utf8");
  await writeFile(path.join(bin, "orca"), [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const [command, subcommand] = process.argv.slice(2);",
    "const response = (result) => { console.log(JSON.stringify({ ok: true, result })); };",
    "if (command === 'agent' && subcommand === 'installed') {",
    "  response({ agents: [{ id: 'claude' }, { id: 'codex' }] });",
    "} else if (command === 'agent' && subcommand === 'models' && process.argv[5] === 'claude') {",
    "  response({ agent: 'claude', models: [{ id: 'opus', efforts: [{ value: 'low' }, { value: 'high' }] }] });",
    "} else if (command === 'agent' && subcommand === 'models' && process.argv[5] === 'codex') {",
    "  const catalog = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, 'models.json'), 'utf8'));",
    "  response({",
    "    agent: 'codex',",
    "    models: catalog.models.map((model) => ({",
    "      id: model.slug,",
    "      label: model.slug,",
    "      efforts: [{ value: 'low' }, { value: 'high' }],",
    "    })),",
    "  });",
    "} else {",
    "  process.exit(2);",
    "}",
  ].join("\n"), "utf8");
  await Promise.all([
    chmod(path.join(bin, "pi"), 0o755),
    chmod(path.join(bin, "orca"), 0o755),
  ]);
  const env = { ...process.env, CODEX_HOME: codexHome, FLOW_ROUTES_FILE: routes, PATH: `${bin}${path.delimiter}${process.env.PATH}` };

  const codex = spawnSync(process.execPath, [flowctl, "setup", "codex", "--provider", "glm", "--yes"], {
    encoding: "utf8",
    env,
  });
  assert.equal(codex.status, 0, codex.stderr);
  assert.equal(await readFile(config, "utf8"), configText);

  const routeRun = spawnSync(
    process.execPath,
    [flowctl, "setup", "routes", "--accounts", "anthropic,glm", "--write"],
    { encoding: "utf8", env },
  );
  assert.equal(routeRun.status, 0, routeRun.stderr);
  const routeText = await readFile(routes, "utf8");
  assert.match(routeText, /coordinator = codex \/ glm-5\.3-flash \/ low/);
  assert.match(routeText, /implement = codex \/ glm-5\.3 \/ high/);
  assert.ok(!codex.stdout.includes(token), "token leaked to stdout");
  assert.ok(!routeRun.stdout.includes(token), "token leaked to stdout");
  assert.ok(!codex.stderr.includes(token), "token leaked to stderr");
  assert.ok(!routeRun.stderr.includes(token), "token leaked to stderr");
});

test("setup codex accepts a provider-scoped model and refuses to borrow another provider default", async () => {
  const home = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-codex-kimi-"));
  const bin = path.join(home, "bin");
  const codexHome = path.join(home, "codex");
  const modelsJson = path.join(codexHome, "models.json");
  await mkdir(bin, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  await writeFile(path.join(bin, "orca"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "agent installed --json") echo \'{"ok":true,"result":{"agents":[{"id":"codex"}]}}\' ;;',
    '  "agent models --agent codex --json") cat "$FLOW_SETUP_CODEX" ;;',
    "  *) exit 2 ;;",
    "esac",
  ].join("\n"), "utf8");
  await chmod(path.join(bin, "orca"), 0o755);
  await writeFile(path.join(home, "codex-models.json"), JSON.stringify(models.codex), "utf8");
  const env = {
    ...process.env,
    CODEX_HOME: codexHome,
    FLOW_SETUP_CODEX: path.join(home, "codex-models.json"),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  };

  const missing = spawnSync(
    process.execPath,
    [flowctl, "setup", "codex", "--provider", "kimi", "--yes"],
    { encoding: "utf8", env },
  );
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /https:\/\/platform\.kimi\.ai\/docs\/api\/overview/);
  assert.equal(await readFile(modelsJson, "utf8").catch(() => ""), "");

  const provided = spawnSync(
    process.execPath,
    [flowctl, "setup", "codex", "--provider", "kimi", "--model", "kimi=k-test", "--yes", "--json"],
    { encoding: "utf8", env },
  );
  assert.equal(provided.status, 0, provided.stderr);
  const merged = JSON.parse(await readFile(modelsJson, "utf8"));
  assert.deepEqual(merged.models.map((model) => model.slug), ["k-test"]);
  assert.equal(merged.models[0].display_name, "k-test");
  assert.equal(merged.models[0].shell_type, "shell_command");
  assert.equal(merged.models[0].context_window, 1048576);
});

test("setup pi handles a fake PATH command without invoking auth", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-pi-"));
  const bin = path.join(root, "bin");
  const pi = path.join(bin, "pi");
  await mkdir(bin, { recursive: true });
  await writeFile(pi, '#!/bin/sh\necho "2.1.346 (Claude Code)"\n', "utf8");
  await chmod(pi, 0o755);

  const run = spawnSync(process.execPath, [flowctl, "setup", "pi", "--provider", "glm"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });

  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /PATH 上的 pi 不是真 Pi/);
  assert.match(run.stdout, /flow 不会覆盖/);
});

test("setup pi prints the MiniMax CN provider id", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-pi-minimax-"));
  const bin = path.join(root, "bin");
  const pi = path.join(bin, "pi");
  await mkdir(bin, { recursive: true });
  await writeFile(pi, [
    "#!/bin/sh",
    'case "$*" in',
    '  --version) echo 1.11.0 ;;',
    '  "auth check --provider minimax-cn") echo "provider minimax-cn is ready" ;;',
    "  *) exit 2 ;;",
    "esac",
  ].join("\n"), "utf8");
  await chmod(pi, 0o755);

  const run = spawnSync(process.execPath, [flowctl, "setup", "pi", "--provider", "minimax"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });

  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /真 Pi 1\.11\.0 已就绪（provider=minimax-cn）/);
});

test("verify checks routes and catalogs, and smoke uses injected executors only", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-verify-"));
  const routesFile = path.join(root, "routes");
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(root, "codex");
  const catalogByAgent = { claude: models.claude, codex: models.codex, pi: models.pi };
  const orca = async (command, args) => {
    if (command === "agent" && args[0] === "installed")
      return { agents: [{ id: "claude" }, { id: "codex" }, { id: "pi" }] };
    if (command === "agent" && args[0] === "models") return catalogByAgent[args[2]];
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const validText = [
    "coordinator = claude / haiku / low",
    "design = claude / opus / high",
    "implement = codex / glm-5.3 / high",
    "review = claude / opus / high",
    "diagnose = pi / zai-coding-cn/glm-5.3 / high",
    "report_interval = 30m",
  ].join("\n");
  await writeFile(routesFile, `${validText}\n`, "utf8");
  const executions = [];
  const env = { CODEX_HOME: path.join(root, "codex"), ANTHROPIC_API_KEY: "test-key" };
  const run = async (file, args, options) => {
    executions.push([file, args, options]);
    if (file === "claude")
      return claudeRun({
        fields: { result: "ok", is_error: false, modelUsage: { [`claude-${args[3]}`]: {} } },
      });
    return { stdout: "", stderr: "", code: 0, signal: null, error: null };
  };
  try {
    const valid = await verifySetup({ routesFile, orca, run, smoke: true, env });
    assert.equal(valid.ok, true, JSON.stringify(valid.checks));
    assert.equal(valid.checks.filter((check) => check.status === "fail").length, 0);
    assert.deepEqual(
      executions.map(([file, args]) => [file, ...args]),
      [
        ["pi", "--version"],
        expectedClaudeCommand("haiku"),
        expectedClaudeCommand("opus"),
        ["codex", "exec", "--skip-git-repo-check", "--sandbox", "read-only", "-m", "glm-5.3", "只回复 ok"],
        ["pi", "-p", "--no-session", "--no-tools", "--model", "zai-coding-cn/glm-5.3", "只回复 ok"],
      ],
    );
    const claudeExecutions = executions.filter(([file]) => file === "claude");
    assert.equal(claudeExecutions.filter(([, args]) => args.includes("opus")).length, 1);
    assert.deepEqual(
      claudeExecutions.map(([, , options]) => options),
      [
        { timeoutMs: 120_000, env },
        { timeoutMs: 120_000, env },
      ],
    );
    assert.equal(env.ANTHROPIC_API_KEY, "test-key");

    await writeFile(routesFile, `${validText.replace("glm-5.3", "missing-model")}\n`, "utf8");
    const invalid = await verifySetup({ routesFile, orca, run, env, smoke: false });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.checks.find((check) => check.stage === "implement").status, "fail");
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }
});

test("verify smoke failure reports the first provider error without leaking tokens", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-smoke-error-"));
  const routesFile = path.join(root, "routes");
  const route = "pi / zai-coding-cn/glm-5.3";
  await writeFile(
    routesFile,
    [
      `coordinator = ${route} / low`,
      `design = ${route} / high`,
      `implement = ${route} / high`,
      `review = ${route} / high`,
      `diagnose = ${route} / high`,
      "report_interval = 30m",
      "",
    ].join("\n"),
    "utf8",
  );
  const orca = async (command, args) => {
    if (command === "agent" && args[0] === "installed") return { agents: [{ id: "pi" }] };
    if (command === "agent" && args[0] === "models") return models.pi;
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const token = "sk-verylongsecrettoken123456789012345";
  const run = async (file, args) => {
    if (file === "pi" && args[0] === "--version")
      return { stdout: "1.11.0", stderr: "", code: 0, signal: null, error: null };
    if (file === "pi" && args[0] === "-p")
      return { stdout: "", stderr: `401 invalid api key (${token})`, code: 1, signal: null, error: null };
    throw new Error(`unexpected process call: ${file} ${args.join(" ")}`);
  };

  const result = await verifySetup({ routesFile, orca, run, env: {}, smoke: true });
  const smoke = result.smoke.find((check) => check.stage === "smoke");
  assert.equal(smoke.status, "fail");
  assert.match(smoke.summary, /冒烟失败：401 invalid api key \(\*\*\*\)/);
  assert.ok(!smoke.summary.includes(token));
});

test("verify claude smoke reports login, timeout, and invalid json failures", async () => {
  const cases = [
    {
      result: claudeRun({
        code: 1,
        fields: { result: "Not logged in · Please run /login", is_error: true, modelUsage: {} },
      }),
      summary: /Not logged in/,
      fix: /\/login/,
    },
    {
      result: { ...claudeRun(), code: null, error: new Error("timed out after 120000 ms") },
      summary: /timed out after 120000 ms/,
      fix: /\/login/,
    },
    {
      result: { stdout: "warning\nnot json", stderr: "", code: 0, signal: null, error: null },
      summary: /warning/,
      fix: /\/login/,
    },
    {
      result: claudeRun({ code: 1, fields: { is_error: true, modelUsage: {} } }),
      summary: /warning before json/,
      fix: /\/login/,
    },
  ];
  for (const testCase of cases) {
    const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-claude-smoke-fail-"));
    const routesFile = path.join(root, "routes");
    await writeClaudeRoutes(routesFile);
    const result = await verifyClaude({ routesFile, run: async () => testCase.result });
    const smoke = result.smoke[0];
    assert.equal(smoke.status, "fail");
    assert.match(smoke.summary, testCase.summary);
    assert.ok(!smoke.summary.includes("modelUsage"));
    assert.match(smoke.fix, testCase.fix);
    assert.equal(result.ok, false);
  }
});

test("verify claude smoke strips session overrides for the official backend", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-claude-env-"));
  const routesFile = path.join(root, "routes");
  await writeClaudeRoutes(routesFile);
  const env = {
    ANTHROPIC_BASE_URL: "https://third-party.example",
    ANTHROPIC_AUTH_TOKEN: "session-token",
    ANTHROPIC_API_KEY: "session-key",
    ANTHROPIC_MODEL: "session-model",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "session-opus",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "session-sonnet",
    OTHER: "keep",
  };
  const original = { ...env };
  let childEnv = null;
  const result = await verifyClaude({
    routesFile,
    env,
    run: async (file, args, options) => {
      childEnv = options.env;
      return claudeRun({ fields: { result: "ok", is_error: false, modelUsage: { "claude-opus": {} } } });
    },
  });

  assert.equal(result.ok, true);
  assert.notEqual(childEnv, env);
  assert.equal(childEnv.ANTHROPIC_BASE_URL, undefined);
  assert.equal(childEnv.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(childEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(childEnv.ANTHROPIC_MODEL, undefined);
  assert.equal(childEnv.ANTHROPIC_DEFAULT_OPUS_MODEL, undefined);
  assert.equal(childEnv.ANTHROPIC_DEFAULT_SONNET_MODEL, undefined);
  assert.equal(childEnv.OTHER, "keep");
  assert.deepEqual(env, original);
});

test("verify claude smoke checks third-party model usage and environment", async () => {
  const verify = async (result, env = {}) => {
    const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-claude-third-party-"));
    const routesFile = path.join(root, "routes");
    await writeClaudeRoutes(routesFile);
    return verifyClaude({
      routesFile,
      claudeCatalog: thirdPartyClaudeCatalog,
      env,
      run: async () => result,
    });
  };
  const expectedEnv = { ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-v4-pro" };

  const matched = await verify(
    claudeRun({ fields: { result: "ok", is_error: false, modelUsage: { "deepseek-v4-pro[1m]": {} } } }),
    expectedEnv,
  );
  assert.equal(matched.smoke[0].status, "ok");
  assert.equal(matched.ok, true);

  const officialModel = await verify(
    claudeRun({ fields: { result: "ok", is_error: false, modelUsage: { "claude-haiku-5-5": {} } } }),
    expectedEnv,
  );
  assert.equal(officialModel.smoke[0].status, "untested");
  assert.match(officialModel.smoke[0].summary, /claude-haiku-5-5/);
  assert.match(officialModel.smoke[0].fix, /在 Orca 里新开一个 Claude Code 会话/);

  const noEnv = await verify(
    claudeRun({
      code: 1,
      fields: { result: "Not logged in · Please run /login", is_error: true, modelUsage: {} },
    }),
  );
  assert.equal(noEnv.smoke[0].status, "untested");
  assert.match(noEnv.smoke[0].summary, /Not logged in/);
  assert.match(noEnv.smoke[0].fix, /\/model opus/);

  const invalidKey = await verify(
    claudeRun({ code: 1, fields: { result: "401 invalid api key", is_error: true, modelUsage: {} } }),
    expectedEnv,
  );
  assert.equal(invalidKey.smoke[0].status, "fail");
  assert.match(invalidKey.smoke[0].summary, /401 invalid api key/);
  assert.match(invalidKey.smoke[0].fix, /Orca 设置 → Agents → Claude/);
});

test("verify smoke marks dsh routes untested without running dsh", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-dsh-smoke-"));
  const routesFile = path.join(root, "routes");
  const stages = ["coordinator", "design", "implement", "review", "diagnose"];
  const lines = stages.map((stage) => `${stage} = dsh / deepseek-v4-pro / high`);
  await writeFile(routesFile, `${[...lines, "report_interval = 30m"].join("\n")}\n`, "utf8");
  const simpleDshCatalog = {
    agent: "dsh",
    models: [
      { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", isDefault: true, efforts: [{ value: "high" }] },
    ],
  };
  const orca = async (command, args) => {
    if (command === "agent" && args[0] === "installed") return { agents: [{ id: "dsh" }] };
    if (command === "agent" && args[0] === "models") return simpleDshCatalog;
    throw new Error(`unexpected orca call: ${command} ${args.join(" ")}`);
  };
  const run = async (file, args) => {
    throw new Error(`unexpected process call: ${file} ${args.join(" ")}`);
  };

  const result = await verifySetup({ routesFile, orca, run, env: {}, smoke: true });
  const smoke = result.smoke[0];
  assert.equal(smoke.status, "untested");
  assert.match(smoke.summary, /dsh\/deepseek-v4-pro 未测/);
  assert.match(smoke.fix, /在 Orca 里新开一个 dsh 会话/);
  assert.equal(result.ok, false);
});

test("render verify prints fixes for failed and untested smoke checks", () => {
  const text = renderVerify({
    checks: [],
    backends: [],
    smoke: [
      {
        status: "fail",
        summary: "claude/opus 冒烟失败：Not logged in",
        fix: "在终端运行 claude 并执行 /login 重新登录，再重跑",
      },
      {
        status: "untested",
        summary: "claude/opus 未测：当前终端没有 Orca 环境变量",
        fix: "在 Orca 里新开一个 Claude Code 会话确认",
      },
    ],
  });

  assert.match(text, /^fail claude\/opus 冒烟失败：Not logged in；修法：.*\/login/m);
  assert.match(text, /^未测 claude\/opus：当前终端没有 Orca 环境变量；修法：.*Orca/m);
  assert.ok(!text.includes("未测 claude/opus 未测"));
});

test("setup routes refuses to write placeholder models and keeps the old table", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-routes-placeholder-"));
  const routes = path.join(root, "routes");
  const bin = path.join(root, "bin");
  const oldText = "# old\ncoordinator = claude / sonnet / low\n";
  await writeFile(routes, oldText, "utf8");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "orca"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "agent installed --json") echo \'{"ok":true,"result":{"agents":[{"id":"codex"}]}}\' ;;',
    '  "agent models --agent codex --json") cat "$FLOW_SETUP_CODEX" ;;',
    "  *) exit 2 ;;",
    "esac",
  ].join("\n"), "utf8");
  await writeFile(path.join(bin, "pi"), "#!/bin/sh\nexit 1\n", "utf8");
  await writeFile(path.join(root, "codex-models.json"), JSON.stringify(models.codex), "utf8");
  await chmod(path.join(bin, "orca"), 0o755);
  await chmod(path.join(bin, "pi"), 0o755);

  const run = spawnSync(process.execPath, [
    flowctl, "setup", "routes", "--accounts", "kimi", "--write",
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      FLOW_ROUTES_FILE: routes,
      FLOW_SETUP_CODEX: path.join(root, "codex-models.json"),
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    },
  });

  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /到 https:\/\/platform\.kimi\.ai\/docs\/api\/overview 查 Kimi 的模型 id/);
  assert.match(run.stderr, /setup plan --accounts kimi --model kimi=<id>/);
  assert.equal(await readFile(routes, "utf8"), oldText);
});

test("setup routes refuses an OpenAI placeholder until codex uses the OpenAI catalog", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-routes-openai-placeholder-"));
  const routes = path.join(root, "routes");
  const bin = path.join(root, "bin");
  const oldText = "# old\ncoordinator = claude / sonnet / low\n";
  const codexModels = path.join(root, "codex-models.json");
  await writeFile(routes, oldText, "utf8");
  await mkdir(bin, { recursive: true });
  await writeFile(codexModels, JSON.stringify({
    agent: "codex",
    models: [{ id: "glm-5.3", label: "glm-5.3", efforts: [{ value: "low" }, { value: "high" }] }],
  }), "utf8");
  await writeFile(path.join(bin, "orca"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "agent installed --json") echo \'{"ok":true,"result":{"agents":[{"id":"codex"}]}}\' ;;',
    '  "agent models --agent codex --json") cat "$FLOW_SETUP_CODEX" ;;',
    "  *) exit 2 ;;",
    "esac",
  ].join("\n"), "utf8");
  await writeFile(path.join(bin, "pi"), "#!/bin/sh\nexit 1\n", "utf8");
  await Promise.all([
    chmod(path.join(bin, "orca"), 0o755),
    chmod(path.join(bin, "pi"), 0o755),
  ]);

  const run = spawnSync(process.execPath, [
    flowctl, "setup", "routes", "--accounts", "openai", "--write",
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      FLOW_ROUTES_FILE: routes,
      FLOW_SETUP_CODEX: codexModels,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    },
  });

  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /先完成 codex login 与 setup codex --provider openai，再重跑 setup routes/);
  assert.equal(await readFile(routes, "utf8"), oldText);
});

test("setup routes writes only after validation and backs up an existing table", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-routes-"));
  const routes = path.join(root, "routes");
  await writeFile(routes, "# old\ncoordinator = claude / sonnet / low\n", "utf8");
  const bin = path.join(root, "bin");
  const pi = path.join(bin, "pi");
  const claudeJson = path.join(root, "claude.json");
  const piJson = path.join(root, "pi.json");
  await mkdir(bin, { recursive: true });
  await writeFile(claudeJson, JSON.stringify({ ok: true, result: models.claude }), "utf8");
  await writeFile(piJson, JSON.stringify({ ok: true, result: models.pi }), "utf8");
  await writeFile(pi, "#!/bin/sh\ncase \"$*\" in --version) echo 1.11.0 ;; *) exit 1 ;; esac\n", "utf8");
  await writeFile(path.join(bin, "orca"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "agent installed --json") echo \'{"ok":true,"result":{"agents":[{"id":"claude"},{"id":"pi"}]}}\' ;;',
    '  "agent models --agent claude --json") cat "$FLOW_SETUP_CLAUDE" ;;',
    '  "agent models --agent pi --json") cat "$FLOW_SETUP_PI" ;;',
    "  *) exit 2 ;;",
    "esac",
  ].join("\n"), "utf8");
  await Promise.all([chmod(path.join(bin, "orca"), 0o755), chmod(pi, 0o755)]);
  const env = {
    ...process.env,
    FLOW_ROUTES_FILE: routes,
    FLOW_SETUP_CLAUDE: claudeJson,
    FLOW_SETUP_PI: piJson,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  };

  const shown = spawnSync(process.execPath, [flowctl, "setup", "routes", "--accounts", "anthropic,glm"], {
    encoding: "utf8",
    env,
  });
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /coordinator = pi \/ zai-coding-cn\/glm-5\.3-flash \/ low/);
  assert.match(await readFile(routes, "utf8"), /# old/);

  const written = spawnSync(
    process.execPath,
    [flowctl, "setup", "routes", "--accounts", "anthropic,glm", "--write"],
    { encoding: "utf8", env },
  );
  assert.equal(written.status, 0, written.stderr);
  const text = await readFile(routes, "utf8");
  assert.match(text, /design = claude \/ opus \/ high/);
  assert.match(text, /implement = pi \/ zai-coding-cn\/glm-5\.3 \/ high/);
  assert.equal(readdirSync(root).filter((name) => name.includes(".bak-")).length, 1);
  const unchanged = readFileSync(routes, "utf8");

  const noDefault = path.join(root, "no-default.json");
  await writeFile(noDefault, JSON.stringify({ ok: true, result: { agent: "pi", models: [{ id: "other/model", efforts: [] }] } }), "utf8");
  const invalid = spawnSync(
    process.execPath,
    [flowctl, "setup", "routes", "--accounts", "anthropic,glm", "--write"],
    { encoding: "utf8", env: { ...env, FLOW_SETUP_PI: noDefault } },
  );
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /does not have model/);
  assert.equal(readFileSync(routes, "utf8"), unchanged);
});

test("setup routes reports missing-agent warnings without polluting the Route table", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-setup-routes-warning-"));
  const routes = path.join(root, "routes");
  const bin = path.join(root, "bin");
  const pi = path.join(bin, "pi");
  const piJson = path.join(root, "pi.json");
  await mkdir(bin, { recursive: true });
  const warningPiCatalog = {
    ...models.pi,
    models: [...models.pi.models, { id: "zai-coding-cn/glm-5.4", efforts: [{ value: "low" }, { value: "high" }] }],
  };
  await writeFile(piJson, JSON.stringify({ ok: true, result: warningPiCatalog }), "utf8");
  await writeFile(pi, [
    "#!/bin/sh",
    'case "$*" in',
    "  --version) echo 1.11.0 ;;",
    '  "auth check --provider zai-coding-cn") echo ready ;;',
    "  *) exit 1 ;;",
    "esac",
  ].join("\n"), "utf8");
  await writeFile(path.join(bin, "orca"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "agent installed --json") echo \'{"ok":true,"result":{"agents":[{"id":"pi"}]}}\' ;;',
    '  "agent models --agent pi --json") cat "$FLOW_SETUP_PI" ;;',
    "  *) exit 2 ;;",
    "esac",
  ].join("\n"), "utf8");
  await Promise.all([chmod(path.join(bin, "orca"), 0o755), chmod(pi, 0o755)]);
  const env = {
    ...process.env,
    FLOW_ROUTES_FILE: routes,
    FLOW_SETUP_PI: piJson,
    CODEX_HOME: path.join(root, "codex-home"),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  };

  const shown = spawnSync(process.execPath, [flowctl, "setup", "routes", "--accounts", "anthropic,glm"], {
    encoding: "utf8",
    env,
  });
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /^coordinator = pi \/ zai-coding-cn\/glm-5\.3-flash \/ low$/m);
  assert.ok(!shown.stdout.includes("警告"));
  assert.match(shown.stderr, /Anthropic 账号没用上：Orca 没检测到 claude/);
  assert.match(shown.stderr, /npm install -g @anthropic-ai\/claude-code@latest/);

  const json = spawnSync(process.execPath, [
    flowctl, "setup", "routes", "--accounts", "anthropic,glm", "--json",
  ], { encoding: "utf8", env });
  assert.equal(json.status, 0, json.stderr);
  const result = JSON.parse(json.stdout);
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings.map((warning) => warning.provider), ["anthropic"]);
  assert.equal(result.warnings[0].agent, "claude");

  const written = spawnSync(process.execPath, [
    flowctl, "setup", "routes", "--accounts", "anthropic,glm", "--write",
  ], { encoding: "utf8", env });
  assert.equal(written.status, 0, written.stderr);
  assert.match(await readFile(routes, "utf8"), /^design = pi \/ zai-coding-cn\/glm-5\.4 \/ high$/m);
  assert.match(written.stderr, /Anthropic 账号没用上/);
});

test("setup without a subcommand refuses a non-TTY and lists subcommands", () => {
  const run = spawnSync(process.execPath, [flowctl, "setup"], { encoding: "utf8" });

  assert.equal(run.status, 1);
  assert.match(run.stderr, /请在终端运行/);
  assert.match(run.stderr, /setup detect/);
  assert.match(run.stderr, /setup plan/);
});


test("mergeCodexConfig：已有表缺 wire_api 和鉴权时，占位符留在该表内而不是文件顶部", () => {
  const text = 'model = "x"\n\n[model_providers.k]\nname = "K"\n\n[projects."/a"]\ntrust_level = "trusted"\n';
  const merged = mergeCodexConfig(text, { providerId: "k", name: "K", baseUrl: "https://k.test/v1" });
  const lines = merged.split("\n");
  const table = lines.indexOf("[model_providers.k]");
  const token = lines.findIndex((line) => line.startsWith("experimental_bearer_token"));
  assert.ok(token > table && token < lines.indexOf('[projects."/a"]'), merged);
});
