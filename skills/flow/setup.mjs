#!/usr/bin/env node

import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ROUTE_STAGES,
  SUPPORTED_AGENTS,
  fetchRoutesCatalog,
  formatRoute,
  normalizeCatalog,
  parseRoutes,
  resolveRouteModel,
  routeWithSupportedEffort,
  runProcess,
  callOrca,
  validateRoute,
} from "./flowctl.mjs";
import {
  PURE_VERSION_RE,
  claudeAliasMappings,
  judgeClaudeBackend,
  judgeCodexBackend,
  judgeDshBackend,
  judgePiBackend,
  parseCodexConfig,
} from "./backends.mjs";

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROVIDERS_FILE = path.join(SKILL_DIR, "providers.json");
const JUDGMENT_STAGES = ["design", "review", "diagnose"];
const CODEX_MODELS_VALUE = () => (process.env.CODEX_HOME ? codexModelsPath() : "~/.codex/models.json");
const PI_INSTALL_COMMAND = "npm install -g @earendil-works/pi-coding-agent";
const MISSING_AGENT_INSTALL_COMMANDS = {
  anthropic: "npm install -g @anthropic-ai/claude-code@latest",
  openai: "npm install -g @openai/codex",
};

export function loadProviders(filePath = DEFAULT_PROVIDERS_FILE) {
  let data;
  try {
    data = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`providers.json is invalid: ${error.message}`);
  }
  return validateProviders(data);
}

function providerError(message) {
  return new Error(`providers.json is invalid: ${message}`);
}

function validateProviders(data) {
  if (data === null || typeof data !== "object" || !Array.isArray(data.providers))
    throw providerError("the top-level providers field must be an array");
  const ids = new Set();
  for (const provider of data.providers) {
    if (provider === null || typeof provider !== "object") throw providerError("each provider must be an object");
    for (const field of ["id", "name", "keyUrl"]) {
      if (typeof provider[field] !== "string" || provider[field] === "")
        throw providerError(`provider "${provider.id ?? "(missing)"}" is missing ${field}`);
    }
    if (ids.has(provider.id)) throw providerError(`duplicate provider id: ${provider.id}`);
    ids.add(provider.id);
    for (const field of ["judgmentRank", "codingRank"]) {
      if (!Number.isInteger(provider[field]) || provider[field] < 1)
        throw providerError(`provider "${provider.id}" is missing ${field}`);
    }
    if (provider.modelsDocUrl !== null && typeof provider.modelsDocUrl !== "string")
      throw providerError(`provider "${provider.id}" has invalid modelsDocUrl`);
    if (!["verified", "docs-only"].includes(provider.status))
      throw providerError(`provider "${provider.id}" has invalid status`);
    if (provider.agents === null || typeof provider.agents !== "object")
      throw providerError(`provider "${provider.id}" is missing agents`);
    for (const [agent, recipe] of Object.entries(provider.agents)) validateAgentRecipe(provider.id, agent, recipe);
  }
  return data;
}

function validateAgentRecipe(providerId, agent, recipe) {
  if (!SUPPORTED_AGENTS.includes(agent))
    throw providerError(`provider "${providerId}" has unsupported agent "${agent}"`);
  if (recipe === null || typeof recipe !== "object" || !["verified", "docs-only"].includes(recipe.status))
    throw providerError(`provider "${providerId}" agent "${agent}" is missing status`);
  if (agent === "claude") {
    if (typeof recipe.baseUrl !== "string") throw providerError(`provider "${providerId}" claude is missing baseUrl`);
    validateTiers(providerId, recipe.tiers);
  } else if (agent === "codex") {
    if (typeof recipe.providerId !== "string" || recipe.providerId === "")
      throw providerError(`provider "${providerId}" codex is missing providerId`);
    if (typeof recipe.baseUrl !== "string") throw providerError(`provider "${providerId}" codex is missing baseUrl`);
    validateModels(providerId, "codex", recipe.models);
  } else if (agent === "pi") {
    if (typeof recipe.provider !== "string" || recipe.provider === "")
      throw providerError(`provider "${providerId}" pi is missing provider`);
    if (recipe.models !== null) validateModels(providerId, "pi", recipe.models);
  } else if (agent === "dsh") {
    if (recipe.models === null || typeof recipe.models !== "object" || Array.isArray(recipe.models))
      throw providerError(`provider "${providerId}" dsh is missing models`);
    validateModels(providerId, "dsh", recipe.models);
  }
}

function validateTiers(providerId, tiers) {
  if (tiers === null || typeof tiers !== "object")
    throw providerError(`provider "${providerId}" claude is missing tiers`);
  for (const tier of ["opus", "sonnet", "haiku", "fable"]) {
    if (typeof tiers[tier] !== "string" && tiers[tier] !== null)
      throw providerError(`provider "${providerId}" claude tier ${tier} must be a model id or null`);
  }
}

function validateModels(providerId, agent, models) {
  if (models === null || typeof models !== "object")
    throw providerError(`provider "${providerId}" ${agent} is missing models`);
  for (const kind of ["strong", "coding", "cheap"]) {
    if (typeof models[kind] !== "string" && models[kind] !== null)
      throw providerError(`provider "${providerId}" ${agent} model ${kind} must be an id or null`);
  }
}

function providerById(providers, id) {
  const provider = providers.providers.find((entry) => entry.id === id);
  if (provider === undefined) {
    const known = providers.providers.map((entry) => entry.id).join(", ");
    throw new Error(`unknown provider "${id}" (known: ${known})`);
  }
  return provider;
}

export function planSetup({
  accounts,
  detection = {},
  providers = loadProviders(),
  catalog = { agents: [] },
  modelOverrides = {},
} = {}) {
  const accountIds = normalizeAccounts(accounts);
  const overrides = normalizeModelOverrides(modelOverrides);
  const installedAgents = detection.installedAgents ?? [];
  const assignment = { claude: null, codex: null, pi: [], dsh: null };
  const unassigned = [];

  for (const id of accountIds) {
    const provider = providerById(providers, id);
    if (id === "anthropic") {
      if (installedAgents.includes("claude")) assignment.claude = { provider: id };
      else unassigned.push(id);
    }
    if (id === "openai") {
      if (installedAgents.includes("codex")) assignment.codex = { provider: id };
      else unassigned.push(id);
    }
  }

  const thirdParties = accountIds
    .filter((id) => id !== "anthropic" && id !== "openai")
    .map((id) => providerById(providers, id))
    .sort((left, right) => left.codingRank - right.codingRank);
  const piAvailable = detection.piReal === true || detection.piWillingToInstall === true;

  for (const provider of thirdParties) {
    if (provider.id === "deepseek" && detection.dshAvailable === true && installedAgents.includes("dsh")) {
      assignment.dsh = { provider: provider.id };
      continue;
    }
    if (piAvailable && provider.agents.pi !== undefined) {
      assignment.pi.push({ provider: provider.id });
      continue;
    }
    if (assignment.codex === null && provider.agents.codex !== undefined && installedAgents.includes("codex")) {
      assignment.codex = { provider: provider.id };
      continue;
    }
    if (assignment.claude === null && provider.agents.claude !== undefined && installedAgents.includes("claude")) {
      assignment.claude = { provider: provider.id };
      continue;
    }
    unassigned.push(provider.id);
  }
  unassigned.sort((left, right) => accountIds.indexOf(left) - accountIds.indexOf(right));
  const warnings = unassigned.map((id) => missingAgentWarning(providerById(providers, id)));

  const assigned = assignedProviders(assignment, providers);
  const judgment = assigned.slice().sort((left, right) => left.provider.judgmentRank - right.provider.judgmentRank)[0];
  const implementation = assigned
    .slice()
    .sort((left, right) => left.provider.codingRank - right.provider.codingRank)[0];
  if (judgment === undefined || implementation === undefined)
    throw new Error(missingAgentError(warnings));
  const reviewCandidates = assigned.filter((entry) =>
    entry.provider.id === "openai" ||
    hasStrongModel(entry, { catalog, detection, modelOverrides: overrides })
  );
  const review = reviewProviderFor(
    reviewCandidates.length > 0 ? reviewCandidates : assigned,
    judgment,
    implementation,
  );

  const routes = {};
  const missingModels = new Set();
  for (const stage of ROUTE_STAGES) {
    const selected =
      stage === "implement" || stage === "coordinator"
        ? implementation
        : stage === "review"
          ? review
          : judgment;
    const kind = stage === "coordinator" ? "cheap" : stage === "implement" ? "coding" : "strong";
    routes[stage] = routeFor(selected, kind, { catalog, detection, modelOverrides: overrides, missingModels });
  }
  const routeReasonResult = routeReasonGroups(assigned, judgment, implementation, review, routes);

  return {
    accounts: accountIds,
    assignment,
    unassigned,
    warnings,
    routes,
    routeText: Object.fromEntries(ROUTE_STAGES.map((stage) => [stage, formatRoute(routes[stage])])),
    missingModels: [...missingModels].map((id) => providerById(providers, id)),
    routeReasons: routeReasonResult.byStage,
    reasons: routeReasonResult.reasons,
    steps: setupSteps(
      assignment,
      routes,
      warnings,
      accountIds,
      { ...detection, catalog },
      providers,
      overrides,
      [...missingModels].map((id) => providerById(providers, id)),
    ),
  };
}

function missingAgentWarning(provider) {
  const agent = provider.id === "anthropic" ? "claude" : provider.id === "openai" ? "codex" : "pi";
  const command = MISSING_AGENT_INSTALL_COMMANDS[provider.id] ?? PI_INSTALL_COMMAND;
  const missing = agent === "pi" ? "没检测到真 Pi" : `Orca 没检测到 ${agent}`;
  const message =
    `${provider.name} 账号没用上：${missing}，推荐 Route 里不会有它的模型。` +
    `装好${agent === "pi" ? "真 Pi " : ` ${agent} `}后重跑 setup plan`;
  return { provider: provider.id, agent, message, command };
}

function missingAgentError(warnings) {
  const details = warnings.map((warning) => `${warning.message}\n安装命令：${warning.command}`);
  return `no provider can be assigned to an installed agent; install claude, codex, or real Pi\n${details.join("\n")}`;
}

function reviewProviderFor(assigned, judgment, implementation) {
  const ranked = assigned.slice().sort((left, right) => left.provider.judgmentRank - right.provider.judgmentRank);
  const notImplementation = ranked.filter((entry) => entry.provider.id !== implementation.provider.id);
  const preferred = notImplementation.filter((entry) => entry.provider.id !== judgment.provider.id);
  return preferred[0] ?? notImplementation[0] ?? judgment;
}

function hasStrongModel(entry, context) {
  const model = modelFor(entry, "strong", { ...context, missingModels: new Set() });
  return typeof model === "string" && !model.startsWith("<");
}

const REASON_STAGE_ORDER = ["design", "review", "diagnose", "implement", "coordinator"];

function routeReasonGroups(assigned, judgment, implementation, review, routes) {
  const groups = [];
  const groupByStage = {};
  for (const stage of REASON_STAGE_ORDER) {
    const selected =
      stage === "implement" || stage === "coordinator"
        ? implementation
        : stage === "review"
          ? review
          : judgment;
    const route = routes[stage];
    const key = `${route.agent}\0${route.model}\0${selected.provider.id}`;
    let group = groups.find((candidate) => candidate.key === key);
    if (group === undefined) {
      group = { key, stages: [], rationales: [], route, selected };
      groups.push(group);
    }
    group.stages.push(stage);
    const rationale = stageRationale(stage, assigned, judgment, implementation, review);
    if (!group.rationales.includes(rationale)) group.rationales.push(rationale);
    groupByStage[stage] = group;
  }
  for (const group of groups) {
    group.reason = stageReason(
      stageActions(group.stages),
      group.selected,
      group.route,
      group.rationales.join("；"),
    );
  }
  const judgmentReason = groupByStage.design.reason;
  const reasons = { judgment: judgmentReason };
  if (groupByStage.review.reason !== judgmentReason) reasons.review = groupByStage.review.reason;
  reasons.implement = groupByStage.implement.reason;
  reasons.coordinator = groupByStage.coordinator.reason;
  return {
    reasons,
    byStage: Object.fromEntries(REASON_STAGE_ORDER.map((stage) => [stage, groupByStage[stage].reason])),
  };
}

function stageRationale(stage, assigned, judgment, implementation, review) {
  if (stage === "implement") return "写代码性价比最高";
  if (stage === "coordinator") return "任务轻、频率高，用便宜模型并降低 effort";
  if (stage === "review") return reviewRationale(assigned, judgment, implementation, review);
  return judgmentRationale(judgment, implementation);
}

function judgmentRationale(judgment, implementation) {
  if (judgment.provider.id === implementation.provider.id) return "你账号里判断最强";
  return "你账号里判断最强、和实现用不同厂商，交叉检查";
}

function reviewRationale(assigned, judgment, implementation, review) {
  const ranked = assigned
    .slice()
    .sort((left, right) => left.provider.judgmentRank - right.provider.judgmentRank);
  const rank = ranked.findIndex((entry) => entry.provider.id === review.provider.id) + 1;
  const strength = rank <= 1 ? "最强" : rank === 2 ? "次强" : `第${rank}强`;
  const crossCheck =
    review.provider.id === implementation.provider.id
      ? "，没有其他厂商可交叉检查"
      : "、和实现用不同厂商，交叉检查";
  return `你账号里判断${strength}${crossCheck}`;
}

function stageActions(stages) {
  const actions = {
    coordinator: "协调",
    design: "设计",
    implement: "实现",
    review: "审查",
    diagnose: "诊断",
  };
  return stages.map((stage) => actions[stage]).join("、");
}

function stageReason(action, selected, route, rationale) {
  const pending = route.model.startsWith("<") && route.model.endsWith(">");
  return `${action}用 ${routeLabel(route)}（${selected.provider.name}）：${rationale}${pending ? "（模型待你确认）" : ""}。`;
}

function routeLabel(route) {
  return `${route.agent} / ${route.model}`;
}

function normalizeAccounts(accounts) {
  const values = Array.isArray(accounts) ? accounts : String(accounts ?? "").split(",");
  const ids = values.map((value) => String(value).trim()).filter(Boolean);
  if (ids.length === 0) throw new Error("usage: setup plan --accounts <id,id,...>");
  return [...new Set(ids)];
}

function assignedProviders(assignment, providers) {
  const entries = [];
  if (assignment.claude !== null) entries.push(["claude", providerById(providers, assignment.claude.provider)]);
  if (assignment.codex !== null) entries.push(["codex", providerById(providers, assignment.codex.provider)]);
  for (const item of assignment.pi) entries.push(["pi", providerById(providers, item.provider)]);
  if (assignment.dsh !== null) entries.push(["dsh", providerById(providers, assignment.dsh.provider)]);
  return entries.map(([agent, provider]) => ({ agent, provider }));
}

function routeFor({ agent, provider }, kind, context) {
  const model = modelFor({ agent, provider }, kind, context);
  const route = { agent, model, effort: kind === "cheap" ? "low" : "high" };
  const catalogModel = context.catalog.agents
    .find((entry) => entry.id === agent)
    ?.models.find((entry) => entry.id === model);
  return catalogModel === undefined ? route : routeWithSupportedEffort(route, context.catalog);
}

function modelFor({ agent, provider }, kind, context) {
  if (agent === "claude") {
    const tiers = provider.agents.claude.tiers;
    if (provider.id === "anthropic") return kind === "cheap" ? tiers.haiku : tiers.opus;
    const alias = kind === "strong" ? "opus" : kind === "coding" ? "sonnet" : "haiku";
    return tiers[alias] ?? alias;
  }
  if (agent === "dsh") {
    const recipeModel = provider.agents.dsh?.models?.[kind] ?? null;
    const requested =
      recipeModel ??
      context.modelOverrides[provider.id] ??
      catalogDefaultModel(context.catalog, agent) ??
      missingModel(provider, context.missingModels);
    try {
      return resolveRouteModel({ agent, model: requested }, context.catalog);
    } catch {
      return catalogDefaultModel(context.catalog, agent) ?? missingModel(provider, context.missingModels);
    }
  }
  if (agent === "pi") {
    const recipeModel = provider.agents.pi.models?.[kind] ?? null;
    if (recipeModel !== null) return recipeModel;
    if (context.modelOverrides[provider.id] !== undefined) return context.modelOverrides[provider.id];
    return piProviderModel(provider, context.catalog) ?? missingModel(provider, context.missingModels);
  }
  if (agent === "codex") {
    const recipeModel = provider.agents.codex.models?.[kind] ?? null;
    if (recipeModel !== null) return recipeModel;
    if (context.modelOverrides[provider.id] !== undefined) return context.modelOverrides[provider.id];
    if (provider.id === "openai")
      return openAiCatalogDefaultModel(context.catalog, agent) ?? missingModel(provider, context.missingModels);
    if (codexCatalogBelongsToProvider(provider, context.detection))
      return catalogDefaultModel(context.catalog, agent) ?? missingModel(provider, context.missingModels);
    return missingModel(provider, context.missingModels);
  }
  throw new Error(`provider "${provider.id}" cannot provide a model for agent "${agent}"`);
}

function missingModel(provider, missingModels) {
  missingModels?.add(provider.id);
  return `<${provider.name} 模型 id>`;
}

function piProviderModel(provider, catalog) {
  const prefix = `${provider.agents.pi.provider}/`;
  const models = catalog.agents.find((agent) => agent.id === "pi")?.models ?? [];
  const matches = models.filter((model) => String(model.id).startsWith(prefix));
  return (matches.find((model) => model.isDefault === true) ?? matches[0])?.id ?? null;
}

function codexCatalogBelongsToProvider(provider, detection) {
  return sameBaseUrl(detection?.codexConfig?.baseUrl, provider.agents.codex.baseUrl);
}

function sameBaseUrl(left, right) {
  const normalize = (value) => String(value ?? "").trim().replace(/\/+$/, "").toLowerCase();
  return normalize(left) === normalize(right);
}

function normalizeModelOverrides(overrides) {
  if (overrides === null || overrides === undefined) return {};
  if (typeof overrides !== "object" || Array.isArray(overrides))
    throw new TypeError("modelOverrides must be an object mapping provider ids to model ids");
  return Object.fromEntries(
    Object.entries(overrides).map(([provider, model]) => {
      if (typeof model !== "string" || model === "")
        throw new Error(`model override for "${provider}" must be a model id`);
      return [provider, model];
    }),
  );
}

function catalogDefaultModel(catalog, agent) {
  return catalog.agents.find((entry) => entry.id === agent)?.models.find((model) => model.isDefault)?.id;
}

function openAiCatalogDefaultModel(catalog, agent) {
  const models = catalog.agents.find((entry) => entry.id === agent)?.models ?? [];
  const openAiModels = models.filter((model) => /^(?:gpt-|codex-auto-review$)/.test(String(model.id)));
  return (openAiModels.find((model) => model.isDefault) ?? openAiModels[0])?.id ?? null;
}

function setupSteps(assignment, routes, warnings, accounts, detection, providers, modelOverrides, missingModels) {
  const steps = [];
  if (assignment.codex !== null) {
    const id = assignment.codex.provider;
    const provider = providerById(providers, id);
    const modelPending =
      missingModels?.some((missing) => missing.id === id) === true && modelOverrides[id] === undefined;
    const status = codexSetupStatus(provider, detection, modelOverrides[id] === undefined ? [] : [modelOverrides[id]]);
    if (provider.id === "openai") {
      if (status.configured) {
        steps.push({
          actor: "done",
          agent: "codex",
          provider: id,
          summary: `已配置：codex 已接 OpenAI 订阅（provider=openai），无需操作`,
        });
      } else {
        if (detection.codexLoggedIn !== true) {
          steps.push({
            actor: "human",
            agent: "codex",
            provider: id,
            summary: "运行 codex login，用 ChatGPT 账号登录",
            command: "codex login",
          });
        }
        if (detection.codexConfig?.provider !== "openai" || !status.catalogConfigured) {
          steps.push({
            actor: "flow",
            agent: "codex",
            provider: id,
            summary: status.catalogConfigured
              ? "把 codex 切到 OpenAI 订阅（model_provider=openai）"
              : "把 codex 切到 OpenAI 订阅并改用内置模型目录",
            command: codexSetupCommand(id, modelOverrides[id]),
          });
        }
      }
    } else if (status.configured) {
      steps.push({
        actor: "done",
        agent: "codex",
        provider: id,
        summary: `已配置：codex 已接 ${provider.name}（provider=${detection.codexConfig.provider}），无需操作`,
      });
    } else if (status.connected && status.catalogConfigured) {
      steps.push({
        actor: "flow",
        agent: "codex",
        provider: id,
        summary: `flow 补充 models.json 里缺的模型：${status.missingModels.join("、")}`,
        command: codexSetupCommand(id, modelOverrides[id]),
      });
    } else if (!modelPending) {
      steps.push({
        actor: "flow",
        agent: "codex",
        provider: id,
        summary: "flow 写入 codex 非敏感配置，API key 留占位符",
        command: codexSetupCommand(id, modelOverrides[id]),
      });
      steps.push({
        actor: "human",
        agent: "codex",
        provider: id,
        summary: "把 config.toml 里的 <API_KEY> 换成真实 key",
      });
    }
  }
  if (assignment.claude !== null) {
    const id = assignment.claude.provider;
    const provider = providerById(providers, id);
    if (claudeConfigured(provider, detection)) {
      steps.push({
        actor: "done",
        agent: "claude",
        provider: id,
        summary: `已配置：claude 已接 ${provider.name}，无需操作`,
      });
    } else {
      steps.push({
        actor: "human",
        agent: "claude",
        provider: id,
        summary: "把 flow 打印的环境变量粘贴到 Orca 设置 → Agents → Claude",
        command: `node skills/flow/flowctl.mjs setup claude --provider ${id}`,
      });
    }
  }
  for (const item of assignment.pi) {
    const provider = providerById(providers, item.provider);
    if (detection.piReadyProviders?.[item.provider] === true) {
      steps.push({
        actor: "done",
        agent: "pi",
        provider: item.provider,
        summary: `已配置：pi 已接 ${provider.name}，无需操作`,
      });
      continue;
    }
    if (detection.piReal !== true)
      steps.push({
        actor: "human",
        agent: "pi",
        provider: item.provider,
        summary: "安装真 Pi；flow 不会覆盖 PATH 上已有的 pi",
        command: PI_INSTALL_COMMAND,
      });
    steps.push({
      actor: "human",
      agent: "pi",
      provider: item.provider,
      summary: "在终端运行 pi auth login，key 只输入给 pi",
      command: `pi auth login ${providerPiId(item.provider, providers)} --api-key`,
    });
  }
  if (assignment.dsh !== null && Object.values(routes).some((route) => route.agent === "dsh"))
    steps.push({ actor: "human", agent: "dsh", provider: "deepseek", summary: "在 Orca 里把 dsh 设为 Chat 模式并登录 DeepSeek" });
  for (const warning of warnings)
    steps.push({
      actor: "human",
      agent: null,
      provider: warning.provider,
      summary: warning.message,
      command: warning.command,
    });
  for (const provider of missingModels ?? []) {
    if (modelOverrides[provider.id] !== undefined) continue;
    steps.push({
      actor: "human",
      agent: null,
      provider: provider.id,
      summary: modelPrompt(provider, accounts),
    });
  }
  if (!steps.some((step) => step.agent === "routes")) {
    steps.push({
      actor: "flow",
      agent: "routes",
      provider: null,
      summary: "生成并写入推荐 Route table（写入前会校验）",
      command: routesSetupCommand(accounts, modelOverrides),
    });
  }
  return steps;
}

function providerPiId(id, providers) {
  return providerById(providers, id).agents.pi?.provider ?? id;
}

function codexSetupCommand(id, model) {
  const modelArg = model === undefined ? "" : ` --model ${id}=${model}`;
  return `node skills/flow/flowctl.mjs setup codex --provider ${id}${modelArg}`;
}

function routesSetupCommand(accounts, modelOverrides) {
  const models = Object.entries(modelOverrides).map(([provider, model]) => ` --model ${provider}=${model}`);
  return `node skills/flow/flowctl.mjs setup routes --accounts ${accounts.join(",")}${models.join("")} --write`;
}

function codexSetupStatus(provider, detection, explicitModels = []) {
  const config = detection?.codexConfig ?? {};
  if (provider.id === "openai") {
    const connected = detection?.codexLoggedIn === true;
    const providerConfigured = config.provider === null || config.provider === "openai";
    const catalogConfigured =
      config.catalogFile === null ||
      config.catalogFile === undefined ||
      hasOpenAiModelSlugs(detection?.codexCatalogModels);
    return {
      connected,
      catalogConfigured,
      missingModels: [],
      configured: connected && providerConfigured && catalogConfigured,
    };
  }
  const connected = config.provider !== null && config.provider !== undefined &&
    sameBaseUrl(config.baseUrl, provider.agents.codex?.baseUrl);
  const catalogConfigured = config.catalogFile !== null && config.catalogFile !== undefined &&
    config.catalogFile !== "";
  const targetModels = codexTargetModels(provider, explicitModels);
  const existingModels = new Set(detection?.codexCatalogModels ?? []);
  const missingModels = targetModels.filter((slug) => !existingModels.has(slug));
  return {
    connected,
    catalogConfigured,
    missingModels,
    configured: connected && catalogConfigured && missingModels.length === 0,
  };
}

function claudeConfigured(provider, detection) {
  const models =
    detection?.catalog?.agents.find((agent) => agent.id === "claude")?.models ?? [];
  const mappings = Object.entries(claudeAliasMappings(models));
  if (provider.id === "anthropic") return mappings.length === 0;
  const tierModels = new Set(Object.values(provider.agents.claude.tiers));
  return mappings.length > 0 && mappings.every(([, model]) => tierModels.has(model));
}

function modelPrompt(provider, accounts) {
  if (provider.id === "openai")
    return "OpenAI 目录还没有模型：先完成 codex login 与 setup codex --provider openai，再重跑 setup routes";
  const url = provider.modelsDocUrl ?? provider.keyUrl;
  const accountsText = accounts.join(",");
  return `到 ${url} 查 ${provider.name} 的模型 id，然后重新运行：` +
    `node skills/flow/flowctl.mjs setup plan --accounts ${accountsText} --model ${provider.id}=<id>`;
}

export function setupRoutesText(plan) {
  return [
    `# Route setup: ${plan.accounts.join(",")}`,
    ...ROUTE_STAGES.map((stage) => `${stage} = ${formatRoute(plan.routes[stage])}`),
    "report_interval = 30m",
    "watch_interval = 60s",
    "",
  ].join("\n");
}

export async function detectEnvironment({
  orca = callOrca,
  run = runProcess,
  providers = loadProviders(),
  accounts = null,
} = {}) {
  let installed;
  try {
    installed = await orca("agent", ["installed", "--json"]);
  } catch (error) {
    throw new Error(`orca 不可用，无法探测 agent：${error.message}`);
  }
  const installedAgents = (installed?.agents ?? [])
    .map((agent) => agent.id)
    .filter((id) => SUPPORTED_AGENTS.includes(id));
  const modelResults = await Promise.all(
    installedAgents.map(async (agent) => {
      try {
        return await orca("agent", ["models", "--agent", agent, "--json"]);
      } catch (error) {
        return { agent, error: error.message };
      }
    }),
  );
  const models = {};
  const errors = {};
  for (const result of modelResults) {
    if (result?.error === undefined) models[result.agent] = result.models ?? [];
    else errors[result.agent] = result.error;
  }
  const catalog = normalizeCatalog(installed, installedAgents.map((agent) => ({ agent, models: models[agent] ?? [] })));
  const codexConfigText = await fs.readFile(codexConfigPath(), "utf8").catch(() => "");
  const parsedCodexConfig = parseCodexConfig(codexConfigText);
  const codexCatalogModels = installedAgents.includes("codex")
    ? modelCatalogSlugs(
        await fs
          .readFile(codexCatalogPath(parsedCodexConfig.catalogFile), "utf8")
          .catch(() => ""),
      )
    : [];
  const codexLogin = installedAgents.includes("codex")
    ? await run("codex", ["login", "status"], { timeoutMs: 10_000 })
    : null;
  const codexLoggedIn =
    codexLogin !== null &&
    codexLogin.error === null &&
    codexLogin.code === 0 &&
    !/not logged in/i.test(`${codexLogin.stdout} ${codexLogin.stderr}`);
  const piRun = await run("pi", ["--version"], { timeoutMs: 10_000 });
  const piVersion = piRun.error ? null : `${piRun.stdout} ${piRun.stderr}`.trim();
  const piReal = piVersion !== null && PURE_VERSION_RE.test(piVersion) && !piVersion.includes("Claude Code");
  const piReadyProviders = {};
  if (piReal && installedAgents.includes("pi")) {
    const accountSet = accounts === null ? null : new Set(normalizeAccounts(accounts));
    const piProviders = providers.providers.filter(
      (provider) => provider.agents.pi !== undefined && (accountSet === null || accountSet.has(provider.id)),
    );
    await Promise.all(
      piProviders.map(async (provider) => {
        const check = await run("pi", ["auth", "check", "--provider", provider.agents.pi.provider], {
          timeoutMs: 30_000,
        });
        piReadyProviders[provider.id] = check.code === 0 && /ready/i.test(check.stdout);
      }),
    );
  }
  const backends = [];
  if (models.claude !== undefined) backends.push(judgeClaudeBackend(models.claude));
  if (installedAgents.includes("codex")) backends.push(judgeCodexBackend(codexConfigText));
  if (installedAgents.includes("pi"))
    backends.push(
      judgePiBackend({
        used: true,
        catalogOk: models.pi !== undefined,
        catalogError: errors.pi,
        version: piVersion,
        models: (models.pi ?? []).map((model) => model.id ?? model),
      }),
    );
  if (installedAgents.includes("dsh")) backends.push(judgeDshBackend(true));
  return {
    installedAgents,
    piReal,
    piReadyProviders,
    piVersion,
    dshAvailable: installedAgents.includes("dsh") && (models.dsh?.length ?? 0) > 0,
    backends,
    models: Object.fromEntries(
      installedAgents.map((agent) => [agent, (models[agent] ?? []).map((model) => model.id ?? model)]),
    ),
    modelErrors: errors,
    catalog,
    codexConfig: parsedCodexConfig,
    codexCatalogModels,
    codexLoggedIn,
  };
}

function codexHome() {
  return process.env.CODEX_HOME ?? path.join(process.env.HOME ?? "", ".codex");
}

function codexConfigPath() {
  return path.join(codexHome(), "config.toml");
}

function codexModelsPath() {
  return path.join(codexHome(), "models.json");
}

function codexCatalogPath(catalogFile) {
  if (catalogFile === null || catalogFile === undefined || catalogFile === "") return codexModelsPath();
  const expanded = expandHomePath(String(catalogFile));
  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(codexHome(), expanded);
  if (process.env.CODEX_HOME === undefined) return resolved;

  // CODEX_HOME replaces ~/.codex. A config copied from the real home should still
  // point at the temporary catalog in tests and isolated runs.
  const realCodexHome = path.resolve(path.join(process.env.HOME ?? "", ".codex"));
  const relative = path.relative(realCodexHome, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return resolved;
  return path.join(codexHome(), relative);
}

function expandHomePath(value) {
  if (value === "~") return process.env.HOME ?? "";
  if (value.startsWith("~/")) return path.join(process.env.HOME ?? "", value.slice(2));
  return value;
}

export function mergeCodexConfig(
  text,
  { providerId, name, baseUrl, official = providerId === "openai", commentCatalog = false },
) {
  const lines = String(text ?? "").split("\n");
  const isOfficial = official === true || providerId === "openai";
  const catalogLine = lines.find((line) => isKey(line, "model_catalog_json")) ?? null;
  const reusedProviderId = findCodexProviderByBaseUrl(lines, baseUrl);
  const targetProviderId = reusedProviderId ?? providerId;
  let output = removeTopLevelKeys(lines, ["model_provider", "model_catalog_json"]);
  if (isOfficial) {
    const firstTable = output.findIndex((line) => /^\s*\[/.test(line));
    const insertAt = firstTable === -1 ? output.length : firstTable;
    const replacements = [`model_provider = ${tomlString("openai")}`];
    if (commentCatalog === true && catalogLine !== null)
      replacements.push(`# flow: disabled for openai — ${catalogLine.trim()}`);
    else if (catalogLine !== null) replacements.push(catalogLine.trim());
    output.splice(insertAt, 0, ...replacements);
  } else {
    const firstTable = output.findIndex((line) => /^\s*\[/.test(line));
    const insertAt = firstTable === -1 ? output.length : firstTable;
    const replacements = [
      `model_provider = ${tomlString(targetProviderId)}`,
      `model_catalog_json = ${tomlString(CODEX_MODELS_VALUE())}`,
    ];
    output = insertTopLevelKeys(output, replacements, insertAt);
    if (reusedProviderId === null) output = mergeProviderTable(output, providerId, name, baseUrl);
  }
  return output.join("\n");
}

function findCodexProviderByBaseUrl(lines, baseUrl) {
  let section = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const table = /^\[model_providers\.([^\]]+)\]$/.exec(line);
    if (table !== null) {
      section = table[1];
      continue;
    }
    if (/^\[/.test(line)) {
      section = null;
      continue;
    }
    if (section !== null && isKey(line, "base_url")) {
      const rawValue = line.split("=").slice(1).join("=");
      if (sameBaseUrl(tomlValue(rawValue), baseUrl)) return section;
    }
  }
  return null;
}

function removeTopLevelKeys(lines, keys) {
  let inTable = false;
  return lines.filter((line) => {
    if (/^\s*\[/.test(line)) inTable = true;
    if (inTable) return true;
    const key = /^([A-Za-z0-9_-]+)\s*=/.exec(line.trim())?.[1];
    return !keys.includes(key);
  });
}

function insertTopLevelKeys(lines, replacements, insertAt) {
  const existing = new Set(
    lines
      .slice(0, insertAt)
      .map((line) => /^([A-Za-z0-9_-]+)\s*=/.exec(line.trim())?.[1])
      .filter(Boolean),
  );
  const missing = replacements.filter((line) => !existing.has(/^([A-Za-z0-9_-]+)\s*=/.exec(line)?.[1]));
  const updated = [...lines];
  updated.splice(insertAt, 0, ...missing);
  return updated;
}

function mergeProviderTable(lines, providerId, name, baseUrl) {
  const section = `[model_providers.${providerId}]`;
  const sectionIndex = lines.findIndex((line) => line.trim() === section);
  if (sectionIndex === -1) {
    const result = [...lines];
    if (result.length > 0 && result.at(-1) !== "") result.push("");
    result.push(
      section,
      `name = ${tomlString(name)}`,
      `base_url = ${tomlString(baseUrl)}`,
      'wire_api = "responses"',
      'experimental_bearer_token = "<API_KEY>"',
    );
    return result;
  }

  let end = lines.findIndex((line, index) => index > sectionIndex && /^\s*\[/.test(line));
  if (end === -1) end = lines.length;
  const wanted = [
    ["name", `name = ${tomlString(name)}`],
    ["base_url", `base_url = ${tomlString(baseUrl)}`],
    ["wire_api", 'wire_api = "responses"'],
  ];
  const result = [...lines];
  for (const [key, replacement] of wanted) {
    const index = result.findIndex(
      (line, position) => position > sectionIndex && position < end && isKey(line, key),
    );
    if (index === -1) result.splice(end++, 0, replacement);
    else result[index] = replacement;
  }
  const auth = (line) => isKey(line, "experimental_bearer_token") || isKey(line, "env_key");
  if (!result.slice(sectionIndex + 1, end).some(auth)) {
    const tokenIndex = result.findIndex(
      (line, position) => position > sectionIndex && position < end && isKey(line, "wire_api"),
    );
    result.splice(tokenIndex + 1, 0, 'experimental_bearer_token = "<API_KEY>"');
  }
  return result;
}

function isKey(line, key) {
  return new RegExp(`^${key}\\s*=`).test(line.trim());
}

function tomlValue(raw) {
  const text = String(raw ?? "").trim();
  const quoted = /^(['"])(.*)\1(?:\s+#.*)?$/.exec(text);
  if (quoted !== null) return quoted[2];
  return text.replace(/\s+#.*$/, "");
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

export function mergeModelsCatalog(text, models = []) {
  let data;
  try {
    data = text === "" || text === undefined ? { models: [] } : JSON.parse(text);
  } catch (error) {
    throw new Error(`models.json is invalid: ${error.message}`);
  }
  if (!Array.isArray(data?.models)) throw new Error("models.json is invalid: models must be an array");
  const bySlug = new Map(data.models.map((model) => [model.slug, model]));
  for (const model of models) {
    if (bySlug.has(model.slug)) continue;
    bySlug.set(model.slug, modelCatalogEntry(model));
  }
  return `${JSON.stringify({ models: [...bySlug.values()] }, null, 2)}\n`;
}

function modelCatalogEntry({ slug, display_name: displayName = slug, supported_reasoning_levels: levels }) {
  const efforts = (levels ?? ["low", "high", "max"]).map((level) =>
    typeof level === "string" ? { effort: level, description: `${level} reasoning` } : level,
  );
  return {
    slug,
    display_name: displayName,
    description: `${displayName} provider model`,
    default_reasoning_level: efforts.at(-1)?.effort ?? "high",
    supported_reasoning_levels: efforts,
    shell_type: "shell_command",
    visibility: "list",
    supported_in_api: true,
    priority: 1,
    base_instructions: "",
    supports_reasoning_summaries: true,
    default_reasoning_summary: "none",
    support_verbosity: false,
    apply_patch_tool_type: "freeform",
    truncation_policy: { mode: "bytes", limit: 10000 },
    context_window: 1048576,
    max_context_window: 1048576,
    effective_context_window_percent: 95,
    supports_parallel_tool_calls: true,
    experimental_supported_tools: [],
    input_modalities: ["text"],
  };
}

export function claudeEnvironment(provider) {
  const recipe = provider.agents.claude;
  if (recipe.official === true)
    return [
      "Anthropic 官方订阅：清空 ANTHROPIC_BASE_URL、ANTHROPIC_AUTH_TOKEN 和 ANTHROPIC_DEFAULT_*_MODEL，",
      "然后在 claude 里运行 /login。",
    ].join("");
  const tiers = Object.entries(recipe.tiers).map(([tier, model]) => {
    const name = tier.toUpperCase();
    const docUrl = provider.modelsDocUrl ?? provider.keyUrl;
    return `ANTHROPIC_DEFAULT_${name}_MODEL=${model ?? `<模型 id，见 ${docUrl}>`}`;
  });
  const lines = [
    `ANTHROPIC_BASE_URL=${recipe.baseUrl}`,
    "ANTHROPIC_AUTH_TOKEN=<API_KEY>",
    ...tiers,
  ];
  if (provider.id === "openrouter") lines.push('ANTHROPIC_API_KEY=""');
  return lines.join("\n");
}

export function piStatus({ version, provider, ready = null, checked = false } = {}) {
  if (version === null || version === undefined) {
    return `PATH 上没有可用的 pi。请自行安装：npm install -g @earendil-works/pi-coding-agent（flow 只提示，不会安装）。`;
  }
  const text = String(version).trim();
  if (text.includes("Claude Code") || !PURE_VERSION_RE.test(text)) {
    return `PATH 上的 pi 不是真 Pi（输出：${text}）。flow 不会覆盖已有命令；请自行改名或卸载后再安装真 Pi。`;
  }
  if (ready) return `真 Pi ${text} 已就绪（provider=${provider}）。`;
  if (ready === false)
    return `真 Pi ${text} 未登录或 key 无效。请在终端运行：pi auth login ${provider} --api-key（key 只输入给 pi）。`;
  return `真 Pi ${text} 已安装；运行 pi auth check --provider ${provider} 检查登录状态。`;
}

export async function runPiSetup(providerId, { run = runProcess } = {}) {
  const providers = loadProviders();
  const provider = providerById(providers, providerId);
  const recipe = provider.agents.pi;
  if (recipe === undefined) throw new Error(`provider "${providerId}" cannot be used with pi`);
  const versionRun = await run("pi", ["--version"], { timeoutMs: 10_000 });
  const version = versionRun.error ? null : `${versionRun.stdout} ${versionRun.stderr}`.trim();
  if (version === null || !PURE_VERSION_RE.test(version) || version.includes("Claude Code")) {
    const message = piStatus({ version, provider: recipe.provider });
    return { provider: providerId, piProvider: recipe.provider, message };
  }
  const check = await run("pi", ["auth", "check", "--provider", recipe.provider], { timeoutMs: 30_000 });
  const ready = check.code === 0 && /ready/i.test(check.stdout);
  return {
    provider: providerId,
    piProvider: recipe.provider,
    ready,
    message: piStatus({ version, provider: recipe.provider, ready, checked: true }),
  };
}

export async function verifySetup({
  routesFile = routesFilePath(),
  smoke = false,
  orca = callOrca,
  run = runProcess,
  env = process.env,
} = {}) {
  const text = await fs.readFile(routesFile, "utf8");
  const routes = parseRoutes(text);
  const usedAgents = [...new Set(ROUTE_STAGES.map((stage) => routes.routes[stage].agent))];
  const catalog = await fetchRoutesCatalog(orca, { strict: true, requiredAgents: usedAgents });
  const checks = ROUTE_STAGES.map((stage) => {
    const route = routes.routes[stage];
    try {
      validateRoute(route, catalog);
      return { stage, route, status: "ok", summary: `${stage}: ${formatRoute(route)} 有效` };
    } catch (error) {
      return { stage, route, status: "fail", summary: `${stage}: ${error.message}`, fix: routeFix(route) };
    }
  });
  const backends = [];
  if (usedAgents.includes("claude")) {
    const models = catalog.agents.find((agent) => agent.id === "claude")?.models ?? [];
    backends.push(judgeClaudeBackend(models));
    checks.push(...claudeRecipeChecks(models));
  }
  if (usedAgents.includes("codex")) {
    const config = await fs.readFile(codexConfigPath(), "utf8").catch(() => "");
    backends.push(judgeCodexBackend(config));
  }
  if (usedAgents.includes("pi")) {
    const models = catalog.agents.find((agent) => agent.id === "pi")?.models ?? [];
    const runResult = await run("pi", ["--version"], { timeoutMs: 10_000 });
    const version = runResult.error ? null : `${runResult.stdout} ${runResult.stderr}`.trim();
    backends.push(
      judgePiBackend({ used: true, catalogOk: models.length > 0, version, models: models.map((m) => m.id) }),
    );
  }
  if (usedAgents.includes("dsh")) backends.push(judgeDshBackend(true));
  const smokeResults = smoke ? await smokeChecks(routes, catalog, run, env) : [];
  const ok = checks.every((check) => check.status === "ok") && smokeResults.every((check) => check.status === "ok");
  return { ok, routesFile, routes: routes.routes, checks, backends, smoke: smokeResults };
}

function routesFilePath() {
  if (process.env.FLOW_ROUTES_FILE) return process.env.FLOW_ROUTES_FILE;
  const configHome = process.env.XDG_CONFIG_HOME ?? path.join(process.env.HOME ?? "", ".config");
  return path.join(configHome, "orca-workflow", "routes");
}

function routeFix(route) {
  const agents = {
    claude: "claude：在 Orca 设置 → Agents → Claude 里检查档位映射；或运行 flowctl setup claude --provider <id>",
    codex: "codex：运行 flowctl setup codex --provider <id>，确认 models.json 里有该模型",
    pi: "pi：确认真 Pi 已安装并登录；或运行 flowctl setup pi --provider <id>",
    dsh: "dsh：确认 DeepSeek 已登录且 dsh 处于 Chat 模式",
  };
  return `${agents[route.agent] ?? "运行 flowctl doctor"}；然后 flowctl routes set 换成目录里已有的模型`;
}

function claudeRecipeChecks(models) {
  const mappings = claudeAliasMappings(models);
  const providers = loadProviders();
  const entries = Object.entries(mappings);
  if (entries.length === 0)
    return [{ stage: "claude-mapping", status: "ok", summary: "claude：Anthropic 官方档位" }];
  return entries.map(([alias, model]) => {
    const matched = providers.providers.some((provider) => provider.agents.claude?.tiers?.[alias] === model);
    return {
      stage: "claude-mapping",
      status: matched ? "ok" : "fail",
      summary: matched ? `claude/${alias} → ${model}，与配方一致` : `claude/${alias} → ${model}，不在配方表里`,
      fix: "运行 flowctl setup claude --provider <id> 并按输出更新 Orca 的 Claude 环境变量",
    };
  });
}

async function smokeChecks(routes, catalog, run, env) {
  const unique = new Map();
  for (const stage of ROUTE_STAGES) {
    const route = routes.routes[stage];
    unique.set(`${route.agent}/${route.model}`, route);
  }
  const claudeModels = catalog.agents.find((agent) => agent.id === "claude")?.models ?? [];
  const mappings = claudeAliasMappings(claudeModels);
  const checks = [];
  for (const route of unique.values()) {
    if (route.agent === "codex") {
      const result = await run(
        "codex",
        ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-m", route.model, "只回复 ok"],
        { timeoutMs: 120_000 },
      );
      checks.push(smokeCheck(route, result, "运行 flowctl setup codex --provider <id> 后把 key 填好"));
    } else if (route.agent === "pi") {
      const result = await run("pi", ["-p", "--no-session", "--no-tools", "--model", route.model, "只回复 ok"], {
        timeoutMs: 120_000,
      });
      checks.push(smokeCheck(route, result, "运行 flowctl setup pi --provider <id>，按提示登录"));
    } else if (route.agent === "claude") {
      checks.push(await smokeClaudeCheck(route, mappings, run, env));
    } else {
      checks.push({
        stage: "smoke",
        route,
        status: "untested",
        summary: `${route.agent}/${route.model} 未测：flow 未驱动 dsh`,
        fix: "在 Orca 里新开一个 dsh 会话，选该模型并发一句话确认",
      });
    }
  }
  return checks;
}

async function smokeClaudeCheck(route, mappings, run, env) {
  const result = await run(
    "claude",
    [
      "-p",
      "只回复 ok",
      "--model",
      route.model,
      "--output-format",
      "json",
      "--no-session-persistence",
      "--safe-mode",
      "--tools",
      "",
    ],
    { timeoutMs: 120_000, env: claudeSmokeEnv(mappings, env) },
  );
  const json = claudeResultJson(result);
  const success =
    result.error === null && result.code === 0 && json !== null && json.is_error === false;
  const usedModels = Object.keys(json?.modelUsage ?? {});
  if (Object.keys(mappings).length === 0) return officialClaudeCheck(route, result, json, success, usedModels);
  return thirdPartyClaudeCheck(route, mappings, result, json, success, usedModels, env);
}

function officialClaudeCheck(route, result, json, success, usedModels) {
  if (!success)
    return claudeSmokeResult(route, "fail", claudeFailureReason(result, json), "在终端运行 claude 并执行 /login 重新登录，再重跑");
  if (usedModels.some((model) => model.toLowerCase().startsWith("claude-")))
    return claudeSmokeResult(route, "ok");
  const models = usedModels.join(", ") || "无";
  return claudeSmokeResult(
    route,
    "untested",
    `modelUsage 不含 claude-* 模型（实际：${models}）`,
    claudeManualFix(route),
  );
}

function thirdPartyClaudeCheck(route, mappings, result, json, success, usedModels, env) {
  const expected = mappings[route.model] ?? route.model;
  if (success) {
    const matched = usedModels.some((model) => normalizeClaudeModel(model) === normalizeClaudeModel(expected));
    if (matched) return claudeSmokeResult(route, "ok");
    const models = usedModels.join(", ") || "无";
    return claudeSmokeResult(route, "untested", `modelUsage 不含 ${expected}（实际：${models}）`, claudeManualFix(route));
  }
  const envKey = `ANTHROPIC_DEFAULT_${route.model.toUpperCase()}_MODEL`;
  const sameEnv = normalizeClaudeModel(env?.[envKey]) === normalizeClaudeModel(expected);
  if (!sameEnv)
    return claudeSmokeResult(route, "untested", claudeFailureReason(result, json), claudeManualFix(route));
  return claudeSmokeResult(
    route,
    "fail",
    claudeFailureReason(result, json),
    "检查 Orca 设置 → Agents → Claude 的环境变量（地址、key、模型）",
  );
}

function claudeSmokeResult(route, status, reason = "", fix) {
  const safeReason = reason === "" ? "" : `：${smokeText(reason)}`;
  const summary =
    status === "ok"
      ? `${route.agent}/${route.model} 冒烟通过`
      : status === "fail"
        ? `${route.agent}/${route.model} 冒烟失败${safeReason}`
        : `${route.agent}/${route.model} 未测${safeReason}`;
  return { stage: "smoke", route, status, summary, fix };
}

function claudeManualFix(route) {
  return `当前终端没有 Orca 设置里的 Claude 环境变量，请在 Orca 里新开一个 Claude Code 会话，用 /model ${route.model} 选中该模型并发一句话，能正常回复才算通过`;
}

function claudeFailureReason(result, json) {
  if (result?.error !== null && result?.error !== undefined) return smokeText(result.error.message);
  if (typeof json?.result === "string" && json.result !== "") return smokeText(json.result);
  return smokeFailureDetail({
    ...result,
    stdout: withoutJsonLines(result?.stdout),
    stderr: withoutJsonLines(result?.stderr),
  });
}

function withoutJsonLines(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("{"))
    .join("\n");
}

function claudeResultJson(result) {
  const lines = `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`.split(/\r?\n/);
  for (const line of lines) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(text);
      if (parsed !== null && typeof parsed === "object" && ("is_error" in parsed || "modelUsage" in parsed))
        return parsed;
    } catch {
      // JSON 前后可能混有非 JSON 行；继续找结果行。
    }
  }
  return null;
}

function claudeSmokeEnv(mappings, env) {
  if (Object.keys(mappings).length !== 0) return env;
  if (String(env?.ANTHROPIC_BASE_URL ?? "").trim() === "") return env;
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) if (isOfficialClaudeEnv(key)) delete childEnv[key];
  return childEnv;
}

function isOfficialClaudeEnv(key) {
  return key === "ANTHROPIC_BASE_URL" ||
    key === "ANTHROPIC_AUTH_TOKEN" ||
    key === "ANTHROPIC_API_KEY" ||
    key === "ANTHROPIC_MODEL" ||
    (key.startsWith("ANTHROPIC_DEFAULT_") && key.endsWith("_MODEL"));
}

function normalizeClaudeModel(model) {
  return String(model ?? "").trim().toLowerCase().replace(/\[[^\]]*\]$/, "");
}

function smokeText(text) {
  return truncate(redactLongTokens(text), 160);
}

function smokeCheck(route, result, fix) {
  const ok = result.error === null && result.code === 0;
  const reason = ok ? "" : smokeFailureDetail(result);
  return {
    stage: "smoke",
    route,
    status: ok ? "ok" : "fail",
    summary: ok ? `${route.agent}/${route.model} 冒烟通过` : `${route.agent}/${route.model} 冒烟失败：${reason}`,
    fix: ok ? undefined : fix,
  };
}

function smokeFailureDetail(result) {
  const text = [
    String(result?.stderr ?? ""),
    String(result?.stdout ?? ""),
    result?.error?.message ?? "",
  ].filter(Boolean).join("\n");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const errorLine = lines.find((line) =>
    /\b40[123]\b|error|invalid api key|incorrect api key|insufficient[_ ](?:balance|quota)|余额不足|欠费/i.test(line)
  ) ?? lines[0] ?? (result?.code === null || result?.code === undefined ? "未知错误" : `exit ${result.code}`);
  return truncate(redactLongTokens(errorLine), 160);
}

function redactLongTokens(text) {
  return String(text ?? "").replace(/[A-Za-z0-9_-]{24,}/g, "***");
}

function truncate(text, limit) {
  const value = String(text ?? "");
  return [...value].length <= limit ? value : `${[...value].slice(0, limit).join("")}…`;
}

async function writeCodexSetup(providerId, modelArgs, { yes = false } = {}) {
  const providers = loadProviders();
  const provider = providerById(providers, providerId);
  if (provider.agents.codex === undefined) throw new Error(`provider "${providerId}" cannot be used with codex`);
  const recipe = provider.agents.codex;
  const configPath = codexConfigPath();
  const configText = await fs.readFile(configPath, "utf8").catch(() => "");
  const official = provider.id === "openai";
  const lines = String(configText ?? "").split("\n");
  const reusedProviderId = official ? null : findCodexProviderByBaseUrl(lines, recipe.baseUrl);
  const targetProviderId = reusedProviderId ?? recipe.providerId;
  const parsedConfig = parseCodexConfig(configText);
  if (official) {
    const catalogText =
      parsedConfig.catalogFile === null || parsedConfig.catalogFile === undefined
        ? ""
        : await fs.readFile(codexCatalogPath(parsedConfig.catalogFile), "utf8").catch(() => "");
    const hasOpenAiModels = hasOpenAiCatalogModels(catalogText);
    const commentCatalog = parsedConfig.catalogFile !== null && !hasOpenAiModels;
    const alreadyConfigured =
      parsedConfig.provider === "openai" && (parsedConfig.catalogFile === null || hasOpenAiModels);
    if (alreadyConfigured) {
      return {
        summary: {
          provider: provider.id,
          config: configPath,
          models: codexModelsPath(),
          modelSlugs: [],
          changes: [],
          backups: [],
        },
        pending: false,
        alreadyConfigured: true,
        next: "codex 已接 OpenAI 订阅（provider=openai），无需修改",
      };
    }
    const mergedConfig = mergeCodexConfig(configText, {
      providerId: "openai",
      name: provider.name,
      baseUrl: "",
      official: true,
      commentCatalog,
    });
    const changes = ["把 model_provider 切到 openai"];
    if (commentCatalog) changes.push("注释 model_catalog_json，改用内置 OpenAI 模型目录");
    changes.push("保留原有 [model_providers.*] 配置");
    const summary = {
      provider: provider.id,
      config: configPath,
      models: codexModelsPath(),
      modelSlugs: [],
      changes,
    };
    if (!yes) return { summary, pending: true };
    const backups = [];
    await backupIfExists(configPath, backupTimestamp(), backups);
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, mergedConfig.endsWith("\n") ? mergedConfig : `${mergedConfig}\n`, "utf8");
    await fs.chmod(configPath, 0o600);
    const oldProvider = parsedConfig.provider ?? "默认";
    const oldEndpoint = parsedConfig.baseUrl ?? "内置 OpenAI";
    return {
      summary: { ...summary, backups },
      pending: false,
      configWritten: true,
      next: `codex 将从 ${oldProvider}（${oldEndpoint}）切到 OpenAI 订阅；原 provider 配置保留，可改回。`,
    };
  }
  const configComplete =
    reusedProviderId !== null &&
    parsedConfig.provider === targetProviderId &&
    parsedConfig.catalogFile !== null &&
    parsedConfig.catalogFile !== "" &&
    sameBaseUrl(parsedConfig.baseUrl, recipe.baseUrl);
  const modelsPath = configComplete ? codexCatalogPath(parsedConfig.catalogFile) : codexModelsPath();
  const existingModelsText = await fs.readFile(modelsPath, "utf8").catch(() => "");
  const existingSlugs = modelCatalogSlugs(existingModelsText);
  const explicitModels = parseCodexModelArgs(modelArgs ?? [], provider.id);
  let models = codexTargetModels(provider, explicitModels, existingSlugs);
  if (models.length === 0) {
    if (!sameBaseUrl(parsedConfig.baseUrl, recipe.baseUrl)) throw new Error(codexModelPrompt(provider));
    const catalog = await fetchRoutesCatalog(callOrca, { strict: true, requiredAgents: ["codex"] });
    const model = catalogDefaultModel(catalog, "codex");
    if (model === undefined) throw new Error(codexModelPrompt(provider));
    models = [model];
  }
  const modelsComplete = hasAllModelSlugs(existingModelsText, models);
  const missingModels = models.filter((slug) => !existingSlugs.includes(slug));

  if (configComplete && modelsComplete) {
    const message = `codex 已接 ${provider.name}（provider=${targetProviderId}），无需修改`;
    return {
      summary: {
        provider: provider.id,
        config: configPath,
        models: modelsPath,
        modelSlugs: models,
        changes: [],
        backups: [],
      },
      pending: false,
      alreadyConfigured: true,
      next: message,
    };
  }

  const mergedConfig = configComplete ? null : mergeCodexConfig(configText, {
    providerId: recipe.providerId,
    name: provider.name,
    baseUrl: recipe.baseUrl,
  });
  const modelEntries = models.map((slug) => ({ slug, display_name: slug }));
  const modelsText = modelsComplete ? null : mergeModelsCatalog(existingModelsText, modelEntries);
  const summary = {
    provider: provider.id,
    config: configPath,
    models: modelsPath,
    modelSlugs: models,
    changes: [
      ...(configComplete ? [] : ["合并顶层 model_provider 和 model_catalog_json"]),
      ...(configComplete || reusedProviderId !== null ? [] : [`新增 [model_providers.${recipe.providerId}]`]),
      ...(modelsText === null
        ? []
        : [configComplete ? `补充模型：${missingModels.join("、")}` : "按 slug 合并 models.json"]),
    ],
  };
  if (!yes) return { summary, pending: true };
  const timestamp = backupTimestamp();
  const backups = [];
  if (mergedConfig !== null) await backupIfExists(configPath, timestamp, backups);
  if (modelsText !== null) await backupIfExists(modelsPath, timestamp, backups);
  await fs.mkdir(path.dirname(modelsPath), { recursive: true });
  if (mergedConfig !== null) {
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, mergedConfig.endsWith("\n") ? mergedConfig : `${mergedConfig}\n`, "utf8");
    await fs.chmod(configPath, 0o600);
  }
  if (modelsText !== null) await fs.writeFile(modelsPath, modelsText, "utf8");
  return {
    summary: { ...summary, backups },
    pending: false,
    configWritten: mergedConfig !== null,
    next: configComplete
      ? "已补充 models.json；config.toml 未修改。"
      : `打开 ${configPath}，把 <API_KEY> 换成你的 key（从 ${provider.keyUrl} 获取），然后运行 setup verify。绝不把 key 发给 agent。`,
  };
}

function codexTargetModels(provider, explicitModels = [], existingSlugs = []) {
  const recipeModels = Object.values(provider.agents.codex.models ?? {}).filter((model) => model !== null);
  const target = [...explicitModels, ...recipeModels];
  if (target.length > 0) return [...new Set(target)];
  return [...new Set(existingSlugs)];
}

function parseCodexModelArgs(values, providerId) {
  const models = [];
  for (const value of values) {
    for (const item of String(value ?? "").split(",").filter(Boolean)) {
      const separator = item.indexOf("=");
      if (separator === -1) {
        models.push(item);
        continue;
      }
      const provider = item.slice(0, separator).trim();
      const model = item.slice(separator + 1).trim();
      if (provider !== providerId)
        throw new Error(`model override "${item}" does not match provider "${providerId}"`);
      if (model === "") throw new Error(`model override for "${providerId}" is missing a model id`);
      models.push(model);
    }
  }
  return [...new Set(models)];
}

function hasAllModelSlugs(text, models) {
  const slugs = new Set(modelCatalogSlugs(text));
  return models.every((slug) => slugs.has(slug));
}

function modelCatalogSlugs(text) {
  let data;
  try {
    data = text === "" || text === undefined ? { models: [] } : JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(data?.models)) return [];
  return data.models.map((model) => model?.slug).filter((slug) => slug !== undefined);
}

function hasOpenAiCatalogModels(text) {
  return modelCatalogSlugs(text).some((slug) => /^(?:gpt-|codex-auto-review$)/.test(String(slug)));
}

function hasOpenAiModelSlugs(slugs) {
  return (slugs ?? []).some((slug) => /^(?:gpt-|codex-auto-review$)/.test(String(slug)));
}

function codexModelPrompt(provider) {
  const url = provider.modelsDocUrl ?? provider.keyUrl;
  return `到 ${url} 查 ${provider.name} 的模型 id，然后重新运行：` +
    `node skills/flow/flowctl.mjs setup codex --provider ${provider.id} --model ${provider.id}=<id>`;
}

function backupTimestamp(now = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return [
    now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate()),
    "-", pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds()),
  ].join("");
}

async function backupIfExists(file, timestamp, backups) {
  const exists = await fs.lstat(file).then(() => true).catch(() => false);
  if (!exists) return;
  const backup = `${file}.bak-${timestamp}`;
  await fs.copyFile(file, backup);
  backups.push(backup);
}

async function confirm(summary, { stdin = process.stdin, stdout = process.stdout } = {}) {
  console.log("将要做的改动（不含任何 key/token 值）：");
  for (const change of summary.changes) console.log(`- ${change}`);
  if (summary.modelSlugs.length > 0)
    console.log(`- 配方模型：${summary.modelSlugs.join(", ")}（models.json 已有的条目全部保留）`);
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const answer = await rl.question("确认写入？[y/N] ");
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function runSetupWizard() {
  const detection = await detectEnvironment();
  const providers = loadProviders();
  console.log("已安装 agent：", detection.installedAgents.join(", "));
  console.log("请选择你有的账号（可多选，例如 1 3）：");
  providers.providers.forEach((provider, index) => {
    console.log(`${index + 1}. ${provider.name}（${provider.status === "verified" ? "已实测" : "仅文档"}）`);
  });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question("账号编号: ");
  const accounts = answer.split(/[\s,]+/).filter(Boolean).map((value) => {
    const index = Number(value) - 1;
    if (!Number.isInteger(index) || providers.providers[index] === undefined) throw new Error(`无效账号编号: ${value}`);
    return providers.providers[index].id;
  });
  const piAnswer = await rl.question("是否愿意安装并登录真 Pi？[y/N] ");
  detection.piWillingToInstall = /^y(es)?$/i.test(piAnswer.trim());
  const plan = planSetup({ accounts, detection, providers, catalog: detection.catalog });
  console.log(renderPlan(plan));
  const execute = await rl.question("开始执行以上自动步骤？[y/N] ");
  if (/^y(es)?$/i.test(execute.trim())) {
    const pendingModel = plan.missingModels?.[0];
    if (pendingModel !== undefined) {
      console.log(modelPrompt(pendingModel, plan.accounts));
      rl.close();
      return;
    }
    if (plan.assignment.codex !== null) {
      const result = await writeCodexSetup(plan.assignment.codex.provider, [], { yes: true });
      console.log(result.next);
    }
    const claudeDone = plan.steps.some((step) => step.agent === "claude" && step.actor === "done");
    if (plan.assignment.claude !== null && !claudeDone)
      console.log(claudeEnvironment(providerById(providers, plan.assignment.claude.provider)));
    for (const item of plan.assignment.pi) console.log((await runPiSetup(item.provider)).message);
    console.log("完成需要你做的登录/粘贴步骤后，回车继续验证。");
    await rl.question("按回车继续: ");
  }
  // 验证的是推荐的 Route table（写入前），不是用户现有的那份。
  const planFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "flow-setup-")), "routes");
  await fs.writeFile(planFile, setupRoutesText(plan), "utf8");
  const verification = await verifySetup({ smoke: false, routesFile: planFile });
  console.log(renderVerify(verification));
  const write = await rl.question("写入推荐 Route table？[y/N] ");
  if (!verification.ok) console.log("验证未全部通过，先按上面的修法处理；这次不写 Route table。");
  else if (/^y(es)?$/i.test(write.trim()))
    await writeRoutesSetup({ ...plan, catalog: await fetchRoutesCatalog(callOrca) });
  rl.close();
}

async function writeRoutesSetup(plan) {
  const file = routesFilePath();
  const text = setupRoutesText(plan);
  assertNoMissingModels(plan);
  for (const stage of ROUTE_STAGES) validateRoute(plan.routes[stage], plan.catalog ?? { agents: [] });
  const exists = await fs.lstat(file).then(() => true).catch(() => false);
  if (exists) await fs.copyFile(file, `${file}.bak-${backupTimestamp()}`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
  return { file, text };
}

function assertNoMissingModels(plan) {
  for (const provider of plan.missingModels ?? []) throw new Error(modelPrompt(provider, plan.accounts));
}

export function renderPlan(plan) {
  const lines = [];
  if (plan.warnings.length > 0) lines.push(renderWarnings(plan.warnings), "");
  lines.push("分配：");
  if (plan.assignment.claude) lines.push(`- claude → ${plan.assignment.claude.provider}`);
  if (plan.assignment.codex) lines.push(`- codex → ${plan.assignment.codex.provider}`);
  for (const item of plan.assignment.pi) lines.push(`- pi → ${item.provider}`);
  if (plan.assignment.dsh) lines.push(`- dsh → ${plan.assignment.dsh.provider}`);
  for (const id of plan.unassigned) lines.push(`- 未分配 → ${id}`);
  lines.push("", "推荐 Route：");
  for (const stage of ROUTE_STAGES) lines.push(`${stage} = ${plan.routeText[stage]} — ${plan.routeReasons[stage]}`);
  lines.push(
    "",
    "理由：",
    ...[...new Set(Object.values(plan.reasons))].map((reason) => `- ${reason}`),
  );
  lines.push("", "步骤：");
  for (const step of plan.steps) {
    const actor = step.actor === "flow" ? "flow 自动做" : step.actor === "done" ? "无需操作" : "需要你做";
    const command = step.command ? `：${step.command}` : "";
    lines.push(`- [${actor}] ${step.summary}${command}`);
  }
  return lines.join("\n");
}

export function renderVerify(result) {
  const lines = result.checks.map((check) => {
    const status = check.status === "ok" ? "ok" : "fail";
    const fix = check.fix ? `；修法：${check.fix}` : "";
    return `${status} ${check.summary}${fix}`;
  });
  for (const backend of result.backends) lines.push(backend.summary);
  for (const check of result.smoke) {
    const status = check.status === "ok" ? "ok" : check.status === "fail" ? "fail" : "未测";
    const summary = check.status === "untested" ? check.summary.replace(" 未测：", "：") : check.summary;
    const fix = check.fix ? `；修法：${check.fix}` : "";
    lines.push(`${status} ${summary}${fix}`);
  }
  return lines.join("\n");
}

function parseArguments(args, { command }) {
  const options = { json: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--yes" && ["codex"].includes(command)) {
      options.yes = true;
      continue;
    }
    if (arg === "--write" && command === "routes") {
      options.write = true;
      continue;
    }
    if (arg === "--smoke" && command === "verify") {
      options.smoke = true;
      continue;
    }
    if (arg === "--accounts" && ["plan", "routes"].includes(command)) {
      options.accounts = args[++index];
      continue;
    }
    if (arg === "--provider" && ["codex", "claude", "pi"].includes(command)) {
      options.provider = args[++index];
      continue;
    }
    if (arg === "--model" && ["plan", "routes", "codex"].includes(command)) {
      options.models = [...(options.models ?? []), ...(args[++index] ?? "").split(",").filter(Boolean)];
      continue;
    }
    if (arg === "--routes" && command === "verify") {
      options.routes = args[++index];
      continue;
    }
    throw new Error(`unknown setup ${command} option: ${arg}`);
  }
  return options;
}

function modelOverridesFromArgs(values, providers) {
  const overrides = {};
  for (const value of values) {
    for (const item of String(value ?? "").split(",").filter(Boolean)) {
      const separator = item.indexOf("=");
      if (separator <= 0) throw new Error("setup --model expects <provider>=<id>");
      const providerId = item.slice(0, separator).trim();
      const model = item.slice(separator + 1).trim();
      if (model === "") throw new Error(`model override for "${providerId}" is missing a model id`);
      providerById(providers, providerId);
      overrides[providerId] = model;
    }
  }
  return overrides;
}

export async function runSetup(command, args = []) {
  const options = command === undefined ? { json: args.includes("--json") } : parseArguments(args, { command });
  try {
    if (command === undefined) {
      if (!(process.stdin.isTTY && process.stdout.isTTY)) {
        throw new Error(
          "请在终端运行 node skills/flow/flowctl.mjs setup，或使用子命令：" +
            "setup detect、setup plan、setup codex、setup claude、setup pi、setup verify、setup routes",
        );
      }
      await runSetupWizard();
      return;
    }
    if (command === "detect") {
      const { catalog, ...result } = await detectEnvironment();
      printResult(result, options.json, renderDetect);
      return;
    }
    if (command === "plan") {
      if (options.accounts === undefined)
        throw new Error("usage: setup plan --accounts <id,id,...> [--model <provider>=<id>] [--json]");
      const providers = loadProviders();
      const modelOverrides = modelOverridesFromArgs(options.models ?? [], providers);
      const detection = await detectEnvironment({ providers, accounts: options.accounts });
      const plan = planSetup({
        accounts: options.accounts,
        detection,
        providers,
        catalog: detection.catalog,
        modelOverrides,
      });
      printResult(plan, options.json, renderPlan);
      return;
    }
    if (command === "codex") {
      if (options.provider === undefined)
        throw new Error("usage: setup codex --provider <id> [--model <slug|provider=id>...] [--yes] [--json]");
      if (options.json && !options.yes) throw new Error("setup codex --json requires --yes before writing");
      let result = await writeCodexSetup(options.provider, options.models ?? [], { yes: options.yes === true });
      if (result.pending) {
        const yes = await confirm(result.summary);
        if (!yes) return;
        result = await writeCodexSetup(options.provider, options.models ?? [], { yes: true });
      }
      printResult(result.pending ? { summary: result.summary } : result, options.json, () => renderCodexResult(result));
      return;
    }
    if (command === "claude") {
      if (options.provider === undefined) throw new Error("usage: setup claude --provider <id> [--json]");
      const provider = providerById(loadProviders(), options.provider);
      if (provider.agents.claude === undefined)
        throw new Error(`provider "${options.provider}" cannot be used with claude`);
      const content = claudeEnvironment(provider);
      const reminder = provider.agents.claude.official === true
        ? undefined
        : [
          "这会让 Orca 里手动打开的 claude 也走该厂商；Anthropic 官方订阅请清空这些变量。",
          ...(provider.id === "qwen" ? ["Qwen 需先替换 workspace 域名。"] : []),
        ].join("");
      const result = {
        provider: provider.id,
        content,
        reminder,
      };
      printResult(result, options.json, () => `${content}${reminder === undefined ? "" : `\n\n${reminder}`}`);
      return;
    }
    if (command === "pi") {
      if (options.provider === undefined) throw new Error("usage: setup pi --provider <id> [--json]");
      const result = await runPiSetup(options.provider);
      printResult(result, options.json, () => result.message);
      return;
    }
    if (command === "verify") {
      const result = await verifySetup({ routesFile: options.routes, smoke: options.smoke === true });
      printResult(result, options.json, () => renderVerify(result));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (command === "routes") {
      if (options.accounts === undefined)
        throw new Error("usage: setup routes --accounts <ids> [--model <provider>=<id>] [--write] [--json]");
      const providers = loadProviders();
      const modelOverrides = modelOverridesFromArgs(options.models ?? [], providers);
      const detection = await detectEnvironment({ providers, accounts: options.accounts });
      const plan = planSetup({
        accounts: options.accounts,
        detection,
        providers,
        catalog: detection.catalog,
        modelOverrides,
      });
      const text = setupRoutesText(plan);
      if ((plan.missingModels ?? []).length === 0)
        for (const stage of ROUTE_STAGES) validateRoute(plan.routes[stage], detection.catalog);
      const result = { file: routesFilePath(), text, written: false, warnings: plan.warnings };
      if (options.write) {
        const written = await writeRoutesSetup({ ...plan, catalog: detection.catalog });
        Object.assign(result, written, { written: true });
      }
      if (options.json) printResult(result, options.json, () => text);
      else {
        console.log(text);
        if (plan.warnings.length > 0) console.error(renderWarnings(plan.warnings));
      }
      return;
    }
    throw new Error("usage: setup <detect|plan|codex|claude|pi|verify|routes> [args]");
  } catch (error) {
    if (options.json) {
      console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

function printResult(result, json, render) {
  if (json) {
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    return;
  }
  console.log(render(result));
}

function renderWarnings(warnings) {
  const lines = ["警告："];
  for (const warning of warnings) lines.push(`- ${warning.message}。安装命令：${warning.command}`);
  return lines.join("\n");
}

export function renderDetect(detection) {
  const installedAgents = detection.installedAgents.map((agent) =>
    agent === "pi" && detection.piReal === false ? "pi（不是真 Pi）" : agent
  );
  const lines = [`已安装 Supported agent：${installedAgents.join("、") || "无"}`];
  for (const backend of detection.backends) {
    const summary =
      backend.id === "backend-pi" && detection.piReal === true
        ? `${backend.summary}（只代表已填 key；有效性请跑 setup verify --smoke）`
        : backend.summary;
    lines.push(summary);
  }
  if (detection.codexLoggedIn !== undefined)
    lines.push(`codex 是否已用 ChatGPT 登录：${detection.codexLoggedIn ? "是" : "否"}`);
  for (const [agent, models] of Object.entries(detection.models))
    lines.push(`${agent} 目录模型：${models.join("、") || "无"}`);
  lines.push(`pi 是否真 Pi：${detection.piReal ? "是" : "否"}`);
  lines.push(`dsh 是否可用：${detection.dshAvailable ? "是" : "否"}`);
  return lines.join("\n");
}

function renderCodexResult(result) {
  if (result.pending) return "未写入。重新运行并确认后再写。";
  if (result.alreadyConfigured) return result.next;
  const target = result.configWritten === false ? result.summary.models : result.summary.config;
  const lines = [`已写入 ${target}`, ...result.summary.changes.map((change) => `- ${change}`)];
  if (result.summary.backups?.length) lines.push(`备份：${result.summary.backups.join("、")}`);
  lines.push(result.next);
  return lines.join("\n");
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  runSetup(process.argv[2], process.argv.slice(3)).catch((error) => {
    console.error(`setup: ${error.message}`);
    process.exitCode = 1;
  });
}
